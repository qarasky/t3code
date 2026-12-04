import type {
  SkillAgentKind,
  SkillAgentsTarget,
  SkillLinkState,
  SkillName,
  SkillTargetStatus,
  SyncMachinesTarget,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentSkillTargets from "./AgentSkillTargets.ts";
import { isManagedSkillName } from "./skillFiles.ts";
import {
  type AgentEntryState,
  type LinkFunction,
  SkillLinkError,
  classifyAgentEntry,
  placeManagedEntry,
  removeManagedEntry,
  writeManagedCopy,
} from "./skillLinks.ts";
import * as SkillStore from "./SkillStore.ts";

export interface FanoutOptions {
  readonly enabled: boolean;
  /** Test seam for the link call; see placeManagedEntry. */
  readonly link?: LinkFunction | undefined;
}

/** One skill folder T3 wants in agent folders: from the store, or exposed from a plugin (stage 4). */
export interface DesiredSkill {
  readonly name: SkillName;
  readonly rootDir: string;
  readonly contentHash: string;
  readonly agents: SkillAgentsTarget;
  readonly machines: SyncMachinesTarget;
}

/** Extra skills to fan out next to the store's; plugins register through this. */
export class FanoutExtraSkills extends Context.Reference<
  Effect.Effect<ReadonlyArray<DesiredSkill>>
>("t3/skillsSync/FanoutExtraSkills", { defaultValue: () => Effect.succeed([]) }) {}

export class SkillFanout extends Context.Service<
  SkillFanout,
  {
    readonly enabled: boolean;
    readonly reconcile: Effect.Effect<
      ReadonlyArray<SkillTargetStatus>,
      SkillLinkError | SkillStore.SkillStoreFailure
    >;
    readonly status: Effect.Effect<ReadonlyArray<SkillTargetStatus>, SkillStore.SkillStoreFailure>;
  }
>()("t3/skillsSync/SkillFanout") {}

export const machineWanted = (machines: SyncMachinesTarget, environmentId: string) =>
  machines.mode === "all"
    ? true
    : machines.mode === "only"
      ? machines.ids.includes(environmentId)
      : !machines.ids.includes(environmentId);

const agentWanted = (agents: SkillAgentsTarget, agent: SkillAgentKind) =>
  agents.mode === "all" || agents.agents.includes(agent);

const isManaged = (state: AgentEntryState) =>
  state.kind === "linked" || state.kind === "copied" || state.kind === "broken";

const makeWith = Effect.fn("SkillFanout.make")(function* (options: FanoutOptions) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* SkillStore.SkillStore;
  const targetsService = yield* AgentSkillTargets.AgentSkillTargets;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const extraSkills = yield* FanoutExtraSkills;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const lock = yield* Semaphore.make(1);
  const copyTrashDir = path.join(store.trashDir, "agent-copies");

  const desiredSkills = Effect.gen(function* () {
    const stored = yield* store.list;
    const extra = yield* extraSkills;
    const fromStore: Array<DesiredSkill> = stored.map((skill) => ({
      name: skill.name,
      rootDir: store.storeDir,
      contentHash: skill.contentHash,
      agents: skill.agents,
      machines: skill.machines,
    }));
    const names = new Set(fromStore.map((skill) => skill.name));
    return [...fromStore, ...extra.filter((skill) => !names.has(skill.name))];
  });

  const run = Effect.fn("SkillFanout.run")(function* (write: boolean) {
    const skills = yield* desiredSkills;
    const targets = yield* targetsService.resolve;
    const environmentId = yield* identity.getEnvironmentId;
    const statuses: Array<SkillTargetStatus> = [];
    const wantedOn = (skill: DesiredSkill, agent: SkillAgentKind) =>
      options.enabled &&
      machineWanted(skill.machines, environmentId) &&
      agentWanted(skill.agents, agent);

    for (const target of targets) {
      for (const skill of skills) {
        const entryPath = path.join(target.dir, skill.name);
        const entry = { entryPath, storeDir: skill.rootDir, name: skill.name };
        const row = (state: SkillLinkState) =>
          statuses.push({
            name: skill.name,
            agent: target.agent,
            instanceIds: target.instanceIds,
            dir: target.dir,
            state,
          });
        if (!options.enabled) {
          row("fanout-disabled");
          continue;
        }
        const current = yield* classifyAgentEntry(entry);
        const wanted = wantedOn(skill, target.agent);
        if (!wanted) {
          const shared = target.sharesWith.some((other) => wantedOn(skill, other));
          if (shared) {
            row("unsupported");
            continue;
          }
          if (write && isManaged(current)) {
            yield* removeManagedEntry({ entryPath, state: current, trashDir: copyTrashDir });
          }
          row("off");
          continue;
        }
        if (!write) {
          row(current.kind);
          continue;
        }
        const place = () =>
          placeManagedEntry({
            storeDir: skill.rootDir,
            name: skill.name,
            entryPath,
            contentHash: skill.contentHash,
            ...(options.link ? { link: options.link } : {}),
          });
        switch (current.kind) {
          case "missing":
            row(yield* place());
            break;
          case "broken":
            yield* removeManagedEntry({ entryPath, state: current, trashDir: copyTrashDir });
            row(yield* place());
            break;
          case "copied":
            if (
              current.contentHash === current.markerHash &&
              current.markerHash !== skill.contentHash
            ) {
              yield* removeManagedEntry({ entryPath, state: current, trashDir: copyTrashDir });
              yield* writeManagedCopy({
                storeDir: skill.rootDir,
                name: skill.name,
                entryPath,
                contentHash: skill.contentHash,
              });
            }
            row("copied");
            break;
          case "linked":
          case "occupied":
            row(current.kind);
            break;
        }
      }

      if (write && options.enabled) {
        const wantedNames = new Set(skills.map((skill) => skill.name as string));
        // Plugin skills go through one stable folder; keep sweeping it when none is exposed.
        const pluginRoot = path.join(path.dirname(store.storeDir), "plugin-skills");
        const roots = [
          ...new Set([store.storeDir, pluginRoot, ...skills.map((skill) => skill.rootDir)]),
        ];
        const entries = yield* fileSystem
          .readDirectory(target.dir)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        for (const entryName of entries) {
          if (wantedNames.has(entryName) || !isManagedSkillName(entryName)) continue;
          for (const root of roots) {
            const entryPath = path.join(target.dir, entryName);
            const state = yield* classifyAgentEntry({
              entryPath,
              storeDir: root,
              name: entryName,
            });
            if (isManaged(state)) {
              yield* removeManagedEntry({ entryPath, state, trashDir: copyTrashDir });
              break;
            }
          }
        }
      }
    }
    return statuses;
  }, Effect.provide(services));

  return SkillFanout.of({
    enabled: options.enabled,
    reconcile: lock.withPermits(1)(run(true)),
    status: run(false).pipe(
      Effect.catchTags({ SkillLinkError: () => Effect.succeed([] as Array<SkillTargetStatus>) }),
    ),
  });
});

export const layerWith = (options: FanoutOptions) => Layer.effect(SkillFanout, makeWith(options));

export const layer = Layer.effect(
  SkillFanout,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const environment = yield* HostProcess.Environment;
    const enabled = config.devUrl === undefined || environment.T3CODE_SKILLS_FANOUT === "1";
    return yield* makeWith({ enabled });
  }),
);
