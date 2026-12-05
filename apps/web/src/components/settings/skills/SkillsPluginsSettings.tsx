// fork: skills-sync — Settings → Skills & plugins.
import {
  SKILL_AGENT_KINDS,
  type EnvironmentId,
  type ManagedPluginView,
  type ManagedSkillView,
  type SkillImportCandidate,
  type SkillName,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { PlusIcon, RefreshCwIcon, Trash2Icon, UploadIcon } from "lucide-react";
import { createContext, use, useRef, useState } from "react";
import { T, useGT, Var } from "gt-react";

import { useEnvironments, type EnvironmentPresentation } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { skillsEnvironment } from "../../../state/skills";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { useSettingsScope } from "../SettingsScopeContext";
import { useSearchableSetting } from "../settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "../settingsLayout";
import {
  AGENT_LABELS,
  agentState,
  bytesToBase64,
  defaultImportSelections,
  describeSyncItem,
  enabledAgents,
  isValidSkillName,
  newSkillTemplate,
  peerHealth,
  stateTone,
  toggleAgent,
} from "./skillsTools.logic";

type Tab = "skills" | "plugins" | "sync";

const SECTION_BY_TAB: Readonly<Record<Tab, string>> = {
  skills: "managed-skills",
  plugins: "agent-plugins",
  sync: "skills-sync",
};
const TAB_BY_SECTION: Readonly<Record<string, Tab>> = {
  "managed-skills": "skills",
  "agent-plugins": "plugins",
  "skills-sync": "sync",
};

export function SkillsPluginsSettingsPanel() {
  const { environment } = useSettingsScope();
  const navigate = useNavigate();
  // The tab lives in the hash, so settings search and the command palette land on the right one.
  const hash = useLocation({ select: (location) => location.hash });
  const tab = TAB_BY_SECTION[hash] ?? "skills";
  const setTab = (next: Tab) =>
    void navigate({ to: "/settings/skills", hash: SECTION_BY_TAB[next], replace: true });
  const gt = useGT();
  const connected = environment?.connection.phase === "connected";
  const tabs: ReadonlyArray<{ readonly id: Tab; readonly label: string }> = [
    { id: "skills", label: gt`Skills` },
    { id: "plugins", label: gt`Plugins` },
    { id: "sync", label: gt`Sync` },
  ];
  return (
    <SettingsPageContainer>
      <div className="flex flex-wrap gap-1.5 px-3 sm:px-4" role="tablist">
        {tabs.map((item) => (
          <Button
            key={item.id}
            role="tab"
            aria-selected={tab === item.id}
            size="sm"
            variant={tab === item.id ? "secondary" : "ghost"}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </Button>
        ))}
      </div>
      {!connected || environment === null ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          <T>Connect an environment to manage its skills and plugins.</T>
        </p>
      ) : (
        <EnvironmentTab key={environment.environmentId} environment={environment} tab={tab} />
      )}
    </SettingsPageContainer>
  );
}

/** Base UI switches are spans, which a disabled fieldset does not reach. */
const CanEditContext = createContext(true);

function EnvironmentTab({
  environment,
  tab,
}: {
  readonly environment: EnvironmentPresentation;
  readonly tab: Tab;
}) {
  // Every write here needs the same scope; the server still checks each call.
  const canEdit = useAtomValue(skillsEnvironment.save.permissionAtom(environment.environmentId));
  return (
    <>
      {canEdit ? null : (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          <T>This connection can view skills and plugins but not change them.</T>
        </p>
      )}
      <CanEditContext value={canEdit}>
        <fieldset disabled={!canEdit} className="contents">
          {tab === "skills" ? (
            <SkillsTab environment={environment} />
          ) : tab === "plugins" ? (
            <PluginsTab environment={environment} />
          ) : (
            <SyncTab environment={environment} />
          )}
        </fieldset>
      </CanEditContext>
    </>
  );
}

// Skills.

function StateBadge({ state }: { readonly state: string | null }) {
  const tone = stateTone(state as Parameters<typeof stateTone>[0]);
  const variant =
    tone === "success"
      ? "success"
      : tone === "warning"
        ? "warning"
        : tone === "error"
          ? "error"
          : "outline";
  if (state === null) return null;
  return <Badge variant={variant}>{state}</Badge>;
}

function SkillsTab({ environment }: { readonly environment: EnvironmentPresentation }) {
  const environmentId = environment.environmentId;
  const setting = useSearchableSetting();
  const gt = useGT();
  const list = useEnvironmentQuery(skillsEnvironment.list({ environmentId, input: {} }));
  const setAgents = useAtomCommand(skillsEnvironment.setAgents);
  const remove = useAtomCommand(skillsEnvironment.remove);
  const restore = useAtomCommand(skillsEnvironment.restore);
  const release = useAtomCommand(skillsEnvironment.release);
  const reconcile = useAtomCommand(skillsEnvironment.reconcile);
  const addGithub = useAtomCommand(skillsEnvironment.addGithub);
  const addZip = useAtomCommand(skillsEnvironment.addZip);
  const [editor, setEditor] = useState<null | { readonly name: SkillName | null }>(null);
  const [importing, setImporting] = useState(false);
  const [githubUrl, setGithubUrl] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const data = list.data;

  const uploadZip = async (file: File) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await addZip({
      environmentId,
      input: { fileName: file.name, contentBase64: bytesToBase64(bytes) },
    });
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Added ${{ name: result.value.name }}` });
    }
  };

  return (
    <>
      <SettingsSection
        {...setting("managed-skills")}
        headerAction={
          <div className="flex flex-wrap gap-1.5">
            <Button size="xs" variant="outline" onClick={() => setImporting(true)}>
              <T>Import from agents</T>
            </Button>
            <Button size="xs" variant="outline" onClick={() => fileInput.current?.click()}>
              <UploadIcon className="size-3" aria-hidden />
              <T>Upload zip</T>
            </Button>
            <Button size="xs" variant="outline" onClick={() => setEditor({ name: null })}>
              <PlusIcon className="size-3" aria-hidden />
              <T>New skill</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Re-link skills`}
              onClick={() => void reconcile({ environmentId, input: {} })}
            >
              <RefreshCwIcon className="size-3" aria-hidden />
            </Button>
          </div>
        }
      >
        <input
          ref={fileInput}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void uploadZip(file);
          }}
        />
        {data !== null && !data.fanoutEnabled ? (
          <p className="px-4 pt-3 text-xs text-warning-foreground">
            <T>
              Linking into agent folders is off on this server (a development server). Set
              T3CODE_SKILLS_FANOUT=1 to turn it on.
            </T>
          </p>
        ) : null}
        <form
          className="flex gap-2 px-4 py-3"
          onSubmit={(event) => {
            event.preventDefault();
            const url = githubUrl.trim();
            if (url.length === 0) return;
            void addGithub({ environmentId, input: { url } }).then((result) => {
              if (result._tag === "Success") setGithubUrl("");
            });
          }}
        >
          <Input
            size="sm"
            placeholder="https://github.com/owner/repo/tree/main/skills/name"
            value={githubUrl}
            onChange={(event) => setGithubUrl(event.target.value)}
            aria-label={gt`GitHub URL of a skill`}
          />
          <Button size="sm" type="submit" variant="outline">
            <T>Add from GitHub</T>
          </Button>
        </form>
        {list.error !== null ? (
          <p className="px-4 py-3 text-sm text-destructive">{list.error}</p>
        ) : data === null ? (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Loading…</T>
          </p>
        ) : data.skills.length === 0 ? (
          <SettingsRow
            title={gt`No skills in T3 yet.`}
            description={gt`Import the skills your agents already have, or add one. T3 keeps one copy and links it into every agent.`}
          />
        ) : (
          data.skills.map((skill) => (
            <SkillRow
              key={skill.name}
              skill={skill}
              onEdit={() => setEditor({ name: skill.name })}
              onToggleAgent={(agent, on) =>
                void setAgents({
                  environmentId,
                  input: { name: skill.name, agents: toggleAgent(skill.agents, agent, on) },
                })
              }
              onDelete={() => void remove({ environmentId, input: { name: skill.name } })}
              onRelease={() => void release({ environmentId, input: { name: skill.name } })}
            />
          ))
        )}
      </SettingsSection>
      {data !== null && data.trash.length > 0 ? (
        <SettingsSection title={gt`Recently deleted`}>
          {data.trash.map((entry) => (
            <SettingsRow
              key={entry.trashId}
              title={entry.name}
              description={gt`Deleted ${{ at: new Date(entry.trashedAt).toLocaleString() }}; kept for 30 days.`}
              control={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void restore({ environmentId, input: { trashId: entry.trashId } })}
                >
                  <T>Restore</T>
                </Button>
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      {editor !== null ? (
        <SkillEditorDialog
          environmentId={environmentId}
          name={editor.name}
          onClose={() => setEditor(null)}
        />
      ) : null}
      {importing ? (
        <SkillImportDialog environmentId={environmentId} onClose={() => setImporting(false)} />
      ) : null}
    </>
  );
}

function SkillRow({
  skill,
  onEdit,
  onToggleAgent,
  onDelete,
  onRelease,
}: {
  readonly skill: ManagedSkillView;
  readonly onEdit: () => void;
  readonly onToggleAgent: (agent: (typeof SKILL_AGENT_KINDS)[number], on: boolean) => void;
  readonly onDelete: () => void;
  readonly onRelease: () => void;
}) {
  const gt = useGT();
  const canEdit = use(CanEditContext);
  const on = enabledAgents(skill.agents);
  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-1.5">
          <span>{skill.name}</span>
          {skill.frontmatter !== "ok" ? <Badge variant="warning">{skill.frontmatter}</Badge> : null}
          {skill.origin.kind === "sync" ? (
            <Badge variant="info">
              <T>synced</T>
            </Badge>
          ) : null}
        </span>
      }
      description={
        <span className="grid gap-1.5">
          <span>{skill.description}</span>
          <span className="flex flex-wrap gap-3">
            {SKILL_AGENT_KINDS.map((agent) => (
              <label key={agent} className="flex items-center gap-1.5 text-xs">
                <Switch
                  size="sm"
                  checked={on.has(agent)}
                  disabled={!canEdit}
                  onCheckedChange={(checked) => onToggleAgent(agent, checked)}
                  aria-label={gt`Link into ${{ agent: AGENT_LABELS[agent] }}`}
                />
                {AGENT_LABELS[agent]}
                <StateBadge state={agentState(skill, agent)} />
              </label>
            ))}
          </span>
        </span>
      }
      control={
        <span className="flex gap-1">
          <Button size="xs" variant="outline" onClick={onEdit}>
            <T>Edit</T>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            title={gt`Give the skill back to the agents as plain folders and stop managing it`}
            onClick={onRelease}
          >
            <T>Release</T>
          </Button>
          <Button
            size="icon-sm"
            variant="ghost-destructive"
            aria-label={gt`Delete`}
            onClick={onDelete}
          >
            <Trash2Icon className="size-3.5" aria-hidden />
          </Button>
        </span>
      }
    />
  );
}

function SkillEditorDialog({
  environmentId,
  name,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: SkillName | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const existing = useEnvironmentQuery(
    name === null ? null : skillsEnvironment.read({ environmentId, input: { name } }),
  );
  const save = useAtomCommand(skillsEnvironment.save);
  const rename = useAtomCommand(skillsEnvironment.rename);
  const [newName, setNewName] = useState<string>(name ?? "");
  const [draft, setDraft] = useState<string | null>(null);
  const loaded = name === null ? newSkillTemplate(newName || "my-skill") : existing.data?.skillMd;
  const text = draft ?? loaded ?? "";
  const nameOk = isValidSkillName(newName);

  const submit = async () => {
    if (!nameOk) return;
    if (name !== null && newName !== name) {
      const renamed = await rename({
        environmentId,
        input: { from: name, to: newName as SkillName },
      });
      if (renamed._tag !== "Success") return;
    }
    const result = await save({
      environmentId,
      input: { name: newName as SkillName, skillMd: text, create: name === null },
    });
    if (result._tag === "Success") onClose();
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{name === null ? gt`New skill` : gt`Edit ${{ name }}`}</DialogTitle>
          <DialogDescription>
            <T>SKILL.md, with the name in its frontmatter. Saving re-links it into every agent.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="skill-name">
                <T>Name</T>
              </Label>
              <Input
                id="skill-name"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                aria-invalid={!nameOk}
                spellCheck={false}
              />
            </div>
            <Textarea
              aria-label={gt`Skill file`}
              className="min-h-80"
              value={text}
              onChange={(event) => setDraft(event.target.value)}
              spellCheck={false}
            />
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={!nameOk || (name !== null && loaded === undefined)}
            onClick={() => void submit()}
          >
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SkillImportDialog({
  environmentId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const scan = useEnvironmentQuery(skillsEnvironment.importScan({ environmentId, input: {} }));
  const apply = useAtomCommand(skillsEnvironment.importApply);
  const candidates: ReadonlyArray<SkillImportCandidate> = scan.data?.candidates ?? [];
  const defaults = defaultImportSelections(candidates);
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const selections = defaults.filter((selection) => !skipped.has(selection.name));

  const submit = async () => {
    const result = await apply({ environmentId, input: { selections } });
    if (result._tag !== "Success") return;
    toastManager.add({
      type: result.value.failed.length === 0 ? "success" : "warning",
      title: gt`Imported ${{ count: result.value.imported.length }} skills`,
      ...(result.value.failed.length === 0
        ? {}
        : {
            description: result.value.failed
              .map((failure) => `${failure.name}: ${failure.reason}`)
              .join(", "),
          }),
    });
    onClose();
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Import skills from agents</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Each skill moves into T3 and is linked back into every agent folder it came from.
              Duplicates are kept in T3's trash.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {scan.isPending && scan.data === null ? (
            <p className="text-sm text-muted-foreground">
              <T>Scanning agent folders…</T>
            </p>
          ) : candidates.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No skills found in the agents' folders.</T>
            </p>
          ) : (
            <ul className="grid gap-2">
              {candidates.map((candidate) => {
                const importable = defaults.some((selection) => selection.name === candidate.name);
                return (
                  <li key={candidate.name} className="flex items-start gap-2 text-sm">
                    <Checkbox
                      checked={importable && !skipped.has(candidate.name)}
                      disabled={!importable}
                      onCheckedChange={(checked) =>
                        setSkipped((current) => {
                          const next = new Set(current);
                          if (checked) next.delete(candidate.name);
                          else next.add(candidate.name);
                          return next;
                        })
                      }
                      aria-label={candidate.name}
                    />
                    <span className="grid gap-0.5">
                      <span className="font-medium">
                        {candidate.name}
                        {candidate.alreadyManaged ? (
                          <Badge className="ms-1.5" variant="outline">
                            <T>already in T3</T>
                          </Badge>
                        ) : !candidate.identical ? (
                          <Badge className="ms-1.5" variant="warning">
                            <T>differs between agents</T>
                          </Badge>
                        ) : null}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {candidate.sources
                          .map(
                            (source) =>
                              `${source.agent === "shared" ? "~/.agents" : AGENT_LABELS[source.agent]}${source.external ? " (symlink)" : ""}`,
                          )
                          .join(", ")}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={selections.length === 0} onClick={() => void submit()}>
            <T>
              Import <Var>{selections.length}</Var>
            </T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

// Plugins.

function PluginsTab({ environment }: { readonly environment: EnvironmentPresentation }) {
  const environmentId = environment.environmentId;
  const setting = useSearchableSetting();
  const gt = useGT();
  const list = useEnvironmentQuery(skillsEnvironment.plugins({ environmentId, input: {} }));
  const install = useAtomCommand(skillsEnvironment.pluginsInstall);
  const remove = useAtomCommand(skillsEnvironment.pluginsRemove);
  const setEnabled = useAtomCommand(skillsEnvironment.pluginsSetEnabled);
  const setExpose = useAtomCommand(skillsEnvironment.pluginsSetExposeSkills);
  const canEdit = use(CanEditContext);
  const [agent, setAgent] = useState<"claude" | "codex">("claude");
  const [pluginKey, setPluginKey] = useState("");
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const plugins: ReadonlyArray<ManagedPluginView> = list.data?.plugins ?? [];
  const agents = list.data?.agents ?? [];
  const [plugin, marketplace] = pluginKey.trim().split("@");
  const canInstall = Boolean(plugin && marketplace) && agents.includes(agent) && !busy;

  return (
    <SettingsSection {...setting("agent-plugins")}>
      <form
        className="flex flex-wrap items-center gap-2 px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canInstall || !plugin || !marketplace) return;
          setBusy(true);
          void install({
            environmentId,
            input: { agent, plugin, marketplace, marketplaceSource: source.trim() },
          }).then((result) => {
            setBusy(false);
            if (result._tag === "Success") {
              setPluginKey("");
              setSource("");
            }
          });
        }}
      >
        {(["claude", "codex"] as const).map((kind) => (
          <Button
            key={kind}
            size="xs"
            variant={agent === kind ? "secondary" : "outline"}
            disabled={!agents.includes(kind)}
            onClick={() => setAgent(kind)}
          >
            {kind === "claude" ? "Claude" : "Codex"}
          </Button>
        ))}
        <Input
          size="sm"
          className="w-56"
          placeholder="plugin@marketplace"
          value={pluginKey}
          onChange={(event) => setPluginKey(event.target.value)}
          aria-label={gt`Plugin`}
          spellCheck={false}
        />
        <Input
          size="sm"
          className="w-56"
          placeholder={gt`Marketplace source (owner/repo), if new`}
          value={source}
          onChange={(event) => setSource(event.target.value)}
          aria-label={gt`Marketplace source`}
          spellCheck={false}
        />
        <Button size="sm" type="submit" variant="outline" disabled={!canInstall}>
          <T>Install</T>
        </Button>
      </form>
      {list.error !== null ? (
        <p className="px-4 py-3 text-sm text-destructive">{list.error}</p>
      ) : plugins.length === 0 ? (
        <SettingsRow
          title={gt`No plugins installed.`}
          description={gt`Plugins installed here sync to your linked machines through their own CLIs.`}
        />
      ) : (
        plugins.map((item) => (
          <SettingsRow
            key={item.id}
            title={
              <span className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">{item.agent === "claude" ? "Claude" : "Codex"}</Badge>
                {item.plugin}
                <span className="text-xs text-muted-foreground">@{item.marketplace}</span>
                {item.version !== null ? (
                  <span className="text-xs text-muted-foreground">{item.version}</span>
                ) : null}
              </span>
            }
            description={
              item.agent === "claude" && item.skills.length > 0 ? (
                <label className="flex items-center gap-1.5 text-xs">
                  <Switch
                    size="sm"
                    checked={item.exposeSkills}
                    disabled={!canEdit}
                    onCheckedChange={(exposeSkills) =>
                      void setExpose({ environmentId, input: { id: item.id, exposeSkills } })
                    }
                  />
                  <T>
                    Share its <Var>{item.skills.length}</Var> skills with Codex, OpenCode and
                    Antigravity
                  </T>
                </label>
              ) : undefined
            }
            control={
              <span className="flex items-center gap-1.5">
                <Switch
                  checked={item.enabled}
                  disabled={!canEdit}
                  onCheckedChange={(enabled) =>
                    void setEnabled({ environmentId, input: { id: item.id, enabled } })
                  }
                  aria-label={gt`Enable ${{ name: item.plugin }}`}
                />
                <Button
                  size="icon-sm"
                  variant="ghost-destructive"
                  aria-label={gt`Uninstall ${{ name: item.plugin }}`}
                  onClick={() => void remove({ environmentId, input: { id: item.id } })}
                >
                  <Trash2Icon className="size-3.5" aria-hidden />
                </Button>
              </span>
            }
          />
        ))
      )}
    </SettingsSection>
  );
}

// Sync.

function SyncTab({ environment }: { readonly environment: EnvironmentPresentation }) {
  const environmentId = environment.environmentId;
  const setting = useSearchableSetting();
  const gt = useGT();
  const status = useEnvironmentQuery(skillsEnvironment.syncStatus({ environmentId, input: {} }));
  const syncNow = useAtomCommand(skillsEnvironment.syncNow);
  const resolve = useAtomCommand(skillsEnvironment.resolveConflict);
  const courier = useAtomCommand(skillsEnvironment.courier);
  const { environments } = useEnvironments();
  const [carrying, setCarrying] = useState<EnvironmentId | null>(null);
  const others = environments.filter(
    (other) => other.environmentId !== environmentId && other.connection.phase === "connected",
  );
  const data = status.data;
  return (
    <>
      <SettingsSection
        {...setting("skills-sync")}
        headerAction={
          <Button
            size="xs"
            variant="outline"
            onClick={() => void syncNow({ environmentId, input: {} })}
          >
            <RefreshCwIcon className="size-3" aria-hidden />
            <T>Sync now</T>
          </Button>
        }
      >
        <p className="px-4 pt-3 text-xs text-muted-foreground">
          <T>
            Skills, MCP servers with their keys, and plugins sync on their own with the machines
            this one links to (Settings → Environments), after each change and every few minutes.
          </T>
        </p>
        {data === null ? null : data.peers.length === 0 ? (
          <SettingsRow
            title={gt`No linked machines.`}
            description={gt`Link a machine in Environments to sync with it, or carry changes over below.`}
          />
        ) : (
          data.peers.map((peer) => {
            const health = peerHealth(peer);
            return (
              <SettingsRow
                key={peer.environmentId}
                title={peer.label}
                description={
                  health === "ok"
                    ? gt`Synced ${{ at: new Date(peer.lastSyncAt ?? "").toLocaleString() }}`
                    : health === "never"
                      ? gt`Not synced yet.`
                      : health === "unsupported"
                        ? gt`That machine runs a T3 Code without this sync.`
                        : gt`Last try failed: ${{ error: peer.lastError ?? "" }}`
                }
                control={
                  <Badge
                    variant={health === "ok" ? "success" : health === "error" ? "error" : "outline"}
                  >
                    {health}
                  </Badge>
                }
              />
            );
          })
        )}
      </SettingsSection>
      {data !== null && data.conflicts.length > 0 ? (
        <SettingsSection title={gt`Conflicts`}>
          {data.conflicts.map((conflict) => {
            const item = describeSyncItem(conflict.id);
            const from =
              environments.find((other) => other.environmentId === conflict.fromEnvironmentId)
                ?.label ?? conflict.fromEnvironmentId;
            return (
              <SettingsRow
                key={conflict.id}
                title={`${item.kind}: ${item.name}`}
                description={gt`Changed here and on ${{ from }} at the same time.`}
                control={
                  <span className="flex gap-1">
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void resolve({ environmentId, input: { id: conflict.id, keep: "local" } })
                      }
                    >
                      <T>Keep this machine's</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void resolve({ environmentId, input: { id: conflict.id, keep: "remote" } })
                      }
                    >
                      {conflict.remoteDeleted
                        ? gt`Delete as on ${{ from }}`
                        : gt`Take ${{ from }}'s`}
                    </Button>
                  </span>
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt`Carry over through this browser`}>
        <p className="px-4 pt-3 text-xs text-muted-foreground">
          <T>
            For machines that are not linked to each other: this browser exchanges skills, MCP
            servers and plugins between them. MCP keys never pass through a browser.
          </T>
        </p>
        {others.length === 0 ? (
          <SettingsRow title={gt`Connect another environment to carry changes over.`} />
        ) : (
          others.map((other) => (
            <SettingsRow
              key={other.environmentId}
              title={other.label}
              control={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={carrying !== null}
                  onClick={() => {
                    setCarrying(other.environmentId);
                    void courier({ from: environmentId, to: other.environmentId }).then(
                      (result) => {
                        setCarrying(null);
                        if (result._tag !== "Success") return;
                        toastManager.add({
                          type: result.value.conflicts > 0 ? "warning" : "success",
                          title: result.value.incompatible
                            ? gt`${{ name: other.label }} runs a T3 Code without this sync.`
                            : gt`Took ${{ pulled: result.value.pulled }}, sent ${{ pushed: result.value.pushed }}`,
                        });
                      },
                    );
                  }}
                >
                  {carrying === other.environmentId ? gt`Syncing…` : gt`Sync with it`}
                </Button>
              }
            />
          ))
        )}
      </SettingsSection>
    </>
  );
}
