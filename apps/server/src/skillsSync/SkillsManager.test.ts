import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, SkillName } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AgentSkillTargets from "./AgentSkillTargets.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillImport from "./SkillImport.ts";
import * as SkillsManager from "./SkillsManager.ts";
import * as SkillSources from "./SkillSources.ts";
import * as SkillsState from "./SkillsState.ts";
import * as SkillStore from "./SkillStore.ts";

const makeSkillsTestLayer = Effect.fn("makeSkillsTestLayer")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skills-manager-" });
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
  const layer = SkillsManager.layer.pipe(
    Layer.provideMerge(SkillImport.layer),
    Layer.provideMerge(SkillSources.layer),
    Layer.provideMerge(SkillFanout.layerWith({ enabled: true })),
    Layer.provideMerge(SkillStore.layer),
    Layer.provideMerge(SkillsState.layerAt(path.join(root, "state"))),
    Layer.provideMerge(ProcessRunner.layer),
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

it.layer(NodeServices.layer)("SkillsManager", (it) => {
  it.effect.skipIf(!symlinksSupported)("drives the whole skill lifecycle", () =>
    Effect.gen(function* () {
      const harness = yield* makeSkillsTestLayer();
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const manager = yield* SkillsManager.SkillsManager;
        const name = SkillName.make("life");
        const targetStates = (view: { targets: ReadonlyArray<{ agent: string; state: string }> }) =>
          view.targets.map((target) => `${target.agent}=${target.state}`).toSorted();

        const created = yield* manager.save({
          name,
          skillMd: "---\nname: life\ndescription: d\n---\n",
          create: true,
        });
        assert.deepStrictEqual(targetStates(created), ["claudeAgent=linked", "codex=linked"]);
        const listed = yield* manager.list;
        assert.isTrue(listed.fanoutEnabled);
        assert.deepStrictEqual(targetStates(listed.skills[0]!), [
          "claudeAgent=linked",
          "codex=linked",
        ]);

        const onlyCodex = yield* manager.setAgents({
          name,
          agents: { mode: "only", agents: ["codex"] },
        });
        assert.deepStrictEqual(targetStates(onlyCodex), ["claudeAgent=off", "codex=linked"]);

        const entry = yield* manager.remove(name);
        assert.isFalse(yield* fileSystem.exists(path.join(harness.codexDir, "life")));
        const restored = yield* manager.restore(entry.trashId);
        assert.deepStrictEqual(targetStates(restored), ["claudeAgent=off", "codex=linked"]);

        yield* manager.setAgents({ name, agents: { mode: "all" } });
        yield* manager.release(name);
        for (const dir of [harness.claudeDir, harness.codexDir]) {
          const info = yield* fileSystem.lstat(path.join(dir, "life"));
          assert.strictEqual(info.type, "Directory");
          assert.isFalse(yield* fileSystem.exists(path.join(dir, "life", ".t3-managed")));
          assert.isTrue(yield* fileSystem.exists(path.join(dir, "life", "SKILL.md")));
        }
        assert.deepStrictEqual((yield* manager.list).skills, []);

        const missing = yield* Effect.flip(manager.read(name));
        assert.strictEqual(missing.reason, "not-found");
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
