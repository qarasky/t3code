// fork: skills-sync — pure helpers for Settings → Skills & tools.
import {
  SKILL_AGENT_KINDS,
  type ManagedSkillView,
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

/** A file's bytes as base64, in chunks so a large zip does not overflow the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}
