import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startAgentHostServer, type AgentHostServer } from "../src/index.js";

interface CapturedChatRequest {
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
}

interface ContextBudgetPayload {
  usedTokens: number;
  contextWindow: number;
  usagePct: number;
  preCompactThresholdPct: number;
  snapThresholdPct: number;
  status: "warm" | "pre_compacting" | "compacted";
  statusLabel: string;
  precomputedReady: boolean;
  compactionCount: number;
  lastStrategy?: string | null;
  lastCompactionNodeId?: string | null;
}

interface SessionPayload {
  id: string;
  workspaceId: string;
  nodeId: string;
  modelId: string;
  activeSkills: string[];
  activeMemories: string[];
  droppingSkills: string[];
  droppingMemories: string[];
  contextBudget?: ContextBudgetPayload;
}

interface EventPayload {
  id: string;
  parentId: string | null;
  role: string;
  kind: string;
  text: string;
  userVisible: boolean;
  agentVisible: boolean;
  compaction?: {
    strategy: string;
    compactionNodeId?: string;
    readFiles: string[];
    modifiedFiles: string[];
    keptSkills: string[];
    droppedSkills: string[];
    keptMemories: string[];
    droppedMemories: string[];
  };
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part) {
          return String((part as { text?: unknown }).text ?? "");
        }
        return JSON.stringify(part);
      })
      .join("\n");
  }
  return JSON.stringify(content ?? "");
}

function extractAllNonSystemText(req: CapturedChatRequest): string {
  return req.messages
    .filter((m) => m.role !== "system")
    .map((m) => `[${m.role}] ${extractMessageText(m.content)}`)
    .join("\n");
}

function extractSystemPromptText(req: CapturedChatRequest): string {
  const sys = req.messages.find((m) => m.role === "system");
  if (!sys) return "";
  return extractMessageText(sys.content);
}

function writeSseToolCallsWithUsage(
  res: http.ServerResponse,
  model: string,
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number }
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });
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
              role: idx === 0 ? "assistant" : undefined,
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
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      ...(usage
        ? {
            usage: {
              prompt_tokens: usage.promptTokens,
              completion_tokens: usage.completionTokens,
              total_tokens: usage.totalTokens
            }
          }
        : {})
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeSseTextWithUsage(
  res: http.ServerResponse,
  model: string,
  text: string,
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number }
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-sse",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}\n\n`
  );
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-sse",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(usage
        ? {
            usage: {
              prompt_tokens: usage.promptTokens,
              completion_tokens: usage.completionTokens,
              total_tokens: usage.totalTokens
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

interface MockNodeHandle {
  baseUrl: string;
  requests: CapturedChatRequest[];
  activeConcurrent: number;
  maxObservedConcurrent: number;
  close: () => Promise<void>;
}

async function startMockInferenceNode(
  models: string[],
  handler: (
    req: CapturedChatRequest,
    idx: number,
    res: http.ServerResponse
  ) => void | Promise<void>
): Promise<MockNodeHandle> {
  const requests: CapturedChatRequest[] = [];
  const handle: MockNodeHandle = {
    baseUrl: "",
    requests,
    activeConcurrent: 0,
    maxObservedConcurrent: 0,
    close: async () => {}
  };

  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: models.map((id) => ({ id, object: "model", loaded: true }))
        })
      );
      return;
    }

    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedChatRequest;
        const idx = requests.length;
        requests.push(parsed);
        handle.activeConcurrent += 1;
        handle.maxObservedConcurrent = Math.max(
          handle.maxObservedConcurrent,
          handle.activeConcurrent
        );
        let decremented = false;
        const dec = () => {
          if (!decremented) {
            decremented = true;
            handle.activeConcurrent -= 1;
          }
        };
        res.once("finish", dec);
        res.once("close", dec);
        void Promise.resolve(handler(parsed, idx, res)).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json" });
          }
          res.end(JSON.stringify({ error: { message: String(err) } }));
        });
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address() as AddressInfo;
  handle.baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  handle.close = () =>
    new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  return handle;
}

describe("Ticket 16 — Pre-Computed Frozen-Prefix Compaction (65% → 80%) & Context Budget", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("spawns async Compaction Sub-Agent on smaller local Hardware Node at >=65% while user chats uninterrupted in 65%→80%, then snaps summary + verbatim tail instantaneously at >=80%", async () => {
    const homeDir = createTempDir("ziv-compact-cycle1-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let releaseSmallNodeCompaction!: () => void;
    let smallNodeStartedResolve!: () => void;
    const smallNodeCompactionStarted = new Promise<void>((resolve) => {
      smallNodeStartedResolve = resolve;
    });
    const smallNodeGate = new Promise<void>((resolve) => {
      releaseSmallNodeCompaction = resolve;
    });

    const primaryTokenScript = [
      { reply: "Turn 1 primary response (30% context)", totalTokens: 3000 },
      { reply: "Turn 2 primary response crossing 65% (67% context)", totalTokens: 6700 },
      { reply: "Turn 3 uninterrupted response inside 65%→80% tail (74% context)", totalTokens: 7400 },
      { reply: "Turn 4 primary response crossing 80% snap (82% context)", totalTokens: 8200 },
      { reply: "Turn 5 post-compaction response on clean context", totalTokens: 2100 }
    ];

    const primaryNode = await startMockInferenceNode(
      ["qwen3-72b-fp8"],
      (req, idx, res) => {
        const step = primaryTokenScript[idx] ?? {
          reply: `Extra primary reply #${idx + 1}`,
          totalTokens: 2200
        };
        writeSseTextWithUsage(res, req.model, step.reply, {
          promptTokens: step.totalTokens - 200,
          completionTokens: 200,
          totalTokens: step.totalTokens
        });
      }
    );
    cleanups.push(() => primaryNode.close());

    const smallLocalNode = await startMockInferenceNode(
      ["qwen3-4b-instruct"],
      async (req, _idx, res) => {
        smallNodeStartedResolve();
        await smallNodeGate;
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            summary:
              "## Frozen Prefix Summary (Turns 1-2)\n- Established Q3 supplier baseline and warehouse migration timeline.",
            skills: { keep: [], drop: [] },
            memories: { keep: [], drop: [] }
          })
        );
      }
    );
    cleanups.push(() => smallLocalNode.close());

    const cloudNode = await startMockInferenceNode(["gpt-cloud-mini"], (_req, _idx, res) => {
      res.writeHead(500);
      res.end("Cloud node must never be called inside Local-Only workspace");
    });
    cleanups.push(() => cloudNode.close());

    fs.mkdirSync(path.join(homeDir, "workspaces", "ops-local", ".harness"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "workspaces", "ops-local", ".harness", "workspace.json"),
      JSON.stringify({ localOnly: true }, null, 2),
      "utf8"
    );

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "dgx-primary",
              name: "DGX Spark Primary",
              shortName: "DGX",
              endpoint: primaryNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b-fp8",
              loadedModels: ["qwen3-72b-fp8"],
              contextWindow: 10000,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "mini-local",
              name: "Mini Workstation Local",
              shortName: "Mini-4B",
              endpoint: smallLocalNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-4b-instruct",
              loadedModels: ["qwen3-4b-instruct"],
              contextWindow: 32768,
              maxSlots: 1,
              tier: "small",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "cloud-small",
              name: "Cloud Fast API",
              shortName: "Cloud",
              endpoint: cloudNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "gpt-cloud-mini",
              loadedModels: ["gpt-cloud-mini"],
              contextWindow: 128000,
              maxSlots: 4,
              tier: "small",
              isCloud: true,
              selectableAsPrimary: true
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const token = "compact-test-token";
    const server: AgentHostServer = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`ws://127.0.0.1:${server.port}/acp?token=${token}`);
    cleanups.push(() => ws.close());

    const observedCompactionStatuses: string[] = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "session/update" && msg.params?.update) {
        const u = msg.params.update;
        if (u.sessionUpdate === "compaction_status_updated" && u.contextBudget?.statusLabel) {
          observedCompactionStatuses.push(u.contextBudget.statusLabel);
        }
      }
    });

    const created = await sendJsonRpc<{ sessionId: string; session: SessionPayload }>(
      ws,
      "session/new",
      {
        workspaceId: "ops-local",
        seedMode: "manual",
        nodeId: "dgx-primary",
        modelId: "qwen3-72b-fp8"
      }
    );
    const sessionId = created.sessionId;
    expect(created.session.contextBudget?.status).toBe("warm");
    expect(created.session.contextBudget?.statusLabel).toBe("Warm");
    expect(created.session.contextBudget?.preCompactThresholdPct).toBe(65);
    expect(created.session.contextBudget?.snapThresholdPct).toBe(80);

    // Turn 1: 30% context -> stays Warm, no background compaction spawned
    const turn1 = await sendJsonRpc<{ session: SessionPayload }>(ws, "session/prompt", {
      sessionId,
      text: "Turn 1: Establish Q3 supplier baseline",
      seedMode: "manual"
    });
    expect(turn1.session.contextBudget?.status).toBe("warm");
    expect(turn1.session.contextBudget?.statusLabel).toBe("Warm");
    expect(smallLocalNode.requests).toHaveLength(0);

    // Turn 2: crosses 65% (6700 / 10000 = 67%) -> promptSession returns IMMEDIATELY while async Compaction Sub-Agent runs on mini-local!
    const turn2 = await sendJsonRpc<{ session: SessionPayload }>(ws, "session/prompt", {
      sessionId,
      text: "Turn 2: Add warehouse migration timeline details",
      seedMode: "manual"
    });
    await smallNodeCompactionStarted;

    expect(cloudNode.requests).toHaveLength(0);
    expect(smallLocalNode.requests).toHaveLength(1);
    expect(smallLocalNode.maxObservedConcurrent).toBe(1);

    // Frozen 0%→65% prefix sent to Compaction Sub-Agent contains Turn 1 and Turn 2
    const compactorInputText = extractAllNonSystemText(smallLocalNode.requests[0]);
    expect(compactorInputText).toContain("Turn 1: Establish Q3 supplier baseline");
    expect(compactorInputText).toContain("Turn 2: Add warehouse migration timeline details");

    // Status while pre-compacting in background is "Pre-compacting 0%→65%…"
    const midLoad = await sendJsonRpc<{ session: SessionPayload }>(ws, "session/load", {
      sessionId
    });
    expect(midLoad.session.contextBudget?.status).toBe("pre_compacting");
    expect(midLoad.session.contextBudget?.statusLabel).toBe("Pre-compacting 0%→65%…");

    // Turn 3: User continues chatting UNINTERRUPTED in 65%→80% while smallLocalNode is STILL gated!
    const turn3 = await sendJsonRpc<{
      stopReason: string;
      assistantEvent: EventPayload;
    }>(ws, "session/prompt", {
      sessionId,
      text: "Turn 3: Verbatim tail detail — forklift lease quote is $1,420/month",
      seedMode: "manual"
    });
    expect(turn3.stopReason).toBe("end_turn");
    expect(turn3.assistantEvent.text).toContain("Turn 3 uninterrupted response");

    // Compactor still only saw the frozen 0%→65% snapshot (never Turn 3)
    expect(compactorInputText).not.toContain("forklift lease quote");

    // Now let the background Compaction Sub-Agent finish staging its summary
    const readyPromise = new Promise<void>((resolve) => {
      const listener = (raw: WebSocket.RawData) => {
        const msg = JSON.parse(raw.toString());
        if (
          msg.method === "session/update" &&
          msg.params?.update?.sessionUpdate === "compaction_status_updated" &&
          msg.params.update.contextBudget?.precomputedReady === true
        ) {
          ws.off("message", listener);
          resolve();
        }
      };
      ws.on("message", listener);
    });
    releaseSmallNodeCompaction();
    await readyPromise;

    // Turn 4: crosses 80% (8200 / 10000 = 82%) -> snaps pre-computed summary + verbatim tail instantaneously (NO second compactor call!)
    const turn4 = await sendJsonRpc<{ session: SessionPayload }>(ws, "session/prompt", {
      sessionId,
      text: "Turn 4: Also retain cold-storage pallet count = 48 pallets",
      seedMode: "manual"
    });
    expect(smallLocalNode.requests).toHaveLength(1);
    expect(turn4.session.contextBudget?.status).toBe("compacted");
    expect(turn4.session.contextBudget?.statusLabel).toBe("Compacted");
    expect(turn4.session.contextBudget?.compactionCount).toBe(1);

    // Inspect loaded session after 80% snap commit:
    // Older 0%→65% turns (Turn 1 & Turn 2) are agentVisible = false, userVisible = true!
    // Verbatim tail turns (Turn 3 & Turn 4) remain agentVisible = true, userVisible = true!
    const afterSnap = await sendJsonRpc<{
      session: SessionPayload;
      events: EventPayload[];
      allEvents: EventPayload[];
    }>(ws, "session/load", { sessionId });

    const visibleTexts = afterSnap.events.map((e) => e.text);
    expect(visibleTexts.some((t) => t.includes("Turn 1: Establish Q3 supplier baseline"))).toBe(
      true
    );
    expect(
      visibleTexts.some((t) => t.includes("Turn 2: Add warehouse migration timeline details"))
    ).toBe(true);
    expect(afterSnap.events.some((e) => e.kind === "compaction")).toBe(true);
    expect(visibleTexts.some((t) => t.includes("forklift lease quote is $1,420/month"))).toBe(
      true
    );

    const turn1User = afterSnap.allEvents.find((e) =>
      e.text.includes("Turn 1: Establish Q3 supplier baseline")
    )!;
    const turn2Assistant = afterSnap.allEvents.find((e) =>
      e.text.includes("Turn 2 primary response crossing 65%")
    )!;
    const turn3User = afterSnap.allEvents.find((e) =>
      e.text.includes("forklift lease quote is $1,420/month")
    )!;
    const turn4User = afterSnap.allEvents.find((e) =>
      e.text.includes("cold-storage pallet count = 48 pallets")
    )!;

    expect(turn1User.userVisible).toBe(true);
    expect(turn1User.agentVisible).toBe(false);
    expect(turn2Assistant.userVisible).toBe(true);
    expect(turn2Assistant.agentVisible).toBe(false);
    expect(turn3User.userVisible).toBe(true);
    expect(turn3User.agentVisible).toBe(true);
    expect(turn4User.userVisible).toBe(true);
    expect(turn4User.agentVisible).toBe(true);

    // Turn 5: Verify exact payload sent to active primary model is:
    // [System Prefix] + [Pre-Computed Summary (0%→65%)] + [Verbatim Tail (Turn 3 & Turn 4) + Turn 5]
    // with older Turn 1 & Turn 2 raw prompts excluded!
    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Turn 5: Confirm current plan using compacted context",
      seedMode: "manual"
    });

    const turn5Req = primaryNode.requests[4];
    const turn5NonSystem = extractAllNonSystemText(turn5Req);
    expect(turn5NonSystem).toContain("Frozen Prefix Summary (Turns 1-2)");
    expect(turn5NonSystem).toContain("forklift lease quote is $1,420/month");
    expect(turn5NonSystem).toContain("Turn 3 uninterrupted response");
    expect(turn5NonSystem).toContain("cold-storage pallet count = 48 pallets");
    expect(turn5NonSystem).toContain("Turn 5: Confirm current plan using compacted context");
    expect(turn5NonSystem).not.toContain("Turn 1: Establish Q3 supplier baseline");
    expect(turn5NonSystem).not.toContain("Turn 2: Add warehouse migration timeline details");

    // Verify Summary appears strictly BEFORE Verbatim Tail (Turn 3)
    expect(turn5NonSystem.indexOf("Frozen Prefix Summary (Turns 1-2)")).toBeLessThan(
      turn5NonSystem.indexOf("forklift lease quote is $1,420/month")
    );
    expect(observedCompactionStatuses).toContain("Pre-compacting 0%→65%…");
    expect(observedCompactionStatuses).toContain("Compacted");
  });

  test("attaches deterministic <read-files> and <modified-files> ledgers, prunes Compaction Sub-Agent drop + Z-Bolt dropping items to off with [PRUNED] markers, and allows agent reload", async () => {
    const homeDir = createTempDir("ziv-compact-cycle2-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Seed global Skills and Memory Modules
    const writeMd = (rel: string, content: string) => {
      const full = path.join(homeDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    };

    writeMd(
      "skills/invoice-parser/SKILL.md",
      `---\nname: invoice-parser\ndescription: Parse vendor PDF invoices\n---\nINVOICE_PARSER_BODY_MARKER: Extract line items and net-30 terms.`
    );
    writeMd(
      "skills/stale-migration-guide/SKILL.md",
      `---\nname: stale-migration-guide\ndescription: Old v0 migration checklist\n---\nSTALE_MIGRATION_BODY_MARKER: Legacy schema migration steps.`
    );
    writeMd(
      "memories/client-rates.md",
      `---\nname: client-rates\ndescription: Active client billing rates\n---\nCLIENT_RATES_BODY_MARKER: Standard consulting rate is $185/hr.`
    );
    writeMd(
      "memories/temp-scratch-notes.md",
      `---\nname: temp-scratch-notes\ndescription: Ephemeral scratch notes\n---\nTEMP_SCRATCH_BODY_MARKER: Temporary whiteboard scratchpad.`
    );

    // Seed workspace files for read/write/edit tool calls
    writeMd("workspaces/default/docs/spec-notes.md", "# Spec Notes\nLine 1\n");
    writeMd("workspaces/default/src/ledger.ts", "export const taxRate = 0.07;\n");

    const primaryNode = await startMockInferenceNode(
      ["qwen3-72b-fp8"],
      (req, idx, res) => {
        if (idx === 0) {
          // Turn 1 step 0: read valid file, attempt read missing file (error), write new file, edit existing file
          writeSseToolCallsWithUsage(
            res,
            req.model,
            [
              { id: "tc_read_ok", name: "file_read", arguments: { path: "docs/spec-notes.md" } },
              { id: "tc_read_err", name: "file_read", arguments: { path: "docs/does-not-exist.md" } },
              {
                id: "tc_write_ok",
                name: "file_write",
                arguments: { path: "src/billing.ts", content: "export const fee = 42;\n" }
              },
              {
                id: "tc_edit_ok",
                name: "file_edit",
                arguments: {
                  path: "src/ledger.ts",
                  oldText: "0.07",
                  newText: "0.0825"
                }
              }
            ],
            { promptTokens: 3200, completionTokens: 200, totalTokens: 3400 }
          );
          return;
        }
        if (idx === 1) {
          // Turn 1 step 1: conclude Turn 1 crossing 65% (6800 / 10000 = 68%)
          writeSseTextWithUsage(res, req.model, "Completed file updates for billing and ledger.", {
            promptTokens: 6600,
            completionTokens: 200,
            totalTokens: 6800
          });
          return;
        }
        if (idx === 2) {
          // Turn 2: crosses 80% (8300 / 10000 = 83%) -> commits pre-computed compaction!
          writeSseTextWithUsage(res, req.model, "Ready to proceed into Phase 2.", {
            promptTokens: 8100,
            completionTokens: 200,
            totalTokens: 8300
          });
          return;
        }
        if (idx === 3) {
          // Turn 3 step 0 (post-compaction): verify pruned marker and reload stale-migration-guide via load_skill!
          writeSseToolCallsWithUsage(res, req.model, [
            {
              id: "tc_reload_skill",
              name: "load_skill",
              arguments: { name: "stale-migration-guide" }
            }
          ]);
          return;
        }
        writeSseTextWithUsage(
          res,
          req.model,
          "Reloaded stale-migration-guide cleanly after compaction.",
          { promptTokens: 2400, completionTokens: 120, totalTokens: 2520 }
        );
      }
    );
    cleanups.push(() => primaryNode.close());

    const smallLocalNode = await startMockInferenceNode(
      ["qwen3-4b-instruct"],
      (req, _idx, res) => {
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            summary: "## Billing & Ledger Checkpoint\n- Updated taxRate to 0.0825 and created src/billing.ts.",
            skills: {
              keep: ["invoice-parser"],
              drop: ["stale-migration-guide"]
            },
            memories: {
              keep: ["client-rates"],
              drop: []
            }
          })
        );
      }
    );
    cleanups.push(() => smallLocalNode.close());

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "dgx-primary",
              name: "DGX Primary",
              shortName: "DGX",
              endpoint: primaryNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b-fp8",
              loadedModels: ["qwen3-72b-fp8"],
              contextWindow: 10000,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "mini-local",
              name: "Mini Local",
              shortName: "Mini",
              endpoint: smallLocalNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-4b-instruct",
              loadedModels: ["qwen3-4b-instruct"],
              contextWindow: 32768,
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

    // Use YOLO policy so file_write / file_edit auto-execute cleanly in this compaction test
    const token = "compact-cycle2-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`ws://127.0.0.1:${server.port}/acp?token=${token}`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/policy/update", {
      toolApprovalPolicy: "yolo"
    });

    const created = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-primary",
      modelId: "qwen3-72b-fp8",
      activeSkills: ["invoice-parser", "stale-migration-guide"],
      activeMemories: ["client-rates", "temp-scratch-notes"]
    });
    const sessionId = created.sessionId;

    // Wait for background 65% pre-compaction to stage after Turn 1 finishes
    const precomputedReadyPromise = new Promise<void>((resolve) => {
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

    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Read spec-notes, write billing.ts, and edit ledger.ts",
      seedMode: "manual"
    });
    await precomputedReadyPromise;

    // Queue temp-scratch-notes as `dropping` ("Drop at next compaction (KV Safe)") in the 65%→80% window!
    const afterQueueDrop = await sendJsonRpc<{ session: SessionPayload }>(
      ws,
      "_zivatron/session/loadout",
      {
        sessionId,
        kind: "memory",
        name: "temp-scratch-notes",
        action: "drop_compact"
      }
    );
    expect(afterQueueDrop.session.droppingMemories).toContain("temp-scratch-notes");

    // Turn 2 crosses 80% -> snaps pre-computed summary + prunes both Compaction Sub-Agent `drop` AND Z-Bolt `dropping` items!
    const turn2 = await sendJsonRpc<{ session: SessionPayload }>(ws, "session/prompt", {
      sessionId,
      text: "Wrap up Phase 1 and move to Phase 2",
      seedMode: "manual"
    });
    expect(turn2.session.activeSkills).toEqual(["invoice-parser"]);
    expect(turn2.session.droppingSkills).toEqual([]);
    expect(turn2.session.activeMemories).toEqual(["client-rates"]);
    expect(turn2.session.droppingMemories).toEqual([]);

    const loadedAfterSnap = await sendJsonRpc<{
      events: EventPayload[];
    }>(ws, "session/load", { sessionId });
    const compactionEv = loadedAfterSnap.events.find((e) => e.kind === "compaction")!;
    expect(compactionEv).toBeDefined();
    expect(compactionEv.compaction?.readFiles).toEqual(["docs/spec-notes.md"]);
    expect(compactionEv.compaction?.modifiedFiles).toEqual(["src/billing.ts", "src/ledger.ts"]);
    expect(compactionEv.compaction?.droppedSkills).toEqual(["stale-migration-guide"]);
    expect(compactionEv.compaction?.droppedMemories).toEqual(["temp-scratch-notes"]);

    // Turn 3: Inspect exact system prompt & messages sent to active model, and verify agent can reload pruned skill!
    const turn3 = await sendJsonRpc<{ session: SessionPayload }>(ws, "session/prompt", {
      sessionId,
      text: "Check pruned items and reload stale-migration-guide if needed",
      seedMode: "manual"
    });

    const postCompactReq = primaryNode.requests[3];
    const rebuiltSys = extractSystemPromptText(postCompactReq);
    const postCompactMsgs = extractAllNonSystemText(postCompactReq);

    // Kept items remain in [System Prefix (kept items)]; dropped items removed from body & listed in Available Catalog Index!
    expect(rebuiltSys).toContain("INVOICE_PARSER_BODY_MARKER");
    expect(rebuiltSys).toContain("CLIENT_RATES_BODY_MARKER");
    expect(rebuiltSys).not.toContain("STALE_MIGRATION_BODY_MARKER");
    expect(rebuiltSys).not.toContain("TEMP_SCRATCH_BODY_MARKER");
    expect(rebuiltSys).toContain("stale-migration-guide");
    expect(rebuiltSys).toContain("temp-scratch-notes");

    // Deterministic file ledgers & [PRUNED: <name> — reload if needed] markers appear in model context!
    expect(postCompactMsgs).toContain("<read-files>\ndocs/spec-notes.md\n</read-files>");
    expect(postCompactMsgs).not.toContain("does-not-exist.md");
    expect(postCompactMsgs).toContain(
      "<modified-files>\nsrc/billing.ts\nsrc/ledger.ts\n</modified-files>"
    );
    expect(postCompactMsgs).toContain(
      "[PRUNED: stale-migration-guide — reload if needed]"
    );
    expect(postCompactMsgs).toContain(
      "[PRUNED: temp-scratch-notes — reload if needed]"
    );

    // And the agent's load_skill("stale-migration-guide") reloaded it back into activeSkills!
    expect(turn3.session.activeSkills).toEqual(["invoice-parser", "stale-migration-guide"]);
  });

  test("handles single-turn >80% spikes (awaiting in-flight 65% job or running synchronously) and manual /compact via both prompt command and RPC", async () => {
    const homeDir = createTempDir("ziv-compact-cycle3-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.mkdirSync(path.join(homeDir, "skills", "temp-helper"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "skills", "temp-helper", "SKILL.md"),
      `---\nname: temp-helper\ndescription: Temporary helper skill\n---\nTEMP_HELPER_SKILL_BODY`,
      "utf8"
    );

    let delaySmallNodeMs = 0;
    let primaryCallIdx = 0;
    let scriptedTokens: number[] = [];

    const primaryNode = await startMockInferenceNode(
      ["qwen3-72b-fp8"],
      (req, _idx, res) => {
        const tok = scriptedTokens[primaryCallIdx] ?? 2000;
        const reply = `Primary reply #${primaryCallIdx + 1} (${tok} tok)`;
        primaryCallIdx += 1;
        writeSseTextWithUsage(res, req.model, reply, {
          promptTokens: Math.max(100, tok - 150),
          completionTokens: 150,
          totalTokens: tok
        });
      }
    );
    cleanups.push(() => primaryNode.close());

    const smallLocalNode = await startMockInferenceNode(
      ["qwen3-4b-instruct"],
      async (req, idx, res) => {
        if (delaySmallNodeMs > 0) {
          await new Promise((r) => setTimeout(r, delaySmallNodeMs));
        }
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            summary: `## Small Node Summary #${idx + 1}\n- Condensed older context cleanly.`,
            skills: { keep: [], drop: [] },
            memories: { keep: [], drop: [] }
          })
        );
      }
    );
    cleanups.push(() => smallLocalNode.close());

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "dgx-primary",
              name: "DGX Primary",
              shortName: "DGX",
              endpoint: primaryNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b-fp8",
              loadedModels: ["qwen3-72b-fp8"],
              contextWindow: 10000,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "mini-local",
              name: "Mini Local",
              shortName: "Mini",
              endpoint: smallLocalNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-4b-instruct",
              loadedModels: ["qwen3-4b-instruct"],
              contextWindow: 32768,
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

    const token = "compact-cycle3-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`ws://127.0.0.1:${server.port}/acp?token=${token}`);
    cleanups.push(() => ws.close());

    // --- Part A: Turn 1 triggers 65% in-flight job (delayed 70ms); Turn 2 spikes >80% immediately and awaits in-flight job ---
    delaySmallNodeMs = 70;
    primaryCallIdx = 0;
    scriptedTokens = [6600, 8700, 1900];

    const s1 = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-primary",
      modelId: "qwen3-72b-fp8"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: s1.sessionId,
      text: "SpikeA Turn 1: initial 66% context",
      seedMode: "manual"
    });
    // Immediately send Turn 2 that spikes to 87% BEFORE the 70ms background job finishes
    const spikeTurn2 = await sendJsonRpc<{ session: SessionPayload }>(ws, "session/prompt", {
      sessionId: s1.sessionId,
      text: "SpikeA Turn 2: immediate jump to 87% while pre-compaction is in flight",
      seedMode: "manual"
    });
    expect(spikeTurn2.session.contextBudget?.status).toBe("compacted");
    expect(spikeTurn2.session.contextBudget?.statusLabel).toBe("Compacted");
    // Must have awaited the single in-flight job rather than firing a duplicate second request
    expect(smallLocalNode.requests).toHaveLength(1);

    // --- Part B: Direct single-turn spike from 25% -> 89% (no prior 65% job) runs synchronously preserving recent tail ---
    delaySmallNodeMs = 0;
    primaryCallIdx = 0;
    scriptedTokens = [2500, 8900, 1800];

    const s2 = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-primary",
      modelId: "qwen3-72b-fp8"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: s2.sessionId,
      text: "SpikeB Turn 1: light 25% setup",
      seedMode: "manual"
    });
    const smallCountBeforeSpikeB = smallLocalNode.requests.length;
    const spikeBTurn2 = await sendJsonRpc<{ session: SessionPayload }>(ws, "session/prompt", {
      sessionId: s2.sessionId,
      text: "SpikeB Turn 2: massive jump straight to 89% context",
      seedMode: "manual"
    });
    expect(smallLocalNode.requests.length).toBe(smallCountBeforeSpikeB + 1);
    expect(spikeBTurn2.session.contextBudget?.status).toBe("compacted");

    const loadedS2 = await sendJsonRpc<{ allEvents: EventPayload[] }>(ws, "session/load", {
      sessionId: s2.sessionId
    });
    const s2Turn1 = loadedS2.allEvents.find((e) => e.text.includes("SpikeB Turn 1"))!;
    const s2Turn2 = loadedS2.allEvents.find((e) => e.text.includes("SpikeB Turn 2"))!;
    expect(s2Turn1.agentVisible).toBe(false);
    expect(s2Turn1.userVisible).toBe(true);
    expect(s2Turn2.agentVisible).toBe(true);
    expect(s2Turn2.userVisible).toBe(true);

    // --- Part C: Manual `/compact` via prompt command AND via `_zivatron/session/compact` RPC at <65% ---
    primaryCallIdx = 0;
    scriptedTokens = [2800, 2900];
    const s3 = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-primary",
      modelId: "qwen3-72b-fp8",
      activeSkills: ["temp-helper"]
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: s3.sessionId,
      text: "ManualCompact Turn 1: early notes at 28%",
      seedMode: "manual"
    });
    await sendJsonRpc(ws, "_zivatron/session/loadout", {
      sessionId: s3.sessionId,
      kind: "skill",
      name: "temp-helper",
      action: "drop_compact"
    });

    const primaryReqsBeforeSlash = primaryNode.requests.length;
    const slashCompactRes = await sendJsonRpc<{ session: SessionPayload }>(ws, "session/prompt", {
      sessionId: s3.sessionId,
      text: "/compact",
      seedMode: "manual"
    });
    // `/compact` must NOT hit primaryNode as a regular chat turn
    expect(primaryNode.requests.length).toBe(primaryReqsBeforeSlash);
    expect(slashCompactRes.session.contextBudget?.status).toBe("compacted");
    expect(slashCompactRes.session.activeSkills).toEqual([]);
    expect(slashCompactRes.session.droppingSkills).toEqual([]);

    // Send one more turn and invoke explicit `_zivatron/session/compact` RPC
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: s3.sessionId,
      text: "ManualCompact Turn 2: follow-up before RPC compact",
      seedMode: "manual"
    });
    const rpcCompactRes = await sendJsonRpc<{
      compactionEvent: EventPayload;
      contextBudget: ContextBudgetPayload;
      session: SessionPayload;
    }>(ws, "_zivatron/session/compact", {
      sessionId: s3.sessionId
    });
    expect(rpcCompactRes.compactionEvent.kind).toBe("compaction");
    expect(rpcCompactRes.contextBudget.statusLabel).toBe("Compacted");
    expect(rpcCompactRes.session.contextBudget?.compactionCount).toBe(2);
  });

  test("steps cleanly down the fallback ladder (Compaction Sub-Agent → Active Model in-band → Deterministic Static Summary) and honors opt-in preferInBandCompaction", async () => {
    const homeDir = createTempDir("ziv-compact-cycle4-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let smallNodeShouldFail = true;
    let primaryFailOnCompaction = false;

    const primaryNode = await startMockInferenceNode(
      ["qwen3-72b-fp8"],
      (req, _idx, res) => {
        const lastMsg = req.messages[req.messages.length - 1];
        const lastContent = extractMessageText(lastMsg?.content);
        const isInBandCompactionCall = lastContent.includes(
          "Summarize the conversation prefix above"
        );

        if (isInBandCompactionCall) {
          if (primaryFailOnCompaction) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Primary busy / unavailable for compaction" } }));
            return;
          }
          writeJsonCompletion(
            res,
            req.model,
            JSON.stringify({
              summary:
                "## In-Band Warm-Cache Summary\n- Summarized directly on active primary model reusing frozen system prefix.",
              skills: { keep: [], drop: [] },
              memories: { keep: [], drop: [] }
            })
          );
          return;
        }

        const iscrossing80 = lastContent.includes("PUSH_TO_84_PCT");
        const iscrossing65 = lastContent.includes("PUSH_TO_68_PCT");
        const tok = iscrossing80 ? 8400 : iscrossing65 ? 6800 : 2500;
        writeSseTextWithUsage(res, req.model, `Primary chat reply (${tok} tok)`, {
          promptTokens: tok - 100,
          completionTokens: 100,
          totalTokens: tok
        });
      }
    );
    cleanups.push(() => primaryNode.close());

    const smallLocalNode = await startMockInferenceNode(
      ["qwen3-4b-instruct"],
      (req, _idx, res) => {
        if (smallNodeShouldFail) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Small local node offline" } }));
          return;
        }
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            summary: "## Small Node Summary",
            skills: { keep: [], drop: [] },
            memories: { keep: [], drop: [] }
          })
        );
      }
    );
    cleanups.push(() => smallLocalNode.close());

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "dgx-primary",
              name: "DGX Primary",
              shortName: "DGX",
              endpoint: primaryNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b-fp8",
              loadedModels: ["qwen3-72b-fp8"],
              contextWindow: 10000,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "mini-local",
              name: "Mini Local",
              shortName: "Mini",
              endpoint: smallLocalNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-4b-instruct",
              loadedModels: ["qwen3-4b-instruct"],
              contextWindow: 32768,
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

    const token = "compact-cycle4-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`ws://127.0.0.1:${server.port}/acp?token=${token}`);
    cleanups.push(() => ws.close());

    // --- Ladder Step 2: Smaller local node fails -> falls back to Active Model (in-band) reusing exact system prompt ---
    smallNodeShouldFail = true;
    primaryFailOnCompaction = false;

    const sFallback1 = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-primary",
      modelId: "qwen3-72b-fp8"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sFallback1.sessionId,
      text: "Fallback test Turn 1: initial context",
      seedMode: "manual"
    });
    const fb1Res = await sendJsonRpc<{
      compactionEvent: EventPayload;
      contextBudget: ContextBudgetPayload;
    }>(ws, "_zivatron/session/compact", {
      sessionId: sFallback1.sessionId
    });
    expect(fb1Res.compactionEvent.compaction?.strategy).toBe("active_model_in_band");
    expect(fb1Res.compactionEvent.text).toContain("In-Band Warm-Cache Summary");
    expect(fb1Res.contextBudget.lastStrategy).toBe("active_model_in_band");

    // Verify in-band compaction request reused the exact byte-stable system prompt from Turn 1!
    const turn1PrimarySys = extractSystemPromptText(primaryNode.requests[0]);
    const inBandCompactionSys = extractSystemPromptText(primaryNode.requests[1]);
    expect(inBandCompactionSys).toBe(turn1PrimarySys);

    // --- Ladder Step 3: Both smaller node AND active model fail -> falls back to Deterministic Static Summary ---
    smallNodeShouldFail = true;
    primaryFailOnCompaction = true;

    const sFallback2 = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-primary",
      modelId: "qwen3-72b-fp8"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sFallback2.sessionId,
      text: "Static fallback goal: migrate quarterly tax exports",
      seedMode: "manual"
    });
    const fb2Res = await sendJsonRpc<{
      compactionEvent: EventPayload;
      contextBudget: ContextBudgetPayload;
    }>(ws, "_zivatron/session/compact", {
      sessionId: sFallback2.sessionId
    });
    expect(fb2Res.compactionEvent.compaction?.strategy).toBe("deterministic_static");
    expect(fb2Res.compactionEvent.text).toContain("Deterministic Static Summary");
    expect(fb2Res.compactionEvent.text).toContain("migrate quarterly tax exports");
    expect(fb2Res.contextBudget.lastStrategy).toBe("deterministic_static");

    // --- Opt-in In-Band Warm-Cache Compaction preference in Settings (`preferInBandCompaction: true`) ---
    smallNodeShouldFail = false;
    primaryFailOnCompaction = false;
    const smallCountBeforePref = smallLocalNode.requests.length;

    const cfgUpdated = await sendJsonRpc<{ config: { preferInBandCompaction?: boolean } }>(
      ws,
      "_zivatron/config/update",
      { preferInBandCompaction: true }
    );
    expect(cfgUpdated.config.preferInBandCompaction).toBe(true);

    const sPref = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-primary",
      modelId: "qwen3-72b-fp8"
    });
    // Crossing 65% (68%) skips spawning smaller-node sub-agent when preferInBandCompaction is enabled
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sPref.sessionId,
      text: "PUSH_TO_68_PCT with in-band preference enabled",
      seedMode: "manual"
    });
    expect(smallLocalNode.requests.length).toBe(smallCountBeforePref);

    // Crossing 80% (84%) runs In-Band warm-cache compaction directly on active model without touching mini-local
    const prefSnap = await sendJsonRpc<{ session: SessionPayload }>(ws, "session/prompt", {
      sessionId: sPref.sessionId,
      text: "PUSH_TO_84_PCT trigger in-band commit",
      seedMode: "manual"
    });
    expect(smallLocalNode.requests.length).toBe(smallCountBeforePref);
    expect(prefSnap.session.contextBudget?.status).toBe("compacted");
    expect(prefSnap.session.contextBudget?.lastStrategy).toBe("active_model_in_band");
  });

  test("pre-inference huge user prompt >80% compacts older prefix before calling active model, and Local-Only lock blocks cloud in-band fallback into Deterministic Static Summary", async () => {
    const homeDir = createTempDir("ziv-compact-cycle4b-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const primaryNode = await startMockInferenceNode(
      ["qwen3-72b-fp8"],
      (req, idx, res) => {
        const tok = idx === 0 ? 6100 : 1800;
        writeSseTextWithUsage(res, req.model, `Primary reply #${idx + 1}`, {
          promptTokens: tok - 100,
          completionTokens: 100,
          totalTokens: tok
        });
      }
    );
    cleanups.push(() => primaryNode.close());

    const smallLocalNode = await startMockInferenceNode(
      ["qwen3-4b-instruct"],
      (req, _idx, res) => {
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            summary: "## Pre-Inference Spike Summary\n- Summarized Turn 1 before giant Turn 2 hit primary model.",
            skills: { keep: [], drop: [] },
            memories: { keep: [], drop: [] }
          })
        );
      }
    );
    cleanups.push(() => smallLocalNode.close());

    const cloudNode = await startMockInferenceNode(["gpt-cloud"], (req, _idx, res) => {
      writeSseTextWithUsage(res, req.model, "Cloud Turn 1 reply", {
        promptTokens: 3000,
        completionTokens: 200,
        totalTokens: 3200
      });
    });
    cleanups.push(() => cloudNode.close());

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "dgx-primary",
              name: "DGX Primary",
              shortName: "DGX",
              endpoint: primaryNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b-fp8",
              loadedModels: ["qwen3-72b-fp8"],
              contextWindow: 10000,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "mini-local",
              name: "Mini Local",
              shortName: "Mini",
              endpoint: smallLocalNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-4b-instruct",
              loadedModels: ["qwen3-4b-instruct"],
              contextWindow: 32768,
              maxSlots: 2,
              tier: "small",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "cloud-primary",
              name: "Cloud Primary",
              shortName: "Cloud",
              endpoint: cloudNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "gpt-cloud",
              loadedModels: ["gpt-cloud"],
              contextWindow: 10000,
              maxSlots: 2,
              tier: "large",
              isCloud: true,
              selectableAsPrimary: true
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const token = "compact-cycle4b-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`ws://127.0.0.1:${server.port}/acp?token=${token}`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/config/update", {
      cloudConfirmationGate: "auto"
    });

    // 1. Pre-inference spike: Turn 1 ends at 61% (<65%), then Turn 2 sends a 10,000-char (~2,500 tok) prompt -> 86% >= 80% BEFORE Turn 2 inference!
    const sPre = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-primary",
      modelId: "qwen3-72b-fp8"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sPre.sessionId,
      text: "PreSpike Turn 1 raw text at 61 percent",
      seedMode: "manual"
    });
    const hugePrompt = `PreSpike Giant Turn 2 payload: ${"X".repeat(9600)}`;
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sPre.sessionId,
      text: hugePrompt,
      seedMode: "manual"
    });

    // Verify Turn 2's inference request on primaryNode ALREADY received the compacted Turn 1 summary + Turn 2 huge prompt (NOT raw Turn 1)!
    const turn2PrimaryMsgs = extractAllNonSystemText(primaryNode.requests[1]);
    expect(turn2PrimaryMsgs).toContain("Pre-Inference Spike Summary");
    expect(turn2PrimaryMsgs).toContain("PreSpike Giant Turn 2 payload:");
    expect(turn2PrimaryMsgs).not.toContain("PreSpike Turn 1 raw text at 61 percent");

    // 2. Cloud active session switched to Local-Only + preferInBandCompaction: true -> blocks cloud in-band call and uses Deterministic Static Summary!
    await sendJsonRpc(ws, "_zivatron/config/update", {
      preferInBandCompaction: true
    });
    const sCloud = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "cloud-primary",
      modelId: "gpt-cloud"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sCloud.sessionId,
      text: "Confidential accounting note before Local-Only lock",
      seedMode: "manual"
    });
    const cloudCallsBeforeLock = cloudNode.requests.length;

    // Lock workspace to Local-Only and trigger /compact
    await sendJsonRpc(ws, "_zivatron/workspace/update", {
      id: "default",
      localOnly: true
    });
    const lockedCompact = await sendJsonRpc<{
      compactionEvent: EventPayload;
    }>(ws, "_zivatron/session/compact", {
      sessionId: sCloud.sessionId
    });
    expect(cloudNode.requests.length).toBe(cloudCallsBeforeLock);
    expect(lockedCompact.compactionEvent.compaction?.strategy).toBe("deterministic_static");
  });
});
