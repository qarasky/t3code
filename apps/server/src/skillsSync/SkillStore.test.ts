import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { SkillName } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as SkillStore from "./SkillStore.ts";
import * as SkillsState from "./SkillsState.ts";

const name = (value: string) => SkillName.make(value);
const skillMd = (value: string) => `---\nname: ${value}\ndescription: does ${value}\n---\nbody\n`;

const withStore = <A, E>(
  body: (input: {
    stateDir: string;
  }) => Effect.Effect<A, E, SkillStore.SkillStore | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skill-store-" });
    return yield* body({ stateDir }).pipe(
      Effect.provide(SkillStore.layer.pipe(Layer.provideMerge(SkillsState.layerAt(stateDir)))),
    );
  });

it.layer(NodeServices.layer)("SkillStore", (it) => {
  it.effect("creates, lists, renames, trashes and restores", () =>
    withStore(() =>
      Effect.gen(function* () {
        const store = yield* SkillStore.SkillStore;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* store.writeSkillMd(name("alpha"), skillMd("alpha"), { create: true });
        const [listed] = yield* store.list;
        assert.strictEqual(listed?.name, "alpha");
        assert.strictEqual(listed?.frontmatter, "ok");
        assert.strictEqual(listed?.description, "does alpha");
        assert.deepStrictEqual(listed?.agents, { mode: "all" });

        const mismatch = yield* Effect.flip(
          store.writeSkillMd(name("beta"), skillMd("other"), { create: true }),
        );
        assert.strictEqual(mismatch._tag, "SkillFrontmatterInvalidError");
        if (mismatch._tag === "SkillFrontmatterInvalidError") {
          assert.strictEqual(mismatch.problem, "name-mismatch");
        }
        const exists = yield* Effect.flip(
          store.writeSkillMd(name("alpha"), skillMd("alpha"), { create: true }),
        );
        assert.strictEqual(exists._tag, "SkillExistsError");

        yield* store.rename(name("alpha"), name("gamma"));
        assert.isFalse(yield* fileSystem.exists(path.join(store.storeDir, "alpha")));
        assert.include(yield* store.readSkillMd(name("gamma")), "name: gamma\n");
        assert.deepStrictEqual(
          (yield* store.list).map((skill) => skill.name),
          ["gamma"],
        );

        const entry = yield* store.trash(name("gamma"));
        assert.deepStrictEqual(yield* store.list, []);
        assert.deepStrictEqual(
          (yield* store.listTrash).map((trashed) => trashed.trashId),
          [entry.trashId],
        );
        const restored = yield* store.restore(entry.trashId);
        assert.strictEqual(restored.name, "gamma");
        assert.deepStrictEqual(yield* store.listTrash, []);
      }),
    ),
  );

  it.effect("purges trash older than 30 days", () =>
    withStore(() =>
      Effect.gen(function* () {
        const store = yield* SkillStore.SkillStore;
        yield* store.writeSkillMd(name("old"), skillMd("old"), { create: true });
        const entry = yield* store.trash(name("old"));
        const trashedAt = DateTime.makeUnsafe(entry.trashedAt);
        yield* store.purgeTrash(DateTime.add(trashedAt, { days: 29 }));
        assert.strictEqual((yield* store.listTrash).length, 1);
        yield* store.purgeTrash(DateTime.add(trashedAt, { days: 31 }));
        assert.strictEqual((yield* store.listTrash).length, 0);
      }),
    ),
  );

  it.effect("adopts hand-made folders and persists concurrent updates", () =>
    withStore(() =>
      Effect.gen(function* () {
        const store = yield* SkillStore.SkillStore;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.makeDirectory(path.join(store.storeDir, "manual"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(store.storeDir, "manual", "SKILL.md"),
          skillMd("manual"),
        );
        yield* store.writeSkillMd(name("second"), skillMd("second"), { create: true });
        const listed = yield* store.list;
        assert.deepStrictEqual(
          listed.map((skill) => [skill.name, skill.origin.kind]),
          [
            ["manual", "editor"],
            ["second", "editor"],
          ],
        );
        yield* Effect.all(
          [
            store.setAgents(name("manual"), { mode: "only", agents: ["codex"] }),
            store.setAgents(name("second"), { mode: "only", agents: ["claudeAgent"] }),
          ],
          { concurrency: 2 },
        );
        const after = yield* store.list;
        assert.deepStrictEqual(
          after.map((skill) => skill.agents),
          [
            { mode: "only", agents: ["codex"] },
            { mode: "only", agents: ["claudeAgent"] },
          ],
        );
      }),
    ),
  );
});
