import fs from "node:fs";
import path from "node:path";
import type { Tool as PiTool } from "@earendil-works/pi-ai";
import type { ClockAdapter, FetchAdapter } from "../fleet/types.js";
import { sanitizeSlug } from "../tools/path-utils.js";
import {
  buildAuthHeaders,
  createMcpTransportConnection,
  type McpTransportConnection,
  type McpTransportFactory
} from "./mcp-transports.js";
import { BUILTIN_MCP_TEMPLATES, isBuiltInMcpTemplateId } from "./templates.js";
import type {
  McpOAuthExchangeInput,
  McpOAuthExchangeResult,
  McpServerConfig,
  McpServerSecretRecord,
  McpServerSummary,
  McpToolCallResult,
  McpToolDescriptor,
  UpsertMcpServerInput
} from "./types.js";

const MCP_TOOL_PREFIX = "mcp__";

function sanitizeToolSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "tool";
}

export function buildQualifiedMcpToolName(serverId: string, toolName: string): string {
  return `${MCP_TOOL_PREFIX}${sanitizeToolSegment(serverId)}__${sanitizeToolSegment(toolName)}`;
}

export function isQualifiedMcpToolName(toolName: string): boolean {
  return toolName.startsWith(MCP_TOOL_PREFIX);
}

export interface McpManager {
  listServers(): McpServerSummary[];
  listEnabledServers(): McpServerSummary[];
  getServerByIdOrName(idOrName: string): McpServerSummary | undefined;
  upsertServer(input: UpsertMcpServerInput): McpServerSummary;
  toggleTemplate(
    templateId: string,
    enabled: boolean,
    overrides?: Partial<UpsertMcpServerInput>
  ): McpServerSummary;
  deleteServer(serverId: string): boolean;
  exchangeOAuthToken(
    input: McpOAuthExchangeInput,
    signal?: AbortSignal
  ): Promise<McpOAuthExchangeResult>;
  getAllSecretValues(): string[];
  discoverServerTools(serverId: string, signal?: AbortSignal): Promise<McpToolDescriptor[]>;
  searchTools(
    query: string,
    serverId?: string,
    signal?: AbortSignal
  ): Promise<McpToolDescriptor[]>;
  getPiToolsForActiveServers(activeServerIds: string[], signal?: AbortSignal): Promise<PiTool[]>;
  resolveToolDescriptor(qualifiedName: string): McpToolDescriptor | undefined;
  callTool(
    qualifiedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{ result: McpToolCallResult; tool: McpToolDescriptor }>;
  close(): Promise<void>;
}

export function createMcpManager(options: {
  homeDir: string;
  clock: Pick<ClockAdapter, "now">;
  getSanitizedEnv: () => NodeJS.ProcessEnv;
  fetchImpl?: FetchAdapter;
  transportFactory?: McpTransportFactory;
}): McpManager {
  const serversPath = path.join(options.homeDir, "mcp-servers.json");
  const secretsPath = path.join(options.homeDir, "mcp-secrets.json");
  const fetchFn: FetchAdapter = options.fetchImpl ?? fetch;
  const transportFactory: McpTransportFactory =
    options.transportFactory ?? createMcpTransportConnection;

  const connections = new Map<string, McpTransportConnection>();
  const toolCacheByServer = new Map<string, McpToolDescriptor[]>();
  const toolByQualifiedName = new Map<string, McpToolDescriptor>();

  function readSecretsMap(): Record<string, McpServerSecretRecord> {
    if (!fs.existsSync(secretsPath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(secretsPath, "utf8")) as Record<
        string,
        McpServerSecretRecord
      >;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeSecretsMap(map: Record<string, McpServerSecretRecord>): void {
    fs.writeFileSync(secretsPath, JSON.stringify(map, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600
    });
  }

  function readStoredServers(): McpServerConfig[] {
    if (!fs.existsSync(serversPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(serversPath, "utf8")) as {
        servers?: McpServerConfig[];
      };
      return Array.isArray(parsed.servers) ? parsed.servers : [];
    } catch {
      return [];
    }
  }

  function writeStoredServers(servers: McpServerConfig[]): void {
    // Strip ALL secret fields (including raw custom HTTP headers and OAuth client secrets) before persisting mcp-servers.json
    const sanitized = servers.map((s) => {
      const headerNames = Array.from(
        new Set([
          ...(s.headerNames ?? []),
          ...Object.keys(s.headers ?? {})
        ])
      ).sort((a, b) => a.localeCompare(b));
      const copy: McpServerConfig = {
        id: s.id,
        name: s.name,
        description: s.description,
        transport: s.transport,
        enabled: Boolean(s.enabled),
        ...(s.isBuiltInTemplate ? { isBuiltInTemplate: true } : {}),
        ...(s.templateId ? { templateId: s.templateId } : {}),
        ...(s.command ? { command: s.command } : {}),
        ...(s.args ? { args: s.args } : {}),
        ...(s.cwd ? { cwd: s.cwd } : {}),
        ...(s.url ? { url: s.url } : {}),
        ...(headerNames.length > 0 ? { headerNames } : {}),
        ...(s.auth
          ? {
              auth: {
                type: s.auth.type,
                ...(s.auth.tokenEnv ? { tokenEnv: s.auth.tokenEnv } : {}),
                ...(s.auth.oauth
                  ? {
                      oauth: {
                        ...(s.auth.oauth.clientId ? { clientId: s.auth.oauth.clientId } : {}),
                        ...(s.auth.oauth.tokenUrl ? { tokenUrl: s.auth.oauth.tokenUrl } : {}),
                        ...(s.auth.oauth.authUrl ? { authUrl: s.auth.oauth.authUrl } : {}),
                        ...(s.auth.oauth.redirectUri
                          ? { redirectUri: s.auth.oauth.redirectUri }
                          : {}),
                        ...(s.auth.oauth.scopes ? { scopes: s.auth.oauth.scopes } : {})
                      }
                    }
                  : {})
              }
            }
          : { auth: { type: "none" } }),
        createdAt: s.createdAt ?? options.clock.now(),
        updatedAt: s.updatedAt ?? options.clock.now()
      };
      return copy;
    });
    fs.writeFileSync(serversPath, JSON.stringify({ servers: sanitized }, null, 2) + "\n", "utf8");
  }

  function loadMergedServers(): McpServerConfig[] {
    const stored = readStoredServers();
    const byId = new Map<string, McpServerConfig>();

    for (const tpl of BUILTIN_MCP_TEMPLATES) {
      byId.set(tpl.id, {
        ...tpl,
        args: tpl.args ? [...tpl.args] : undefined,
        createdAt: 0,
        updatedAt: 0
      });
    }

    for (const item of stored) {
      const base = byId.get(item.id);
      if (base) {
        byId.set(item.id, {
          ...base,
          ...item,
          isBuiltInTemplate: true,
          templateId: base.templateId
        });
      } else {
        byId.set(item.id, item);
      }
    }

    return Array.from(byId.values());
  }

  function toSummary(
    cfg: McpServerConfig,
    secretsMap: Record<string, McpServerSecretRecord>
  ): McpServerSummary {
    const secret = secretsMap[cfg.id];
    const envKeys = Object.keys(secret?.env ?? {}).sort((a, b) => a.localeCompare(b));
    const headerNames = Array.from(
      new Set([
        ...(cfg.headerNames ?? []),
        ...Object.keys(secret?.headers ?? {}),
        ...Object.keys(cfg.headers ?? {})
      ])
    ).sort((a, b) => a.localeCompare(b));
    const hasAuthToken = Boolean(
      secret?.bearerToken ||
        secret?.oauthAccessToken ||
        (cfg.auth?.tokenEnv && process.env[cfg.auth.tokenEnv])
    );

    return {
      id: cfg.id,
      name: cfg.name,
      description: cfg.description,
      transport: cfg.transport,
      enabled: Boolean(cfg.enabled),
      isBuiltInTemplate: Boolean(cfg.isBuiltInTemplate),
      ...(cfg.templateId ? { templateId: cfg.templateId } : {}),
      ...(cfg.command ? { command: cfg.command } : {}),
      ...(cfg.args ? { args: [...cfg.args] } : {}),
      ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
      ...(cfg.url ? { url: cfg.url } : {}),
      headerNames,
      hasCustomHeaders: headerNames.length > 0,
      authType: cfg.auth?.type ?? "none",
      ...(cfg.auth?.oauth?.clientId ? { oauthClientId: cfg.auth.oauth.clientId } : {}),
      ...(cfg.auth?.oauth?.tokenUrl ? { oauthTokenUrl: cfg.auth.oauth.tokenUrl } : {}),
      ...(cfg.auth?.oauth?.authUrl ? { oauthAuthUrl: cfg.auth.oauth.authUrl } : {}),
      ...(cfg.auth?.oauth?.redirectUri ? { oauthRedirectUri: cfg.auth.oauth.redirectUri } : {}),
      ...(cfg.auth?.oauth?.scopes ? { oauthScopes: [...cfg.auth.oauth.scopes] } : {}),
      ...(cfg.auth?.tokenEnv ? { tokenEnv: cfg.auth.tokenEnv } : {}),
      envKeys,
      hasSecretEnv: envKeys.length > 0,
      hasAuthToken,
      hasRefreshToken: Boolean(secret?.oauthRefreshToken),
      createdAt: cfg.createdAt ?? 0,
      updatedAt: cfg.updatedAt ?? 0
    };
  }

  async function resetServerConnection(serverId: string): Promise<void> {
    const existing = connections.get(serverId);
    connections.delete(serverId);
    toolCacheByServer.delete(serverId);
    for (const [qName, desc] of toolByQualifiedName) {
      if (desc.serverId === serverId) {
        toolByQualifiedName.delete(qName);
      }
    }
    if (existing) {
      await existing.close().catch(() => {});
    }
  }

  function listServers(): McpServerSummary[] {
    const secrets = readSecretsMap();
    return loadMergedServers().map((s) => toSummary(s, secrets));
  }

  function listEnabledServers(): McpServerSummary[] {
    return listServers().filter((s) => s.enabled);
  }

  function getServerByIdOrName(idOrName: string): McpServerSummary | undefined {
    const needle = idOrName.trim();
    if (!needle) return undefined;
    const all = listServers();
    return (
      all.find((s) => s.id === needle || s.name === needle) ??
      all.find(
        (s) =>
          s.id.toLowerCase() === needle.toLowerCase() ||
          s.name.toLowerCase() === needle.toLowerCase()
      )
    );
  }

  function upsertServer(input: UpsertMcpServerInput): McpServerSummary {
    const name = input.name?.trim();
    if (!name) {
      throw new Error("MCP Server name is required");
    }
    const id = input.id?.trim() ? sanitizeSlug(input.id.trim()) : sanitizeSlug(name);
    if (!id) {
      throw new Error("Valid MCP Server ID is required");
    }

    if (input.transport === "stdio" && !input.command?.trim()) {
      throw new Error("stdio MCP Server requires a command");
    }
    if (
      (input.transport === "streamable-http" || input.transport === "sse") &&
      !input.url?.trim()
    ) {
      throw new Error(`${input.transport} MCP Server requires a URL`);
    }

    const now = options.clock.now();
    const merged = loadMergedServers();
    const existing = merged.find((s) => s.id === id);
    const isTemplate = isBuiltInMcpTemplateId(id);

    // Persist host-only secrets (including custom HTTP header values and OAuth secrets) separately in mcp-secrets.json
    const secretsMap = readSecretsMap();
    const prevSecret: McpServerSecretRecord = secretsMap[id] ?? {};
    const nextSecret: McpServerSecretRecord = {
      ...(prevSecret.env ? { env: { ...prevSecret.env } } : {}),
      ...(prevSecret.headers ? { headers: { ...prevSecret.headers } } : {}),
      ...(prevSecret.bearerToken ? { bearerToken: prevSecret.bearerToken } : {}),
      ...(prevSecret.oauthClientSecret ? { oauthClientSecret: prevSecret.oauthClientSecret } : {}),
      ...(prevSecret.oauthAccessToken ? { oauthAccessToken: prevSecret.oauthAccessToken } : {}),
      ...(prevSecret.oauthRefreshToken ? { oauthRefreshToken: prevSecret.oauthRefreshToken } : {}),
      ...(prevSecret.oauthExpiresAt !== undefined
        ? { oauthExpiresAt: prevSecret.oauthExpiresAt }
        : {})
    };

    if (input.headers !== undefined) {
      const cleanedHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(input.headers)) {
        const hk = k.trim();
        const hv = String(v ?? "").trim();
        if (hk && hv) cleanedHeaders[hk] = hv;
      }
      if (Object.keys(cleanedHeaders).length > 0) {
        nextSecret.headers = cleanedHeaders;
      } else {
        delete nextSecret.headers;
      }
    } else if (existing?.headers && !nextSecret.headers) {
      // Migrate any legacy plain headers from existing config into mcp-secrets.json
      nextSecret.headers = { ...existing.headers };
    }

    if (input.env) {
      nextSecret.env = { ...(nextSecret.env ?? {}), ...input.env };
      for (const [k, v] of Object.entries(nextSecret.env)) {
        if (!v) delete nextSecret.env[k];
      }
      if (Object.keys(nextSecret.env).length === 0) {
        delete nextSecret.env;
      }
    }
    if (input.auth?.token) {
      nextSecret.bearerToken = input.auth.token;
    }
    const oauthClientSecret = input.auth?.oauth?.clientSecret ?? input.auth?.clientSecret;
    if (oauthClientSecret) {
      nextSecret.oauthClientSecret = oauthClientSecret;
    }
    const oauthAccess = input.auth?.oauth?.accessToken ?? input.auth?.accessToken;
    if (oauthAccess) {
      nextSecret.oauthAccessToken = oauthAccess;
    }
    const oauthRefresh = input.auth?.oauth?.refreshToken ?? input.auth?.refreshToken;
    if (oauthRefresh) {
      nextSecret.oauthRefreshToken = oauthRefresh;
    }
    const oauthExpiresAt = input.auth?.oauth?.expiresAt ?? input.auth?.expiresAt;
    if (typeof oauthExpiresAt === "number" && Number.isFinite(oauthExpiresAt)) {
      nextSecret.oauthExpiresAt = oauthExpiresAt;
    }
    if (input.auth?.type === "none") {
      delete nextSecret.bearerToken;
      delete nextSecret.oauthClientSecret;
      delete nextSecret.oauthAccessToken;
      delete nextSecret.oauthRefreshToken;
      delete nextSecret.oauthExpiresAt;
    }

    const headerNames = Object.keys(nextSecret.headers ?? {}).sort((a, b) => a.localeCompare(b));

    const nextConfig: McpServerConfig = {
      id,
      name,
      description:
        input.description?.trim() ||
        existing?.description ||
        `External MCP server (${input.transport})`,
      transport: input.transport,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
      ...(isTemplate ? { isBuiltInTemplate: true, templateId: id } : {}),
      ...(input.command !== undefined
        ? { command: input.command.trim() || undefined }
        : existing?.command
          ? { command: existing.command }
          : {}),
      ...(input.args !== undefined
        ? { args: input.args }
        : existing?.args
          ? { args: existing.args }
          : {}),
      ...(input.cwd !== undefined
        ? { cwd: input.cwd.trim() || undefined }
        : existing?.cwd
          ? { cwd: existing.cwd }
          : {}),
      ...(input.url !== undefined
        ? { url: input.url.trim() || undefined }
        : existing?.url
          ? { url: existing.url }
          : {}),
      ...(headerNames.length > 0 ? { headerNames } : {}),
      auth: input.auth
        ? {
            type: input.auth.type,
            ...(input.auth.tokenEnv ? { tokenEnv: input.auth.tokenEnv.trim() } : {}),
            ...(input.auth.oauth ||
            input.auth.clientId ||
            input.auth.tokenUrl ||
            input.auth.authUrl ||
            input.auth.redirectUri ||
            input.auth.scopes
              ? {
                  oauth: {
                    ...(input.auth.oauth?.clientId ?? input.auth.clientId
                      ? { clientId: (input.auth.oauth?.clientId ?? input.auth.clientId)!.trim() }
                      : {}),
                    ...(input.auth.oauth?.tokenUrl ?? input.auth.tokenUrl
                      ? { tokenUrl: (input.auth.oauth?.tokenUrl ?? input.auth.tokenUrl)!.trim() }
                      : {}),
                    ...(input.auth.oauth?.authUrl ?? input.auth.authUrl
                      ? { authUrl: (input.auth.oauth?.authUrl ?? input.auth.authUrl)!.trim() }
                      : {}),
                    ...(input.auth.oauth?.redirectUri ?? input.auth.redirectUri
                      ? {
                          redirectUri: (
                            input.auth.oauth?.redirectUri ?? input.auth.redirectUri
                          )!.trim()
                        }
                      : {}),
                    ...(input.auth.oauth?.scopes ?? input.auth.scopes
                      ? { scopes: input.auth.oauth?.scopes ?? input.auth.scopes }
                      : {})
                  }
                }
              : {})
          }
        : (existing?.auth ?? { type: "none" }),
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };

    if (
      nextSecret.env ||
      nextSecret.headers ||
      nextSecret.bearerToken ||
      nextSecret.oauthClientSecret ||
      nextSecret.oauthAccessToken ||
      nextSecret.oauthRefreshToken ||
      nextSecret.oauthExpiresAt !== undefined
    ) {
      secretsMap[id] = nextSecret;
    } else {
      delete secretsMap[id];
    }
    writeSecretsMap(secretsMap);

    const stored = readStoredServers().filter((s) => s.id !== id);
    stored.push(nextConfig);
    writeStoredServers(stored);

    void resetServerConnection(id);
    return toSummary(nextConfig, secretsMap);
  }

  function toggleTemplate(
    templateId: string,
    enabled: boolean,
    overrides?: Partial<UpsertMcpServerInput>
  ): McpServerSummary {
    if (!isBuiltInMcpTemplateId(templateId)) {
      throw new Error(`Unknown built-in MCP template: ${templateId}`);
    }
    const existing = loadMergedServers().find((s) => s.id === templateId)!;
    return upsertServer({
      id: existing.id,
      name: overrides?.name ?? existing.name,
      description: overrides?.description ?? existing.description,
      transport: overrides?.transport ?? existing.transport,
      enabled,
      command: overrides?.command ?? existing.command,
      args: overrides?.args ?? existing.args,
      cwd: overrides?.cwd ?? existing.cwd,
      url: overrides?.url ?? existing.url,
      headers: overrides?.headers,
      env: overrides?.env,
      auth: overrides?.auth ?? existing.auth
    });
  }

  function deleteServer(serverId: string): boolean {
    if (isBuiltInMcpTemplateId(serverId)) {
      toggleTemplate(serverId, false);
      return true;
    }
    const stored = readStoredServers();
    const filtered = stored.filter((s) => s.id !== serverId);
    if (filtered.length === stored.length) return false;
    writeStoredServers(filtered);

    const secretsMap = readSecretsMap();
    if (secretsMap[serverId]) {
      delete secretsMap[serverId];
      writeSecretsMap(secretsMap);
    }

    void resetServerConnection(serverId);
    return true;
  }

  async function performOAuthTokenFetch(params: {
    server: McpServerConfig;
    grantType: "authorization_code" | "client_credentials" | "refresh_token";
    code?: string;
    redirectUri?: string;
    clientId?: string;
    clientSecret?: string;
    tokenUrl?: string;
    scopes?: string[];
    signal?: AbortSignal;
  }): Promise<{ secret: McpServerSecretRecord; expiresAt?: number }> {
    const secretsMap = readSecretsMap();
    const prevSecret: McpServerSecretRecord = secretsMap[params.server.id] ?? {};
    const tokenUrl =
      params.tokenUrl?.trim() || params.server.auth?.oauth?.tokenUrl?.trim();
    if (!tokenUrl) {
      throw new Error(
        `MCP Server '${params.server.name}' has no OAuth tokenUrl configured.`
      );
    }

    const clientId =
      params.clientId?.trim() || params.server.auth?.oauth?.clientId?.trim();
    const clientSecret =
      params.clientSecret?.trim() || prevSecret.oauthClientSecret;
    const redirectUri =
      params.redirectUri?.trim() || params.server.auth?.oauth?.redirectUri?.trim();
    const scopes = params.scopes ?? params.server.auth?.oauth?.scopes;

    const form = new URLSearchParams();
    form.set("grant_type", params.grantType);
    if (clientId) form.set("client_id", clientId);
    if (clientSecret) form.set("client_secret", clientSecret);
    if (scopes && scopes.length > 0) {
      form.set("scope", scopes.join(" "));
    }

    if (params.grantType === "authorization_code") {
      if (!params.code?.trim()) {
        throw new Error("OAuth authorization_code exchange requires a 'code'.");
      }
      form.set("code", params.code.trim());
      if (redirectUri) form.set("redirect_uri", redirectUri);
    } else if (params.grantType === "refresh_token") {
      const refreshToken = prevSecret.oauthRefreshToken;
      if (!refreshToken) {
        throw new Error(
          `MCP Server '${params.server.name}' has no stored OAuth refresh_token.`
        );
      }
      form.set("refresh_token", refreshToken);
    }

    const res = await fetchFn(tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json"
      },
      body: form.toString(),
      signal: params.signal
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `MCP OAuth token exchange (${params.grantType}) failed on '${params.server.id}' (HTTP ${res.status}): ${errText.slice(0, 180)}`
      );
    }

    const payload = (await res.json()) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
    };
    if (typeof payload.access_token !== "string" || !payload.access_token.trim()) {
      throw new Error(
        `MCP OAuth token endpoint for '${params.server.id}' did not return a valid access_token.`
      );
    }

    const expiresAt =
      typeof payload.expires_in === "number" &&
      Number.isFinite(payload.expires_in) &&
      payload.expires_in > 0
        ? options.clock.now() + Math.round(payload.expires_in * 1000)
        : undefined;

    const updatedSecret: McpServerSecretRecord = {
      ...prevSecret,
      ...(clientSecret ? { oauthClientSecret: clientSecret } : {}),
      oauthAccessToken: payload.access_token.trim(),
      ...(typeof payload.refresh_token === "string" && payload.refresh_token.trim()
        ? { oauthRefreshToken: payload.refresh_token.trim() }
        : prevSecret.oauthRefreshToken
          ? { oauthRefreshToken: prevSecret.oauthRefreshToken }
          : {}),
      ...(expiresAt !== undefined ? { oauthExpiresAt: expiresAt } : {})
    };
    secretsMap[params.server.id] = updatedSecret;
    writeSecretsMap(secretsMap);

    return { secret: updatedSecret, expiresAt };
  }

  async function exchangeOAuthToken(
    input: McpOAuthExchangeInput,
    signal?: AbortSignal
  ): Promise<McpOAuthExchangeResult> {
    const all = loadMergedServers();
    const server = all.find(
      (s) =>
        s.id === input.serverId ||
        s.name === input.serverId ||
        s.id.toLowerCase() === input.serverId.toLowerCase()
    );
    if (!server) {
      throw new Error(`MCP Server not found: ${input.serverId}`);
    }

    // Persist any updated OAuth metadata (clientId, tokenUrl, redirectUri, scopes) without secrets in mcp-servers.json
    if (
      server.auth?.type !== "oauth" ||
      input.clientId ||
      input.tokenUrl ||
      input.redirectUri ||
      input.scopes ||
      input.clientSecret
    ) {
      upsertServer({
        id: server.id,
        name: server.name,
        description: server.description,
        transport: server.transport,
        enabled: server.enabled,
        command: server.command,
        args: server.args,
        cwd: server.cwd,
        url: server.url,
        auth: {
          type: "oauth",
          clientId: input.clientId ?? server.auth?.oauth?.clientId,
          clientSecret: input.clientSecret,
          tokenUrl: input.tokenUrl ?? server.auth?.oauth?.tokenUrl,
          authUrl: server.auth?.oauth?.authUrl,
          redirectUri: input.redirectUri ?? server.auth?.oauth?.redirectUri,
          scopes: input.scopes ?? server.auth?.oauth?.scopes
        }
      });
    }

    const refreshedServer = loadMergedServers().find((s) => s.id === server.id)!;
    const secretsBefore = readSecretsMap()[server.id];
    const grantType =
      input.grantType ??
      (input.code?.trim()
        ? "authorization_code"
        : secretsBefore?.oauthRefreshToken
          ? "refresh_token"
          : "client_credentials");

    const { expiresAt } = await performOAuthTokenFetch({
      server: refreshedServer,
      grantType,
      code: input.code,
      redirectUri: input.redirectUri,
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      tokenUrl: input.tokenUrl,
      scopes: input.scopes,
      signal
    });

    await resetServerConnection(server.id);
    const latestSecrets = readSecretsMap();
    return {
      server: toSummary(refreshedServer, latestSecrets),
      ...(expiresAt !== undefined ? { expiresAt } : {})
    };
  }

  async function resolveLiveHeadersForServer(
    serverId: string,
    opts?: { forceRefresh?: boolean; signal?: AbortSignal }
  ): Promise<Record<string, string>> {
    const server = loadMergedServers().find((s) => s.id === serverId);
    if (!server) return {};
    let secret = readSecretsMap()[serverId];

    if (server.auth?.type === "oauth" && server.auth.oauth?.tokenUrl) {
      const isExpired =
        typeof secret?.oauthExpiresAt === "number" &&
        options.clock.now() >= secret.oauthExpiresAt - 5_000;
      const missingAccess = !secret?.oauthAccessToken;
      const wantsRefresh = Boolean(opts?.forceRefresh || isExpired || missingAccess);

      if (wantsRefresh) {
        if (secret?.oauthRefreshToken) {
          const refreshed = await performOAuthTokenFetch({
            server,
            grantType: "refresh_token",
            signal: opts?.signal
          });
          secret = refreshed.secret;
        } else if (
          missingAccess &&
          (server.auth.oauth.clientId || secret?.oauthClientSecret)
        ) {
          const acquired = await performOAuthTokenFetch({
            server,
            grantType: "client_credentials",
            signal: opts?.signal
          });
          secret = acquired.secret;
        }
      }
    }

    return buildAuthHeaders(server, secret);
  }

  function getAllSecretValues(): string[] {
    const secretsMap = readSecretsMap();
    const values: string[] = [];
    for (const rec of Object.values(secretsMap)) {
      if (rec.bearerToken && rec.bearerToken.length >= 4) values.push(rec.bearerToken);
      if (rec.oauthClientSecret && rec.oauthClientSecret.length >= 4) {
        values.push(rec.oauthClientSecret);
      }
      if (rec.oauthAccessToken && rec.oauthAccessToken.length >= 4) {
        values.push(rec.oauthAccessToken);
      }
      if (rec.oauthRefreshToken && rec.oauthRefreshToken.length >= 4) {
        values.push(rec.oauthRefreshToken);
      }
      if (rec.env) {
        for (const v of Object.values(rec.env)) {
          if (typeof v === "string" && v.length >= 4) {
            values.push(v);
          }
        }
      }
      if (rec.headers) {
        for (const v of Object.values(rec.headers)) {
          if (typeof v === "string" && v.length >= 4) {
            values.push(v);
          }
        }
      }
    }

    for (const srv of loadMergedServers()) {
      if (srv.headers) {
        for (const v of Object.values(srv.headers)) {
          if (typeof v === "string" && v.length >= 4) {
            values.push(v);
          }
        }
      }
      const tokenEnvName = srv.auth?.tokenEnv?.trim();
      if (tokenEnvName) {
        const resolvedEnvToken = process.env[tokenEnvName];
        if (typeof resolvedEnvToken === "string" && resolvedEnvToken.length >= 4) {
          values.push(resolvedEnvToken);
        }
      }
    }
    return values;
  }

  function getOrCreateConnection(server: McpServerConfig): McpTransportConnection {
    const existing = connections.get(server.id);
    if (existing) return existing;
    const secrets = readSecretsMap()[server.id];
    const conn = transportFactory({
      server,
      secrets,
      baseEnv: options.getSanitizedEnv(),
      fetchImpl: fetchFn,
      resolveHeaders: (opts) => resolveLiveHeadersForServer(server.id, opts)
    });
    connections.set(server.id, conn);
    return conn;
  }

  async function discoverServerTools(
    serverId: string,
    signal?: AbortSignal
  ): Promise<McpToolDescriptor[]> {
    const server = loadMergedServers().find(
      (s) =>
        s.id === serverId ||
        s.name === serverId ||
        s.id.toLowerCase() === serverId.toLowerCase() ||
        s.name.toLowerCase() === serverId.toLowerCase()
    );
    if (!server) {
      throw new Error(`MCP Server not found: ${serverId}`);
    }

    const cached = toolCacheByServer.get(server.id);
    if (cached) return cached;

    const conn = getOrCreateConnection(server);
    const rawTools = await conn.listTools(signal);
    const descriptors: McpToolDescriptor[] = rawTools.map((rt) => {
      const qualifiedName = buildQualifiedMcpToolName(server.id, rt.name);
      const desc: McpToolDescriptor = {
        serverId: server.id,
        serverName: server.name,
        toolName: rt.name,
        qualifiedName,
        description: rt.description ?? `MCP tool '${rt.name}' from ${server.name}`,
        inputSchema:
          rt.inputSchema && typeof rt.inputSchema === "object"
            ? rt.inputSchema
            : { type: "object", properties: {} },
        ...(rt.annotations ? { annotations: rt.annotations } : {})
      };
      toolByQualifiedName.set(qualifiedName, desc);
      return desc;
    });

    toolCacheByServer.set(server.id, descriptors);
    return descriptors;
  }

  async function searchTools(
    query: string,
    serverId?: string,
    signal?: AbortSignal
  ): Promise<McpToolDescriptor[]> {
    const enabled = loadMergedServers().filter((s) => s.enabled);
    const targets = serverId?.trim()
      ? enabled.filter(
          (s) =>
            s.id.toLowerCase() === serverId.trim().toLowerCase() ||
            s.name.toLowerCase() === serverId.trim().toLowerCase()
        )
      : enabled;

    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);

    const matches: McpToolDescriptor[] = [];
    for (const srv of targets) {
      let tools: McpToolDescriptor[];
      try {
        tools = await discoverServerTools(srv.id, signal);
      } catch {
        continue;
      }
      for (const tool of tools) {
        if (tokens.length === 0) {
          matches.push(tool);
          continue;
        }
        const haystack =
          `${srv.id} ${srv.name} ${srv.description} ${tool.toolName} ${tool.description}`.toLowerCase();
        if (tokens.some((tok) => haystack.includes(tok))) {
          matches.push(tool);
        }
      }
    }
    return matches;
  }

  async function getPiToolsForActiveServers(
    activeServerIds: string[],
    signal?: AbortSignal
  ): Promise<PiTool[]> {
    const out: PiTool[] = [];
    const seenQualified = new Set<string>();
    const enabledIds = new Set(loadMergedServers().filter((s) => s.enabled).map((s) => s.id));

    for (const rawId of activeServerIds) {
      const server = loadMergedServers().find((s) => s.id === rawId || s.name === rawId);
      if (!server || !enabledIds.has(server.id)) continue;
      let tools: McpToolDescriptor[];
      try {
        tools = await discoverServerTools(server.id, signal);
      } catch {
        continue;
      }
      for (const t of tools) {
        if (seenQualified.has(t.qualifiedName)) continue;
        seenQualified.add(t.qualifiedName);
        out.push({
          name: t.qualifiedName,
          description: `[MCP: ${t.serverName}] ${t.description}`,
          parameters: t.inputSchema as PiTool["parameters"]
        });
      }
    }
    return out;
  }

  function resolveToolDescriptor(qualifiedName: string): McpToolDescriptor | undefined {
    return toolByQualifiedName.get(qualifiedName);
  }

  async function callTool(
    qualifiedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{ result: McpToolCallResult; tool: McpToolDescriptor }> {
    let tool = toolByQualifiedName.get(qualifiedName);
    if (!tool) {
      const withoutPrefix = qualifiedName.slice(MCP_TOOL_PREFIX.length);
      const splitIdx = withoutPrefix.indexOf("__");
      if (splitIdx > 0) {
        const candidateServerId = withoutPrefix.slice(0, splitIdx);
        const srv = loadMergedServers().find(
          (s) => sanitizeToolSegment(s.id) === candidateServerId
        );
        if (srv) {
          await discoverServerTools(srv.id, signal);
          tool = toolByQualifiedName.get(qualifiedName);
        }
      }
    }
    if (!tool) {
      throw new Error(`MCP tool not found or server not activated: ${qualifiedName}`);
    }

    const server = loadMergedServers().find((s) => s.id === tool!.serverId);
    if (!server) {
      throw new Error(`MCP server '${tool.serverId}' is no longer registered`);
    }
    const conn = getOrCreateConnection(server);
    const result = await conn.callTool(tool.toolName, args, signal);
    return { result, tool };
  }

  async function close(): Promise<void> {
    const toClose = Array.from(connections.values());
    connections.clear();
    toolCacheByServer.clear();
    toolByQualifiedName.clear();
    await Promise.all(toClose.map((c) => c.close().catch(() => {})));
  }

  return {
    listServers,
    listEnabledServers,
    getServerByIdOrName,
    upsertServer,
    toggleTemplate,
    deleteServer,
    exchangeOAuthToken,
    getAllSecretValues,
    discoverServerTools,
    searchTools,
    getPiToolsForActiveServers,
    resolveToolDescriptor,
    callTool,
    close
  };
}
