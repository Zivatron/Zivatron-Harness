import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type { FetchAdapter } from "../fleet/types.js";
import type {
  McpServerConfig,
  McpServerSecretRecord,
  McpToolAnnotations,
  McpToolCallResult
} from "./types.js";

export interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpTransportConnection {
  listTools(signal?: AbortSignal): Promise<RawMcpTool[]>;
  callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<McpToolCallResult>;
  close(): Promise<void>;
}

export type McpResolveHeadersFn = (opts?: {
  forceRefresh?: boolean;
  signal?: AbortSignal;
}) => Promise<Record<string, string>>;

export interface CreateMcpTransportParams {
  server: McpServerConfig;
  secrets?: McpServerSecretRecord;
  baseEnv: NodeJS.ProcessEnv;
  fetchImpl: FetchAdapter;
  timeoutMs?: number;
  resolveHeaders?: McpResolveHeadersFn;
  platform?: NodeJS.Platform;
  spawnImpl?: typeof spawn;
}

export type McpTransportFactory = (params: CreateMcpTransportParams) => McpTransportConnection;

const MCP_PROTOCOL_VERSION = "2024-11-05";

function formatMcpContentResult(result: unknown): McpToolCallResult {
  if (!result || typeof result !== "object") {
    return { text: String(result ?? ""), isError: false };
  }
  const obj = result as {
    content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
    isError?: boolean;
  };
  const isError = Boolean(obj.isError);
  if (Array.isArray(obj.content)) {
    const parts = obj.content.map((item) => {
      if (item.type === "text" && typeof item.text === "string") {
        return item.text;
      }
      if (item.type === "image" && item.mimeType) {
        return `[MCP Image content: ${item.mimeType}]`;
      }
      return JSON.stringify(item);
    });
    return { text: parts.join("\n"), isError };
  }
  return { text: JSON.stringify(result, null, 2), isError };
}

export function resolveBearerToken(
  server: McpServerConfig,
  secrets: McpServerSecretRecord | undefined
): string | undefined {
  if (secrets?.oauthAccessToken) return secrets.oauthAccessToken;
  if (secrets?.bearerToken) return secrets.bearerToken;
  const envVarName = server.auth?.tokenEnv?.trim();
  if (envVarName && process.env[envVarName]) {
    return process.env[envVarName];
  }
  return undefined;
}

export function buildAuthHeaders(
  server: McpServerConfig,
  secrets: McpServerSecretRecord | undefined
): Record<string, string> {
  const headers: Record<string, string> = {
    ...(server.headers ?? {}),
    ...(secrets?.headers ?? {})
  };
  const token = resolveBearerToken(server, secrets);
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

const WIN32_PACKAGE_RUNNER_SHIMS = new Set<string>([
  "npx",
  "npm",
  "pnpm",
  "pnpx",
  "yarn",
  "yarnpkg",
  "corepack",
  "uvx",
  "bunx"
]);

function quoteWin32CmdToken(token: string): string {
  const escapedPercent = token.replace(/%/g, "%%");
  if (escapedPercent.length === 0) {
    return '""';
  }
  if (!/[\s"&|<>()^!]/.test(escapedPercent)) {
    return escapedPercent;
  }
  const escapedQuotes = escapedPercent
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1");
  return `"${escapedQuotes}"`;
}

export function resolveMcpStdioSpawnSpec(
  rawCommand: string,
  rawArgs: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
} {
  const trimmed = rawCommand.trim();
  if (platform !== "win32") {
    return { command: trimmed, args: rawArgs };
  }

  const baseLower = path.win32.basename(trimmed).toLowerCase();
  const isCmdOrBat = /\.(cmd|bat)$/i.test(baseLower);
  const isExeOrCom = /\.(exe|com)$/i.test(baseLower);
  const bareStem = baseLower.replace(/\.(cmd|bat)$/i, "");
  const needsCmdWrapper =
    isCmdOrBat || (!isExeOrCom && WIN32_PACKAGE_RUNNER_SHIMS.has(bareStem));

  if (!needsCmdWrapper) {
    return { command: trimmed, args: rawArgs };
  }

  const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
  const innerLine = [trimmed, ...rawArgs].map(quoteWin32CmdToken).join(" ");
  return {
    command: comspec,
    args: ["/d", "/s", "/c", `"${innerLine}"`],
    windowsVerbatimArguments: true
  };
}

function createStdioMcpTransport(params: {
  server: McpServerConfig;
  secrets?: McpServerSecretRecord;
  baseEnv: NodeJS.ProcessEnv;
  timeoutMs: number;
  platform?: NodeJS.Platform;
  spawnImpl?: typeof spawn;
}): McpTransportConnection {
  const { server, secrets, baseEnv, timeoutMs } = params;
  const effectivePlatform = params.platform ?? process.platform;
  const spawnFn = params.spawnImpl ?? spawn;
  if (!server.command?.trim()) {
    throw new Error(`MCP stdio server '${server.id}' requires a command`);
  }

  let child: ChildProcessWithoutNullStreams | null = null;
  let initialized = false;
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  let rl: readline.Interface | null = null;

  function rejectAll(reason: string): void {
    for (const [, entry] of pending) {
      entry.reject(new Error(reason));
    }
    pending.clear();
  }

  function ensureProcess(): ChildProcessWithoutNullStreams {
    if (child && !child.killed && child.exitCode === null) {
      return child;
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...(secrets?.env ?? {})
    };
    const bearer = resolveBearerToken(server, secrets);
    if (bearer && !childEnv.MCP_AUTH_TOKEN) {
      childEnv.MCP_AUTH_TOKEN = bearer;
    }

    const spawnSpec = resolveMcpStdioSpawnSpec(
      server.command!,
      server.args ?? [],
      effectivePlatform,
      childEnv
    );
    child = spawnFn(spawnSpec.command, spawnSpec.args, {
      cwd: server.cwd || undefined,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
    });
    initialized = false;

    rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity
    });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: {
        id?: number;
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message ?? `MCP error ${msg.error.code ?? ""}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    child.on("error", (err) => {
      rejectAll(`MCP stdio process '${server.id}' error: ${err.message}`);
    });
    child.on("exit", (code) => {
      initialized = false;
      rejectAll(`MCP stdio process '${server.id}' exited with code ${code ?? "null"}`);
    });

    return child;
  }

  async function sendRpc(
    method: string,
    rpcParams?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw new Error("MCP request aborted");
    }
    const proc = ensureProcess();
    const id = nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(rpcParams !== undefined ? { params: rpcParams } : {})
    });

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) {
          reject(new Error(`MCP stdio request '${method}' timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      const onAbort = () => {
        clearTimeout(timer);
        if (pending.delete(id)) {
          reject(new Error("MCP request aborted"));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        }
      });

      proc.stdin.write(payload + "\n", (err) => {
        if (err && pending.delete(id)) {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        }
      });
    });
  }

  async function ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (initialized && child && !child.killed && child.exitCode === null) return;
    await sendRpc(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "zivatron-harness", version: "0.1.0" }
      },
      signal
    );
    const proc = ensureProcess();
    proc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
    );
    initialized = true;
  }

  return {
    async listTools(signal) {
      await ensureInitialized(signal);
      const res = (await sendRpc("tools/list", {}, signal)) as { tools?: RawMcpTool[] };
      return Array.isArray(res?.tools) ? res.tools : [];
    },
    async callTool(toolName, args, signal) {
      await ensureInitialized(signal);
      const res = await sendRpc("tools/call", { name: toolName, arguments: args }, signal);
      return formatMcpContentResult(res);
    },
    async close() {
      initialized = false;
      rejectAll("MCP stdio connection closed");
      if (rl) {
        rl.close();
        rl = null;
      }
      if (child && !child.killed && child.exitCode === null) {
        child.kill();
      }
      child = null;
    }
  };
}

function parseJsonRpcFromSseBody(rawBody: string, expectedId: number): unknown {
  for (const line of rawBody.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (parsed.id === expectedId) {
        if (parsed.error) {
          throw new Error(parsed.error.message ?? "MCP HTTP SSE error");
        }
        return parsed.result;
      }
    } catch (err) {
      if (err instanceof Error && err.message !== "Unexpected end of JSON input") {
        if (err.message.includes("MCP")) throw err;
      }
    }
  }
  throw new Error(`No JSON-RPC response with id ${expectedId} found in SSE stream`);
}

function createStreamableHttpMcpTransport(params: {
  server: McpServerConfig;
  secrets?: McpServerSecretRecord;
  fetchImpl: FetchAdapter;
  timeoutMs: number;
  resolveHeaders?: McpResolveHeadersFn;
}): McpTransportConnection {
  const { server, secrets, fetchImpl, timeoutMs, resolveHeaders } = params;
  if (!server.url?.trim()) {
    throw new Error(`MCP streamable-http server '${server.id}' requires a URL`);
  }
  const endpointUrl = server.url.trim();
  let sessionId: string | null = null;
  let initialized = false;
  let nextId = 1;

  async function getLiveHeaders(forceRefresh: boolean, signal?: AbortSignal) {
    if (resolveHeaders) {
      return await resolveHeaders({ forceRefresh, signal });
    }
    return buildAuthHeaders(server, secrets);
  }

  async function sendRpc(
    method: string,
    rpcParams?: Record<string, unknown>,
    signal?: AbortSignal,
    isNotification = false
  ): Promise<unknown> {
    const id = isNotification ? undefined : nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const executeFetch = async (forceRefresh: boolean): Promise<Response> => {
        const authHeaders = await getLiveHeaders(forceRefresh, controller.signal);
        const headers: Record<string, string> = {
          ...authHeaders,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        };
        if (sessionId) {
          headers["mcp-session-id"] = sessionId;
        }

        const body = isNotification
          ? {
              jsonrpc: "2.0",
              method,
              ...(rpcParams !== undefined ? { params: rpcParams } : {})
            }
          : {
              jsonrpc: "2.0",
              id,
              method,
              ...(rpcParams !== undefined ? { params: rpcParams } : {})
            };

        return await fetchImpl(endpointUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: controller.signal
        });
      };

      let res = await executeFetch(false);
      if (res.status === 401 && resolveHeaders && server.auth?.type === "oauth") {
        res = await executeFetch(true);
      }

      const returnedSession = res.headers.get("mcp-session-id");
      if (returnedSession) {
        sessionId = returnedSession;
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(
          `MCP HTTP ${res.status} on '${server.id}' (${method}): ${errText.slice(0, 180)}`
        );
      }

      if (isNotification || res.status === 202 || res.status === 204) {
        return undefined;
      }

      const contentType = res.headers.get("content-type") ?? "";
      const rawBody = await res.text();
      if (contentType.includes("text/event-stream")) {
        return parseJsonRpcFromSseBody(rawBody, id!);
      }

      const parsed = JSON.parse(rawBody) as {
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (parsed.error) {
        throw new Error(parsed.error.message ?? `MCP error ${parsed.error.code ?? ""}`);
      }
      return parsed.result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async function ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (initialized) return;
    await sendRpc(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "zivatron-harness", version: "0.1.0" }
      },
      signal
    );
    await sendRpc("notifications/initialized", undefined, signal, true).catch(() => {});
    initialized = true;
  }

  return {
    async listTools(signal) {
      await ensureInitialized(signal);
      const res = (await sendRpc("tools/list", {}, signal)) as { tools?: RawMcpTool[] };
      return Array.isArray(res?.tools) ? res.tools : [];
    },
    async callTool(toolName, args, signal) {
      await ensureInitialized(signal);
      const res = await sendRpc("tools/call", { name: toolName, arguments: args }, signal);
      return formatMcpContentResult(res);
    },
    async close() {
      initialized = false;
      sessionId = null;
    }
  };
}

function createSseMcpTransport(params: {
  server: McpServerConfig;
  secrets?: McpServerSecretRecord;
  fetchImpl: FetchAdapter;
  timeoutMs: number;
  resolveHeaders?: McpResolveHeadersFn;
}): McpTransportConnection {
  const { server, secrets, fetchImpl, timeoutMs, resolveHeaders } = params;
  if (!server.url?.trim()) {
    throw new Error(`MCP sse server '${server.id}' requires a URL`);
  }
  const sseUrl = server.url.trim();
  let messageEndpoint: string | null = null;
  let sseAbort: AbortController | null = null;
  let initialized = false;
  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  async function getLiveHeaders(forceRefresh: boolean, signal?: AbortSignal) {
    if (resolveHeaders) {
      return await resolveHeaders({ forceRefresh, signal });
    }
    return buildAuthHeaders(server, secrets);
  }

  function rejectAll(reason: string): void {
    for (const [, entry] of pending) {
      entry.reject(new Error(reason));
    }
    pending.clear();
  }

  async function ensureConnected(signal?: AbortSignal): Promise<string> {
    if (messageEndpoint && sseAbort && !sseAbort.signal.aborted) {
      return messageEndpoint;
    }

    sseAbort = new AbortController();
    let authHeaders = await getLiveHeaders(false, signal);
    let res = await fetchImpl(sseUrl, {
      method: "GET",
      headers: {
        ...authHeaders,
        accept: "text/event-stream"
      },
      signal: sseAbort.signal
    });
    if (res.status === 401 && resolveHeaders && server.auth?.type === "oauth") {
      authHeaders = await getLiveHeaders(true, signal);
      res = await fetchImpl(sseUrl, {
        method: "GET",
        headers: {
          ...authHeaders,
          accept: "text/event-stream"
        },
        signal: sseAbort.signal
      });
    }

    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => "");
      throw new Error(`MCP SSE HTTP ${res.status} on '${server.id}': ${errText.slice(0, 180)}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();

    const endpointPromise = new Promise<string>((resolveEndpoint, rejectEndpoint) => {
      const timer = setTimeout(() => {
        rejectEndpoint(
          new Error(`MCP SSE '${server.id}' did not emit endpoint event within ${timeoutMs}ms`)
        );
      }, timeoutMs);

      const onAbort = () => {
        clearTimeout(timer);
        rejectEndpoint(new Error("MCP SSE connection aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      let buffer = "";
      let currentEvent = "message";
      let resolvedEndpoint = false;

      const pump = async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";

            for (const rawLine of lines) {
              const line = rawLine.trim();
              if (!line) {
                currentEvent = "message";
                continue;
              }
              if (line.startsWith("event:")) {
                currentEvent = line.slice(6).trim();
                continue;
              }
              if (line.startsWith("data:")) {
                const data = line.slice(5).trim();
                if (currentEvent === "endpoint" && !resolvedEndpoint) {
                  resolvedEndpoint = true;
                  clearTimeout(timer);
                  signal?.removeEventListener("abort", onAbort);
                  const resolvedUrl = new URL(data, sseUrl).toString();
                  messageEndpoint = resolvedUrl;
                  resolveEndpoint(resolvedUrl);
                } else if (data) {
                  try {
                    const parsed = JSON.parse(data) as {
                      id?: number;
                      result?: unknown;
                      error?: { message?: string };
                    };
                    if (typeof parsed.id === "number" && pending.has(parsed.id)) {
                      const entry = pending.get(parsed.id)!;
                      pending.delete(parsed.id);
                      if (parsed.error) {
                        entry.reject(new Error(parsed.error.message ?? "MCP SSE RPC error"));
                      } else {
                        entry.resolve(parsed.result);
                      }
                    }
                  } catch {
                    // ignore non-json SSE data frames
                  }
                }
              }
            }
          }
        } catch {
          // stream closed
        } finally {
          messageEndpoint = null;
          initialized = false;
          if (!resolvedEndpoint) {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            rejectEndpoint(
              new Error(`MCP SSE stream '${server.id}' closed before endpoint event`)
            );
          }
          rejectAll(`MCP SSE stream '${server.id}' closed`);
        }
      };

      void pump();
    });

    return endpointPromise;
  }

  async function sendRpc(
    method: string,
    rpcParams?: Record<string, unknown>,
    signal?: AbortSignal,
    isNotification = false
  ): Promise<unknown> {
    const endpoint = await ensureConnected(signal);
    const id = isNotification ? undefined : nextId++;
    const body = isNotification
      ? { jsonrpc: "2.0", method, ...(rpcParams !== undefined ? { params: rpcParams } : {}) }
      : {
          jsonrpc: "2.0",
          id,
          method,
          ...(rpcParams !== undefined ? { params: rpcParams } : {})
        };

    const responsePromise = isNotification
      ? Promise.resolve(undefined)
      : new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(() => {
            if (pending.delete(id!)) {
              reject(new Error(`MCP SSE request '${method}' timed out after ${timeoutMs}ms`));
            }
          }, timeoutMs);
          const onAbort = () => {
            clearTimeout(timer);
            if (pending.delete(id!)) {
              reject(new Error("MCP SSE request aborted"));
            }
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          pending.set(id!, {
            resolve: (val) => {
              clearTimeout(timer);
              signal?.removeEventListener("abort", onAbort);
              resolve(val);
            },
            reject: (err) => {
              clearTimeout(timer);
              signal?.removeEventListener("abort", onAbort);
              reject(err);
            }
          });
        });

    let authHeaders = await getLiveHeaders(false, signal);
    let postRes = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        ...authHeaders,
        "content-type": "application/json"
      },
      body: JSON.stringify(body),
      signal
    });
    if (postRes.status === 401 && resolveHeaders && server.auth?.type === "oauth") {
      authHeaders = await getLiveHeaders(true, signal);
      postRes = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json"
        },
        body: JSON.stringify(body),
        signal
      });
    }

    if (!postRes.ok) {
      if (id !== undefined) pending.delete(id);
      const errText = await postRes.text().catch(() => "");
      throw new Error(
        `MCP SSE POST HTTP ${postRes.status} on '${server.id}': ${errText.slice(0, 180)}`
      );
    }

    if (isNotification) return undefined;

    const ct = postRes.headers.get("content-type") ?? "";
    if (postRes.status === 200 && ct.includes("application/json")) {
      const parsed = (await postRes.json()) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (id !== undefined && pending.has(id)) {
        const entry = pending.get(id)!;
        pending.delete(id);
        if (parsed.error) {
          entry.reject(new Error(parsed.error.message ?? "MCP SSE RPC error"));
        } else {
          entry.resolve(parsed.result);
        }
      }
    }

    return responsePromise;
  }

  async function ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (initialized && messageEndpoint) return;
    await sendRpc(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "zivatron-harness", version: "0.1.0" }
      },
      signal
    );
    await sendRpc("notifications/initialized", undefined, signal, true).catch(() => {});
    initialized = true;
  }

  return {
    async listTools(signal) {
      await ensureInitialized(signal);
      const res = (await sendRpc("tools/list", {}, signal)) as { tools?: RawMcpTool[] };
      return Array.isArray(res?.tools) ? res.tools : [];
    },
    async callTool(toolName, args, signal) {
      await ensureInitialized(signal);
      const res = await sendRpc("tools/call", { name: toolName, arguments: args }, signal);
      return formatMcpContentResult(res);
    },
    async close() {
      initialized = false;
      messageEndpoint = null;
      if (sseAbort) {
        sseAbort.abort();
        sseAbort = null;
      }
      rejectAll("MCP SSE connection closed");
    }
  };
}

export function createMcpTransportConnection(
  params: CreateMcpTransportParams
): McpTransportConnection {
  const timeoutMs = params.timeoutMs ?? 15000;
  switch (params.server.transport) {
    case "stdio":
      return createStdioMcpTransport({
        server: params.server,
        secrets: params.secrets,
        baseEnv: params.baseEnv,
        timeoutMs,
        platform: params.platform,
        spawnImpl: params.spawnImpl
      });
    case "streamable-http":
      return createStreamableHttpMcpTransport({
        server: params.server,
        secrets: params.secrets,
        fetchImpl: params.fetchImpl,
        timeoutMs,
        resolveHeaders: params.resolveHeaders
      });
    case "sse":
      return createSseMcpTransport({
        server: params.server,
        secrets: params.secrets,
        fetchImpl: params.fetchImpl,
        timeoutMs,
        resolveHeaders: params.resolveHeaders
      });
    default:
      throw new Error(`Unsupported MCP transport: ${String(params.server.transport)}`);
  }
}
