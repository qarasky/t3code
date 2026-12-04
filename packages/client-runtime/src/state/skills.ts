// fork: skills-sync — Settings → Skills & tools: skills, MCP import, plugins and sync.
import { type EnvironmentId, SKILLS_WS_METHODS } from "@t3tools/contracts";
import {
  syncRound,
  type SyncEndpoint,
  type SyncRoundResult,
} from "@t3tools/shared/skillsSyncVersions";
import * as Effect from "effect/Effect";
import { type Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { AtomCommand } from "./runtime.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

type CommandError<C> = C extends AtomCommand<never, unknown, infer E> ? E : never;

export function createSkillsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:skills:list",
    tag: SKILLS_WS_METHODS.skillsList,
    staleTimeMs: 5_000,
  });
  const plugins = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:skills:plugins",
    tag: SKILLS_WS_METHODS.skillsPluginsList,
    staleTimeMs: 5_000,
  });
  const syncStatus = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:skills:sync-status",
    tag: SKILLS_WS_METHODS.skillsSyncStatus,
    staleTimeMs: 5_000,
    refreshIntervalMs: 30_000,
  });
  const read = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:skills:read",
    tag: SKILLS_WS_METHODS.skillsRead,
    idleTtlMs: 0,
  });
  const importScan = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:skills:import-scan",
    tag: SKILLS_WS_METHODS.skillsImportScan,
    idleTtlMs: 0,
  });

  const refreshAll = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(list({ environmentId, input: {} }));
      registry.refresh(plugins({ environmentId, input: {} }));
      registry.refresh(syncStatus({ environmentId, input: {} }));
    });
  const refreshing = <TTag extends (typeof SKILLS_WS_METHODS)[keyof typeof SKILLS_WS_METHODS]>(
    label: string,
    tag: TTag,
  ) =>
    createEnvironmentRpcCommand(runtime, {
      label: `environment-data:skills:${label}`,
      tag,
      onSuccess: ({ environmentId }, registry) => refreshAll(registry, environmentId),
    });

  const commands = {
    save: refreshing("save", SKILLS_WS_METHODS.skillsSave),
    rename: refreshing("rename", SKILLS_WS_METHODS.skillsRename),
    setAgents: refreshing("set-agents", SKILLS_WS_METHODS.skillsSetAgents),
    setMachines: refreshing("set-machines", SKILLS_WS_METHODS.skillsSetMachines),
    remove: refreshing("delete", SKILLS_WS_METHODS.skillsDelete),
    restore: refreshing("restore", SKILLS_WS_METHODS.skillsRestore),
    release: refreshing("release", SKILLS_WS_METHODS.skillsRelease),
    importApply: refreshing("import-apply", SKILLS_WS_METHODS.skillsImportApply),
    addZip: refreshing("add-zip", SKILLS_WS_METHODS.skillsAddZip),
    addGithub: refreshing("add-github", SKILLS_WS_METHODS.skillsAddGithub),
    reconcile: refreshing("reconcile", SKILLS_WS_METHODS.skillsReconcile),
    syncNow: refreshing("sync-now", SKILLS_WS_METHODS.skillsSyncNow),
    resolveConflict: refreshing("resolve-conflict", SKILLS_WS_METHODS.skillsSyncResolveConflict),
    mcpImportScan: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:skills:mcp-import-scan",
      tag: SKILLS_WS_METHODS.skillsMcpImportScan,
    }),
    mcpImportApply: refreshing("mcp-import-apply", SKILLS_WS_METHODS.skillsMcpImportApply),
    pluginsInstall: refreshing("plugins-install", SKILLS_WS_METHODS.skillsPluginsInstall),
    pluginsRemove: refreshing("plugins-remove", SKILLS_WS_METHODS.skillsPluginsRemove),
    pluginsSetEnabled: refreshing("plugins-set-enabled", SKILLS_WS_METHODS.skillsPluginsSetEnabled),
    pluginsSetExposeSkills: refreshing(
      "plugins-set-expose-skills",
      SKILLS_WS_METHODS.skillsPluginsSetExposeSkills,
    ),
  };

  const syncManifest = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:sync-manifest",
    tag: SKILLS_WS_METHODS.skillsSyncManifest,
  });
  const syncFetch = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:sync-fetch",
    tag: SKILLS_WS_METHODS.skillsSyncFetch,
  });
  const syncApply = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:sync-apply",
    tag: SKILLS_WS_METHODS.skillsSyncApply,
  });

  /**
   * The courier: this client carries skills, MCP servers (without keys) and plugins between
   * two environments it is connected to, for machines that have no link to each other.
   */
  type CourierError =
    | CommandError<typeof syncManifest>
    | CommandError<typeof syncFetch>
    | CommandError<typeof syncApply>;
  const courier: AtomCommand<
    { readonly from: EnvironmentId; readonly to: EnvironmentId },
    SyncRoundResult,
    CourierError
  > = {
    label: "environment-data:skills:courier",
    run: (registry, { from, to }) => {
      const endpoint = (environmentId: EnvironmentId): SyncEndpoint<CourierError> => ({
        manifest: syncManifest.run(registry, { environmentId, input: {} }),
        fetch: (ids) =>
          syncFetch
            .run(registry, { environmentId, input: { ids } })
            .pipe(Effect.map((result) => result.entries)),
        apply: (fromEnvironmentId, entries) =>
          syncApply.run(registry, { environmentId, input: { fromEnvironmentId, entries } }),
      });
      return syncRound(endpoint(from), endpoint(to)).pipe(
        Effect.tap(() => refreshAll(registry, from)),
        Effect.tap(() => refreshAll(registry, to)),
      );
    },
  };

  return { list, plugins, syncStatus, read, importScan, ...commands, courier };
}
