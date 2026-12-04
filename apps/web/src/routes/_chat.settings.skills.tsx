// fork: skills-sync
import { createFileRoute } from "@tanstack/react-router";

import { SkillsToolsSettingsPanel } from "../components/settings/skills/SkillsToolsSettings";

export const Route = createFileRoute("/_chat/settings/skills")({
  component: SkillsToolsSettingsPanel,
});
