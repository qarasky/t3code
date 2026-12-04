// @effect-diagnostics nodeBuiltinImport:off -- crc32 for a tiny test zip writer.
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import * as SkillSources from "./SkillSources.ts";
import * as SkillStore from "./SkillStore.ts";
import * as SkillsState from "./SkillsState.ts";

/** A stored (uncompressed) zip with the given files; directories end in "/". */
function makeZip(files: Record<string, string>): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Array<Uint8Array> = [];
  const centrals: Array<Uint8Array> = [];
  let offset = 0;
  for (const [name, contents] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(contents);
    const crc = NodeZlib.crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    const localBytes = new Uint8Array([...new Uint8Array(local.buffer), ...nameBytes, ...data]);
    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    central.setUint16(6, 20, true);
    central.setUint32(16, crc, true);
    central.setUint32(20, data.length, true);
    central.setUint32(24, data.length, true);
    central.setUint16(28, nameBytes.length, true);
    central.setUint32(42, offset, true);
    centrals.push(new Uint8Array([...new Uint8Array(central.buffer), ...nameBytes]));
    locals.push(localBytes);
    offset += localBytes.length;
  }
  const centralSize = centrals.reduce((sum, bytes) => sum + bytes.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, centrals.length, true);
  end.setUint16(10, centrals.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const parts = [...locals, ...centrals, new Uint8Array(end.buffer)];
  const out = new Uint8Array(parts.reduce((sum, bytes) => sum + bytes.length, 0));
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

const skillMd = (name: string) => `---\nname: ${name}\ndescription: d\n---\n`;

const withSources = <A, E>(
  options: SkillSources.SkillSourcesOptions,
  body: Effect.Effect<A, E, SkillSources.SkillSources | SkillStore.SkillStore>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skill-sources-" });
    return yield* body.pipe(
      Effect.provide(
        SkillSources.layerWith(options).pipe(
          Layer.provideMerge(SkillStore.layer),
          Layer.provideMerge(SkillsState.layerAt(stateDir)),
          Layer.provideMerge(ProcessRunner.layer),
        ),
      ),
    );
  });

it("parses GitHub skill URLs", () => {
  assert.deepStrictEqual(SkillSources.parseGithubSkillUrl("https://github.com/o/r"), {
    cloneUrl: "https://github.com/o/r.git",
    ref: undefined,
    subpath: "",
  });
  assert.deepStrictEqual(
    SkillSources.parseGithubSkillUrl("https://github.com/o/r/tree/main/skills/foo/"),
    { cloneUrl: "https://github.com/o/r.git", ref: "main", subpath: "skills/foo" },
  );
  for (const bad of [
    "https://gitlab.com/o/r",
    "http://github.com/o/r",
    "https://github.com/o",
    "https://github.com/o/r/blob/main/x",
    "https://github.com/o/r/tree/main/../x",
    "not a url",
  ]) {
    assert.isUndefined(SkillSources.parseGithubSkillUrl(bad), bad);
  }
});

it.layer(NodeServices.layer)("SkillSources", (it) => {
  it.effect("adopts a zip with SKILL.md at the root or in one folder", () =>
    withSources(
      {},
      Effect.gen(function* () {
        const sources = yield* SkillSources.SkillSources;
        const store = yield* SkillStore.SkillStore;
        const root = yield* sources.fromZip({
          fileName: "root.zip",
          bytes: makeZip({ "SKILL.md": skillMd("zipped"), "notes/a.md": "a" }),
        });
        assert.strictEqual(root.name, "zipped");
        assert.deepStrictEqual(root.origin, { kind: "upload", fileName: "root.zip" });
        const nested = yield* sources.fromZip({
          fileName: "nested.zip",
          bytes: makeZip({ "inner/": "", "inner/SKILL.md": skillMd("inner") }),
        });
        assert.strictEqual(nested.name, "inner");
        assert.deepStrictEqual(
          (yield* store.list).map((skill) => skill.name),
          ["inner", "zipped"],
        );
      }),
    ),
  );

  it.effect("rejects unsafe or empty zips", () =>
    withSources(
      {},
      Effect.gen(function* () {
        const sources = yield* SkillSources.SkillSources;
        const evil = yield* Effect.flip(
          sources.fromZip({
            fileName: "evil.zip",
            bytes: makeZip({ "SKILL.md": skillMd("evil"), "../evil": "x" }),
          }),
        );
        assert.strictEqual(evil.reason, "unsafe-path");
        const empty = yield* Effect.flip(
          sources.fromZip({ fileName: "empty.zip", bytes: makeZip({ "readme.md": "x" }) }),
        );
        assert.strictEqual(empty.reason, "no-skill-md");
      }),
    ),
  );

  it.effect("adopts a skill from a git repository subfolder", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skill-repo-" });
      yield* fileSystem.makeDirectory(path.join(repo, "skills", "remote"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(repo, "skills", "remote", "SKILL.md"),
        skillMd("remote"),
      );
      const git = (args: ReadonlyArray<string>) =>
        runner.run({
          command: "git",
          args: ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
          cwd: repo,
        });
      yield* git(["init", "-q", "-b", "main"]);
      yield* git(["add", "."]);
      yield* git(["commit", "-q", "-m", "init"]);
      const sha = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      const url = "https://github.com/o/r/tree/main/skills/remote";
      const skill = yield* withSources(
        {
          parseGithubUrl: (value) => {
            const parsed = SkillSources.parseGithubSkillUrl(value);
            return parsed && { ...parsed, cloneUrl: `file://${repo}` };
          },
        },
        Effect.gen(function* () {
          const sources = yield* SkillSources.SkillSources;
          return yield* sources.fromGithub({ url });
        }),
      );
      assert.strictEqual(skill.name, "remote");
      assert.deepStrictEqual(skill.origin, {
        kind: "github",
        url,
        ref: sha,
        subpath: "skills/remote",
      });
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );
});
