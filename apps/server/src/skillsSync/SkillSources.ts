import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import { SkillName, type StoredSkill } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../processRunner.ts";
import { openZipArchive } from "../zipArchive.ts";
import {
  SKILL_MAX_BYTES,
  SKILL_MAX_FILES,
  checkSkillFrontmatter,
  isManagedSkillName,
  listSkillFiles,
  setFrontmatterName,
} from "./skillFiles.ts";
import * as SkillStore from "./SkillStore.ts";

export const SkillSourceReason = Schema.Literals([
  "too-large",
  "no-skill-md",
  "frontmatter",
  "unsafe-path",
  "exists",
  "bad-url",
  "git-failed",
  "io",
]);

export class SkillSourceError extends Schema.TaggedError<SkillSourceError>()("SkillSourceError", {
  reason: SkillSourceReason,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not add the skill: ${this.reason}.`;
  }
}

export interface GithubSkillUrl {
  readonly cloneUrl: string;
  readonly ref: string | undefined;
  readonly subpath: string;
}

/** `https://github.com/<owner>/<repo>[/tree/<ref>/<path…>]`; anything else is rejected. */
export function parseGithubSkillUrl(url: string): GithubSkillUrl | undefined {
  if (/(^|\/)\.\.?(\/|$)/.test(url.trim().replace(/^https:\/\//, ""))) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") return undefined;
  if (parsed.search !== "" || parsed.hash !== "") return undefined;
  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
  const [owner, rawRepo, kind, ref, ...rest] = segments;
  const safe = /^[A-Za-z0-9._-]+$/;
  if (!owner || !rawRepo || !safe.test(owner)) return undefined;
  const repo = rawRepo.replace(/\.git$/, "");
  if (!safe.test(repo)) return undefined;
  const cloneUrl = `https://github.com/${owner}/${repo}.git`;
  if (kind === undefined) return { cloneUrl, ref: undefined, subpath: "" };
  if (kind !== "tree" || ref === undefined || !/^[A-Za-z0-9._/-]+$/.test(ref)) return undefined;
  if (rest.some((segment) => segment === ".." || segment === ".")) return undefined;
  return { cloneUrl, ref, subpath: rest.join("/") };
}

export interface SkillSourcesOptions {
  /** Test seam: maps a URL to what to clone. */
  readonly parseGithubUrl?: (url: string) => GithubSkillUrl | undefined;
}

export class SkillSources extends Context.Service<
  SkillSources,
  {
    readonly fromZip: (input: {
      readonly fileName: string;
      readonly bytes: Uint8Array;
    }) => Effect.Effect<StoredSkill, SkillSourceError>;
    readonly fromGithub: (input: {
      readonly url: string;
    }) => Effect.Effect<StoredSkill, SkillSourceError>;
  }
>()("t3/skillsSync/SkillSources") {}

const makeWith = Effect.fn("SkillSources.make")(function* (options: SkillSourcesOptions) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* SkillStore.SkillStore;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const stagingRoot = path.join(path.dirname(store.storeDir), "skills-staging");
  const parseUrl = options.parseGithubUrl ?? parseGithubSkillUrl;

  const fail =
    (reason: typeof SkillSourceReason.Type) =>
    (cause?: unknown): SkillSourceError =>
      new SkillSourceError({ reason, cause });

  const staging = fileSystem
    .makeDirectory(stagingRoot, { recursive: true })
    .pipe(
      Effect.andThen(
        fileSystem.makeTempDirectoryScoped({ directory: stagingRoot, prefix: "add-" }),
      ),
      Effect.mapError(fail("io")),
    );

  /** Validates `dir`, names it from its frontmatter (or `fallbackName`) and adopts it. */
  const adopt = Effect.fn("SkillSources.adopt")(function* (
    dir: string,
    fallbackName: string,
    origin: Parameters<SkillStore.SkillStore["Service"]["adoptDirectory"]>[2],
  ) {
    const skillMdPath = path.join(dir, "SKILL.md");
    const contents = yield* fileSystem
      .readFileString(skillMdPath)
      .pipe(Effect.mapError(fail("no-skill-md")));
    const check = checkSkillFrontmatter(contents, fallbackName);
    if (check.kind === "missing" || check.kind === "malformed") {
      return yield* fail("frontmatter")();
    }
    const name = isManagedSkillName(check.name) ? check.name : fallbackName;
    if (!isManagedSkillName(name)) return yield* fail("frontmatter")();
    if (check.name !== name) {
      yield* fileSystem
        .writeFileString(skillMdPath, setFrontmatterName(contents, name))
        .pipe(Effect.mapError(fail("io")));
    }
    yield* listSkillFiles(dir).pipe(
      Effect.catchTags({
        SkillTooLargeError: (cause) => Effect.fail(fail("too-large")(cause)),
        SkillReadError: (cause) => Effect.fail(fail("io")(cause)),
      }),
    );
    return yield* store.adoptDirectory(SkillName.make(name), dir, origin).pipe(
      Effect.catchTags({
        SkillExistsError: (cause) => Effect.fail(fail("exists")(cause)),
        SkillStoreError: (cause) => Effect.fail(fail("io")(cause)),
        SkillsStateError: (cause) => Effect.fail(fail("io")(cause)),
        SkillReadError: (cause) => Effect.fail(fail("io")(cause)),
        SkillTooLargeError: (cause) => Effect.fail(fail("too-large")(cause)),
      }),
    );
  });

  const unzip = Effect.fn("SkillSources.unzip")(function* (
    archivePath: string,
    destination: string,
  ) {
    // yauzl's strictFileNames rejects `..` and absolute names while reading the entry.
    const archive = yield* openZipArchive(archivePath, (_detail, cause) =>
      /invalid relative path|absolute path|invalid characters/i.test(String(cause))
        ? fail("unsafe-path")(cause)
        : fail("io")(cause),
    );
    let files = 0;
    let bytes = 0;
    for (;;) {
      const entry = yield* archive.next;
      if (!entry) break;
      const name = entry.fileName;
      if (name.startsWith("__MACOSX/") || name.endsWith("/.DS_Store") || name === ".DS_Store") {
        continue;
      }
      const unixMode = entry.externalFileAttributes >>> 16;
      const unixType = unixMode & 0o170000;
      const isDirectory = name.endsWith("/");
      const target = path.resolve(destination, name);
      if (
        name.startsWith("/") ||
        name.includes("\\") ||
        name.split("/").includes("..") ||
        !target.startsWith(`${destination}${path.sep}`) ||
        (unixType !== 0 && unixType !== (isDirectory ? 0o040000 : 0o100000))
      ) {
        return yield* fail("unsafe-path")();
      }
      if (isDirectory) {
        yield* fileSystem
          .makeDirectory(target, { recursive: true })
          .pipe(Effect.mapError(fail("io")));
        continue;
      }
      files += 1;
      bytes += entry.uncompressedSize;
      if (files > SKILL_MAX_FILES || bytes > SKILL_MAX_BYTES) return yield* fail("too-large")();
      yield* fileSystem
        .makeDirectory(path.dirname(target), { recursive: true })
        .pipe(Effect.mapError(fail("io")));
      yield* Effect.gen(function* () {
        const readable = yield* archive.streamEntry(entry);
        yield* EffectNodeStream.fromReadable<Uint8Array, SkillSourceError>({
          evaluate: () => readable,
          onError: fail("io"),
        }).pipe(Stream.run(fileSystem.sink(target, { flag: "wx" })), Effect.mapError(fail("io")));
      }).pipe(Effect.scoped);
    }
  }, Effect.scoped);

  const fromZip = Effect.fn("SkillSources.fromZip")(
    function* (input: { readonly fileName: string; readonly bytes: Uint8Array }) {
      if (input.bytes.byteLength > SKILL_MAX_BYTES) return yield* fail("too-large")();
      const dir = yield* staging;
      const archivePath = path.join(dir, "upload.zip");
      yield* fileSystem.writeFile(archivePath, input.bytes).pipe(Effect.mapError(fail("io")));
      const raw = path.join(dir, "raw");
      yield* fileSystem.makeDirectory(raw).pipe(Effect.mapError(fail("io")));
      yield* unzip(archivePath, raw);
      const baseName = path.basename(input.fileName).replace(/\.zip$/i, "");
      if (
        yield* fileSystem.exists(path.join(raw, "SKILL.md")).pipe(Effect.orElseSucceed(() => false))
      ) {
        return yield* adopt(raw, baseName, { kind: "upload", fileName: input.fileName });
      }
      const entries = yield* fileSystem.readDirectory(raw).pipe(Effect.mapError(fail("io")));
      const [only] = entries;
      if (
        entries.length !== 1 ||
        only === undefined ||
        !(yield* fileSystem
          .exists(path.join(raw, only, "SKILL.md"))
          .pipe(Effect.orElseSucceed(() => false)))
      ) {
        return yield* fail("no-skill-md")();
      }
      return yield* adopt(path.join(raw, only), only, { kind: "upload", fileName: input.fileName });
    },
    Effect.scoped,
    Effect.provide(services),
  );

  const git = (args: ReadonlyArray<string>, cwd?: string) =>
    processRunner
      .run({
        command: "git",
        args,
        cwd,
        timeout: "2 minutes",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      })
      .pipe(
        Effect.mapError(fail("git-failed")),
        Effect.flatMap((output) =>
          output.code === 0
            ? Effect.succeed(output.stdout.trim())
            : Effect.fail(fail("git-failed")()),
        ),
      );

  const fromGithub = Effect.fn("SkillSources.fromGithub")(
    function* (input: { readonly url: string }) {
      const parsed = parseUrl(input.url);
      if (parsed === undefined) return yield* fail("bad-url")();
      const dir = yield* staging;
      const checkout = path.join(dir, "checkout");
      yield* git([
        "clone",
        "--depth",
        "1",
        ...(parsed.ref ? ["--branch", parsed.ref] : []),
        "--",
        parsed.cloneUrl,
        checkout,
      ]);
      const sha = yield* git(["rev-parse", "HEAD"], checkout);
      const skillDir =
        parsed.subpath === "" ? checkout : path.join(checkout, ...parsed.subpath.split("/"));
      if (!path.resolve(skillDir).startsWith(path.resolve(checkout)))
        return yield* fail("bad-url")();
      const picked = path.join(dir, "picked");
      yield* fileSystem.copy(skillDir, picked).pipe(Effect.mapError(fail("no-skill-md")));
      yield* fileSystem
        .remove(path.join(picked, ".git"), { recursive: true, force: true })
        .pipe(Effect.mapError(fail("io")));
      const fallback =
        parsed.subpath === ""
          ? (parsed.cloneUrl.split("/").pop() ?? "").replace(/\.git$/, "")
          : (parsed.subpath.split("/").pop() ?? "");
      return yield* adopt(picked, fallback, {
        kind: "github",
        url: input.url,
        ref: sha,
        subpath: parsed.subpath,
      });
    },
    Effect.scoped,
    Effect.provide(services),
  );

  return SkillSources.of({ fromZip, fromGithub });
});

export const layerWith = (options: SkillSourcesOptions) =>
  Layer.effect(SkillSources, makeWith(options));
export const layer = layerWith({});
