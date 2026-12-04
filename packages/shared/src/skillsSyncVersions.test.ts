import { assert, it } from "@effect/vitest";

import { bumpVersion, compareVersions, mergeVersions } from "./skillsSyncVersions.ts";

it("orders version vectors", () => {
  assert.strictEqual(compareVersions({}, {}), "equal");
  assert.strictEqual(compareVersions({ a: 1 }, { a: 1 }), "equal");
  assert.strictEqual(compareVersions({ a: 1 }, { a: 2 }), "before");
  assert.strictEqual(compareVersions({ a: 2, b: 1 }, { a: 2 }), "after");
  assert.strictEqual(compareVersions({ a: 2 }, { b: 1 }), "concurrent");
  assert.strictEqual(compareVersions({ a: 1, b: 3 }, { a: 2, b: 1 }), "concurrent");
});

it("merges and bumps", () => {
  assert.deepStrictEqual(mergeVersions({ a: 2, b: 1 }, { b: 3, c: 1 }), { a: 2, b: 3, c: 1 });
  assert.deepStrictEqual(bumpVersion({ a: 2 }, "b"), { a: 2, b: 1 });
  assert.deepStrictEqual(bumpVersion({ a: 2 }, "a"), { a: 3 });
});
