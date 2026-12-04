import {
  ClaudeSettings,
  CodexSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfig,
  type SkillAgentKind,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import * as ServerSettings from "../serverSettings.ts";

export interface SkillTarget {
  readonly agent: SkillAgentKind;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly dir: string;
  /** Agents whose own folder this agent also reads (see the agent-dirs spec). */
  readonly sharesWith: ReadonlyArray<SkillAgentKind>;
}

export interface SkillImportSourceDir {
  readonly dir: string;
  readonly agent: SkillAgentKind | "shared";
}

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

const AGENTS: ReadonlyArray<SkillAgentKind> = ["claudeAgent", "codex", "opencode", "antigravity"];

export class AgentSkillTargets extends Context.Service<
  AgentSkillTargets,
  {
    readonly resolve: Effect.Effect<ReadonlyArray<SkillTarget>>;
    readonly importSourceDirs: Effect.Effect<ReadonlyArray<SkillImportSourceDir>>;
  }
>()("t3/skillsSync/AgentSkillTargets") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsService = yield* ServerSettings.ServerSettingsService;

  const realDir = (dir: string) =>
    fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => path.resolve(dir)));

  const instancesOf = (
    providerInstances: Readonly<Record<string, ProviderInstanceConfig>>,
    agent: SkillAgentKind,
  ) => {
    const found = Object.entries(providerInstances)
      .filter(
        ([, instance]) => instance.driver === agent && resolveProviderInstanceEnabled(instance),
      )
      .map(([id, config]) => ({ id: ProviderInstanceId.make(id), config }));
    if (!Object.hasOwn(providerInstances, agent)) {
      const config: ProviderInstanceConfig = { driver: ProviderDriverKind.make(agent) };
      if (resolveProviderInstanceEnabled(config))
        found.push({ id: ProviderInstanceId.make(agent), config });
    }
    return found;
  };

  const dirFor = Effect.fn("AgentSkillTargets.dirFor")(function* (
    agent: SkillAgentKind,
    instance: ProviderInstanceConfig,
  ) {
    const home = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const hostEnvironment = yield* HostProcess.Environment;
    const environment = yield* mergeProviderInstanceEnvironment(
      instance.environment,
      hostEnvironment,
    );
    switch (agent) {
      case "claudeAgent": {
        const config = decodeClaudeSettings(instance.config ?? {});
        const homePath = Option.isSome(config) ? config.value.homePath.trim() : "";
        const fromEnvironment = environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
        const configDir =
          homePath.length > 0
            ? path.resolve(expandHomePath(homePath, home))
            : fromEnvironment.length > 0
              ? path.resolve(expandHomePath(fromEnvironment, home))
              : path.join(home, ".claude");
        return path.join(configDir, "skills");
      }
      case "codex": {
        const decoded = decodeCodexSettings(instance.config ?? {});
        if (Option.isNone(decoded)) return undefined;
        const codexHome = environment.CODEX_HOME?.trim();
        const settings =
          decoded.value.homePath.trim().length === 0 &&
          decoded.value.shadowHomePath.trim().length === 0 &&
          codexHome
            ? { ...decoded.value, homePath: codexHome }
            : decoded.value;
        const layout = yield* resolveCodexHomeLayout(settings).pipe(
          Effect.provideService(Path.Path, path),
        );
        return path.join(layout.sharedHomePath, "skills");
      }
      case "opencode": {
        const xdg = environment.XDG_CONFIG_HOME?.trim();
        const configHome = xdg
          ? path.resolve(expandHomePath(xdg, home))
          : path.join(home, ".config");
        return path.join(configHome, "opencode", "skills");
      }
      case "antigravity": {
        const userHome = resolveAntigravityUserHome(platform, environment, home);
        return path.join(userHome, ".gemini", "config", "skills");
      }
    }
  });

  const resolve = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed(() => ({ providerInstances: {} })),
    );
    const home = yield* HostProcess.HomeDirectory;
    const targets: Array<{
      agent: SkillAgentKind;
      instanceIds: Array<ProviderInstanceId>;
      dir: string;
      key: string;
    }> = [];
    for (const agent of AGENTS) {
      for (const instance of instancesOf(settings.providerInstances, agent)) {
        const dir = yield* dirFor(agent, instance.config);
        if (dir === undefined) continue;
        const key = yield* realDir(dir);
        const existing = targets.find((target) => target.agent === agent && target.key === key);
        if (existing) existing.instanceIds.push(instance.id);
        else targets.push({ agent, instanceIds: [instance.id], dir, key });
      }
    }
    // OpenCode also reads ~/.claude/skills.
    const claudeDefault = yield* realDir(path.join(home, ".claude", "skills"));
    const claudeReadsDefault = targets.some(
      (target) => target.agent === "claudeAgent" && target.key === claudeDefault,
    );
    return targets.map(({ key: _key, ...target }): SkillTarget => ({
      ...target,
      sharesWith: target.agent === "opencode" && claudeReadsDefault ? ["claudeAgent"] : [],
    }));
  });

  const importSourceDirs = Effect.gen(function* () {
    const home = yield* HostProcess.HomeDirectory;
    const targets = yield* resolve;
    const sources: Array<SkillImportSourceDir> = targets.map((target) => ({
      dir: target.dir,
      agent: target.agent,
    }));
    const shared = path.join(home, ".agents", "skills");
    if (!sources.some((source) => path.resolve(source.dir) === path.resolve(shared))) {
      sources.push({ dir: shared, agent: "shared" });
    }
    return sources;
  });

  return AgentSkillTargets.of({ resolve, importSourceDirs });
});

export const layer = Layer.effect(AgentSkillTargets, make);
