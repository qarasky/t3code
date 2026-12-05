// fork: skills-sync — skills, plugins and sync for agents, as in Settings → Skills & plugins.
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PluginManager from "../PluginManager.ts";
import * as SkillsManager from "../SkillsManager.ts";
import * as SkillsSyncPeers from "../SkillsSyncPeers.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SkillsManager.SkillsManager,
    PluginManager.PluginManager,
    SkillsSyncPeers.SkillsSyncPeers,
  ],
};

const Peer = Schema.Struct({
  label: Schema.String,
  lastSyncAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});

const SkillsReadTool = Tool.make("t3_skills_read", {
  ...shared,
  description:
    "List the skills T3 manages on this machine and which agents each is linked into, the Claude and Codex plugins, and the machines they sync with.",
  success: Schema.Struct({
    skills: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.String,
        agents: Schema.Array(Schema.Struct({ agent: Schema.String, state: Schema.String })),
      }),
    ),
    plugins: Schema.Array(Schema.Struct({ id: Schema.String, enabled: Schema.Boolean })),
    peers: Schema.Array(Peer),
    conflicts: Schema.Number,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const SkillsSyncTool = Tool.make("t3_skills_sync", {
  ...shared,
  description:
    "Sync skills, MCP servers and plugins with linked machines now instead of waiting for the next automatic round. Only when the user asks.",
  success: Schema.Struct({ peers: Schema.Array(Peer), conflicts: Schema.Number }),
}).annotate(Tool.Destructive, false);

export const SkillsToolkit = Toolkit.make(SkillsReadTool, SkillsSyncTool);
