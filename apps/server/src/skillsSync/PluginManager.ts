// @effect-diagnostics nodeBuiltinImport:off -- sha256 for item hashes.
import * as NodeCrypto from "node:crypto";

import {
  SkillName,
  type ManagedPluginView,
  type PluginAgentKind,
  type PluginsListResult,
  type SkillAgentKind,
  type SyncPayload,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Toml from "effect/encoding/Toml";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../processRunner.ts";
import { hashSkillDirectory, isManagedSkillName } from "./skillFiles.ts";
import { placeManagedEntry } from "./skillLinks.ts";
import * as SkillFanout from "./SkillFanout.ts";
import * as SkillsState from "./SkillsState.ts";
import { SyncWriteError, type SyncItemProvider } from "./SyncEngine.ts";

export class PluginError extends Schema.TaggedError<PluginError>()("PluginError", {
  operation: Schema.String,
  reason: Schema.Literals(["not-found", "unavailable", "cli-failed", "invalid", "io"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Plugin ${this.operation} failed: ${this.reason}.`;
  }
}

export interface PluginCliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface PluginManagerOptions {
  /** Test seams: where the agents keep their registries, and how their CLIs run. */
  readonly claudeDir?: string;
  readonly codexHome?: string;
  readonly run?: (
    agent: PluginAgentKind,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<PluginCliResult, PluginError>;
}

interface InstalledPlugin {
  readonly agent: PluginAgentKind;
  readonly key: string;
  readonly plugin: string;
  readonly marketplace: string;
  readonly enabled: boolean;
  readonly version: string | null;
  readonly installPath: string | null;
}

interface Registry {
  readonly plugins: ReadonlyArray<InstalledPlugin>;
  /** Marketplace name → what `marketplace add` takes. */
  readonly marketplaces: Readonly<Record<string, string>>;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PREFIX = "plugin:";
const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownOption(UnknownJson);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const pluginId = (agent: PluginAgentKind, key: string) => `${PREFIX}${agent}:${key}`;

export function parsePluginId(
  id: string,
):
  | { readonly agent: PluginAgentKind; readonly plugin: string; readonly marketplace: string }
  | undefined {
  const match = /^plugin:(claude|codex):([^@]+)@(.+)$/.exec(id);
  if (!match) return undefined;
  const [, agent, plugin, marketplace] = match;
  if (!TOKEN.test(plugin!) || !TOKEN.test(marketplace!)) return undefined;
  return { agent: agent as PluginAgentKind, plugin: plugin!, marketplace: marketplace! };
}

/** What `claude plugin marketplace add` takes for a known marketplace's source. */
function claudeMarketplaceSource(source: unknown): string {
  if (!isRecord(source)) return "";
  for (const key of ["repo", "url", "path"]) {
    const value = source[key];
    if (typeof value === "string") return value;
  }
  return "";
}

function pluginItemHash(enabled: boolean, exposeSkills: boolean): string {
  return NodeCrypto.createHash("sha256").update(`${enabled}|${exposeSkills}`).digest("hex");
}

/** Codex `config.toml` with `[plugins."<key>"] enabled` set; other text untouched. */
export function setCodexPluginEnabled(toml: string, key: string, enabled: boolean): string {
  const lines = toml.split("\n");
  const header = (line: string) => /^\s*\[/.test(line);
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mine = new RegExp(`^\\s*\\[\\s*plugins\\s*\\.\\s*["']${escaped}["']\\s*\\]`);
  const start = lines.findIndex((line) => mine.test(line));
  if (start === -1) {
    const tail = toml.endsWith("\n") || toml.length === 0 ? "" : "\n";
    return `${toml}${tail}\n[plugins."${key}"]\nenabled = ${enabled}\n`;
  }
  let end = start + 1;
  while (end < lines.length && !header(lines[end]!)) end++;
  const enabledLine = lines.slice(start + 1, end).findIndex((line) => /^\s*enabled\s*=/.test(line));
  if (enabledLine === -1) lines.splice(start + 1, 0, `enabled = ${enabled}`);
  else lines[start + 1 + enabledLine] = `enabled = ${enabled}`;
  return lines.join("\n");
}

export class PluginManager extends Context.Service<
  PluginManager,
  {
    readonly list: Effect.Effect<PluginsListResult, PluginError>;
    readonly install: (input: {
      readonly agent: PluginAgentKind;
      readonly plugin: string;
      readonly marketplace: string;
      readonly marketplaceSource: string;
    }) => Effect.Effect<PluginsListResult, PluginError>;
    readonly remove: (id: string) => Effect.Effect<PluginsListResult, PluginError>;
    readonly setEnabled: (
      id: string,
      enabled: boolean,
    ) => Effect.Effect<PluginsListResult, PluginError>;
    readonly setExposeSkills: (
      id: string,
      exposeSkills: boolean,
    ) => Effect.Effect<PluginsListResult, PluginError>;
    readonly providers: ReadonlyArray<SyncItemProvider>;
    /** Emits after a local change, so sync pushes it out. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/skillsSync/PluginManager") {}

/** Reads the agents' plugin registries; `undefined` for an agent that is not set up here. */
const makeRegistryReader = Effect.fn("PluginManager.registryReader")(function* (
  options: PluginManagerOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const claudeDir =
    options.claudeDir ?? (env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude"));
  const codexHome = options.codexHome ?? (env.CODEX_HOME?.trim() || path.join(home, ".codex"));
  const codexConfig = path.join(codexHome, "config.toml");

  const readJson = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.map((text) => {
        const value = decodeJson(text);
        return value._tag === "Some" ? value.value : undefined;
      }),
      Effect.orElseSucceed((): unknown => undefined),
    );
  const exists = (file: string) => fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));

  const claude = Effect.gen(function* () {
    if (!(yield* exists(claudeDir))) return undefined;
    const installed = yield* readJson(path.join(claudeDir, "plugins", "installed_plugins.json"));
    const settings = yield* readJson(path.join(claudeDir, "settings.json"));
    const known = yield* readJson(path.join(claudeDir, "plugins", "known_marketplaces.json"));
    const enabledPlugins =
      isRecord(settings) && isRecord(settings.enabledPlugins) ? settings.enabledPlugins : {};
    const pluginsRecord =
      isRecord(installed) && isRecord(installed.plugins) ? installed.plugins : {};
    const plugins: Array<InstalledPlugin> = [];
    for (const [key, entries] of Object.entries(pluginsRecord)) {
      const [plugin, marketplace] = key.split("@");
      if (!plugin || !marketplace || !TOKEN.test(plugin) || !TOKEN.test(marketplace)) continue;
      const user = Array.isArray(entries)
        ? entries.find((entry) => isRecord(entry) && entry.scope === "user")
        : undefined;
      if (!isRecord(user)) continue;
      plugins.push({
        agent: "claude",
        key,
        plugin,
        marketplace,
        enabled: enabledPlugins[key] !== false,
        version: typeof user.version === "string" ? user.version : null,
        installPath: typeof user.installPath === "string" ? user.installPath : null,
      });
    }
    const marketplaces: Record<string, string> = {};
    if (isRecord(known)) {
      for (const [name, entry] of Object.entries(known)) {
        marketplaces[name] = isRecord(entry) ? claudeMarketplaceSource(entry.source) : "";
      }
    }
    const registry: Registry = { plugins, marketplaces };
    return registry;
  });

  const codex = Effect.gen(function* () {
    if (!(yield* exists(codexHome))) return undefined;
    const text = yield* fileSystem.readFileString(codexConfig).pipe(Effect.orElseSucceed(() => ""));
    const parsed = yield* Effect.fromResult(Toml.parse(text)).pipe(Effect.option);
    if (parsed._tag === "None") return undefined;
    const document = parsed.value;
    const plugins: Array<InstalledPlugin> = [];
    if (isRecord(document.plugins)) {
      for (const [key, entry] of Object.entries(document.plugins)) {
        const [plugin, marketplace] = key.split("@");
        if (!plugin || !marketplace || !TOKEN.test(plugin) || !TOKEN.test(marketplace)) continue;
        plugins.push({
          agent: "codex",
          key,
          plugin,
          marketplace,
          enabled: !(isRecord(entry) && entry.enabled === false),
          version: null,
          installPath: null,
        });
      }
    }
    const marketplaces: Record<string, string> = {};
    if (isRecord(document.marketplaces)) {
      for (const [name, entry] of Object.entries(document.marketplaces)) {
        marketplaces[name] =
          isRecord(entry) && typeof entry.source === "string" ? entry.source : "";
      }
    }
    const registry: Registry = { plugins, marketplaces };
    return registry;
  });

  const read = (agent: PluginAgentKind) => (agent === "claude" ? claude : codex);

  const skillsOf = Effect.fn("PluginManager.skillsOf")(function* (plugin: InstalledPlugin) {
    if (plugin.installPath === null) return [];
    const dir = path.join(plugin.installPath, "skills");
    const names = yield* fileSystem.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    const skills: Array<string> = [];
    for (const name of names.toSorted()) {
      if (!isManagedSkillName(name)) continue;
      if (yield* exists(path.join(dir, name, "SKILL.md"))) skills.push(name);
    }
    return skills;
  });

  return { read, skillsOf, codexConfig };
});

/** Claude plugins' skills, linked into the agents that are not Claude. */
const OTHER_AGENTS: ReadonlyArray<SkillAgentKind> = ["codex", "opencode", "antigravity"];

const pluginSkillsRoot = (path: Path.Path, stateDir: string) =>
  path.join(stateDir, "plugin-skills");

/**
 * The extra skills fanout links for plugins with `exposeSkills`. Each goes through a stable
 * `<stateDir>/plugin-skills/<skill>` link to the plugin's current install, so an update that
 * moves the install does not leave agents pointing at the old one.
 */
export const layerExtraSkillsWith = (options: PluginManagerOptions) =>
  Layer.effect(
    SkillFanout.FanoutExtraSkills,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const state = yield* SkillsState.SkillsState;
      const registry = yield* makeRegistryReader(options);
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
      const root = pluginSkillsRoot(path, state.stateDir);
      return Effect.gen(function* () {
        const document = yield* state.read.pipe(Effect.orElseSucceed(() => undefined));
        const exposed = document?.plugins ?? {};
        const claude = yield* registry.read("claude");
        const wanted = new Map<string, string>();
        for (const plugin of claude?.plugins ?? []) {
          if (!plugin.enabled || exposed[pluginId("claude", plugin.key)]?.exposeSkills !== true)
            continue;
          for (const skill of yield* registry.skillsOf(plugin)) {
            if (!wanted.has(skill) && plugin.installPath !== null) {
              wanted.set(skill, path.join(plugin.installPath, "skills"));
            }
          }
        }
        yield* fileSystem.makeDirectory(root, { recursive: true }).pipe(Effect.ignore);
        for (const name of yield* fileSystem
          .readDirectory(root)
          .pipe(Effect.orElseSucceed(() => []))) {
          const entry = path.join(root, name);
          const target = yield* fileSystem.realPath(entry).pipe(Effect.option);
          const want = wanted.get(name);
          const current =
            want === undefined
              ? false
              : yield* fileSystem.realPath(path.join(want, name)).pipe(
                  Effect.map((real) => target._tag === "Some" && real === target.value),
                  Effect.orElseSucceed(() => false),
                );
          if (!current)
            yield* fileSystem.remove(entry, { recursive: true, force: true }).pipe(Effect.ignore);
        }
        const skills: Array<SkillFanout.DesiredSkill> = [];
        for (const [name, skillsDir] of wanted) {
          const entry = path.join(root, name);
          if (!(yield* fileSystem.exists(entry).pipe(Effect.orElseSucceed(() => false)))) {
            const contentHash = yield* hashSkillDirectory(path.join(skillsDir, name)).pipe(
              Effect.orElseSucceed(() => ""),
            );
            const placed = yield* placeManagedEntry({
              storeDir: skillsDir,
              name,
              entryPath: entry,
              contentHash,
            }).pipe(Effect.option);
            if (placed._tag === "None") continue;
          }
          skills.push({
            name: SkillName.make(name),
            rootDir: root,
            contentHash: yield* hashSkillDirectory(entry).pipe(Effect.orElseSucceed(() => "")),
            agents: { mode: "only", agents: OTHER_AGENTS },
            machines: { mode: "all" },
          });
        }
        return skills;
      }).pipe(
        Effect.provide(services),
        Effect.orElseSucceed(() => []),
      );
    }),
  );
export const layerExtraSkills = layerExtraSkillsWith({});

const makeWith = Effect.fn("PluginManager.make")(function* (options: PluginManagerOptions) {
  const fileSystem = yield* FileSystem.FileSystem;
  const state = yield* SkillsState.SkillsState;
  const fanout = yield* SkillFanout.SkillFanout;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const registry = yield* makeRegistryReader(options);
  const changed = yield* PubSub.unbounded<void>();
  const lock = yield* Semaphore.make(1);

  const fail = (operation: string, reason: PluginError["reason"]) => (cause?: unknown) =>
    new PluginError({ operation, reason, cause });

  const run =
    options.run ??
    ((agent: PluginAgentKind, args: ReadonlyArray<string>) =>
      processRunner
        .run({
          command: agent,
          args,
          timeout: "5 minutes",
          env: { ...process.env },
        })
        .pipe(
          Effect.map((output) => ({
            code: output.code,
            stdout: output.stdout,
            stderr: output.stderr,
          })),
          Effect.mapError(fail("run", "unavailable")),
        ));

  const cli = Effect.fn("PluginManager.cli")(function* (
    agent: PluginAgentKind,
    operation: string,
    args: ReadonlyArray<string>,
  ) {
    const output = yield* run(agent, args);
    if (output.code !== 0) {
      yield* Effect.logWarning("plugins: CLI failed").pipe(
        Effect.annotateLogs({ agent, operation, code: String(output.code) }),
      );
      return yield* fail(operation, "cli-failed")(output.stderr.slice(0, 2000));
    }
  });

  const noneExposed = (): Readonly<Record<string, { readonly exposeSkills: boolean }>> => ({});
  const exposedMap = state.read.pipe(
    Effect.map((document) => document.plugins ?? {}),
    Effect.mapError(fail("read-state", "io")),
  );

  const setExposed = (id: string, exposeSkills: boolean | undefined) =>
    state
      .withLock(
        Effect.gen(function* () {
          const document = yield* state.read;
          const { [id]: _previous, ...rest } = document.plugins ?? {};
          yield* state.write({
            ...document,
            plugins: exposeSkills === undefined ? rest : { ...rest, [id]: { exposeSkills } },
          });
        }),
      )
      .pipe(Effect.mapError(fail("write-state", "io")));

  const list = Effect.gen(function* () {
    const exposed = yield* exposedMap;
    const plugins: Array<ManagedPluginView> = [];
    const agents: Array<PluginAgentKind> = [];
    for (const agent of ["claude", "codex"] as const) {
      const found = yield* registry.read(agent);
      if (found === undefined) continue;
      agents.push(agent);
      for (const plugin of found.plugins) {
        const id = pluginId(agent, plugin.key);
        plugins.push({
          id,
          agent,
          plugin: plugin.plugin,
          marketplace: plugin.marketplace,
          marketplaceSource: found.marketplaces[plugin.marketplace] ?? "",
          enabled: plugin.enabled,
          exposeSkills: exposed[id]?.exposeSkills === true,
          version: plugin.version,
          skills: yield* registry.skillsOf(plugin),
        });
      }
    }
    const result: PluginsListResult = { plugins, agents };
    return result;
  }).pipe(Effect.withSpan("PluginManager.list"));

  const findInstalled = Effect.fn("PluginManager.findInstalled")(function* (
    agent: PluginAgentKind,
    key: string,
  ) {
    const found = yield* registry.read(agent);
    if (found === undefined) return yield* fail("find", "unavailable")();
    return { registry: found, plugin: found.plugins.find((plugin) => plugin.key === key) };
  });

  const setEnabledUnlocked = Effect.fn("PluginManager.setEnabledUnlocked")(function* (
    agent: PluginAgentKind,
    key: string,
    enabled: boolean,
  ) {
    if (agent === "claude") {
      return yield* cli(agent, enabled ? "enable" : "disable", [
        "plugin",
        enabled ? "enable" : "disable",
        key,
      ]);
    }
    const text = yield* fileSystem
      .readFileString(registry.codexConfig)
      .pipe(Effect.mapError(fail("enable", "io")));
    yield* fileSystem
      .writeFileString(registry.codexConfig, setCodexPluginEnabled(text, key, enabled))
      .pipe(Effect.mapError(fail("enable", "io")));
  });

  /** Brings this machine to `wanted`: marketplace known, plugin installed, switched on or off. */
  const ensure = Effect.fn("PluginManager.ensure")(function* (wanted: {
    readonly agent: PluginAgentKind;
    readonly plugin: string;
    readonly marketplace: string;
    readonly marketplaceSource: string;
    readonly enabled: boolean;
  }) {
    if (!TOKEN.test(wanted.plugin) || !TOKEN.test(wanted.marketplace)) {
      return yield* fail("install", "invalid")();
    }
    const key = `${wanted.plugin}@${wanted.marketplace}`;
    const before = yield* findInstalled(wanted.agent, key);
    if (before.plugin === undefined) {
      if (before.registry.marketplaces[wanted.marketplace] === undefined) {
        const source = wanted.marketplaceSource.trim();
        // Codex's curated marketplaces are built in and never listed.
        if (source.length > 0) {
          if (source.startsWith("-")) return yield* fail("marketplace", "invalid")();
          yield* cli(wanted.agent, "marketplace", ["plugin", "marketplace", "add", source]);
        }
      }
      yield* cli(
        wanted.agent,
        "install",
        wanted.agent === "claude"
          ? ["plugin", "install", key, "--scope", "user"]
          : ["plugin", "add", key],
      );
    }
    const after = yield* findInstalled(wanted.agent, key);
    if (after.plugin === undefined) return yield* fail("install", "not-found")();
    if (after.plugin.enabled !== wanted.enabled) {
      yield* setEnabledUnlocked(wanted.agent, key, wanted.enabled);
    }
  });

  const uninstall = Effect.fn("PluginManager.uninstall")(function* (id: string) {
    const parsed = parsePluginId(id);
    if (parsed === undefined) return yield* fail("remove", "invalid")();
    const key = `${parsed.plugin}@${parsed.marketplace}`;
    const found = yield* findInstalled(parsed.agent, key);
    if (found.plugin !== undefined) {
      yield* cli(
        parsed.agent,
        "remove",
        parsed.agent === "claude"
          ? ["plugin", "uninstall", key, "--scope", "user"]
          : ["plugin", "remove", key],
      );
    }
    yield* setExposed(id, undefined);
  });

  const reconcileQuietly = fanout.reconcile.pipe(Effect.ignore);
  const local = <A>(effect: Effect.Effect<A, PluginError>) =>
    lock
      .withPermits(1)(effect)
      .pipe(
        Effect.andThen(PubSub.publish(changed, undefined)),
        Effect.andThen(reconcileQuietly),
        Effect.andThen(list),
      );

  const install = Effect.fn("PluginManager.install")(function* (input: {
    readonly agent: PluginAgentKind;
    readonly plugin: string;
    readonly marketplace: string;
    readonly marketplaceSource: string;
  }) {
    return yield* local(ensure({ ...input, enabled: true }));
  });
  const remove = Effect.fn("PluginManager.remove")(function* (id: string) {
    return yield* local(uninstall(id));
  });
  const setEnabled = Effect.fn("PluginManager.setEnabled")(function* (
    id: string,
    enabled: boolean,
  ) {
    const parsed = parsePluginId(id);
    if (parsed === undefined) return yield* fail("enable", "invalid")();
    return yield* local(
      setEnabledUnlocked(parsed.agent, `${parsed.plugin}@${parsed.marketplace}`, enabled),
    );
  });
  const setExposeSkills = Effect.fn("PluginManager.setExposeSkills")(function* (
    id: string,
    exposeSkills: boolean,
  ) {
    if (parsePluginId(id) === undefined) return yield* fail("expose", "invalid")();
    return yield* local(setExposed(id, exposeSkills));
  });

  const readPayload = Effect.fn("PluginManager.readPayload")(function* (
    agent: PluginAgentKind,
    id: string,
  ) {
    const parsed = parsePluginId(id);
    if (parsed === undefined || parsed.agent !== agent) return undefined;
    const found = yield* registry.read(agent);
    const plugin = found?.plugins.find(
      (candidate) => candidate.key === `${parsed.plugin}@${parsed.marketplace}`,
    );
    if (found === undefined || plugin === undefined) return undefined;
    const exposed = yield* exposedMap.pipe(Effect.orElseSucceed(noneExposed));
    const payload: SyncPayload = {
      kind: "plugin",
      agent,
      plugin: plugin.plugin,
      marketplace: plugin.marketplace,
      marketplaceSource: found.marketplaces[plugin.marketplace] ?? "",
      enabled: plugin.enabled,
      exposeSkills: exposed[id]?.exposeSkills === true,
    };
    return payload;
  });

  const providerFor = (agent: PluginAgentKind): SyncItemProvider => {
    const owns = (id: string) => id.startsWith(`${PREFIX}${agent}:`);
    const writeError = (cause?: unknown) => new SyncWriteError({ itemKind: "plugin", cause });
    return {
      prefix: "plugin",
      owns,
      secret: false,
      list: Effect.gen(function* () {
        const found = yield* registry.read(agent);
        if (found === undefined) return undefined;
        const exposed = yield* exposedMap.pipe(Effect.orElseSucceed(noneExposed));
        return found.plugins.map((plugin) => {
          const id = pluginId(agent, plugin.key);
          return {
            id,
            contentHash: pluginItemHash(plugin.enabled, exposed[id]?.exposeSkills === true),
          };
        });
      }),
      read: (id) => readPayload(agent, id),
      write: (id, payload) => {
        const parsed = parsePluginId(id);
        if (
          parsed === undefined ||
          payload.kind !== "plugin" ||
          payload.agent !== agent ||
          payload.plugin !== parsed.plugin ||
          payload.marketplace !== parsed.marketplace
        ) {
          return Effect.fail(writeError());
        }
        return lock
          .withPermits(1)(
            ensure(payload).pipe(Effect.andThen(setExposed(id, payload.exposeSkills))),
          )
          .pipe(Effect.mapError(writeError));
      },
      remove: (id) => lock.withPermits(1)(uninstall(id)).pipe(Effect.mapError(writeError)),
      afterApply: reconcileQuietly,
    };
  };

  return PluginManager.of({
    list,
    install,
    remove,
    setEnabled,
    setExposeSkills,
    providers: [providerFor("claude"), providerFor("codex")],
    changes: Stream.fromPubSub(changed),
  });
});

export const layerWith = (options: PluginManagerOptions) =>
  Layer.effect(PluginManager, makeWith(options));
export const layer = layerWith({});
