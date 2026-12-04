import { SKILLS_WS_METHODS } from "@t3tools/contracts";

import type * as SkillsManager from "./SkillsManager.ts";

/** Thin WebSocket handlers: decode is done by the RPC schema, one manager call each. */
export const makeSkillsRpcHandlers = (manager: SkillsManager.SkillsManager["Service"]) => ({
  [SKILLS_WS_METHODS.skillsList]: (_input: {}) => manager.list,
  [SKILLS_WS_METHODS.skillsRead]: (input: { readonly name: Parameters<typeof manager.read>[0] }) =>
    manager.read(input.name),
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
});
