// @effect-diagnostics nodeBuiltinImport:off -- sha256 for conflict file names.
import * as NodeCrypto from "node:crypto";

import {
  SYNC_PROTOCOL_VERSION,
  SyncPayload,
  type SyncApplyEntry,
  type SyncApplyResult,
  type SyncConflict,
  type SyncManifest,
  type SyncManifestEntry,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SkillsState from "./SkillsState.ts";
import {
  bumpVersion,
  bySyncItemRank,
  compareVersions,
  mergeVersions,
} from "@t3tools/shared/skillsSyncVersions";

export class SyncWriteError extends Schema.TaggedError<SyncWriteError>()("SyncWriteError", {
  itemKind: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not apply a synced ${this.itemKind}.`;
  }
}

/** One kind of synced item: skills, MCP servers, plugins or secrets. */
export interface SyncItemProvider {
  readonly prefix: "skill" | "mcp" | "plugin" | "secret";
  /** Which ids this provider answers for, when several share a prefix; default: the prefix. */
  readonly owns?: (id: string) => boolean;
  /** Secrets travel only server to server over a peer link, never through a client. */
  readonly secret: boolean;
  /**
   * The items as they are on this machine now, with a hash that is stable across machines;
   * `undefined` when they cannot be read now, so that nothing is taken for deleted.
   */
  readonly list: Effect.Effect<
    ReadonlyArray<{ readonly id: string; readonly contentHash: string }> | undefined
  >;
  readonly read: (id: string) => Effect.Effect<SyncPayload | undefined>;
  readonly write: (
    id: string,
    payload: SyncPayload,
    fromEnvironmentId: string,
  ) => Effect.Effect<void, SyncWriteError>;
  readonly remove: (id: string) => Effect.Effect<void, SyncWriteError>;
  /** Called once after a batch that changed items of this kind. */
  readonly afterApply?: Effect.Effect<void>;
}

export class SyncProviders extends Context.Service<
  SyncProviders,
  { readonly providers: ReadonlyArray<SyncItemProvider> }
>()("t3/skillsSync/SyncEngine/SyncProviders") {}

export class SyncEngine extends Context.Service<
  SyncEngine,
  {
    readonly environmentId: Effect.Effect<string>;
    readonly manifest: (options: {
      readonly secrets: boolean;
    }) => Effect.Effect<SyncManifest, SkillsState.SkillsStateError>;
    readonly fetch: (
      ids: ReadonlyArray<string>,
      options: { readonly secrets: boolean },
    ) => Effect.Effect<ReadonlyArray<SyncApplyEntry>, SkillsState.SkillsStateError>;
    readonly apply: (
      fromEnvironmentId: string,
      entries: ReadonlyArray<SyncApplyEntry>,
      options: { readonly secrets: boolean },
    ) => Effect.Effect<SyncApplyResult, SkillsState.SkillsStateError>;
    readonly conflicts: Effect.Effect<ReadonlyArray<SyncConflict>, SkillsState.SkillsStateError>;
    readonly resolveConflict: (
      id: string,
      keep: "local" | "remote",
    ) => Effect.Effect<boolean, SkillsState.SkillsStateError | SyncWriteError>;
    /** Emits after a remote change was applied here. */
    readonly applied: Stream.Stream<void>;
  }
>()("t3/skillsSync/SyncEngine") {}

const ConflictPayloadJson = Schema.fromJsonString(SyncPayload);
const decodeConflictPayload = Schema.decodeUnknownOption(ConflictPayloadJson);
const encodeConflictPayload = Schema.encodeEffect(ConflictPayloadJson);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const state = yield* SkillsState.SkillsState;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const { providers } = yield* SyncProviders;
  const lock = yield* Semaphore.make(1);
  const appliedHub = yield* PubSub.unbounded<void>();
  const conflictsDir = path.join(state.stateDir, "skills-conflicts");
  const environmentId = identity.getEnvironmentId.pipe(Effect.map((id) => id as string));

  const providerFor = (id: string) =>
    providers.find((provider) =>
      provider.owns ? provider.owns(id) : id.startsWith(`${provider.prefix}:`),
    );
  const conflictFile = (id: string) =>
    path.join(conflictsDir, `${NodeCrypto.createHash("sha256").update(id).digest("hex")}.json`);
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  /** Bumps this machine's counter for every item whose content changed since the last look. */
  const refreshUnlocked = Effect.gen(function* () {
    const me = yield* environmentId;
    const current = new Map<string, string>();
    const unavailable = new Set<SyncItemProvider>();
    for (const provider of providers) {
      const items = yield* provider.list;
      if (items === undefined) unavailable.add(provider);
      else for (const item of items) current.set(item.id, item.contentHash);
    }
    const at = yield* nowIso;
    yield* state.withLock(
      Effect.gen(function* () {
        const document = yield* state.read;
        const items = { ...document.items };
        let changed = false;
        for (const [id, contentHash] of current) {
          const meta = items[id];
          if (meta === undefined || meta.deleted !== null || meta.contentHash !== contentHash) {
            items[id] = {
              ...meta,
              version: bumpVersion(meta?.version ?? {}, me),
              contentHash,
              deleted: null,
            };
            changed = true;
          }
        }
        for (const [id, meta] of Object.entries(items)) {
          const provider = providerFor(id);
          if (meta.deleted !== null || current.has(id) || provider === undefined) continue;
          if (unavailable.has(provider)) continue;
          items[id] = { ...meta, version: bumpVersion(meta.version, me), deleted: { at, by: me } };
          changed = true;
        }
        if (changed) yield* state.write({ ...document, items });
      }),
    );
  });

  const toEntry = (id: string, meta: SkillsState.SyncItemMeta): SyncManifestEntry => ({
    id,
    version: meta.version,
    contentHash: meta.contentHash,
    deleted: meta.deleted !== null,
  });

  const visible = (id: string, secrets: boolean) => {
    const provider = providerFor(id);
    return provider !== undefined && (secrets || !provider.secret);
  };

  const manifest = Effect.fn("SyncEngine.manifest")(function* (options: {
    readonly secrets: boolean;
  }) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* refreshUnlocked;
        const document = yield* state.read;
        const entries = Object.entries(document.items ?? {})
          .filter(([id]) => visible(id, options.secrets))
          .map(([id, meta]) => toEntry(id, meta));
        const result: SyncManifest = {
          protocol: SYNC_PROTOCOL_VERSION,
          environmentId: yield* environmentId,
          entries,
        };
        return result;
      }),
    );
  });

  const fetch = Effect.fn("SyncEngine.fetch")(function* (
    ids: ReadonlyArray<string>,
    options: { readonly secrets: boolean },
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* refreshUnlocked;
        const document = yield* state.read;
        const entries: Array<SyncApplyEntry> = [];
        for (const id of ids) {
          const meta = document.items?.[id];
          const provider = providerFor(id);
          if (meta === undefined || provider === undefined || !visible(id, options.secrets)) {
            continue;
          }
          const payload = meta.deleted === null ? yield* provider.read(id) : undefined;
          entries.push({ ...toEntry(id, meta), ...(payload ? { payload } : {}) });
        }
        return entries;
      }),
    );
  });

  /** Hash of the item as it now is here, after a write. */
  const localHash = Effect.fn("SyncEngine.localHash")(function* (
    provider: SyncItemProvider,
    id: string,
  ) {
    const items = yield* provider.list;
    return items?.find((item) => item.id === id)?.contentHash;
  });

  const setMeta = (id: string, meta: SkillsState.SyncItemMeta | undefined) =>
    state.withLock(
      Effect.gen(function* () {
        const document = yield* state.read;
        const items = { ...document.items };
        if (meta === undefined) delete items[id];
        else items[id] = meta;
        yield* state.write({ ...document, items });
      }),
    );

  const apply = Effect.fn("SyncEngine.apply")(function* (
    fromEnvironmentId: string,
    entries: ReadonlyArray<SyncApplyEntry>,
    options: { readonly secrets: boolean },
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* refreshUnlocked;
        const result = {
          applied: [] as Array<string>,
          conflicts: [] as Array<string>,
          needPayload: [] as Array<string>,
          failed: [] as Array<string>,
        };
        const touched = new Set<SyncItemProvider>();
        for (const entry of entries.toSorted(bySyncItemRank)) {
          const provider = providerFor(entry.id);
          if (provider === undefined || (provider.secret && !options.secrets)) {
            result.failed.push(entry.id);
            continue;
          }
          const document = yield* state.read;
          const local = document.items?.[entry.id];
          const order =
            local === undefined ? "before" : compareVersions(local.version, entry.version);
          if (order === "equal" || order === "after") continue;
          const remoteDeleted = entry.deleted;
          const sameContent =
            local !== undefined &&
            local.contentHash === entry.contentHash &&
            (local.deleted !== null) === remoteDeleted;
          if (order === "concurrent" && sameContent) {
            yield* setMeta(entry.id, {
              ...local,
              version: mergeVersions(local.version, entry.version),
            });
            result.applied.push(entry.id);
            continue;
          }
          if (!remoteDeleted && entry.payload === undefined) {
            result.needPayload.push(entry.id);
            continue;
          }
          if (order === "concurrent" && local !== undefined) {
            if (entry.payload !== undefined) {
              const json = yield* encodeConflictPayload(entry.payload).pipe(Effect.orDie);
              yield* fileSystem.makeDirectory(conflictsDir, { recursive: true }).pipe(Effect.orDie);
              yield* fileSystem.writeFileString(conflictFile(entry.id), json).pipe(Effect.orDie);
            }
            yield* setMeta(entry.id, {
              ...local,
              conflict: {
                fromEnvironmentId,
                version: entry.version,
                contentHash: entry.contentHash,
                deleted: remoteDeleted,
                at: yield* nowIso,
              },
            });
            result.conflicts.push(entry.id);
            continue;
          }
          // The remote side has seen everything this side has: take its state.
          const written = yield* (
            remoteDeleted
              ? local === undefined || local.deleted !== null
                ? Effect.void
                : provider.remove(entry.id)
              : provider.write(entry.id, entry.payload!, fromEnvironmentId)
          ).pipe(
            Effect.as(true),
            Effect.catchTags({
              SyncWriteError: (error) =>
                Effect.logWarning("skills sync: could not apply an item").pipe(
                  Effect.annotateLogs({ kind: error.itemKind }),
                  Effect.as(false),
                ),
            }),
          );
          if (!written) {
            result.failed.push(entry.id);
            continue;
          }
          touched.add(provider);
          if (local?.conflict !== undefined) {
            yield* fileSystem.remove(conflictFile(entry.id), { force: true }).pipe(Effect.ignore);
          }
          const hashHere = remoteDeleted ? entry.contentHash : yield* localHash(provider, entry.id);
          yield* setMeta(entry.id, {
            version: entry.version,
            contentHash: hashHere ?? entry.contentHash,
            deleted: remoteDeleted ? { at: yield* nowIso, by: fromEnvironmentId } : null,
          });
          result.applied.push(entry.id);
        }
        for (const provider of touched) if (provider.afterApply) yield* provider.afterApply;
        if (result.applied.length > 0) yield* PubSub.publish(appliedHub, undefined);
        const done: SyncApplyResult = result;
        return done;
      }),
    );
  });

  const conflicts = state.read.pipe(
    Effect.map((document) =>
      Object.entries(document.items ?? {}).flatMap(([id, meta]): Array<SyncConflict> =>
        meta.conflict === undefined
          ? []
          : [
              {
                id,
                fromEnvironmentId: meta.conflict.fromEnvironmentId,
                localDeleted: meta.deleted !== null,
                remoteDeleted: meta.conflict.deleted,
                at: meta.conflict.at,
              },
            ],
      ),
    ),
  );

  const resolveConflict = Effect.fn("SyncEngine.resolveConflict")(function* (
    id: string,
    keep: "local" | "remote",
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const me = yield* environmentId;
        const document = yield* state.read;
        const meta = document.items?.[id];
        const provider = providerFor(id);
        if (meta?.conflict === undefined || provider === undefined) return false;
        const conflict = meta.conflict;
        let deleted = meta.deleted;
        if (keep === "remote") {
          if (conflict.deleted) {
            if (meta.deleted === null) yield* provider.remove(id);
            deleted = { at: yield* nowIso, by: me };
          } else {
            const json = yield* fileSystem
              .readFileString(conflictFile(id))
              .pipe(Effect.orElseSucceed(() => ""));
            const payload = decodeConflictPayload(json);
            if (payload._tag === "None") return false;
            yield* provider.write(id, payload.value, conflict.fromEnvironmentId);
            deleted = null;
          }
          if (provider.afterApply) yield* provider.afterApply;
        }
        const hashHere =
          deleted === null
            ? ((yield* localHash(provider, id)) ?? meta.contentHash)
            : meta.contentHash;
        const { conflict: _resolved, ...rest } = meta;
        yield* setMeta(id, {
          ...rest,
          version: bumpVersion(mergeVersions(meta.version, conflict.version), me),
          contentHash: hashHere,
          deleted,
        });
        yield* fileSystem.remove(conflictFile(id), { force: true }).pipe(Effect.ignore);
        yield* PubSub.publish(appliedHub, undefined);
        return true;
      }),
    );
  });

  return SyncEngine.of({
    environmentId,
    manifest,
    fetch,
    apply,
    conflicts,
    resolveConflict,
    applied: Stream.fromPubSub(appliedHub),
  });
});

export const layer = Layer.effect(SyncEngine, make);
