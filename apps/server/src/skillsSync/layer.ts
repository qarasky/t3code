import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";
import * as AgentSkillTargets from "./AgentSkillTargets.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillImport from "./SkillImport.ts";
import * as SkillsManager from "./SkillsManager.ts";
import * as SkillSources from "./SkillSources.ts";
import * as SkillsState from "./SkillsState.ts";
import * as SkillStore from "./SkillStore.ts";

/** Everything Settings → Skills & tools needs, wired once for the server. */
export const layer = SkillsManager.layer.pipe(
  Layer.provideMerge(SkillImport.layer),
  Layer.provideMerge(SkillSources.layer),
  Layer.provideMerge(SkillFanout.layer),
  Layer.provideMerge(SkillStore.layer),
  Layer.provideMerge(SkillsState.layer),
  Layer.provideMerge(AgentSkillTargets.layer),
  Layer.provideMerge(ProcessRunner.layer),
);
