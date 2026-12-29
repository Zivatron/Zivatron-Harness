import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startAgentHostServer } from "../src/index.js";

interface CapturedChatRequest {
  model: string;
  messages: Array<{ role: string; content: unknown }>;
  stream?: boolean;
  keep_alive?: number;
}

type NodeReplySpec =
  | { kind: "json"; content: string; delayMs?: number }
  | { kind: "sse"; chunks: string[]; delayMs?: number }
  | { kind: "error"; statusCode: number; message: string };

async function startScriptedNode(options: {
  models: Array<{ id: string; loaded?: boolean; state?: string }>;
  replies?: NodeReplySpec[];
  defaultReplyText?: string;
}): Promise<{
  baseUrl: string;
  requests: CapturedChatRequest[];
  enqueue: (spec: NodeReplySpec) => void;
  close: () => Promise<void>;
}> {
  const requests: CapturedChatRequest[] = [];
  const queue: NodeReplySpec[] = [...(options.replies ?? [])];

  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: options.models.map((m) => ({ object: "model", ...m }))
        })
      );
      return;
    }

    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const bodyChunks: Buffer[] = [];
      req.on("data", (c: Buffer) => bodyChunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(
          Buffer.concat(bodyChunks).toString("utf8")
        ) as CapturedChatRequest;
        requests.push(parsed);

        const next: NodeReplySpec = queue.shift() ?? {
          kind: "sse",
          chunks: [options.defaultReplyText ?? "OK"]
        };

        const respond = () => {
          if (next.kind === "error") {
            res.writeHead(next.statusCode, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: next.message } }));
            return;
          }

          if (next.kind === "json" && parsed.stream === false) {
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
                    message: { role: "assistant", content: next.content },
                    finish_reason: "stop"
                  }
                ],
                usage: { prompt_tokens: 64, completion_tokens: 24, total_tokens: 88 }
              })
            );
            return;
          }

          const chunks = next.kind === "json" ? [next.content] : next.chunks;
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive"
          });
          chunks.forEach((delta, idx) => {
            res.write(
              `data: ${JSON.stringify({
                id: `chatcmpl-${requests.length}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    delta: idx === 0 ? { role: "assistant", content: delta } : { content: delta },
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
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 96, completion_tokens: 18, total_tokens: 114 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
        };

        if (next.kind !== "error" && next.delayMs && next.delayMs > 0) {
          setTimeout(respond, next.delayMs);
        } else {
          respond();
        }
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
    enqueue: (spec) => queue.push(spec),
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileEnsuringDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function openWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", (err) => reject(err));
  });
}

function sendJsonRpc<T = unknown>(
  ws: WebSocket,
  method: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  const id = `${method}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise<T>((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id === id) {
        ws.off("message", onMessage);
        if (msg.error) {
          reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        } else {
          resolve(msg.result as T);
        }
      }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

function extractMessagesText(req: CapturedChatRequest): string {
  return req.messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

function extractSystemPrompt(req: CapturedChatRequest): string {
  const sys = req.messages.find((m) => m.role === "system");
  if (!sys) return "";
  return typeof sys.content === "string" ? sys.content : JSON.stringify(sys.content);
}

async function viWaitFor(assertion: () => void, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      assertion();
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  throw lastErr;
}

describe("Seam 1: JEV Router (Auto-Seed / Manual-Seed), Small-Task Watcher & Cache-Aware Loadout", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("Auto-Seed invokes the 2B-4B JEV Router once at session start with Client Context, Manual-Seed pins, live loaded-only nodes, and 1-line catalog summaries, while full Manual-Seed bypasses the router completely", async () => {
    const routerSidecar = await startScriptedNode({
      models: [{ id: "qwen3-3b-router", loaded: true }],
      replies: [
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "acme-ops",
            operatingMode: "business-ops",
            nodeId: "lm-studio",
            modelId: "qwen3-14b-instruct",
            complexity: "medium",
            skillIds: ["invoice-audit"],
            memoryIds: ["acme-suppliers"],
            reason: "Supplier quote audit requires business-ops mode and supplier baseline memory"
          })
        },
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default", // should be overridden by pinned workspaceId: "acme-ops"
            operatingMode: "default", // should be overridden by pinned operatingMode: "business-ops"
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            complexity: "large",
            skillIds: ["invoice-audit"],
            memoryIds: [], // pinned memory "freight-rates" must still be preserved!
            reason: "Expanded partial pins onto heavy 72B node"
          })
        }
      ]
    });
    cleanups.push(() => routerSidecar.close());

    const lmStudioNode = await startScriptedNode({
      models: [
        { id: "qwen3-14b-instruct", state: "loaded" },
        { id: "llama3-70b-cold-unloaded", state: "not-loaded" }
      ],
      defaultReplyText: "Audited quotes on LM Studio 14B."
    });
    cleanups.push(() => lmStudioNode.close());

    const dgxNode = await startScriptedNode({
      models: [{ id: "qwen3-72b-fp8", state: "loaded" }],
      defaultReplyText: "Executed on DGX Spark 72B."
    });
    cleanups.push(() => dgxNode.close());

    const homeDir = createTempDir("zivatron-jev-c1-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "ENVIRONMENT.md"),
      "# Environment Manifest\nOwner: Simon at Acme Co."
    );
    writeFileEnsuringDir(
      path.join(homeDir, "modes", "business-ops.md"),
      "# Operating Mode: business-ops\nAlways double-check Net-30 supplier margins."
    );
    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "acme-ops", ".harness", "workspace.json"),
      JSON.stringify({ localOnly: true }, null, 2)
    );
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "invoice-audit", "SKILL.md"),
      `---\nname: invoice-audit\ndescription: Compare vendor invoice line items against baseline rates\ntags: [finance, ops]\n---\nFULL_SKILL_BODY_SECRET_MARKER_INVOICE_AUDIT`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "git-bisect", "SKILL.md"),
      `---\nname: git-bisect\ndescription: Binary search git commit history for regressions\n---\nFULL_SKILL_BODY_GIT_BISECT`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "acme-suppliers.md"),
      `---\nname: acme-suppliers\ndescription: Approved Q1 packaging suppliers and Net-30 unit baselines\n---\nFULL_MEMORY_BODY_ACME_SUPPLIERS`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "freight-rates.md"),
      `---\nname: freight-rates\ndescription: Regional LTL pallet rates and fuel surcharge caps\n---\nFULL_MEMORY_BODY_FREIGHT_RATES`
    );

    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-sidecar-3b",
            name: "Managed Sidecar · JEV 3B",
            shortName: "JEV 3B",
            endpoint: routerSidecar.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-3b-router",
            loadedModels: ["qwen3-3b-router"],
            contextWindow: 16384,
            maxSlots: 4,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          },
          {
            id: "lm-studio",
            name: "Workstation · LM Studio",
            shortName: "LM Studio",
            endpoint: lmStudioNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b-instruct",
            loadedModels: ["qwen3-14b-instruct", "llama3-70b-cold-unloaded"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "dgx-spark",
            name: "DGX Spark · TensorRT-LLM",
            shortName: "DGX Spark",
            endpoint: dgxNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "jev-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=jev-token`);
    cleanups.push(() => ws.close());

    // Poll fleet first so live loaded-only models filter out llama3-70b-cold-unloaded!
    await sendJsonRpc(ws, "_zivatron/config/update", { evolveWatcherEnabled: false });
    await sendJsonRpc(ws, "_zivatron/nodes/poll", {});

    // 1. Auto-Seed session start from general inbox with Client Context hint
    const createdAuto = await sendJsonRpc<{
      sessionId: string;
      session: { seedMode: string; complexity: string | null };
    }>(ws, "session/new", {
      seedMode: "auto",
      clientContext: { device: "desktop", formFactor: "3-zone-workbench" }
    });
    expect(createdAuto.session.seedMode).toBe("auto");

    const updates: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "session/update" && msg.params?.sessionId === createdAuto.sessionId) {
        updates.push(msg.params.update);
      }
    });

    const turn1 = await sendJsonRpc<{
      stopReason: string;
      session: {
        workspaceId: string;
        operatingMode: string;
        nodeId: string;
        modelId: string;
        complexity: string;
        seedMode: string;
        activeSkills: string[];
        activeMemories: string[];
      };
      assistantEvent: { text: string; nodeId: string; modelId: string };
    }>(ws, "session/prompt", {
      sessionId: createdAuto.sessionId,
      text: "Audit our Q1 supplier invoices against Net-30 baselines"
    });

    expect(routerSidecar.requests).toHaveLength(1);
    const routerPromptText = extractMessagesText(routerSidecar.requests[0]);
    // Verify JEV Router received opening prompt, Client Context, live loaded-only nodes (NOT cold unloaded or non-primary sidecar), and 1-line descriptions (NOT full markdown bodies!)
    expect(routerPromptText).toContain("Audit our Q1 supplier invoices against Net-30 baselines");
    expect(routerPromptText).toContain("3-zone-workbench");
    expect(routerPromptText).toContain("qwen3-14b-instruct");
    expect(routerPromptText).not.toContain("llama3-70b-cold-unloaded");
    expect(routerPromptText).not.toContain("jev-sidecar-3b");
    expect(routerPromptText).toContain("Compare vendor invoice line items against baseline rates");
    expect(routerPromptText).toContain("Approved Q1 packaging suppliers and Net-30 unit baselines");
    expect(routerPromptText).not.toContain("FULL_SKILL_BODY_SECRET_MARKER_INVOICE_AUDIT");
    expect(routerPromptText).not.toContain("FULL_MEMORY_BODY_ACME_SUPPLIERS");

    // Verify chosen loadout and complexity applied to session and target node inference
    expect(turn1.session.workspaceId).toBe("acme-ops");
    expect(turn1.session.operatingMode).toBe("business-ops");
    expect(turn1.session.nodeId).toBe("lm-studio");
    expect(turn1.session.modelId).toBe("qwen3-14b-instruct");
    expect(turn1.session.complexity).toBe("medium");
    expect(turn1.session.activeSkills).toEqual(["invoice-audit"]);
    expect(turn1.session.activeMemories).toEqual(["acme-suppliers"]);
    expect(turn1.assistantEvent.nodeId).toBe("lm-studio");
    expect(updates.some((u) => u.sessionUpdate === "jev_route_completed")).toBe(true);

    // Verify main node received the full 4-tier byte-stable prompt hierarchy with selected items + names-only unloaded index
    expect(lmStudioNode.requests).toHaveLength(1);
    const mainSysPrompt = extractSystemPrompt(lmStudioNode.requests[0]);
    expect(mainSysPrompt).toContain("# Operating Mode: business-ops");
    expect(mainSysPrompt).toContain("FULL_SKILL_BODY_SECRET_MARKER_INVOICE_AUDIT");
    expect(mainSysPrompt).toContain("FULL_MEMORY_BODY_ACME_SUPPLIERS");
    expect(mainSysPrompt).toContain("git-bisect");
    expect(mainSysPrompt).not.toContain("FULL_SKILL_BODY_GIT_BISECT");

    // 2. Partial Manual-Seed constraints passed into Auto-Seed
    const partialAuto = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      seedMode: "auto",
      manualSeed: {
        workspaceId: "acme-ops",
        operatingMode: "business-ops",
        activeMemories: ["freight-rates"]
      }
    });

    const partialTurn = await sendJsonRpc<{
      session: {
        workspaceId: string;
        operatingMode: string;
        nodeId: string;
        modelId: string;
        complexity: string;
        activeSkills: string[];
        activeMemories: string[];
      };
    }>(ws, "session/prompt", {
      sessionId: partialAuto.sessionId,
      text: "Check pallet freight surcharges alongside Q1 vendor invoices"
    });

    expect(routerSidecar.requests).toHaveLength(2);
    const partialRouterText = extractMessagesText(routerSidecar.requests[1]);
    expect(partialRouterText).toContain("freight-rates");
    expect(partialTurn.session.workspaceId).toBe("acme-ops");
    expect(partialTurn.session.operatingMode).toBe("business-ops");
    expect(partialTurn.session.nodeId).toBe("dgx-spark");
    expect(partialTurn.session.complexity).toBe("large");
    expect(partialTurn.session.activeSkills).toEqual(["invoice-audit"]);
    expect(partialTurn.session.activeMemories).toEqual(["freight-rates"]);

    // 3. Full Manual-Seed bypasses the JEV Router completely (0 additional router requests)
    const fullManual = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      seedMode: "manual",
      workspaceId: "acme-ops",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8",
      operatingMode: "business-ops",
      activeSkills: ["git-bisect"],
      activeMemories: ["acme-suppliers"]
    });

    const manualTurn = await sendJsonRpc<{
      session: {
        seedMode: string;
        workspaceId: string;
        nodeId: string;
        modelId: string;
        operatingMode: string;
        activeSkills: string[];
        activeMemories: string[];
      };
    }>(ws, "session/prompt", {
      sessionId: fullManual.sessionId,
      text: "Run manual pinned session without JEV Router"
    });

    expect(routerSidecar.requests).toHaveLength(2); // Zero new calls to JEV Router!
    expect(manualTurn.session.seedMode).toBe("manual");
    expect(manualTurn.session.nodeId).toBe("dgx-spark");
    expect(manualTurn.session.activeSkills).toEqual(["git-bisect"]);
    expect(manualTurn.session.activeMemories).toEqual(["acme-suppliers"]);
  });

  test("never fails open silently when JEV Router errors or times out (recovering via Retry or Manual-Seed), supports always-warm vs on-demand residency, and blocks cloud router fallback in Local-Only Workspaces", async () => {
    const localRouter = await startScriptedNode({
      models: [{ id: "qwen3-3b-router", loaded: true }],
      replies: [
        // 1st attempt: HTTP 503 error
        { kind: "error", statusCode: 503, message: "Sidecar model loading failed" },
        // 2nd attempt (after Retry): succeeds!
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            complexity: "medium",
            skillIds: ["git-bisect"],
            memoryIds: [],
            reason: "Recovered on retry"
          })
        },
        // 3rd attempt: slow response exceeding 45ms timeout -> triggers timeout modal -> user enters via Manual-Seed
        {
          kind: "json",
          delayMs: 300,
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            complexity: "small",
            skillIds: [],
            memoryIds: []
          })
        },
        // 4th attempt (standard workspace with cloud fallback configured): local fails -> cloud fallback succeeds
        { kind: "error", statusCode: 502, message: "Local router offline" },
        // 5th attempt (Local-Only workspace with cloud fallback configured): local fails -> cloud fallback hard-blocked!
        { kind: "error", statusCode: 502, message: "Local router offline in confidential ws" }
      ]
    });
    cleanups.push(() => localRouter.close());

    const cloudRouterFallback = await startScriptedNode({
      models: [{ id: "gpt-4o-mini", loaded: true }],
      replies: [
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            complexity: "medium",
            skillIds: [],
            memoryIds: [],
            reason: "Routed via fast cloud fallback"
          })
        }
      ]
    });
    cleanups.push(() => cloudRouterFallback.close());

    const dgxNode = await startScriptedNode({
      models: [{ id: "qwen3-72b-fp8", loaded: true }],
      defaultReplyText: "DGX response."
    });
    cleanups.push(() => dgxNode.close());

    const homeDir = createTempDir("zivatron-jev-c2-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "skills", "git-bisect", "SKILL.md"),
      `---\nname: git-bisect\ndescription: Find regressions with git bisect\n---\n# Git Bisect`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "confidential-tax", ".harness", "workspace.json"),
      JSON.stringify({ localOnly: true }, null, 2)
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "local-router-3b",
            name: "Local JEV 3B",
            shortName: "JEV 3B",
            endpoint: localRouter.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-3b-router",
            loadedModels: ["qwen3-3b-router"],
            contextWindow: 16384,
            maxSlots: 2,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          },
          {
            id: "cloud-router-fast",
            name: "Cloud Fast Router",
            shortName: "Cloud Mini",
            endpoint: cloudRouterFallback.baseUrl,
            capabilities: ["llm"],
            defaultModel: "gpt-4o-mini",
            loadedModels: ["gpt-4o-mini"],
            contextWindow: 128000,
            maxSlots: 4,
            tier: "small",
            isCloud: true,
            selectableAsPrimary: false,
            apiKey: "sk-cloud-router-key"
          },
          {
            id: "dgx-spark",
            name: "DGX Spark",
            shortName: "DGX Spark",
            endpoint: dgxNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "jev-c2-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=jev-c2-token`);
    cleanups.push(() => ws.close());

    // Configure on_demand residency & 45ms timeout first (without cloud fallback)
    await sendJsonRpc(ws, "_zivatron/config/update", {
      jevRouterNodeId: "local-router-3b",
      jevRouterResidency: "on_demand",
      jevRouterTimeoutMs: 45,
      evolveWatcherEnabled: false
    });

    const routerFailures: Array<{
      sessionId: string;
      pauseId: string;
      reason: string;
      isTimeout: boolean;
    }> = [];
    const cloudConfirmations: Array<{
      sessionId: string;
      pauseId: string;
      nodeId: string;
    }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "jev_router_failed"
      ) {
        routerFailures.push({
          sessionId: msg.params.sessionId,
          ...msg.params.update
        });
      }
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "cloud_confirmation_required"
      ) {
        cloudConfirmations.push({
          sessionId: msg.params.sessionId,
          ...msg.params.update
        });
      }
    });

    // 1. Router HTTP 503 failure -> pauses without calling DGX Spark -> Retry succeeds
    const s1 = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", { seedMode: "auto" });
    const p1Promise = sendJsonRpc<{
      session: { activeSkills: string[]; complexity: string };
    }>(ws, "session/prompt", {
      sessionId: s1.sessionId,
      text: "Investigate regression in billing worker"
    });

    await viWaitFor(() => expect(routerFailures.length).toBe(1));
    expect(routerFailures[0].isTimeout).toBe(false);
    expect(dgxNode.requests).toHaveLength(0); // Never failed open!
    expect(localRouter.requests[0].keep_alive).toBe(0); // on_demand residency!

    // Switch residency to always_warm and click Retry
    await sendJsonRpc(ws, "_zivatron/config/update", {
      jevRouterResidency: "always_warm",
      jevRouterTimeoutMs: 2000
    });
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: routerFailures[0].pauseId,
      action: "retry_router"
    });

    const p1 = await p1Promise;
    expect(localRouter.requests[1].keep_alive).toBe(-1); // always_warm residency!
    expect(p1.session.activeSkills).toEqual(["git-bisect"]);
    expect(dgxNode.requests).toHaveLength(1);

    // 2. Router Timeout -> pauses with isTimeout: true -> user enters immediately via Manual-Seed
    await sendJsonRpc(ws, "_zivatron/config/update", { jevRouterTimeoutMs: 45 });
    const s2 = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", { seedMode: "auto" });
    const p2Promise = sendJsonRpc<{
      session: { seedMode: string; nodeId: string; activeSkills: string[] };
    }>(ws, "session/prompt", {
      sessionId: s2.sessionId,
      text: "Urgent hotfix check"
    });

    await viWaitFor(() => expect(routerFailures.length).toBe(2));
    expect(routerFailures[1].isTimeout).toBe(true);
    expect(dgxNode.requests).toHaveLength(1); // Still hasn't failed open!

    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: routerFailures[1].pauseId,
      action: "manual_seed",
      manualSeed: {
        nodeId: "dgx-spark",
        modelId: "qwen3-72b-fp8",
        activeSkills: ["git-bisect"]
      }
    });

    const p2 = await p2Promise;
    expect(p2.session.seedMode).toBe("manual");
    expect(p2.session.nodeId).toBe("dgx-spark");
    expect(p2.session.activeSkills).toEqual(["git-bisect"]);
    expect(dgxNode.requests).toHaveLength(2);

    // 3. Optional cloud fallback works in Standard Workspace, but is HARD-BLOCKED in Local-Only Workspace
    await sendJsonRpc(ws, "_zivatron/config/update", {
      jevRouterTimeoutMs: 2000,
      jevRouterCloudFallbackNodeId: "cloud-router-fast"
    });

    const s3 = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "auto"
    });
    const p3Promise = sendJsonRpc<{
      session: { routeTrace?: { usedCloudFallback: boolean; routerNodeId: string } };
    }>(ws, "session/prompt", {
      sessionId: s3.sessionId,
      text: "Standard workspace task using cloud router fallback"
    });
    await viWaitFor(() => expect(cloudConfirmations.length).toBe(1));
    expect(cloudConfirmations[0].nodeId).toBe("cloud-router-fast");
    expect(cloudRouterFallback.requests).toHaveLength(0); // Blocked until user approves cloud gate!
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: cloudConfirmations[0].pauseId,
      action: "approve_cloud"
    });
    const p3 = await p3Promise;
    expect(cloudRouterFallback.requests).toHaveLength(1);
    expect(cloudRouterFallback.requests[0].keep_alive).toBeUndefined(); // Never send Ollama keep_alive to cloud!
    expect(p3.session.routeTrace?.usedCloudFallback).toBe(true);
    expect(p3.session.routeTrace?.routerNodeId).toBe("cloud-router-fast");

    // Now in Local-Only workspace confidential-tax -> cloud fallback MUST NOT be called!
    const s4 = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "confidential-tax",
      seedMode: "auto"
    });
    const p4Promise = sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: s4.sessionId,
      text: "Confidential Q1 payroll tax ledger"
    });

    await viWaitFor(() => expect(routerFailures.length).toBe(3));
    expect(cloudRouterFallback.requests).toHaveLength(1); // Zero additional cloud calls!

    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: routerFailures[2].pauseId,
      action: "hold"
    });
    const p4 = await p4Promise;
    expect(p4.stopReason).toBe("held");
  });

  test("escalates small sessions to heavy orchestrator Hardware Nodes when follow-up turns pivot to complex multi-step work, while medium and large sessions perform zero per-turn router calls", async () => {
    const routerSidecar = await startScriptedNode({
      models: [{ id: "qwen3-3b-router", loaded: true }],
      replies: [
        // Session A Turn 1: Auto-Seed routes as 'small' to fast-4b
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "fast-4b",
            modelId: "qwen3-4b-fast",
            complexity: "small",
            skillIds: [],
            memoryIds: [],
            reason: "Quick factual lookup"
          })
        },
        // Session A Turn 2: follow-up remains 'small' (no escalation)
        {
          kind: "json",
          content: JSON.stringify({
            escalate: false,
            complexity: "small",
            reason: "Still a quick follow-up question"
          })
        },
        // Session A Turn 3: follow-up pivots to complex multi-step architecture -> escalates to dgx-spark (large)!
        {
          kind: "json",
          content: JSON.stringify({
            escalate: true,
            complexity: "large",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            reason: "Pivoted to multi-module refactor and migration plan"
          })
        },
        // Session B Turn 1: Auto-Seed routes as 'medium'
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "lm-studio-14b",
            modelId: "qwen3-14b",
            complexity: "medium",
            skillIds: [],
            memoryIds: [],
            reason: "Medium analysis task"
          })
        },
        // Session C Turn 1: Auto-Seed routes as 'large'
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            complexity: "large",
            skillIds: [],
            memoryIds: [],
            reason: "Large architecture task"
          })
        }
      ]
    });
    cleanups.push(() => routerSidecar.close());

    const fast4bNode = await startScriptedNode({
      models: [{ id: "qwen3-4b-fast", loaded: true }],
      defaultReplyText: "Quick 4B answer."
    });
    cleanups.push(() => fast4bNode.close());

    const medium14bNode = await startScriptedNode({
      models: [{ id: "qwen3-14b", loaded: true }],
      defaultReplyText: "14B medium answer."
    });
    cleanups.push(() => medium14bNode.close());

    const dgx72bNode = await startScriptedNode({
      models: [{ id: "qwen3-72b-fp8", loaded: true }],
      defaultReplyText: "72B orchestrator answer."
    });
    cleanups.push(() => dgx72bNode.close());

    const homeDir = createTempDir("zivatron-jev-c3-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-router-3b",
            name: "JEV Sidecar 3B",
            shortName: "JEV 3B",
            endpoint: routerSidecar.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-3b-router",
            loadedModels: ["qwen3-3b-router"],
            contextWindow: 16384,
            maxSlots: 4,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          },
          {
            id: "fast-4b",
            name: "Mini Node 4B",
            shortName: "Mini 4B",
            endpoint: fast4bNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-4b-fast",
            loadedModels: ["qwen3-4b-fast"],
            contextWindow: 32768,
            maxSlots: 2,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "lm-studio-14b",
            name: "Workstation 14B",
            shortName: "LM Studio",
            endpoint: medium14bNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b",
            loadedModels: ["qwen3-14b"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "dgx-spark",
            name: "DGX Spark 72B",
            shortName: "DGX Spark",
            endpoint: dgx72bNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "jev-c3-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=jev-c3-token`);
    cleanups.push(() => ws.close());
    await sendJsonRpc(ws, "_zivatron/config/update", { evolveWatcherEnabled: false });

    const escalations: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "session/update" && msg.params?.update?.sessionUpdate === "jev_escalated") {
        escalations.push(msg.params.update);
      }
    });

    // Session A: starts small -> stays small on Turn 2 -> escalates to large on Turn 3 -> zero watcher calls on Turn 4!
    const sessSmall = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      seedMode: "auto"
    });

    const a1 = await sendJsonRpc<{
      session: { nodeId: string; complexity: string };
    }>(ws, "session/prompt", {
      sessionId: sessSmall.sessionId,
      text: "What time is our warehouse shipping cutoff?"
    });
    expect(a1.session.complexity).toBe("small");
    expect(a1.session.nodeId).toBe("fast-4b");
    expect(fast4bNode.requests).toHaveLength(1);
    expect(routerSidecar.requests).toHaveLength(1);

    const a2 = await sendJsonRpc<{
      session: { nodeId: string; complexity: string };
    }>(ws, "session/prompt", {
      sessionId: sessSmall.sessionId,
      text: "And on Fridays?"
    });
    expect(a2.session.complexity).toBe("small");
    expect(a2.session.nodeId).toBe("fast-4b");
    expect(fast4bNode.requests).toHaveLength(2);
    expect(routerSidecar.requests).toHaveLength(2);

    const a3 = await sendJsonRpc<{
      session: { nodeId: string; modelId: string; complexity: string };
      assistantEvent: { nodeId: string; modelId: string };
    }>(ws, "session/prompt", {
      sessionId: sessSmall.sessionId,
      text: "Now design a complete multi-warehouse ERP inventory sync architecture and migration plan"
    });
    expect(routerSidecar.requests).toHaveLength(3);
    expect(a3.session.complexity).toBe("large");
    expect(a3.session.nodeId).toBe("dgx-spark");
    expect(a3.session.modelId).toBe("qwen3-72b-fp8");
    expect(a3.assistantEvent.nodeId).toBe("dgx-spark");
    expect(dgx72bNode.requests).toHaveLength(1);
    expect(escalations).toHaveLength(1);
    // Byte-stable system prompt preserved across escalation!
    expect(extractSystemPrompt(dgx72bNode.requests[0])).toBe(
      extractSystemPrompt(fast4bNode.requests[0])
    );

    // Turn 4 on Session A (now 'large') -> ZERO router invocations!
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sessSmall.sessionId,
      text: "Add rollback steps for phase 2"
    });
    expect(routerSidecar.requests).toHaveLength(3); // Unchanged!
    expect(dgx72bNode.requests).toHaveLength(2);

    // Session B ('medium'): Turn 1 invokes router once; Turn 2 & Turn 3 invoke router ZERO times!
    const sessMed = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      seedMode: "auto"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sessMed.sessionId,
      text: "Summarize Q1 vendor performance"
    });
    expect(routerSidecar.requests).toHaveLength(4);
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sessMed.sessionId,
      text: "Follow-up 1 on medium session"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sessMed.sessionId,
      text: "Follow-up 2 on medium session"
    });
    expect(routerSidecar.requests).toHaveLength(4); // Zero follow-up router calls on medium!

    // Session C ('large'): Turn 1 invokes router once; Turn 2 & Turn 3 invoke router ZERO times!
    const sessLarge = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      seedMode: "auto"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sessLarge.sessionId,
      text: "Architect full multi-hardware subagent pipeline"
    });
    expect(routerSidecar.requests).toHaveLength(5);
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sessLarge.sessionId,
      text: "Follow-up 1 on large session"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sessLarge.sessionId,
      text: "Follow-up 2 on large session"
    });
    expect(routerSidecar.requests).toHaveLength(5); // Zero follow-up router calls on large!
  });

  test("enforces cache-aware loadout state machine (off -> on append-only, on -> dropping KV-safe, dropping -> on cancel, force-drop KV reset) and exports 100% local SQLite distillation logs to JSONL with secret redaction", async () => {
    const routerSidecar = await startScriptedNode({
      models: [{ id: "qwen3-3b-router", loaded: true }],
      replies: [
        {
          kind: "json",
          delayMs: 12,
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            complexity: "medium",
            skillIds: ["invoice-audit"],
            memoryIds: [],
            reason: "Initial invoice routing"
          })
        }
      ]
    });
    cleanups.push(() => routerSidecar.close());

    const dgxNode = await startScriptedNode({
      models: [{ id: "qwen3-72b-fp8", loaded: true }],
      defaultReplyText: "Turn completed."
    });
    cleanups.push(() => dgxNode.close());

    const homeDir = createTempDir("zivatron-jev-c4-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "skills", "invoice-audit", "SKILL.md"),
      `---\nname: invoice-audit\ndescription: Audit vendor invoices\n---\nINVOICE_AUDIT_FROZEN_PREFIX_BODY`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "freight-rates.md"),
      `---\nname: freight-rates\ndescription: Freight pallet rate table\n---\nFREIGHT_RATES_APPENDED_BODY`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-router-3b",
            name: "JEV Sidecar 3B",
            shortName: "JEV 3B",
            endpoint: routerSidecar.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-3b-router",
            loadedModels: ["qwen3-3b-router"],
            contextWindow: 16384,
            maxSlots: 2,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          },
          {
            id: "dgx-spark",
            name: "DGX Spark",
            shortName: "DGX Spark",
            endpoint: dgxNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "lm-studio",
            name: "Workstation LM Studio",
            shortName: "LM Studio",
            endpoint: dgxNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "jev-c4-token",
      secrets: ["SUPER_SECRET_KEY_998877"],
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=jev-c4-token`);
    cleanups.push(() => ws.close());

    const s = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", { seedMode: "auto" });

    // Turn 1 freezes the system prompt with invoice-audit ON and freight-rates OFF
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: s.sessionId,
      text: "Check invoice with token SUPER_SECRET_KEY_998877"
    });
    const turn1Sys = extractSystemPrompt(dgxNode.requests[0]);
    expect(turn1Sys).toContain("INVOICE_AUDIT_FROZEN_PREFIX_BODY");
    expect(turn1Sys).not.toContain("FREIGHT_RATES_APPENDED_BODY");

    // 1. 'off' -> tick ON ('enable'): appends freight-rates mid-session WITHOUT mutating frozen system prompt!
    const enabledRes = await sendJsonRpc<{
      session: {
        activeMemories: string[];
        droppingMemories: string[];
        kvResetFlagged: boolean;
      };
    }>(ws, "_zivatron/session/loadout", {
      sessionId: s.sessionId,
      kind: "memory",
      name: "freight-rates",
      action: "enable"
    });
    expect(enabledRes.session.activeMemories).toEqual(["freight-rates"]);
    expect(enabledRes.session.droppingMemories).toEqual([]);
    expect(enabledRes.session.kvResetFlagged).toBe(false);

    await sendJsonRpc(ws, "session/prompt", {
      sessionId: s.sessionId,
      text: "Now compare pallet freight charges"
    });
    const turn2Sys = extractSystemPrompt(dgxNode.requests[1]);
    expect(turn2Sys).toBe(turn1Sys); // 100% byte-identical KV-safe system prompt!
    expect(extractMessagesText(dgxNode.requests[1])).toContain("FREIGHT_RATES_APPENDED_BODY");

    // 2. 'on' -> untick -> "Drop at next compaction (KV Safe)" ('drop_compact') -> status 'dropping', KV safe!
    const droppingRes = await sendJsonRpc<{
      session: {
        activeSkills: string[];
        droppingSkills: string[];
        kvResetFlagged: boolean;
      };
    }>(ws, "_zivatron/session/loadout", {
      sessionId: s.sessionId,
      kind: "skill",
      name: "invoice-audit",
      action: "drop_compact"
    });
    expect(droppingRes.session.activeSkills).toEqual(["invoice-audit"]);
    expect(droppingRes.session.droppingSkills).toEqual(["invoice-audit"]);
    expect(droppingRes.session.kvResetFlagged).toBe(false);

    await sendJsonRpc(ws, "session/prompt", {
      sessionId: s.sessionId,
      text: "Continue while drop is scheduled for compaction"
    });
    expect(extractSystemPrompt(dgxNode.requests[2])).toBe(turn1Sys); // Still byte-identical!

    // 3. 'dropping' -> click again ('cancel_drop') -> returns to 'on'!
    const cancelledDropRes = await sendJsonRpc<{
      session: {
        activeSkills: string[];
        droppingSkills: string[];
        kvResetFlagged: boolean;
      };
    }>(ws, "_zivatron/session/loadout", {
      sessionId: s.sessionId,
      kind: "skill",
      name: "invoice-audit",
      action: "cancel_drop"
    });
    expect(cancelledDropRes.session.activeSkills).toEqual(["invoice-audit"]);
    expect(cancelledDropRes.session.droppingSkills).toEqual([]);
    expect(cancelledDropRes.session.kvResetFlagged).toBe(false);

    // 4. 'on' -> "Force drop now (Resets KV)" ('drop_force') -> removes from prefix & flags KV reset!
    const forcedDropRes = await sendJsonRpc<{
      session: {
        activeSkills: string[];
        droppingSkills: string[];
        kvResetFlagged: boolean;
      };
    }>(ws, "_zivatron/session/loadout", {
      sessionId: s.sessionId,
      kind: "skill",
      name: "invoice-audit",
      action: "drop_force"
    });
    expect(forcedDropRes.session.activeSkills).toEqual([]);
    expect(forcedDropRes.session.droppingSkills).toEqual([]);
    expect(forcedDropRes.session.kvResetFlagged).toBe(true);

    // Manual mid-session node override + Turn 4 verifies rebuilt prefix without invoice-audit
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: s.sessionId,
      nodeId: "lm-studio",
      text: "Run after force-dropping invoice-audit"
    });
    const turn4Sys = extractSystemPrompt(dgxNode.requests[3]);
    expect(turn4Sys).not.toContain("INVOICE_AUDIT_FROZEN_PREFIX_BODY");

    // 5. Verify SQLite distillation log & JSONL file export
    const logsRes = await sendJsonRpc<{
      totalCount: number;
      entries: Array<{
        eventType: string;
        latencyMs: number | null;
        inputSummary: string | null;
      }>;
    }>(ws, "_zivatron/router/logs", {});
    expect(logsRes.totalCount).toBeGreaterThanOrEqual(6);
    const routeEntry = logsRes.entries.find((e) => e.eventType === "auto_seed_route");
    expect(routeEntry).toBeDefined();
    expect(routeEntry!.latencyMs).toBeGreaterThanOrEqual(1);
    expect(routeEntry!.inputSummary).not.toContain("SUPER_SECRET_KEY_998877");
    expect(
      logsRes.entries.filter((e) => e.eventType === "loadout_toggle").length
    ).toBe(4);
    expect(
      logsRes.entries.some((e) => e.eventType === "manual_override")
    ).toBe(true);

    const exported = await sendJsonRpc<{
      filePath: string;
      entryCount: number;
      jsonl: string;
    }>(ws, "_zivatron/router/export", { filename: "router-distill-test.jsonl" });

    expect(exported.entryCount).toBe(logsRes.totalCount);
    expect(fs.existsSync(exported.filePath)).toBe(true);
    const onDisk = fs.readFileSync(exported.filePath, "utf8");
    expect(onDisk).not.toContain("SUPER_SECRET_KEY_998877");
    const parsedLines = onDisk
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { eventType: string });
    expect(parsedLines.length).toBe(logsRes.totalCount);
    expect(parsedLines[0].eventType).toBe("auto_seed_route");
  });

  test("integrates Interrupt Now with JEV Router pauses and runs Small-Task Escalation Watcher when batched Queue Follow-Up items drain on a small session", async () => {
    let releaseSmallToolFetch!: (val: string) => void;
    const smallToolFetchGate = new Promise<string>((resolve) => {
      releaseSmallToolFetch = resolve;
    });
    cleanups.push(() => releaseSmallToolFetch("cleanup"));

    const routerSidecar = await startScriptedNode({
      models: [{ id: "qwen3-3b-router", loaded: true }],
      replies: [
        // 1. First attempt fails -> pauses at jev_router_failed -> user clicks Interrupt Now!
        { kind: "error", statusCode: 503, message: "Router temporarily busy" },
        // 2. Next turn on same session still invokes JEV Router cleanly -> routes as 'small' to mini-4b!
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "mini-4b",
            modelId: "qwen3-4b",
            complexity: "small",
            skillIds: [],
            memoryIds: [],
            reason: "Quick shipping status check"
          })
        },
        // 3. Drained batched Queue Follow-Up turn on 'small' session pivots to heavy work -> escalates to dgx-spark ('large')!
        {
          kind: "json",
          content: JSON.stringify({
            escalate: true,
            complexity: "large",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            reason: "Batched follow-ups pivot to full Q1 multi-supplier reconciliation"
          })
        }
      ]
    });
    cleanups.push(() => routerSidecar.close());

    // mini-4b issues 1 tool call (web_fetch) on request 0 so user can queue 2 follow-ups mid-tool, then completes Turn 1 on request 1
    let miniReqCount = 0;
    const miniSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen3-4b", object: "model", loaded: true }]
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const idx = miniReqCount++;
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (idx === 0) {
            res.write(
              `data: ${JSON.stringify({
                id: "mini-tc",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-4b",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: "small_tc_1",
                          type: "function",
                          function: {
                            name: "web_fetch",
                            arguments: JSON.stringify({ url: "https://example.test/cutoff" })
                          }
                        }
                      ]
                    },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "mini-tc",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-4b",
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
              })}\n\n`
            );
          } else {
            res.write(
              `data: ${JSON.stringify({
                id: "mini-done",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-4b",
                choices: [
                  { index: 0, delta: { role: "assistant", content: "Cutoff is 4pm." }, finish_reason: null }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "mini-done",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-4b",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
              })}\n\n`
            );
          }
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => miniSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => miniSrv.close(() => resolve())));
    const miniPort = (miniSrv.address() as AddressInfo).port;

    const dgxNode = await startScriptedNode({
      models: [{ id: "qwen3-72b-fp8", loaded: true }],
      defaultReplyText: "Escalated batched follow-up executed on DGX Spark 72B."
    });
    cleanups.push(() => dgxNode.close());

    const homeDir = createTempDir("zivatron-jev-busy-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-agent-host",
          toolApprovalPolicy: "yolo",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "dgx-spark",
          defaultWorkspaceId: "default"
        },
        null,
        2
      )
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-sidecar-3b",
            name: "Managed Sidecar · JEV 3B",
            shortName: "JEV 3B",
            endpoint: routerSidecar.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-3b-router",
            loadedModels: ["qwen3-3b-router"],
            contextWindow: 16384,
            maxSlots: 4,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          },
          {
            id: "mini-4b",
            name: "Mini Node · 4B",
            shortName: "Mini 4B",
            endpoint: `http://127.0.0.1:${miniPort}/v1`,
            capabilities: ["llm"],
            defaultModel: "qwen3-4b",
            loadedModels: ["qwen3-4b"],
            contextWindow: 32768,
            maxSlots: 2,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "dgx-spark",
            name: "DGX Spark · TensorRT-LLM",
            shortName: "DGX Spark",
            endpoint: dgxNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "jev-busy-token",
      port: 0,
      pollOnStartup: false,
      webAdapter: {
        async search() {
          return [];
        },
        async fetch(url) {
          const body = await smallToolFetchGate;
          return { url, status: 200, contentType: "text/plain", body };
        }
      }
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=jev-busy-token`);
    cleanups.push(() => ws.close());
    await sendJsonRpc(ws, "_zivatron/config/update", { evolveWatcherEnabled: false });

    const updates: Array<{ sessionUpdate: string; [k: string]: unknown }> = [];
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString());
      if (parsed.method === "session/update" && parsed.params?.update) {
        updates.push(parsed.params.update);
      }
    });

    const created = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "auto"
    });

    // 1. Start prompt -> router fails -> paused on jev_router_failed -> Interrupt Now unblocks cleanly!
    const interruptedPromptPromise = sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Check today's shipping cutoff"
    });

    await viWaitFor(() => {
      expect(updates.some((u) => u.sessionUpdate === "jev_router_failed")).toBe(true);
    });

    const intRes = await sendJsonRpc<{ interrupted: boolean }>(ws, "_zivatron/turn/interrupt", {
      sessionId: created.sessionId
    });
    expect(intRes.interrupted).toBe(true);

    const interruptedPrompt = await interruptedPromptPromise;
    expect(interruptedPrompt.stopReason).toBe("interrupted");

    // 2. Retry prompt on same session -> JEV Router routes as 'small' to mini-4b -> queue 2 follow-ups mid-tool!
    const mainPromptPromise = sendJsonRpc<{
      stopReason: string;
      session: { nodeId: string; modelId: string; complexity: string | null };
    }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Check today's shipping cutoff"
    });

    await viWaitFor(() => {
      expect(updates.some((u) => u.sessionUpdate === "tool_call_started")).toBe(true);
    });

    await sendJsonRpc(ws, "_zivatron/turn/followup", {
      sessionId: created.sessionId,
      text: "Now run a full Q1 multi-supplier invoice reconciliation"
    });
    await sendJsonRpc(ws, "_zivatron/turn/followup", {
      sessionId: created.sessionId,
      text: "And draft executive negotiation memos for every variance"
    });

    releaseSmallToolFetch("SHIPPING_CUTOFF_4PM");

    const completedMain = await mainPromptPromise;
    expect(completedMain.stopReason).toBe("end_turn");
    expect(completedMain.session.complexity).toBe("large");
    expect(completedMain.session.nodeId).toBe("dgx-spark");
    expect(completedMain.session.modelId).toBe("qwen3-72b-fp8");
    expect(updates.some((u) => u.sessionUpdate === "jev_escalated")).toBe(true);
    expect(dgxNode.requests).toHaveLength(1);
    expect(extractMessagesText(dgxNode.requests[0])).toContain(
      "Now run a full Q1 multi-supplier invoice reconciliation\n\nAnd draft executive negotiation memos for every variance"
    );

    // 3. Subsequent turn once escalated to 'large' makes ZERO new router calls
    const routerCountBefore = routerSidecar.requests.length;
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Add summary footer"
    });
    expect(routerSidecar.requests.length).toBe(routerCountBefore);
    expect(dgxNode.requests).toHaveLength(2);
  });

  test("enforces unloaded pin fallbacks, polled empty-VRAM filtering, strict vLLM/OpenAI keep_alive retry, Local-Only workspace exclusion from cloud router catalogs, cloud router gate denial, cloud-fallback-only routing, and unconfigured tier complexity", async () => {
    // Strict local vLLM/OpenAI router that returns HTTP 400 if `keep_alive` is present
    const strictLocalRouterReqs: CapturedChatRequest[] = [];
    const strictLocalRouterSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen3-3b-strict", object: "model", loaded: true }]
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedChatRequest;
          strictLocalRouterReqs.push(parsed);
          if ("keep_alive" in parsed && parsed.keep_alive !== undefined) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: { message: "Extra inputs are not permitted: keep_alive" }
              })
            );
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "cmpl-strict-router",
              object: "chat.completion",
              created: 1,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: JSON.stringify({
                      workspaceId: "default",
                      operatingMode: "ops-review",
                      nodeId: "warm-node",
                      modelId: "qwen3-32b-warm",
                      complexity: "medium",
                      skillIds: [],
                      memoryIds: [],
                      reason: "Selected warm node after strict keep_alive retry"
                    })
                  },
                  finish_reason: "stop"
                }
              ]
            })
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      strictLocalRouterSrv.listen(0, "127.0.0.1", () => resolve())
    );
    cleanups.push(() => new Promise<void>((resolve) => strictLocalRouterSrv.close(() => resolve())));
    const strictRouterPort = (strictLocalRouterSrv.address() as AddressInfo).port;

    // Polled local node whose VRAM is currently EMPTY (0 loaded models!) despite static nodes.json having cold-static-model
    const emptyVramNode = await startScriptedNode({
      models: [{ id: "cold-static-70b", state: "not-loaded" }],
      defaultReplyText: "SHOULD_NEVER_BE_CALLED"
    });
    cleanups.push(() => emptyVramNode.close());

    const warmNode = await startScriptedNode({
      models: [{ id: "qwen3-32b-warm", state: "loaded" }],
      defaultReplyText: "Warm node reply."
    });
    cleanups.push(() => warmNode.close());

    const cloudRouterOnly = await startScriptedNode({
      models: [{ id: "gpt-4o-mini", loaded: true }],
      replies: [
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "secret-payroll", // Even if cloud router hallucinates a Local-Only workspace, it must not leak or route!
            operatingMode: "default",
            nodeId: "warm-node",
            modelId: "qwen3-32b-warm",
            complexity: "medium",
            skillIds: [],
            memoryIds: [],
            reason: "Cloud fallback router decision"
          })
        }
      ]
    });
    cleanups.push(() => cloudRouterOnly.close());

    const homeDir = createTempDir("zivatron-jev-invariants-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "modes", "ops-review.md"),
      "# Operating Mode: ops-review\nReview operational checklists."
    );
    // Create a Local-Only workspace with confidential AGENTS.md, workspace skill, and workspace memory!
    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "secret-payroll", ".harness", "workspace.json"),
      JSON.stringify({ localOnly: true }, null, 2)
    );
    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "secret-payroll", "AGENTS.md"),
      "TOP_SECRET_PAYROLL_AGENTS_DESCRIPTION_DO_NOT_LEAK"
    );
    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "secret-payroll", ".harness", "skills", "payroll-calc", "SKILL.md"),
      "---\nname: payroll-calc\ndescription: TOP_SECRET_PAYROLL_SKILL_DESC\n---\nSecret payroll body"
    );
    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "secret-payroll", ".harness", "memories", "ceo-comp.md"),
      "---\nname: ceo-comp\ndescription: TOP_SECRET_CEO_COMP_DESC\n---\nSecret CEO comp"
    );
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "public-skill", "SKILL.md"),
      "---\nname: public-skill\ndescription: Safe global skill description\n---\nGlobal body"
    );

    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "empty-vram-node",
            name: "Cold Workstation",
            shortName: "Cold WS",
            endpoint: emptyVramNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "cold-static-70b",
            loadedModels: ["cold-static-70b"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "warm-node",
            name: "Warm Workstation",
            shortName: "Warm WS",
            endpoint: warmNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-32b-warm",
            loadedModels: ["qwen3-32b-warm"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "strict-local-router",
            name: "Strict vLLM Router",
            shortName: "vLLM 3B",
            endpoint: `http://127.0.0.1:${strictRouterPort}/v1`,
            capabilities: ["llm"],
            defaultModel: "qwen3-3b-strict",
            loadedModels: ["qwen3-3b-strict"],
            contextWindow: 16384,
            maxSlots: 4,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "cloud-router-node",
            name: "Cloud Router Mini",
            shortName: "Cloud Mini",
            endpoint: cloudRouterOnly.baseUrl,
            capabilities: ["llm"],
            defaultModel: "gpt-4o-mini",
            loadedModels: ["gpt-4o-mini"],
            contextWindow: 128000,
            maxSlots: 4,
            tier: "small",
            isCloud: true,
            selectableAsPrimary: false,
            apiKey: "sk-cloud-mini"
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "jev-inv-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=jev-inv-token`);
    cleanups.push(() => ws.close());

    const updates: Array<{ sessionId: string; update: Record<string, unknown> }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "session/update" && msg.params?.update) {
        updates.push({ sessionId: msg.params.sessionId, update: msg.params.update });
      }
    });

    // Poll fleet so empty-vram-node reports 0 loaded models in live telemetry
    await sendJsonRpc(ws, "_zivatron/nodes/poll", {});

    // 1. Unconfigured router (neither jevRouterNodeId, local sidecar, nor jevRouterCloudFallbackNodeId):
    //    Populates sensible complexity = chosenNode.tier instead of leaving complexity null!
    const unconfSess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "warm-node",
      seedMode: "auto"
    });
    const unconfRes = await sendJsonRpc<{
      session: { complexity: string | null; nodeId: string };
    }>(ws, "session/prompt", {
      sessionId: unconfSess.sessionId,
      text: "Run without configured router"
    });
    expect(unconfRes.session.nodeId).toBe("warm-node");
    expect(unconfRes.session.complexity).toBe("medium");

    // 2. Strict local vLLM router + unloaded pinnedModelId & nonexistent pinnedMode + empty-VRAM node exclusion
    await sendJsonRpc(ws, "_zivatron/config/update", {
      jevRouterNodeId: "strict-local-router"
    });
    const strictSess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "auto",
      manualSeed: {
        modelId: "unloaded-ghost-model-99b",
        operatingMode: "nonexistent-ghost-mode"
      }
    });
    const strictTurn = await sendJsonRpc<{
      session: { nodeId: string; modelId: string; operatingMode: string };
    }>(ws, "session/prompt", {
      sessionId: strictSess.sessionId,
      text: "Route via strict OpenAI/vLLM router with unloaded pin"
    });

    // Strict router received initial request with keep_alive (400), then retried once without keep_alive (200)!
    expect(strictLocalRouterReqs).toHaveLength(2);
    expect(strictLocalRouterReqs[0].keep_alive).toBe(-1);
    expect(strictLocalRouterReqs[1].keep_alive).toBeUndefined();
    // Polled empty-VRAM node was NOT exposed in liveNodes!
    const strictRouterPayload = extractMessagesText(strictLocalRouterReqs[1]);
    expect(strictRouterPayload).not.toContain("empty-vram-node");
    expect(strictRouterPayload).not.toContain("cold-static-70b");
    // Tautological ternary fix: unloaded pinnedModelId & unknown pinnedMode fell back to router's loaded model & valid mode!
    expect(strictTurn.session.nodeId).toBe("warm-node");
    expect(strictTurn.session.modelId).toBe("qwen3-32b-warm");
    expect(strictTurn.session.operatingMode).toBe("ops-review");

    // 3. Cloud-fallback-only router configuration (jevRouterNodeId = null, jevRouterCloudFallbackNodeId = "cloud-router-node"):
    //    a) Denying cloud confirmation transitions cleanly into jev_router_failed without sending any HTTP request to cloud!
    //    b) Approving cloud confirmation routes via cloud-router-node while stripping ALL Local-Only workspaces/skills/memories!
    await sendJsonRpc(ws, "_zivatron/config/update", {
      jevRouterNodeId: null,
      jevRouterCloudFallbackNodeId: "cloud-router-node",
      cloudConfirmationGate: "once_per_session"
    });

    const cloudSess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "auto"
    });
    const cloudTurnPromise = sendJsonRpc<{
      session: { workspaceId: string; nodeId: string; modelId: string };
    }>(ws, "session/prompt", {
      sessionId: cloudSess.sessionId,
      text: "Standard workspace prompt routed via cloud fallback node"
    });

    // First pauses at Cloud Confirmation Gate
    await viWaitFor(() => {
      expect(
        updates.some(
          (u) =>
            u.sessionId === cloudSess.sessionId &&
            u.update.sessionUpdate === "cloud_confirmation_required"
        )
      ).toBe(true);
    });
    expect(cloudRouterOnly.requests).toHaveLength(0);

    const firstCloudPause = updates.find(
      (u) =>
        u.sessionId === cloudSess.sessionId &&
        u.update.sessionUpdate === "cloud_confirmation_required"
    )!;
    // Deny cloud confirmation -> pauses at jev_router_failed with 0 cloud HTTP calls!
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: firstCloudPause.update.pauseId as string,
      action: "deny_cloud"
    });

    await viWaitFor(() => {
      expect(
        updates.some(
          (u) =>
            u.sessionId === cloudSess.sessionId &&
            u.update.sessionUpdate === "jev_router_failed"
        )
      ).toBe(true);
    });
    expect(cloudRouterOnly.requests).toHaveLength(0);

    // Click Retry Auto-Seed, then Approve Cloud Call -> succeeds and strips Local-Only workspace metadata!
    const routerFailPause = updates.find(
      (u) =>
        u.sessionId === cloudSess.sessionId &&
        u.update.sessionUpdate === "jev_router_failed"
    )!;
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: routerFailPause.update.pauseId as string,
      action: "retry_router"
    });

    await viWaitFor(() => {
      expect(
        updates.filter(
          (u) =>
            u.sessionId === cloudSess.sessionId &&
            u.update.sessionUpdate === "cloud_confirmation_required"
        ).length
      ).toBe(2);
    });
    const secondCloudPause = updates
      .filter(
        (u) =>
          u.sessionId === cloudSess.sessionId &&
          u.update.sessionUpdate === "cloud_confirmation_required"
      )
      .pop()!;
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: secondCloudPause.update.pauseId as string,
      action: "approve_cloud"
    });

    const cloudTurn = await cloudTurnPromise;
    expect(cloudRouterOnly.requests).toHaveLength(1);
    expect(cloudRouterOnly.requests[0].keep_alive).toBeUndefined();

    const cloudSentPayload = extractMessagesText(cloudRouterOnly.requests[0]);
    expect(cloudSentPayload).toContain("public-skill");
    expect(cloudSentPayload).not.toContain("secret-payroll");
    expect(cloudSentPayload).not.toContain("TOP_SECRET_PAYROLL_AGENTS_DESCRIPTION_DO_NOT_LEAK");
    expect(cloudSentPayload).not.toContain("payroll-calc");
    expect(cloudSentPayload).not.toContain("TOP_SECRET_PAYROLL_SKILL_DESC");
    expect(cloudSentPayload).not.toContain("ceo-comp");
    expect(cloudSentPayload).not.toContain("TOP_SECRET_CEO_COMP_DESC");
    // And cloud router was NOT allowed to switch into Local-Only workspace "secret-payroll"!
    expect(cloudTurn.session.workspaceId).toBe("default");
    expect(cloudTurn.session.nodeId).toBe("warm-node");
  });

  test("defers Manual-Seed distillation log until Turn 1, avoids sidecar fallback, bypasses Small-Task Watcher in Manual-Seed, persists Turn 2+ Manual-Seed switches, canonicalizes slug tool loads, and prunes load_skill + deduplicates loadout_append on mid-turn drop_force", async () => {
    const routerSidecar = await startScriptedNode({
      models: [{ id: "qwen3-3b-router", loaded: true }],
      replies: [
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "large-node",
            modelId: "qwen3-72b-resident",
            complexity: "large",
            skillIds: [],
            memoryIds: [],
            reason: "Auto-Seed start for drop_force test"
          })
        }
      ]
    });
    cleanups.push(() => routerSidecar.close());

    const smallPrimary = await startScriptedNode({
      models: [
        { id: "qwen3-4b-unloaded-default", state: "not-loaded" },
        { id: "qwen3-4b-resident", state: "loaded" }
      ],
      defaultReplyText: "Small manual reply."
    });
    cleanups.push(() => smallPrimary.close());

    let releaseMidTurnFetch!: (val: string) => void;
    let notifyMidTurnFetchEntered!: () => void;
    const midTurnFetchEntered = new Promise<void>((resolve) => {
      notifyMidTurnFetchEntered = resolve;
    });
    const midTurnFetchGate = new Promise<string>((resolve) => {
      releaseMidTurnFetch = resolve;
    });
    cleanups.push(() => releaseMidTurnFetch("cleanup"));

    // Strict provider validator on large-node that also scripts load_skill-by-slug + mid-turn drop_force
    const largeNodeReqs: CapturedChatRequest[] = [];
    let largeReqIdx = 0;
    const largeSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "qwen3-72b-resident", object: "model", state: "loaded" },
              { id: "qwen3-32b-alt", object: "model", state: "loaded" }
            ]
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedChatRequest & {
            messages: Array<{
              role: string;
              content: unknown;
              tool_call_id?: string;
              tool_calls?: Array<{ id: string }>;
            }>;
          };
          // Strict tool_calls -> tool_result pairing invariant
          for (let i = 0; i < parsed.messages.length; i++) {
            const m = parsed.messages[i];
            if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
              const expected = new Set(m.tool_calls.map((tc) => tc.id));
              let j = i + 1;
              while (j < parsed.messages.length && parsed.messages[j].role === "tool") {
                if (parsed.messages[j].tool_call_id) expected.delete(parsed.messages[j].tool_call_id!);
                j++;
              }
              if (expected.size > 0) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: "Broken tool_call pairing" } }));
                return;
              }
            }
          }

          const idx = largeReqIdx++;
          largeNodeReqs.push(parsed);
          res.writeHead(200, { "content-type": "text/event-stream" });

          if (idx === 1) {
            // Auto-Seed session Turn 1 Step 0: agent calls load_skill using SLUG "invoice-audit-slug"
            res.write(
              `data: ${JSON.stringify({
                id: "tc-slug",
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
                          index: 0,
                          id: "call_slug_1",
                          type: "function",
                          function: {
                            name: "load_skill",
                            arguments: JSON.stringify({ name: "invoice-audit-slug" })
                          }
                        }
                      ]
                    },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "tc-slug",
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
              })}\n\n`
            );
          } else if (idx === 3) {
            // Auto-Seed session Turn 2 Step 0: calls web_fetch so user can trigger drop_force mid-turn!
            res.write(
              `data: ${JSON.stringify({
                id: "tc-mid",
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
                          index: 0,
                          id: "call_mid_drop_1",
                          type: "function",
                          function: {
                            name: "web_fetch",
                            arguments: JSON.stringify({ url: "https://example.test/mid-drop" })
                          }
                        }
                      ]
                    },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "tc-mid",
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
              })}\n\n`
            );
          } else {
            res.write(
              `data: ${JSON.stringify({
                id: `done-${idx}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [
                  { index: 0, delta: { role: "assistant", content: `Large reply ${idx}` }, finish_reason: null }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: `done-${idx}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
              })}\n\n`
            );
          }
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => largeSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => largeSrv.close(() => resolve())));
    const largePort = (largeSrv.address() as AddressInfo).port;

    const homeDir = createTempDir("zivatron-jev-slice2-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-agent-host",
          toolApprovalPolicy: "yolo",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "nonexistent-default",
          defaultWorkspaceId: "default"
        },
        null,
        2
      )
    );

    // Skill whose slug ("invoice-audit-slug") differs from frontmatter name ("Invoice Audit Pro")
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "invoice-audit-slug", "SKILL.md"),
      "---\nname: Invoice Audit Pro\ndescription: Audit complex supplier invoices\n---\nUNIQUE_SKILL_BODY_TO_BE_PRUNED_ON_FORCE_DROP"
    );
    // Memory whose slug ("freight-slug") differs from frontmatter name ("Freight Schedule")
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "freight-slug.md"),
      "---\nname: Freight Schedule\ndescription: LTL freight pallet rates\n---\nUNIQUE_FREIGHT_MEMORY_SINGLE_COPY_MARKER"
    );

    // Put router sidecar at nodes[0] (selectableAsPrimary: false) to prove Manual-Seed NEVER falls back to nodes[0]!
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "router-sidecar-0",
            name: "Router Sidecar 3B",
            shortName: "JEV 3B",
            endpoint: routerSidecar.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-3b-router",
            loadedModels: ["qwen3-3b-router"],
            contextWindow: 16384,
            maxSlots: 4,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          },
          {
            id: "small-primary",
            name: "Small Primary 4B",
            shortName: "Small 4B",
            endpoint: smallPrimary.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-4b-unloaded-default",
            loadedModels: ["qwen3-4b-unloaded-default", "qwen3-4b-resident"],
            contextWindow: 32768,
            maxSlots: 2,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "large-node",
            name: "Large Primary 72B",
            shortName: "Large 72B",
            endpoint: `http://127.0.0.1:${largePort}/v1`,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-resident",
            loadedModels: ["qwen3-72b-resident", "qwen3-32b-alt"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "slice2-token",
      port: 0,
      pollOnStartup: false,
      webAdapter: {
        async search() {
          return [];
        },
        async fetch(url) {
          notifyMidTurnFetchEntered();
          const body = await midTurnFetchGate;
          return { url, status: 200, contentType: "text/plain", body };
        }
      }
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=slice2-token`);
    cleanups.push(() => ws.close());
    await sendJsonRpc(ws, "_zivatron/config/update", { evolveWatcherEnabled: false });

    // Poll fleet so small-primary reports only qwen3-4b-resident as loaded
    await sendJsonRpc(ws, "_zivatron/nodes/poll", {});

    // 1. Create Manual-Seed session WITHOUT explicit nodeId -> must NOT pick nodes[0] sidecar, must pick resident model, and must NOT log manual_seed_bypass until Turn 1!
    const manualCreated = await sendJsonRpc<{
      sessionId: string;
      session: { nodeId: string; modelId: string; seedMode: string };
    }>(ws, "session/new", {
      seedMode: "manual"
    });
    expect(manualCreated.session.nodeId).toBe("small-primary");
    expect(manualCreated.session.modelId).toBe("qwen3-4b-resident");

    const logsBeforeTurn1 = await sendJsonRpc<{ totalCount: number }>(
      ws,
      "_zivatron/router/logs",
      {}
    );
    expect(logsBeforeTurn1.totalCount).toBe(0); // Deferred until Turn 1!

    // Turn 1 applies pre-turn manualSeed adjustment and logs manual_seed_bypass with inputSummary & candidateCatalog
    const manualTurn1 = await sendJsonRpc<{
      session: {
        seedMode: string;
        nodeId: string;
        modelId: string;
        complexity: string | null;
        activeMemories: string[];
      };
    }>(ws, "session/prompt", {
      sessionId: manualCreated.sessionId,
      text: "Manual small prompt with pre-turn memory pin",
      manualSeed: {
        activeMemories: ["Freight Schedule"]
      }
    });
    expect(manualTurn1.session.nodeId).toBe("small-primary");
    expect(manualTurn1.session.modelId).toBe("qwen3-4b-resident");
    expect(manualTurn1.session.complexity).toBe("small");
    expect(manualTurn1.session.activeMemories).toEqual(["Freight Schedule"]);
    expect(routerSidecar.requests).toHaveLength(0);

    const logsAfterTurn1 = await sendJsonRpc<{
      totalCount: number;
      entries: Array<{
        eventType: string;
        inputSummary: string | null;
        candidateCatalog: Record<string, unknown> | null;
      }>;
    }>(ws, "_zivatron/router/logs", {});
    expect(logsAfterTurn1.totalCount).toBe(1);
    expect(logsAfterTurn1.entries[0].eventType).toBe("manual_seed_bypass");
    expect(logsAfterTurn1.entries[0].inputSummary).toContain(
      "Manual small prompt with pre-turn memory pin"
    );
    expect(logsAfterTurn1.entries[0].candidateCatalog).not.toBeNull();

    // Turn 2 on Manual-Seed 'small' session: MUST NOT invoke Small-Task Escalation Watcher (0 router calls)!
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: manualCreated.sessionId,
      text: "Now design a huge multi-warehouse architecture while still in Manual-Seed"
    });
    expect(routerSidecar.requests).toHaveLength(0); // Zero router calls!
    expect(smallPrimary.requests).toHaveLength(2);

    // Turn 3: Mid-session Manual-Seed switch to large-node + qwen3-32b-alt persists seed_mode, node_id, model_id!
    const switchedTurn = await sendJsonRpc<{
      session: { seedMode: string; nodeId: string; modelId: string };
    }>(ws, "session/prompt", {
      sessionId: manualCreated.sessionId,
      seedMode: "manual",
      nodeId: "large-node",
      modelId: "qwen3-32b-alt",
      text: "Switch to large-node alt model on Turn 3"
    });
    expect(switchedTurn.session.seedMode).toBe("manual");
    expect(switchedTurn.session.nodeId).toBe("large-node");
    expect(switchedTurn.session.modelId).toBe("qwen3-32b-alt");
    expect(largeNodeReqs[0].model).toBe("qwen3-32b-alt");

    // 2. Slug canonicalization on agent load_skill + clean mid-turn drop_force semantics
    const autoSess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      seedMode: "auto"
    });
    const autoT1 = await sendJsonRpc<{
      session: { activeSkills: string[] };
    }>(ws, "session/prompt", {
      sessionId: autoSess.sessionId,
      text: "Load invoice skill by slug"
    });
    // Agent called load_skill({ name: "invoice-audit-slug" }), session.activeSkills canonicalized to ["Invoice Audit Pro"]!
    expect(autoT1.session.activeSkills).toEqual(["Invoice Audit Pro"]);

    // Enable "Freight Schedule" memory mid-session via Z-Bolt loadout (appends user event with dedicated loadoutAppend metadata, NOT toolName)
    await sendJsonRpc(ws, "_zivatron/session/loadout", {
      sessionId: autoSess.sessionId,
      kind: "memory",
      name: "freight-slug",
      action: "enable"
    });
    const loadedBeforeForce = await sendJsonRpc<{
      session: { activeMemories: string[] };
      allEvents: Array<{
        role: string;
        kind: string;
        toolName?: string;
        loadoutAppend?: { kind: string; name: string };
        agentVisible: boolean;
      }>;
    }>(ws, "session/load", { sessionId: autoSess.sessionId });
    expect(loadedBeforeForce.session.activeMemories).toEqual(["Freight Schedule"]);
    const appendEv = loadedBeforeForce.allEvents.find((e) => e.loadoutAppend !== undefined);
    expect(appendEv).toBeDefined();
    expect(appendEv!.loadoutAppend).toEqual({ kind: "memory", name: "Freight Schedule" });
    expect(appendEv!.toolName).toBeUndefined();
    expect(appendEv!.agentVisible).toBe(true);

    // Start Turn 2 which pauses inside web_fetch, then invoke drop_force("Invoice Audit Pro") MID-TURN!
    const turn2Promise = sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: autoSess.sessionId,
      text: "Fetch mid-drop URL and continue"
    });
    await midTurnFetchEntered;

    await sendJsonRpc(ws, "_zivatron/session/loadout", {
      sessionId: autoSess.sessionId,
      kind: "skill",
      name: "Invoice Audit Pro",
      action: "drop_force"
    });

    releaseMidTurnFetch("MID_DROP_FETCH_OK");
    const turn2Done = await turn2Promise;
    expect(turn2Done.stopReason).toBe("end_turn");

    // Inspect the very next inference step (largeNodeReqs[4], Step 1 of Turn 2 right after mid-turn drop_force!):
    const postDropReq = largeNodeReqs[4];
    const postDropFullText = extractMessagesText(postDropReq);
    // a) The force-dropped skill's full Markdown body MUST be completely gone (pruned from prior load_skill tool_result!)
    expect(postDropFullText).not.toContain("UNIQUE_SKILL_BODY_TO_BE_PRUNED_ON_FORCE_DROP");
    expect(postDropFullText).toContain("[PRUNED via Force Drop: Invoice Audit Pro");
    // b) The remaining mid-session memory ("Freight Schedule") is now in the rebuilt system prompt AND its prior loadoutAppend user message was flipped to agent_visible = 0 so it appears ONLY ONCE!
    const occurrences = postDropFullText.split("UNIQUE_FREIGHT_MEMORY_SINGLE_COPY_MARKER").length - 1;
    expect(occurrences).toBe(1);
  });
});

