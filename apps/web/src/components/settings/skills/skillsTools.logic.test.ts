import { describe, expect, it } from "vite-plus/test";
import type { ManagedSkillView, SkillName } from "@t3tools/contracts";

import {
  agentState,
  bytesToBase64,
  defaultImportSelections,
  describeSyncItem,
  draftFromMcpServer,
  mcpNameProblem,
  mcpServerFromDraft,
  peerHealth,
  toggleAgent,
} from "./skillsTools.logic";

const name = (value: string) => value as SkillName;

describe("skills & tools logic", () => {
  it("toggles agents and returns to all when every agent is on", () => {
    const onlyCodex = toggleAgent({ mode: "all" }, "claudeAgent", false);
    expect(onlyCodex).toEqual({ mode: "only", agents: ["codex", "opencode", "antigravity"] });
    expect(toggleAgent(onlyCodex, "claudeAgent", true)).toEqual({ mode: "all" });
  });

  it("shows the state that needs attention most", () => {
    const view = {
      targets: [
        { agent: "codex", state: "linked" },
        { agent: "codex", state: "occupied" },
        { agent: "opencode", state: "off" },
      ],
    } as unknown as ManagedSkillView;
    expect(agentState(view, "codex")).toBe("occupied");
    expect(agentState(view, "opencode")).toBe("off");
    expect(agentState(view, "antigravity")).toBeNull();
  });

  it("picks one real folder per unmanaged skill", () => {
    const selections = defaultImportSelections([
      {
        name: name("a"),
        identical: true,
        alreadyManaged: false,
        sources: [
          {
            dir: "/x",
            agent: "codex",
            path: "/x/a",
            contentHash: "h",
            frontmatter: "ok",
            external: true,
          },
          {
            dir: "/y",
            agent: "claudeAgent",
            path: "/y/a",
            contentHash: "h",
            frontmatter: "name-mismatch",
            external: false,
          },
        ],
      },
      { name: name("b"), identical: true, alreadyManaged: true, sources: [] },
    ]);
    expect(selections).toEqual([{ name: "a", sourcePath: "/y/a", fixFrontmatterName: true }]);
  });

  it("keeps stored MCP secrets unless a new value is typed", () => {
    const draft = draftFromMcpServer("plane", {
      enabled: true,
      transport: {
        type: "stdio",
        command: "uvx",
        args: ["plane"],
        env: [
          { name: "KEY", value: "", sensitive: true, valueRedacted: true },
          { name: "URL", value: "u", sensitive: false },
        ],
      },
    });
    expect(mcpServerFromDraft(draft, undefined).transport).toEqual({
      type: "stdio",
      command: "uvx",
      args: ["plane"],
      env: [
        { name: "KEY", value: "", sensitive: true, valueRedacted: true },
        { name: "URL", value: "u", sensitive: false },
      ],
    });
    const typed = {
      ...draft,
      variables: draft.variables.map((variable) =>
        variable.name === "KEY" ? { ...variable, value: "new" } : variable,
      ),
    };
    const saved = mcpServerFromDraft(typed, undefined).transport;
    expect(saved.type === "stdio" ? saved.env[0] : null).toEqual({
      name: "KEY",
      value: "new",
      sensitive: true,
    });
  });

  it("checks MCP names", () => {
    expect(mcpNameProblem("Plane", [], null)).toBe("name");
    expect(mcpNameProblem("plane", ["plane"], null)).toBe("exists");
    expect(mcpNameProblem("plane", ["plane"], "plane")).toBeNull();
  });

  it("describes sync items and peers", () => {
    expect(describeSyncItem("skill:foo")).toEqual({ kind: "skill", name: "foo" });
    expect(describeSyncItem("secret:mcp/plane/env/PLANE_API_KEY")).toEqual({
      kind: "secret",
      name: "plane PLANE_API_KEY",
    });
    expect(describeSyncItem("plugin:claude:a@m")).toEqual({ kind: "plugin", name: "claude · a@m" });
    expect(
      peerHealth({ environmentId: "e", label: "l", lastSyncAt: null, lastError: "unsupported" }),
    ).toBe("unsupported");
    expect(peerHealth({ environmentId: "e", label: "l", lastSyncAt: "t", lastError: null })).toBe(
      "ok",
    );
  });

  it("encodes bytes as base64", () => {
    expect(bytesToBase64(new TextEncoder().encode("hello"))).toBe("aGVsbG8=");
  });
});
