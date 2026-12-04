// @effect-diagnostics nodeBuiltinImport:off -- random trash ids; Effect has no uuid module.
import * as NodeCrypto from "node:crypto";

import {
  SkillName,
  type ManagedSkillOrigin,
  type SkillAgentsTarget,
  type SkillTrashEntry,
  type StoredSkill,
  type SyncMachinesTarget,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  SkillReadError,
  SkillTooLargeError,
  checkSkillFrontmatter,
  hashSkillDirectory,
  isManagedSkillName,
  setFrontmatterName,
} from "./skillFiles.ts";
import * as SkillsState from "./SkillsState.ts";

const TRASH_RETENTION_DAYS = 30;

export class SkillStoreError extends Schema.TaggedError<SkillStoreError>()("SkillStoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Skill store ${this.operation} failed.`;
  }
}

export class SkillExistsError extends Schema.TaggedError<SkillExistsError>()("SkillExistsError", {
  skillName: Schema.String,
}) {
  override get message(): string {
    return `A skill named ${this.skillName} already exists.`;
  }
}

export class SkillNotFoundError extends Schema.TaggedError<SkillNotFoundError>()(
  "SkillNotFoundError",
  { skillName: Schema.String },
) {
  override get message(): string {
    return `No managed skill named ${this.skillName}.`;
  }
}

export class SkillFrontmatterInvalidError extends Schema.TaggedError<SkillFrontmatterInvalidError>()(
  "SkillFrontmatterInvalidError",
  {
    skillName: Schema.String,
    problem: Schema.Literals(["missing", "malformed", "name-mismatch"]),
  },
) {
  override get message(): string {
    return `SKILL.md frontmatter for ${this.skillName} is ${this.problem}.`;
  }
}

export type SkillStoreFailure =
  | SkillStoreError
  | SkillsState.SkillsStateError
  | SkillReadError
  | SkillTooLargeError;

const TrashMetaJson = Schema.fromJsonString(SkillsState.SkillMeta);
const decodeTrashMeta = Schema.decodeUnknownOption(TrashMetaJson);
const encodeTrashMeta = Schema.encodeEffect(TrashMetaJson);

export class SkillStore extends Context.Service<
  SkillStore,
  {
    readonly storeDir: string;
    readonly trashDir: string;
    readonly list: Effect.Effect<ReadonlyArray<StoredSkill>, SkillStoreFailure>;
    readonly get: (
      name: SkillName,
    ) => Effect.Effect<StoredSkill, SkillStoreFailure | SkillNotFoundError>;
    readonly readSkillMd: (
      name: SkillName,
    ) => Effect.Effect<string, SkillStoreFailure | SkillNotFoundError>;
    readonly writeSkillMd: (
      name: SkillName,
      contents: string,
      options: { readonly create: boolean },
    ) => Effect.Effect<
      StoredSkill,
      SkillStoreFailure | SkillExistsError | SkillNotFoundError | SkillFrontmatterInvalidError
    >;
    readonly adoptDirectory: (
      name: SkillName,
      sourceDir: string,
      origin: ManagedSkillOrigin,
    ) => Effect.Effect<StoredSkill, SkillStoreFailure | SkillExistsError>;
    /** Replaces a skill's files with `sourceDir` (moved in); metadata other than origin stays. */
    readonly replaceDirectory: (
      name: SkillName,
      sourceDir: string,
      meta: Partial<SkillsState.SkillMeta>,
    ) => Effect.Effect<StoredSkill, SkillStoreFailure>;
    readonly setAgents: (
      name: SkillName,
      agents: SkillAgentsTarget,
    ) => Effect.Effect<StoredSkill, SkillStoreFailure | SkillNotFoundError>;
    readonly setMachines: (
      name: SkillName,
      machines: SyncMachinesTarget,
    ) => Effect.Effect<StoredSkill, SkillStoreFailure | SkillNotFoundError>;
    readonly rename: (
      from: SkillName,
      to: SkillName,
    ) => Effect.Effect<StoredSkill, SkillStoreFailure | SkillNotFoundError | SkillExistsError>;
    readonly trash: (
      name: SkillName,
    ) => Effect.Effect<SkillTrashEntry, SkillStoreFailure | SkillNotFoundError>;
    readonly restore: (
      trashId: string,
    ) => Effect.Effect<StoredSkill, SkillStoreFailure | SkillNotFoundError | SkillExistsError>;
    readonly listTrash: Effect.Effect<ReadonlyArray<SkillTrashEntry>, SkillStoreFailure>;
    readonly purgeTrash: (now: DateTime.Utc) => Effect.Effect<void, SkillStoreFailure>;
  }
>()("t3/skillsSync/SkillStore") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const state = yield* SkillsState.SkillsState;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const storeDir = path.join(state.stateDir, "skills");
  const trashDir = path.join(state.stateDir, "skills-trash");
  const skillDir = (name: string) => path.join(storeDir, name);

  const io =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((cause) => new SkillStoreError({ operation, cause })));

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const folderExists = (name: string) =>
    fileSystem.exists(path.join(skillDir(name), "SKILL.md")).pipe(io("exists"));

  const describe = Effect.fn("SkillStore.describe")(function* (
    name: SkillName,
    meta: SkillsState.SkillMeta,
  ) {
    const contents = yield* fileSystem
      .readFileString(path.join(skillDir(name), "SKILL.md"))
      .pipe(io("read"));
    const check = checkSkillFrontmatter(contents, name);
    const contentHash = yield* hashSkillDirectory(skillDir(name)).pipe(Effect.provide(services));
    const skill: StoredSkill = {
      name,
      description: check.kind === "ok" || check.kind === "name-mismatch" ? check.description : "",
      contentHash,
      frontmatter: check.kind,
      agents: meta.agents,
      machines: meta.machines ?? { mode: "all" },
      origin: meta.origin,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
    };
    return skill;
  });

  const defaultMeta = (origin: ManagedSkillOrigin, at: string): SkillsState.SkillMeta => ({
    agents: { mode: "all" },
    origin,
    createdAt: at,
    updatedAt: at,
  });

  const storedNames = Effect.gen(function* () {
    if (!(yield* fileSystem.exists(storeDir).pipe(io("list")))) return [];
    const entries = yield* fileSystem.readDirectoryEntries(storeDir).pipe(io("list"));
    const names: Array<SkillName> = [];
    for (const entry of entries) {
      if (entry.type !== "Directory" || !isManagedSkillName(entry.name)) continue;
      if (yield* folderExists(entry.name)) names.push(SkillName.make(entry.name));
    }
    return names.toSorted();
  });

  const listUnlocked = Effect.gen(function* () {
    const names = yield* storedNames;
    const document = yield* state.read;
    const at = yield* nowIso;
    let healed = false;
    const skills: Array<StoredSkill> = [];
    const metas = { ...document.skills };
    for (const name of names) {
      let meta = metas[name];
      if (meta === undefined) {
        meta = defaultMeta({ kind: "editor" }, at);
        metas[name] = meta;
        healed = true;
      }
      skills.push(yield* describe(name, meta));
    }
    if (healed) yield* state.write({ ...document, skills: metas });
    return skills;
  });

  const requireMeta = Effect.fn("SkillStore.requireMeta")(function* (name: SkillName) {
    if (!(yield* folderExists(name))) return yield* new SkillNotFoundError({ skillName: name });
    const document = yield* state.read;
    return {
      document,
      meta: document.skills[name] ?? defaultMeta({ kind: "editor" }, yield* nowIso),
    };
  });

  const updateMeta = Effect.fn("SkillStore.updateMeta")(function* (
    name: SkillName,
    change: Partial<SkillsState.SkillMeta>,
  ) {
    const { document, meta } = yield* requireMeta(name);
    const next = { ...meta, ...change, updatedAt: yield* nowIso };
    yield* state.write({ ...document, skills: { ...document.skills, [name]: next } });
    return yield* describe(name, next);
  });

  /** Moves a folder; rename, or copy and remove across devices. */
  const moveDirectory = Effect.fn("SkillStore.moveDirectory")(function* (from: string, to: string) {
    yield* fileSystem.makeDirectory(path.dirname(to), { recursive: true });
    yield* fileSystem
      .rename(from, to)
      .pipe(
        Effect.catch(() =>
          fileSystem
            .copy(from, to)
            .pipe(Effect.andThen(fileSystem.remove(from, { recursive: true }))),
        ),
      );
  }, io("move"));

  const get = Effect.fn("SkillStore.get")(function* (name: SkillName) {
    const { meta } = yield* requireMeta(name);
    return yield* describe(name, meta);
  });

  const readSkillMd = Effect.fn("SkillStore.readSkillMd")(function* (name: SkillName) {
    if (!(yield* folderExists(name))) return yield* new SkillNotFoundError({ skillName: name });
    return yield* fileSystem.readFileString(path.join(skillDir(name), "SKILL.md")).pipe(io("read"));
  });

  const writeSkillMd = (name: SkillName, contents: string, options: { readonly create: boolean }) =>
    state.withLock(
      Effect.gen(function* () {
        const check = checkSkillFrontmatter(contents, name);
        if (check.kind !== "ok") {
          return yield* new SkillFrontmatterInvalidError({ skillName: name, problem: check.kind });
        }
        const exists = yield* fileSystem.exists(skillDir(name)).pipe(io("exists"));
        if (options.create && exists) return yield* new SkillExistsError({ skillName: name });
        if (!options.create && !exists) return yield* new SkillNotFoundError({ skillName: name });
        yield* fileSystem.makeDirectory(skillDir(name), { recursive: true }).pipe(io("write"));
        yield* fileSystem
          .writeFileString(path.join(skillDir(name), "SKILL.md"), contents)
          .pipe(io("write"));
        if (options.create) {
          const document = yield* state.read;
          const meta = defaultMeta({ kind: "editor" }, yield* nowIso);
          yield* state.write({ ...document, skills: { ...document.skills, [name]: meta } });
          return yield* describe(name, meta);
        }
        return yield* updateMeta(name, {});
      }),
    );

  const adoptDirectory = (name: SkillName, sourceDir: string, origin: ManagedSkillOrigin) =>
    state.withLock(
      Effect.gen(function* () {
        if (yield* fileSystem.exists(skillDir(name)).pipe(io("exists"))) {
          return yield* new SkillExistsError({ skillName: name });
        }
        yield* moveDirectory(sourceDir, skillDir(name));
        const document = yield* state.read;
        const meta = defaultMeta(origin, yield* nowIso);
        yield* state.write({ ...document, skills: { ...document.skills, [name]: meta } });
        return yield* describe(name, meta);
      }),
    );

  const replaceDirectory = (
    name: SkillName,
    sourceDir: string,
    change: Partial<SkillsState.SkillMeta>,
  ) =>
    state.withLock(
      Effect.gen(function* () {
        const staging = path.join(trashDir, `.replace-${NodeCrypto.randomUUID()}`);
        if (yield* fileSystem.exists(skillDir(name)).pipe(io("exists"))) {
          yield* moveDirectory(skillDir(name), staging);
        }
        yield* moveDirectory(sourceDir, skillDir(name));
        yield* fileSystem.remove(staging, { recursive: true, force: true }).pipe(io("remove"));
        const document = yield* state.read;
        const at = yield* nowIso;
        const meta = {
          ...(document.skills[name] ?? defaultMeta({ kind: "editor" }, at)),
          ...change,
          updatedAt: at,
        };
        yield* state.write({ ...document, skills: { ...document.skills, [name]: meta } });
        return yield* describe(name, meta);
      }),
    );

  const rename = (from: SkillName, to: SkillName) =>
    state.withLock(
      Effect.gen(function* () {
        const { meta } = yield* requireMeta(from);
        if (yield* fileSystem.exists(skillDir(to)).pipe(io("exists"))) {
          return yield* new SkillExistsError({ skillName: to });
        }
        yield* moveDirectory(skillDir(from), skillDir(to));
        const skillMdPath = path.join(skillDir(to), "SKILL.md");
        const contents = yield* fileSystem.readFileString(skillMdPath).pipe(io("read"));
        yield* fileSystem
          .writeFileString(skillMdPath, setFrontmatterName(contents, to))
          .pipe(io("write"));
        const document = yield* state.read;
        const { [from]: _removed, ...rest } = document.skills;
        const next = { ...meta, updatedAt: yield* nowIso };
        yield* state.write({ ...document, skills: { ...rest, [to]: next } });
        return yield* describe(to, next);
      }),
    );

  const trash = (name: SkillName) =>
    state.withLock(
      Effect.gen(function* () {
        const { meta } = yield* requireMeta(name);
        const now = yield* DateTime.now;
        const trashId = `${name}-${DateTime.toEpochMillis(now)}-${NodeCrypto.randomUUID().slice(0, 8)}`;
        yield* moveDirectory(skillDir(name), path.join(trashDir, trashId, name));
        const metaJson = yield* encodeTrashMeta(meta).pipe(io("trash"));
        yield* fileSystem
          .writeFileString(path.join(trashDir, trashId, "meta.json"), metaJson)
          .pipe(io("trash"));
        const entry: SkillTrashEntry = { trashId, name, trashedAt: DateTime.formatIso(now) };
        const document = yield* state.read;
        const { [name]: _removed, ...rest } = document.skills;
        yield* state.write({ ...document, skills: rest, trash: [...document.trash, entry] });
        return entry;
      }),
    );

  const restore = (trashId: string) =>
    state.withLock(
      Effect.gen(function* () {
        const document = yield* state.read;
        const entry = document.trash.find((candidate) => candidate.trashId === trashId);
        if (entry === undefined) return yield* new SkillNotFoundError({ skillName: trashId });
        if (yield* fileSystem.exists(skillDir(entry.name)).pipe(io("exists"))) {
          return yield* new SkillExistsError({ skillName: entry.name });
        }
        const bucket = path.join(trashDir, trashId);
        const metaJson = yield* fileSystem
          .readFileString(path.join(bucket, "meta.json"))
          .pipe(Effect.option);
        const at = yield* nowIso;
        const decoded = metaJson._tag === "Some" ? decodeTrashMeta(metaJson.value) : undefined;
        const meta = {
          ...(decoded?._tag === "Some" ? decoded.value : defaultMeta({ kind: "editor" }, at)),
          updatedAt: at,
        };
        yield* moveDirectory(path.join(bucket, entry.name), skillDir(entry.name));
        yield* fileSystem.remove(bucket, { recursive: true, force: true }).pipe(io("restore"));
        yield* state.write({
          ...document,
          skills: { ...document.skills, [entry.name]: meta },
          trash: document.trash.filter((candidate) => candidate.trashId !== trashId),
        });
        return yield* describe(entry.name, meta);
      }),
    );

  const listTrash = state.read.pipe(Effect.map((document) => document.trash));

  const purgeTrash = (now: DateTime.Utc) =>
    state.withLock(
      Effect.gen(function* () {
        const document = yield* state.read;
        const cutoff = DateTime.subtract(now, { days: TRASH_RETENTION_DAYS });
        const expired = document.trash.filter((entry) =>
          DateTime.isLessThan(DateTime.makeUnsafe(entry.trashedAt), cutoff),
        );
        if (expired.length === 0) return;
        for (const entry of expired) {
          yield* fileSystem
            .remove(path.join(trashDir, entry.trashId), { recursive: true, force: true })
            .pipe(io("purge"));
        }
        const expiredIds = new Set(expired.map((entry) => entry.trashId));
        yield* state.write({
          ...document,
          trash: document.trash.filter((entry) => !expiredIds.has(entry.trashId)),
        });
      }),
    );

  const setAgents = Effect.fn("SkillStore.setAgents")(function* (
    name: SkillName,
    agents: SkillAgentsTarget,
  ) {
    return yield* state.withLock(updateMeta(name, { agents }));
  });
  const setMachines = Effect.fn("SkillStore.setMachines")(function* (
    name: SkillName,
    machines: SyncMachinesTarget,
  ) {
    return yield* state.withLock(updateMeta(name, { machines }));
  });

  return SkillStore.of({
    storeDir,
    trashDir,
    list: state.withLock(listUnlocked),
    get,
    readSkillMd,
    writeSkillMd,
    adoptDirectory,
    replaceDirectory,
    setAgents,
    setMachines,
    rename,
    trash,
    restore,
    listTrash,
    purgeTrash,
  });
});

export const layer = Layer.effect(SkillStore, make);
