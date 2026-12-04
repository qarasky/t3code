// fork: skills-sync — wire contracts for Settings → Skills & tools.
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { McpServerConfig } from "./agentTools.ts";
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
  "cli-failed",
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

// Stage 2+: sync between machines (version vectors, tombstones, conflicts).

export const SyncVersion = Schema.Record(Schema.String, Schema.Number);
export type SyncVersion = typeof SyncVersion.Type;

export const SyncManifestEntry = Schema.Struct({
  /** `skill:<name>`, `mcp:<name>`, `plugin:<agent>:<plugin>@<marketplace>` or `secret:<name>`. */
  id: Schema.String,
  version: SyncVersion,
  contentHash: Schema.String,
  deleted: Schema.Boolean,
});
export type SyncManifestEntry = typeof SyncManifestEntry.Type;

export const SYNC_PROTOCOL_VERSION = 1;
export const SyncManifest = Schema.Struct({
  protocol: Schema.Number,
  environmentId: Schema.String,
  entries: Schema.Array(SyncManifestEntry),
});
export type SyncManifest = typeof SyncManifest.Type;

export const SyncSkillPayload = Schema.Struct({
  kind: Schema.Literal("skill"),
  files: Schema.Array(Schema.Struct({ path: Schema.String, contentBase64: Schema.String })),
  agents: SkillAgentsTarget,
  machines: SyncMachinesTarget,
});
export const SyncMcpPayload = Schema.Struct({
  kind: Schema.Literal("mcp"),
  /** The server as settings.json holds it: sensitive values redacted. */
  config: McpServerConfig,
});
export const PluginAgentKind = Schema.Literals(["claude", "codex"]);
export type PluginAgentKind = typeof PluginAgentKind.Type;
export const SyncPluginPayload = Schema.Struct({
  kind: Schema.Literal("plugin"),
  agent: PluginAgentKind,
  plugin: Schema.String,
  marketplace: Schema.String,
  /** What `<agent> plugin marketplace add` takes: a GitHub repo, URL or path. */
  marketplaceSource: Schema.String,
  enabled: Schema.Boolean,
  /** Link the plugin's skills into the other agents' folders. */
  exposeSkills: Schema.Boolean,
});
export type SyncPluginPayload = typeof SyncPluginPayload.Type;
export const SyncSecretPayload = Schema.Struct({
  kind: Schema.Literal("secret"),
  value: Schema.String,
});
export const SyncPayload = Schema.Union([
  SyncSkillPayload,
  SyncMcpPayload,
  SyncPluginPayload,
  SyncSecretPayload,
]);
export type SyncPayload = typeof SyncPayload.Type;

export const SyncApplyEntry = Schema.Struct({
  ...SyncManifestEntry.fields,
  payload: Schema.optionalKey(SyncPayload),
});
export type SyncApplyEntry = typeof SyncApplyEntry.Type;

export const SyncApplyResult = Schema.Struct({
  applied: Schema.Array(Schema.String),
  conflicts: Schema.Array(Schema.String),
  /** Entries the receiver needs a payload for; send them again with one. */
  needPayload: Schema.Array(Schema.String),
  failed: Schema.Array(Schema.String),
});
export type SyncApplyResult = typeof SyncApplyResult.Type;

export const SyncFetchInput = Schema.Struct({ ids: Schema.Array(Schema.String) });
export const SyncFetchResult = Schema.Struct({
  entries: Schema.Array(SyncApplyEntry),
});
export const SyncApplyInput = Schema.Struct({
  fromEnvironmentId: Schema.String,
  entries: Schema.Array(SyncApplyEntry),
});

export const SyncConflict = Schema.Struct({
  id: Schema.String,
  fromEnvironmentId: Schema.String,
  localDeleted: Schema.Boolean,
  remoteDeleted: Schema.Boolean,
  at: Schema.String,
});
export type SyncConflict = typeof SyncConflict.Type;

export const SyncPeerStatus = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
  lastSyncAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
export type SyncPeerStatus = typeof SyncPeerStatus.Type;

export const SyncStatusResult = Schema.Struct({
  environmentId: Schema.String,
  peers: Schema.Array(SyncPeerStatus),
  conflicts: Schema.Array(SyncConflict),
});
export type SyncStatusResult = typeof SyncStatusResult.Type;

export const SyncResolveConflictInput = Schema.Struct({
  id: Schema.String,
  keep: Schema.Literals(["local", "remote"]),
});

// Stage 3: MCP servers from the agents' own configs into T3's settings.

export const McpImportAgent = Schema.Literals(["claude", "codex", "opencode", "antigravity"]);
export type McpImportAgent = typeof McpImportAgent.Type;

export const McpImportCandidate = Schema.Struct({
  /** `<agent>:<name as written there>`. */
  id: Schema.String,
  agent: McpImportAgent,
  sourcePath: Schema.String,
  sourceName: Schema.String,
  /** The name it gets in T3 (lowercase, `[a-z][a-z0-9_-]*`). */
  name: Schema.String,
  /** Sensitive values blank, like settings show them. */
  config: Schema.NullOr(McpServerConfig),
  /** `same`: T3 has it already, importing only removes it from the agent. */
  existing: Schema.Literals(["none", "same", "different"]),
  problem: Schema.NullOr(Schema.String),
});
export type McpImportCandidate = typeof McpImportCandidate.Type;

export const McpImportScanResult = Schema.Struct({
  candidates: Schema.Array(McpImportCandidate),
});
export const McpImportApplyInput = Schema.Struct({
  ids: Schema.Array(Schema.String),
  /** Remove imported servers from the agent's config (after a backup next to it). */
  removeFromSource: Schema.Boolean,
});
export const McpImportResult = Schema.Struct({
  imported: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  backups: Schema.Array(Schema.String),
  failed: Schema.Array(Schema.Struct({ id: Schema.String, reason: Schema.String })),
});
export type McpImportResult = typeof McpImportResult.Type;

// Stage 4: Claude Code and Codex plugins, installed through their own CLIs.

export const ManagedPluginView = Schema.Struct({
  /** `plugin:<agent>:<plugin>@<marketplace>`. */
  id: Schema.String,
  agent: PluginAgentKind,
  plugin: Schema.String,
  marketplace: Schema.String,
  marketplaceSource: Schema.String,
  enabled: Schema.Boolean,
  exposeSkills: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  /** Skills the plugin ships, by folder name. */
  skills: Schema.Array(Schema.String),
});
export type ManagedPluginView = typeof ManagedPluginView.Type;

export const PluginsListResult = Schema.Struct({
  plugins: Schema.Array(ManagedPluginView),
  /** Agents whose plugin registry was found on this machine. */
  agents: Schema.Array(PluginAgentKind),
});
export type PluginsListResult = typeof PluginsListResult.Type;

const PluginToken = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/));
export const PluginsInstallInput = Schema.Struct({
  agent: PluginAgentKind,
  plugin: PluginToken,
  marketplace: PluginToken,
  /** For a marketplace this machine does not know yet: `owner/repo`, a URL or a path. */
  marketplaceSource: Schema.String,
});
export const PluginsIdInput = Schema.Struct({ id: Schema.String });
export const PluginsSetEnabledInput = Schema.Struct({ id: Schema.String, enabled: Schema.Boolean });
export const PluginsSetExposeSkillsInput = Schema.Struct({
  id: Schema.String,
  exposeSkills: Schema.Boolean,
});

export const SKILLS_WS_METHODS = {
  skillsList: "skills.list",
  skillsRead: "skills.read",
  skillsSave: "skills.save",
  skillsRename: "skills.rename",
  skillsSetAgents: "skills.setAgents",
  skillsSetMachines: "skills.setMachines",
  skillsDelete: "skills.delete",
  skillsRestore: "skills.restore",
  skillsRelease: "skills.release",
  skillsImportScan: "skills.importScan",
  skillsImportApply: "skills.importApply",
  skillsAddZip: "skills.addZip",
  skillsAddGithub: "skills.addGithub",
  skillsReconcile: "skills.reconcile",
  skillsSyncManifest: "skills.syncManifest",
  skillsSyncFetch: "skills.syncFetch",
  skillsSyncApply: "skills.syncApply",
  skillsSyncStatus: "skills.syncStatus",
  skillsSyncNow: "skills.syncNow",
  skillsSyncResolveConflict: "skills.syncResolveConflict",
  skillsMcpImportScan: "skills.mcpImportScan",
  skillsMcpImportApply: "skills.mcpImportApply",
  skillsPluginsList: "skills.pluginsList",
  skillsPluginsInstall: "skills.pluginsInstall",
  skillsPluginsRemove: "skills.pluginsRemove",
  skillsPluginsSetEnabled: "skills.pluginsSetEnabled",
  skillsPluginsSetExposeSkills: "skills.pluginsSetExposeSkills",
} as const;

const skillsError = Schema.Union([SkillsOperationError, EnvironmentAuthorizationError]);
const skillsRpc = <
  const Tag extends string,
  Payload extends Schema.Top,
  Success extends Schema.Top,
>(
  tag: Tag,
  payload: Payload,
  success: Success,
) => Rpc.make(tag, { payload, success, error: skillsError });

export const SKILLS_RPCS = [
  skillsRpc(SKILLS_WS_METHODS.skillsList, SkillsEmptyInput, SkillsListResult),
  skillsRpc(SKILLS_WS_METHODS.skillsRead, SkillsNameInput, SkillsReadResult),
  skillsRpc(SKILLS_WS_METHODS.skillsSave, SkillsSaveInput, ManagedSkillView),
  skillsRpc(SKILLS_WS_METHODS.skillsRename, SkillsRenameInput, ManagedSkillView),
  skillsRpc(SKILLS_WS_METHODS.skillsSetAgents, SkillsSetAgentsInput, ManagedSkillView),
  skillsRpc(SKILLS_WS_METHODS.skillsSetMachines, SkillsSetMachinesInput, ManagedSkillView),
  skillsRpc(SKILLS_WS_METHODS.skillsDelete, SkillsNameInput, SkillTrashEntry),
  skillsRpc(SKILLS_WS_METHODS.skillsRestore, SkillsRestoreInput, ManagedSkillView),
  skillsRpc(SKILLS_WS_METHODS.skillsRelease, SkillsNameInput, SkillsEmptyInput),
  skillsRpc(SKILLS_WS_METHODS.skillsImportScan, SkillsEmptyInput, SkillsImportScanResult),
  skillsRpc(SKILLS_WS_METHODS.skillsImportApply, SkillsImportApplyInput, SkillImportResult),
  skillsRpc(SKILLS_WS_METHODS.skillsAddZip, SkillsAddZipInput, ManagedSkillView),
  skillsRpc(SKILLS_WS_METHODS.skillsAddGithub, SkillsAddGithubInput, ManagedSkillView),
  skillsRpc(SKILLS_WS_METHODS.skillsReconcile, SkillsEmptyInput, SkillsReconcileResult),
  // The client channel (courier) never carries secrets: these omit `secret:` entries.
  skillsRpc(SKILLS_WS_METHODS.skillsSyncManifest, SkillsEmptyInput, SyncManifest),
  skillsRpc(SKILLS_WS_METHODS.skillsSyncFetch, SyncFetchInput, SyncFetchResult),
  skillsRpc(SKILLS_WS_METHODS.skillsSyncApply, SyncApplyInput, SyncApplyResult),
  skillsRpc(SKILLS_WS_METHODS.skillsSyncStatus, SkillsEmptyInput, SyncStatusResult),
  skillsRpc(SKILLS_WS_METHODS.skillsSyncNow, SkillsEmptyInput, SyncStatusResult),
  skillsRpc(
    SKILLS_WS_METHODS.skillsSyncResolveConflict,
    SyncResolveConflictInput,
    SyncStatusResult,
  ),
  skillsRpc(SKILLS_WS_METHODS.skillsMcpImportScan, SkillsEmptyInput, McpImportScanResult),
  skillsRpc(SKILLS_WS_METHODS.skillsMcpImportApply, McpImportApplyInput, McpImportResult),
  skillsRpc(SKILLS_WS_METHODS.skillsPluginsList, SkillsEmptyInput, PluginsListResult),
  skillsRpc(SKILLS_WS_METHODS.skillsPluginsInstall, PluginsInstallInput, PluginsListResult),
  skillsRpc(SKILLS_WS_METHODS.skillsPluginsRemove, PluginsIdInput, PluginsListResult),
  skillsRpc(SKILLS_WS_METHODS.skillsPluginsSetEnabled, PluginsSetEnabledInput, PluginsListResult),
  skillsRpc(
    SKILLS_WS_METHODS.skillsPluginsSetExposeSkills,
    PluginsSetExposeSkillsInput,
    PluginsListResult,
  ),
] as const;

export const SKILLS_WRITE_SCOPES = {
  [SKILLS_WS_METHODS.skillsSave]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsRename]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsSetAgents]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsSetMachines]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsDelete]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsRestore]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsRelease]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsImportApply]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsAddZip]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsAddGithub]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsReconcile]: AuthSettingsWriteScope,
  // Reading content to carry it elsewhere, and writing it here, both need Settings write.
  [SKILLS_WS_METHODS.skillsSyncManifest]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsSyncFetch]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsSyncApply]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsSyncNow]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsSyncResolveConflict]: AuthSettingsWriteScope,
  // Agent configs hold keys; reading them is a Settings matter.
  [SKILLS_WS_METHODS.skillsMcpImportScan]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsMcpImportApply]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsPluginsInstall]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsPluginsRemove]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsPluginsSetEnabled]: AuthSettingsWriteScope,
  [SKILLS_WS_METHODS.skillsPluginsSetExposeSkills]: AuthSettingsWriteScope,
} as const;

export const SKILLS_READ_SCOPES = {
  [SKILLS_WS_METHODS.skillsList]: AuthOrchestrationReadScope,
  [SKILLS_WS_METHODS.skillsRead]: AuthOrchestrationReadScope,
  [SKILLS_WS_METHODS.skillsImportScan]: AuthOrchestrationReadScope,
  [SKILLS_WS_METHODS.skillsSyncStatus]: AuthOrchestrationReadScope,
  [SKILLS_WS_METHODS.skillsPluginsList]: AuthOrchestrationReadScope,
} as const;

export type SkillsWsMethod = (typeof SKILLS_WS_METHODS)[keyof typeof SKILLS_WS_METHODS];
/** Metric/trace aggregate label for every skills RPC. */
export const SKILLS_RPC_AGGREGATES = Object.fromEntries(
  Object.values(SKILLS_WS_METHODS).map((method) => [method, "skills"]),
) as Readonly<Record<SkillsWsMethod, "skills">>;
