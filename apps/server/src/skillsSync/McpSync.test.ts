import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, type McpServerConfig } from "@t3tools/contracts";
import { syncRound, type SyncEndpoint } from "@t3tools/shared/skillsSyncVersions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeMcpSyncProviders } from "./McpSyncProviders.ts";
import * as SkillsState from "./SkillsState.ts";
import * as SyncEngine from "./SyncEngine.ts";

const makeMachine = Effect.fn("makeMachine")(function* (root: string, environmentId: string) {
  const path = yield* Path.Path;
  const providers = Layer.effect(
    SyncEngine.SyncProviders,
    Effect.map(makeMcpSyncProviders, (providers) =>
      SyncEngine.SyncProviders.of({ providers: [...providers] }),
    ),
  );
  const settings = ServerSettings.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(root, { prefix: `t3-mcp-sync-${environmentId}-` })),
    ),
  );
  const layer = SyncEngine.layer.pipe(
    Layer.provideMerge(providers),
    Layer.provideMerge(SkillsState.layerAt(path.join(root, environmentId))),
    Layer.provideMerge(Layer.fresh(settings)),
    Layer.provideMerge(
      Layer.succeed(
        ServerEnvironment.ServerEnvironmentIdentity,
        ServerEnvironment.ServerEnvironmentIdentity.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make(environmentId)),
        }),
      ),
    ),
  );
  const context = yield* Layer.build(layer);
  yield* Context.get(context, ServerSettings.ServerSettingsService).start;
  return context;
});

type Machine = Effect.Success<ReturnType<typeof makeMachine>>;

const endpoint = (
  machine: Machine,
  secrets: boolean,
): SyncEndpoint<SkillsState.SkillsStateError> => {
  const engine = Context.get(machine, SyncEngine.SyncEngine);
  return {
    manifest: engine.manifest({ secrets }),
    fetch: (ids) => engine.fetch(ids, { secrets }),
    apply: (from, entries) => engine.apply(from, entries, { secrets }),
  };
};

const settingsOf = (machine: Machine) => Context.get(machine, ServerSettings.ServerSettingsService);
const serverOf = (machine: Machine, name: string) =>
  settingsOf(machine).getSettings.pipe(Effect.map((settings) => settings.mcpServers[name]));
const envOf = (config: McpServerConfig | undefined) =>
  config?.transport.type === "stdio"
    ? Object.fromEntries(config.transport.env.map((variable) => [variable.name, variable.value]))
    : {};

const plane = (key: string): McpServerConfig => ({
  enabled: true,
  transport: {
    type: "stdio",
    command: "uvx",
    args: ["plane-mcp-server"],
    env: [
      { name: "PLANE_API_KEY", value: key, sensitive: true },
      { name: "PLANE_BASE_URL", value: "https://plane.example", sensitive: false },
    ],
  },
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("MCP sync", (it) => {
  it.effect(
    "syncs servers with their keys between servers, and without keys through a client",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-sync-" });
        const a = yield* makeMachine(root, "env-a");
        const b = yield* makeMachine(root, "env-b");
        const c = yield* makeMachine(root, "env-c");

        yield* settingsOf(a).updateSettings({ mcpServers: { plane: plane("k1") } });
        yield* syncRound(endpoint(a, true), endpoint(b, true));
        assert.deepStrictEqual(envOf(yield* serverOf(b, "plane")), {
          PLANE_API_KEY: "k1",
          PLANE_BASE_URL: "https://plane.example",
        });

        // A client carries the server but never its key.
        yield* syncRound(endpoint(a, false), endpoint(c, false));
        assert.deepStrictEqual(envOf(yield* serverOf(c, "plane")), {
          PLANE_API_KEY: "",
          PLANE_BASE_URL: "https://plane.example",
        });
        // And C, missing the key, does not take it away from A.
        yield* syncRound(endpoint(c, true), endpoint(a, true));
        assert.strictEqual(envOf(yield* serverOf(a, "plane")).PLANE_API_KEY, "k1");

        // A new key and then a removal reach B.
        yield* settingsOf(a).updateSettings({ mcpServers: { plane: plane("k2") } });
        yield* syncRound(endpoint(b, true), endpoint(a, true));
        assert.strictEqual(envOf(yield* serverOf(b, "plane")).PLANE_API_KEY, "k2");
        yield* settingsOf(a).updateSettings({ mcpServers: { plane: null } });
        yield* syncRound(endpoint(a, true), endpoint(b, true));
        assert.isUndefined(yield* serverOf(b, "plane"));
        const idle = yield* syncRound(endpoint(a, true), endpoint(b, true));
        assert.deepStrictEqual([idle.pulled, idle.pushed, idle.conflicts], [0, 0, 0]);
      }),
  );
});
