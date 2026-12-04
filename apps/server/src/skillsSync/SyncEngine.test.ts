import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, SkillName } from "@t3tools/contracts";
import { syncRound, type SyncEndpoint } from "@t3tools/shared/skillsSyncVersions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentSkillTargets from "./AgentSkillTargets.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillsState from "./SkillsState.ts";
import * as SkillStore from "./SkillStore.ts";
import { isSafeSkillFilePath, makeSkillSyncProvider } from "./SkillSyncProvider.ts";
import * as SyncEngine from "./SyncEngine.ts";

const skillMd = (name: string, body = "") => `---\nname: ${name}\ndescription: d\n---\n${body}`;

/** One machine: its own state dir and environment id, fanout off. */
const makeMachine = Effect.fn("makeMachine")(function* (root: string, environmentId: string) {
  const path = yield* Path.Path;
  const providers = Layer.effect(
    SyncEngine.SyncProviders,
    Effect.map(makeSkillSyncProvider, (provider) =>
      SyncEngine.SyncProviders.of({ providers: [provider] }),
    ),
  );
  const layer = SyncEngine.layer.pipe(
    Layer.provideMerge(providers),
    Layer.provideMerge(SkillFanout.layerWith({ enabled: false })),
    Layer.provideMerge(SkillStore.layer),
    Layer.provideMerge(SkillsState.layerAt(path.join(root, environmentId))),
    Layer.provideMerge(
      Layer.succeed(
        AgentSkillTargets.AgentSkillTargets,
        AgentSkillTargets.AgentSkillTargets.of({
          resolve: Effect.succeed([]),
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
  return yield* Layer.build(layer);
});

type Machine = Context.Context<SyncEngine.SyncEngine | SkillStore.SkillStore>;

const endpoint = (machine: Machine): SyncEndpoint<SkillsState.SkillsStateError> => {
  const engine = Context.get(machine, SyncEngine.SyncEngine);
  return {
    manifest: engine.manifest({ secrets: true }),
    fetch: (ids) => engine.fetch(ids, { secrets: true }),
    apply: (from, entries) => engine.apply(from, entries, { secrets: true }),
  };
};

const on = <A, E>(
  machine: Machine,
  effect: Effect.Effect<A, E, SkillStore.SkillStore | SyncEngine.SyncEngine>,
) => effect.pipe(Effect.provide(machine));

it("rejects skill file paths that climb out", () => {
  for (const good of ["SKILL.md", "a/b.md", "x.y"]) assert.isTrue(isSafeSkillFilePath(good), good);
  for (const bad of ["", "/etc/x", "../x", "a/../b", "a//b", "./a", "a\\b", "C:/x"]) {
    assert.isFalse(isSafeSkillFilePath(bad), bad);
  }
});

it.layer(NodeServices.layer)("SyncEngine", (it) => {
  it.effect("syncs new, changed and deleted skills both ways without resurrecting", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sync-engine-" });
      const a = yield* makeMachine(root, "env-a");
      const b = yield* makeMachine(root, "env-b");
      const name = SkillName.make("shared");
      const storeA = Context.get(a, SkillStore.SkillStore);
      const storeB = Context.get(b, SkillStore.SkillStore);

      yield* storeA.writeSkillMd(name, skillMd("shared", "v1"), { create: true });
      yield* storeA.setAgents(name, { mode: "only", agents: ["codex"] });
      const first = yield* syncRound(endpoint(a), endpoint(b));
      assert.strictEqual(first.pulled, 0);
      assert.strictEqual(first.pushed, 1);
      assert.strictEqual(yield* storeB.readSkillMd(name), skillMd("shared", "v1"));
      const onB = yield* storeB.get(name);
      assert.deepStrictEqual(onB.agents, { mode: "only", agents: ["codex"] });
      assert.deepStrictEqual(onB.origin, { kind: "sync", fromEnvironmentId: "env-a" });

      // Nothing changed: a second round moves nothing either way.
      const idle = yield* syncRound(endpoint(b), endpoint(a));
      assert.deepStrictEqual([idle.pulled, idle.pushed, idle.conflicts], [0, 0, 0]);

      // B edits, A pulls it.
      yield* storeB.writeSkillMd(name, skillMd("shared", "v2"), { create: false });
      const edit = yield* syncRound(endpoint(a), endpoint(b));
      assert.strictEqual(edit.pulled, 1);
      assert.strictEqual(yield* storeA.readSkillMd(name), skillMd("shared", "v2"));

      // A deletes; B learns, and the old copy on B does not come back.
      yield* storeA.trash(name);
      yield* syncRound(endpoint(a), endpoint(b));
      assert.isFalse(yield* fileSystem.exists(path.join(storeB.storeDir, "shared")));
      const after = yield* syncRound(endpoint(b), endpoint(a));
      assert.deepStrictEqual([after.pulled, after.pushed], [0, 0]);
      assert.deepStrictEqual(yield* storeA.list, []);
    }),
  );

  it.effect("records concurrent edits as a conflict and resolves it everywhere", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sync-conflict-" });
      const a = yield* makeMachine(root, "env-a");
      const b = yield* makeMachine(root, "env-b");
      const name = SkillName.make("both");
      const storeA = Context.get(a, SkillStore.SkillStore);
      const storeB = Context.get(b, SkillStore.SkillStore);
      const engineA = Context.get(a, SyncEngine.SyncEngine);

      yield* storeA.writeSkillMd(name, skillMd("both", "base"), { create: true });
      yield* syncRound(endpoint(a), endpoint(b));
      yield* storeA.writeSkillMd(name, skillMd("both", "from a"), { create: false });
      yield* storeB.writeSkillMd(name, skillMd("both", "from b"), { create: false });

      const round = yield* syncRound(endpoint(a), endpoint(b));
      assert.isAbove(round.conflicts, 0);
      // Neither side lost its edit.
      assert.strictEqual(yield* storeA.readSkillMd(name), skillMd("both", "from a"));
      assert.strictEqual(yield* storeB.readSkillMd(name), skillMd("both", "from b"));
      const conflicts = yield* engineA.conflicts;
      assert.deepStrictEqual(
        conflicts.map((conflict) => [conflict.id, conflict.fromEnvironmentId]),
        [["skill:both", "env-b"]],
      );

      assert.isTrue(yield* on(a, engineA.resolveConflict("skill:both", "remote")));
      assert.strictEqual(yield* storeA.readSkillMd(name), skillMd("both", "from b"));
      assert.deepStrictEqual(yield* engineA.conflicts, []);
      yield* syncRound(endpoint(a), endpoint(b));
      assert.deepStrictEqual(yield* Context.get(b, SyncEngine.SyncEngine).conflicts, []);
      assert.strictEqual(yield* storeB.readSkillMd(name), skillMd("both", "from b"));
      const settled = yield* syncRound(endpoint(b), endpoint(a));
      assert.deepStrictEqual([settled.pulled, settled.pushed, settled.conflicts], [0, 0, 0]);
    }),
  );

  it.effect("keeps secrets off a channel that does not allow them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sync-secret-" });
      const a = yield* makeMachine(root, "env-a");
      const engine = Context.get(a, SyncEngine.SyncEngine);
      const result = yield* engine.apply(
        "env-b",
        [
          {
            id: "secret:token",
            version: { "env-b": 1 },
            contentHash: "x",
            deleted: false,
            payload: { kind: "secret", value: "nope" },
          },
        ],
        { secrets: false },
      );
      assert.deepStrictEqual(result.failed, ["secret:token"]);
    }),
  );
});
