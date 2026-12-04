import {
  ManagedSkillOrigin,
  SkillAgentsTarget,
  SkillTrashEntry,
  SyncMachinesTarget,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

export const SkillMeta = Schema.Struct({
  agents: SkillAgentsTarget,
  machines: Schema.optionalKey(SyncMachinesTarget),
  origin: ManagedSkillOrigin,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type SkillMeta = typeof SkillMeta.Type;

/** Version vector: one counter per environment that changed the item. */
export const VersionVector = Schema.Record(Schema.String, Schema.Number);
export type VersionVector = typeof VersionVector.Type;

/** Per synced item (`skill:<name>`, `mcp:<name>`, `plugin:…`, `secret:…`). */
export const SyncItemMeta = Schema.Struct({
  version: VersionVector,
  contentHash: Schema.String,
  deleted: Schema.NullOr(Schema.Struct({ at: Schema.String, by: Schema.String })),
  /** The other side's state when versions were concurrent and contents differed. */
  conflict: Schema.optionalKey(
    Schema.Struct({
      fromEnvironmentId: Schema.String,
      version: VersionVector,
      contentHash: Schema.String,
      deleted: Schema.Boolean,
      at: Schema.String,
    }),
  ),
});
export type SyncItemMeta = typeof SyncItemMeta.Type;

export const SkillsStateDocument = Schema.Struct({
  version: Schema.Literal(1),
  skills: Schema.Record(Schema.String, SkillMeta),
  trash: Schema.Array(SkillTrashEntry),
  items: Schema.optionalKey(Schema.Record(Schema.String, SyncItemMeta)),
  /** T3's own per-plugin choices, by `plugin:<agent>:<key>`. */
  plugins: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ exposeSkills: Schema.Boolean })),
  ),
  peers: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ lastSyncAt: Schema.String, lastError: Schema.NullOr(Schema.String) }),
    ),
  ),
});
export type SkillsStateDocument = typeof SkillsStateDocument.Type;

const DocumentJson = Schema.fromJsonString(SkillsStateDocument);
const decodeDocument = Schema.decodeUnknownEffect(DocumentJson);
const encodeDocument = Schema.encodeEffect(DocumentJson);

const emptyDocument: SkillsStateDocument = { version: 1, skills: {}, trash: [] };

export class SkillsStateError extends Schema.TaggedError<SkillsStateError>()("SkillsStateError", {
  operation: Schema.Literals(["read", "write"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not ${this.operation} the skills state file.`;
  }
}

/** Owns `<stateDir>/skills-sync.json` and the lock every store mutation runs under. */
export class SkillsState extends Context.Service<
  SkillsState,
  {
    readonly stateDir: string;
    readonly read: Effect.Effect<SkillsStateDocument, SkillsStateError>;
    readonly write: (document: SkillsStateDocument) => Effect.Effect<void, SkillsStateError>;
    /** Serializes store mutations; not reentrant. */
    readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("t3/skillsSync/SkillsState") {}

const makeAt = Effect.fn("SkillsState.make")(function* (stateDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "skills-sync.json");
  const lock = yield* Semaphore.make(1);

  const read = Effect.gen(function* () {
    const exists = yield* fileSystem.exists(filePath);
    if (!exists) return emptyDocument;
    const contents = yield* fileSystem.readFileString(filePath);
    return yield* decodeDocument(contents);
  }).pipe(Effect.mapError((cause) => new SkillsStateError({ operation: "read", cause })));

  const write = Effect.fn("SkillsState.write")(
    function* (document: SkillsStateDocument) {
      const json = yield* encodeDocument(document);
      yield* fileSystem.makeDirectory(stateDir, { recursive: true });
      const temp = `${filePath}.${process.pid}.tmp`;
      yield* fileSystem.writeFileString(temp, `${json}\n`);
      yield* fileSystem.rename(temp, filePath);
    },
    Effect.mapError((cause) => new SkillsStateError({ operation: "write", cause })),
  );

  return SkillsState.of({
    stateDir,
    read,
    write,
    withLock: lock.withPermits(1),
  });
});

export const layerAt = (stateDir: string) => Layer.effect(SkillsState, makeAt(stateDir));

export const layer = Layer.effect(
  SkillsState,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* makeAt(config.stateDir);
  }),
);
