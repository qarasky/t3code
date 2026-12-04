/**
 * The agents' own MCP server lists, read into T3's server shape. Pure: text in, servers out.
 * Claude `~/.claude.json` `mcpServers`, Codex `config.toml` `[mcp_servers.*]`, OpenCode
 * `opencode.json(c)` `mcp`, Antigravity `~/.gemini/config/mcp_config.json` `mcpServers`.
 */
import type { McpServerConfig, McpServerVariable } from "@t3tools/contracts";

export interface ParsedMcpServer {
  readonly sourceName: string;
  readonly config: McpServerConfig | null;
  readonly problem: string | null;
}

const SENSITIVE_NAME = /key|token|secret|passw|auth|credential|cookie|session|private|bearer/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function stringArray(value: unknown): ReadonlyArray<string> | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return undefined;
  return value;
}

/** `{NAME: "value"}` as variables; a name that looks like a credential is sensitive. */
function variables(value: unknown): ReadonlyArray<McpServerVariable> | undefined {
  if (value === undefined) return [];
  if (!isRecord(value)) return undefined;
  const result: Array<McpServerVariable> = [];
  for (const [name, raw] of Object.entries(value)) {
    if (name.trim().length === 0) continue;
    if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") {
      return undefined;
    }
    result.push({ name, value: String(raw), sensitive: SENSITIVE_NAME.test(name) });
  }
  return result;
}

const fail = (sourceName: string, problem: string): ParsedMcpServer => ({
  sourceName,
  config: null,
  problem,
});

function stdio(
  sourceName: string,
  input: { command: unknown; args: unknown; env: unknown; enabled?: unknown },
): ParsedMcpServer {
  const args = stringArray(input.args);
  const env = variables(input.env);
  if (typeof input.command !== "string" || input.command.trim().length === 0) {
    return fail(sourceName, "No command.");
  }
  if (args === undefined || env === undefined) return fail(sourceName, "Unreadable args or env.");
  return {
    sourceName,
    problem: null,
    config: {
      enabled: input.enabled !== false,
      transport: { type: "stdio", command: input.command.trim(), args, env },
    },
  };
}

function http(
  sourceName: string,
  input: { url: unknown; headers: unknown; enabled?: unknown },
): ParsedMcpServer {
  const headers = variables(input.headers);
  if (typeof input.url !== "string" || !/^https?:\/\//.test(input.url.trim())) {
    return fail(sourceName, "No http(s) URL.");
  }
  if (headers === undefined) return fail(sourceName, "Unreadable headers.");
  return {
    sourceName,
    problem: null,
    config: {
      enabled: input.enabled !== false,
      transport: {
        type: "http",
        url: input.url.trim(),
        headers: headers.map((header) => ({
          ...header,
          sensitive: header.sensitive || /^authorization$/i.test(header.name),
        })),
      },
    },
  };
}

/** Claude Code and Antigravity share the `mcpServers` shape. */
function parseMcpServersObject(document: unknown, urlKeys: ReadonlyArray<string>) {
  const servers = isRecord(document) ? document.mcpServers : undefined;
  if (!isRecord(servers)) return [];
  return Object.entries(servers).map(([name, entry]): ParsedMcpServer => {
    if (!isRecord(entry)) return fail(name, "Not an object.");
    if (entry.type === "sse") return fail(name, "SSE servers are not supported; use HTTP.");
    const url = urlKeys.map((key) => entry[key]).find((value) => value !== undefined);
    if (url !== undefined || entry.type === "http") {
      return http(name, { url, headers: entry.headers, enabled: !entry.disabled });
    }
    return stdio(name, {
      command: entry.command,
      args: entry.args,
      env: entry.env,
      enabled: !entry.disabled,
    });
  });
}

export function parseClaudeMcp(document: unknown): ReadonlyArray<ParsedMcpServer> {
  return parseMcpServersObject(document, ["url"]);
}

export function parseAntigravityMcp(document: unknown): ReadonlyArray<ParsedMcpServer> {
  return parseMcpServersObject(document, ["serverUrl", "url", "httpUrl"]);
}

export function parseCodexMcp(document: unknown): ReadonlyArray<ParsedMcpServer> {
  const servers = isRecord(document) ? document.mcp_servers : undefined;
  if (!isRecord(servers)) return [];
  return Object.entries(servers).map(([name, entry]): ParsedMcpServer => {
    if (!isRecord(entry)) return fail(name, "Not a table.");
    if (entry.url !== undefined) {
      if (entry.bearer_token_env_var !== undefined) {
        return fail(name, "Uses bearer_token_env_var; add its header by hand.");
      }
      return http(name, { url: entry.url, headers: entry.http_headers, enabled: entry.enabled });
    }
    return stdio(name, {
      command: entry.command,
      args: entry.args,
      env: entry.env,
      enabled: entry.enabled,
    });
  });
}

export function parseOpencodeMcp(document: unknown): ReadonlyArray<ParsedMcpServer> {
  const servers = isRecord(document) ? document.mcp : undefined;
  if (!isRecord(servers)) return [];
  return Object.entries(servers).map(([name, entry]): ParsedMcpServer => {
    if (!isRecord(entry)) return fail(name, "Not an object.");
    if (entry.type === "remote") {
      return http(name, { url: entry.url, headers: entry.headers, enabled: entry.enabled });
    }
    if (entry.type !== "local") return fail(name, "Neither a local nor a remote server.");
    const command = stringArray(entry.command);
    if (command === undefined || command.length === 0) return fail(name, "No command.");
    return stdio(name, {
      command: command[0],
      args: command.slice(1),
      env: entry.environment,
      enabled: entry.enabled,
    });
  });
}

/** JSON with `//` and `/* *\/` comments and trailing commas, as OpenCode allows. */
export function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    const next = text[index + 1];
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next ?? "";
        index++;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index++;
      out += "\n";
    } else if (char === "/" && next === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index++;
      index++;
    } else {
      out += char;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** A name T3 accepts: lowercase, `[a-z][a-z0-9_-]*`, at most 48 characters. */
export function t3McpServerName(sourceName: string): string {
  let name = sourceName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!/^[a-z]/.test(name)) name = `mcp-${name}`;
  return name.slice(0, 48).replace(/-+$/, "");
}

function tomlKeyPattern(name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `(?:${escaped}|"${escaped}"|'${escaped}')`;
}

/** Codex `config.toml` without `[mcp_servers.<name>]` and its sub-tables; other text untouched. */
export function removeCodexMcpServer(toml: string, name: string): string {
  const header = new RegExp(
    `^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${tomlKeyPattern(name)}\\s*(\\.|\\])`,
  );
  const anyHeader = /^\s*\[/;
  const lines = toml.split("\n");
  const kept: Array<string> = [];
  let skipping = false;
  for (const line of lines) {
    if (anyHeader.test(line)) skipping = header.test(line);
    if (!skipping) kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n");
}
