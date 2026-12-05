// fork: skills-sync
import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { unavailable } from "../../mcp/threadAccess.ts";
import * as PluginManager from "../PluginManager.ts";
import * as SkillsManager from "../SkillsManager.ts";
import * as SkillsSyncPeers from "../SkillsSyncPeers.ts";
import { SkillsToolkit } from "./tools.ts";

const syncSummary = (status: {
  readonly peers: ReadonlyArray<{
    readonly label: string;
    readonly lastSyncAt: string | null;
    readonly lastError: string | null;
  }>;
  readonly conflicts: ReadonlyArray<unknown>;
}) => ({
  peers: status.peers.map(({ label, lastSyncAt, lastError }) => ({ label, lastSyncAt, lastError })),
  conflicts: status.conflicts.length,
});

export const layer = McpToolAccess.toLayer(SkillsToolkit, {
  t3_skills_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const manager = yield* SkillsManager.SkillsManager;
      const plugins = yield* PluginManager.PluginManager;
      const peers = yield* SkillsSyncPeers.SkillsSyncPeers;
      const list = yield* manager.list;
      const installed = yield* plugins.list;
      const status = yield* peers.status;
      return {
        skills: list.skills.map((skill) => ({
          name: skill.name,
          description: skill.description,
          agents: skill.targets.map(({ agent, state }) => ({ agent, state })),
        })),
        plugins: installed.plugins.map(({ id, enabled }) => ({ id, enabled })),
        ...syncSummary(status),
      };
    }).pipe(Effect.mapError(() => unavailable())),
  ),
  t3_skills_sync: McpToolAccess.writesEnvironment((_params, check) =>
    Effect.gen(function* () {
      yield* check;
      const peers = yield* SkillsSyncPeers.SkillsSyncPeers;
      return syncSummary(yield* peers.syncNow.pipe(Effect.mapError(() => unavailable())));
    }),
  ),
});
