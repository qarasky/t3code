import {
  SkillName,
  type SkillImportCandidate,
  type SkillImportResult,
  type SkillImportSelection,
  type SkillImportSource,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as AgentSkillTargets from "./AgentSkillTargets.ts";
import {
  checkSkillFrontmatter,
  hashSkillDirectory,
  isManagedSkillName,
  setFrontmatterName,
} from "./skillFiles.ts";
import { classifyAgentEntry, moveToTrash } from "./skillLinks.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillStore from "./SkillStore.ts";

export class SkillImport extends Context.Service<
  SkillImport,
  {
    readonly scan: Effect.Effect<ReadonlyArray<SkillImportCandidate>, SkillStore.SkillStoreFailure>;
    readonly apply: (
      selections: ReadonlyArray<SkillImportSelection>,
    ) => Effect.Effect<SkillImportResult, SkillStore.SkillStoreFailure>;
  }
>()("t3/skillsSync/SkillImport") {}

type FailureReason = SkillImportResult["failed"][number]["reason"];

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* SkillStore.SkillStore;
  const fanout = yield* SkillFanout.SkillFanout;
  const targets = yield* AgentSkillTargets.AgentSkillTargets;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const duplicatesDir = path.join(store.trashDir, "import-duplicates");

  const describeSource = Effect.fn("SkillImport.describeSource")(function* (
    source: { readonly dir: string; readonly agent: SkillImportSource["agent"] },
    name: string,
  ) {
    const entryPath = path.join(source.dir, name);
    const state = yield* classifyAgentEntry({ entryPath, storeDir: store.storeDir, name });
    if (state.kind !== "occupied") return undefined;
    const info = yield* fileSystem.lstat(entryPath).pipe(Effect.option);
    if (info._tag === "None") return undefined;
    const external = info.value.type === "SymbolicLink";
    if (!external && info.value.type !== "Directory") return undefined;
    const skillMd = yield* fileSystem
      .readFileString(path.join(entryPath, "SKILL.md"))
      .pipe(Effect.option);
    if (skillMd._tag === "None") return undefined;
    const check = checkSkillFrontmatter(skillMd.value, name);
    const contentHash = yield* hashSkillDirectory(entryPath).pipe(Effect.orElseSucceed(() => ""));
    const described: SkillImportSource = {
      dir: source.dir,
      agent: source.agent,
      path: entryPath,
      contentHash,
      frontmatter: check.kind,
      ...(check.kind === "ok" || check.kind === "name-mismatch"
        ? { frontmatterName: check.name }
        : {}),
      external,
    };
    return described;
  });

  const scan = Effect.gen(function* () {
    const sourceDirs = yield* targets.importSourceDirs;
    const managed = new Set((yield* store.list).map((skill) => skill.name as string));
    const byName = new Map<string, Array<SkillImportSource>>();
    for (const source of sourceDirs) {
      const entries = yield* fileSystem
        .readDirectory(source.dir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const name of entries) {
        if (!isManagedSkillName(name)) continue;
        const described = yield* describeSource(source, name);
        if (described === undefined) continue;
        const list = byName.get(name) ?? [];
        if (!list.some((existing) => path.resolve(existing.path) === path.resolve(described.path))) {
          list.push(described);
        }
        byName.set(name, list);
      }
    }
    const candidates: Array<SkillImportCandidate> = [];
    for (const [name, sources] of [...byName.entries()].toSorted(([left], [right]) =>
      left.localeCompare(right),
    )) {
      const hashes = new Set(
        sources.filter((source) => !source.external).map((source) => source.contentHash),
      );
      candidates.push({
        name: SkillName.make(name),
        sources,
        identical: hashes.size <= 1,
        alreadyManaged: managed.has(name),
      });
    }
    return candidates;
  }).pipe(Effect.provide(services));

  const applyOne = Effect.fn("SkillImport.applyOne")(function* (
    selection: SkillImportSelection,
    candidates: ReadonlyArray<SkillImportCandidate>,
  ): Effect.fn.Return<FailureReason | undefined, SkillStore.SkillStoreFailure> {
    const candidate = candidates.find((entry) => entry.name === selection.name);
    const source = candidate?.sources.find(
      (entry) => path.resolve(entry.path) === path.resolve(selection.sourcePath),
    );
    if (candidate === undefined || source === undefined || source.external) {
      return "not-a-directory";
    }
    if (candidate.alreadyManaged) return "exists";
    const skillMdPath = path.join(source.path, "SKILL.md");
    if (source.frontmatter === "malformed") return "frontmatter";
    if (source.frontmatter !== "ok") {
      if (!selection.fixFrontmatterName) return "frontmatter";
      const contents = yield* fileSystem.readFileString(skillMdPath).pipe(Effect.option);
      if (contents._tag === "None") return "io";
      const fixed = yield* fileSystem
        .writeFileString(skillMdPath, setFrontmatterName(contents.value, selection.name))
        .pipe(Effect.option);
      if (fixed._tag === "None") return "io";
    }
    const adopted = yield* store
      .adoptDirectory(selection.name, source.path, { kind: "import", fromPath: source.path })
      .pipe(
        Effect.as(undefined),
        Effect.catchTags({
          SkillExistsError: () => Effect.succeed("exists" as const),
          SkillTooLargeError: () => Effect.succeed("too-large" as const),
          SkillStoreError: () => Effect.succeed("io" as const),
          SkillReadError: () => Effect.succeed("io" as const),
        }),
      );
    if (adopted !== undefined) return adopted;
    for (const other of candidate.sources) {
      if (other.external || path.resolve(other.path) === path.resolve(source.path)) continue;
      yield* moveToTrash(other.path, duplicatesDir).pipe(Effect.ignore, Effect.provide(services));
    }
    return undefined;
  });

  const apply = Effect.fn("SkillImport.apply")(
    function* (selections: ReadonlyArray<SkillImportSelection>) {
      const candidates = yield* scan;
      const imported: Array<SkillName> = [];
      const failed: Array<{ name: SkillName; reason: FailureReason }> = [];
      for (const selection of selections) {
        const reason = yield* applyOne(selection, candidates);
        if (reason === undefined) imported.push(selection.name);
        else failed.push({ name: selection.name, reason });
      }
      if (imported.length > 0) {
        yield* fanout.reconcile.pipe(
          Effect.catchTags({
            SkillLinkError: (error) =>
              Effect.logWarning("skills import: re-link failed").pipe(
                Effect.annotateLogs({ operation: error.operation }),
              ),
          }),
        );
      }
      const result: SkillImportResult = { imported, failed };
      return result;
    },
    Effect.provide(services),
  );

  return SkillImport.of({ scan, apply });
});

export const layer = Layer.effect(SkillImport, make);
