import {
  SYNC_PROTOCOL_VERSION,
  type SyncApplyEntry,
  type SyncApplyResult,
  type SyncManifest,
  type SyncManifestEntry,
  type SyncVersion,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

/** How `local` relates to `remote`: "before" means remote has seen everything local has. */
export type VersionOrder = "equal" | "before" | "after" | "concurrent";

export function compareVersions(local: SyncVersion, remote: SyncVersion): VersionOrder {
  let localAhead = false;
  let remoteAhead = false;
  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const left = local[key] ?? 0;
    const right = remote[key] ?? 0;
    if (left > right) localAhead = true;
    if (right > left) remoteAhead = true;
  }
  if (localAhead && remoteAhead) return "concurrent";
  if (localAhead) return "after";
  if (remoteAhead) return "before";
  return "equal";
}

export function mergeVersions(left: SyncVersion, right: SyncVersion): SyncVersion {
  const merged: Record<string, number> = { ...left };
  for (const [key, counter] of Object.entries(right)) {
    merged[key] = Math.max(merged[key] ?? 0, counter);
  }
  return merged;
}

export function bumpVersion(version: SyncVersion, environmentId: string): SyncVersion {
  return { ...version, [environmentId]: (version[environmentId] ?? 0) + 1 };
}

/** Entries in `remote` that `local` should take or look at: newer there, or concurrent and different. */
function entriesToPull(
  local: ReadonlyArray<SyncManifestEntry>,
  remote: ReadonlyArray<SyncManifestEntry>,
): ReadonlyArray<SyncManifestEntry> {
  const byId = new Map(local.map((entry) => [entry.id, entry]));
  return remote.filter((entry) => {
    const mine = byId.get(entry.id);
    if (mine === undefined) return true;
    const order = compareVersions(mine.version, entry.version);
    if (order === "before") return true;
    return (
      order === "concurrent" &&
      (mine.contentHash !== entry.contentHash || mine.deleted !== entry.deleted)
    );
  });
}

const ITEM_RANK: Record<string, number> = { skill: 0, mcp: 1, plugin: 2, secret: 3 };

/** Servers before their secrets, so a secret finds the variable it belongs to. */
export function bySyncItemRank<A extends { readonly id: string }>(left: A, right: A): number {
  const rank = (id: string) => ITEM_RANK[id.slice(0, id.indexOf(":"))] ?? 9;
  return rank(left.id) - rank(right.id);
}

/** One side of a sync round: this machine's engine, a peer over HTTP, or a client's connection. */
export interface SyncEndpoint<E> {
  readonly manifest: Effect.Effect<SyncManifest, E>;
  readonly fetch: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<SyncApplyEntry>, E>;
  readonly apply: (
    fromEnvironmentId: string,
    entries: ReadonlyArray<SyncApplyEntry>,
  ) => Effect.Effect<SyncApplyResult, E>;
}

export interface SyncRoundResult {
  readonly pulled: number;
  readonly pushed: number;
  readonly conflicts: number;
  readonly failed: number;
  /** The other side speaks another protocol version; nothing was exchanged. */
  readonly incompatible: boolean;
}

/** Keeps one request well under a peer's body limit. */
const CHUNK_BYTES = 24 * 1024 * 1024;
const CHUNK_ITEMS = 25;

function payloadSize(entry: SyncApplyEntry): number {
  const payload = entry.payload;
  if (payload === undefined) return 256;
  switch (payload.kind) {
    case "skill":
      return payload.files.reduce(
        (sum, file) => sum + file.contentBase64.length + file.path.length,
        256,
      );
    case "secret":
      return payload.value.length + 256;
    default:
      return 4096;
  }
}

function chunk<A>(items: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> {
  const chunks: Array<ReadonlyArray<A>> = [];
  for (let index = 0; index < items.length; index += size)
    chunks.push(items.slice(index, index + size));
  return chunks;
}

/** Sends `ids` from `from` to `to` in batches that stay under the size cap. */
const transfer = Effect.fn("skillsSync.transfer")(function* <E1, E2>(
  from: SyncEndpoint<E1>,
  fromEnvironmentId: string,
  to: SyncEndpoint<E2>,
  ids: ReadonlyArray<string>,
) {
  let applied = 0;
  let conflicts = 0;
  let failed = 0;
  for (const idChunk of chunk(ids, CHUNK_ITEMS)) {
    const entries = yield* from.fetch(idChunk);
    let batch: Array<SyncApplyEntry> = [];
    let bytes = 0;
    const flush = Effect.gen(function* () {
      if (batch.length === 0) return;
      const result = yield* to.apply(fromEnvironmentId, batch);
      applied += result.applied.length;
      conflicts += result.conflicts.length;
      failed += result.failed.length + result.needPayload.length;
      batch = [];
      bytes = 0;
    });
    for (const entry of entries) {
      const size = payloadSize(entry);
      if (batch.length > 0 && bytes + size > CHUNK_BYTES) yield* flush;
      batch.push(entry);
      bytes += size;
    }
    yield* flush;
  }
  return { applied, conflicts, failed };
});

/** Pulls what `remote` has newer, then pushes what `local` has newer. */
export const syncRound = Effect.fn("skillsSync.round")(function* <E1, E2>(
  local: SyncEndpoint<E1>,
  remote: SyncEndpoint<E2>,
) {
  const theirs = yield* remote.manifest;
  if (theirs.protocol !== SYNC_PROTOCOL_VERSION) {
    const skipped: SyncRoundResult = {
      pulled: 0,
      pushed: 0,
      conflicts: 0,
      failed: 0,
      incompatible: true,
    };
    return skipped;
  }
  const before = yield* local.manifest;
  const pull = yield* transfer(
    remote,
    theirs.environmentId,
    local,
    [...entriesToPull(before.entries, theirs.entries)]
      .sort(bySyncItemRank)
      .map((entry) => entry.id),
  );
  const mine = yield* local.manifest;
  const push = yield* transfer(
    local,
    mine.environmentId,
    remote,
    [...entriesToPull(theirs.entries, mine.entries)].sort(bySyncItemRank).map((entry) => entry.id),
  );
  const result: SyncRoundResult = {
    pulled: pull.applied,
    pushed: push.applied,
    conflicts: pull.conflicts + push.conflicts,
    failed: pull.failed + push.failed,
    incompatible: false,
  };
  return result;
});
