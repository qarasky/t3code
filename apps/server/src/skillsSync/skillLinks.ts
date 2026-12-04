// @effect-diagnostics nodeBuiltinImport:off -- Effect FileSystem.symlink cannot create Windows junctions.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { MANAGED_MARKER_FILE, hashSkillDirectory } from "./skillFiles.ts";

export class SkillLinkError extends Schema.TaggedError<SkillLinkError>()("SkillLinkError", {
  path: Schema.String,
  operation: Schema.Literals(["link", "copy", "remove"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not ${this.operation} a skill in an agent folder.`;
  }
}

export interface ManagedMarker {
  readonly store: string;
  readonly name: string;
  readonly contentHash: string;
}

export type AgentEntryState =
  | { readonly kind: "missing" }
  | { readonly kind: "linked" }
  | { readonly kind: "copied"; readonly contentHash: string; readonly markerHash: string }
  | { readonly kind: "broken" }
  | { readonly kind: "occupied" };

export type LinkFunction = (
  target: string,
  path: string,
  type: "dir" | "junction",
) => Promise<void>;

const FALLBACK_CODES = new Set(["EPERM", "EINVAL", "ENOTSUP", "EXDEV", "EACCES"]);

export function linkTypeFor(platform: NodeJS.Platform): "dir" | "junction" {
  return platform === "win32" ? "junction" : "dir";
}

const MarkerJson = Schema.fromJsonString(
  Schema.Struct({ store: Schema.String, name: Schema.String, contentHash: Schema.String }),
);
const decodeMarker = Schema.decodeUnknownOption(MarkerJson);
const encodeMarker = Schema.encodeEffect(MarkerJson);

const samePath = (path: Path.Path, left: string, right: string) =>
  path.resolve(left) === path.resolve(right);

/** Reads `<dir>/.t3-managed`; undefined when absent or not ours. */
export const readManagedMarker = Effect.fn("skillLinks.readMarker")(function* (dir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const contents = yield* fileSystem
    .readFileString(path.join(dir, MANAGED_MARKER_FILE))
    .pipe(Effect.option);
  if (contents._tag === "None") return undefined;
  const marker = decodeMarker(contents.value);
  return marker._tag === "Some" ? marker.value : undefined;
});

export const classifyAgentEntry = Effect.fn("skillLinks.classify")(function* (input: {
  readonly entryPath: string;
  readonly storeDir: string;
  readonly name: string;
}): Effect.fn.Return<AgentEntryState, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const info = yield* fileSystem.lstat(input.entryPath).pipe(Effect.option);
  if (info._tag === "None") return { kind: "missing" };
  const storeReal = yield* fileSystem
    .realPath(input.storeDir)
    .pipe(Effect.orElseSucceed(() => path.resolve(input.storeDir)));
  const insideStore = (target: string) =>
    [path.resolve(input.storeDir), storeReal].some(
      (root) => path.dirname(path.resolve(target)) === root,
    );

  if (info.value.type === "SymbolicLink") {
    const raw = yield* fileSystem.readLink(input.entryPath).pipe(Effect.option);
    if (raw._tag === "None") return { kind: "occupied" };
    // Windows junctions read back with a \\?\ prefix.
    const target = path.resolve(path.dirname(input.entryPath), raw.value.replace(/^\\\\\?\\/, ""));
    const resolved = yield* fileSystem.realPath(input.entryPath).pipe(Effect.option);
    if (resolved._tag === "None")
      return insideStore(target) ? { kind: "broken" } : { kind: "occupied" };
    const wanted = yield* fileSystem
      .realPath(path.join(input.storeDir, input.name))
      .pipe(Effect.orElseSucceed(() => path.join(storeReal, input.name)));
    if (samePath(path, resolved.value, wanted)) return { kind: "linked" };
    return insideStore(target) || insideStore(resolved.value)
      ? { kind: "broken" }
      : { kind: "occupied" };
  }

  if (info.value.type === "Directory") {
    const marker = yield* readManagedMarker(input.entryPath);
    if (
      marker !== undefined &&
      marker.name === input.name &&
      (samePath(path, marker.store, input.storeDir) || samePath(path, marker.store, storeReal))
    ) {
      const contentHash = yield* hashSkillDirectory(input.entryPath).pipe(
        Effect.orElseSucceed(() => ""),
      );
      return { kind: "copied", contentHash, markerHash: marker.contentHash };
    }
  }
  return { kind: "occupied" };
});

const errorCode = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause
    ? String((cause as { code: unknown }).code)
    : undefined;

const defaultLink: LinkFunction = (target, path, type) => NodeFSP.symlink(target, path, type);

/** Writes a marked copy of `storeDir/name` at `entryPath`. */
export const writeManagedCopy = Effect.fn("skillLinks.copy")(function* (input: {
  readonly storeDir: string;
  readonly name: string;
  readonly entryPath: string;
  readonly contentHash: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const marker: ManagedMarker = {
    store: input.storeDir,
    name: input.name,
    contentHash: input.contentHash,
  };
  yield* fileSystem.copy(path.join(input.storeDir, input.name), input.entryPath).pipe(
    Effect.andThen(encodeMarker(marker)),
    Effect.flatMap((json) =>
      fileSystem.writeFileString(path.join(input.entryPath, MANAGED_MARKER_FILE), `${json}\n`),
    ),
    Effect.mapError(
      (cause) => new SkillLinkError({ path: input.entryPath, operation: "copy", cause }),
    ),
  );
});

export const placeManagedEntry = Effect.fn("skillLinks.place")(function* (input: {
  readonly storeDir: string;
  readonly name: string;
  readonly entryPath: string;
  readonly contentHash: string;
  readonly link?: LinkFunction;
}): Effect.fn.Return<"linked" | "copied", SkillLinkError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  yield* fileSystem
    .makeDirectory(path.dirname(input.entryPath), { recursive: true })
    .pipe(
      Effect.mapError(
        (cause) => new SkillLinkError({ path: input.entryPath, operation: "link", cause }),
      ),
    );
  const link = input.link ?? defaultLink;
  const target = path.join(input.storeDir, input.name);
  const linked = yield* Effect.tryPromise({
    try: () => link(target, input.entryPath, linkTypeFor(platform)),
    catch: (cause) => new SkillLinkError({ path: input.entryPath, operation: "link", cause }),
  }).pipe(
    Effect.as(true),
    Effect.catchTags({
      SkillLinkError: (error) => {
        const code = errorCode(error.cause);
        return code !== undefined && FALLBACK_CODES.has(code)
          ? Effect.succeed(false)
          : Effect.fail(error);
      },
    }),
  );
  if (linked) return "linked";
  yield* writeManagedCopy(input);
  return "copied";
});

/** Moves `source` to a fresh folder under `trashDir`; rename, or copy and remove across devices. */
export const moveToTrash = Effect.fn("skillLinks.moveToTrash")(function* (
  source: string,
  trashDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const destination = path.join(trashDir, NodeCrypto.randomUUID(), path.basename(source));
  yield* fileSystem.makeDirectory(path.dirname(destination), { recursive: true });
  yield* fileSystem
    .rename(source, destination)
    .pipe(
      Effect.catch(() =>
        fileSystem
          .copy(source, destination)
          .pipe(Effect.andThen(fileSystem.remove(source, { recursive: true }))),
      ),
    );
  return destination;
});

export const removeManagedEntry = Effect.fn("skillLinks.remove")(function* (input: {
  readonly entryPath: string;
  readonly state: AgentEntryState;
  readonly trashDir: string;
}): Effect.fn.Return<"removed" | "trashed", SkillLinkError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const fail = (cause: unknown) =>
    new SkillLinkError({ path: input.entryPath, operation: "remove", cause });
  switch (input.state.kind) {
    case "linked":
    case "broken":
      // rm on a link removes the link itself, never the folder it points to.
      yield* fileSystem
        .remove(input.entryPath)
        .pipe(
          Effect.catch(() =>
            Effect.tryPromise({ try: () => NodeFSP.rmdir(input.entryPath), catch: fail }),
          ),
        );
      return "removed";
    case "copied":
      if (input.state.contentHash !== input.state.markerHash) {
        yield* moveToTrash(input.entryPath, input.trashDir).pipe(Effect.mapError(fail));
        return "trashed";
      }
      yield* fileSystem.remove(input.entryPath, { recursive: true }).pipe(Effect.mapError(fail));
      return "removed";
    case "missing":
    case "occupied":
      return yield* Effect.die(new Error(`refusing to remove an unmanaged entry`));
  }
});
