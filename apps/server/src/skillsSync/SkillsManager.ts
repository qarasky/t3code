import {
  SkillsOperationError,
  type ManagedSkillView,
  type SkillAgentsTarget,
  type SkillImportCandidate,
  type SkillImportResult,
  type SkillImportSelection,
  type SkillName,
  type SkillsListResult,
  type SkillsOperationReason,
  type SkillTargetStatus,
  type SkillTrashEntry,
  type StoredSkill,
  type SyncMachinesTarget,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Base64 from "effect/encoding/Base64";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { classifyAgentEntry, removeManagedEntry } from "./skillLinks.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillImport from "./SkillImport.ts";
import * as SkillSources from "./SkillSources.ts";
import * as SkillStore from "./SkillStore.ts";

type OperationEffect<A> = Effect.Effect<A, SkillsOperationError>;

/** Maps every skills-sync failure to the one wire error, with a bounded reason. */
export const toOperationError =
  (operation: string) =>
  (error: { readonly _tag: string; readonly reason?: unknown }): SkillsOperationError => {
    const reason: SkillsOperationReason = (() => {
      switch (error._tag) {
        case "SkillsOperationError":
          return (error as SkillsOperationError).reason;
        case "SkillNotFoundError":
          return "not-found";
        case "SkillExistsError":
          return "exists";
        case "SkillFrontmatterInvalidError":
          return "frontmatter";
        case "SkillTooLargeError":
          return "too-large";
        case "SkillSourceError":
          return error.reason as SkillsOperationReason;
        case "PluginError":
          return (
            {
              "not-found": "not-found",
              unavailable: "unsupported",
              "cli-failed": "cli-failed",
              invalid: "invalid-name",
              io: "io",
            } as const
          )[error.reason as "not-found" | "unavailable" | "cli-failed" | "invalid" | "io"];
        default:
          return "io";
      }
    })();
    return new SkillsOperationError({ operation, reason });
  };

export class SkillsManager extends Context.Service<
  SkillsManager,
  {
    readonly list: OperationEffect<SkillsListResult>;
    readonly read: (name: SkillName) => OperationEffect<{ readonly skillMd: string }>;
    readonly save: (input: {
      readonly name: SkillName;
      readonly skillMd: string;
      readonly create: boolean;
    }) => OperationEffect<ManagedSkillView>;
    readonly rename: (input: {
      readonly from: SkillName;
      readonly to: SkillName;
    }) => OperationEffect<ManagedSkillView>;
    readonly setAgents: (input: {
      readonly name: SkillName;
      readonly agents: SkillAgentsTarget;
    }) => OperationEffect<ManagedSkillView>;
    readonly setMachines: (input: {
      readonly name: SkillName;
      readonly machines: SyncMachinesTarget;
    }) => OperationEffect<ManagedSkillView>;
    readonly remove: (name: SkillName) => OperationEffect<SkillTrashEntry>;
    readonly restore: (trashId: string) => OperationEffect<ManagedSkillView>;
    readonly release: (name: SkillName) => OperationEffect<{}>;
    readonly importScan: OperationEffect<{
      readonly candidates: ReadonlyArray<SkillImportCandidate>;
    }>;
    readonly importApply: (
      selections: ReadonlyArray<SkillImportSelection>,
    ) => OperationEffect<SkillImportResult>;
    readonly addZip: (input: {
      readonly fileName: string;
      readonly contentBase64: string;
    }) => OperationEffect<ManagedSkillView>;
    readonly addGithub: (input: { readonly url: string }) => OperationEffect<ManagedSkillView>;
    readonly reconcile: OperationEffect<{ readonly statuses: ReadonlyArray<SkillTargetStatus> }>;
    /** Emits after every local change to the store; sync listens to push it out. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/skillsSync/SkillsManager") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* SkillStore.SkillStore;
  const fanout = yield* SkillFanout.SkillFanout;
  const importer = yield* SkillImport.SkillImport;
  const sources = yield* SkillSources.SkillSources;
  const changed = yield* PubSub.unbounded<void>();
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  const withTargets = (
    skill: StoredSkill,
    statuses: ReadonlyArray<SkillTargetStatus>,
  ): ManagedSkillView => ({
    ...skill,
    targets: statuses.filter((status) => status.name === skill.name),
  });

  const reconcileQuietly = fanout.reconcile.pipe(
    Effect.catch((error) =>
      Effect.logWarning("skills: re-link failed").pipe(
        Effect.annotateLogs({ error: error._tag }),
        Effect.andThen(fanout.status.pipe(Effect.orElseSucceed(() => []))),
      ),
    ),
  );

  /** Re-links after a store change and returns the fresh view of `skill`. */
  const settle = Effect.fn("SkillsManager.settle")(function* (skill: StoredSkill) {
    yield* PubSub.publish(changed, undefined);
    const statuses = yield* reconcileQuietly;
    return withTargets(skill, statuses);
  });

  const op =
    (operation: string) =>
    <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
      effect.pipe(Effect.mapError(toOperationError(operation)));

  const list = Effect.gen(function* () {
    const skills = yield* store.list;
    const statuses = yield* fanout.status;
    const trash = yield* store.listTrash;
    const result: SkillsListResult = {
      skills: skills.map((skill) => withTargets(skill, statuses)),
      trash,
      fanoutEnabled: fanout.enabled,
    };
    return result;
  }).pipe(op("list"));

  const releaseUnsafe = Effect.fn("SkillsManager.releaseUnsafe")(function* (name: SkillName) {
    yield* store.get(name);
    const statuses = yield* fanout.status;
    for (const status of statuses) {
      if (status.name !== name || (status.state !== "linked" && status.state !== "copied")) {
        continue;
      }
      const entryPath = path.join(status.dir, name);
      const state = yield* classifyAgentEntry({ entryPath, storeDir: store.storeDir, name });
      if (state.kind !== "linked" && state.kind !== "copied") continue;
      yield* removeManagedEntry({
        entryPath,
        state,
        trashDir: path.join(store.trashDir, "agent-copies"),
      });
      yield* fileSystem
        .copy(path.join(store.storeDir, name), entryPath)
        .pipe(
          Effect.mapError(
            (cause) => new SkillStore.SkillStoreError({ operation: "release", cause }),
          ),
        );
    }
    yield* store.trash(name);
    yield* PubSub.publish(changed, undefined);
    yield* reconcileQuietly;
    return {};
  });

  const read = Effect.fn("SkillsManager.read")(function* (name: SkillName) {
    const skillMd = yield* store.readSkillMd(name).pipe(op("read"));
    return { skillMd };
  });
  const save = Effect.fn("SkillsManager.save")(function* (input: {
    readonly name: SkillName;
    readonly skillMd: string;
    readonly create: boolean;
  }) {
    const skill = yield* store
      .writeSkillMd(input.name, input.skillMd, { create: input.create })
      .pipe(op("save"));
    return yield* settle(skill);
  });
  const rename = Effect.fn("SkillsManager.rename")(function* (input: {
    readonly from: SkillName;
    readonly to: SkillName;
  }) {
    return yield* settle(yield* store.rename(input.from, input.to).pipe(op("rename")));
  });
  const setAgents = Effect.fn("SkillsManager.setAgents")(function* (input: {
    readonly name: SkillName;
    readonly agents: SkillAgentsTarget;
  }) {
    return yield* settle(yield* store.setAgents(input.name, input.agents).pipe(op("setAgents")));
  });
  const setMachines = Effect.fn("SkillsManager.setMachines")(function* (input: {
    readonly name: SkillName;
    readonly machines: SyncMachinesTarget;
  }) {
    return yield* settle(
      yield* store.setMachines(input.name, input.machines).pipe(op("setMachines")),
    );
  });
  const remove = Effect.fn("SkillsManager.remove")(function* (name: SkillName) {
    const entry = yield* store.trash(name).pipe(op("delete"));
    yield* PubSub.publish(changed, undefined);
    yield* reconcileQuietly;
    return entry;
  });
  const restore = Effect.fn("SkillsManager.restore")(function* (trashId: string) {
    return yield* settle(yield* store.restore(trashId).pipe(op("restore")));
  });
  const importApply = Effect.fn("SkillsManager.importApply")(function* (
    selections: ReadonlyArray<SkillImportSelection>,
  ) {
    const result = yield* importer.apply(selections).pipe(op("importApply"));
    if (result.imported.length > 0) yield* PubSub.publish(changed, undefined);
    return result;
  });
  const addZip = Effect.fn("SkillsManager.addZip")(function* (input: {
    readonly fileName: string;
    readonly contentBase64: string;
  }) {
    const bytes = yield* Effect.fromResult(Base64.decode(input.contentBase64)).pipe(
      Effect.mapError(() => new SkillsOperationError({ operation: "addZip", reason: "io" })),
    );
    const skill = yield* sources.fromZip({ fileName: input.fileName, bytes }).pipe(op("addZip"));
    return yield* settle(skill);
  });
  const addGithub = Effect.fn("SkillsManager.addGithub")(function* (input: {
    readonly url: string;
  }) {
    return yield* settle(yield* sources.fromGithub(input).pipe(op("addGithub")));
  });

  const release = Effect.fn("SkillsManager.release")(function* (name: SkillName) {
    return yield* releaseUnsafe(name).pipe(Effect.provide(services), op("release"));
  });

  return SkillsManager.of({
    list,
    read,
    save,
    rename,
    setAgents,
    setMachines,
    remove,
    restore,
    release,
    importScan: importer.scan.pipe(
      Effect.map((candidates) => ({ candidates })),
      op("importScan"),
    ),
    importApply,
    addZip,
    addGithub,
    reconcile: fanout.reconcile.pipe(
      Effect.map((statuses) => ({ statuses })),
      op("reconcile"),
    ),
    changes: Stream.fromPubSub(changed),
  });
});

/** Startup: drop expired trash, then link everything once. */
const startup = Effect.gen(function* () {
  const store = yield* SkillStore.SkillStore;
  const fanout = yield* SkillFanout.SkillFanout;
  yield* store.purgeTrash(yield* DateTime.now);
  yield* fanout.reconcile;
}).pipe(
  Effect.catch((error) =>
    Effect.logWarning("skills: startup reconcile failed").pipe(
      Effect.annotateLogs({ error: error._tag }),
    ),
  ),
);

export const layer = Layer.effect(
  SkillsManager,
  Effect.gen(function* () {
    const manager = yield* make;
    yield* Effect.forkScoped(startup);
    return manager;
  }),
);
