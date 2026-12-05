// fork: skills-sync
import { createFileRoute } from "@tanstack/react-router";

import { SkillsPluginsSettingsPanel } from "../components/settings/skills/SkillsPluginsSettings";

export const Route = createFileRoute("/_chat/settings/skills")({
  component: SkillsPluginsSettingsPanel,
});
