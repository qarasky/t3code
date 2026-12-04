# Agent skill folders (Task 0 of the skills-sync stage 1 plan)

Checked on 2026-12-04 against Claude Code 2.1.336, codex-cli 0.169.0, OpenCode 2.4.4 and T3's own
discovery code. User-level folders only; project folders are out of scope.

| Agent                       | T3 links into                                                    | Also reads (user level)                | Evidence                                                                                                                                                                                                                                                                                                  |
| --------------------------- | ---------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude (`claudeAgent`)      | `<homePath \| CLAUDE_CONFIG_DIR \| ~/.claude>/skills`            | nothing else                           | `ClaudeSkills.ts` `discoverClaudeSkills` (config dir `skills`, plus plugin and managed dirs)                                                                                                                                                                                                              |
| Codex (`codex`)             | `<sharedHomePath>/skills` (`homePath \| CODEX_HOME \| ~/.codex`) | `~/.agents/skills`                     | probe under a throwaway `HOME`: app-server `skills/list` returned `$CODEX_HOME/skills/t3probe-codexhome` and `~/.agents/skills/t3probe-agents`, not `~/.claude/skills`                                                                                                                                    |
| OpenCode (`opencode`)       | `<XDG_CONFIG_HOME \| ~/.config>/opencode/skills`                 | `~/.claude/skills`, `~/.agents/skills` | [opencode.ai/docs/skills](https://opencode.ai/docs/skills): skill id is the folder name, a later source with the same id replaces the earlier one, so duplicates collapse instead of showing twice. The 2.4 server API did not answer the SDK's `/skill` call, so this row is from the docs, not a probe. |
| Antigravity (`antigravity`) | `<userHome>/.gemini/config/skills`                               | `~/.gemini/antigravity-cli/skills`     | `AntigravitySkills.ts` (`antigravityUserSkillDirectories`; `~/.agents/skills` is project-only for agy); profile homes link both folders to the real `~/.gemini` (`antigravityAuthSupport.ts`)                                                                                                             |

## Consequences for stage 1

- No agent sees a managed skill twice: OpenCode reads Claude's default folder too, but it dedupes by id.
- OpenCode `sharesWith: claudeAgent` when a Claude target is the literal `~/.claude/skills`. Turning a
  skill off for OpenCode while Claude has it is reported as `unsupported`.
- `~/.agents/skills` is an import source (`"shared"`), never a target: Codex and OpenCode read it, and
  after import the skill is linked into each agent's own folder instead.
