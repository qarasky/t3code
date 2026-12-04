import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";
import * as AgentSkillTargets from "./AgentSkillTargets.ts";
import * as McpImport from "./McpImport.ts";
import { makeMcpSyncProviders } from "./McpSyncProviders.ts";
import * as PluginManager from "./PluginManager.ts";
import * as SkillsRpc from "./rpcHandlers.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillImport from "./SkillImport.ts";
import * as SkillsManager from "./SkillsManager.ts";
import * as SkillSources from "./SkillSources.ts";
import * as SkillsState from "./SkillsState.ts";
import * as SkillStore from "./SkillStore.ts";
import * as SkillsSyncPeers from "./SkillsSyncPeers.ts";
import { makeSkillSyncProvider } from "./SkillSyncProvider.ts";
import * as SyncEngine from "./SyncEngine.ts";

/** What is synced between machines, one provider per kind. */
const providersLayer = Layer.effect(
  SyncEngine.SyncProviders,
  Effect.gen(function* () {
    const skills = yield* makeSkillSyncProvider;
    const mcp = yield* makeMcpSyncProviders;
    const plugins = yield* PluginManager.PluginManager;
    return SyncEngine.SyncProviders.of({ providers: [skills, ...mcp, ...plugins.providers] });
  }),
);

/** Everything Settings → Skills & tools needs, wired once for the server. */
export const layer = Layer.mergeAll(SkillsRpc.layer, SkillsSyncPeers.layerLoop).pipe(
  Layer.provideMerge(SkillsSyncPeers.layer),
  Layer.provideMerge(SyncEngine.layer),
  Layer.provideMerge(providersLayer),
  Layer.provideMerge(PluginManager.layer),
  Layer.provideMerge(SkillsManager.layer),
  Layer.provideMerge(McpImport.layer),
  Layer.provideMerge(SkillImport.layer),
  Layer.provideMerge(SkillSources.layer),
  Layer.provideMerge(SkillFanout.layer),
  Layer.provideMerge(PluginManager.layerExtraSkills),
  Layer.provideMerge(SkillStore.layer),
  Layer.provideMerge(SkillsState.layer),
  Layer.provideMerge(AgentSkillTargets.layer),
  Layer.provideMerge(ProcessRunner.layer),
);
