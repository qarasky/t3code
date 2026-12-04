// @effect-diagnostics nodeBuiltinImport:off -- sha256 over skill files; Effect has no hashing module.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseYamlDocument } from "yaml";

export const MANAGED_MARKER_FILE = ".t3-managed";
export const SKILL_MAX_BYTES = 20 * 1024 * 1024;
export const SKILL_MAX_FILES = 2_000;

const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Same block Claude accepts; see ClaudeSkills.ts.
const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

export class SkillReadError extends Schema.TaggedError<SkillReadError>()("SkillReadError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not read the skill folder.";
  }
}

export class SkillTooLargeError extends Schema.TaggedError<SkillTooLargeError>()(
  "SkillTooLargeError",
  { path: Schema.String, limit: Schema.Literals(["bytes", "files"]) },
) {
  override get message(): string {
    return this.limit === "bytes"
      ? "The skill is larger than 20 MB."
      : "The skill has more than 2,000 files.";
  }
}

export function isManagedSkillName(name: string): boolean {
  return SKILL_NAME_PATTERN.test(name) && name !== "." && name !== "..";
}

export type SkillFrontmatterCheck =
  | { readonly kind: "ok"; readonly name: string; readonly description: string }
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | { readonly kind: "name-mismatch"; readonly name: string; readonly description: string };

export function checkSkillFrontmatter(skillMd: string, folderName: string): SkillFrontmatterCheck {
  const match = FRONTMATTER_PATTERN.exec(skillMd);
  if (!match) return { kind: "missing" };
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(match[1] ?? "");
  } catch {
    return { kind: "malformed" };
  }
  if (parsed === null || parsed === undefined) parsed = {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "malformed" };
  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  return name === folderName
    ? { kind: "ok", name, description }
    : { kind: "name-mismatch", name, description };
}

/** Rewrites or inserts the `name:` line; every other byte stays as it was. */
export function setFrontmatterName(skillMd: string, name: string): string {
  const match = FRONTMATTER_PATTERN.exec(skillMd);
  if (!match) return `---\nname: ${name}\n---\n${skillMd}`;
  const newline = match[0].includes("\r\n") ? "\r\n" : "\n";
  const block = match[1] ?? "";
  const lines = block.split(/\r?\n/);
  const nameLine = lines.findIndex((line) => /^name\s*:/.test(line));
  if (nameLine === -1) lines.unshift(`name: ${name}`);
  else lines[nameLine] = `name: ${name}`;
  const opening = skillMd.slice(0, match[0].indexOf(block));
  const closing = match[0].slice(match[0].indexOf(block) + block.length);
  return `${opening}${lines.join(newline)}${closing}${skillMd.slice(match[0].length)}`;
}

/** Regular files under `dir`, relative, sorted; symlinks are skipped, never followed. */
export const listSkillFiles = Effect.fn("skillFiles.list")(function* (dir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<{ readonly relative: string; readonly size: number }> = [];
  let bytes = 0;
  const walk: (relative: string) => Effect.Effect<void, SkillReadError | SkillTooLargeError> =
    Effect.fn("skillFiles.walk")(function* (relative: string) {
      const entries = yield* fileSystem
        .readDirectoryEntries(path.join(dir, relative))
        .pipe(Effect.mapError((cause) => new SkillReadError({ path: dir, cause })));
      for (const entry of entries) {
        const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (entry.type === "Directory") {
          yield* walk(child);
        } else if (entry.type === "File") {
          if (
            entry.name === ".DS_Store" ||
            (relative === "" && entry.name === MANAGED_MARKER_FILE)
          ) {
            continue;
          }
          const info = yield* fileSystem
            .stat(path.join(dir, child))
            .pipe(Effect.mapError((cause) => new SkillReadError({ path: dir, cause })));
          const size = Number(info.size);
          bytes += size;
          files.push({ relative: child, size });
          if (files.length > SKILL_MAX_FILES) {
            return yield* new SkillTooLargeError({ path: dir, limit: "files" });
          }
          if (bytes > SKILL_MAX_BYTES) {
            return yield* new SkillTooLargeError({ path: dir, limit: "bytes" });
          }
        }
      }
    });
  yield* walk("");
  return files.toSorted((left, right) =>
    left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0,
  );
});

/** sha256 over sorted `relativePath\0size\0bytes` of regular files. */
export const hashSkillDirectory = Effect.fn("skillFiles.hash")(function* (dir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* listSkillFiles(dir);
  const hash = NodeCrypto.createHash("sha256");
  for (const file of files) {
    const bytes = yield* fileSystem
      .readFile(path.join(dir, file.relative))
      .pipe(Effect.mapError((cause) => new SkillReadError({ path: dir, cause })));
    hash.update(`${file.relative}\0${bytes.byteLength}\0`);
    hash.update(bytes);
  }
  return hash.digest("hex");
});
