import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import { hashSkillDirectory } from "./skillFiles.ts";
import {
  classifyAgentEntry,
  linkTypeFor,
  placeManagedEntry,
  removeManagedEntry,
} from "./skillLinks.ts";

const setup = Effect.fn("setup")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skill-links-" });
  const storeDir = path.join(root, "store");
  const agentDir = path.join(root, "agent");
  const trashDir = path.join(root, "trash");
  yield* fileSystem.makeDirectory(path.join(storeDir, "foo"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(storeDir, "foo", "SKILL.md"),
    "---\nname: foo\n---\n",
  );
  yield* fileSystem.makeDirectory(agentDir, { recursive: true });
  return { root, storeDir, agentDir, trashDir, path, fileSystem };
});

const eperm: (target: string, path: string, type: "dir" | "junction") => Promise<void> = () =>
  Promise.reject(Object.assign(new Error("not permitted"), { code: "EPERM" }));

it("picks junctions on Windows", () => {
  assert.strictEqual(linkTypeFor("win32"), "junction");
  assert.strictEqual(linkTypeFor("linux"), "dir");
});

it.layer(NodeServices.layer)("skillLinks", (it) => {
  it.effect.skipIf(!symlinksSupported)("classifies every kind of agent entry", () =>
    Effect.gen(function* () {
      const { root, storeDir, agentDir, path, fileSystem } = yield* setup();
      const classify = (entry: string, name = "foo") =>
        classifyAgentEntry({ entryPath: path.join(agentDir, entry), storeDir, name }).pipe(
          Effect.map((state) => state.kind),
        );
      assert.strictEqual(yield* classify("foo"), "missing");

      yield* fileSystem.symlink(path.join(storeDir, "foo"), path.join(agentDir, "foo"));
      assert.strictEqual(yield* classify("foo"), "linked");

      yield* fileSystem.makeDirectory(path.join(storeDir, "bar"));
      yield* fileSystem.symlink(path.join(storeDir, "bar"), path.join(agentDir, "wrong"));
      assert.strictEqual(yield* classify("wrong", "wrong"), "broken");

      yield* fileSystem.symlink(path.join(storeDir, "gone"), path.join(agentDir, "gone"));
      assert.strictEqual(yield* classify("gone", "gone"), "broken");

      yield* fileSystem.symlink(path.join(root, "nowhere"), path.join(agentDir, "dangling"));
      assert.strictEqual(yield* classify("dangling", "dangling"), "occupied");

      yield* fileSystem.makeDirectory(path.join(root, "outside"));
      yield* fileSystem.symlink(path.join(root, "outside"), path.join(agentDir, "outside"));
      assert.strictEqual(yield* classify("outside", "outside"), "occupied");

      yield* fileSystem.makeDirectory(path.join(agentDir, "plain"));
      assert.strictEqual(yield* classify("plain", "plain"), "occupied");
    }),
  );

  it.effect("falls back to a marked copy when linking is not permitted", () =>
    Effect.gen(function* () {
      const { storeDir, agentDir, path } = yield* setup();
      const contentHash = yield* hashSkillDirectory(path.join(storeDir, "foo"));
      const entryPath = path.join(agentDir, "nested", "foo");
      const result = yield* placeManagedEntry({
        storeDir,
        name: "foo",
        entryPath,
        contentHash,
        link: eperm,
      });
      assert.strictEqual(result, "copied");
      const state = yield* classifyAgentEntry({ entryPath, storeDir, name: "foo" });
      assert.deepStrictEqual(state, { kind: "copied", contentHash, markerHash: contentHash });
    }),
  );

  it.effect("trashes an edited copy instead of deleting it", () =>
    Effect.gen(function* () {
      const { storeDir, agentDir, trashDir, path, fileSystem } = yield* setup();
      const contentHash = yield* hashSkillDirectory(path.join(storeDir, "foo"));
      const entryPath = path.join(agentDir, "foo");
      yield* placeManagedEntry({ storeDir, name: "foo", entryPath, contentHash, link: eperm });
      yield* fileSystem.writeFileString(path.join(entryPath, "notes.md"), "mine");
      const state = yield* classifyAgentEntry({ entryPath, storeDir, name: "foo" });
      assert.strictEqual(yield* removeManagedEntry({ entryPath, state, trashDir }), "trashed");
      assert.isFalse(yield* fileSystem.exists(entryPath));
      const [bucket] = yield* fileSystem.readDirectory(trashDir);
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(trashDir, bucket!, "foo", "notes.md")),
        "mine",
      );
    }),
  );

  it.effect.skipIf(!symlinksSupported)("removes a link but keeps the store folder", () =>
    Effect.gen(function* () {
      const { storeDir, agentDir, trashDir, path, fileSystem } = yield* setup();
      const entryPath = path.join(agentDir, "foo");
      const contentHash = yield* hashSkillDirectory(path.join(storeDir, "foo"));
      assert.strictEqual(
        yield* placeManagedEntry({ storeDir, name: "foo", entryPath, contentHash }),
        "linked",
      );
      const state = yield* classifyAgentEntry({ entryPath, storeDir, name: "foo" });
      assert.strictEqual(yield* removeManagedEntry({ entryPath, state, trashDir }), "removed");
      assert.isFalse(yield* fileSystem.exists(entryPath));
      assert.isTrue(yield* fileSystem.exists(path.join(storeDir, "foo", "SKILL.md")));
    }),
  );
});
