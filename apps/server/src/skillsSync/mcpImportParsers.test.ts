import { assert, it } from "@effect/vitest";

import {
  parseAntigravityMcp,
  parseClaudeMcp,
  parseCodexMcp,
  parseOpencodeMcp,
  removeCodexMcpServer,
  stripJsonComments,
  t3McpServerName,
} from "./mcpImportParsers.ts";

it("reads Claude and Antigravity mcpServers", () => {
  const [stdio, remote, sse] = parseClaudeMcp({
    mcpServers: {
      plane: {
        type: "stdio",
        command: "uvx",
        args: ["plane"],
        env: { PLANE_API_KEY: "k", URL: "u" },
      },
      web: { type: "http", url: "https://x.dev/mcp", headers: { Authorization: "Bearer t" } },
      old: { type: "sse", url: "https://x.dev/sse" },
    },
  });
  assert.deepStrictEqual(stdio?.config, {
    enabled: true,
    transport: {
      type: "stdio",
      command: "uvx",
      args: ["plane"],
      env: [
        { name: "PLANE_API_KEY", value: "k", sensitive: true },
        { name: "URL", value: "u", sensitive: false },
      ],
    },
  });
  assert.deepStrictEqual(remote?.config?.transport, {
    type: "http",
    url: "https://x.dev/mcp",
    headers: [{ name: "Authorization", value: "Bearer t", sensitive: true }],
  });
  assert.isNull(sse?.config);
  assert.isString(sse?.problem);
  const [gemini] = parseAntigravityMcp({ mcpServers: { g: { serverUrl: "https://g.dev/mcp" } } });
  assert.strictEqual(gemini?.config?.transport.type, "http");
});

it("reads Codex mcp_servers and OpenCode mcp", () => {
  const codex = parseCodexMcp({
    mcp_servers: {
      maine: { command: "maine", args: ["--mcp"], env: { MAINE_AGENT_TOKEN: "t" } },
      off: { command: "x", enabled: false },
      bearer: { url: "https://b.dev", bearer_token_env_var: "B" },
    },
  });
  assert.strictEqual(codex[0]?.config?.transport.type, "stdio");
  assert.isFalse(codex[1]?.config?.enabled);
  assert.isNull(codex[2]?.config);
  const opencode = parseOpencodeMcp({
    mcp: {
      plane: { type: "local", command: ["uvx", "plane"], environment: { KEY: "v" } },
      remote: { type: "remote", url: "https://r.dev/mcp", enabled: false },
      servers: { maine: {} },
    },
  });
  assert.deepStrictEqual(opencode[0]?.config?.transport, {
    type: "stdio",
    command: "uvx",
    args: ["plane"],
    env: [{ name: "KEY", value: "v", sensitive: true }],
  });
  assert.isFalse(opencode[1]?.config?.enabled);
  assert.isNull(opencode[2]?.config);
});

it("parses JSON with comments and trailing commas", () => {
  const text = '{\n  // c\n  "a": "http://x//y", /* b */\n  "b": [1, 2,],\n}';
  assert.deepStrictEqual(JSON.parse(stripJsonComments(text)), { a: "http://x//y", b: [1, 2] });
});

it("names servers the way T3 accepts", () => {
  assert.strictEqual(t3McpServerName("Plane"), "plane");
  assert.strictEqual(t3McpServerName("my server.v2"), "my-server-v2");
  assert.strictEqual(t3McpServerName("1password"), "mcp-1password");
});

it("removes one Codex server and its sub-tables, keeping the rest", () => {
  const toml = [
    'model = "x"',
    "",
    "[mcp_servers.plane]",
    'command = "uvx"',
    "",
    "[mcp_servers.plane.env]",
    'KEY = "v"',
    "",
    '[mcp_servers."planet"]',
    'command = "p"',
    "",
    "[profiles.work]",
    'model = "y"',
    "",
  ].join("\n");
  const next = removeCodexMcpServer(toml, "plane");
  assert.notInclude(next, "uvx");
  assert.notInclude(next, "KEY");
  assert.include(next, '[mcp_servers."planet"]');
  assert.include(next, "[profiles.work]");
  assert.include(next, 'model = "x"');
});
