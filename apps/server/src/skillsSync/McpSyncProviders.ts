// @effect-diagnostics nodeBuiltinImport:off -- sha256 for item hashes.
import * as NodeCrypto from "node:crypto";

import {
  McpServerConfig,
  McpServerName,
  type McpServerVariable,
  type SyncPayload,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import { SyncWriteError, type SyncItemProvider } from "./SyncEngine.ts";

const MCP_PREFIX = "mcp:";
const SECRET_PREFIX = "secret:mcp/";

type VariableKind = "env" | "header" | "oauth";

const isMcpServerName = Schema.is(McpServerName);
const encodeConfigJson = Schema.encodeSync(Schema.fromJsonString(McpServerConfig));

const blank = (variable: McpServerVariable): McpServerVariable =>
  variable.sensitive
    ? { name: variable.name, value: "", sensitive: true }
    : {
        name: variable.name,
        value: variable.value,
        sensitive: false,
      };

/** The server as it travels and is compared: no secret values, no local bookkeeping. */
export function portableMcpConfig(config: McpServerConfig): McpServerConfig {
  const transport = config.transport;
  if (transport.type === "stdio") {
    return { enabled: config.enabled, transport: { ...transport, env: transport.env.map(blank) } };
  }
  const { oauth, ...rest } = transport;
  return {
    enabled: config.enabled,
    transport: {
      ...rest,
      headers: transport.headers.map(blank),
      ...(oauth === undefined
        ? {}
        : {
            oauth: {
              clientId: oauth.clientId,
              ...(oauth.clientSecret === undefined
                ? {}
                : {
                    clientSecret: oauth.clientSecret.sensitive
                      ? { value: "", sensitive: true }
                      : { value: oauth.clientSecret.value, sensitive: false },
                  }),
            },
          }),
    },
  };
}

/** A received server, ready to save: blank secrets marked as stored so the local ones stay. */
function keepLocalSecrets(config: McpServerConfig): McpServerConfig {
  const keep = (variable: McpServerVariable): McpServerVariable =>
    variable.sensitive ? { ...variable, value: "", valueRedacted: true } : variable;
  const transport = config.transport;
  if (transport.type === "stdio") {
    return { ...config, transport: { ...transport, env: transport.env.map(keep) } };
  }
  const secret = transport.oauth?.clientSecret;
  return {
    ...config,
    transport: {
      ...transport,
      headers: transport.headers.map(keep),
      ...(transport.oauth === undefined
        ? {}
        : {
            oauth: {
              ...transport.oauth,
              ...(secret === undefined
                ? {}
                : {
                    clientSecret: secret.sensitive
                      ? { ...secret, value: "", valueRedacted: true }
                      : secret,
                  }),
            },
          }),
    },
  };
}

export function mcpItemHash(config: McpServerConfig): string {
  return NodeCrypto.createHash("sha256")
    .update(encodeConfigJson(portableMcpConfig(config)))
    .digest("hex");
}

interface SecretSite {
  readonly server: string;
  readonly kind: VariableKind;
  readonly variable: string;
  readonly value: string;
}

export function secretSites(server: string, config: McpServerConfig): ReadonlyArray<SecretSite> {
  const transport = config.transport;
  const sites: Array<SecretSite> = [];
  const add = (kind: VariableKind, variable: McpServerVariable) => {
    if (variable.sensitive && variable.value.length > 0) {
      sites.push({ server, kind, variable: variable.name, value: variable.value });
    }
  };
  if (transport.type === "stdio") {
    for (const variable of transport.env) add("env", variable);
  } else {
    for (const variable of transport.headers) add("header", variable);
    const secret = transport.oauth?.clientSecret;
    if (secret !== undefined) {
      add("oauth", { name: "clientSecret", value: secret.value, sensitive: secret.sensitive });
    }
  }
  return sites;
}

const secretId = (site: { server: string; kind: VariableKind; variable: string }) =>
  `${SECRET_PREFIX}${encodeURIComponent(site.server)}/${site.kind}/${encodeURIComponent(site.variable)}`;

function parseSecretId(
  id: string,
): { readonly server: string; readonly kind: VariableKind; readonly variable: string } | undefined {
  if (!id.startsWith(SECRET_PREFIX)) return undefined;
  const [server, kind, variable, ...rest] = id.slice(SECRET_PREFIX.length).split("/");
  if (server === undefined || variable === undefined || rest.length > 0) return undefined;
  if (kind !== "env" && kind !== "header" && kind !== "oauth") return undefined;
  try {
    return { server: decodeURIComponent(server), kind, variable: decodeURIComponent(variable) };
  } catch {
    return undefined;
  }
}

/** `config` with one sensitive value typed in and the others kept as stored. */
function withSecret(
  config: McpServerConfig,
  site: { readonly kind: VariableKind; readonly variable: string },
  value: string,
): McpServerConfig | undefined {
  const kept = keepLocalSecrets(config);
  const transport = kept.transport;
  let found = false;
  const set = (variable: McpServerVariable): McpServerVariable => {
    if (variable.name !== site.variable || !variable.sensitive) return variable;
    found = true;
    return { name: variable.name, value, sensitive: true };
  };
  let next: McpServerConfig;
  if (transport.type === "stdio") {
    if (site.kind !== "env") return undefined;
    next = { ...kept, transport: { ...transport, env: transport.env.map(set) } };
  } else if (site.kind === "header") {
    next = { ...kept, transport: { ...transport, headers: transport.headers.map(set) } };
  } else if (site.kind === "oauth" && transport.oauth?.clientSecret?.sensitive) {
    found = true;
    next = {
      ...kept,
      transport: {
        ...transport,
        oauth: { ...transport.oauth, clientSecret: { value, sensitive: true } },
      },
    };
  } else {
    return undefined;
  }
  return found ? next : undefined;
}

export const makeMcpSyncProviders = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const writeError = (itemKind: string) => (cause?: unknown) =>
    new SyncWriteError({ itemKind, cause });

  const servers = settings.getSettings.pipe(
    Effect.map((current) => current.mcpServers),
    Effect.option,
  );

  const mcp: SyncItemProvider = {
    prefix: "mcp",
    secret: false,
    list: servers.pipe(
      Effect.map((option) =>
        option._tag === "None"
          ? undefined
          : Object.entries(option.value).map(([name, config]) => ({
              id: `${MCP_PREFIX}${name}`,
              contentHash: mcpItemHash(config),
            })),
      ),
    ),
    read: (id) =>
      servers.pipe(
        Effect.map((option): SyncPayload | undefined => {
          const config =
            option._tag === "Some" ? option.value[id.slice(MCP_PREFIX.length)] : undefined;
          return config === undefined
            ? undefined
            : { kind: "mcp", config: portableMcpConfig(config) };
        }),
      ),
    write: (id, payload) => {
      const name = id.slice(MCP_PREFIX.length);
      if (!isMcpServerName(name) || payload.kind !== "mcp") return Effect.fail(writeError("mcp")());
      return settings
        .updateSettings({ mcpServers: { [name]: keepLocalSecrets(payload.config) } })
        .pipe(Effect.asVoid, Effect.mapError(writeError("mcp")));
    },
    remove: (id) => {
      const name = id.slice(MCP_PREFIX.length);
      if (!isMcpServerName(name)) return Effect.fail(writeError("mcp")());
      return settings
        .updateSettings({ mcpServers: { [name]: null } })
        .pipe(Effect.asVoid, Effect.mapError(writeError("mcp")));
    },
  };

  /** Sets one stored value on the server it belongs to; `""` clears it. */
  const setSecret = Effect.fn("McpSyncProviders.setSecret")(
    function* (id: string, value: string, required: boolean) {
      const site = parseSecretId(id);
      if (site === undefined || !isMcpServerName(site.server)) {
        return required ? yield* writeError("secret")() : undefined;
      }
      const current = yield* settings.getSettings;
      const config = current.mcpServers[site.server];
      // The server comes first in a batch; without it, a later round tries again.
      const next = config === undefined ? undefined : withSecret(config, site, value);
      if (next === undefined) return required ? yield* writeError("secret")() : undefined;
      yield* settings.updateSettings({ mcpServers: { [site.server]: next } });
    },
    Effect.mapError((cause) =>
      cause._tag === "SyncWriteError" ? cause : writeError("secret")(cause),
    ),
  );
  const writeSecret = (id: string, payload: SyncPayload) =>
    payload.kind === "secret" && payload.value.length > 0
      ? setSecret(id, payload.value, true)
      : Effect.fail(writeError("secret")());
  const removeSecret = (id: string) => setSecret(id, "", false);

  const secret: SyncItemProvider = {
    prefix: "secret",
    secret: true,
    list: servers.pipe(
      Effect.map((option) =>
        option._tag === "None"
          ? undefined
          : Object.entries(option.value).flatMap(([server, config]) =>
              secretSites(server, config).map((site) => ({
                id: secretId(site),
                contentHash: NodeCrypto.createHash("sha256").update(site.value).digest("hex"),
              })),
            ),
      ),
    ),
    read: (id) =>
      servers.pipe(
        Effect.map((option): SyncPayload | undefined => {
          const site = parseSecretId(id);
          if (site === undefined || option._tag === "None") return undefined;
          const config = option.value[site.server];
          const found =
            config === undefined
              ? undefined
              : secretSites(site.server, config).find(
                  (candidate) =>
                    candidate.kind === site.kind && candidate.variable === site.variable,
                );
          return found === undefined ? undefined : { kind: "secret", value: found.value };
        }),
      ),
    write: writeSecret,
    // Clears the value; a server or variable that is gone already took its secret with it.
    remove: removeSecret,
  };

  return [mcp, secret] as const;
});
