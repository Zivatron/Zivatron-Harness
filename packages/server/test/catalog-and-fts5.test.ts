import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startAgentHostServer } from "../src/index.js";

interface CapturedToolDef {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

interface CapturedChatRequest {
  model: string;
  messages: Array<{
    role: string;
    content: unknown;
    tool_calls?: Array<{
      id: string;
      type: string;
      function: { name: string; arguments: string };
    }>;
    tool_call_id?: string;
  }>;
  tools?: CapturedToolDef[];
  stream?: boolean;
}

type ScriptedResponse =
  | { kind: "text"; chunks: string[] }
  | {
      kind: "tool_calls";
      calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    };

async function startScriptedOpenAINode(queue: ScriptedResponse[]): Promise<{
  baseUrl: string;
  requests: CapturedChatRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedChatRequest[] = [];
  let callIdx = 0;

  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "qwen3-72b-fp8", object: "model" }]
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

        const next = queue[callIdx] ?? { kind: "text", chunks: ["OK"] };
        callIdx += 1;

        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });

        const chunkId = `chatcmpl-${callIdx}`;

        if (next.kind === "tool_calls") {
          next.calls.forEach((tc, index) => {
            res.write(
              `data: ${JSON.stringify({
                id: chunkId,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: index === 0 ? "assistant" : undefined,
                      tool_calls: [
                        {
                          index,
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
              id: chunkId,
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 100, completion_tokens: 18, total_tokens: 118 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        next.chunks.forEach((chunk, step) => {
          res.write(
            `data: ${JSON.stringify({
              id: chunkId,
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta:
                    step === 0 ? { role: "assistant", content: chunk } : { content: chunk },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
        });
        res.write(
          `data: ${JSON.stringify({
            id: chunkId,
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 }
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

function openWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", (err) => reject(err));
    ws.once("unexpected-response", (_req, res) => {
      reject(new Error(`Unexpected HTTP status ${res.statusCode}`));
    });
  });
}

function extractSystemPrompt(req: CapturedChatRequest): string {
  const sys = req.messages.find((m) => m.role === "system");
  if (!sys) return "";
  return typeof sys.content === "string" ? sys.content : JSON.stringify(sys.content);
}

describe("Seam 1: Modular Memory, Skills Catalog, Prompt Hierarchy & FTS5 Search", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("resolves global vs Workspace override precedence and assembles strict 4-tier prompt hierarchy with names-only unloaded index", async () => {
    const mockNode = await startScriptedOpenAINode([
      { kind: "text", chunks: ["Prompt hierarchy verified."] }
    ]);
    cleanups.push(() => mockNode.close());

    const homeDir = createTempDir("zivatron-catalog-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "ENVIRONMENT.md"),
      "# Environment Manifest\nOwner: Simon at Acme Operations (America/New_York)."
    );
    writeFileEnsuringDir(
      path.join(homeDir, "modes", "business-ops.md"),
      "# Operating Mode: business-ops\nVerify invoice math before replying."
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "dgx-spark",
            name: "DGX Spark · TensorRT-LLM",
            shortName: "DGX Spark",
            endpoint: mockNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      })
    );

    // Global Memory Modules: both file form (memories/<topic>.md) and folder form (memories/<topic>/MEMORY.md)
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "clients.md"),
      `---\nname: clients\ndescription: GLOBAL_CLIENTS_SECRET_DESC_DO_NOT_LEAK\ntags:\n  - billing\n---\nGlobal client rates: $150/hr standard.`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "shipping", "MEMORY.md"),
      `---\nname: shipping\ndescription: UNLOADED_SHIPPING_DESC_MUST_NOT_APPEAR\ntags:\n  - logistics\n---\nFreight carriers: UPS and FedEx.`
    );

    // Global Skills: skills/<slug>/SKILL.md + scripts/references
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "invoice-audit", "SKILL.md"),
      `---\nname: invoice-audit\ndescription: GLOBAL_INVOICE_DESC\ntags:\n  - finance\n---\nGlobal invoice audit checklist.`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "vendor-rfq", "SKILL.md"),
      `---\nname: vendor-rfq\ndescription: UNLOADED_RFQ_DESC_MUST_NOT_APPEAR\n---\nDraft vendor RFQs with 3 quotes.`
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "catalog-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=catalog-token`);
    cleanups.push(() => ws.close());

    const createdWs = await sendJsonRpc<{ workspace: { id: string; path: string } }>(
      ws,
      "_zivatron/workspace/create",
      { name: "acme-ops", localOnly: true }
    );

    // Workspace AGENTS.md
    writeFileEnsuringDir(
      path.join(createdWs.workspace.path, "AGENTS.md"),
      "# Workspace AGENTS.md (acme-ops)\nAlways flag price increases above 6%."
    );

    // Workspace override for Memory Module "clients" and Skill "invoice-audit"
    writeFileEnsuringDir(
      path.join(createdWs.workspace.path, ".harness", "memories", "clients.md"),
      `---\nname: clients\ndescription: Workspace override for Acme clients\ntags:\n  - acme\n---\nAcme Workspace client rate: $195/hr priority.`
    );
    writeFileEnsuringDir(
      path.join(createdWs.workspace.path, ".harness", "skills", "invoice-audit", "SKILL.md"),
      `---\nname: invoice-audit\ndescription: Workspace override for invoice audit\n---\nAcme Workspace invoice audit: compare against Q1 cap.`
    );
    writeFileEnsuringDir(
      path.join(createdWs.workspace.path, ".harness", "skills", "invoice-audit", "scripts", "check.py"),
      "print('ok')\n"
    );

    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "acme-ops",
      title: "Prompt Hierarchy Test",
      nodeId: "dgx-spark",
      operatingMode: "business-ops",
      activeSkills: ["invoice-audit"],
      activeMemories: ["clients"]
    });

    await sendJsonRpc(ws, "session/prompt", {
      sessionId: session.id,
      text: "Check the Q1 invoice."
    });

    expect(mockNode.requests).toHaveLength(1);
    const sysPrompt = extractSystemPrompt(mockNode.requests[0]);

    // 1. Strict 4-tier ordering:
    // ENVIRONMENT.md -> Operating Mode & Workspace AGENTS.md -> Active Skills & Memory Modules -> Compact names-only index
    const idxEnv = sysPrompt.indexOf("Owner: Simon at Acme Operations");
    const idxMode = sysPrompt.indexOf("# Operating Mode: business-ops");
    const idxWsAgents = sysPrompt.indexOf("# Workspace AGENTS.md (acme-ops)");
    const idxActiveSkill = sysPrompt.indexOf("Acme Workspace invoice audit: compare against Q1 cap.");
    const idxActiveMemory = sysPrompt.indexOf("Acme Workspace client rate: $195/hr priority.");
    const idxUnloadedSkill = sysPrompt.indexOf("vendor-rfq");
    const idxUnloadedMemory = sysPrompt.indexOf("shipping");

    expect(idxEnv).toBeGreaterThanOrEqual(0);
    expect(idxMode).toBeGreaterThan(idxEnv);
    expect(idxWsAgents).toBeGreaterThan(idxMode);
    expect(idxActiveSkill).toBeGreaterThan(idxWsAgents);
    expect(idxActiveMemory).toBeGreaterThan(idxWsAgents);
    expect(idxUnloadedSkill).toBeGreaterThan(idxActiveSkill);
    expect(idxUnloadedSkill).toBeGreaterThan(idxActiveMemory);
    expect(idxUnloadedMemory).toBeGreaterThan(idxActiveSkill);
    expect(idxUnloadedMemory).toBeGreaterThan(idxActiveMemory);

    // 2. Workspace overrides Global for same name
    expect(sysPrompt).not.toContain("Global client rates: $150/hr standard.");
    expect(sysPrompt).not.toContain("Global invoice audit checklist.");

    // 3. Unloaded index is names-only: descriptions and bodies MUST NOT appear in the main model prompt
    expect(sysPrompt).not.toContain("UNLOADED_SHIPPING_DESC_MUST_NOT_APPEAR");
    expect(sysPrompt).not.toContain("UNLOADED_RFQ_DESC_MUST_NOT_APPEAR");
    expect(sysPrompt).not.toContain("Freight carriers: UPS and FedEx.");
    expect(sysPrompt).not.toContain("Draft vendor RFQs with 3 quotes.");
  });

  test("executes mid-session load_skill and load_memory via append-only tool results while keeping system prompt prefix byte-identical across turns", async () => {
    const mockNode = await startScriptedOpenAINode([
      {
        kind: "tool_calls",
        calls: [
          { id: "call_skill_1", name: "load_skill", arguments: { name: "vendor-rfq" } },
          { id: "call_mem_1", name: "load_memory", arguments: { name: "shipping" } }
        ]
      },
      { kind: "text", chunks: ["Loaded vendor-rfq and shipping rules."] },
      { kind: "text", chunks: ["Follow-up confirmed with UPS freight."] }
    ]);
    cleanups.push(() => mockNode.close());

    const homeDir = createTempDir("zivatron-midload-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "ENVIRONMENT.md"),
      "# Environment Manifest\nOwner: Simon."
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "dgx-spark",
            name: "DGX Spark · TensorRT-LLM",
            shortName: "DGX Spark",
            endpoint: mockNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      })
    );
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "vendor-rfq", "SKILL.md"),
      `---\nname: vendor-rfq\ndescription: RFQ checklist\n---\nCollect 3 competing quotes before approving.`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "vendor-rfq", "references", "template.md"),
      "# RFQ Template\n"
    );
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "shipping", "MEMORY.md"),
      `---\nname: shipping\ndescription: Freight rules\n---\nPreferred carrier: UPS Ground for pallet shipments.`
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "midload-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=midload-token`);
    cleanups.push(() => ws.close());

    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      title: "Mid-Session Load Test",
      nodeId: "dgx-spark"
    });

    const turn1 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Help me prepare a freight RFQ."
    });
    expect(turn1.assistantEvent.text).toBe("Loaded vendor-rfq and shipping rules.");

    const turn2 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Which carrier should we put on the RFQ?"
    });
    expect(turn2.assistantEvent.text).toBe("Follow-up confirmed with UPS freight.");

    // Verify 3 LLM requests occurred: Turn 1 (tool call) -> Turn 1 (after tool results) -> Turn 2
    expect(mockNode.requests).toHaveLength(3);

    // System prompt prefix MUST be byte-identical across all 3 requests (KV cache preserved!)
    const sys0 = extractSystemPrompt(mockNode.requests[0]);
    const sys1 = extractSystemPrompt(mockNode.requests[1]);
    const sys2 = extractSystemPrompt(mockNode.requests[2]);
    expect(sys0.length).toBeGreaterThan(0);
    expect(sys1).toBe(sys0);
    expect(sys2).toBe(sys0);

    // Neither Skill body nor Memory body was mutated into the system prompt
    expect(sys0).not.toContain("Collect 3 competing quotes before approving.");
    expect(sys0).not.toContain("Preferred carrier: UPS Ground for pallet shipments.");

    // Request 1 and Request 2 carry the loaded bodies via append-only tool result messages
    const req1ToolMsgs = mockNode.requests[1].messages.filter((m) => m.role === "tool");
    const req1ToolText = JSON.stringify(req1ToolMsgs);
    expect(req1ToolText).toContain("Collect 3 competing quotes before approving.");
    expect(req1ToolText).toContain("template.md");
    expect(req1ToolText).toContain("Preferred carrier: UPS Ground for pallet shipments.");

    const req2ToolText = JSON.stringify(
      mockNode.requests[2].messages.filter((m) => m.role === "tool")
    );
    expect(req2ToolText).toContain("Collect 3 competing quotes before approving.");
    expect(req2ToolText).toContain("Preferred carrier: UPS Ground for pallet shipments.");

    // User-visible transcript remains clean while full event tree retains tool calls/results
    const loaded = await sendJsonRpc<{
      events: Array<{ role: string; text: string }>;
      allEvents: Array<{ role: string; kind: string }>;
    }>(ws, "session/load", { sessionId: session.id });
    expect(loaded.events.map((e) => e.text)).toEqual([
      "Help me prepare a freight RFQ.",
      "Loaded vendor-rfq and shipping rules.",
      "Which carrier should we put on the RFQ?",
      "Follow-up confirmed with UPS freight."
    ]);
    expect(loaded.allEvents.length).toBeGreaterThan(loaded.events.length);
  });

  test("indexes user and assistant messages in SQLite FTS5 (including startup backfill), serves _zivatron/search/fts, and runs memory_search only on explicit tool invocation", async () => {
    const mockNode = await startScriptedOpenAINode([
      { kind: "text", chunks: ["Logged warranty #8841 for the quantum corrugator."] },
      { kind: "text", chunks: ["4"] },
      {
        kind: "tool_calls",
        calls: [
          {
            id: "call_fts_1",
            name: "memory_search",
            arguments: { query: "corrugator warranty" }
          }
        ]
      },
      { kind: "text", chunks: ["Found warranty #8841 from your earlier session."] }
    ]);
    cleanups.push(() => mockNode.close());

    const homeDir = createTempDir("zivatron-fts5-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "dgx-spark",
            name: "DGX Spark · TensorRT-LLM",
            shortName: "DGX Spark",
            endpoint: mockNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "fts-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=fts-token`);
    cleanups.push(() => ws.close());

    // Session 1: create searchable transcript
    const s1 = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      title: "Corrugator Warranty Log",
      nodeId: "dgx-spark"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: s1.session.id,
      text: "Record our quantum corrugator warranty #8841 expiration."
    });

    // Direct ACP FTS5 search (powers Left Sidebar search bar)
    const searchRes = await sendJsonRpc<{
      results: Array<{
        sessionId: string;
        sessionTitle: string;
        snippet: string;
        role: string;
      }>;
    }>(ws, "_zivatron/search/fts", { query: "corrugator warranty" });

    expect(searchRes.results.length).toBeGreaterThanOrEqual(1);
    expect(searchRes.results[0].sessionId).toBe(s1.session.id);
    expect(searchRes.results[0].sessionTitle).toBe("Corrugator Warranty Log");
    expect(searchRes.results[0].snippet.toLowerCase()).toContain("corrugator");

    // Session 2: normal prompt must NOT automatically run FTS5 or inject past transcripts
    const s2 = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      title: "Fresh Unrelated Chat",
      nodeId: "dgx-spark"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: s2.session.id,
      text: "What is 2 + 2?"
    });

    const normalReqText = JSON.stringify(mockNode.requests[1].messages);
    expect(normalReqText).not.toContain("8841");
    expect(normalReqText).not.toContain("corrugator");

    // Explicit user request invoking memory_search tool
    const explicitTurn = await sendJsonRpc<{ assistantEvent: { text: string } }>(
      ws,
      "session/prompt",
      {
        sessionId: s2.session.id,
        text: "Search my past sessions for corrugator warranty."
      }
    );
    expect(explicitTurn.assistantEvent.text).toBe(
      "Found warranty #8841 from your earlier session."
    );

    // Verify tool result delivered to LLM contained the FTS5 hit from Session 1
    const ftsToolMsgs = mockNode.requests[3].messages.filter((m) => m.role === "tool");
    const ftsToolText = JSON.stringify(ftsToolMsgs);
    expect(ftsToolText).toContain(s1.session.id);
    expect(ftsToolText).toContain("Corrugator Warranty Log");
    expect(ftsToolText).toContain("8841");
  });

  test("lists and saves global and Workspace Skills and Memory Modules with token estimates, soft word-budget status, and override metadata over ACP", async () => {
    const homeDir = createTempDir("zivatron-catalog-rpc-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "catalog-rpc-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=catalog-rpc-token`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/workspace/create", { name: "acme-ops", localOnly: true });

    // Save a global Memory Module with > 2,050 words to verify over_budget status
    const oversizedBody = Array.from({ length: 2050 }, (_, i) => `word${i}`).join(" ");
    const savedGlobalMem = await sendJsonRpc<{
      item: {
        name: string;
        scope: string;
        wordCount: number;
        tokenEstimate: number;
        wordBudgetStatus: string;
      };
    }>(ws, "_zivatron/catalog/save", {
      kind: "memory",
      scope: "global",
      name: "clients",
      description: "Global client handbook",
      tags: ["billing", "sop"],
      body: oversizedBody
    });

    expect(savedGlobalMem.item.name).toBe("clients");
    expect(savedGlobalMem.item.scope).toBe("global");
    expect(savedGlobalMem.item.wordCount).toBe(2050);
    expect(savedGlobalMem.item.tokenEstimate).toBeGreaterThan(500);
    expect(savedGlobalMem.item.wordBudgetStatus).toBe("over_budget");

    // Save a workspace-scoped Memory Module overriding "clients" with lean body
    const savedWsMem = await sendJsonRpc<{
      item: {
        name: string;
        scope: string;
        overridesGlobal: boolean;
        wordBudgetStatus: string;
      };
    }>(ws, "_zivatron/catalog/save", {
      kind: "memory",
      scope: "workspace",
      workspaceId: "acme-ops",
      name: "clients",
      description: "Acme-specific client notes",
      tags: ["acme"],
      body: "Acme priority rate is $195/hr."
    });

    expect(savedWsMem.item.scope).toBe("workspace");
    expect(savedWsMem.item.overridesGlobal).toBe(true);
    expect(savedWsMem.item.wordBudgetStatus).toBe("ok");

    // Save a global Skill
    await sendJsonRpc(ws, "_zivatron/catalog/save", {
      kind: "skill",
      scope: "global",
      name: "quote-review",
      description: "Review vendor quotes against caps",
      tags: ["procurement"],
      body: "Step 1: Compare each line item against the 6% threshold."
    });

    // List catalog for acme-ops workspace
    const listed = await sendJsonRpc<{
      skills: Array<{ name: string; scope: string; tokenEstimate: number }>;
      memories: Array<{ name: string; scope: string; overridesGlobal: boolean }>;
      allMemories: Array<{
        name: string;
        scope: string;
        overridesGlobal: boolean;
        overriddenByWorkspace: boolean;
        wordBudgetStatus: string;
      }>;
    }>(ws, "_zivatron/catalog/list", { workspaceId: "acme-ops" });

    expect(listed.skills.map((s) => s.name)).toEqual([
      "quote-review",
      "ZivatronMemoryWriter",
      "ZivatronSkillWriter"
    ]);
    expect(listed.skills.find((s) => s.name === "quote-review")?.tokenEstimate).toBeGreaterThan(0);

    // Effective memories has only the Workspace override for "clients"
    expect(listed.memories).toHaveLength(1);
    expect(listed.memories[0].scope).toBe("workspace");
    expect(listed.memories[0].overridesGlobal).toBe(true);

    // allMemories includes both Workspace override and the overridden Global entry
    expect(listed.allMemories).toHaveLength(2);
    const globalEntry = listed.allMemories.find((m) => m.scope === "global");
    expect(globalEntry?.overriddenByWorkspace).toBe(true);
    expect(globalEntry?.wordBudgetStatus).toBe("over_budget");
  });

  test("warns/refuses secrets on catalog save, gates memory_search to explicit history requests, isolates Local-Only FTS5 hits, supports FTS5 prefix search, and includes skill directory paths", async () => {
    const mockNode = await startScriptedOpenAINode([
      // 1. Seed a Local-Only workspace transcript
      { kind: "text", chunks: ["Private payroll bonus is $42,000 for quartzproject."] },
      // 2. Normal prompt in default workspace: memory_search MUST NOT be in tools
      { kind: "text", chunks: ["Normal answer without history tool."] },
      // 3. Explicit search prompt in default workspace: memory_search IS in tools, but MUST NOT return private-finances (Local-Only) hit!
      {
        kind: "tool_calls",
        calls: [{ id: "ms_cross", name: "memory_search", arguments: { query: "quartz" } }]
      },
      { kind: "text", chunks: ["No cross-workspace local-only results found."] },
      // 4. Explicit search prompt inside private-finances (same Local-Only workspace): MUST find hit via prefix "quartz"
      {
        kind: "tool_calls",
        calls: [{ id: "ms_same", name: "memory_search", arguments: { query: "quartz" } }]
      },
      { kind: "text", chunks: ["Found quartzproject inside private-finances."] },
      // 5. Load global skill to verify skill directory path is included alongside scripts/references
      {
        kind: "tool_calls",
        calls: [{ id: "ls_path", name: "load_skill", arguments: { name: "pdf-helper" } }]
      },
      { kind: "text", chunks: ["Loaded skill path."] }
    ]);
    cleanups.push(() => mockNode.close());

    const homeDir = createTempDir("zivatron-slice2-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(path.join(homeDir, ".env"), "HOST_MASTER_KEY=host_exact_secret_998877\n", "utf8");
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "pdf-helper", "SKILL.md"),
      `---\nname: pdf-helper\ndescription: PDF helper\n---\nUse scripts/extract.py.`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "pdf-helper", "scripts", "extract.py"),
      "print('extract')\n"
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "dgx-spark",
            name: "DGX Spark",
            shortName: "DGX Spark",
            endpoint: mockNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "slice2-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=slice2-token`);
    cleanups.push(() => ws.close());

    // 1. Hard-refuse exact configured host .env secret on saveCatalogItem (even with confirmSecretWarning: true)
    await expect(
      sendJsonRpc(ws, "_zivatron/catalog/save", {
        kind: "memory",
        scope: "global",
        name: "bad-host-secret",
        description: "contains host secret",
        body: "Key is host_exact_secret_998877",
        confirmSecretWarning: true
      })
    ).rejects.toThrow(/configured host secret|refused/i);

    // 2. Warn on raw secret pattern unless confirmSecretWarning: true
    await expect(
      sendJsonRpc(ws, "_zivatron/catalog/save", {
        kind: "memory",
        scope: "global",
        name: "pattern-secret",
        description: "contains pattern",
        body: "Example key: sk-live-abcdef1234567890"
      })
    ).rejects.toThrow(/secret/i);

    const confirmedSave = await sendJsonRpc<{ item: { name: string } }>(
      ws,
      "_zivatron/catalog/save",
      {
        kind: "memory",
        scope: "global",
        name: "pattern-secret",
        description: "contains pattern",
        body: "Example key: sk-live-abcdef1234567890",
        confirmSecretWarning: true
      }
    );
    expect(confirmedSave.item.name).toBe("pattern-secret");

    // 3. Seed Local-Only workspace transcript
    await sendJsonRpc(ws, "_zivatron/workspace/create", {
      name: "private-finances",
      localOnly: true
    });
    const privSess = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "private-finances",
      title: "Private Payroll",
      nodeId: "dgx-spark"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: privSess.session.id,
      text: "Log quartzproject payroll bonus"
    });

    // FTS5 prefix search matches partial word "quartz"
    const prefixRes = await sendJsonRpc<{ results: Array<{ sessionId: string }> }>(
      ws,
      "_zivatron/search/fts",
      { query: "quartz", workspaceId: "private-finances" }
    );
    expect(prefixRes.results.some((r) => r.sessionId === privSess.session.id)).toBe(true);

    // 4. Normal prompt in default workspace MUST NOT expose memory_search tool
    const defSess = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      title: "Default Chat",
      nodeId: "dgx-spark"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: defSess.session.id,
      text: "Summarize our deployment checklist."
    });
    const normalReqTools = mockNode.requests[1].tools?.map((t) => t.function.name) ?? [];
    expect(normalReqTools).not.toContain("memory_search");

    // 5. Explicit history search in default workspace MUST expose memory_search, and MUST NOT leak private-finances
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: defSess.session.id,
      text: "Search my past sessions for quartz."
    });
    const searchReqTools = mockNode.requests[2].tools?.map((t) => t.function.name) ?? [];
    expect(searchReqTools).toContain("memory_search");
    const crossToolResult = JSON.stringify(
      mockNode.requests[3].messages.find((m) => m.tool_call_id === "ms_cross")?.content ?? ""
    );
    expect(crossToolResult).not.toContain("42,000");
    expect(crossToolResult).not.toContain("quartzproject");

    // 6. Explicit history search inside private-finances DOES find its own Local-Only transcript
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: privSess.session.id,
      text: "Recall from past conversations about quartz."
    });
    const sameToolResult = JSON.stringify(
      mockNode.requests[5].messages.find((m) => m.tool_call_id === "ms_same")?.content ?? ""
    );
    expect(sameToolResult).toContain("quartzproject");

    // 7. load_skill includes skill directory path alongside scripts
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: defSess.session.id,
      text: "Load pdf-helper skill"
    });
    const skillToolResult = JSON.stringify(
      mockNode.requests[7].messages.find((m) => m.tool_call_id === "ls_path")?.content ?? ""
    );
    expect(skillToolResult).toContain("pdf-helper");
    expect(skillToolResult).toContain("extract.py");
    expect(skillToolResult).toMatch(/Directory:|Path:/i);
  });
});
