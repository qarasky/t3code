import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, SkillName } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentSkillTargets from "./AgentSkillTargets.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillStore from "./SkillStore.ts";
import * as SkillsState from "./SkillsState.ts";

const name = (value: string) => SkillName.make(value);
const skillMd = (value: string) => `---\nname: ${value}\ndescription: d\n---\n`;

const makeHarness = Effect.fn("makeHarness")(function* (options: {
  readonly enabled: boolean;
  readonly link?: SkillFanout.FanoutOptions["link"];
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skill-fanout-" });
  const claudeDir = path.join(root, "claude", "skills");
  const codexDir = path.join(root, "codex", "skills");
  const targets = AgentSkillTargets.AgentSkillTargets.of({
    resolve: Effect.succeed([
      {
        agent: "claudeAgent",
        instanceIds: [ProviderInstanceId.make("claudeAgent")],
        dir: claudeDir,
        sharesWith: [],
      },
      {
        agent: "codex",
        instanceIds: [ProviderInstanceId.make("codex")],
        dir: codexDir,
        sharesWith: [],
      },
    ]),
    importSourceDirs: Effect.succeed([]),
  });
  const layer = SkillFanout.layerWith({ enabled: options.enabled, link: options.link }).pipe(
    Layer.provideMerge(SkillStore.layer),
    Layer.provideMerge(SkillsState.layerAt(path.join(root, "state"))),
    Layer.provideMerge(Layer.succeed(AgentSkillTargets.AgentSkillTargets, targets)),
    Layer.provideMerge(
      Layer.succeed(
        ServerEnvironment.ServerEnvironmentIdentity,
        ServerEnvironment.ServerEnvironmentIdentity.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-a")),
        }),
      ),
    ),
  );
  return { root, claudeDir, codexDir, layer };
});

const states = (statuses: ReadonlyArray<{ name: string; agent: string; state: string }>) =>
  statuses.map((status) => `${status.name}@${status.agent}=${status.state}`).toSorted();

it.layer(NodeServices.layer)("SkillFanout", (it) => {
  it.effect.skipIf(!symlinksSupported)("links, respects agent filters and sweeps orphans", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ enabled: true });
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* SkillStore.SkillStore;
        const fanout = yield* SkillFanout.SkillFanout;
        yield* store.writeSkillMd(name("alpha"), skillMd("alpha"), { create: true });
        yield* store.writeSkillMd(name("beta"), skillMd("beta"), { create: true });
        yield* store.setAgents(name("beta"), { mode: "only", agents: ["codex"] });

        // A foreign folder with the same name stays untouched.
        const foreign = path.join(harness.claudeDir, "alpha");
        yield* fileSystem.makeDirectory(foreign, { recursive: true });
        yield* fileSystem.writeFileString(path.join(foreign, "SKILL.md"), "mine");

        assert.deepStrictEqual(states(yield* fanout.reconcile), [
          "alpha@claudeAgent=occupied",
          "alpha@codex=linked",
          "beta@claudeAgent=off",
          "beta@codex=linked",
        ]);
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(foreign, "SKILL.md")),
          "mine",
        );
        assert.isFalse(yield* fileSystem.exists(path.join(harness.claudeDir, "beta")));

        yield* store.setAgents(name("beta"), { mode: "all" });
        yield* fanout.reconcile;
        assert.isTrue(yield* fileSystem.exists(path.join(harness.claudeDir, "beta", "SKILL.md")));

        yield* store.trash(name("beta"));
        assert.deepStrictEqual(states(yield* fanout.reconcile), [
          "alpha@claudeAgent=occupied",
          "alpha@codex=linked",
        ]);
        assert.isFalse(
          (yield* fileSystem.lstat(path.join(harness.claudeDir, "beta")).pipe(Effect.option))
            ._tag === "Some",
        );
        assert.deepStrictEqual(states(yield* fanout.status), [
          "alpha@claudeAgent=occupied",
          "alpha@codex=linked",
        ]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("refreshes clean copies and trashes edited ones", () =>
    Effect.gen(function* () {
      const eperm = () =>
        Promise.reject(Object.assign(new Error("not permitted"), { code: "EPERM" }));
      const harness = yield* makeHarness({ enabled: true, link: eperm });
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* SkillStore.SkillStore;
        const fanout = yield* SkillFanout.SkillFanout;
        yield* store.writeSkillMd(name("alpha"), skillMd("alpha"), { create: true });
        assert.deepStrictEqual(states(yield* fanout.reconcile), [
          "alpha@claudeAgent=copied",
          "alpha@codex=copied",
        ]);
        yield* store.writeSkillMd(name("alpha"), `${skillMd("alpha")}v2\n`, { create: false });
        yield* fanout.reconcile;
        assert.include(
          yield* fileSystem.readFileString(path.join(harness.codexDir, "alpha", "SKILL.md")),
          "v2",
        );

        yield* fileSystem.writeFileString(
          path.join(harness.claudeDir, "alpha", "local.md"),
          "edit",
        );
        yield* store.trash(name("alpha"));
        yield* fanout.reconcile;
        assert.isFalse(yield* fileSystem.exists(path.join(harness.claudeDir, "alpha")));
        assert.isFalse(yield* fileSystem.exists(path.join(harness.codexDir, "alpha")));
        const buckets = yield* fileSystem.readDirectory(
          path.join(harness.root, "state", "skills-trash", "agent-copies"),
        );
        assert.strictEqual(buckets.length, 1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("writes nothing when fan-out is disabled", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ enabled: false });
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const store = yield* SkillStore.SkillStore;
        const fanout = yield* SkillFanout.SkillFanout;
        yield* store.writeSkillMd(name("alpha"), skillMd("alpha"), { create: true });
        assert.deepStrictEqual(states(yield* fanout.reconcile), [
          "alpha@claudeAgent=fanout-disabled",
          "alpha@codex=fanout-disabled",
        ]);
        assert.isFalse(yield* fileSystem.exists(harness.claudeDir));
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
