import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, SkillName } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentSkillTargets from "./AgentSkillTargets.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillImport from "./SkillImport.ts";
import * as SkillStore from "./SkillStore.ts";
import * as SkillsState from "./SkillsState.ts";

const skillMd = (value: string, extra = "") => `---\nname: ${value}\ndescription: d\n---\n${extra}`;

const makeHarness = Effect.fn("makeHarness")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skill-import-" });
  const claudeDir = path.join(root, "claude", "skills");
  const codexDir = path.join(root, "codex", "skills");
  const sharedDir = path.join(root, "agents", "skills");
  const targets = [
    {
      agent: "claudeAgent" as const,
      instanceIds: [ProviderInstanceId.make("claudeAgent")],
      dir: claudeDir,
      sharesWith: [],
    },
    {
      agent: "codex" as const,
      instanceIds: [ProviderInstanceId.make("codex")],
      dir: codexDir,
      sharesWith: [],
    },
  ];
  const targetsService = AgentSkillTargets.AgentSkillTargets.of({
    resolve: Effect.succeed(targets),
    importSourceDirs: Effect.succeed([
      { dir: claudeDir, agent: "claudeAgent" },
      { dir: codexDir, agent: "codex" },
      { dir: sharedDir, agent: "shared" },
    ]),
  });
  const layer = SkillImport.layer.pipe(
    Layer.provideMerge(SkillFanout.layerWith({ enabled: true })),
    Layer.provideMerge(SkillStore.layer),
    Layer.provideMerge(SkillsState.layerAt(path.join(root, "state"))),
    Layer.provideMerge(Layer.succeed(AgentSkillTargets.AgentSkillTargets, targetsService)),
    Layer.provideMerge(
      Layer.succeed(
        ServerEnvironment.ServerEnvironmentIdentity,
        ServerEnvironment.ServerEnvironmentIdentity.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-a")),
        }),
      ),
    ),
  );
  const write = (dir: string, contents: string) =>
    Effect.gen(function* () {
      yield* fileSystem.makeDirectory(dir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(dir, "SKILL.md"), contents);
    });
  return { root, claudeDir, codexDir, sharedDir, layer, write };
});

const isLink = (target: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const info = yield* fileSystem.lstat(target).pipe(Effect.option);
    return info._tag === "Some" && info.value.type === "SymbolicLink";
  });

it.layer(NodeServices.layer)("SkillImport", (it) => {
  it.effect.skipIf(!symlinksSupported)("imports identical and differing copies", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const path = yield* Path.Path;
      yield* harness.write(path.join(harness.claudeDir, "same"), skillMd("same"));
      yield* harness.write(path.join(harness.codexDir, "same"), skillMd("same"));
      yield* harness.write(path.join(harness.claudeDir, "diff"), skillMd("diff", "claude"));
      yield* harness.write(path.join(harness.codexDir, "diff"), skillMd("diff", "codex"));
      yield* harness.write(path.join(harness.sharedDir, "shared"), skillMd("shared"));
      yield* harness.write(path.join(harness.claudeDir, "wrongname"), skillMd("other"));
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const importer = yield* SkillImport.SkillImport;
        const store = yield* SkillStore.SkillStore;
        const candidates = yield* importer.scan;
        assert.deepStrictEqual(
          candidates.map((candidate) => [
            candidate.name,
            candidate.sources.length,
            candidate.identical,
          ]),
          [
            ["diff", 2, false],
            ["same", 2, true],
            ["shared", 1, true],
            ["wrongname", 1, true],
          ],
        );
        assert.strictEqual(
          candidates.find((candidate) => candidate.name === "wrongname")?.sources[0]?.frontmatter,
          "name-mismatch",
        );

        const result = yield* importer.apply([
          {
            name: SkillName.make("same"),
            sourcePath: path.join(harness.claudeDir, "same"),
            fixFrontmatterName: false,
          },
          {
            name: SkillName.make("diff"),
            sourcePath: path.join(harness.codexDir, "diff"),
            fixFrontmatterName: false,
          },
          {
            name: SkillName.make("shared"),
            sourcePath: path.join(harness.sharedDir, "shared"),
            fixFrontmatterName: false,
          },
          {
            name: SkillName.make("wrongname"),
            sourcePath: path.join(harness.claudeDir, "wrongname"),
            fixFrontmatterName: true,
          },
        ]);
        assert.deepStrictEqual(result.failed, []);
        assert.deepStrictEqual(result.imported.toSorted(), ["diff", "same", "shared", "wrongname"]);
        for (const dir of [harness.claudeDir, harness.codexDir]) {
          for (const skill of ["same", "diff", "shared", "wrongname"]) {
            assert.isTrue(yield* isLink(path.join(dir, skill)), `${dir}/${skill}`);
          }
        }
        assert.isFalse(yield* fileSystem.exists(path.join(harness.sharedDir, "shared")));
        assert.include(yield* store.readSkillMd(SkillName.make("diff")), "codex");
        assert.include(yield* store.readSkillMd(SkillName.make("wrongname")), "name: wrongname");
        const dupes = yield* fileSystem.readDirectory(
          path.join(store.trashDir, "import-duplicates"),
        );
        assert.strictEqual(dupes.length, 2);
        assert.deepStrictEqual(yield* importer.scan, []);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.skipIf(!symlinksSupported)("never moves an external link target", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const elsewhere = path.join(harness.root, "elsewhere");
      yield* harness.write(elsewhere, skillMd("ext"));
      yield* fileSystem.makeDirectory(harness.claudeDir, { recursive: true });
      yield* fileSystem.symlink(elsewhere, path.join(harness.claudeDir, "ext"));
      yield* Effect.gen(function* () {
        const importer = yield* SkillImport.SkillImport;
        const [candidate] = yield* importer.scan;
        assert.strictEqual(candidate?.sources[0]?.external, true);
        const result = yield* importer.apply([
          {
            name: SkillName.make("ext"),
            sourcePath: path.join(harness.claudeDir, "ext"),
            fixFrontmatterName: false,
          },
        ]);
        assert.deepStrictEqual(result.failed, [
          { name: SkillName.make("ext"), reason: "not-a-directory" },
        ]);
        assert.isTrue(yield* fileSystem.exists(path.join(elsewhere, "SKILL.md")));
        assert.isTrue(yield* isLink(path.join(harness.claudeDir, "ext")));
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.skipIf(!symlinksSupported)("startup reconcile finishes an interrupted import", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const path = yield* Path.Path;
      yield* harness.write(path.join(harness.claudeDir, "crash"), skillMd("crash"));
      yield* Effect.gen(function* () {
        const store = yield* SkillStore.SkillStore;
        const fanout = yield* SkillFanout.SkillFanout;
        yield* store.adoptDirectory(
          SkillName.make("crash"),
          path.join(harness.claudeDir, "crash"),
          {
            kind: "import",
            fromPath: path.join(harness.claudeDir, "crash"),
          },
        );
        yield* fanout.reconcile;
        assert.isTrue(yield* isLink(path.join(harness.claudeDir, "crash")));
        assert.isTrue(yield* isLink(path.join(harness.codexDir, "crash")));
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
