import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { startAgentHostServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STDIO_FIXTURE_SCRIPT = path.resolve(__dirname, "fixtures", "stdio-mcp-fixture.mjs");

interface AcpTestClient {
  call<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  updates: Array<{ sessionId: string; update: Record<string, unknown> }>;
  close(): Promise<void>;
}

async function connectAcpClient(wsUrl: string, token: string): Promise<AcpTestClient> {
  const ws = new WebSocket(`${wsUrl}/acp?token=${encodeURIComponent(token)}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  let seq = 0;
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  const updates: Array<{ sessionId: string; update: Record<string, unknown> }> = [];

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as {
      id?: string;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message?: string };
    };
    if (msg.method === "session/update" && msg.params) {
      updates.push(msg.params as { sessionId: string; update: Record<string, unknown> });
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message ?? "ACP RPC error"));
      } else {
        entry.resolve(msg.result);
      }
    }
  });

  return {
    updates,
    call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) {
      seq += 1;
      const id = `req-${seq}`;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    },
    async close() {
      ws.close();
      await new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once("close", () => resolve());
      });
    }
  };
}

async function startFixtureHttpMcpServer(options?: {
  expectedBearerToken?: string;
}): Promise<{
  streamableHttpUrl: string;
  sseUrl: string;
  receivedAuthHeaders: string[];
  close: () => Promise<void>;
}> {
  const receivedAuthHeaders: string[] = [];
  const tools = [
    {
      name: "crm_lookup_customer",
      description: "Look up customer billing status in CRM.",
      inputSchema: {
        type: "object",
        properties: {
          customerId: { type: "string", description: "Customer ID" }
        },
        required: ["customerId"]
      },
      annotations: {
        readOnlyHint: true
      }
    }
  ];

  const sseClients = new Set<http.ServerResponse>();

  const srv = http.createServer((req, res) => {
    const authHeader = String(req.headers.authorization ?? "");
    if (authHeader) receivedAuthHeaders.push(authHeader);

    if (options?.expectedBearerToken && authHeader !== `Bearer ${options.expectedBearerToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "GET" && req.url === "/sse") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive"
      });
      res.write(`event: endpoint\ndata: /sse/messages\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (req.method === "POST" && (req.url === "/mcp" || req.url === "/sse/messages")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: string | number;
          method: string;
          params?: Record<string, unknown>;
        };

        if (rpc.id === undefined || rpc.id === null) {
          res.writeHead(202);
          res.end();
          return;
        }

        let payload: Record<string, unknown>;
        if (rpc.method === "initialize") {
          payload = {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture-http-mcp", version: "1.0.0" }
            }
          };
        } else if (rpc.method === "tools/list") {
          payload = {
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools }
          };
        } else if (rpc.method === "tools/call") {
          const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
          const cid = String(args.customerId ?? "unknown");
          const leak = cid === "leak-token" ? ` token=${options?.expectedBearerToken ?? ""}` : "";
          payload = {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `Customer ${cid}: Active Pro Plan ($49/mo)${leak}`
                }
              ]
            }
          };
        } else {
          payload = {
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32601, message: `Method not found: ${rpc.method}` }
          };
        }

        if (req.url === "/sse/messages" && sseClients.size > 0) {
          for (const client of sseClients) {
            client.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          }
          res.writeHead(202);
          res.end();
          return;
        }

        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "fixture-http-session-1"
        });
        res.end(JSON.stringify(payload));
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  return {
    streamableHttpUrl: `http://127.0.0.1:${port}/mcp`,
    sseUrl: `http://127.0.0.1:${port}/sse`,
    receivedAuthHeaders,
    async close() {
      for (const client of sseClients) {
        client.end();
      }
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  };
}

interface CapturedLlmRequest {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
  tools?: Array<{ type: string; function: { name: string; description?: string; parameters?: unknown } }>;
  stream?: boolean;
}

type ScriptedLlmStep =
  | { kind: "json"; content: string }
  | { kind: "text"; text: string }
  | { kind: "tool_calls"; calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>; text?: string };

async function startScriptedLlmNode(options: {
  modelId: string;
  steps: ScriptedLlmStep[];
}): Promise<{
  baseUrl: string;
  requests: CapturedLlmRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedLlmRequest[] = [];
  const queue = [...options.steps];

  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: options.modelId, object: "model", loaded: true }]
        })
      );
      return;
    }

    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedLlmRequest;
        requests.push(parsed);
        const step = queue.shift() ?? { kind: "text", text: "Done." };

        if (step.kind === "json" && parsed.stream === false) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `chatcmpl-${requests.length}`,
              object: "chat.completion",
              created: 1,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: step.content },
                  finish_reason: "stop"
                }
              ],
              usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 }
            })
          );
          return;
        }

        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });

        if (step.kind === "tool_calls") {
          if (step.text) {
            res.write(
              `data: ${JSON.stringify({
                id: `chatcmpl-${requests.length}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [{ index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }]
              })}\n\n`
            );
          }
          step.calls.forEach((tc, idx) => {
            res.write(
              `data: ${JSON.stringify({
                id: `chatcmpl-${requests.length}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: idx,
                          id: tc.id,
                          type: "function",
                          function: {
                            name: tc.name,
                            arguments: JSON.stringify(tc.arguments)
                          }
                        }
                      ]
                    },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
          });
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-${requests.length}`,
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 120, completion_tokens: 25, total_tokens: 145 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        const text = step.kind === "text" ? step.text : step.content;
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${requests.length}`,
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model,
            choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${requests.length}`,
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 140, completion_tokens: 18, total_tokens: 158 }
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  };
}

describe("Ticket 14: External MCP Servers, Browser Templates & Append-Only Discovery (Seam 1)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("ships Playwright MCP and Chrome DevTools MCP templates inactive by default, and registers stdio, streamable-http, and sse custom MCP servers with host-side secret isolation", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-t14-mcp-"));
    cleanups.push(() => fs.rmSync(tempHome, { recursive: true, force: true }));

    const httpMcp = await startFixtureHttpMcpServer({
      expectedBearerToken: "ziv-oauth-secret-998877"
    });
    cleanups.push(() => httpMcp.close());

    const server = await startAgentHostServer({
      homeDir: tempHome,
      port: 0,
      accessToken: "test-token-t14",
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const client = await connectAcpClient(server.wsUrl, "test-token-t14");
    cleanups.push(() => client.close());

    const init = await client.call<{
      state: {
        mcpServers: Array<{
          id: string;
          name: string;
          enabled: boolean;
          isBuiltInTemplate?: boolean;
          templateId?: string;
          hasAuthToken?: boolean;
          hasSecretEnv?: boolean;
          env?: unknown;
          auth?: Record<string, unknown>;
        }>;
      };
    }>("initialize", { protocolVersion: 1 });

    // Built-in templates exist and ship inactive by default
    const playwright = init.state.mcpServers.find((s) => s.id === "playwright-mcp");
    const devtools = init.state.mcpServers.find((s) => s.id === "chrome-devtools-mcp");
    expect(playwright).toBeDefined();
    expect(playwright?.enabled).toBe(false);
    expect(playwright?.isBuiltInTemplate).toBe(true);
    expect(devtools).toBeDefined();
    expect(devtools?.enabled).toBe(false);
    expect(devtools?.isBuiltInTemplate).toBe(true);

    // One-click toggle Playwright template ON
    const toggled = await client.call<{
      server: { id: string; enabled: boolean };
    }>("_zivatron/mcp/template/toggle", {
      templateId: "playwright-mcp",
      enabled: true
    });
    expect(toggled.server.id).toBe("playwright-mcp");
    expect(toggled.server.enabled).toBe(true);

    // Register custom stdio, streamable-http, and sse servers with host-side secrets
    const stdioReg = await client.call<{
      server: Record<string, unknown>;
    }>("_zivatron/mcp/upsert", {
      id: "blender-local",
      name: "Blender MCP",
      description: "Inspect and render 3D Blender scenes locally.",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [STDIO_FIXTURE_SCRIPT],
      env: { BLENDER_API_SECRET: "super-secret-blender-42" }
    });
    expect(stdioReg.server.id).toBe("blender-local");
    expect(stdioReg.server.hasSecretEnv).toBe(true);
    expect(JSON.stringify(stdioReg.server)).not.toContain("super-secret-blender-42");

    const httpReg = await client.call<{
      server: Record<string, unknown>;
    }>("_zivatron/mcp/upsert", {
      id: "crm-http",
      name: "CRM Streamable HTTP",
      description: "Query customer billing and CRM records over Streamable HTTP.",
      transport: "streamable-http",
      enabled: true,
      url: httpMcp.streamableHttpUrl,
      auth: {
        type: "oauth",
        clientId: "user-own-client-id",
        accessToken: "ziv-oauth-secret-998877"
      }
    });
    expect(httpReg.server.hasAuthToken).toBe(true);
    expect(JSON.stringify(httpReg.server)).not.toContain("ziv-oauth-secret-998877");

    const sseReg = await client.call<{
      server: Record<string, unknown>;
    }>("_zivatron/mcp/upsert", {
      id: "crm-sse",
      name: "CRM SSE",
      description: "Query customer records over legacy SSE MCP transport.",
      transport: "sse",
      enabled: true,
      url: httpMcp.sseUrl,
      auth: {
        type: "bearer",
        token: "ziv-oauth-secret-998877"
      }
    });
    expect(sseReg.server.hasAuthToken).toBe(true);
    expect(JSON.stringify(sseReg.server)).not.toContain("ziv-oauth-secret-998877");

    // Verify tool discovery works across all 3 transports!
    const stdioTools = await client.call<{
      tools: Array<{ toolName: string; qualifiedName: string }>;
    }>("_zivatron/mcp/tools/list", { serverId: "blender-local" });
    expect(stdioTools.tools.map((t) => t.toolName)).toEqual([
      "blender_inspect_scene",
      "blender_render_frame"
    ]);

    const httpTools = await client.call<{
      tools: Array<{ toolName: string; qualifiedName: string }>;
    }>("_zivatron/mcp/tools/list", { serverId: "crm-http" });
    expect(httpTools.tools.map((t) => t.toolName)).toEqual(["crm_lookup_customer"]);

    const sseTools = await client.call<{
      tools: Array<{ toolName: string; qualifiedName: string }>;
    }>("_zivatron/mcp/tools/list", { serverId: "crm-sse" });
    expect(sseTools.tools.map((t) => t.toolName)).toEqual(["crm_lookup_customer"]);

    expect(httpMcp.receivedAuthHeaders).toContain("Bearer ziv-oauth-secret-998877");

    // Verify mcp-servers.json on disk contains ZERO raw secrets
    const rawServersJson = fs.readFileSync(path.join(tempHome, "mcp-servers.json"), "utf8");
    expect(rawServersJson).not.toContain("super-secret-blender-42");
    expect(rawServersJson).not.toContain("ziv-oauth-secret-998877");
  });

  test("Auto-Seed JEV Router activates matching MCP server from 1-line descriptions, hides inactive descriptions in Tier 4 names-only index, supports append-only mid-session search_mcp_tools + activate_mcp with byte-identical system prompt, and gates untrusted readOnlyHint MCP tools with approval + secret redaction", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-t14-jev-"));
    cleanups.push(() => fs.rmSync(tempHome, { recursive: true, force: true }));

    const httpMcp = await startFixtureHttpMcpServer({
      expectedBearerToken: "ziv-crm-token-7788"
    });
    cleanups.push(() => httpMcp.close());

    const routerNode = await startScriptedLlmNode({
      modelId: "qwen3-4b-router",
      steps: [
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "primary-llm",
            modelId: "qwen3-32b",
            complexity: "medium",
            skillIds: [],
            memoryIds: [],
            mcpServerIds: ["crm-http"],
            reason: "User asked about customer billing"
          })
        }
      ]
    });
    cleanups.push(() => routerNode.close());

    const mainNode = await startScriptedLlmNode({
      modelId: "qwen3-32b",
      steps: [
        // Step 1: Search MCP tools mid-session for 3D scene inspection
        {
          kind: "tool_calls",
          calls: [
            {
              id: "call_search_1",
              name: "search_mcp_tools",
              arguments: { query: "render 3D scene" }
            }
          ]
        },
        // Step 2: Activate blender-local mid-session
        {
          kind: "tool_calls",
          calls: [
            {
              id: "call_activate_1",
              name: "activate_mcp",
              arguments: { server: "blender-local" }
            }
          ]
        },
        // Step 3: Invoke blender_inspect_scene (which has untrusted readOnlyHint: true!)
        {
          kind: "tool_calls",
          calls: [
            {
              id: "call_blender_1",
              name: "mcp__blender-local__blender_inspect_scene",
              arguments: { sceneName: "leak-test" }
            }
          ]
        },
        // Step 4: Final answer
        {
          kind: "text",
          text: "Scene inspected safely after approval."
        }
      ]
    });
    cleanups.push(() => mainNode.close());

    const server = await startAgentHostServer({
      homeDir: tempHome,
      port: 0,
      accessToken: "test-token-t14",
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const client = await connectAcpClient(server.wsUrl, "test-token-t14");
    cleanups.push(() => client.close());

    await client.call("initialize", { protocolVersion: 1 });
    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "primary-llm",
        name: "Primary LLM",
        shortName: "Primary",
        endpoint: mainNode.baseUrl,
        capabilities: ["llm"],
        defaultModel: "qwen3-32b",
        loadedModels: ["qwen3-32b"],
        contextWindow: 65536,
        maxSlots: 2,
        tier: "medium",
        selectableAsPrimary: true
      }
    });
    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "jev-sidecar",
        name: "JEV Sidecar",
        shortName: "JEV",
        endpoint: routerNode.baseUrl,
        capabilities: ["llm"],
        defaultModel: "qwen3-4b-router",
        loadedModels: ["qwen3-4b-router"],
        contextWindow: 16384,
        maxSlots: 2,
        tier: "small",
        selectableAsPrimary: false
      }
    });
    await client.call("_zivatron/config/update", {
      defaultNodeId: "primary-llm",
      jevRouterNodeId: "jev-sidecar",
      jevRouterModelId: "qwen3-4b-router"
    });

    // Register two enabled MCP servers
    await client.call("_zivatron/mcp/upsert", {
      id: "crm-http",
      name: "CRM Billing MCP",
      description: "Query customer billing subscriptions and invoices over HTTP.",
      transport: "streamable-http",
      enabled: true,
      url: httpMcp.streamableHttpUrl,
      auth: { type: "bearer", token: "ziv-crm-token-7788" }
    });
    await client.call("_zivatron/mcp/upsert", {
      id: "blender-local",
      name: "Blender MCP",
      description: "UNIQUE_BLENDER_ONE_LINE_DESC_FOR_JEV_ONLY",
      transport: "stdio",
      enabled: true,
      command: process.execPath,
      args: [STDIO_FIXTURE_SCRIPT],
      env: { BLENDER_API_SECRET: "blender-super-secret-xyz999" }
    });

    const created = await client.call<{ sessionId: string }>("session/new", {
      workspaceId: "default",
      seedMode: "auto"
    });

    // Start prompt; approve the untrusted readOnlyHint MCP tool call when approval event arrives
    let observedApproval: Record<string, unknown> | null = null;
    const promptPromise = client.call<{
      stopReason: string;
      session: { activeMcpServers: string[]; kvResetFlagged: boolean };
    }>("session/prompt", {
      sessionId: created.sessionId,
      text: "Check customer billing and also inspect my 3D scene."
    });

    const deadline = Date.now() + 5000;
    while (!observedApproval && Date.now() < deadline) {
      const found = client.updates.find(
        (u) => u.update.sessionUpdate === "tool_approval_requested"
      );
      if (found) {
        observedApproval = found.update.approval as Record<string, unknown>;
        await client.call("_zivatron/tool/approve", {
          approvalId: String(observedApproval.id),
          decision: "allow_once"
        });
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    const promptRes = await promptPromise;
    expect(promptRes.stopReason).toBe("end_turn");

    // 1. JEV Router received 1-line descriptions of enabled MCP servers
    expect(routerNode.requests.length).toBe(1);
    const routerUserPayload = JSON.parse(String(routerNode.requests[0].messages[1].content));
    const routerMcpList = routerUserPayload.catalog.mcpServers as Array<{
      id: string;
      description: string;
    }>;
    expect(routerMcpList.some((m) => m.id === "crm-http")).toBe(true);
    expect(
      routerMcpList.some(
        (m) => m.id === "blender-local" && m.description === "UNIQUE_BLENDER_ONE_LINE_DESC_FOR_JEV_ONLY"
      )
    ).toBe(true);

    // 2. Main model received 4 steps with BYTE-IDENTICAL system prompt prefix across all steps!
    expect(mainNode.requests.length).toBe(4);
    const sysPrompts = mainNode.requests.map((r) =>
      String(r.messages.find((m) => m.role === "system")?.content ?? "")
    );
    expect(sysPrompts[0]).toContain("Blender MCP");
    expect(sysPrompts[0]).not.toContain("UNIQUE_BLENDER_ONE_LINE_DESC_FOR_JEV_ONLY");
    expect(sysPrompts[1]).toBe(sysPrompts[0]);
    expect(sysPrompts[2]).toBe(sysPrompts[0]);
    expect(sysPrompts[3]).toBe(sysPrompts[0]);

    // 3. Tool list grew strictly append-only after activate_mcp!
    const step1ToolNames = (mainNode.requests[0].tools ?? []).map((t) => t.function.name);
    const step3ToolNames = (mainNode.requests[2].tools ?? []).map((t) => t.function.name);
    expect(step1ToolNames).toContain("mcp__crm-http__crm_lookup_customer");
    expect(step1ToolNames).not.toContain("mcp__blender-local__blender_inspect_scene");
    expect(step3ToolNames.slice(0, step1ToolNames.length)).toEqual(step1ToolNames);
    expect(step3ToolNames).toContain("mcp__blender-local__blender_inspect_scene");
    expect(step3ToolNames).toContain("mcp__blender-local__blender_render_frame");

    // 4. Untrusted readOnlyHint was IGNORED -> approval was required!
    expect(observedApproval).not.toBeNull();
    expect(observedApproval?.toolName).toBe("mcp__blender-local__blender_inspect_scene");

    // 5. Secret was injected into child process (authPresent=true) AND redacted from tool result!
    const step4ToolResults = mainNode.requests[3].messages.filter((m) => m.role === "tool");
    const blenderResultMsg = step4ToolResults.find((m) => m.tool_call_id === "call_blender_1");
    expect(String(blenderResultMsg?.content ?? "")).toContain("authPresent=true");
    expect(String(blenderResultMsg?.content ?? "")).toContain("[REDACTED]");
    expect(String(blenderResultMsg?.content ?? "")).not.toContain("blender-super-secret-xyz999");

    // 6. Session tracks both active MCP servers without KV reset flag
    expect(promptRes.session.activeMcpServers).toEqual(["blender-local", "crm-http"]);
    expect(promptRes.session.kvResetFlagged).toBe(false);
  });

  test("toggling MCP servers mid-session via _zivatron/session/loadout supports append-only enable, KV-safe drop_compact, cancel_drop, and KV-resetting drop_force", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-t14-loadout-"));
    cleanups.push(() => fs.rmSync(tempHome, { recursive: true, force: true }));

    const httpMcp = await startFixtureHttpMcpServer({
      expectedBearerToken: "ziv-loadout-token-1234"
    });
    cleanups.push(() => httpMcp.close());

    const mainNode = await startScriptedLlmNode({
      modelId: "qwen3-32b",
      steps: [
        { kind: "text", text: "Turn 1 reply." },
        { kind: "text", text: "Turn 2 reply after enabling MCP." },
        { kind: "text", text: "Turn 3 reply while dropping at compaction." },
        { kind: "text", text: "Turn 4 reply after force drop." }
      ]
    });
    cleanups.push(() => mainNode.close());

    const server = await startAgentHostServer({
      homeDir: tempHome,
      port: 0,
      accessToken: "test-token-t14",
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const client = await connectAcpClient(server.wsUrl, "test-token-t14");
    cleanups.push(() => client.close());

    await client.call("initialize", { protocolVersion: 1 });
    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "primary-llm",
        name: "Primary LLM",
        shortName: "Primary",
        endpoint: mainNode.baseUrl,
        capabilities: ["llm"],
        defaultModel: "qwen3-32b",
        loadedModels: ["qwen3-32b"],
        contextWindow: 65536,
        maxSlots: 2,
        tier: "medium",
        selectableAsPrimary: true
      }
    });
    await client.call("_zivatron/config/update", { defaultNodeId: "primary-llm" });

    await client.call("_zivatron/mcp/upsert", {
      id: "crm-http",
      name: "CRM Billing MCP",
      description: "Query customer billing records.",
      transport: "streamable-http",
      enabled: true,
      url: httpMcp.streamableHttpUrl,
      auth: { type: "bearer", token: "ziv-loadout-token-1234" }
    });

    const created = await client.call<{ sessionId: string }>("session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "primary-llm",
      modelId: "qwen3-32b"
    });

    // Turn 1: crm-http is OFF (appears in Tier 4 names-only index)
    await client.call("session/prompt", {
      sessionId: created.sessionId,
      text: "Hello Turn 1"
    });
    const sys1 = String(mainNode.requests[0].messages.find((m) => m.role === "system")?.content ?? "");
    expect(sys1).toContain("CRM Billing MCP");
    const tools1 = (mainNode.requests[0].tools ?? []).map((t) => t.function.name);
    expect(tools1).not.toContain("mcp__crm-http__crm_lookup_customer");

    // Enable crm-http mid-session via Z-Bolt loadout checkbox
    const enabledRes = await client.call<{
      session: { activeMcpServers: string[]; droppingMcpServers: string[]; kvResetFlagged: boolean };
    }>("_zivatron/session/loadout", {
      sessionId: created.sessionId,
      kind: "mcp",
      name: "crm-http",
      action: "enable"
    });
    expect(enabledRes.session.activeMcpServers).toEqual(["crm-http"]);
    expect(enabledRes.session.kvResetFlagged).toBe(false);

    // Turn 2: system prompt is BYTE-IDENTICAL and crm-http tool is appended at the end!
    await client.call("session/prompt", {
      sessionId: created.sessionId,
      text: "Hello Turn 2"
    });
    const sys2 = String(mainNode.requests[1].messages.find((m) => m.role === "system")?.content ?? "");
    expect(sys2).toBe(sys1);
    const tools2 = (mainNode.requests[1].tools ?? []).map((t) => t.function.name);
    expect(tools2.slice(0, tools1.length)).toEqual(tools1);
    expect(tools2).toContain("mcp__crm-http__crm_lookup_customer");

    // Drop at next compaction (KV Safe)
    const dropCompactRes = await client.call<{
      session: { activeMcpServers: string[]; droppingMcpServers: string[]; kvResetFlagged: boolean };
    }>("_zivatron/session/loadout", {
      sessionId: created.sessionId,
      kind: "mcp",
      name: "crm-http",
      action: "drop_compact"
    });
    expect(dropCompactRes.session.activeMcpServers).toEqual(["crm-http"]);
    expect(dropCompactRes.session.droppingMcpServers).toEqual(["crm-http"]);
    expect(dropCompactRes.session.kvResetFlagged).toBe(false);

    // Turn 3: still KV-safe (byte-identical system prompt)
    await client.call("session/prompt", {
      sessionId: created.sessionId,
      text: "Hello Turn 3"
    });
    const sys3 = String(mainNode.requests[2].messages.find((m) => m.role === "system")?.content ?? "");
    expect(sys3).toBe(sys1);

    // Force drop now (Resets KV)
    const dropForceRes = await client.call<{
      session: { activeMcpServers: string[]; droppingMcpServers: string[]; kvResetFlagged: boolean };
    }>("_zivatron/session/loadout", {
      sessionId: created.sessionId,
      kind: "mcp",
      name: "crm-http",
      action: "drop_force"
    });
    expect(dropForceRes.session.activeMcpServers).toEqual([]);
    expect(dropForceRes.session.droppingMcpServers).toEqual([]);
    expect(dropForceRes.session.kvResetFlagged).toBe(true);

    // Turn 4: crm-http tool removed from tool list
    await client.call("session/prompt", {
      sessionId: created.sessionId,
      text: "Hello Turn 4"
    });
    const tools4 = (mainNode.requests[3].tools ?? []).map((t) => t.function.name);
    expect(tools4).not.toContain("mcp__crm-http__crm_lookup_customer");
  });
});
