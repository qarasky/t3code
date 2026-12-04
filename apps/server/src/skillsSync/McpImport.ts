import {
  McpServerName,
  type McpImportAgent,
  type McpImportCandidate,
  type McpImportResult,
  type McpServerConfig,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Toml from "effect/encoding/Toml";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import { mcpItemHash, portableMcpConfig, secretSites } from "./McpSyncProviders.ts";
import {
  parseAntigravityMcp,
  parseClaudeMcp,
  parseCodexMcp,
  parseOpencodeMcp,
  removeCodexMcpServer,
  stripJsonComments,
  t3McpServerName,
  type ParsedMcpServer,
} from "./mcpImportParsers.ts";

export class McpImportError extends Schema.TaggedError<McpImportError>()("McpImportError", {
  operation: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `MCP import failed: ${this.operation}.`;
  }
}

interface SourceFile {
  readonly agent: McpImportAgent;
  readonly path: string;
  readonly format: "json" | "jsonc" | "toml";
}

interface FoundServer extends ParsedMcpServer {
  readonly id: string;
  readonly agent: McpImportAgent;
  readonly source: SourceFile;
  readonly name: string;
}

const isMcpServerName = Schema.is(McpServerName);
const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(UnknownJson);
const encodeJson = Schema.encodeEffect(UnknownJson);

export class McpImport extends Context.Service<
  McpImport,
  {
    readonly scan: Effect.Effect<ReadonlyArray<McpImportCandidate>, McpImportError>;
    readonly apply: (input: {
      readonly ids: ReadonlyArray<string>;
      readonly removeFromSource: boolean;
    }) => Effect.Effect<McpImportResult, McpImportError>;
  }
>()("t3/skillsSync/McpImport") {}

/** Same server: same shape and the same secret values. */
function sameServer(left: McpServerConfig, right: McpServerConfig): boolean {
  if (mcpItemHash(left) !== mcpItemHash(right)) return false;
  const values = (config: McpServerConfig) =>
    secretSites("", config)
      .map((site) => `${site.kind}\0${site.variable}\0${site.value}`)
      .toSorted()
      .join("\n");
  return values(left) === values(right);
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;

  const sources = Effect.gen(function* () {
    const home = yield* HostProcess.HomeDirectory;
    const env = yield* HostProcess.Environment;
    const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || home;
    const codexHome = env.CODEX_HOME?.trim() || path.join(home, ".codex");
    const xdg = env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
    const files: Array<SourceFile> = [
      { agent: "claude", path: path.join(claudeDir, ".claude.json"), format: "json" },
      { agent: "codex", path: path.join(codexHome, "config.toml"), format: "toml" },
      { agent: "opencode", path: path.join(xdg, "opencode", "opencode.json"), format: "jsonc" },
      { agent: "opencode", path: path.join(xdg, "opencode", "opencode.jsonc"), format: "jsonc" },
      {
        agent: "antigravity",
        path: path.join(home, ".gemini", "config", "mcp_config.json"),
        format: "json",
      },
    ];
    return files;
  });

  const parseDocument = (source: SourceFile, text: string) =>
    source.format === "toml"
      ? Effect.fromResult(Toml.parse(text)).pipe(
          Effect.map((value): unknown => value),
          Effect.option,
        )
      : decodeJson(source.format === "jsonc" ? stripJsonComments(text) : text).pipe(Effect.option);

  const readSource = Effect.fn("McpImport.readSource")(function* (source: SourceFile) {
    const text = yield* fileSystem.readFileString(source.path).pipe(Effect.option);
    if (text._tag === "None" || text.value.trim().length === 0) return [];
    const document = yield* parseDocument(source, text.value);
    if (document._tag === "None") return [];
    const parse = {
      claude: parseClaudeMcp,
      codex: parseCodexMcp,
      opencode: parseOpencodeMcp,
      antigravity: parseAntigravityMcp,
    }[source.agent];
    return parse(document.value).map(
      (server): FoundServer => ({
        ...server,
        id: `${source.agent}:${server.sourceName}`,
        agent: source.agent,
        source,
        name: t3McpServerName(server.sourceName),
      }),
    );
  });

  const findAll = Effect.gen(function* () {
    const found: Array<FoundServer> = [];
    for (const source of yield* sources) found.push(...(yield* readSource(source)));
    return found;
  });

  const existingOf = (
    servers: Readonly<Record<string, McpServerConfig>>,
    server: FoundServer,
  ): McpImportCandidate["existing"] => {
    const current = servers[server.name];
    if (current === undefined) return "none";
    return server.config !== null && sameServer(current, server.config) ? "same" : "different";
  };

  const currentServers = settings.getSettings.pipe(
    Effect.map((value) => value.mcpServers),
    Effect.mapError((cause) => new McpImportError({ operation: "read-settings", cause })),
  );

  const scan = Effect.gen(function* () {
    const servers = yield* currentServers;
    return (yield* findAll).map(
      (server): McpImportCandidate => ({
        id: server.id,
        agent: server.agent,
        sourcePath: server.source.path,
        sourceName: server.sourceName,
        name: server.name,
        config: server.config === null ? null : portableMcpConfig(server.config),
        existing: existingOf(servers, server),
        problem:
          server.problem ?? (isMcpServerName(server.name) ? null : "This name is reserved in T3."),
      }),
    );
  }).pipe(Effect.withSpan("McpImport.scan"));

  /** Copies `file` next to itself once per apply, then rewrites it without the servers. */
  const removeFromFile = Effect.fn("McpImport.removeFromFile")(function* (
    source: SourceFile,
    names: ReadonlyArray<string>,
    stamp: string,
  ) {
    const text = yield* fileSystem.readFileString(source.path);
    const backup = `${source.path}.t3-backup-${stamp}`;
    yield* fileSystem.copyFile(source.path, backup);
    let next: string;
    if (source.format === "toml") {
      next = names.reduce(removeCodexMcpServer, text);
    } else {
      const document = yield* decodeJson(
        source.format === "jsonc" ? stripJsonComments(text) : text,
      );
      if (typeof document !== "object" || document === null) return { backup, removed: [] };
      const record = document as Record<string, unknown>;
      const key = source.agent === "opencode" ? "mcp" : "mcpServers";
      const servers = { ...(record[key] as Record<string, unknown> | undefined) };
      for (const name of names) delete servers[name];
      next = `${yield* encodeJson({ ...record, [key]: servers })}\n`;
    }
    yield* fileSystem.writeFileString(source.path, next);
    // Only what is really gone from the file counts as removed.
    const left = new Set((yield* readSource(source)).map((server) => server.sourceName));
    return { backup, removed: names.filter((name) => !left.has(name)) };
  });

  const apply = Effect.fn("McpImport.apply")(function* (input: {
    readonly ids: ReadonlyArray<string>;
    readonly removeFromSource: boolean;
  }) {
    const wanted = new Set(input.ids);
    const found = (yield* findAll).filter((server) => wanted.has(server.id));
    const imported: Array<string> = [];
    const failed: Array<{ id: string; reason: string }> = [];
    const toRemove = new Map<string, { source: SourceFile; names: Array<string> }>();
    for (const server of found) {
      if (server.config === null || server.problem !== null || !isMcpServerName(server.name)) {
        failed.push({ id: server.id, reason: server.problem ?? "invalid" });
        continue;
      }
      const servers = yield* currentServers;
      const existing = existingOf(servers, server);
      if (existing === "different") {
        failed.push({ id: server.id, reason: "exists" });
        continue;
      }
      if (existing === "none") {
        yield* settings
          .updateSettings({ mcpServers: { [server.name]: server.config } })
          .pipe(Effect.mapError((cause) => new McpImportError({ operation: "save", cause })));
        imported.push(server.name);
      }
      const entry = toRemove.get(server.source.path) ?? { source: server.source, names: [] };
      entry.names.push(server.sourceName);
      toRemove.set(server.source.path, entry);
    }
    for (const id of wanted) {
      if (!found.some((server) => server.id === id)) failed.push({ id, reason: "not-found" });
    }
    const removed: Array<string> = [];
    const backups: Array<string> = [];
    if (input.removeFromSource) {
      const stamp = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
      for (const { source, names } of toRemove.values()) {
        const result = yield* removeFromFile(source, names, stamp).pipe(
          Effect.mapError((cause) => new McpImportError({ operation: "remove", cause })),
        );
        backups.push(result.backup);
        for (const name of result.removed) removed.push(`${source.agent}:${name}`);
        for (const name of names) {
          if (!result.removed.includes(name)) {
            failed.push({ id: `${source.agent}:${name}`, reason: "not-removed" });
          }
        }
      }
    }
    const result: McpImportResult = { imported, removed, backups, failed };
    return result;
  });

  return McpImport.of({
    scan,
    apply,
  });
});

export const layer = Layer.effect(McpImport, make);
