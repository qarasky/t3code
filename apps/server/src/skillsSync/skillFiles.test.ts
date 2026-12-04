import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  checkSkillFrontmatter,
  hashSkillDirectory,
  isManagedSkillName,
  setFrontmatterName,
} from "./skillFiles.ts";

it("accepts and rejects names", () => {
  assert.isTrue(isManagedSkillName("emil-design-eng"));
  assert.isTrue(isManagedSkillName("A.b_c-1"));
  for (const bad of ["", "-x", ".hidden", "a/b", "a b", "x".repeat(65), "..", "con\u0000"]) {
    assert.isFalse(isManagedSkillName(bad), bad);
  }
});

it("reports frontmatter states", () => {
  assert.deepStrictEqual(checkSkillFrontmatter("no fm", "x"), { kind: "missing" });
  assert.deepStrictEqual(checkSkillFrontmatter("---\nname: [\n---\n", "x"), { kind: "malformed" });
  assert.deepStrictEqual(checkSkillFrontmatter("---\nname: y\ndescription: d\n---\n", "x"), {
    kind: "name-mismatch",
    name: "y",
    description: "d",
  });
  assert.deepStrictEqual(checkSkillFrontmatter("---\nname: x\ndescription: d\n---\nbody", "x"), {
    kind: "ok",
    name: "x",
    description: "d",
  });
  assert.deepStrictEqual(checkSkillFrontmatter("---\ndescription: d\n---\n", "x"), {
    kind: "name-mismatch",
    name: "",
    description: "d",
  });
});

it("rewrites only the name line", () => {
  const src = "---\nname: y\ndescription: d # keep\n---\nbody\n";
  assert.strictEqual(
    setFrontmatterName(src, "x"),
    "---\nname: x\ndescription: d # keep\n---\nbody\n",
  );
  assert.strictEqual(
    setFrontmatterName("---\ndescription: d\n---\n", "x"),
    "---\nname: x\ndescription: d\n---\n",
  );
  assert.strictEqual(setFrontmatterName("body\n", "x"), "---\nname: x\n---\nbody\n");
  assert.strictEqual(
    setFrontmatterName("---\r\nname: y\r\n---\r\n", "x"),
    "---\r\nname: x\r\n---\r\n",
  );
});

const writeTree = Effect.fn("writeTree")(function* (
  root: string,
  files: Record<string, string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* fileSystem.writeFileString(target, contents);
  }
});

it.layer(NodeServices.layer)("hashSkillDirectory", (it) => {
  it.effect("is stable, content-sensitive and ignores the marker", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skill-hash-" });
      const files = { "SKILL.md": "---\nname: a\n---\n", "scripts/run.sh": "echo hi\n" };
      yield* writeTree(path.join(temp, "a"), files);
      yield* writeTree(path.join(temp, "b"), files);
      const first = yield* hashSkillDirectory(path.join(temp, "a"));
      assert.strictEqual(first, yield* hashSkillDirectory(path.join(temp, "b")));
      assert.match(first, /^[0-9a-f]{64}$/);

      yield* fileSystem.writeFileString(path.join(temp, "b", ".t3-managed"), "{}");
      yield* fileSystem.writeFileString(path.join(temp, "b", ".DS_Store"), "x");
      assert.strictEqual(first, yield* hashSkillDirectory(path.join(temp, "b")));

      yield* fileSystem.writeFileString(path.join(temp, "b", "scripts/run.sh"), "echo ho\n");
      assert.notStrictEqual(first, yield* hashSkillDirectory(path.join(temp, "b")));
    }),
  );

  it.effect("rejects a tree over 2,000 files", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skill-hash-" });
      const files: Record<string, string> = { "SKILL.md": "x" };
      for (let index = 0; index < 2_000; index += 1) files[`f/${index}.txt`] = "";
      yield* writeTree(temp, files);
      const error = yield* Effect.flip(hashSkillDirectory(temp));
      assert.strictEqual(error._tag, "SkillTooLargeError");
      if (error._tag === "SkillTooLargeError") assert.strictEqual(error.limit, "files");
    }),
  );
});
