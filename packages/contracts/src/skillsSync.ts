// fork: skills-sync — wire contracts for Settings → Skills & tools.
import * as Schema from "effect/Schema";

import { ProviderInstanceId } from "./providerInstance.ts";

export const SkillName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
).pipe(Schema.brand("SkillName"));
export type SkillName = typeof SkillName.Type;

export const SkillAgentKind = Schema.Literals(["claudeAgent", "codex", "opencode", "antigravity"]);
export type SkillAgentKind = typeof SkillAgentKind.Type;
export const SKILL_AGENT_KINDS: ReadonlyArray<SkillAgentKind> = [
  "claudeAgent",
  "codex",
  "opencode",
  "antigravity",
];

export const SkillAgentsTarget = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("all") }),
  Schema.Struct({ mode: Schema.Literal("only"), agents: Schema.Array(SkillAgentKind) }),
]);
export type SkillAgentsTarget = typeof SkillAgentsTarget.Type;

export const ManagedSkillOrigin = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("import"), fromPath: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("upload"), fileName: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("github"),
    url: Schema.String,
    ref: Schema.String,
    subpath: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("editor") }),
  Schema.Struct({ kind: Schema.Literal("sync"), fromEnvironmentId: Schema.String }),
]);
export type ManagedSkillOrigin = typeof ManagedSkillOrigin.Type;

export const SkillTrashEntry = Schema.Struct({
  trashId: Schema.String,
  name: SkillName,
  trashedAt: Schema.String,
});
export type SkillTrashEntry = typeof SkillTrashEntry.Type;

export const SkillFrontmatterState = Schema.Literals([
  "ok",
  "missing",
  "malformed",
  "name-mismatch",
]);
export type SkillFrontmatterState = typeof SkillFrontmatterState.Type;

/** Which machines (environment ids) an item is fanned out on; others only park it. */
export const SyncMachinesTarget = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("all") }),
  Schema.Struct({ mode: Schema.Literal("only"), ids: Schema.Array(Schema.String) }),
  Schema.Struct({ mode: Schema.Literal("except"), ids: Schema.Array(Schema.String) }),
]);
export type SyncMachinesTarget = typeof SyncMachinesTarget.Type;

export const StoredSkill = Schema.Struct({
  name: SkillName,
  description: Schema.String,
  contentHash: Schema.String,
  frontmatter: SkillFrontmatterState,
  agents: SkillAgentsTarget,
  machines: SyncMachinesTarget,
  origin: ManagedSkillOrigin,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type StoredSkill = typeof StoredSkill.Type;

export const SkillLinkState = Schema.Literals([
  "linked",
  "copied",
  "missing",
  "occupied",
  "broken",
  "off",
  "unsupported",
  "fanout-disabled",
]);
export type SkillLinkState = typeof SkillLinkState.Type;

export const SkillTargetStatus = Schema.Struct({
  name: SkillName,
  agent: SkillAgentKind,
  instanceIds: Schema.Array(ProviderInstanceId),
  dir: Schema.String,
  state: SkillLinkState,
});
export type SkillTargetStatus = typeof SkillTargetStatus.Type;

export const SkillImportSource = Schema.Struct({
  dir: Schema.String,
  agent: Schema.Union([SkillAgentKind, Schema.Literal("shared")]),
  path: Schema.String,
  contentHash: Schema.String,
  frontmatter: SkillFrontmatterState,
  frontmatterName: Schema.optionalKey(Schema.String),
  /** A link or junction to somewhere outside the store: listed, never moved. */
  external: Schema.Boolean,
});
export type SkillImportSource = typeof SkillImportSource.Type;

export const SkillImportCandidate = Schema.Struct({
  name: SkillName,
  sources: Schema.Array(SkillImportSource),
  identical: Schema.Boolean,
  alreadyManaged: Schema.Boolean,
});
export type SkillImportCandidate = typeof SkillImportCandidate.Type;

export const SkillImportSelection = Schema.Struct({
  name: SkillName,
  sourcePath: Schema.String,
  fixFrontmatterName: Schema.Boolean,
});
export type SkillImportSelection = typeof SkillImportSelection.Type;

export const SkillImportFailureReason = Schema.Literals([
  "frontmatter",
  "exists",
  "not-a-directory",
  "too-large",
  "io",
]);
export const SkillImportResult = Schema.Struct({
  imported: Schema.Array(SkillName),
  failed: Schema.Array(Schema.Struct({ name: SkillName, reason: SkillImportFailureReason })),
});
export type SkillImportResult = typeof SkillImportResult.Type;

export const ManagedSkillView = Schema.Struct({
  ...StoredSkill.fields,
  targets: Schema.Array(SkillTargetStatus),
});
export type ManagedSkillView = typeof ManagedSkillView.Type;

export const SkillsListResult = Schema.Struct({
  skills: Schema.Array(ManagedSkillView),
  trash: Schema.Array(SkillTrashEntry),
  fanoutEnabled: Schema.Boolean,
});
export type SkillsListResult = typeof SkillsListResult.Type;

// RPC payloads.
export const SkillsEmptyInput = Schema.Struct({});
export const SkillsNameInput = Schema.Struct({ name: SkillName });
export const SkillsReadResult = Schema.Struct({ skillMd: Schema.String });
export const SkillsSaveInput = Schema.Struct({
  name: SkillName,
  skillMd: Schema.String.check(Schema.isMaxLength(1_000_000)),
  create: Schema.Boolean,
});
export const SkillsRenameInput = Schema.Struct({ from: SkillName, to: SkillName });
export const SkillsSetAgentsInput = Schema.Struct({ name: SkillName, agents: SkillAgentsTarget });
export const SkillsSetMachinesInput = Schema.Struct({
  name: SkillName,
  machines: SyncMachinesTarget,
});
export const SkillsRestoreInput = Schema.Struct({ trashId: Schema.String });
export const SkillsImportScanResult = Schema.Struct({
  candidates: Schema.Array(SkillImportCandidate),
});
export const SkillsImportApplyInput = Schema.Struct({
  selections: Schema.Array(SkillImportSelection),
});
/** A zip upload, base64 so it rides the JSON WebSocket; 28 MB covers a 20 MB archive. */
export const SkillsAddZipInput = Schema.Struct({
  fileName: Schema.String.check(Schema.isMaxLength(255)),
  contentBase64: Schema.String.check(Schema.isMaxLength(28_000_000)),
});
export const SkillsAddGithubInput = Schema.Struct({
  url: Schema.String.check(Schema.isMaxLength(2_000)),
});
export const SkillsReconcileResult = Schema.Struct({ statuses: Schema.Array(SkillTargetStatus) });

export const SkillsOperationReason = Schema.Literals([
  "not-found",
  "exists",
  "invalid-name",
  "frontmatter",
  "too-large",
  "no-skill-md",
  "unsafe-path",
  "bad-url",
  "git-failed",
  "io",
  "conflict",
  "unsupported",
]);
export type SkillsOperationReason = typeof SkillsOperationReason.Type;

export class SkillsOperationError extends Schema.TaggedError<SkillsOperationError>()(
  "SkillsOperationError",
  {
    operation: Schema.String,
    reason: SkillsOperationReason,
  },
) {
  override get message(): string {
    return `Skills ${this.operation} failed: ${this.reason}.`;
  }
}
