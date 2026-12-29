import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startAgentHostServer } from "../src/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function openWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function sendJsonRpc<T = unknown>(
  ws: WebSocket,
  method: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  const id = `${method}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise<T>((resolve, reject) => {
    const onClose = () => {
      ws.off("message", onMessage);
      reject(new Error("WebSocket closed before RPC response"));
    };
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id === id) {
        ws.off("message", onMessage);
        ws.off("close", onClose);
        if (msg.error) {
          const err = new Error(msg.error.message ?? JSON.stringify(msg.error)) as Error & {
            code?: number;
            data?: unknown;
          };
          err.code = msg.error.code;
          err.data = msg.error.data;
          reject(err);
        } else {
          resolve(msg.result as T);
        }
      }
    };
    ws.on("message", onMessage);
    ws.once("close", onClose);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 5000
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

function writeSseText(res: http.ServerResponse, model: string, text: string, totalTokens?: number): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-w5",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}\n\n`
  );
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-w5",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(typeof totalTokens === "number"
        ? {
            usage: {
              prompt_tokens: Math.max(10, totalTokens - 50),
              completion_tokens: 50,
              total_tokens: totalTokens
            }
          }
        : {})
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeJsonCompletion(res: http.ServerResponse, model: string, content: string): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "cmpl-json-w5",
      object: "chat.completion",
      created: 1,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop"
        }
      ]
    })
  );
}

describe("Wave 5 Two-Axis Code Review Fixes (Seam 1 ACP & Engine Regression Suite)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("1. Warm JEV Evolve watcher executes on built-in System One sidecars (h2o-lightning-4b-Q4_K_M & Kev-0.8B-Q8_0 via /v1/systemone + 404 fallback) & OpenAI routers, uses shouldEvolve, and excludes memory-writer/skill-polisher from main Auto-Seed & Available Catalog Index", async () => {
    const homeDir = createTempDir("ziv-w5-fix1-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Seed one normal user skill to verify it DOES appear in main Available Catalog Index & Auto-Seed
    fs.mkdirSync(path.join(homeDir, "skills", "deploy-runbook"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "skills", "deploy-runbook", "SKILL.md"),
      "---\nname: deploy-runbook\ndescription: Production deployment checklist\n---\nRun smoke tests before deploy.\n",
      "utf8"
    );

    const systemOneRequests: Array<{
      model: string;
      state: Record<string, unknown>;
      questions: Record<string, unknown>;
    }> = [];
    const routerChatRequests: Array<{
      model: string;
      messages: Array<{ role: string; content: string }>;
    }> = [];
    let systemOneShould404 = false;

    const routerServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "h2o-lightning-4b-Q4_K_M", object: "model", loaded: true },
              { id: "Kev-0.8B-Q8_0", object: "model", loaded: true }
            ]
          })
        );
        return;
      }

      if (req.method === "POST" && req.url?.endsWith("/systemone")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model: string;
            state: Record<string, unknown>;
            questions: Record<string, unknown>;
          };
          systemOneRequests.push(body);
          if (systemOneShould404) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "Not a systemone server" }));
            return;
          }

          // Check if this is Auto-Seed routing vs Post-Turn Evolve Watcher
          if ("shouldEvolve" in body.questions) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                model: body.model,
                answers: {
                  shouldEvolve: { type: "noul", noul: 0.88 },
                  suggestedKind: { type: "choice", choice: "skill" },
                  focusCategory: { type: "choice", choice: "troubleshooting_fix" }
                }
              })
            );
            return;
          }

          // Auto-Seed route response
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              model: body.model,
              answers: {
                complexity: {
                  type: "choice",
                  choice: "medium",
                  probabilities: { small: 0.1, medium: 0.8, large: 0.1 }
                },
                "skill:deploy-runbook": { type: "noul", noul: 0.15 }
              }
            })
          );
        });
        return;
      }

      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model: string;
            messages: Array<{ role: string; content: string }>;
          };
          routerChatRequests.push(body);
          writeJsonCompletion(
            res,
            body.model,
            JSON.stringify({
              shouldEvolve: true,
              kind: "memory",
              reason: "Kev fallback captured Redis maxmemory policy rule."
            })
          );
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => routerServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => routerServer.close(() => resolve())));
    const routerUrl = `http://127.0.0.1:${(routerServer.address() as AddressInfo).port}/v1`;

    const primaryRequests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const primaryServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-32b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          primaryRequests.push(parsed);
          writeSseText(
            res,
            "qwen3-32b",
            "Resolved NGINX 502 gateway timeout by raising proxy_read_timeout to 120s."
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => primaryServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => primaryServer.close(() => resolve())));
    const primaryUrl = `http://127.0.0.1:${(primaryServer.address() as AddressInfo).port}/v1`;

    const token = "w5-fix1-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=${token}`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "primary-local",
      name: "Primary Workstation",
      shortName: "Primary",
      endpoint: primaryUrl,
      capabilities: ["llm"],
      defaultModel: "qwen3-32b",
      loadedModels: ["qwen3-32b"],
      contextWindow: 32768,
      maxSlots: 2,
      tier: "medium",
      isCloud: false,
      selectableAsPrimary: true
    });

    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "jev-systemone-sidecar",
      name: "Built-in JEV Sidecar",
      shortName: "JEV",
      endpoint: routerUrl,
      capabilities: ["llm"],
      defaultModel: "h2o-lightning-4b-Q4_K_M",
      loadedModels: ["h2o-lightning-4b-Q4_K_M"],
      contextWindow: 8192,
      maxSlots: 4,
      tier: "small",
      isCloud: false,
      selectableAsPrimary: false
    });

    await sendJsonRpc(ws, "_zivatron/config/update", {
      defaultNodeId: "primary-local",
      jevRouterNodeId: "jev-systemone-sidecar",
      jevRouterModelId: "h2o-lightning-4b-Q4_K_M",
      jevRouterResidency: "always_warm",
      evolveWatcherEnabled: true
    });

    // Verify ZivatronMemoryWriter & ZivatronSkillWriter ARE in _zivatron/catalog/list for human UI inspection
    const cat = await sendJsonRpc<{ skills: Array<{ name: string }> }>(
      ws,
      "_zivatron/catalog/list",
      { workspaceId: "default" }
    );
    expect(cat.skills.map((s) => s.name)).toEqual(
      expect.arrayContaining(["deploy-runbook", "ZivatronMemoryWriter", "ZivatronSkillWriter"])
    );

    // Create an Auto-Seed session & run Turn 1 (note: prompt has NO cold heuristic keywords/steers/errors!)
    const created = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "auto"
    });

    await sendJsonRpc(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Why was NGINX returning 502 on long report exports?",
      seedMode: "auto"
    });

    // 1. Auto-Seed SystemOne route questions MUST NOT offer ZivatronMemoryWriter or ZivatronSkillWriter
    const routeSysOne = systemOneRequests.find((r) => !("shouldEvolve" in r.questions));
    expect(routeSysOne).toBeDefined();
    expect(Object.keys(routeSysOne!.questions)).toContain("skill:deploy-runbook");
    expect(Object.keys(routeSysOne!.questions)).not.toContain("skill:ZivatronMemoryWriter");
    expect(Object.keys(routeSysOne!.questions)).not.toContain("skill:ZivatronSkillWriter");

    // 2. Main-session system prompt Available Catalog Index MUST include deploy-runbook, NOT ZivatronMemoryWriter or ZivatronSkillWriter
    const mainSysPrompt = String(
      primaryRequests[0]?.messages.find((m) => m.role === "system")?.content ?? ""
    );
    expect(mainSysPrompt).toContain("deploy-runbook");
    expect(mainSysPrompt).not.toContain("ZivatronMemoryWriter");
    expect(mainSysPrompt).not.toContain("ZivatronSkillWriter");

    // 3. Warm JEV Evolve watcher genuinely executed via POST /v1/systemone on h2o-lightning-4b-Q4_K_M!
    const sysOneSuggestion = await waitFor(async () => {
      const st = await sendJsonRpc<{
        suggestions: Array<{
          sessionId: string;
          source: string;
          suggestedKind: string;
          reason: string;
        }>;
      }>(ws, "_zivatron/evolve/state", {});
      return st.suggestions.find((s) => s.sessionId === created.sessionId) ?? null;
    });

    expect(sysOneSuggestion.source).toBe("jev_router");
    expect(sysOneSuggestion.suggestedKind).toBe("skill");
    const watcherSysOne = systemOneRequests.find((r) => "shouldEvolve" in r.questions);
    expect(watcherSysOne).toBeDefined();
    expect(watcherSysOne?.model).toBe("h2o-lightning-4b-Q4_K_M");

    // 4. Switch JEV Sidecar model to Kev-0.8B-Q8_0 on a server returning 404 on /v1/systemone -> falls back cleanly to /v1/chat/completions with shouldEvolve!
    systemOneShould404 = true;
    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "kev-sidecar",
      name: "Built-in Kev Sidecar",
      shortName: "Kev",
      endpoint: `${routerUrl}`,
      capabilities: ["llm"],
      defaultModel: "Kev-0.8B-Q8_0",
      loadedModels: ["Kev-0.8B-Q8_0"],
      contextWindow: 8192,
      maxSlots: 4,
      tier: "small",
      isCloud: false,
      selectableAsPrimary: false
    });
    await sendJsonRpc(ws, "_zivatron/config/update", {
      jevRouterNodeId: "kev-sidecar",
      jevRouterModelId: "Kev-0.8B-Q8_0",
      jevRouterResidency: "always_warm",
      evolveWatcherEnabled: true
    });

    const created2 = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "primary-local",
      modelId: "qwen3-32b"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: created2.sessionId,
      text: "Check Redis maxmemory eviction policy.",
      seedMode: "manual"
    });

    const kevFallbackSuggestion = await waitFor(async () => {
      const st = await sendJsonRpc<{
        suggestions: Array<{
          sessionId: string;
          source: string;
          suggestedKind: string;
          reason: string;
        }>;
      }>(ws, "_zivatron/evolve/state", {});
      return st.suggestions.find((s) => s.sessionId === created2.sessionId) ?? null;
    });

    expect(kevFallbackSuggestion.source).toBe("jev_router");
    expect(kevFallbackSuggestion.suggestedKind).toBe("memory");
    expect(kevFallbackSuggestion.reason).toContain("Kev fallback captured Redis maxmemory policy rule.");
    expect(routerChatRequests.length).toBeGreaterThanOrEqual(1);
    // Verify prompt asked for shouldEvolve (and NOT worthCapturing)
    const chatSysMsg = routerChatRequests[0].messages.find((m) => m.role === "system")?.content ?? "";
    expect(chatSysMsg).toContain("shouldEvolve");
    expect(chatSysMsg).not.toContain("worthCapturing");
  });

  test("2. Enforces pre-outbound secret redaction, loaded-only residency & offline filtering, apiKeyEnv + /v1 normalization, Evolve cloud confirmation gate, and @earendil-works/pi-ai Anthropic cloud In-Band compaction gate", async () => {
    const homeDir = createTempDir("ziv-w5-fix2-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const envKeyName = "W5_TEST_LOCAL_API_KEY";
    const envKeySecret = "local_env_secret_token_991122";
    const hostDotEnvSecret = "ULTRA_SENSITIVE_ERP_SECRET_887766";
    process.env[envKeyName] = envKeySecret;
    cleanups.push(() => {
      delete process.env[envKeyName];
    });

    // Write a configured secret into host .env AND workspace file so tool output / state could reference it
    fs.writeFileSync(path.join(homeDir, ".env"), `ERP_MASTER_KEY=${hostDotEnvSecret}\n`, "utf8");

    // 1. Polled local node whose VRAM is currently EMPTY (/v1/models returns []) despite nodes.json listing a defaultModel!
    let unloadedNodeCalls = 0;
    const unloadedLocalServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [] }));
        return;
      }
      if (req.method === "POST") {
        unloadedNodeCalls += 1;
        res.writeHead(500);
        res.end("Unloaded local node must NEVER be called when polled VRAM is empty!");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => unloadedLocalServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => unloadedLocalServer.close(() => resolve())));
    const unloadedBaseUrl = `http://127.0.0.1:${(unloadedLocalServer.address() as AddressInfo).port}`;

    // 2. Loaded small local worker with BARE endpoint (NO /v1 suffix!) and apiKeyEnv authentication
    let smallLocalAvailable = true;
    const smallLocalReqs: Array<{ url: string; auth: string; rawBody: string }> = [];
    const smallLocalServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        if (!smallLocalAvailable) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [] }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "small-4b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          smallLocalReqs.push({
            url: req.url ?? "",
            auth: String(req.headers.authorization ?? ""),
            rawBody
          });
          if (rawBody.includes("Compaction Sub-Agent")) {
            writeJsonCompletion(
              res,
              "small-4b",
              `<think>INTERNAL_COMPACTION_THOUGHT_777</think>${JSON.stringify({
                summary: "## Clean Local Compaction Summary\n- Summarized safely via /v1/chat/completions.",
                skills: { keep: [], drop: [] },
                memories: { keep: [], drop: [] }
              })}`
            );
          } else {
            writeJsonCompletion(
              res,
              "small-4b",
              `<think>INTERNAL_EVOLVE_THOUGHT_888</think>${JSON.stringify({
                name: "erp-sync-rules",
                description: "ERP sync rules",
                tags: ["erp"],
                body: "## Sync Rules\n- Use $ERP_MASTER_KEY for nightly batch.\n"
              })}`
            );
          }
        });
        return;
      }
      res.writeHead(404);
      res.end("Expected normalized /v1/chat/completions path");
    });
    await new Promise<void>((resolve) => smallLocalServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => smallLocalServer.close(() => resolve())));
    // Bare host:port without /v1!
    const smallLocalBareUrl = `http://127.0.0.1:${(smallLocalServer.address() as AddressInfo).port}`;

    // 3. Anthropic Cloud Node (/v1/messages SSE!) for testing Anthropic cloud In-Band compaction + Evolve cloud gate
    const anthropicRequests: Array<{ url: string; rawBody: string }> = [];
    const writeAnthropicSse = (res: http.ServerResponse, model: string, text: string) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const sendEv = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      sendEv("message_start", {
        type: "message_start",
        message: {
          id: "msg_w5_anth",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 400, output_tokens: 1 }
        }
      });
      sendEv("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" }
      });
      sendEv("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text }
      });
      sendEv("content_block_stop", {
        type: "content_block_stop",
        index: 0
      });
      sendEv("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 45 }
      });
      sendEv("message_stop", { type: "message_stop" });
      res.end();
    };

    const anthropicServer = http.createServer((req, res) => {
      if (req.method === "POST" && req.url?.includes("/messages")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          anthropicRequests.push({ url: req.url ?? "", rawBody });
          if (rawBody.includes("Summarize the conversation prefix above")) {
            writeAnthropicSse(
              res,
              "claude-sonnet-4-5",
              JSON.stringify({
                summary: "## Anthropic In-Band Summary\n- Compacted natively via @earendil-works/pi-ai Anthropic stream.",
                skills: { keep: [], drop: [] },
                memories: { keep: [], drop: [] }
              })
            );
            return;
          }
          if (rawBody.includes("Built-In Evolve Sub-Agent")) {
            writeAnthropicSse(
              res,
              "claude-sonnet-4-5",
              JSON.stringify({
                name: "cloud-evolve-note",
                description: "Approved cloud evolve draft",
                tags: ["cloud"],
                body: "## Approved Cloud Draft\n- Confirmed via cloud gate.\n"
              })
            );
            return;
          }
          writeAnthropicSse(res, "claude-sonnet-4-5", "Anthropic turn reply for ERP workflow.");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => anthropicServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => anthropicServer.close(() => resolve())));
    const anthropicBaseUrl = `http://127.0.0.1:${(anthropicServer.address() as AddressInfo).port}`;

    // Write nodes.json directly so apiKeyEnv is tested without plain apiKey
    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "unloaded-local",
              name: "Unloaded Mini",
              shortName: "Unloaded",
              endpoint: unloadedBaseUrl,
              capabilities: ["llm"],
              defaultModel: "ghost-unloaded-model",
              loadedModels: ["ghost-unloaded-model"],
              contextWindow: 16384,
              maxSlots: 2,
              tier: "small",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "loaded-small-local",
              name: "Loaded Small Local",
              shortName: "Small",
              endpoint: smallLocalBareUrl,
              capabilities: ["llm"],
              defaultModel: "small-4b",
              loadedModels: ["small-4b"],
              contextWindow: 16384,
              maxSlots: 2,
              tier: "small",
              isCloud: false,
              selectableAsPrimary: true,
              apiKeyEnv: envKeyName
            },
            {
              id: "anthropic-cloud",
              name: "Anthropic Cloud",
              shortName: "Claude",
              endpoint: anthropicBaseUrl,
              capabilities: ["llm"],
              defaultModel: "claude-sonnet-4-5",
              loadedModels: ["claude-sonnet-4-5"],
              contextWindow: 32768,
              maxSlots: 4,
              tier: "large",
              isCloud: true,
              selectableAsPrimary: true,
              apiKey: "anth-test-key"
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const token = "w5-fix2-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=${token}`);
    cleanups.push(() => ws.close());

    const cloudConfirms: Array<{ sessionId: string; pauseId: string; nodeId: string }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "cloud_confirmation_required"
      ) {
        cloudConfirms.push({
          sessionId: msg.params.sessionId,
          pauseId: msg.params.update.pauseId,
          nodeId: msg.params.update.nodeId
        });
      }
    });

    // Poll fleet models so unloaded-local has live.lastPolledAt !== null and live.loadedModels === []!
    await sendJsonRpc(ws, "_zivatron/nodes/poll", {});

    // Set cloudConfirmationGate to every_turn so every cloud call requires confirmation
    await sendJsonRpc(ws, "_zivatron/config/update", {
      cloudConfirmationGate: "every_turn",
      preferInBandCompaction: false
    });

    const created = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "anthropic-cloud",
      modelId: "claude-sonnet-4-5"
    });
    const sessionId = created.sessionId;

    // Send Turn 1 containing raw secret patterns & configured host secret (approve the Turn 1 cloud confirmation)
    const turn1Promise = sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: `Configure ERP sync with ${hostDotEnvSecret} and sk-live-rawsecret1234567890abcdef.`,
      seedMode: "manual"
    });
    const turn1Gate = await waitFor(() => cloudConfirms.shift() ?? null);
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: turn1Gate.pauseId,
      action: "approve_cloud"
    });
    await turn1Promise;

    // A) Trigger Compaction (Step 1 local sub-agent):
    // MUST skip unloaded-local (0 calls!), pick loaded-small-local, normalize bare URL to /v1/chat/completions,
    // send Bearer envKeySecret, strip <think>, AND redact secrets pre-outbound!
    const compact1 = await sendJsonRpc<{
      compactionEvent: { text: string; compaction?: { strategy: string; compactionNodeId?: string } };
    }>(ws, "_zivatron/session/compact", {
      sessionId,
      instructions: `Focus on ${hostDotEnvSecret} and sk-ant-inlineleak9876543210fedcba`
    });
    expect(unloadedNodeCalls).toBe(0);
    expect(compact1.compactionEvent.compaction?.strategy).toBe("compaction_subagent");
    expect(compact1.compactionEvent.compaction?.compactionNodeId).toBe("loaded-small-local");
    expect(compact1.compactionEvent.text).not.toContain("INTERNAL_COMPACTION_THOUGHT_777");
    expect(smallLocalReqs).toHaveLength(1);
    expect(smallLocalReqs[0].url).toBe("/v1/chat/completions");
    expect(smallLocalReqs[0].auth).toBe(`Bearer ${envKeySecret}`);
    expect(smallLocalReqs[0].rawBody).not.toContain(hostDotEnvSecret);
    expect(smallLocalReqs[0].rawBody).not.toContain("sk-live-rawsecret1234567890abcdef");
    expect(smallLocalReqs[0].rawBody).not.toContain("sk-ant-inlineleak9876543210fedcba");

    // B) Trigger Evolve Draft while loaded-small-local is loaded -> picks loaded-small-local, skips unloaded-local, redacts hint & transcript pre-outbound!
    const evoLocalStart = await sendJsonRpc<{ draft: { id: string } }>(
      ws,
      "_zivatron/evolve/capture",
      {
        sessionId,
        kind: "memory",
        scope: "workspace",
        hint: `Keep ${hostDotEnvSecret} out of markdown`
      }
    );
    const evoLocalReady = await waitFor(async () => {
      const r = await sendJsonRpc<{ draft: { id: string; status: string; nodeId: string; body: string } }>(
        ws,
        "_zivatron/evolve/draft/get",
        { draftId: evoLocalStart.draft.id }
      );
      return r.draft.status === "ready" ? r.draft : null;
    });
    expect(unloadedNodeCalls).toBe(0);
    expect(evoLocalReady.nodeId).toBe("loaded-small-local");
    expect(evoLocalReady.body).not.toContain("INTERNAL_EVOLVE_THOUGHT_888");
    expect(smallLocalReqs).toHaveLength(2);
    expect(smallLocalReqs[1].rawBody).not.toContain(hostDotEnvSecret);
    await sendJsonRpc(ws, "_zivatron/evolve/draft/cancel", { draftId: evoLocalReady.id });

    // C) Unload loaded-small-local VRAM & re-poll -> ZERO local models remain loaded!
    // Evolve MUST NOT touch unloaded-local AND MUST enforce confirmCloudAccess before posting to anthropic-cloud!
    smallLocalAvailable = false;
    await sendJsonRpc(ws, "_zivatron/nodes/poll", {});

    const anthCountBeforeDeniedEvolve = anthropicRequests.length;
    const evoCloudDeniedStart = await sendJsonRpc<{ draft: { id: string } }>(
      ws,
      "_zivatron/evolve/capture",
      { sessionId, kind: "memory", scope: "workspace" }
    );
    const evoDenyGate = await waitFor(() => cloudConfirms.shift() ?? null);
    expect(evoDenyGate.nodeId).toBe("anthropic-cloud");
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: evoDenyGate.pauseId,
      action: "deny_cloud"
    });
    const evoDeniedDraft = await waitFor(async () => {
      const r = await sendJsonRpc<{ draft: { status: string; error?: string } }>(
        ws,
        "_zivatron/evolve/draft/get",
        { draftId: evoCloudDeniedStart.draft.id }
      );
      return r.draft.status === "error" ? r.draft : null;
    });
    expect(evoDeniedDraft.status).toBe("error");
    // ZERO requests sent to Anthropic when user denied cloud confirmation!
    expect(anthropicRequests.length).toBe(anthCountBeforeDeniedEvolve);
    expect(unloadedNodeCalls).toBe(0);

    // Now approve cloud confirmation for Evolve -> succeeds cleanly on Anthropic cloud node!
    const evoCloudOkStart = await sendJsonRpc<{ draft: { id: string } }>(
      ws,
      "_zivatron/evolve/capture",
      { sessionId, kind: "memory", scope: "workspace" }
    );
    const evoApproveGate = await waitFor(() => cloudConfirms.shift() ?? null);
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: evoApproveGate.pauseId,
      action: "approve_cloud"
    });
    const evoApprovedDraft = await waitFor(async () => {
      const r = await sendJsonRpc<{ draft: { id: string; status: string; name: string } }>(
        ws,
        "_zivatron/evolve/draft/get",
        { draftId: evoCloudOkStart.draft.id }
      );
      return r.draft.status === "ready" ? r.draft : null;
    });
    expect(evoApprovedDraft.name).toBe("cloud-evolve-note");

    // D) Step 2 In-Band Compaction on Anthropic Cloud activeNode:
    // Add one turn first so there is fresh non-compaction history, then test DENY (falls back to deterministic_static with 0 cloud calls)
    // and APPROVE (streams natively through @earendil-works/pi-ai Anthropic /v1/messages)!
    await sendJsonRpc(ws, "_zivatron/config/update", {
      preferInBandCompaction: true
    });
    const turn2Promise = sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Add Q4 warehouse cutoff date to ERP sync.",
      seedMode: "manual"
    });
    const turn2Gate = await waitFor(() => cloudConfirms.shift() ?? null);
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: turn2Gate.pauseId,
      action: "approve_cloud"
    });
    await turn2Promise;

    const anthCountBeforeDeniedCompact = anthropicRequests.length;
    const deniedCompactPromise = sendJsonRpc<{
      compactionEvent: { compaction?: { strategy: string } };
    }>(ws, "_zivatron/session/compact", { sessionId });
    const compactDenyGate = await waitFor(() => cloudConfirms.shift() ?? null);
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: compactDenyGate.pauseId,
      action: "deny_cloud"
    });
    const deniedCompactRes = await deniedCompactPromise;
    expect(anthropicRequests.length).toBe(anthCountBeforeDeniedCompact);
    expect(deniedCompactRes.compactionEvent.compaction?.strategy).toBe("deterministic_static");

    // Add one more turn and APPROVE cloud gate for Anthropic In-Band compaction!
    const turn3Promise = sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Finalize Anthropic in-band compaction test.",
      seedMode: "manual"
    });
    const turn3Gate = await waitFor(() => cloudConfirms.shift() ?? null);
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: turn3Gate.pauseId,
      action: "approve_cloud"
    });
    await turn3Promise;

    const approvedCompactPromise = sendJsonRpc<{
      compactionEvent: { text: string; compaction?: { strategy: string; compactionNodeId?: string } };
    }>(ws, "_zivatron/session/compact", {
      sessionId,
      instructions: `Scrub ${hostDotEnvSecret} before cloud in-band request`
    });
    const compactApproveGate = await waitFor(() => cloudConfirms.shift() ?? null);
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: compactApproveGate.pauseId,
      action: "approve_cloud"
    });
    const approvedCompactRes = await approvedCompactPromise;
    expect(approvedCompactRes.compactionEvent.compaction?.strategy).toBe("active_model_in_band");
    expect(approvedCompactRes.compactionEvent.compaction?.compactionNodeId).toBe("anthropic-cloud");
    expect(approvedCompactRes.compactionEvent.text).toContain("Anthropic In-Band Summary");
    // Verify outbound Anthropic request also had pre-outbound secret redaction!
    const latestAnthReq = anthropicRequests[anthropicRequests.length - 1];
    expect(latestAnthReq.rawBody).not.toContain(hostDotEnvSecret);
  });

  test("3. Preserves session_events tool_result payloads non-destructively on disk while projecting [PRUNED] and [Already loaded in active system prefix] in LLM messages, honors cancel_drop during 65%→80%, and records inspectable subagent_meta_json for Compaction Sub-Agents", async () => {
    const homeDir = createTempDir("ziv-w5-fix3-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const writeSkill = (slug: string, body: string) => {
      const dir = path.join(homeDir, "skills", slug);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "SKILL.md"),
        `---\nname: ${slug}\ndescription: Skill ${slug}\n---\n${body}\n`,
        "utf8"
      );
    };

    writeSkill("kept-tail-skill", "KEPT_TAIL_SKILL_FULL_MARKDOWN_BODY_999");
    writeSkill("dropped-tail-skill", "DROPPED_TAIL_SKILL_FULL_MARKDOWN_BODY_888");
    writeSkill("cancelled-drop-skill", "CANCELLED_DROP_SKILL_FULL_MARKDOWN_BODY_777");

    const primaryReqs: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    let primaryStep = 0;

    const primaryServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-72b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          primaryReqs.push(parsed);
          const idx = primaryStep++;

          if (idx === 0) {
            // Turn 1 crosses 65% (6800 / 10000 = 68%) -> spawns 65% background pre-compaction
            writeSseText(res, "qwen3-72b", "Turn 1 crossed 65% threshold.", 6800);
            return;
          }
          if (idx === 1) {
            // Turn 2 (inside 65% -> 80% verbatim tail!): call load_skill for BOTH kept-tail-skill and dropped-tail-skill
            res.writeHead(200, { "content-type": "text/event-stream" });
            [
              { id: "tc_load_kept", name: "load_skill", arguments: { name: "kept-tail-skill" } },
              { id: "tc_load_drop", name: "load_skill", arguments: { name: "dropped-tail-skill" } }
            ].forEach((tc, tcIdx) => {
              res.write(
                `data: ${JSON.stringify({
                  id: "cmpl-tail-tc",
                  object: "chat.completion.chunk",
                  created: 1,
                  model: "qwen3-72b",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: tcIdx === 0 ? "assistant" : undefined,
                        tool_calls: [
                          {
                            index: tcIdx,
                            id: tc.id,
                            type: "function",
                            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) }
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
                id: "cmpl-tail-tc",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-72b",
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                usage: { prompt_tokens: 7100, completion_tokens: 100, total_tokens: 7200 }
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          if (idx === 2) {
            // Conclude Turn 2 at 74% (still in 65% -> 80% tail)
            writeSseText(res, "qwen3-72b", "Loaded both tail skills at 74%.", 7400);
            return;
          }
          if (idx === 3) {
            // Turn 3 crosses 80% (8500 / 10000 = 85%) -> commits staged pre-compaction!
            writeSseText(res, "qwen3-72b", "Turn 3 crossed 80% snap.", 8500);
            return;
          }
          // Turn 4 (post-compaction): inspect projected messages!
          writeSseText(res, "qwen3-72b", "Turn 4 post-compaction verified.", 2200);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => primaryServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => primaryServer.close(() => resolve())));
    const primaryUrl = `http://127.0.0.1:${(primaryServer.address() as AddressInfo).port}/v1`;

    // Small local compaction node: at 65%, marks cancelled-drop-skill (which was queued dropping at 65%) in drop list!
    const smallServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "mini-4b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        writeJsonCompletion(
          res,
          "mini-4b",
          JSON.stringify({
            summary: "## Prefix Summary\n- Ready for Phase 2.",
            skills: {
              keep: ["kept-tail-skill"],
              drop: ["cancelled-drop-skill", "dropped-tail-skill"]
            },
            memories: { keep: [], drop: [] }
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => smallServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => smallServer.close(() => resolve())));
    const smallUrl = `http://127.0.0.1:${(smallServer.address() as AddressInfo).port}/v1`;

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "primary-72b",
              name: "Primary 72B",
              shortName: "P72B",
              endpoint: primaryUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b",
              loadedModels: ["qwen3-72b"],
              contextWindow: 10000,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "mini-4b-node",
              name: "Mini 4B",
              shortName: "M4B",
              endpoint: smallUrl,
              capabilities: ["llm"],
              defaultModel: "mini-4b",
              loadedModels: ["mini-4b"],
              contextWindow: 16384,
              maxSlots: 2,
              tier: "small",
              isCloud: false,
              selectableAsPrimary: true
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const token = "w5-fix3-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=${token}`);
    cleanups.push(() => ws.close());

    const created = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "primary-72b",
      modelId: "qwen3-72b",
      activeSkills: ["cancelled-drop-skill"]
    });
    const sessionId = created.sessionId;

    // Schedule cancelled-drop-skill for drop BEFORE 65% pre-compaction starts!
    await sendJsonRpc(ws, "_zivatron/session/loadout", {
      sessionId,
      kind: "skill",
      name: "cancelled-drop-skill",
      action: "drop_compact"
    });

    const stagedReady = new Promise<void>((resolve) => {
      const onMsg = (raw: WebSocket.RawData) => {
        const msg = JSON.parse(raw.toString());
        if (
          msg.method === "session/update" &&
          msg.params?.update?.sessionUpdate === "compaction_status_updated" &&
          msg.params.update.contextBudget?.precomputedReady === true
        ) {
          ws.off("message", onMsg);
          resolve();
        }
      };
      ws.on("message", onMsg);
    });

    // Turn 1 -> crosses 65% and stages pre-compaction (whose draft has drop: ["cancelled-drop-skill", "dropped-tail-skill"])
    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Turn 1: reach 68% context",
      seedMode: "manual"
    });
    await stagedReady;

    // DURING 65% -> 80% window:
    // 1) User cancels the scheduled drop on cancelled-drop-skill (dropping -> on)!
    const afterCancelDrop = await sendJsonRpc<{
      session: { activeSkills: string[]; droppingSkills: string[] };
    }>(ws, "_zivatron/session/loadout", {
      sessionId,
      kind: "skill",
      name: "cancelled-drop-skill",
      action: "cancel_drop"
    });
    expect(afterCancelDrop.session.activeSkills).toContain("cancelled-drop-skill");
    expect(afterCancelDrop.session.droppingSkills).not.toContain("cancelled-drop-skill");

    // 2) Turn 2 in 65% -> 80% verbatim tail loads kept-tail-skill and dropped-tail-skill via load_skill tool calls,
    //    and user queues dropped-tail-skill for drop_compact!
    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Turn 2: load tail skills at 74%",
      seedMode: "manual"
    });
    await sendJsonRpc(ws, "_zivatron/session/loadout", {
      sessionId,
      kind: "skill",
      name: "dropped-tail-skill",
      action: "drop_compact"
    });

    // 3) Turn 3 crosses 80% -> commits compaction!
    const turn3 = await sendJsonRpc<{
      session: { activeSkills: string[]; droppingSkills: string[] };
    }>(ws, "session/prompt", {
      sessionId,
      text: "Turn 3: cross 80% snap threshold",
      seedMode: "manual"
    });

    // Verify cancel_drop override kept cancelled-drop-skill ON, kept-tail-skill stayed ON, and dropped-tail-skill was pruned!
    expect(turn3.session.activeSkills).toEqual(
      expect.arrayContaining(["cancelled-drop-skill", "kept-tail-skill"])
    );
    expect(turn3.session.activeSkills).not.toContain("dropped-tail-skill");

    // Verify session_events on disk (`allEvents`) kept the FULL original tool_result payloads untouched (non-destructive!)
    const loaded = await sendJsonRpc<{
      events: Array<{
        id: string;
        kind: string;
        compaction?: {
          compactionChildSessionId?: string;
          prunedSkills?: string[];
          keptSkills?: string[];
        };
      }>;
      allEvents: Array<{
        id: string;
        kind: string;
        toolCallId?: string;
        text: string;
      }>;
      subagents: Array<{ childSessionId: string; role: string; status: string }>;
    }>(ws, "session/load", { sessionId });

    const rawKeptToolResult = loaded.allEvents.find(
      (e) => e.kind === "tool_result" && e.toolCallId === "tc_load_kept"
    )!;
    const rawDroppedToolResult = loaded.allEvents.find(
      (e) => e.kind === "tool_result" && e.toolCallId === "tc_load_drop"
    )!;
    expect(rawKeptToolResult.text).toContain("KEPT_TAIL_SKILL_FULL_MARKDOWN_BODY_999");
    expect(rawDroppedToolResult.text).toContain("DROPPED_TAIL_SKILL_FULL_MARKDOWN_BODY_888");

    // Verify compaction metadata records prunedSkills & compactionChildSessionId, AND subagent_meta_json is populated and inspectable!
    const compactionEv = loaded.events.find((e) => e.kind === "compaction")!;
    expect(compactionEv.compaction?.prunedSkills).toEqual(["dropped-tail-skill"]);
    expect(compactionEv.compaction?.compactionChildSessionId).toBeTruthy();
    const compactionChildId = compactionEv.compaction!.compactionChildSessionId!;
    expect(loaded.subagents.some((s) => s.childSessionId === compactionChildId)).toBe(true);

    const childView = await sendJsonRpc<{
      allEvents: Array<{ role: string; text: string }>;
    }>(ws, "session/load", { sessionId: compactionChildId });
    expect(childView.allEvents.length).toBeGreaterThanOrEqual(2);
    expect(childView.allEvents.some((e) => e.role === "assistant" && e.text.includes("Prefix Summary"))).toBe(true);

    // 4) Turn 4 (post-compaction): inspect exact LLM messages sent to primary-72b!
    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Turn 4: verify projected tail tool results",
      seedMode: "manual"
    });

    const turn4Req = primaryReqs[primaryReqs.length - 1];
    const turn4Sys = String(turn4Req.messages.find((m) => m.role === "system")?.content ?? "");
    const turn4ToolMsgs = turn4Req.messages.filter((m) => m.role === "tool") as Array<{
      tool_call_id?: string;
      content: unknown;
    }>;

    // System prompt has kept-tail-skill and cancelled-drop-skill bodies once, and NOT dropped-tail-skill
    expect(turn4Sys).toContain("KEPT_TAIL_SKILL_FULL_MARKDOWN_BODY_999");
    expect(turn4Sys).toContain("CANCELLED_DROP_SKILL_FULL_MARKDOWN_BODY_777");
    expect(turn4Sys).not.toContain("DROPPED_TAIL_SKILL_FULL_MARKDOWN_BODY_888");

    // Verbatim tail tool_result projections:
    // - tc_load_drop projects to `[PRUNED: dropped-tail-skill — reload if needed]`
    // - tc_load_kept projects to `[Already loaded in active system prefix: kept-tail-skill]` (NOT duplicating the full Markdown body!)
    const projectedKept = JSON.stringify(
      turn4ToolMsgs.find((m) => m.tool_call_id === "tc_load_kept")?.content ?? ""
    );
    const projectedDrop = JSON.stringify(
      turn4ToolMsgs.find((m) => m.tool_call_id === "tc_load_drop")?.content ?? ""
    );
    expect(projectedKept).toContain("[Already loaded in active system prefix: kept-tail-skill]");
    expect(projectedKept).not.toContain("KEPT_TAIL_SKILL_FULL_MARKDOWN_BODY_999");
    expect(projectedDrop).toContain("[PRUNED: dropped-tail-skill — reload if needed]");
    expect(projectedDrop).not.toContain("DROPPED_TAIL_SKILL_FULL_MARKDOWN_BODY_888");
  });

  test("4. Merges existing catalog items in Evolve, deletes superseded monolith on Split save, persists evolve_drafts & inspectable Evolve child sessions across restarts, filters hidden events & queued follow-ups cleanly, and removes undocumented RPC aliases", async () => {
    const homeDir = createTempDir("ziv-w5-fix4-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Pre-seed an existing workspace Memory Module ("billing-handbook") with an existing section that MUST be preserved!
    const existingMemDir = path.join(homeDir, "workspaces", "default", ".harness", "memories");
    fs.mkdirSync(existingMemDir, { recursive: true });
    fs.writeFileSync(
      path.join(existingMemDir, "billing-handbook.md"),
      [
        "---",
        "name: billing-handbook",
        "description: Core client billing handbook",
        "tags:",
        "  - billing",
        "---",
        "## Existing Net-30 Terms",
        "- Legacy retainer clients remain on Net-30 terms."
      ].join("\n"),
      "utf8"
    );

    // Also pre-seed a Z-Bolt mid-turn skill so we can toggle it mid-turn (`loadoutAppend`, `userVisible: false`)
    // and verify hidden loadoutAppend + compaction events + queued follow-ups NEVER trigger false-positive steer heuristics!
    fs.mkdirSync(path.join(homeDir, "skills", "midturn-helper"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "skills", "midturn-helper", "SKILL.md"),
      "---\nname: midturn-helper\ndescription: Mid-turn helper\n---\nHIDDEN_LOADOUT_APPEND_MARKER_555\n",
      "utf8"
    );

    let holdTurn1Gate!: () => void;
    let notifyTurn1Started!: () => void;
    const turn1Started = new Promise<void>((resolve) => {
      notifyTurn1Started = resolve;
    });
    const turn1Gate = new Promise<void>((resolve) => {
      holdTurn1Gate = resolve;
    });

    const evolveWorkerPrompts: string[] = [];
    let mainCallCount = 0;

    const localServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "local-14b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages: Array<{ role: string; content: unknown }>;
          };
          const toText = (c: unknown): string =>
            typeof c === "string"
              ? c
              : Array.isArray(c)
                ? c
                    .map((p) =>
                      typeof p === "string"
                        ? p
                        : p && typeof p === "object" && "text" in p
                          ? String((p as { text?: unknown }).text ?? "")
                          : JSON.stringify(p)
                    )
                    .join("\n")
                : JSON.stringify(c ?? "");
          const sys = toText(parsed.messages.find((m) => m.role === "system")?.content ?? "");
          const lastMsg = parsed.messages[parsed.messages.length - 1];
          const usr = toText(lastMsg?.content ?? "");

          if (sys.includes("Built-In Evolve Sub-Agent")) {
            evolveWorkerPrompts.push(usr);
            // Model picks existing item name `billing-handbook` EVEN WHEN targetName was omitted,
            // merging existing section + oversized new sections so we can also test Split monolith cleanup!
            const hasExistingNet30 = usr.includes("Existing Net-30 Terms");
            const paddedSectionA = Array.from({ length: 820 }, (_, i) => `achRule${i}`).join(" ");
            const paddedSectionB = Array.from({ length: 820 }, (_, i) => `wireRule${i}`).join(" ");
            writeJsonCompletion(
              res,
              "local-14b",
              JSON.stringify({
                name: "billing-handbook",
                description: "Expanded client billing handbook",
                tags: ["billing", "ach"],
                body: [
                  hasExistingNet30
                    ? "## Existing Net-30 Terms\n- Legacy retainer clients remain on Net-30 terms."
                    : "## MISSING_EXISTING_CONTENT",
                  `## ACH Settlement Rules\n${paddedSectionA}`,
                  `## Wire Transfer Rules\n${paddedSectionB}`
                ].join("\n\n")
              })
            );
            return;
          }

          if (usr.includes("Summarize the conversation prefix above")) {
            writeJsonCompletion(
              res,
              "local-14b",
              JSON.stringify({
                summary: "## Compacted Checkpoint Summary",
                skills: { keep: [], drop: [] },
                memories: { keep: [], drop: [] }
              })
            );
            return;
          }

          const idx = mainCallCount++;
          if (idx === 0) {
            notifyTurn1Started();
            void turn1Gate.then(() => {
              writeSseText(res, "local-14b", "Turn 1 neutral status check complete.");
            });
            return;
          }
          writeSseText(res, "local-14b", `Turn ${idx + 1} neutral status check complete.`);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => localServer.close(() => resolve())));
    const localUrl = `http://127.0.0.1:${(localServer.address() as AddressInfo).port}/v1`;

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "local-14b-node",
              name: "Workstation 14B",
              shortName: "WS14",
              endpoint: localUrl,
              capabilities: ["llm"],
              defaultModel: "local-14b",
              loadedModels: ["local-14b"],
              contextWindow: 32768,
              maxSlots: 4,
              tier: "medium",
              isCloud: false,
              selectableAsPrimary: true
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const token = "w5-fix4-token";
    let server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    let serverClosed = false;
    cleanups.push(async () => {
      if (!serverClosed) await server.close();
    });

    let ws = await openWebSocket(`${server.wsUrl}/acp?token=${token}`);
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    });

    // Use cold heuristic watcher (`jevRouterResidency: "on_demand"`) so ANY false-positive steer count >= 1 would emit a heuristic suggestion!
    await sendJsonRpc(ws, "_zivatron/config/update", {
      defaultNodeId: "local-14b-node",
      jevRouterResidency: "on_demand",
      evolveWatcherEnabled: true
    });

    // A) Verify undocumented `inBandCompaction` config alias is ignored
    const cfgRes = await sendJsonRpc<{ config: { preferInBandCompaction?: boolean } }>(
      ws,
      "_zivatron/config/update",
      { inBandCompaction: true }
    );
    expect(Boolean(cfgRes.config.preferInBandCompaction)).toBe(false);

    const created = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "local-14b-node",
      modelId: "local-14b"
    });
    const sessionId = created.sessionId;

    // B) Start Turn 1, inject a hidden Z-Bolt mid-turn loadoutAppend (`enable` skill) AND a `queueFollowUp` (NOT a steer!)
    const turn1AndFollowUpPromise = sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Check current ACH settlement status.",
      seedMode: "manual"
    });
    await turn1Started;

    // Toggle skill ON mid-turn (creates hidden userVisible=false loadoutAppend event)
    await sendJsonRpc(ws, "_zivatron/session/loadout", {
      sessionId,
      kind: "skill",
      name: "midturn-helper",
      action: "enable"
    });
    // Queue a Follow-Up turn (NOT a mid-turn steer!)
    const queued = await sendJsonRpc<{ accepted: boolean; queuedCount: number }>(
      ws,
      "_zivatron/turn/followup",
      {
        sessionId,
        text: "Also check international wire cutoff times."
      }
    );
    expect(queued.accepted).toBe(true);

    holdTurn1Gate();
    await turn1AndFollowUpPromise;

    // Give post-turn watcher microtask a moment, then verify ZERO false-positive steer suggestions were emitted!
    await new Promise((r) => setTimeout(r, 60));
    const evoAfterFollowUp = await sendJsonRpc<{
      suggestions: Array<{ sessionId: string; reason: string }>;
    }>(ws, "_zivatron/evolve/state", {});
    expect(
      evoAfterFollowUp.suggestions.filter((s) => s.sessionId === sessionId)
    ).toHaveLength(0);

    // C) Verify undocumented `"session/compact"` RPC alias returns -32601 Method not found, while `"_zivatron/session/compact"` works!
    await expect(
      sendJsonRpc(ws, "session/compact", { sessionId })
    ).rejects.toMatchObject({ code: -32601 });

    await sendJsonRpc(ws, "_zivatron/session/compact", { sessionId });

    // Add one post-compaction turn so session events contain both a `compaction` event and a real user/assistant turn
    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Add domestic ACH & international wire rules to our billing handbook.",
      seedMode: "manual"
    });

    // D) Launch Evolve WITHOUT targetName -> existing `billing-handbook` content is supplied in prompt,
    //    AND hidden `loadoutAppend` + `compaction` events are excluded from the Evolve sub-agent prompt!
    const captureRes = await sendJsonRpc<{ draft: { id: string } }>(
      ws,
      "_zivatron/evolve/capture",
      {
        sessionId,
        kind: "memory",
        scope: "workspace"
      }
    );

    const readyDraft = await waitFor(async () => {
      const r = await sendJsonRpc<{
        draft: {
          id: string;
          status: string;
          error?: string;
          action: string;
          name: string;
          body: string;
          childSessionId?: string | null;
          budgetWarning?: {
            exceeded: boolean;
            suggestedSplit: Array<{
              name: string;
              description: string;
              tags: string[];
              body: string;
            }>;
          } | null;
        };
      }>(ws, "_zivatron/evolve/draft/get", { draftId: captureRes.draft.id });
      if (r.draft.status === "error") {
        throw new Error(`Unexpected draft error: ${r.draft.error}`);
      }
      return r.draft.status === "ready" ? r.draft : null;
    });

    expect(evolveWorkerPrompts).toHaveLength(1);
    expect(evolveWorkerPrompts[0]).toContain("Existing Net-30 Terms");
    expect(evolveWorkerPrompts[0]).not.toContain("HIDDEN_LOADOUT_APPEND_MARKER_555");
    expect(evolveWorkerPrompts[0]).not.toContain("Context Compaction Checkpoint");
    expect(readyDraft.action).toBe("update");
    expect(readyDraft.body).toContain("Existing Net-30 Terms");
    expect(readyDraft.childSessionId).toBeTruthy();

    // E) Restart AgentHostServer on the SAME homeDir -> verify `evolve_drafts` AND linked Evolve child session transcript survive restart!
    ws.close();
    await server.close();
    serverClosed = true;

    server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    serverClosed = false;
    ws = await openWebSocket(`${server.wsUrl}/acp?token=${token}`);

    const stateAfterRestart = await sendJsonRpc<{
      activeDrafts: Array<{ id: string; name: string; childSessionId?: string | null }>;
    }>(ws, "_zivatron/evolve/state", {});
    expect(stateAfterRestart.activeDrafts.some((d) => d.id === readyDraft.id)).toBe(true);

    const draftAfterRestart = await sendJsonRpc<{
      draft: {
        id: string;
        body: string;
        childSessionId?: string | null;
        budgetWarning?: {
          suggestedSplit: Array<{
            name: string;
            description: string;
            tags: string[];
            body: string;
          }>;
        } | null;
      };
    }>(ws, "_zivatron/evolve/draft/get", { draftId: readyDraft.id });
    expect(draftAfterRestart.draft.body).toContain("Existing Net-30 Terms");

    // Inspect the linked Evolve child session transcript via session/load & _zivatron/subagents/list!
    const parentSubagents = await sendJsonRpc<{
      subagents: Array<{ childSessionId: string; role: string }>;
    }>(ws, "_zivatron/subagents/list", { parentSessionId: sessionId });
    expect(
      parentSubagents.subagents.some(
        (s) => s.childSessionId === readyDraft.childSessionId
      )
    ).toBe(true);

    const evolveChildSession = await sendJsonRpc<{
      session: { parentSessionId: string | null };
      allEvents: Array<{ role: string; text: string }>;
    }>(ws, "session/load", { sessionId: readyDraft.childSessionId! });
    expect(evolveChildSession.session.parentSessionId).toBe(sessionId);
    expect(evolveChildSession.allEvents.length).toBeGreaterThanOrEqual(2);

    // F) Save in Split mode when updating existing `billing-handbook` monolith -> writes split sub-modules AND deletes superseded `billing-handbook.md`!
    const splitSaveRes = await sendJsonRpc<{
      savedItems: Array<{ name: string; filePath: string }>;
      catalog: { memories: Array<{ name: string }> };
    }>(ws, "_zivatron/evolve/draft/save", {
      draftId: readyDraft.id,
      scope: "workspace",
      name: "billing-handbook",
      description: "Expanded client billing handbook",
      body: draftAfterRestart.draft.body,
      splitModules: draftAfterRestart.draft.budgetWarning!.suggestedSplit
    });

    expect(splitSaveRes.savedItems.length).toBeGreaterThanOrEqual(2);
    // Original monolith `billing-handbook` MUST NOT remain duplicated in the catalog or on disk!
    expect(
      splitSaveRes.catalog.memories.some((m) => m.name === "billing-handbook")
    ).toBe(false);
    expect(
      fs.existsSync(path.join(existingMemDir, "billing-handbook.md"))
    ).toBe(false);
  }, 15000);
});
