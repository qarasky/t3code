#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot fork tool; synchronous Node APIs keep it small.
// fork: rebuilds each GT catalog as upstream's file with the fork's keys appended, so a merge from
// upstream never conflicts on key order, then applies the fork's own translations
// (scripts/fork/i18n-overrides.json, keyed by English source so they survive key changes).
// Run after `gt generate`. Usage: node scripts/fork/i18n-merge.ts [upstream-ref]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

type Catalog = Record<string, unknown>;
type Overrides = Record<string, Record<string, ReadonlyArray<readonly [string, unknown]>>>;

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "../..");
const ref = process.argv[2] ?? "upstream/main";
const overrides: Overrides = JSON.parse(
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, "i18n-overrides.json"), "utf8"),
);

const upstreamFile = (file: string): Catalog | undefined => {
  const shown = NodeChildProcess.spawnSync("git", ["show", `${ref}:${file}`], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return shown.status === 0 ? JSON.parse(shown.stdout) : undefined;
};

const written: Array<string> = [];
const unused: Array<string> = [];
for (const app of APPS) {
  const dir = NodePath.join(app, "src/i18n/translations");
  if (!NodeFS.existsSync(NodePath.join(root, dir))) continue;
  const en: Catalog = JSON.parse(NodeFS.readFileSync(NodePath.join(root, dir, "en.json"), "utf8"));
  const keysBySource = new Map<string, Array<string>>();
  for (const [key, value] of Object.entries(en)) {
    const source = JSON.stringify(value);
    keysBySource.set(source, [...(keysBySource.get(source) ?? []), key]);
  }
  for (const name of NodeFS.readdirSync(NodePath.join(root, dir)).filter((n) =>
    n.endsWith(".json"),
  )) {
    const file = NodePath.join(dir, name);
    const generated: Catalog = JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8"));
    const base = upstreamFile(file) ?? {};
    const merged: Catalog = {};
    // Upstream's order first; keys gt no longer generates are dropped, as gt itself would.
    for (const key of Object.keys(base)) if (key in generated) merged[key] = base[key];
    for (const [key, value] of Object.entries(generated)) if (!(key in merged)) merged[key] = value;
    const locale = name.slice(0, -".json".length);
    // Only the fork's own keys: upstream's translations of the same English stay theirs.
    for (const [source, translation] of overrides[app]?.[locale] ?? []) {
      const keys = (keysBySource.get(source) ?? []).filter((key) => !(key in base));
      if (keys.length === 0) unused.push(`${app} ${locale}: ${source}`);
      for (const key of keys) merged[key] = translation;
    }
    NodeFS.writeFileSync(NodePath.join(root, file), `${JSON.stringify(merged, null, 2)}\n`);
    written.push(file);
  }
}

NodeChildProcess.spawnSync("vp", ["fmt", ...written], { cwd: root, stdio: "ignore" });
console.log(`i18n-merge: ${written.length} catalogs rebuilt on ${ref}`);
if (unused.length > 0) {
  console.log(`i18n-merge: ${unused.length} overrides match no source string (source changed?):`);
  for (const line of unused) console.log(`  ${line}`);
}
