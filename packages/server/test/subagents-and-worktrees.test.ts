import { afterEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startAgentHostServer } from "../src/index.js";

export interface CapturedChatRequest {
  model: string;
  stream?: boolean;
  messages: Array<{
    role: string;
    content: unknown;
    tool_call_id?: string;
    tool_calls?: Array<{
      id: string;
      type: string;
      function: { name: string; arguments: string };
    }>;
  }>;
  tools?: Array<{
    type: string;
    function: { name: string; description?: string };
  }>;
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
          reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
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

function extractAllMessagesText(req: CapturedChatRequest): string {
  return req.messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

function extractSystemPromptText(req: CapturedChatRequest): string {
  const sys = req.messages.find((m) => m.role === "system");
  if (!sys) return "";
  return typeof sys.content === "string" ? sys.content : JSON.stringify(sys.content);
}

export function writeSseText(res: http.ServerResponse, model: string, text: string): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-text",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}\n\n`
  );
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-text",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

export function writeSseToolCalls(
  res: http.ServerResponse,
  model: string,
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
  preText?: string
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });
  if (preText) {
    res.write(
      `data: ${JSON.stringify({
        id: "cmpl-tc",
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: preText }, finish_reason: null }]
      })}\n\n`
    );
  }
  calls.forEach((call, idx) => {
    res.write(
      `data: ${JSON.stringify({
        id: "cmpl-tc",
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [
          {
            index: 0,
            delta: {
              role: idx === 0 && !preText ? "assistant" : undefined,
              tool_calls: [
                {
                  index: idx,
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) }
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
      id: "cmpl-tc",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

export function writeJsonCompletion(res: http.ServerResponse, model: string, content: string): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "cmpl-json",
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

async function startCustomMockNode(options: {
  models: string[];
  onChat: (req: CapturedChatRequest, reqIndex: number, res: http.ServerResponse) => void;
}): Promise<{
  baseUrl: string;
  requests: CapturedChatRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedChatRequest[] = [];
  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: options.models.map((id) => ({ id, object: "model", loaded: true }))
        })
      );
      return;
    }

    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedChatRequest;
        // Validate strict tool_calls -> tool transcript pairing invariant on every request
        for (let i = 0; i < parsed.messages.length; i++) {
          const m = parsed.messages[i];
          if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
            const expectedIds = new Set(m.tool_calls.map((tc) => tc.id));
            let j = i + 1;
            while (j < parsed.messages.length && parsed.messages[j].role === "tool") {
              if (parsed.messages[j].tool_call_id) {
                expectedIds.delete(parsed.messages[j].tool_call_id!);
              }
              j++;
            }
            if (expectedIds.size > 0) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  error: {
                    message: `Broken transcript invariant: missing tool_result for [${Array.from(expectedIds).join(", ")}]`
                  }
                })
              );
              return;
            }
          }
        }
        const idx = requests.length;
        requests.push(parsed);
        options.onChat(parsed, idx, res);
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

describe("Seam 1: Multi-Hardware Sub-Agents, Slot-Bounded Delegation & Git Worktree Isolation", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("ENVIRONMENT.md provides universal spawn_subagent guidance, JEV Router routes fresh vs forked sub-agents across distinct Hardware Nodes, and child event trees persist with parent_session_id while returning only concise summaries to parent", async () => {
    // 1. Router sidecar routes main session to dgx-spark (72B), fresh sub-agent to mini-4b, and forked sub-agent to workstation-14b
    const routerNode = await startCustomMockNode({
      models: ["qwen3-3b-router"],
      onChat: (req, _idx, res) => {
        const body = extractAllMessagesText(req);
        if (body.includes("Summarize raw vendor log")) {
          writeJsonCompletion(
            res,
            req.model,
            JSON.stringify({
              workspaceId: "default",
              operatingMode: "business-ops",
              nodeId: "mini-4b",
              modelId: "qwen3-4b-fast",
              complexity: "small",
              skillIds: [],
              memoryIds: [],
              reason: "Fast log extraction fits small 4B node"
            })
          );
          return;
        }
        if (body.includes("Verify negotiated secret code")) {
          writeJsonCompletion(
            res,
            req.model,
            JSON.stringify({
              workspaceId: "default",
              operatingMode: "business-ops",
              nodeId: "workstation-14b",
              modelId: "qwen3-14b-instruct",
              complexity: "medium",
              skillIds: [],
              memoryIds: [],
              reason: "Context verification routed to 14B workstation"
            })
          );
          return;
        }
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            workspaceId: "default",
            operatingMode: "business-ops",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            complexity: "large",
            skillIds: [],
            memoryIds: [],
            reason: "Multi-step orchestration routed to DGX Spark 72B"
          })
        );
      }
    });
    cleanups.push(() => routerNode.close());

    // 2. Mini 4B worker handles the FRESH sub-agent (reads verbose file -> returns concise summary)
    const mini4b = await startCustomMockNode({
      models: ["qwen3-4b-fast"],
      onChat: (req, idx, res) => {
        if (idx === 0) {
          writeSseToolCalls(res, req.model, [
            {
              id: "call_child_read_1",
              name: "file_read",
              arguments: { path: "vendor-raw.log" }
            }
          ]);
        } else {
          writeSseText(
            res,
            req.model,
            "Vendor log summary: 3 late shipments from Northwind; credit memo $420 recommended."
          );
        }
      }
    });
    cleanups.push(() => mini4b.close());

    // 3. Workstation 14B worker handles the FORKED sub-agent (sees parent's prior turn context)
    const workstation14b = await startCustomMockNode({
      models: ["qwen3-14b-instruct"],
      onChat: (req, _idx, res) => {
        const allText = extractAllMessagesText(req);
        const sawParentCode = allText.includes("PARENT_PRIOR_NEGOTIATION_CODE_ZIV_8841");
        writeSseText(
          res,
          req.model,
          sawParentCode
            ? "Forked verification confirmed code PARENT_PRIOR_NEGOTIATION_CODE_ZIV_8841."
            : "ERROR: Missing parent context"
        );
      }
    });
    cleanups.push(() => workstation14b.close());

    // 4. DGX Spark 72B orchestrator runs Turn 1 (establishes prior context) and Turn 2 (spawns fresh + forked sub-agents)
    const dgxSpark = await startCustomMockNode({
      models: ["qwen3-72b-fp8"],
      onChat: (req, idx, res) => {
        if (idx === 0) {
          // Turn 1: parent records negotiation code in conversation history
          writeSseText(
            res,
            req.model,
            "Noted negotiation code PARENT_PRIOR_NEGOTIATION_CODE_ZIV_8841 for this session."
          );
          return;
        }
        if (idx === 1) {
          // Turn 2 Step 0: delegate batch of 2 sub-agents (1 fresh default, 1 fork: true)
          writeSseToolCalls(res, req.model, [
            {
              id: "call_spawn_batch_1",
              name: "spawn_subagent",
              arguments: {
                tasks: [
                  {
                    role: "Log Summarizer",
                    task: "Summarize raw vendor log in vendor-raw.log concisely."
                  },
                  {
                    role: "Context Verifier",
                    task: "Verify negotiated secret code from our parent conversation.",
                    fork: true
                  }
                ]
              }
            }
          ]);
          return;
        }
        writeSseText(
          res,
          req.model,
          "Combined orchestration complete: $420 credit memo + verified code ZIV_8841."
        );
      }
    });
    cleanups.push(() => dgxSpark.close());

    const homeDir = createTempDir("zivatron-subagents-s1-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Leave ENVIRONMENT.md uncreated so createHarnessEngine writes DEFAULT_ENVIRONMENT_MD!
    writeFileEnsuringDir(
      path.join(homeDir, "modes", "business-ops.md"),
      "# Operating Mode: business-ops\nCoordinate operations cleanly."
    );
    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "default", "vendor-raw.log"),
      "VERBOSE_INTERMEDIATE_LOG_LINE_ALPHA_999123\n" +
        "Shipment #101 late by 4 days.\nShipment #104 late by 6 days.\nShipment #109 late by 3 days.\n"
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-sidecar",
            name: "Managed Sidecar · JEV 3B",
            shortName: "JEV 3B",
            endpoint: routerNode.baseUrl,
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
            name: "Mini Worker · 4B",
            shortName: "Mini 4B",
            endpoint: mini4b.baseUrl,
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
            id: "workstation-14b",
            name: "Workstation · 14B",
            shortName: "Workstation 14B",
            endpoint: workstation14b.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b-instruct",
            loadedModels: ["qwen3-14b-instruct"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "dgx-spark",
            name: "DGX Spark · 72B",
            shortName: "DGX Spark",
            endpoint: dgxSpark.baseUrl,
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
      accessToken: "subagent-s1-token",
      port: 0
    });
    cleanups.push(() => server.close());

    // Verify DEFAULT_ENVIRONMENT_MD written to disk includes universal spawn_subagent guidance
    const envMd = fs.readFileSync(path.join(homeDir, "ENVIRONMENT.md"), "utf8");
    expect(envMd).toContain("spawn_subagent");
    expect(envMd).toContain("Decision Router");
    expect(envMd).toContain("fork: true");

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=subagent-s1-token`);
    cleanups.push(() => ws.close());

    const subagentUpdates: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "subagent_updated"
      ) {
        subagentUpdates.push(msg.params.update.subagent as Record<string, unknown>);
      }
    });

    const created = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "auto"
    });

    // Turn 1: establish parent conversation history
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Please record our supplier negotiation code PARENT_PRIOR_NEGOTIATION_CODE_ZIV_8841."
    });

    // Verify ENVIRONMENT.md universal delegation guidance is present in the non-default business-ops Operating Mode prompt
    const parentSysPrompt = extractSystemPromptText(dgxSpark.requests[0]);
    expect(parentSysPrompt).toContain("Operating Mode: business-ops");
    expect(parentSysPrompt).toContain("spawn_subagent");

    // Turn 2: parent spawns fresh sub-agent + forked sub-agent in parallel
    const turn2 = await sendJsonRpc<{
      stopReason: string;
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Audit the vendor log and verify our negotiation code using sub-agents."
    });

    expect(turn2.stopReason).toBe("end_turn");
    expect(turn2.assistantEvent.text).toContain("$420 credit memo");
    expect(turn2.assistantEvent.text).toContain("ZIV_8841");

    // Fresh sub-agent ran on mini-4b WITHOUT parent's prior conversation history
    expect(mini4b.requests.length).toBe(2);
    expect(extractAllMessagesText(mini4b.requests[0])).not.toContain(
      "PARENT_PRIOR_NEGOTIATION_CODE_ZIV_8841"
    );

    // Forked sub-agent ran on workstation-14b WITH parent's prior conversation history
    expect(workstation14b.requests.length).toBe(1);
    expect(extractAllMessagesText(workstation14b.requests[0])).toContain(
      "PARENT_PRIOR_NEGOTIATION_CODE_ZIV_8841"
    );

    // Parent's synthesis request (dgxSpark.requests[2]) received ONLY concise summaries — NOT the verbose raw log!
    const parentSynthesisPayload = extractAllMessagesText(dgxSpark.requests[2]);
    expect(parentSynthesisPayload).toContain("3 late shipments from Northwind");
    expect(parentSynthesisPayload).toContain(
      "Forked verification confirmed code PARENT_PRIOR_NEGOTIATION_CODE_ZIV_8841"
    );
    expect(parentSynthesisPayload).not.toContain("VERBOSE_INTERMEDIATE_LOG_LINE_ALPHA_999123");

    // Live subagent_updated notifications were streamed and persisted child transcripts are loadable via session/load
    const completedUpdates = subagentUpdates.filter((u) => u.status === "completed");
    expect(completedUpdates.length).toBe(2);

    const loadedParent = await sendJsonRpc<{
      subagents: Array<{
        subagentId: string;
        childSessionId: string;
        parentSessionId: string;
        role: string;
        nodeId: string;
        modelId: string;
        fork: boolean;
        status: string;
        summary?: string;
      }>;
    }>(ws, "session/load", { sessionId: created.sessionId });

    expect(loadedParent.subagents).toHaveLength(2);
    const freshChildMeta = loadedParent.subagents.find((s) => s.role === "Log Summarizer")!;
    const forkedChildMeta = loadedParent.subagents.find((s) => s.role === "Context Verifier")!;
    expect(freshChildMeta.nodeId).toBe("mini-4b");
    expect(freshChildMeta.modelId).toBe("qwen3-4b-fast");
    expect(freshChildMeta.fork).toBe(false);
    expect(freshChildMeta.parentSessionId).toBe(created.sessionId);

    expect(forkedChildMeta.nodeId).toBe("workstation-14b");
    expect(forkedChildMeta.modelId).toBe("qwen3-14b-instruct");
    expect(forkedChildMeta.fork).toBe(true);

    // Inspecting the fresh child sub-agent via session/load returns its full event tree with parentSessionId linked and intermediate file_read output intact!
    const loadedFreshChild = await sendJsonRpc<{
      session: { id: string; parentSessionId: string | null };
      allEvents: Array<{
        parentSessionId: string | null;
        kind: string;
        toolName?: string;
        text: string;
      }>;
    }>(ws, "session/load", { sessionId: freshChildMeta.childSessionId });

    expect(loadedFreshChild.session.parentSessionId).toBe(created.sessionId);
    expect(loadedFreshChild.allEvents.length).toBeGreaterThanOrEqual(4);
    for (const ev of loadedFreshChild.allEvents) {
      expect(ev.parentSessionId).toBe(created.sessionId);
    }
    const rawReadResult = loadedFreshChild.allEvents.find(
      (e) => e.kind === "tool_result" && e.toolName === "file_read"
    );
    expect(rawReadResult?.text).toContain("VERBOSE_INTERMEDIATE_LOG_LINE_ALPHA_999123");
  });

  test("parallel Wait-for-Batch sub-agents respect per-node maxSlots queuing with live Environment Monitor slot gauges, while async: true sub-agents run non-blocking and post background completion events", async () => {
    let activeWorkerInFlight = 0;
    let peakWorkerInFlight = 0;
    const workerGates: Array<() => void> = [];
    let workerStartedCount = 0;
    const twoWorkersStarted = new Promise<void>((resolve) => {
      const check = () => {
        if (workerStartedCount >= 2) resolve();
      };
      (globalThis as Record<string, unknown>).__checkTwoWorkers = check;
    });

    let releaseAsyncWorker!: () => void;
    let asyncWorkerStartedResolve!: () => void;
    const asyncWorkerStarted = new Promise<void>((r) => {
      asyncWorkerStartedResolve = r;
    });
    const asyncWorkerGate = new Promise<void>((r) => {
      releaseAsyncWorker = r;
    });

    // Worker node has maxSlots: 2
    const workerNode = await startCustomMockNode({
      models: ["qwen3-14b-worker"],
      onChat: (req, _idx, res) => {
        const msgText = extractAllMessagesText(req);
        if (msgText.includes("ASYNC_BG_AUDIT_TASK")) {
          asyncWorkerStartedResolve();
          void asyncWorkerGate.then(() => {
            writeSseText(res, req.model, "Background audit result: BG_AUDIT_CODE_7719 verified.");
          });
          return;
        }

        activeWorkerInFlight += 1;
        peakWorkerInFlight = Math.max(peakWorkerInFlight, activeWorkerInFlight);
        workerStartedCount += 1;
        const notifyCheck = (globalThis as Record<string, unknown>).__checkTwoWorkers as
          | (() => void)
          | undefined;
        notifyCheck?.();

        const taskMatch = msgText.match(/BATCH_ITEM_(\d+)/);
        const itemNum = taskMatch ? taskMatch[1] : String(workerStartedCount);

        workerGates.push(() => {
          activeWorkerInFlight -= 1;
          writeSseText(res, req.model, `Batch item #${itemNum} processed cleanly.`);
        });
      }
    });
    cleanups.push(() => {
      delete (globalThis as Record<string, unknown>).__checkTwoWorkers;
      return workerNode.close();
    });

    const orchestratorNode = await startCustomMockNode({
      models: ["qwen3-72b-fp8"],
      onChat: (req, idx, res) => {
        if (idx === 0) {
          // Turn 1 Step 0: spawn 4 parallel workers onto worker-14b (which only has maxSlots: 2!)
          writeSseToolCalls(res, req.model, [
            {
              id: "call_batch_4",
              name: "spawn_subagent",
              arguments: {
                tasks: [
                  { role: "Worker 1", task: "Process BATCH_ITEM_1", nodeId: "worker-14b", modelId: "qwen3-14b-worker" },
                  { role: "Worker 2", task: "Process BATCH_ITEM_2", nodeId: "worker-14b", modelId: "qwen3-14b-worker" },
                  { role: "Worker 3", task: "Process BATCH_ITEM_3", nodeId: "worker-14b", modelId: "qwen3-14b-worker" },
                  { role: "Worker 4", task: "Process BATCH_ITEM_4", nodeId: "worker-14b", modelId: "qwen3-14b-worker" }
                ]
              }
            }
          ]);
          return;
        }
        if (idx === 1) {
          writeSseText(res, req.model, "All 4 slot-bounded workers finished.");
          return;
        }
        if (idx === 2) {
          // Turn 2 Step 0: spawn an async: true background sub-agent
          writeSseToolCalls(res, req.model, [
            {
              id: "call_async_bg",
              name: "spawn_subagent",
              arguments: {
                role: "Background Auditor",
                task: "Run ASYNC_BG_AUDIT_TASK in background",
                nodeId: "worker-14b",
                modelId: "qwen3-14b-worker",
                async: true
              }
            }
          ]);
          return;
        }
        if (idx === 3) {
          writeSseText(res, req.model, "Launched background auditor; main turn finishing immediately.");
          return;
        }
        // Turn 3: check if parent received background completion event
        const seenText = extractAllMessagesText(req);
        writeSseText(
          res,
          req.model,
          seenText.includes("BG_AUDIT_CODE_7719")
            ? "Parent confirmed background finding BG_AUDIT_CODE_7719."
            : "Parent did NOT see background completion event."
        );
      }
    });
    cleanups.push(() => orchestratorNode.close());

    const homeDir = createTempDir("zivatron-subagents-s2-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "dgx-spark",
            name: "DGX Spark · 72B",
            shortName: "DGX Spark",
            endpoint: orchestratorNode.baseUrl,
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
            id: "worker-14b",
            name: "Workstation · 14B",
            shortName: "Workstation 14B",
            endpoint: workerNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b-worker",
            loadedModels: ["qwen3-14b-worker"],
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
      accessToken: "subagent-s2-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=subagent-s2-token`);
    cleanups.push(() => ws.close());

    const subagentStatuses: Array<{ role: string; status: string; summary?: string }> = [];
    const telemetryFrames: Array<{ activeSlots: number; maxSlots: number; status: string }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "subagent_updated"
      ) {
        const sub = msg.params.update.subagent as {
          role: string;
          status: string;
          summary?: string;
        };
        subagentStatuses.push({ role: sub.role, status: sub.status, summary: sub.summary });
      }
      if (msg.method === "_zivatron/telemetry" && msg.params?.telemetry?.nodes) {
        const w = (
          msg.params.telemetry.nodes as Array<{
            nodeId: string;
            activeSlots: number;
            maxSlots: number;
            status: string;
          }>
        ).find((n) => n.nodeId === "worker-14b");
        if (w) telemetryFrames.push(w);
      }
    });

    const created = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });

    const turn1Promise = sendJsonRpc<{
      stopReason: string;
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Run 4 parallel workers on worker-14b",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });

    // Wait for first 2 workers to saturate worker-14b's 2 slots
    await twoWorkersStarted;
    await new Promise((r) => setTimeout(r, 25));

    expect(activeWorkerInFlight).toBe(2);
    expect(peakWorkerInFlight).toBe(2);

    // Workers 3 and 4 must be queued (not running and not failed!)
    const queuedRoles = subagentStatuses
      .filter((s) => s.status === "queued")
      .map((s) => s.role);
    expect(queuedRoles).toEqual(["Worker 3", "Worker 4"]);

    // Live Environment Monitor snapshot must report 2/2 busy slots on worker-14b
    const liveSnap = await sendJsonRpc<{
      telemetry: {
        nodes: Array<{ nodeId: string; activeSlots: number; maxSlots: number; status: string }>;
      };
    }>(ws, "_zivatron/telemetry/get", {});
    const workerLive = liveSnap.telemetry.nodes.find((n) => n.nodeId === "worker-14b")!;
    expect(workerLive.activeSlots).toBe(2);
    expect(workerLive.maxSlots).toBe(2);
    expect(workerLive.status).toBe("busy");

    // Release 1 slot -> Worker 3 immediately dequeues while Worker 4 waits, keeping activeSlots <= 2
    workerGates.shift()!();
    while (workerGates.length < 2) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(activeWorkerInFlight).toBe(2);
    expect(peakWorkerInFlight).toBe(2);

    // Drain remaining 3 workers (1, then last 2)
    workerGates.shift()!();
    while (workerGates.length < 2) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(peakWorkerInFlight).toBe(2);

    while (workerGates.length > 0) {
      workerGates.shift()!();
    }

    const turn1 = await turn1Promise;
    expect(turn1.stopReason).toBe("end_turn");
    expect(turn1.assistantEvent.text).toBe("All 4 slot-bounded workers finished.");
    expect(peakWorkerInFlight).toBe(2);
    expect(telemetryFrames.some((f) => f.activeSlots === 2 && f.status === "busy")).toBe(true);

    // Verify all 4 summaries reached parent tool_result and worker-14b returned to 0/2 slots
    const synthReqText = extractAllMessagesText(orchestratorNode.requests[1]);
    expect(synthReqText).toContain("Batch item #1 processed cleanly.");
    expect(synthReqText).toContain("Batch item #4 processed cleanly.");

    const idleSnap = await sendJsonRpc<{
      telemetry: { nodes: Array<{ nodeId: string; activeSlots: number }> };
    }>(ws, "_zivatron/telemetry/get", {});
    expect(idleSnap.telemetry.nodes.find((n) => n.nodeId === "worker-14b")?.activeSlots).toBe(0);

    // Part B: async: true background sub-agent lets parent turn complete immediately while worker runs in background
    const turn2 = await sendJsonRpc<{
      stopReason: string;
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Start background audit now",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });
    expect(turn2.stopReason).toBe("end_turn");
    expect(turn2.assistantEvent.text).toContain("finishing immediately");

    await asyncWorkerStarted;
    // Parent turn ALREADY returned while async worker is still held open!
    releaseAsyncWorker();

    // Wait for background subagent_updated completion broadcast over WebSocket
    const deadline = Date.now() + 2500;
    while (
      !subagentStatuses.some(
        (s) => s.role === "Background Auditor" && s.status === "completed"
      ) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const bgDone = subagentStatuses.find(
      (s) => s.role === "Background Auditor" && s.status === "completed"
    );
    expect(bgDone?.summary).toContain("BG_AUDIT_CODE_7719");

    // Follow-up turn on parent session sees the posted background completion event!
    const turn3 = await sendJsonRpc<{
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "What did the background auditor report?",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });
    expect(turn3.assistantEvent.text).toBe(
      "Parent confirmed background finding BG_AUDIT_CODE_7719."
    );
  });

  test("enforces maxSubagentDepth = 1 by default, supports configuring up to hard cap 2 without slot deadlock, rejects depth > 2, and hard-blocks cloud sub-agents in Local-Only Workspaces", async () => {
    let depth2InFlightListSnap: Array<{ role: string; depth: number; status: string }> = [];
    let checkInFlightPromise: Promise<void> | null = null;
    let triggerInFlightCheck: (() => Promise<void>) | null = null;

    const routerNode = await startCustomMockNode({
      models: ["qwen3-3b-router"],
      onChat: (req, _idx, res) => {
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            workspaceId: "confidential-books",
            operatingMode: "default",
            nodeId: "single-slot-worker",
            modelId: "qwen3-8b-local",
            complexity: "small",
            skillIds: [],
            memoryIds: [],
            reason: "Route to local 8B worker"
          })
        );
      }
    });
    cleanups.push(() => routerNode.close());

    // Single-slot worker (maxSlots: 1) proves depth-1 -> depth-2 synchronous nesting yields slot without deadlocking!
    const singleSlotWorker = await startCustomMockNode({
      models: ["qwen3-8b-local"],
      onChat: (req, _idx, res) => {
        const msgText = extractAllMessagesText(req);

        // Case A: Depth-1 worker under default maxSubagentDepth = 1 tries to recurse
        if (msgText.includes("TRY_RECURSE_UNDER_DEFAULT_1")) {
          const hasToolResult = req.messages.some((m) => m.role === "tool");
          if (!hasToolResult) {
            writeSseToolCalls(res, req.model, [
              {
                id: "call_d1_blocked",
                name: "spawn_subagent",
                arguments: {
                  role: "Illegal Depth 2",
                  task: "Should be blocked at depth 1"
                }
              }
            ]);
          } else {
            const sawRejection = msgText.includes("Sub-agent recursion rejected");
            writeSseText(
              res,
              req.model,
              sawRejection
                ? "Depth-1 handled recursion rejection at maxSubagentDepth=1."
                : "ERROR: Depth-2 was unexpectedly allowed!"
            );
          }
          return;
        }

        // Case B2: Depth-2 Specialist under maxSubagentDepth = 2 tries to recurse to Depth 3 (must be rejected!)
        if (msgText.includes("DEPTH_2_SPECIALIST_TASK")) {
          const hasToolResult = req.messages.some((m) => m.role === "tool");
          if (!hasToolResult) {
            checkInFlightPromise = triggerInFlightCheck ? triggerInFlightCheck() : Promise.resolve();
            void checkInFlightPromise.then(() => {
              writeSseToolCalls(res, req.model, [
                {
                  id: "call_d2_blocked_d3",
                  name: "spawn_subagent",
                  arguments: {
                    role: "Illegal Depth 3",
                    task: "Should be blocked at depth 2"
                  }
                }
              ]);
            });
          } else {
            const sawD3Rejection =
              msgText.includes("Sub-agent recursion rejected") &&
              msgText.includes("maxSubagentDepth (2)");
            writeSseText(
              res,
              req.model,
              sawD3Rejection
                ? "Depth-2 specialist finished (depth-3 cleanly rejected)."
                : "ERROR: Depth-3 rejection missing!"
            );
          }
          return;
        }

        // Case B1: Depth-1 Coordinator under maxSubagentDepth = 2 spawns Depth-2 Specialist
        if (msgText.includes("DEPTH_1_COORDINATOR_TASK")) {
          const hasToolResult = req.messages.some((m) => m.role === "tool");
          if (!hasToolResult) {
            writeSseToolCalls(res, req.model, [
              {
                id: "call_d1_to_d2",
                name: "spawn_subagent",
                arguments: {
                  role: "Depth-2 Specialist",
                  task: "Execute DEPTH_2_SPECIALIST_TASK",
                  nodeId: "single-slot-worker",
                  modelId: "qwen3-8b-local"
                }
              }
            ]);
          } else {
            writeSseText(res, req.model, `Coordinator wrapped specialist: ${msgText.includes("Depth-2 specialist finished")}`);
          }
          return;
        }

        writeSseText(res, req.model, "Fallback worker ok.");
      }
    });
    cleanups.push(() => singleSlotWorker.close());

    const cloudNode = await startCustomMockNode({
      models: ["gpt-4.1-cloud"],
      onChat: (_req, _idx, res) => {
        writeSseText(res, "gpt-4.1-cloud", "SHOULD_NEVER_BE_CALLED_IN_LOCAL_ONLY");
      }
    });
    cleanups.push(() => cloudNode.close());

    const orchestrator = await startCustomMockNode({
      models: ["qwen3-72b-fp8"],
      onChat: (req, idx, res) => {
        if (idx === 0) {
          // Turn 1: test default maxSubagentDepth = 1
          writeSseToolCalls(res, req.model, [
            {
              id: "call_root_d1",
              name: "spawn_subagent",
              arguments: {
                role: "Depth-1 Worker",
                task: "Run TRY_RECURSE_UNDER_DEFAULT_1"
              }
            }
          ]);
          return;
        }
        if (idx === 1) {
          writeSseText(res, req.model, "Turn 1 verified maxSubagentDepth=1.");
          return;
        }
        if (idx === 2) {
          // Turn 2: test maxSubagentDepth = 2 (depth 0 -> depth 1 -> depth 2 -> rejects depth 3)
          writeSseToolCalls(res, req.model, [
            {
              id: "call_root_coord",
              name: "spawn_subagent",
              arguments: {
                role: "Depth-1 Coordinator",
                task: "Run DEPTH_1_COORDINATOR_TASK",
                nodeId: "single-slot-worker",
                modelId: "qwen3-8b-local"
              }
            }
          ]);
          return;
        }
        if (idx === 3) {
          writeSseText(res, req.model, "Turn 2 verified maxSubagentDepth=2 chain.");
          return;
        }
        if (idx === 4) {
          // Turn 3: attempt to pin cloud node (without modelId) inside Local-Only workspace while JEV Router is active
          writeSseToolCalls(res, req.model, [
            {
              id: "call_cloud_in_local_only",
              name: "spawn_subagent",
              arguments: {
                role: "Cloud Attempt",
                task: "Try running on cloud node in Local-Only workspace",
                nodeId: "cloud-openai"
              }
            }
          ]);
          return;
        }
        const t3Payload = extractAllMessagesText(req);
        writeSseText(
          res,
          req.model,
          t3Payload.includes("blocked in Local-Only Workspace")
            ? "Local-Only lock blocked cloud sub-agent."
            : `Unexpected cloud sub-agent outcome: ${t3Payload.slice(-200)}`
        );
      }
    });
    cleanups.push(() => orchestrator.close());

    const homeDir = createTempDir("zivatron-subagents-s3-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "confidential-books", ".harness", "workspace.json"),
      JSON.stringify({ localOnly: true }, null, 2)
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-sidecar",
            name: "Managed Sidecar · JEV 3B",
            shortName: "JEV 3B",
            endpoint: routerNode.baseUrl,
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
            id: "single-slot-worker",
            name: "Single Slot Worker · 8B",
            shortName: "Worker 8B",
            endpoint: singleSlotWorker.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-8b-local",
            loadedModels: ["qwen3-8b-local"],
            contextWindow: 32768,
            maxSlots: 1,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "dgx-spark",
            name: "DGX Spark · 72B",
            shortName: "DGX Spark",
            endpoint: orchestrator.baseUrl,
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
            id: "cloud-openai",
            name: "OpenAI Cloud",
            shortName: "OpenAI",
            endpoint: cloudNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "gpt-4.1-cloud",
            loadedModels: ["gpt-4.1-cloud"],
            contextWindow: 128000,
            maxSlots: 4,
            tier: "large",
            isCloud: true,
            selectableAsPrimary: true
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "subagent-s3-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=subagent-s3-token`);
    cleanups.push(() => ws.close());

    const init = await sendJsonRpc<{ state: { config: { maxSubagentDepth?: number } } }>(
      ws,
      "initialize",
      {}
    );
    expect(init.state.config.maxSubagentDepth).toBe(1);

    const created = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "confidential-books",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });

    // 1. Default maxSubagentDepth = 1 rejects depth-1 -> depth-2 recursion
    const t1 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Test default depth=1 limit",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });
    expect(t1.assistantEvent.text).toBe("Turn 1 verified maxSubagentDepth=1.");
    expect(extractAllMessagesText(orchestrator.requests[1])).toContain(
      "Depth-1 handled recursion rejection at maxSubagentDepth=1."
    );

    // 2. Configuring maxSubagentDepth clamps at hard cap 2 and allows depth-1 -> depth-2 while rejecting depth-3
    const updatedCfg = await sendJsonRpc<{ config: { maxSubagentDepth?: number } }>(
      ws,
      "_zivatron/config/update",
      { maxSubagentDepth: 99 }
    );
    expect(updatedCfg.config.maxSubagentDepth).toBe(2);

    triggerInFlightCheck = async () => {
      const liveList = await sendJsonRpc<{
        subagents: Array<{ role: string; depth: number; status: string }>;
      }>(ws, "_zivatron/subagents/list", { parentSessionId: created.sessionId });
      depth2InFlightListSnap = liveList.subagents;
    };

    const t2 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Test depth=2 nesting on single-slot node",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });
    expect(t2.assistantEvent.text).toBe("Turn 2 verified maxSubagentDepth=2 chain.");
    expect(extractAllMessagesText(orchestrator.requests[3])).toContain(
      "Coordinator wrapped specialist: true"
    );

    // Live _zivatron/subagents/list on root session included the in-flight depth-2 specialist with status "running"
    const liveD2 = depth2InFlightListSnap.find((s) => s.role === "Depth-2 Specialist");
    expect(liveD2?.depth).toBe(2);
    expect(liveD2?.status).toBe("running");

    // 3. Local-Only workspace hard-blocks cloud sub-agent request even when JEV Router is configured
    const t3 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Test Local-Only cloud sub-agent block",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });
    expect(t3.assistantEvent.text).toBe("Local-Only lock blocked cloud sub-agent.");
    expect(cloudNode.requests.length).toBe(0);
  });

  test("supports parallel reads and per-file-locked serial writes in shared Workspaces, isolates parallel file mutations via Git worktrees in Git Workspaces, and rejects worktree: true cleanly in non-Git Workspaces", async () => {
    const workerNode = await startCustomMockNode({
      models: ["qwen3-14b-coder"],
      onChat: (req, _idx, res) => {
        const allText = extractAllMessagesText(req);
        const toolMessages = req.messages.filter((m) => m.role === "tool");

        // Shared-workspace concurrent writer A & B: read shared.txt -> edit shared.txt (re-reading on stale lock!)
        if (allText.includes("SHARED_LOCK_WRITER_A") || allText.includes("SHARED_LOCK_WRITER_B")) {
          const isA = allText.includes("SHARED_LOCK_WRITER_A");
          const tag = isA ? "LINE_FROM_WRITER_A" : "LINE_FROM_WRITER_B";

          if (toolMessages.length === 0) {
            writeSseToolCalls(res, req.model, [
              { id: `read_init_${tag}`, name: "file_read", arguments: { path: "shared.txt" } }
            ]);
            return;
          }
          const lastToolContent = String(toolMessages[toolMessages.length - 1].content ?? "");
          if (lastToolContent.includes("Stale file error")) {
            // Re-read after serialized lock detected concurrent modification!
            writeSseToolCalls(res, req.model, [
              { id: `reread_${tag}`, name: "file_read", arguments: { path: "shared.txt" } }
            ]);
            return;
          }
          if (!lastToolContent.startsWith("Wrote ")) {
            const currentBody = lastToolContent.trimEnd();
            writeSseToolCalls(res, req.model, [
              {
                id: `write_${tag}_${toolMessages.length}`,
                name: "file_write",
                arguments: {
                  path: "shared.txt",
                  content: `${currentBody}\n${tag}\n`
                }
              }
            ]);
            return;
          }
          writeSseText(res, req.model, `Completed serialized write ${tag}.`);
          return;
        }

        // Git Worktree Isolated Writers 1 & 2: both overwrite src/pricing.ts in parallel without conflict!
        if (allText.includes("WORKTREE_VARIANT_ALPHA") || allText.includes("WORKTREE_VARIANT_BETA")) {
          const isAlpha = allText.includes("WORKTREE_VARIANT_ALPHA");
          const replacement = isAlpha
            ? "export const DISCOUNT_TIER = 'ALPHA_15_PCT';\n"
            : "export const DISCOUNT_TIER = 'BETA_25_PCT';\n";
          if (toolMessages.length === 0) {
            writeSseToolCalls(res, req.model, [
              {
                id: `wt_read_${isAlpha ? "a" : "b"}`,
                name: "file_read",
                arguments: { path: "src/pricing.ts" }
              }
            ]);
            return;
          }
          if (toolMessages.length === 1) {
            writeSseToolCalls(res, req.model, [
              {
                id: `wt_write_${isAlpha ? "a" : "b"}`,
                name: "file_write",
                arguments: { path: "src/pricing.ts", content: replacement }
              }
            ]);
            return;
          }
          writeSseText(
            res,
            req.model,
            isAlpha ? "Alpha pricing variant written in isolated worktree." : "Beta pricing variant written in isolated worktree."
          );
          return;
        }

        writeSseText(res, req.model, "Worker done.");
      }
    });
    cleanups.push(() => workerNode.close());

    const orchestrator = await startCustomMockNode({
      models: ["qwen3-72b-fp8"],
      onChat: (req, idx, res) => {
        if (idx === 0) {
          // Turn 1 (non-Git workspace 'accounting'): concurrent shared-file reads + per-file-locked writes
          writeSseToolCalls(res, req.model, [
            {
              id: "call_shared_lock_pair",
              name: "spawn_subagent",
              arguments: {
                tasks: [
                  {
                    role: "Ledger Writer A",
                    task: "Run SHARED_LOCK_WRITER_A on shared.txt",
                    nodeId: "coder-14b",
                    modelId: "qwen3-14b-coder"
                  },
                  {
                    role: "Ledger Writer B",
                    task: "Run SHARED_LOCK_WRITER_B on shared.txt",
                    nodeId: "coder-14b",
                    modelId: "qwen3-14b-coder"
                  }
                ]
              }
            }
          ]);
          return;
        }
        if (idx === 1) {
          writeSseText(res, req.model, "Shared lock batch done.");
          return;
        }
        if (idx === 2) {
          // Turn 2 (non-Git workspace 'accounting'): requesting worktree: true fails cleanly
          writeSseToolCalls(res, req.model, [
            {
              id: "call_non_git_wt",
              name: "spawn_subagent",
              arguments: {
                role: "Non-Git Worktree Attempt",
                task: "Attempt worktree in non-git folder",
                worktree: true,
                nodeId: "coder-14b",
                modelId: "qwen3-14b-coder"
              }
            }
          ]);
          return;
        }
        if (idx === 3) {
          const seen = extractAllMessagesText(req);
          writeSseText(
            res,
            req.model,
            seen.includes("not an initialized Git repository")
              ? "Cleanly rejected worktree on non-Git workspace."
              : `Unexpected non-git result: ${seen.slice(-180)}`
          );
          return;
        }
        if (idx === 4) {
          // Turn 3 (Git workspace 'code-repo'): 2 parallel worktree: true sub-agents mutating src/pricing.ts simultaneously
          writeSseToolCalls(res, req.model, [
            {
              id: "call_git_worktrees",
              name: "spawn_subagent",
              arguments: {
                tasks: [
                  {
                    role: "Variant Alpha",
                    task: "Implement WORKTREE_VARIANT_ALPHA in src/pricing.ts",
                    worktree: true,
                    nodeId: "coder-14b",
                    modelId: "qwen3-14b-coder"
                  },
                  {
                    role: "Variant Beta",
                    task: "Implement WORKTREE_VARIANT_BETA in src/pricing.ts",
                    worktree: true,
                    nodeId: "coder-14b",
                    modelId: "qwen3-14b-coder"
                  }
                ]
              }
            }
          ]);
          return;
        }
        writeSseText(res, req.model, "Both isolated Git worktrees completed cleanly.");
      }
    });
    cleanups.push(() => orchestrator.close());

    const homeDir = createTempDir("zivatron-subagents-s4-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Workspace 1: non-Git accounting folder
    const accountingDir = path.join(homeDir, "workspaces", "accounting");
    writeFileEnsuringDir(path.join(accountingDir, "shared.txt"), "INITIAL_LEDGER_HEADER\n");

    // Workspace 2: initialized Git repository with an initial commit
    const gitRepoDir = path.join(homeDir, "workspaces", "code-repo");
    writeFileEnsuringDir(
      path.join(gitRepoDir, "src", "pricing.ts"),
      "export const DISCOUNT_TIER = 'BASELINE_0_PCT';\n"
    );
    execFileSync("git", ["-C", gitRepoDir, "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", gitRepoDir, "config", "user.email", "test@zivatron.local"], {
      stdio: "ignore"
    });
    execFileSync("git", ["-C", gitRepoDir, "config", "user.name", "Zivatron Test"], {
      stdio: "ignore"
    });
    execFileSync("git", ["-C", gitRepoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", gitRepoDir, "commit", "-m", "initial pricing baseline"], {
      stdio: "ignore"
    });

    // Enable YOLO policy in config so file_write auto-runs without manual UI approval cards in this backend test
    writeFileEnsuringDir(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-agent-host",
          toolApprovalPolicy: "yolo",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "dgx-spark",
          defaultWorkspaceId: "accounting"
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
            id: "dgx-spark",
            name: "DGX Spark · 72B",
            shortName: "DGX Spark",
            endpoint: orchestrator.baseUrl,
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
            id: "coder-14b",
            name: "Coder · 14B",
            shortName: "Coder 14B",
            endpoint: workerNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b-coder",
            loadedModels: ["qwen3-14b-coder"],
            contextWindow: 65536,
            maxSlots: 4,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "subagent-s4-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=subagent-s4-token`);
    cleanups.push(() => ws.close());

    // 1. Shared non-Git Workspace: parallel reads + per-file-locked writes preserve BOTH writers' lines without corruption!
    const accSession = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "accounting",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: accSession.sessionId,
      text: "Update shared.txt via 2 concurrent sub-agents",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });

    const finalSharedTxt = fs.readFileSync(path.join(accountingDir, "shared.txt"), "utf8");
    expect(finalSharedTxt).toContain("INITIAL_LEDGER_HEADER");
    expect(finalSharedTxt).toContain("LINE_FROM_WRITER_A");
    expect(finalSharedTxt).toContain("LINE_FROM_WRITER_B");

    // 2. Requesting worktree: true in non-Git Workspace 'accounting' fails cleanly with actionable error
    const nonGitWtTurn = await sendJsonRpc<{ assistantEvent: { text: string } }>(
      ws,
      "session/prompt",
      {
        sessionId: accSession.sessionId,
        text: "Try worktree in accounting",
        seedMode: "manual",
        nodeId: "dgx-spark",
        modelId: "qwen3-72b-fp8"
      }
    );
    expect(nonGitWtTurn.assistantEvent.text).toBe(
      "Cleanly rejected worktree on non-Git workspace."
    );

    // 3. Git Workspace 'code-repo': 2 parallel worktree: true sub-agents mutate src/pricing.ts in separate Git worktrees
    const gitSession = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "code-repo",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });
    const gitTurn = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: gitSession.sessionId,
      text: "Build Alpha and Beta pricing variants in isolated Git worktrees",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });
    expect(gitTurn.assistantEvent.text).toBe(
      "Both isolated Git worktrees completed cleanly."
    );

    // Main Git Workspace checkout remains completely untouched at baseline!
    expect(fs.readFileSync(path.join(gitRepoDir, "src", "pricing.ts"), "utf8")).toBe(
      "export const DISCOUNT_TIER = 'BASELINE_0_PCT';\n"
    );

    // Both isolated Git worktrees exist on distinct branches with their own uncorrupted edits!
    const loadedGitSess = await sendJsonRpc<{
      subagents: Array<{
        role: string;
        status: string;
        worktree: boolean;
        worktreePath?: string;
        worktreeBranch?: string;
      }>;
    }>(ws, "session/load", { sessionId: gitSession.sessionId });

    const alphaSub = loadedGitSess.subagents.find((s) => s.role === "Variant Alpha")!;
    const betaSub = loadedGitSess.subagents.find((s) => s.role === "Variant Beta")!;
    expect(alphaSub.status).toBe("completed");
    expect(betaSub.status).toBe("completed");
    expect(alphaSub.worktree).toBe(true);
    expect(betaSub.worktree).toBe(true);
    expect(alphaSub.worktreePath).toBeTruthy();
    expect(betaSub.worktreePath).toBeTruthy();
    expect(alphaSub.worktreePath).not.toBe(betaSub.worktreePath);
    expect(alphaSub.worktreeBranch).toMatch(/^zivatron\/sub_/);
    expect(betaSub.worktreeBranch).toMatch(/^zivatron\/sub_/);

    expect(fs.readFileSync(path.join(alphaSub.worktreePath!, "src", "pricing.ts"), "utf8")).toBe(
      "export const DISCOUNT_TIER = 'ALPHA_15_PCT';\n"
    );
    expect(fs.readFileSync(path.join(betaSub.worktreePath!, "src", "pricing.ts"), "utf8")).toBe(
      "export const DISCOUNT_TIER = 'BETA_25_PCT';\n"
    );
  });

  test("Interrupt Now on parent session cancels active and queued child sub-agents with fail-closed synthetic cancelled/aborted recovery and releases all slots", async () => {
    let childToolStartedResolve!: () => void;
    const childToolStarted = new Promise<void>((r) => {
      childToolStartedResolve = r;
    });

    const slowWorker = await startCustomMockNode({
      models: ["qwen3-14b-worker"],
      onChat: (req, idx, res) => {
        if (idx === 0) {
          // Child 1 invokes a long-running shell command so it has an in-flight tool_call in SQLite when parent aborts!
          const sleepCmd =
            process.platform === "win32"
              ? "Start-Sleep -Seconds 15"
              : "sleep 15";
          writeSseToolCalls(res, req.model, [
            {
              id: "call_child_long_sleep",
              name: "terminal_exec",
              arguments: { command: sleepCmd }
            }
          ]);
          setTimeout(() => childToolStartedResolve(), 40);
          return;
        }
        // Child 2 (if dequeued) hangs streaming until connection closes on abort
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });
      }
    });
    cleanups.push(() => slowWorker.close());

    const orchestrator = await startCustomMockNode({
      models: ["qwen3-72b-fp8"],
      onChat: (req, idx, res) => {
        if (idx === 0) {
          // Turn 1: spawn 2 sub-agents onto 1-slot worker (1 active running tool, 1 queued)
          writeSseToolCalls(res, req.model, [
            {
              id: "call_parent_spawn_to_abort",
              name: "spawn_subagent",
              arguments: {
                tasks: [
                  {
                    role: "Long Runner",
                    task: "Run long command",
                    nodeId: "worker-14b",
                    modelId: "qwen3-14b-worker"
                  },
                  {
                    role: "Queued Runner",
                    task: "Wait behind slot 1",
                    nodeId: "worker-14b",
                    modelId: "qwen3-14b-worker"
                  }
                ]
              }
            }
          ]);
          return;
        }
        // Turn 2 after interrupt: startCustomMockNode strictly validates that call_parent_spawn_to_abort has a matching tool_result!
        writeSseText(res, req.model, "Follow-up turn succeeded cleanly after parent+child interrupt.");
      }
    });
    cleanups.push(() => orchestrator.close());

    const homeDir = createTempDir("zivatron-subagents-s5-");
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
            id: "dgx-spark",
            name: "DGX Spark · 72B",
            shortName: "DGX Spark",
            endpoint: orchestrator.baseUrl,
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
            id: "worker-14b",
            name: "Workstation · 14B",
            shortName: "Workstation 14B",
            endpoint: slowWorker.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b-worker",
            loadedModels: ["qwen3-14b-worker"],
            contextWindow: 65536,
            maxSlots: 1,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "subagent-s5-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=subagent-s5-token`);
    cleanups.push(() => ws.close());

    const created = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });

    const promptPromise = sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Run long sub-agents then interrupt",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });

    await childToolStarted;
    await new Promise((r) => setTimeout(r, 40));

    // Trigger Interrupt Now on parent session
    const interruptRes = await sendJsonRpc<{ interrupted: boolean }>(
      ws,
      "_zivatron/turn/interrupt",
      { sessionId: created.sessionId }
    );
    expect(interruptRes.interrupted).toBe(true);

    const promptOutcome = await promptPromise;
    expect(promptOutcome.stopReason).toBe("interrupted");

    // Verify all slots on both dgx-spark and worker-14b are 0
    const snap = await sendJsonRpc<{
      telemetry: { nodes: Array<{ nodeId: string; activeSlots: number }> };
    }>(ws, "_zivatron/telemetry/get", {});
    for (const n of snap.telemetry.nodes) {
      expect(n.activeSlots).toBe(0);
    }

    // Verify parent and child sub-agent event trees both have synthetic "cancelled/aborted" tool_result rows
    const loadedParent = await sendJsonRpc<{
      allEvents: Array<{ kind: string; toolCallId?: string; text: string; isError?: boolean }>;
      subagents: Array<{
        role: string;
        childSessionId: string;
        status: string;
      }>;
    }>(ws, "session/load", { sessionId: created.sessionId });

    const parentRecovered = loadedParent.allEvents.find(
      (e) => e.kind === "tool_result" && e.toolCallId === "call_parent_spawn_to_abort"
    );
    expect(parentRecovered?.isError).toBe(true);
    expect(parentRecovered?.text).toContain("cancelled/aborted");

    expect(loadedParent.subagents).toHaveLength(2);
    for (const sub of loadedParent.subagents) {
      expect(sub.status).toBe("cancelled");
    }

    const longRunnerMeta = loadedParent.subagents.find((s) => s.role === "Long Runner")!;
    const loadedChild1 = await sendJsonRpc<{
      allEvents: Array<{
        parentSessionId: string | null;
        kind: string;
        toolCallId?: string;
        text: string;
        isError?: boolean;
      }>;
    }>(ws, "session/load", { sessionId: longRunnerMeta.childSessionId });

    const childRecovered = loadedChild1.allEvents.find(
      (e) => e.kind === "tool_result" && e.toolCallId === "call_child_long_sleep"
    );
    expect(childRecovered?.parentSessionId).toBe(created.sessionId);
    expect(childRecovered?.isError).toBe(true);
    expect(childRecovered?.text).toContain("cancelled/aborted");

    // Verify follow-up turn on parent session succeeds cleanly on strict transcript-validating provider!
    const followUp = await sendJsonRpc<{
      stopReason: string;
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: created.sessionId,
      text: "Continue after interrupt",
      seedMode: "manual",
      nodeId: "dgx-spark",
      modelId: "qwen3-72b-fp8"
    });
    expect(followUp.stopReason).toBe("end_turn");
    expect(followUp.assistantEvent.text).toBe(
      "Follow-up turn succeeded cleanly after parent+child interrupt."
    );
  });
});
