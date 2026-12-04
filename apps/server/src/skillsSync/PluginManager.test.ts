import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, type PluginAgentKind } from "@t3tools/contracts";
import { syncRound, type SyncEndpoint } from "@t3tools/shared/skillsSyncVersions";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AgentSkillTargets from "./AgentSkillTargets.ts";
import * as PluginManager from "./PluginManager.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillsState from "./SkillsState.ts";
import * as SkillStore from "./SkillStore.ts";
import * as SyncEngine from "./SyncEngine.ts";

/** A stand-in for `claude plugin …` that edits the registry files the real one keeps. */
const fakeClaude = (claudeDir: string, calls: Array<string>) =>
  Effect.fn("fakeClaude")(function* (_agent: PluginAgentKind, args: ReadonlyArray<string>) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    calls.push(args.join(" "));
    const pluginsDir = path.join(claudeDir, "plugins");
    yield* fileSystem.makeDirectory(pluginsDir, { recursive: true });
    const readJson = (file: string) =>
      fileSystem.readFileString(path.join(claudeDir, file)).pipe(
        Effect.map((text) => JSON.parse(text) as Record<string, any>),
        Effect.orElseSucceed((): Record<string, any> => ({})),
      );
    const writeJson = (file: string, value: unknown) =>
      fileSystem.writeFileString(path.join(claudeDir, file), JSON.stringify(value));
    const [, command, ...rest] = args;
    if (command === "marketplace") {
      const source = rest[1]!;
      const known = yield* readJson("plugins/known_marketplaces.json");
      known[source.split("/").pop()!] = { source: { source: "github", repo: source } };
      yield* writeJson("plugins/known_marketplaces.json", known);
    } else if (command === "install") {
      const key = rest[0]!;
      const [plugin, marketplace] = key.split("@");
      const installPath = path.join(pluginsDir, "cache", marketplace!, plugin!, "1.0.0");
      yield* fileSystem.makeDirectory(path.join(installPath, "skills", "helper"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(installPath, "skills", "helper", "SKILL.md"),
        "---\nname: helper\ndescription: d\n---\n",
      );
      const installed = yield* readJson("plugins/installed_plugins.json");
      installed.plugins = {
        ...installed.plugins,
        [key]: [{ scope: "user", installPath, version: "1.0.0" }],
      };
      yield* writeJson("plugins/installed_plugins.json", { version: 2, ...installed });
    } else if (command === "uninstall") {
      const installed = yield* readJson("plugins/installed_plugins.json");
      delete installed.plugins?.[rest[0]!];
      yield* writeJson("plugins/installed_plugins.json", installed);
    } else if (command === "enable" || command === "disable") {
      const settings = yield* readJson("settings.json");
      settings.enabledPlugins = { ...settings.enabledPlugins, [rest[0]!]: command === "enable" };
      yield* writeJson("settings.json", settings);
    }
    return { code: 0, stdout: "", stderr: "" };
  });

const makeMachine = Effect.fn("makeMachine")(function* (root: string, environmentId: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const home = path.join(root, environmentId);
  const claudeDir = path.join(home, ".claude");
  const codexSkills = path.join(home, ".codex", "skills");
  yield* fileSystem.makeDirectory(claudeDir, { recursive: true });
  yield* fileSystem.makeDirectory(codexSkills, { recursive: true });
  const calls: Array<string> = [];
  const options: PluginManager.PluginManagerOptions = {
    claudeDir,
    codexHome: path.join(home, "no-codex"),
    run: (agent, args) =>
      fakeClaude(claudeDir, calls)(agent, args).pipe(Effect.provide(services), Effect.orDie),
  };
  const providers = Layer.effect(
    SyncEngine.SyncProviders,
    Effect.map(PluginManager.PluginManager, (plugins) =>
      SyncEngine.SyncProviders.of({ providers: plugins.providers }),
    ),
  );
  const layer = SyncEngine.layer.pipe(
    Layer.provideMerge(providers),
    Layer.provideMerge(PluginManager.layerWith(options)),
    Layer.provideMerge(SkillFanout.layerWith({ enabled: true })),
    Layer.provideMerge(PluginManager.layerExtraSkillsWith(options)),
    Layer.provideMerge(SkillStore.layer),
    Layer.provideMerge(SkillsState.layerAt(path.join(home, "state"))),
    Layer.provideMerge(ProcessRunner.layer),
    Layer.provideMerge(
      Layer.succeed(
        AgentSkillTargets.AgentSkillTargets,
        AgentSkillTargets.AgentSkillTargets.of({
          resolve: Effect.succeed([
            {
              agent: "codex",
              instanceIds: [ProviderInstanceId.make("codex")],
              dir: codexSkills,
              sharesWith: [],
            },
          ]),
          importSourceDirs: Effect.succeed([]),
        }),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(
        ServerEnvironment.ServerEnvironmentIdentity,
        ServerEnvironment.ServerEnvironmentIdentity.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make(environmentId)),
        }),
      ),
    ),
  );
  return { context: yield* Layer.build(layer), calls, codexSkills };
});

type Machine = Effect.Success<ReturnType<typeof makeMachine>>;

const endpoint = (machine: Machine): SyncEndpoint<SkillsState.SkillsStateError> => {
  const engine = Context.get(machine.context, SyncEngine.SyncEngine);
  return {
    manifest: engine.manifest({ secrets: true }),
    fetch: (ids) => engine.fetch(ids, { secrets: true }),
    apply: (from, entries) => engine.apply(from, entries, { secrets: true }),
  };
};
const plugins = (machine: Machine) => Context.get(machine.context, PluginManager.PluginManager);
const ID = "plugin:claude:tools@acme-market";

it("parses plugin ids and edits Codex plugin tables", () => {
  assert.deepStrictEqual(PluginManager.parsePluginId(ID), {
    agent: "claude",
    plugin: "tools",
    marketplace: "acme-market",
  });
  assert.isUndefined(PluginManager.parsePluginId("plugin:claude:-x@m"));
  assert.isUndefined(PluginManager.parsePluginId("plugin:other:x@m"));
  const toml = '[plugins."a@m"]\nenabled = true\n\n[tui]\nx = 1\n';
  assert.strictEqual(
    PluginManager.setCodexPluginEnabled(toml, "a@m", false),
    '[plugins."a@m"]\nenabled = false\n\n[tui]\nx = 1\n',
  );
  assert.include(
    PluginManager.setCodexPluginEnabled(toml, "b@m", true),
    '[plugins."b@m"]\nenabled = true',
  );
});

it.layer(NodeServices.layer)("PluginManager", (it) => {
  it.effect.skipIf(!symlinksSupported)(
    "installs, switches and removes plugins on another machine, and exposes their skills",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-plugins-" });
        const a = yield* makeMachine(root, "env-a");
        const b = yield* makeMachine(root, "env-b");

        const installed = yield* plugins(a).install({
          agent: "claude",
          plugin: "tools",
          marketplace: "acme-market",
          marketplaceSource: "acme/acme-market",
        });
        assert.deepStrictEqual(
          installed.plugins.map((plugin) => [plugin.id, plugin.enabled, plugin.skills]),
          [[ID, true, ["helper"]]],
        );
        // Exposed skills are linked into Codex, which does not load Claude plugins.
        yield* plugins(a).setExposeSkills(ID, true);
        const link = path.join(a.codexSkills, "helper");
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(link, "SKILL.md")),
          "---\nname: helper\ndescription: d\n---\n",
        );

        yield* syncRound(endpoint(a), endpoint(b));
        assert.deepStrictEqual(b.calls, [
          "plugin marketplace add acme/acme-market",
          "plugin install tools@acme-market --scope user",
        ]);
        const onB = (yield* plugins(b).list).plugins[0];
        assert.deepStrictEqual([onB?.enabled, onB?.exposeSkills], [true, true]);
        assert.isTrue(yield* fileSystem.exists(path.join(b.codexSkills, "helper", "SKILL.md")));

        yield* plugins(a).setEnabled(ID, false);
        yield* syncRound(endpoint(b), endpoint(a));
        assert.isFalse((yield* plugins(b).list).plugins[0]?.enabled);
        // A disabled plugin's skills leave the other agents too.
        assert.isFalse(yield* fileSystem.exists(path.join(b.codexSkills, "helper")));

        yield* plugins(a).remove(ID);
        yield* syncRound(endpoint(a), endpoint(b));
        assert.deepStrictEqual((yield* plugins(b).list).plugins, []);
        assert.include(b.calls, "plugin uninstall tools@acme-market --scope user");
        const idle = yield* syncRound(endpoint(a), endpoint(b));
        assert.deepStrictEqual([idle.pulled, idle.pushed], [0, 0]);
      }),
  );
});
