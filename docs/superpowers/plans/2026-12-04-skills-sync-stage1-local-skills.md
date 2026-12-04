# Skills & tools, stage 1: local skill store, import, fan-out, UI

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One T3-managed skill folder per machine that T3 links into every agent's skill directory, with import of existing skills and add/edit/delete/rename from Settings → Skills & tools.

**Architecture:** A server feature folder `apps/server/src/skillsSync/` owns the store (plain skill folders plus a small JSON metadata file), resolves each provider instance's skill directory, and reconciles links (symlink, Windows junction, or marked copy) from the store into those directories. A `SkillsManager` service is the one entry point for WS RPC handlers. The web app gets a new settings route that talks to those RPCs through client-runtime atoms. Stage 1 is single-machine; sync (stage 2), MCP (stage 3) and plugins (stage 4) get their own plans after this lands, built on these interfaces.

**Tech Stack:** TypeScript, Effect (services, Schema, `@effect/vitest`), effect/rpc over WebSocket, React 19 + TanStack Router + Effect atoms, Tailwind, `vp` task runner.

**Spec:** `docs/superpowers/specs/2026-12-04-skills-sync-design.md` (sections 1, 2, 3, 5, 8, 9 stage 1). Read it first.

## Global Constraints

- Follow `AGENTS.md`, `docs/internals/02_effect-services.md`, `docs/internals/15_testing.md`, `docs/internals/10_web-ui.md`. Effect namespace imports, `Effect.fn("Service.op")`, `Schema.TaggedError` with bounded attributes, `Context.Service` + `layer`.
- New code lives in: `apps/server/src/skillsSync/`, `packages/contracts/src/skillsSync.ts`, `packages/client-runtime/src/state/skills.ts`, `apps/web/src/state/skills.ts`, `apps/web/src/components/settings/skills/`, `apps/web/src/routes/_chat.settings.skills.tsx`. Every edit to an upstream file is a short hook marked `// fork: skills-sync`.
- No migrations in `statev2.sqlite`. Feature state lives in `<stateDir>/skills-sync.json`.
- Store location: `<stateDir>/skills` (production `~/.t3/userdata/skills`), trash `<stateDir>/skills-trash/<trashId>/`. Deviation from the spec's `~/.t3/skills`, so a dev server (`stateDir` = `~/.t3/dev`) never shares the production store.
- Fan-out writes into real agent folders, so it is **off** when `ServerConfig.devUrl !== undefined` unless `T3CODE_SKILLS_FANOUT=1`. Tests never touch the real home: they override `HostProcess.HomeDirectory` and pass temp dirs.
- Never delete or overwrite an entry in an agent folder that T3 does not manage (anything other than a link resolving into the store or a copy carrying our marker).
- Managed skill name: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. Folder name is the identity. Frontmatter `name` must equal it for skills T3 writes (editor, zip, GitHub). Import reports a mismatch and offers to fix it.
- Max skill size: 20 MB unpacked, 2,000 files. Trash retention: 30 days.
- Agents in scope: driver kinds `claudeAgent`, `codex`, `opencode`, `antigravity`. Other drivers are ignored.
- UI is web + desktop only. User-facing copy goes through `msg()`. Run `vp run i18n:check` and report (do not invent translations) if it fails only for missing non-English strings.
- Pre-push checks: `vp check`, `vp run typecheck`, knip (part of `vp check`).
- Stage-1 scope calls (mine, from the spec): "upload a folder" is covered by zip upload only; per-agent "off" for an agent that reads another agent's folder is reported as `unsupported` instead of extending `disabledSkills` (revisit in stage 2 if Task 0 shows it matters); watching the store for hand edits and version vectors are stage 2.

## Review Focus

1. A same-named foreign skill already in `~/.claude/skills` (user's own folder): must stay untouched and show `occupied`, never be replaced silently. Test in Task 5.
2. A skill directory that is a symlink into somewhere else (e.g. a plugin cache) or a broken symlink at import: import must not follow-and-move the external target. Test in Task 6.
3. Deleting a skill while an agent folder holds a _copy_ (Windows fallback) that the user edited locally: copy content differs from store, so removal must move the copy to trash, not delete it. Test in Task 5.
4. Two provider instances sharing one skill directory (two Claude accounts with the same `CLAUDE_CONFIG_DIR`, or Codex instances sharing `sharedHomePath`): one link, not a race of two writes. Test in Task 4.
5. Server restart after a crash mid-import (folder moved into store, link not yet created): startup reconcile must create the link, and nothing is lost. Test in Task 6.

---

### Task 0: Verify where each agent reads user skills

Research only, no product code. Its output fixes the target-directory table used in Task 4.

**Files:**

- Create: `docs/superpowers/specs/2026-12-04-skills-sync-agent-dirs.md`

- [ ] **Step 1:** For each agent (Claude Code 2.1.x, codex-cli 0.169.x, OpenCode, Antigravity) determine from its docs and source which **user-level** folders it scans for `SKILL.md` skills, in what precedence, and whether it also reads another agent's folder (candidates: `~/.claude/skills`, `$CODEX_HOME/skills`, `~/.agents/skills`, `~/.config/opencode/skills`, `~/.gemini/config/skills`). Check T3's own discovery first: `apps/server/src/provider/Drivers/ClaudeSkills.ts`, `AntigravitySkills.ts`, `CodexHomeLayout.ts` (`skills` is a shared dir), `apps/server/src/provider/antigravityAuthSupport.ts:319` (profile skills are linked to `~/.gemini/config/skills`), and `packages/provider-opencode/src/server/OpenCodeRuntime.ts`.
- [ ] **Step 2:** Confirm empirically under a throwaway `HOME` (`HOME=$(mktemp -d)`): put a probe skill `t3probe-<agent>` in each candidate folder, then ask each agent which skills it sees (Codex: app-server `skills/list`; OpenCode: its server skills endpoint or `opencode` CLI; Claude/Antigravity: T3's discovery functions in a scratch test). Do not use the real home.
- [ ] **Step 3:** Write the doc: a table `agent → target folder T3 links into → other folders it also reads`. Rule for choosing: one target per agent such that no agent sees a managed skill twice. If an agent unavoidably reads another agent's target, record it as `shares: <agent>`; Task 4 then marks per-agent "off" for it as `unsupported` when the sharing agent is on. Expected outcome to confirm or correct: Claude `<configDir>/skills`, Codex `<sharedHomePath>/skills`, OpenCode `<XDG_CONFIG_HOME or ~/.config>/opencode/skills`, Antigravity `<userHome>/.gemini/config/skills`.
- [ ] **Step 4:** Commit `docs: record agent skill folders for skills sync`.

### Task 1: Pure helpers: names, frontmatter, content hash

**Files:**

- Create: `apps/server/src/skillsSync/skillFiles.ts`
- Test: `apps/server/src/skillsSync/skillFiles.test.ts`

**Interfaces:**

- Produces:
  - `isManagedSkillName(name: string): boolean`
  - `type SkillFrontmatterCheck = { kind: "ok"; name: string; description: string } | { kind: "missing" } | { kind: "malformed" } | { kind: "name-mismatch"; name: string; description: string }`
  - `checkSkillFrontmatter(skillMd: string, folderName: string): SkillFrontmatterCheck`
  - `setFrontmatterName(skillMd: string, name: string): string` (rewrites or inserts `name:` keeping all other lines byte-identical)
  - `hashSkillDirectory(dir: string): Effect<string, SkillReadError, FileSystem | Path>` sha256 hex over sorted `relativePath\0size\0bytes` of regular files, skipping `.t3-managed` and `.DS_Store`, following no symlinks.
  - `SkillReadError` (TaggedError, attrs `{ path: string; cause: Defect }`), `SkillTooLargeError` (`{ path; limit: "bytes" | "files" }`), enforcing 20 MB / 2,000 files.

- [ ] **Step 1: Write failing tests**

```ts
it("accepts and rejects names", () => {
  assert.isTrue(isManagedSkillName("emil-design-eng"));
  assert.isTrue(isManagedSkillName("A.b_c-1"));
  for (const bad of ["", "-x", ".hidden", "a/b", "a b", "x".repeat(65), "..", "con\u0000"])
    assert.isFalse(isManagedSkillName(bad));
});
it("reports frontmatter states", () => {
  assert.deepStrictEqual(checkSkillFrontmatter("no fm", "x"), { kind: "missing" });
  assert.deepStrictEqual(checkSkillFrontmatter("---\nname: [\n---\n", "x"), { kind: "malformed" });
  assert.deepStrictEqual(checkSkillFrontmatter("---\nname: y\ndescription: d\n---\n", "x"),
    { kind: "name-mismatch", name: "y", description: "d" });
  assert.deepStrictEqual(checkSkillFrontmatter("---\nname: x\ndescription: d\n---\nbody", "x"),
    { kind: "ok", name: "x", description: "d" });
});
it("rewrites only the name line", () => {
  const src = "---\nname: y\ndescription: d # keep\n---\nbody\n";
  assert.strictEqual(setFrontmatterName(src, "x"), "---\nname: x\ndescription: d # keep\n---\nbody\n");
  assert.strictEqual(setFrontmatterName("---\ndescription: d\n---\n", "x"), "---\nname: x\ndescription: d\n---\n");
});
it.effect("hash is stable, content-sensitive and ignores the marker", ...) // same tree twice → equal; edit one byte → differs; add .t3-managed → equal
it.effect("rejects a tree over 2,000 files with SkillTooLargeError{limit:'files'}", ...)
```

- [ ] **Step 2:** Run `cd apps/server && vp test run src/skillsSync/skillFiles.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement in `skillFiles.ts`. Parse YAML with the `yaml` package as `ClaudeSkills.ts` does; a frontmatter block is `FRONTMATTER_PATTERN` from that file (copy the regex, it is private).
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(skills-sync): skill name, frontmatter and hash helpers`.

### Task 2: Link strategy

**Files:**

- Create: `apps/server/src/skillsSync/skillLinks.ts`
- Test: `apps/server/src/skillsSync/skillLinks.test.ts`

**Interfaces:**

- Consumes: `hashSkillDirectory` (Task 1).
- Produces:
  - `type ManagedMarker = { store: string; name: string; contentHash: string }` written as JSON to `<copy>/.t3-managed`.
  - `type AgentEntryState = { kind: "missing" } | { kind: "linked" } | { kind: "copied"; contentHash: string; markerHash: string } | { kind: "broken" } | { kind: "occupied" }`
  - `classifyAgentEntry(input: { entryPath: string; storeDir: string; name: string }): Effect<AgentEntryState, never, FileSystem | Path>`. `linked`: entry is a link whose resolved target equals `storeDir/name`. `broken`: a link that does not resolve, or resolves into `storeDir` under another name. `copied`: a real directory with a marker whose `store` equals `storeDir` and `name` equals `name`. Everything else is `occupied`.
  - `linkTypeFor(platform: NodeJS.Platform): "dir" | "junction"`
  - `placeManagedEntry(input: { storeDir; name; entryPath; contentHash }): Effect<"linked" | "copied", SkillLinkError, FileSystem | Path | HostProcess.Platform>` creates parent dirs, tries `node:fs/promises` `symlink(target, entryPath, linkTypeFor(platform))` (`nodeBuiltinImport` disable with `-- reason: Effect FileSystem.symlink cannot create Windows junctions`), on `EPERM`/`EINVAL`/`ENOTSUP`/`EXDEV` falls back to a recursive copy plus marker.
  - `removeManagedEntry(input: { entryPath; state: AgentEntryState; trashDir: string }): Effect<"removed" | "trashed", SkillLinkError, FileSystem | Path>`: unlink a link without following it; a copy whose `contentHash !== markerHash` (edited locally) is moved to `trashDir`, otherwise removed. Refuses `occupied` and `missing` with a defect.
  - `SkillLinkError` (`{ path: string; operation: "link" | "copy" | "remove"; cause }`).

- [ ] **Step 1: Failing tests** (temp dirs, `symlinksSupported` from `@t3tools/shared/testing/symlinks` to skip link cases where unsupported):
  - `classifyAgentEntry` returns each of the five states (build: missing path; link to store/name; link to store/other; dangling link; dir with matching marker; dir without marker; link to an outside dir ⇒ `occupied`).
  - `linkTypeFor("win32") === "junction"`, `linkTypeFor("linux") === "dir"`.
  - `placeManagedEntry` with a stubbed link function failing `EPERM` produces a copy with a marker whose `contentHash` equals the store hash, and returns `"copied"`. Expose the stub seam as an optional `link?: (target, path, type) => Promise<void>` field on the input (default real `symlink`).
  - `removeManagedEntry` on an edited copy returns `"trashed"` and the trash holds the edited file (Review Focus 3); on a link returns `"removed"` and the store folder still exists.
- [ ] **Step 2:** Run `vp test run src/skillsSync/skillLinks.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(skills-sync): link, junction and marked-copy strategy`.

### Task 3: Skill store service

**Files:**

- Create: `apps/server/src/skillsSync/SkillStore.ts`
- Create: `packages/contracts/src/skillsSync.ts` (schemas only in this task)
- Test: `apps/server/src/skillsSync/SkillStore.test.ts`

**Interfaces:**

- Produces in contracts (`packages/contracts/src/skillsSync.ts`, export from the package the way sibling modules are exported):
  - `SkillName` (string schema with the name pattern, branded `SkillName`)
  - `SkillAgentKind = Schema.Literals(["claudeAgent", "codex", "opencode", "antigravity"])`
  - `SkillAgentsTarget = Union(Struct({ mode: Literal("all") }), Struct({ mode: Literal("only"), agents: Array(SkillAgentKind) }))`
  - `ManagedSkillOrigin = Union({ kind: "import", fromPath: string }, { kind: "upload", fileName: string }, { kind: "github", url: string, ref: string, subpath: string }, { kind: "editor" })`
  - `SkillTrashEntry = Struct({ trashId: string, name: SkillName, trashedAt: string /* ISO */ })`
  - `SkillFrontmatterState = Schema.Literals(["ok", "missing", "malformed", "name-mismatch"])`
  - `StoredSkill = Struct({ name: SkillName, description: string, contentHash: string, frontmatter: SkillFrontmatterState, agents: SkillAgentsTarget, origin: ManagedSkillOrigin, createdAt: string, updatedAt: string })`
- Produces in server:
  - `SkillStore` service (`"t3/skillsSync/SkillStore"`) with:
    - `storeDir: string`, `trashDir: string`
    - `list: Effect<ReadonlyArray<StoredSkill>, SkillStoreError>` (`StoredSkill` from contracts). Folders on disk without metadata get `agents: {mode:"all"}`, `origin: {kind:"editor"}` and a metadata row (self-heal).
    - `readSkillMd(name)`, `writeSkillMd(name, contents, { create: boolean })` (create fails with `SkillExistsError` if the folder exists; update fails `SkillNotFoundError`; both validate `checkSkillFrontmatter(...).kind === "ok"` else `SkillFrontmatterInvalidError { name; problem }`)
    - `adoptDirectory(name, sourceDir, origin)`: moves `sourceDir` into `storeDir/name` (rename, or copy + remove across devices), writes metadata.
    - `setAgents(name, agents)`, `rename(from, to)` (moves folder, rewrites frontmatter name, moves metadata), `trash(name): SkillTrashEntry`, `restore(trashId): StoredSkill` (fails `SkillExistsError` if the name is taken again), `listTrash`, `purgeTrash(now)` (older than 30 days).
  - Metadata file `<stateDir>/skills-sync.json`: `{ "version": 1, "skills": { [name]: { agents, origin, createdAt, updatedAt } }, "trash": SkillTrashEntry[] }`, written atomically (temp file + rename) under a `Semaphore(1)`.
  - `layer` reads `ServerConfig` (`stateDir`); `layerAt(stateDir: string)` for tests.

- [ ] **Step 1: Failing tests:** create → list shows it with `frontmatter: "ok"`; create with mismatched frontmatter fails `SkillFrontmatterInvalidError{problem:"name-mismatch"}`; rename moves folder and rewrites `name:`; trash → list empty, `listTrash` has it; restore brings it back; `purgeTrash` with `now = trashedAt + 31d` deletes, `+29d` keeps; a hand-made folder without metadata appears with defaults; concurrent `setAgents` calls on two skills both persist (run with `Effect.all(..., { concurrency: 2 })`).
- [ ] **Step 2:** `vp test run src/skillsSync/SkillStore.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(skills-sync): skill store with metadata and trash`.

### Task 4: Agent skill targets

**Files:**

- Create: `apps/server/src/skillsSync/AgentSkillTargets.ts`
- Modify: `apps/server/src/provider/Drivers/ClaudeSkills.ts` only if Task 0 shows a needed resolver is private (export it; mark `// fork: skills-sync`). Prefer reusing the logic in `apps/server/src/project/AgentSessionScanner.ts:1985-2010` (Claude config dir, Codex `sharedHomePath`) by extracting nothing; call the same exported helpers it calls.
- Test: `apps/server/src/skillsSync/AgentSkillTargets.test.ts`

**Interfaces:**

- Consumes: `ServerSettingsService.getSettings` (`providerInstances`), `HostProcess.HomeDirectory`, `HostProcess.Platform`, process env, Task 0 table.
- Produces:
  - `type SkillTarget = { agent: SkillAgentKind; instanceIds: ReadonlyArray<ProviderInstanceId>; dir: string; sharesWith: ReadonlyArray<SkillAgentKind> }`
  - `AgentSkillTargets` service (`"t3/skillsSync/AgentSkillTargets"`) with `resolve: Effect<ReadonlyArray<SkillTarget>>`: enabled instances of the four drivers, mapped to target dirs per the Task 0 table, **deduplicated by real directory path** (instances sharing a dir merge `instanceIds`).
  - `importSourceDirs: Effect<ReadonlyArray<{ dir: string; agent: SkillAgentKind | "shared" }>>`: all target dirs plus every other user-level folder from the Task 0 table (always including `~/.agents/skills` as `"shared"`).

- [ ] **Step 1: Failing tests** with settings fixtures and a temp home: two Claude instances, one default and one with `homePath`, give two targets; two Claude instances with the same `homePath` give **one** target with both ids (Review Focus 4); a disabled instance is skipped; a `cursor` instance is ignored; Codex with `homePath` targets `<sharedHomePath>/skills`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(skills-sync): resolve agent skill folders per provider instance`.

### Task 5: Fan-out reconcile

**Files:**

- Create: `apps/server/src/skillsSync/SkillFanout.ts`
- Test: `apps/server/src/skillsSync/SkillFanout.test.ts`

**Interfaces:**

- Consumes: `SkillStore.list/storeDir/trashDir`, `AgentSkillTargets.resolve`, `classifyAgentEntry`, `placeManagedEntry`, `removeManagedEntry`, `hashSkillDirectory`.
- Produces (schemas in `packages/contracts/src/skillsSync.ts`, used by the RPC in Task 8):
  - `SkillLinkState = Schema.Literals(["linked", "copied", "missing", "occupied", "broken", "off", "unsupported", "fanout-disabled"])`
  - `SkillTargetStatus = Struct({ name: SkillName, agent: SkillAgentKind, instanceIds: Array(ProviderInstanceId), dir: string, state: SkillLinkState })`
  - `SkillFanout` service (`"t3/skillsSync/SkillFanout"`): `reconcile: Effect<ReadonlyArray<SkillTargetStatus>, SkillLinkError>`, `status: Effect<ReadonlyArray<SkillTargetStatus>>` (classify only, no writes), `enabled: boolean`.
  - `layer` computes `enabled = devUrl === undefined || env T3CODE_SKILLS_FANOUT === "1"`; `layerWith({ enabled })` for tests.

Reconcile rules per (skill, target):

- wanted = `enabled` and (`agents.mode === "all"` or the target's agent is listed).
- wanted + `missing` → place; + `broken` → remove link and place; + `copied` with `markerHash !== store hash` and `contentHash === markerHash` → replace copy; + `copied` edited locally (`contentHash !== markerHash`) → leave it, report `copied` (stage 2 will treat it as a local edit); + `occupied` → report `occupied`, no write.
- not wanted + managed (`linked`/`copied`/`broken`) → `removeManagedEntry`, report `off`; if the target `sharesWith` an agent that is wanted, report `unsupported` instead and do nothing.
- Orphans: any entry in a target dir classified as managed for a name not in the store → remove.
- `enabled === false` → no writes, every row `fanout-disabled`.

- [ ] **Step 1: Failing tests** (temp home, `layerWith({ enabled: true })`): new skill gets linked into all targets; `agents: only [codex]` leaves Claude target without it and reports `off`; a foreign folder of the same name in the Claude target stays byte-identical and reports `occupied` (Review Focus 1); deleting the skill from the store removes its links (orphan sweep); an edited copy is trashed on removal (Review Focus 3, via the Task 2 seam); `enabled: false` writes nothing.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(skills-sync): reconcile store links into agent folders`.

### Task 6: Import

**Files:**

- Create: `apps/server/src/skillsSync/SkillImport.ts`
- Test: `apps/server/src/skillsSync/SkillImport.test.ts`

**Interfaces:**

- Consumes: `AgentSkillTargets.importSourceDirs`, `SkillStore.adoptDirectory/list`, `SkillFanout.reconcile`, `hashSkillDirectory`, `checkSkillFrontmatter`, `setFrontmatterName`, `classifyAgentEntry`.
- Produces (contracts schemas, added to `skillsSync.ts`):
  - `SkillImportSource = { dir: string; agent: SkillAgentKind | "shared"; path: string; contentHash: string; frontmatter: "ok" | "missing" | "malformed" | "name-mismatch"; frontmatterName?: string }`
  - `SkillImportCandidate = { name: SkillName; sources: Array<SkillImportSource>; identical: boolean; alreadyManaged: boolean }`
  - `SkillImportSelection = { name: SkillName; sourcePath: string; fixFrontmatterName: boolean }`
  - `SkillImportResult = { imported: Array<SkillName>; failed: Array<{ name: SkillName; reason: "frontmatter" | "exists" | "not-a-directory" | "io" }> }`
- `SkillImport` service: `scan: Effect<ReadonlyArray<SkillImportCandidate>>`, `apply(selections): Effect<SkillImportResult>`.

Rules:

- Scan lists real directories containing `SKILL.md` directly under each source dir. Entries that are managed (`linked`/`copied`) are skipped. A symlink or junction pointing outside the store is **listed but not importable** (`not-a-directory`) so external targets are never moved (Review Focus 2). Names failing `isManagedSkillName` are skipped.
- Apply per selection: optionally rewrite frontmatter name; `adoptDirectory(name, sourcePath, { kind: "import", fromPath })`; every other source folder of the same name (identical or not) is moved to the trash, never deleted; then one `SkillFanout.reconcile` at the end, which places links at every source location that is a target dir.
- Crash safety: `adoptDirectory` happens before any link work, and startup reconcile (Task 8) recreates missing links (Review Focus 5).

- [ ] **Step 1: Failing tests:** two identical copies in Claude and Codex targets → one candidate `identical: true`; apply → store has it, both locations are links, trash holds the second copy; differing copies → `identical: false`, apply with the chosen path keeps the other in trash; a symlinked skill dir pointing to `/tmp/elsewhere` is listed with no importable source and `/tmp/elsewhere` is untouched after apply; `~/.agents/skills/foo` imports and leaves a link only where a target dir exists; simulate crash: call `adoptDirectory` alone, then `SkillFanout.reconcile` → links exist (Review Focus 5); `fixFrontmatterName: true` repairs a mismatch.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(skills-sync): import existing agent skills into the store`.

### Task 7: Add from zip and GitHub

**Files:**

- Create: `apps/server/src/skillsSync/SkillSources.ts`
- Test: `apps/server/src/skillsSync/SkillSources.test.ts`

**Interfaces:**

- Consumes: `openZipArchive` (`apps/server/src/zipArchive.ts`; extraction reference `apps/server/src/preview/PreviewBrowser.ts:247`), `ChildProcessSpawner` for `git`, `SkillStore.adoptDirectory`, `checkSkillFrontmatter`, size limits from Task 1.
- Produces:
  - `SkillSources` service: `fromZip(input: { fileName: string; bytes: Uint8Array }): Effect<SkillName, SkillSourceError>`, `fromGithub(input: { url: string }): Effect<SkillName, SkillSourceError>`.
  - `SkillSourceError` with `reason: "too-large" | "no-skill-md" | "frontmatter" | "unsafe-path" | "exists" | "bad-url" | "git-failed"`.
  - `parseGithubSkillUrl(url): { cloneUrl: string; ref: string | undefined; subpath: string } | undefined` (pure): accepts `https://github.com/<o>/<r>`, `.../tree/<ref>/<path...>`; rejects everything else.
- Zip: `SKILL.md` at archive root or inside exactly one top-level folder; name = frontmatter `name` (must pass `isManagedSkillName`); reject entries with `..`, absolute paths or symlinks (`unsafe-path`).
- GitHub: `git clone --depth 1 [--branch <ref>] <cloneUrl> <tmp>` in a scoped temp dir; the dir at `subpath` must contain `SKILL.md`; adopt with origin `{ kind: "github", url, ref: <resolved HEAD sha>, subpath }`.

- [ ] **Step 1: Failing tests:** `parseGithubSkillUrl` table (root, tree/ref/path, trailing slash, non-GitHub host ⇒ undefined); zip with root `SKILL.md` adopts; zip with `../evil` fails `unsafe-path`; zip without `SKILL.md` fails `no-skill-md`; GitHub via a local bare repo: make the URL parser injectable as a `cloneUrlFor` seam so the test passes `file://<bare repo>` and asserts the skill lands with the origin's `ref` set to the commit sha.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(skills-sync): add skills from zip or GitHub`.

### Task 8: SkillsManager, RPC, auth, server wiring

**Files:**

- Create: `apps/server/src/skillsSync/SkillsManager.ts`
- Test: `apps/server/src/skillsSync/SkillsManager.test.ts`
- Modify (hooks, each marked `// fork: skills-sync`): `packages/contracts/src/skillsSync.ts` (RPC payload/result schemas), `packages/contracts/src/rpc.ts` (`WS_METHODS` entries, `Rpc.make` definitions, add to `WsRpcGroup`), `packages/contracts/src/clientRpcPermissions.ts` (`CLIENT_GUARDED_RPC_SCOPES` for writes), `apps/server/src/auth/RpcAuthorization.ts` (`RPC_REQUIRED_SCOPES` for reads), `apps/server/src/ws.ts` (handlers), `apps/server/src/server.ts` (add `SkillsManager.layer` with its dependencies to `layerRuntimeCoreDependenciesBase` at line ~746).

**Interfaces:**

- Consumes: all services above.
- Produces RPC methods (all payload/result schemas in `skillsSync.ts`; errors: one `SkillsOperationError { operation; reason }` union member per handler plus `EnvironmentAuthorizationError`):

| WS_METHODS key      | method string        | payload                                  | success                                                                                               | scope                        |
| ------------------- | -------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------- |
| `skillsList`        | `skills.list`        | `{}`                                     | `SkillsListResult = { skills: ManagedSkillView[]; trash: SkillTrashEntry[]; fanoutEnabled: boolean }` | `AuthOrchestrationReadScope` |
| `skillsRead`        | `skills.read`        | `{ name }`                               | `{ skillMd: string }`                                                                                 | `AuthOrchestrationReadScope` |
| `skillsSave`        | `skills.save`        | `{ name; skillMd; create: boolean }`     | `ManagedSkillView`                                                                                    | `AuthSettingsWriteScope`     |
| `skillsRename`      | `skills.rename`      | `{ from; to }`                           | `ManagedSkillView`                                                                                    | `AuthSettingsWriteScope`     |
| `skillsSetAgents`   | `skills.setAgents`   | `{ name; agents: SkillAgentsTarget }`    | `ManagedSkillView`                                                                                    | `AuthSettingsWriteScope`     |
| `skillsDelete`      | `skills.delete`      | `{ name }`                               | `SkillTrashEntry`                                                                                     | `AuthSettingsWriteScope`     |
| `skillsRestore`     | `skills.restore`     | `{ trashId }`                            | `ManagedSkillView`                                                                                    | `AuthSettingsWriteScope`     |
| `skillsRelease`     | `skills.release`     | `{ name }`                               | `{}`                                                                                                  | `AuthSettingsWriteScope`     |
| `skillsImportScan`  | `skills.importScan`  | `{}`                                     | `{ candidates: SkillImportCandidate[] }`                                                              | `AuthOrchestrationReadScope` |
| `skillsImportApply` | `skills.importApply` | `{ selections: SkillImportSelection[] }` | `SkillImportResult`                                                                                   | `AuthSettingsWriteScope`     |
| `skillsAddZip`      | `skills.addZip`      | `{ fileName; bytes: Uint8Array }`        | `ManagedSkillView`                                                                                    | `AuthSettingsWriteScope`     |
| `skillsAddGithub`   | `skills.addGithub`   | `{ url }`                                | `ManagedSkillView`                                                                                    | `AuthSettingsWriteScope`     |
| `skillsReconcile`   | `skills.reconcile`   | `{}`                                     | `{ statuses: SkillTargetStatus[] }`                                                                   | `AuthSettingsWriteScope`     |

`ManagedSkillView = StoredSkill & { targets: SkillTargetStatus[] }` (the rows for that skill).

- `SkillsManager` service (`"t3/skillsSync/SkillsManager"`), one method per row above. Every mutating method runs `SkillFanout.reconcile` after the store change and returns fresh views. `release(name)`: copy the store folder as a plain folder into each target where it is currently `linked`/`copied` (replacing the managed entry), then trash the store copy.
- Startup: `layer` runs `purgeTrash(now)` then `reconcile` once in a forked fiber, logging failures (bounded attributes, no paths with user content in error messages).

- [ ] **Step 1: Failing test** (`SkillsManager.test.ts`, temp home, fan-out enabled): `save(create)` → `list` view has a `linked` target for each agent; `setAgents only codex` → Claude target `off`; `delete` → no links, trash entry; `restore` → linked again; `release` → agent folders hold plain folders without marker, store empty.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement the service, then the contracts, scopes, handlers (decode → one manager call → map errors; nothing else) and layer wiring.
- [ ] **Step 4:** Run the test → PASS. Then `vp run typecheck` and `vp check` → clean (knip included).
- [ ] **Step 5:** Commit `feat(skills-sync): skills RPC and server wiring`.

### Task 9: Client state and the Skills & tools settings page

**Files:**

- Create: `packages/client-runtime/src/state/skills.ts`, `apps/web/src/state/skills.ts`, `apps/web/src/routes/_chat.settings.skills.tsx`, `apps/web/src/components/settings/skills/SkillsSettingsPanel.tsx`, `SkillsTable.tsx`, `SkillEditorDialog.tsx`, `SkillImportDialog.tsx`, `AddSkillDialog.tsx`, `skillsTable.logic.ts`
- Test: `apps/web/src/components/settings/skills/skillsTable.logic.test.ts`
- Modify (hooks): `apps/web/src/components/settings/settingsSearch.ts` (`SettingsPath` union, `SETTINGS_SECTION_LABELS` `msg("Skills & tools")`, add `"/settings/skills"` to the `Agents` nav group after `"/settings/providers"`), `apps/web/src/components/settings/SettingsSidebarNav.tsx` (`SETTINGS_SECTION_ICONS["/settings/skills"] = SparklesIcon` or another lucide icon), `apps/web/src/routes/_chat.settings.tsx` (`singleEnvironment` includes `/settings/skills`).

**Interfaces:**

- Consumes: RPC table from Task 8. Pattern: `packages/client-runtime/src/state/peerLinks.ts` (`createEnvironmentRpcQueryAtomFamily`, `createEnvironmentRpcCommand`) and its web wiring `apps/web/src/state/peerLinks.ts`.
- Produces:
  - `createSkillsEnvironmentAtoms(runtime)` returning `{ list, read, importScan, save, rename, setAgents, remove, restore, release, importApply, addZip, addGithub, reconcile, refresh(registry, environmentId) }`; every command refreshes `list` on success.
  - `skillsTable.logic.ts`: `toSkillRows(view: SkillsListResult): SkillRow[]` where `SkillRow = { name; description; problem?: "frontmatter"; agents: Record<SkillAgentKind, { state: SkillLinkState; enabled: boolean; toggleable: boolean }>; worst: SkillLinkState }`; `toggleable` is false for `occupied`, `unsupported`, `fanout-disabled`. `worst` ranks `occupied > broken > unsupported > missing > off > copied > linked`.

UI (stage 1 shows only the **Skills** tab; MCP and Plugins tabs come in later stages):

- Header: environment picker comes from `singleEnvironment`; buttons **Import…**, **Add** (menu: New skill, Upload zip, From GitHub), **Re-link** (`reconcile`). If `fanoutEnabled === false`, a banner: "Skill links are off on this server (dev mode). Set T3CODE_SKILLS_FANOUT=1 to enable."
- Table: one row per skill; columns name + description, then one column per agent with a toggle and a state chip (`linked`, `copy`, `off`, `occupied`, `broken`, `shared`). Row menu: Edit, Rename, Release, Delete. A **Trash** section lists trashed skills with Restore.
- Editor dialog edits `SKILL.md` text (plain `<textarea>`-style editor primitive from `components/ui`), shows the frontmatter problem inline, saves via `save`.
- Import dialog: candidates list; identical ones preselected; for differing ones a radio per source; a checkbox "Fix frontmatter name" shown when needed; sources that are external links shown disabled with the reason.
- After any change, show the existing "restart the agent session to pick this up" hint pattern used for MCP changes.
- Delete confirm text: "Move <name> to trash? It is removed from every agent. You can restore it for 30 days."

- [ ] **Step 1: Failing test** `skillsTable.logic.test.ts`: `toSkillRows` maps a view with mixed states into rows with correct `toggleable` and `worst`.
- [ ] **Step 2:** `cd apps/web && vp test run --project unit src/components/settings/skills/skillsTable.logic.test.ts` → FAIL.
- [ ] **Step 3:** Implement atoms, logic, components, route and nav hooks. Primitives from `components/ui` only; no `useMemo`/`useCallback` (React Compiler).
- [ ] **Step 4:** Test → PASS; `vp check`, `vp run typecheck`, `vp run i18n:check` (report if it fails only for missing translations).
- [ ] **Step 5:** Commit `feat(skills-sync): Skills & tools settings page`.

### Task 10: End-to-end check on a throwaway home, then the real machine

No new code unless a defect is found (then: failing test in the owning task's test file, fix, commit).

- [ ] **Step 1:** `vp install` at the repo root if not done. Start the dev server against a temp home with fan-out on: `HOME=$(mktemp -d) T3CODE_SKILLS_FANOUT=1 vp run dev` (see `docs/operations/00_development.md` for the right dev command and host flags; listen on `0.0.0.0` and report both `http://localhost:<port>` and `http://<tailscale ip -4>:<port>`). Seed that temp home with one Claude skill, one `~/.agents/skills` skill, and a same-named foreign folder in the Codex target.
- [ ] **Step 2:** In the browser: Import both, confirm links on disk (`ls -la <temp home>/.claude/skills`), see `occupied` for the foreign one, create a new skill in the editor, toggle Codex off, delete and restore. Each step: check the disk state matches the table.
- [ ] **Step 3:** Confirm agents see it: start a Claude thread and a Codex thread in the dev app and check the `$` menu lists the new skill (and not the toggled-off one for Codex).
- [ ] **Step 4:** Report results with the disk listings. Stop here; running it against the real home is the user's call.
