import { SKILLS_WS_METHODS, type SyncApplyEntry } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpImport from "./McpImport.ts";
import * as PluginManager from "./PluginManager.ts";
import * as SkillsManager from "./SkillsManager.ts";
import * as SkillsSyncPeers from "./SkillsSyncPeers.ts";
import * as SyncEngine from "./SyncEngine.ts";

// A client's connection (the courier) never carries secrets.
const CLIENT = { secrets: false };

/** Thin WebSocket handlers: decode is done by the RPC schema, one service call each. */
const makeHandlers = (
  manager: SkillsManager.SkillsManager["Service"],
  engine: SyncEngine.SyncEngine["Service"],
  peers: SkillsSyncPeers.SkillsSyncPeers["Service"],
  mcpImport: McpImport.McpImport["Service"],
  plugins: PluginManager.PluginManager["Service"],
) => {
  const op = SkillsManager.toOperationError;
  return {
    [SKILLS_WS_METHODS.skillsList]: (_input: {}) => manager.list,
    [SKILLS_WS_METHODS.skillsRead]: (input: {
      readonly name: Parameters<typeof manager.read>[0];
    }) => manager.read(input.name),
    [SKILLS_WS_METHODS.skillsSave]: manager.save,
    [SKILLS_WS_METHODS.skillsRename]: manager.rename,
    [SKILLS_WS_METHODS.skillsSetAgents]: manager.setAgents,
    [SKILLS_WS_METHODS.skillsSetMachines]: manager.setMachines,
    [SKILLS_WS_METHODS.skillsDelete]: (input: {
      readonly name: Parameters<typeof manager.remove>[0];
    }) => manager.remove(input.name),
    [SKILLS_WS_METHODS.skillsRestore]: (input: { readonly trashId: string }) =>
      manager.restore(input.trashId),
    [SKILLS_WS_METHODS.skillsRelease]: (input: {
      readonly name: Parameters<typeof manager.release>[0];
    }) => manager.release(input.name),
    [SKILLS_WS_METHODS.skillsImportScan]: (_input: {}) => manager.importScan,
    [SKILLS_WS_METHODS.skillsImportApply]: (input: {
      readonly selections: Parameters<typeof manager.importApply>[0];
    }) => manager.importApply(input.selections),
    [SKILLS_WS_METHODS.skillsAddZip]: manager.addZip,
    [SKILLS_WS_METHODS.skillsAddGithub]: manager.addGithub,
    [SKILLS_WS_METHODS.skillsReconcile]: (_input: {}) => manager.reconcile,
    [SKILLS_WS_METHODS.skillsSyncManifest]: (_input: {}) =>
      engine.manifest(CLIENT).pipe(Effect.mapError(op("syncManifest"))),
    [SKILLS_WS_METHODS.skillsSyncFetch]: (input: { readonly ids: ReadonlyArray<string> }) =>
      engine.fetch(input.ids, CLIENT).pipe(
        Effect.map((entries) => ({ entries })),
        Effect.mapError(op("syncFetch")),
      ),
    [SKILLS_WS_METHODS.skillsSyncApply]: (input: {
      readonly fromEnvironmentId: string;
      readonly entries: ReadonlyArray<SyncApplyEntry>;
    }) =>
      engine
        .apply(input.fromEnvironmentId, input.entries, CLIENT)
        .pipe(Effect.mapError(op("syncApply"))),
    [SKILLS_WS_METHODS.skillsSyncStatus]: (_input: {}) =>
      peers.status.pipe(Effect.mapError(op("syncStatus"))),
    [SKILLS_WS_METHODS.skillsSyncNow]: (_input: {}) =>
      peers.syncNow.pipe(Effect.mapError(op("syncNow"))),
    [SKILLS_WS_METHODS.skillsSyncResolveConflict]: (input: {
      readonly id: string;
      readonly keep: "local" | "remote";
    }) =>
      engine
        .resolveConflict(input.id, input.keep)
        .pipe(Effect.andThen(peers.status), Effect.mapError(op("syncResolveConflict"))),
    [SKILLS_WS_METHODS.skillsMcpImportScan]: (_input: {}) =>
      mcpImport.scan.pipe(
        Effect.map((candidates) => ({ candidates })),
        Effect.mapError(op("mcpImportScan")),
      ),
    [SKILLS_WS_METHODS.skillsMcpImportApply]: (input: {
      readonly ids: ReadonlyArray<string>;
      readonly removeFromSource: boolean;
    }) => mcpImport.apply(input).pipe(Effect.mapError(op("mcpImportApply"))),
    [SKILLS_WS_METHODS.skillsPluginsList]: (_input: {}) =>
      plugins.list.pipe(Effect.mapError(op("pluginsList"))),
    [SKILLS_WS_METHODS.skillsPluginsInstall]: (input: {
      readonly agent: "claude" | "codex";
      readonly plugin: string;
      readonly marketplace: string;
      readonly marketplaceSource: string;
    }) => plugins.install(input).pipe(Effect.mapError(op("pluginsInstall"))),
    [SKILLS_WS_METHODS.skillsPluginsRemove]: (input: { readonly id: string }) =>
      plugins.remove(input.id).pipe(Effect.mapError(op("pluginsRemove"))),
    [SKILLS_WS_METHODS.skillsPluginsSetEnabled]: (input: {
      readonly id: string;
      readonly enabled: boolean;
    }) =>
      plugins.setEnabled(input.id, input.enabled).pipe(Effect.mapError(op("pluginsSetEnabled"))),
    [SKILLS_WS_METHODS.skillsPluginsSetExposeSkills]: (input: {
      readonly id: string;
      readonly exposeSkills: boolean;
    }) =>
      plugins
        .setExposeSkills(input.id, input.exposeSkills)
        .pipe(Effect.mapError(op("pluginsSetExposeSkills"))),
  };
};

export class SkillsRpcHandlers extends Context.Service<
  SkillsRpcHandlers,
  { readonly handlers: ReturnType<typeof makeHandlers> }
>()("t3/skillsSync/rpcHandlers/SkillsRpcHandlers") {}

export const layer = Layer.effect(
  SkillsRpcHandlers,
  Effect.gen(function* () {
    const manager = yield* SkillsManager.SkillsManager;
    const engine = yield* SyncEngine.SyncEngine;
    const peers = yield* SkillsSyncPeers.SkillsSyncPeers;
    const mcpImport = yield* McpImport.McpImport;
    const plugins = yield* PluginManager.PluginManager;
    return SkillsRpcHandlers.of({
      handlers: makeHandlers(manager, engine, peers, mcpImport, plugins),
    });
  }),
);
