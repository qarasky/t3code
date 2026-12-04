// fork: skills-sync — pure helpers for Settings → Skills & tools.
import {
  SKILL_AGENT_KINDS,
  type ManagedSkillView,
  type McpServerConfig,
  type McpServerVariable,
  type SkillAgentKind,
  type SkillAgentsTarget,
  type SkillImportCandidate,
  type SkillImportSelection,
  type SkillLinkState,
  type SyncPeerStatus,
} from "@t3tools/contracts";

export const AGENT_LABELS: Readonly<Record<SkillAgentKind, string>> = {
  claudeAgent: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

export function enabledAgents(target: SkillAgentsTarget): ReadonlySet<SkillAgentKind> {
  return new Set(target.mode === "all" ? SKILL_AGENT_KINDS : target.agents);
}

/** Turns one agent on or off; every agent on again is `all`, so a new agent gets it too. */
export function toggleAgent(
  target: SkillAgentsTarget,
  agent: SkillAgentKind,
  on: boolean,
): SkillAgentsTarget {
  const next = new Set(enabledAgents(target));
  if (on) next.add(agent);
  else next.delete(agent);
  if (SKILL_AGENT_KINDS.every((kind) => next.has(kind))) return { mode: "all" };
  return { mode: "only", agents: SKILL_AGENT_KINDS.filter((kind) => next.has(kind)) };
}

const STATE_SEVERITY: Readonly<Record<SkillLinkState, number>> = {
  broken: 7,
  occupied: 6,
  missing: 5,
  copied: 4,
  linked: 3,
  unsupported: 2,
  "fanout-disabled": 1,
  off: 0,
};

/** The state that needs attention most among an agent's folders, or null when it has none. */
export function agentState(view: ManagedSkillView, agent: SkillAgentKind): SkillLinkState | null {
  let worst: SkillLinkState | null = null;
  for (const target of view.targets) {
    if (target.agent !== agent) continue;
    if (worst === null || STATE_SEVERITY[target.state] > STATE_SEVERITY[worst]) {
      worst = target.state;
    }
  }
  return worst;
}

export type StateTone = "success" | "warning" | "error" | "muted";

export function stateTone(state: SkillLinkState | null): StateTone {
  switch (state) {
    case "linked":
    case "copied":
      return "success";
    case "missing":
    case "occupied":
      return "warning";
    case "broken":
      return "error";
    default:
      return "muted";
  }
}

/** One source per skill that is not managed yet: the first that is a real folder. */
export function defaultImportSelections(
  candidates: ReadonlyArray<SkillImportCandidate>,
): ReadonlyArray<SkillImportSelection> {
  return candidates.flatMap((candidate) => {
    if (candidate.alreadyManaged) return [];
    const source = candidate.sources.find((item) => !item.external);
    if (source === undefined) return [];
    return [
      {
        name: candidate.name,
        sourcePath: source.path,
        fixFrontmatterName: source.frontmatter === "name-mismatch",
      },
    ];
  });
}

export function newSkillTemplate(name: string): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- file content written into SKILL.md for the agent, not UI copy
  return `---\nname: ${name}\ndescription: When to use this skill, in one sentence.\n---\n\n# ${name}\n\n`;
}

/** Same rule as the server: lowercase letters, digits and dashes. */
export function isValidSkillName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(name);
}

export type PeerHealth = "ok" | "never" | "unsupported" | "error";

export function peerHealth(peer: SyncPeerStatus): PeerHealth {
  if (peer.lastError === "unsupported") return "unsupported";
  if (peer.lastError !== null) return "error";
  return peer.lastSyncAt === null ? "never" : "ok";
}

/** What a synced item id names, for a conflict row. */
export function describeSyncItem(id: string): { readonly kind: string; readonly name: string } {
  const colon = id.indexOf(":");
  const kind = colon === -1 ? id : id.slice(0, colon);
  const rest = colon === -1 ? "" : id.slice(colon + 1);
  if (kind === "secret") {
    const [server, , variable] = rest.replace(/^mcp\//, "").split("/");
    return {
      kind,
      name: `${decodeURIComponent(server ?? "")} ${decodeURIComponent(variable ?? "")}`,
    };
  }
  if (kind === "plugin") return { kind, name: rest.replace(/^(claude|codex):/, "$1 · ") };
  return { kind, name: rest };
}

// MCP server editor.

export interface McpVariableDraft {
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  /** A stored secret the client cannot see; an empty value keeps it. */
  readonly stored: boolean;
}

export interface McpServerDraft {
  readonly name: string;
  readonly enabled: boolean;
  readonly type: "stdio" | "http";
  readonly command: string;
  readonly args: string;
  readonly url: string;
  readonly variables: ReadonlyArray<McpVariableDraft>;
}

const SENSITIVE_NAME = /key|token|secret|passw|auth|credential|cookie|session|private|bearer/i;

export function looksSensitive(name: string): boolean {
  return SENSITIVE_NAME.test(name);
}

export function emptyMcpDraft(): McpServerDraft {
  return { name: "", enabled: true, type: "stdio", command: "", args: "", url: "", variables: [] };
}

export function draftFromMcpServer(name: string, config: McpServerConfig): McpServerDraft {
  const toDraft = (variable: McpServerVariable): McpVariableDraft => ({
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    stored: variable.valueRedacted === true,
  });
  const transport = config.transport;
  return transport.type === "stdio"
    ? {
        name,
        enabled: config.enabled,
        type: "stdio",
        command: transport.command,
        args: transport.args.join("\n"),
        url: "",
        variables: transport.env.map(toDraft),
      }
    : {
        name,
        enabled: config.enabled,
        type: "http",
        command: "",
        args: "",
        url: transport.url,
        variables: transport.headers.map(toDraft),
      };
}

export function mcpNameProblem(
  name: string,
  existing: ReadonlyArray<string>,
  editing: string | null,
) {
  if (!/^[a-z][a-z0-9_-]*$/.test(name) || name.length > 48) return "name";
  if (name !== editing && existing.includes(name)) return "exists";
  return null;
}

/**
 * The config to save. A stored secret left empty is sent back redacted, which keeps it on
 * the server; a value typed in replaces it.
 */
export function mcpServerFromDraft(
  draft: McpServerDraft,
  previous: McpServerConfig | undefined,
): McpServerConfig {
  const variables = draft.variables
    .filter((variable) => variable.name.trim().length > 0)
    .map((variable): McpServerVariable => {
      const name = variable.name.trim();
      if (variable.sensitive && variable.stored && variable.value.length === 0) {
        return { name, value: "", sensitive: true, valueRedacted: true };
      }
      return { name, value: variable.value, sensitive: variable.sensitive };
    });
  if (draft.type === "stdio") {
    return {
      enabled: draft.enabled,
      transport: {
        type: "stdio",
        command: draft.command.trim(),
        args: draft.args
          .split("\n")
          .map((arg) => arg.trim())
          .filter((arg) => arg.length > 0),
        env: variables,
      },
    };
  }
  const oauth = previous?.transport.type === "http" ? previous.transport.oauth : undefined;
  return {
    enabled: draft.enabled,
    transport: {
      type: "http",
      url: draft.url.trim(),
      headers: variables,
      ...(oauth === undefined ? {} : { oauth }),
    },
  };
}

export function mcpDraftComplete(draft: McpServerDraft): boolean {
  return draft.type === "stdio"
    ? draft.command.trim().length > 0
    : /^https?:\/\/\S+$/.test(draft.url.trim());
}

/** A file's bytes as base64, in chunks so a large zip does not overflow the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}
