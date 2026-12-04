// @effect-diagnostics nodeBuiltinImport:off -- sha256 and random staging names.
import * as NodeCrypto from "node:crypto";

import {
  SkillName,
  type SkillAgentsTarget,
  type StoredSkill,
  type SyncMachinesTarget,
  type SyncPayload,
} from "@t3tools/contracts";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  SKILL_MAX_BYTES,
  SKILL_MAX_FILES,
  isManagedSkillName,
  listSkillFiles,
} from "./skillFiles.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillStore from "./SkillStore.ts";
import { SyncWriteError, type SyncItemProvider } from "./SyncEngine.ts";

const PREFIX = "skill:";

function agentsKey(agents: SkillAgentsTarget): string {
  return agents.mode === "all" ? "all" : `only:${agents.agents.toSorted().join(",")}`;
}

function machinesKey(machines: SyncMachinesTarget): string {
  return machines.mode === "all" ? "all" : `${machines.mode}:${machines.ids.toSorted().join(",")}`;
}

/** What a skill is across machines: its files and where it goes. */
function skillItemHash(skill: StoredSkill): string {
  return NodeCrypto.createHash("sha256")
    .update(`${skill.contentHash}\n${agentsKey(skill.agents)}\n${machinesKey(skill.machines)}`)
    .digest("hex");
}

/** A relative path inside a skill that cannot climb out of it. */
export function isSafeSkillFilePath(relative: string): boolean {
  if (relative.length === 0 || relative.length > 512) return false;
  if (relative.startsWith("/") || relative.includes("\\") || relative.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(relative)) return false;
  return relative
    .split("/")
    .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export const makeSkillSyncProvider = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* SkillStore.SkillStore;
  const fanout = yield* SkillFanout.SkillFanout;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const stagingRoot = path.join(path.dirname(store.storeDir), "skills-staging");

  const nameOf = (id: string) => {
    const name = id.slice(PREFIX.length);
    return isManagedSkillName(name) ? SkillName.make(name) : undefined;
  };
  const writeError = (cause?: unknown) => new SyncWriteError({ itemKind: "skill", cause });

  const list = store.list.pipe(
    Effect.map((skills) =>
      skills.map((skill) => ({ id: `${PREFIX}${skill.name}`, contentHash: skillItemHash(skill) })),
    ),
    Effect.orElseSucceed(() => undefined),
  );

  const read = Effect.fn("SkillSyncProvider.read")(function* (id: string) {
    const name = nameOf(id);
    if (name === undefined) return undefined;
    return yield* Effect.gen(function* () {
      const skill = yield* store.get(name);
      const dir = path.join(store.storeDir, name);
      const files = [];
      for (const file of yield* listSkillFiles(dir)) {
        const bytes = yield* fileSystem.readFile(path.join(dir, file.relative));
        files.push({ path: file.relative, contentBase64: Base64.encode(bytes) });
      }
      const payload: SyncPayload = {
        kind: "skill",
        files,
        agents: skill.agents,
        machines: skill.machines,
      };
      return payload;
    }).pipe(
      Effect.provide(services),
      Effect.orElseSucceed(() => undefined),
    );
  });

  const write = Effect.fn("SkillSyncProvider.write")(function* (
    id: string,
    payload: SyncPayload,
    fromEnvironmentId: string,
  ) {
    const name = nameOf(id);
    if (name === undefined || payload.kind !== "skill") return yield* writeError();
    if (payload.files.length > SKILL_MAX_FILES) return yield* writeError();
    if (!payload.files.some((file) => file.path === "SKILL.md")) return yield* writeError();
    const staging = path.join(stagingRoot, `sync-${NodeCrypto.randomUUID()}`);
    const dir = path.join(staging, name);
    yield* Effect.gen(function* () {
      let bytes = 0;
      yield* fileSystem.makeDirectory(dir, { recursive: true });
      for (const file of payload.files) {
        if (!isSafeSkillFilePath(file.path)) return yield* writeError();
        const contents = yield* Effect.fromResult(Base64.decode(file.contentBase64)).pipe(
          Effect.mapError(writeError),
        );
        bytes += contents.byteLength;
        if (bytes > SKILL_MAX_BYTES) return yield* writeError();
        const target = path.join(dir, ...file.path.split("/"));
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
        yield* fileSystem.writeFile(target, contents);
      }
      const existing = yield* store.get(name).pipe(Effect.option);
      yield* store.replaceDirectory(name, dir, {
        agents: payload.agents,
        machines: payload.machines,
        ...(existing._tag === "None" ? { origin: { kind: "sync", fromEnvironmentId } } : {}),
      });
    }).pipe(
      Effect.mapError((cause) => (cause._tag === "SyncWriteError" ? cause : writeError(cause))),
      Effect.ensuring(
        fileSystem.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });

  const remove = Effect.fn("SkillSyncProvider.remove")(function* (id: string) {
    const name = nameOf(id);
    if (name === undefined) return yield* writeError();
    yield* store
      .trash(name)
      .pipe(
        Effect.catchTags({ SkillNotFoundError: () => Effect.void }),
        Effect.mapError(writeError),
      );
  });

  const provider: SyncItemProvider = {
    prefix: "skill",
    secret: false,
    list,
    read,
    write,
    remove,
    afterApply: fanout.reconcile.pipe(Effect.ignore),
  };
  return provider;
});
