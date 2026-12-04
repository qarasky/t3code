import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerSettingsModule from "../serverSettings.ts";
import * as AgentSkillTargets from "./AgentSkillTargets.ts";

type DeepPartialSettings = Parameters<typeof ServerSettingsModule.layerTest>[0];

const resolveWith = (settings: DeepPartialSettings) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skill-targets-" });
    const layer = AgentSkillTargets.layer.pipe(
      Layer.provide(ServerSettingsModule.layerTest(settings)),
    );
    const program = Effect.gen(function* () {
      const targets = yield* AgentSkillTargets.AgentSkillTargets;
      return {
        targets: yield* targets.resolve,
        sources: yield* targets.importSourceDirs,
      };
    }).pipe(Effect.provide(layer));
    const result = yield* program.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { HOME: home }),
    );
    return { ...result, home };
  });

const instances = (value: Record<string, unknown>) =>
  ({ providerInstances: value }) as unknown as Partial<ServerSettings> as DeepPartialSettings;

it.layer(NodeServices.layer)("AgentSkillTargets", (it) => {
  it.effect("maps instances to skill folders and merges shared folders", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { targets, sources, home } = yield* resolveWith(
        instances({
          claudeAgent: { driver: "claudeAgent" },
          claudeWork: { driver: "claudeAgent", config: { homePath: "~/work-claude" } },
          claudeWork2: { driver: "claudeAgent", config: { homePath: "~/work-claude" } },
          claudeOff: { driver: "claudeAgent", enabled: false, config: { homePath: "~/off" } },
          codex: { driver: "codex", config: { homePath: "~/codex-home" } },
          opencode: { driver: "opencode", enabled: true },
          cursor: { driver: "cursor", enabled: true },
        }),
      );
      const rows = targets.map((target): Array<unknown> => [
        target.agent,
        target.instanceIds.toSorted(),
        path.relative(home, target.dir),
        target.sharesWith,
      ]);
      assert.deepStrictEqual(rows, [
        ["claudeAgent", ["claudeAgent"], ".claude/skills", []],
        ["claudeAgent", ["claudeWork", "claudeWork2"], "work-claude/skills", []],
        ["codex", ["codex"], "codex-home/skills", []],
        ["opencode", ["opencode"], ".config/opencode/skills", ["claudeAgent"]],
      ]);
      assert.deepStrictEqual(
        sources.map((source) => [source.agent, path.relative(home, source.dir)]),
        [
          ["claudeAgent", ".claude/skills"],
          ["claudeAgent", "work-claude/skills"],
          ["codex", "codex-home/skills"],
          ["opencode", ".config/opencode/skills"],
          ["shared", ".agents/skills"],
        ],
      );
    }),
  );

  it.effect("uses default instances when none are configured", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { targets, home } = yield* resolveWith({});
      assert.deepStrictEqual(
        targets.map((target) => [target.agent, path.relative(home, target.dir)]),
        [
          ["claudeAgent", ".claude/skills"],
          ["codex", ".codex/skills"],
        ],
      );
    }),
  );
});
