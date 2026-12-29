import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { MAX_TOOL_STEPS } from "@zivatron/core";
import { startAgentHostServer } from "../src/index.js";

export interface CapturedChatRequest {
  model: string;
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

/**
 * Strict provider-invariant mock OpenAI node:
 * Rejects with HTTP 400 (just like OpenAI / Anthropic / TensorRT-LLM) if ANY assistant
 * message with `tool_calls` is not immediately followed by matching `role: "tool"`
 * messages for every single `tool_call.id` before the next user/assistant turn.
 */
async function startStrictTranscriptMockNode(
  responder: (req: CapturedChatRequest, reqIndex: number, res: http.ServerResponse) => void
): Promise<{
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

        // Enforce strict provider transcript invariant on incoming messages!
        for (let i = 0; i < parsed.messages.length; i++) {
          const m = parsed.messages[i];
          if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
            const expectedIds = new Set(m.tool_calls.map((tc) => tc.id));
            let j = i + 1;
            while (j < parsed.messages.length && parsed.messages[j].role === "tool") {
              const tid = parsed.messages[j].tool_call_id;
              if (tid) expectedIds.delete(tid);
              j++;
            }
            if (expectedIds.size > 0) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  error: {
                    message: `Invalid transcript: assistant tool_calls missing tool_result for [${Array.from(expectedIds).join(", ")}]`
                  }
                })
              );
              return;
            }
          }
        }

        const idx = requests.length;
        requests.push(parsed);
        responder(parsed, idx, res);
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

function writeSseTextResponse(res: http.ServerResponse, model: string, text: string): void {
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

function writeSseToolCallsResponse(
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

describe("Seam 1: Busy-Turn Controls (Steer, Batched Queue Follow-Up, Interrupt Now) & Fail-Closed Crash Recovery", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("automatically recovers crashed mid-turn sessions with unresolved tool_use rows in SQLite by appending synthetic 'cancelled/aborted' tool_result events with zero orphaned tool_use blocks", async () => {
    const homeDir = createTempDir("zivatron-crash-recovery-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let notifyCrashToolEntered!: () => void;
    const crashToolEntered = new Promise<void>((resolve) => {
      notifyCrashToolEntered = resolve;
    });
    let releaseAbandonedCrashTool!: (val: string) => void;
    const abandonedCrashToolGate = new Promise<string>((resolve) => {
      releaseAbandonedCrashTool = resolve;
    });
    cleanups.push(() => releaseAbandonedCrashTool("cleanup"));

    const mockNode = await startStrictTranscriptMockNode((req, idx, res) => {
      if (idx === 0) {
        // Server 1 Turn 1 emits TWO tool calls:
        //  1) crash_call_1 (file_read -> completes and persists tool_result to SQLite)
        //  2) crash_call_2 (web_fetch -> blocks in-flight while server1 abruptly shuts down!)
        writeSseToolCallsResponse(
          res,
          req.model,
          [
            { id: "crash_call_1", name: "file_read", arguments: { path: "ledger.txt" } },
            {
              id: "crash_call_2",
              name: "web_fetch",
              arguments: { url: "https://example.test/crash-mid-tool" }
            }
          ],
          "Running audit tools..."
        );
        return;
      }
      writeSseTextResponse(res, req.model, "Recovered cleanly and ready for next task.");
    });
    cleanups.push(() => mockNode.close());

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "local-llm",
            name: "Local Spark",
            shortName: "Spark",
            endpoint: mockNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      }),
      "utf8"
    );

    // 1. Boot initial server, run a real multi-tool turn through public ACP, and abruptly close server1 while crash_call_2 is mid-execution!
    const server1 = await startAgentHostServer({
      homeDir,
      accessToken: "crash-token",
      port: 0,
      pollOnStartup: false,
      webAdapter: {
        async search() {
          return [];
        },
        async fetch(url) {
          notifyCrashToolEntered();
          const body = await abandonedCrashToolGate;
          return { url, status: 200, contentType: "text/plain", body };
        }
      }
    });
    const wsPath = path.join(homeDir, "workspaces", "default");
    fs.writeFileSync(path.join(wsPath, "ledger.txt"), "Ledger row 1: $500", "utf8");

    const ws1 = await openWebSocket(`${server1.wsUrl}/acp?token=crash-token`);
    await sendJsonRpc(ws1, "_zivatron/policy/update", { toolApprovalPolicy: "yolo" });
    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws1, "session/new", {
      workspaceId: "default",
      nodeId: "local-llm",
      title: "Crashed Audit Session"
    });

    // Fire prompt without awaiting completion; wait until crash_call_1 finished and crash_call_2 is blocked mid-flight
    const abortedPrompt = sendJsonRpc(ws1, "session/prompt", {
      sessionId: session.id,
      text: "Audit Q4 ledger and run check"
    }).catch(() => {
      // Expected disconnect when server1 abruptly shuts down mid-turn
    });

    await crashToolEntered;
    ws1.terminate();
    await server1.close();
    releaseAbandonedCrashTool("late-after-close");
    await abortedPrompt;

    // 2. Restart Agent Host server over the same homeDir and reopen the crashed session via session/load
    const server2 = await startAgentHostServer({
      homeDir,
      accessToken: "crash-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server2.close());

    const ws2 = await openWebSocket(`${server2.wsUrl}/acp?token=crash-token`);
    cleanups.push(() => ws2.close());

    const loaded = await sendJsonRpc<{
      session: { id: string; leafEventId: string | null };
      allEvents: Array<{
        id: string;
        parentId: string | null;
        role: string;
        kind: string;
        text: string;
        toolCallId?: string;
        toolName?: string;
        isError?: boolean;
      }>;
    }>(ws2, "session/load", { sessionId: session.id });

    // crash_call_1 must keep its single real persisted file_read result (never duplicated)
    const call1Results = loaded.allEvents.filter(
      (e) => e.kind === "tool_result" && e.toolCallId === "crash_call_1"
    );
    expect(call1Results).toHaveLength(1);
    expect(call1Results[0].text).toContain("Ledger row 1: $500");
    expect(call1Results[0].isError).toBe(false);

    // crash_call_2 must have been automatically closed with a synthetic "cancelled/aborted" tool_result in SQLite!
    const call2Results = loaded.allEvents.filter(
      (e) => e.kind === "tool_result" && e.toolCallId === "crash_call_2"
    );
    expect(call2Results).toHaveLength(1);
    expect(call2Results[0].parentId).toBe(call1Results[0].id);
    expect(call2Results[0].toolName).toBe("web_fetch");
    expect(call2Results[0].isError).toBe(true);
    expect(call2Results[0].text).toMatch(/cancelled\/aborted/i);
    expect(loaded.session.leafEventId).toBe(call2Results[0].id);

    // Re-loading again is strictly idempotent (no duplicate synthetic rows)
    const reloaded = await sendJsonRpc<{ allEvents: typeof loaded.allEvents }>(
      ws2,
      "session/load",
      { sessionId: session.id }
    );
    expect(
      reloaded.allEvents.filter((e) => e.kind === "tool_result" && e.toolCallId === "crash_call_2")
    ).toHaveLength(1);

    // 3. Resume the session with a new prompt -> strict provider transcript validator accepts the history with zero orphaned tool_use blocks!
    const resumed = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws2, "session/prompt", {
      sessionId: session.id,
      text: "Continue from where we crashed"
    });
    expect(resumed.assistantEvent.text).toBe("Recovered cleanly and ready for next task.");

    expect(mockNode.requests).toHaveLength(2);
    const sentToolResults = mockNode.requests[1].messages.filter((m) => m.role === "tool");
    expect(sentToolResults.map((m) => m.tool_call_id)).toEqual(["crash_call_1", "crash_call_2"]);
    expect(JSON.stringify(sentToolResults[1].content)).toMatch(/cancelled\/aborted/i);
  });

  test("submitting Steer mid-tool allows the single in-flight tool call to finish, skips remaining unstarted tool calls without orphaned tool_use blocks, injects the steering message into SQLite immediately afterward, and resumes inference on the steered trajectory", async () => {
    const homeDir = createTempDir("zivatron-steer-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let releaseSlowFetch!: (body: string) => void;
    let notifySlowFetchEntered!: () => void;
    const slowFetchEntered = new Promise<void>((resolve) => {
      notifySlowFetchEntered = resolve;
    });
    const slowFetchGate = new Promise<string>((resolve) => {
      releaseSlowFetch = resolve;
    });

    const mockNode = await startStrictTranscriptMockNode((req, idx, res) => {
      if (idx === 0) {
        // Step 1 emits TWO tool calls:
        //  1) call_slow_1 (web_fetch — blocks until we steer and release)
        //  2) call_unstarted_2 (file_write — MUST NOT RUN because Steer arrives during call_slow_1)
        writeSseToolCallsResponse(res, req.model, [
          {
            id: "call_slow_1",
            name: "web_fetch",
            arguments: { url: "https://example.test/slow-report" }
          },
          {
            id: "call_unstarted_2",
            name: "file_write",
            arguments: { path: "unstarted-side-effect.txt", content: "SHOULD_NEVER_BE_WRITTEN" }
          }
        ]);
        return;
      }
      if (idx === 1) {
        // Resumed inference right after Steer injection: model pivots to reading steered-target.txt
        writeSseToolCallsResponse(res, req.model, [
          {
            id: "call_steered_3",
            name: "file_read",
            arguments: { path: "steered-target.txt" }
          }
        ]);
        return;
      }
      writeSseTextResponse(res, req.model, "Steered successfully: STEERED_FILE_DATA.");
    });
    cleanups.push(() => mockNode.close());

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "local-llm",
            name: "Local Spark",
            shortName: "Spark",
            endpoint: mockNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "steer-token",
      port: 0,
      pollOnStartup: false,
      webAdapter: {
        async search() {
          return [];
        },
        async fetch(url) {
          notifySlowFetchEntered();
          const body = await slowFetchGate;
          return { url, status: 200, contentType: "text/plain", body };
        }
      }
    });
    cleanups.push(() => server.close());

    const wsPath = path.join(homeDir, "workspaces", "default");
    fs.writeFileSync(path.join(wsPath, "steered-target.txt"), "STEERED_FILE_DATA", "utf8");

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=steer-token`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/config/update", { evolveWatcherEnabled: false });
    await sendJsonRpc(ws, "_zivatron/policy/update", { toolApprovalPolicy: "yolo" });
    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "local-llm"
    });

    const updates: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "session/update" && msg.params?.sessionId === session.id) {
        updates.push(msg.params.update);
      }
    });

    const turnPromise = sendJsonRpc<{
      stopReason: string;
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Fetch slow report and write file"
    });

    // Wait until call_slow_1 is actively executing in-flight
    await slowFetchEntered;

    // Submit Steer message mid-tool!
    const steerAck = await sendJsonRpc<{ accepted: boolean; pendingSteerCount: number }>(
      ws,
      "_zivatron/turn/steer",
      {
        sessionId: session.id,
        text: "Stop before writing anything — read steered-target.txt instead"
      }
    );
    expect(steerAck.accepted).toBe(true);

    // call_slow_1 must still be allowed to finish cleanly (not killed)
    releaseSlowFetch("SLOW_REPORT_BODY_OK");

    const turnRes = await turnPromise;
    expect(turnRes.stopReason).toBe("end_turn");
    expect(turnRes.assistantEvent.text).toBe("Steered successfully: STEERED_FILE_DATA.");

    // Unstarted second tool call MUST NOT have executed
    expect(fs.existsSync(path.join(wsPath, "unstarted-side-effect.txt"))).toBe(false);

    // Verify steer_injected notification fired during the active turn
    expect(updates.some((u) => u.sessionUpdate === "steer_injected")).toBe(true);

    // Verify exact SQLite event tree ordering on the active branch
    const loaded = await sendJsonRpc<{
      events: Array<{ id: string; role: string; kind: string; text: string }>;
      allEvents: Array<{
        id: string;
        parentId: string | null;
        role: string;
        kind: string;
        text: string;
        toolCallId?: string;
        toolName?: string;
        isError?: boolean;
      }>;
    }>(ws, "session/load", { sessionId: session.id });

    // User-visible events show original prompt -> injected steer prompt -> steered assistant answer
    expect(loaded.events.map((e) => ({ role: e.role, text: e.text }))).toEqual([
      { role: "user", text: "Fetch slow report and write file" },
      {
        role: "user",
        text: "Stop before writing anything — read steered-target.txt instead"
      },
      { role: "assistant", text: "Steered successfully: STEERED_FILE_DATA." }
    ]);

    // Full branch lineage ordering:
    // user_1 -> tool_call([call_slow_1, call_unstarted_2]) -> tool_result(call_slow_1)
    // -> tool_result(call_unstarted_2, skipped/cancelled/aborted) -> user(steer)
    // -> tool_call([call_steered_3]) -> tool_result(call_steered_3) -> assistant(final)
    expect(
      loaded.allEvents.map((e) => `${e.role}:${e.kind}${e.toolCallId ? `:${e.toolCallId}` : ""}`)
    ).toEqual([
      "user:message",
      "assistant:tool_call",
      "tool:tool_result:call_slow_1",
      "tool:tool_result:call_unstarted_2",
      "user:message",
      "assistant:tool_call",
      "tool:tool_result:call_steered_3",
      "assistant:message"
    ]);

    const slowResult = loaded.allEvents.find((e) => e.toolCallId === "call_slow_1")!;
    expect(slowResult.isError).toBe(false);
    expect(slowResult.text).toContain("SLOW_REPORT_BODY_OK");

    const skippedResult = loaded.allEvents.find((e) => e.toolCallId === "call_unstarted_2")!;
    expect(skippedResult.isError).toBe(true);
    expect(skippedResult.text).toMatch(/cancelled\/aborted|skipped/i);

    // And Request #2 (resumed inference) saw call_slow_1's output + the steer user message!
    const req2Messages = mockNode.requests[1].messages;
    expect(req2Messages[req2Messages.length - 1]).toMatchObject({
      role: "user",
      content: "Stop before writing anything — read steered-target.txt instead"
    });
  });

  test("submitting multiple Queue Follow-Up messages during a busy turn holds them without interrupting remaining tools, then drains the entire batch together as one combined user message for a single follow-up turn", async () => {
    const homeDir = createTempDir("zivatron-followup-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let releaseTurn1Fetch!: (body: string) => void;
    let notifyTurn1FetchEntered!: () => void;
    const turn1FetchEntered = new Promise<void>((resolve) => {
      notifyTurn1FetchEntered = resolve;
    });
    const turn1FetchGate = new Promise<string>((resolve) => {
      releaseTurn1Fetch = resolve;
    });

    const mockNode = await startStrictTranscriptMockNode((req, idx, res) => {
      if (idx === 0) {
        // Turn 1 Step 1: two tool calls — BOTH must finish (Queue Follow-Up must NOT skip call_2!)
        writeSseToolCallsResponse(res, req.model, [
          {
            id: "fu_call_1",
            name: "web_fetch",
            arguments: { url: "https://example.test/invoice-raw" }
          },
          {
            id: "fu_call_2",
            name: "file_write",
            arguments: { path: "turn1-finished.txt", content: "TURN_1_TOOL_2_RAN" }
          }
        ]);
        return;
      }
      if (idx === 1) {
        // Turn 1 Step 2: assistant completes Turn 1
        writeSseTextResponse(res, req.model, "Turn 1 invoice summary complete.");
        return;
      }
      // idx === 2: The single batched follow-up turn!
      writeSseTextResponse(
        res,
        req.model,
        "Combined follow-up turn complete with freight, GST, and bold total."
      );
    });
    cleanups.push(() => mockNode.close());

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "local-llm",
            name: "Local Spark",
            shortName: "Spark",
            endpoint: mockNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "followup-token",
      port: 0,
      pollOnStartup: false,
      webAdapter: {
        async search() {
          return [];
        },
        async fetch(url) {
          notifyTurn1FetchEntered();
          const body = await turn1FetchGate;
          return { url, status: 200, contentType: "text/plain", body };
        }
      }
    });
    cleanups.push(() => server.close());

    const wsPath = path.join(homeDir, "workspaces", "default");
    const ws = await openWebSocket(`${server.wsUrl}/acp?token=followup-token`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/config/update", { evolveWatcherEnabled: false });
    await sendJsonRpc(ws, "_zivatron/policy/update", { toolApprovalPolicy: "yolo" });
    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "local-llm"
    });

    const queueSnapshots: Array<{ queuedCount: number; items: string[] }> = [];
    const drainedUpdates: Array<{ batchedCount: number; userEvent: { text: string } }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "session/update" && msg.params?.sessionId === session.id) {
        const u = msg.params.update;
        if (u.sessionUpdate === "followup_queue_updated") {
          queueSnapshots.push({ queuedCount: u.queuedCount, items: u.items });
        } else if (u.sessionUpdate === "followup_drained") {
          drainedUpdates.push({ batchedCount: u.batchedCount, userEvent: u.userEvent });
        }
      }
    });

    const runPromise = sendJsonRpc<{
      stopReason: string;
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Draft invoice summary"
    });

    await turn1FetchEntered;

    // Queue THREE separate follow-up notes while Turn 1 is busy
    const q1 = await sendJsonRpc<{ accepted: boolean; queuedCount: number; items: string[] }>(
      ws,
      "_zivatron/turn/followup",
      { sessionId: session.id, text: "Add freight breakdown" }
    );
    const q2 = await sendJsonRpc<{ accepted: boolean; queuedCount: number; items: string[] }>(
      ws,
      "_zivatron/turn/followup",
      { sessionId: session.id, text: "Include 10% GST line" }
    );
    const q3 = await sendJsonRpc<{ accepted: boolean; queuedCount: number; items: string[] }>(
      ws,
      "_zivatron/turn/followup",
      { sessionId: session.id, text: "Format final total in bold" }
    );

    expect(q1).toEqual({
      accepted: true,
      queuedCount: 1,
      items: ["Add freight breakdown"]
    });
    expect(q2).toEqual({
      accepted: true,
      queuedCount: 2,
      items: ["Add freight breakdown", "Include 10% GST line"]
    });
    expect(q3).toEqual({
      accepted: true,
      queuedCount: 3,
      items: ["Add freight breakdown", "Include 10% GST line", "Format final total in bold"]
    });

    // Release Turn 1's tool call
    releaseTurn1Fetch("INVOICE_RAW_SUBTOTAL_1200");

    const finalRes = await runPromise;
    expect(finalRes.stopReason).toBe("end_turn");
    expect(finalRes.assistantEvent.text).toBe(
      "Combined follow-up turn complete with freight, GST, and bold total."
    );

    // Turn 1's second tool call MUST have executed (Queue Follow-Up holds until Turn 1 completes!)
    expect(fs.readFileSync(path.join(wsPath, "turn1-finished.txt"), "utf8")).toBe(
      "TURN_1_TOOL_2_RAN"
    );

    // Queue updates tracked 1 -> 2 -> 3 -> 0 (drained!)
    expect(queueSnapshots.map((s) => s.queuedCount)).toEqual([1, 2, 3, 0]);
    expect(drainedUpdates).toHaveLength(1);
    expect(drainedUpdates[0].batchedCount).toBe(3);

    // Exactly 3 LLM requests total: 2 for Turn 1 (tool call + answer) and 1 for the combined batch (NOT 3 separate follow-up turns!)
    expect(mockNode.requests).toHaveLength(3);
    const batchedTurnReq = mockNode.requests[2];
    expect(batchedTurnReq.messages[batchedTurnReq.messages.length - 1]).toEqual({
      role: "user",
      content: "Add freight breakdown\n\nInclude 10% GST line\n\nFormat final total in bold"
    });

    // SQLite session history shows Turn 1 + 1 combined follow-up turn
    const loaded = await sendJsonRpc<{
      events: Array<{ role: string; text: string }>;
    }>(ws, "session/load", { sessionId: session.id });

    expect(loaded.events.map((e) => ({ role: e.role, text: e.text }))).toEqual([
      { role: "user", text: "Draft invoice summary" },
      { role: "assistant", text: "Turn 1 invoice summary complete." },
      {
        role: "user",
        text: "Add freight breakdown\n\nInclude 10% GST line\n\nFormat final total in bold"
      },
      {
        role: "assistant",
        text: "Combined follow-up turn complete with freight, GST, and bold total."
      }
    ]);
  });

  test("Interrupt Now immediately cancels active tool subprocesses and in-flight LLM streams, appends synthetic 'cancelled/aborted' tool_result events for every dangling tool_use, keeps node slots/status healthy, and leaves session ready for the next turn", async () => {
    const homeDir = createTempDir("zivatron-interrupt-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const isWin = process.platform === "win32";
    const longSubprocessCmd = isWin
      ? "Start-Sleep -Seconds 25; Set-Content -Path 'completed-sleep.txt' -Value 'LATE'"
      : "sleep 25; printf 'LATE' > completed-sleep.txt";

    let notifyStreamChunkWritten!: () => void;
    const streamChunkWritten = new Promise<void>((resolve) => {
      notifyStreamChunkWritten = resolve;
    });
    let notifyServerSawStreamDisconnect!: () => void;
    const serverSawStreamDisconnect = new Promise<void>((resolve) => {
      notifyServerSawStreamDisconnect = resolve;
    });

    const openHangingResponses = new Set<http.ServerResponse>();
    cleanups.push(() => {
      for (const r of openHangingResponses) {
        try {
          r.destroy();
        } catch {
          // ignore
        }
      }
    });

    const mockNode = await startStrictTranscriptMockNode((req, idx, res) => {
      if (idx === 0) {
        // Turn 1: two tool calls -> first spawns a 25-second native shell subprocess
        writeSseToolCallsResponse(res, req.model, [
          {
            id: "int_call_1",
            name: "terminal_exec",
            arguments: { command: longSubprocessCmd, timeoutMs: 30000 }
          },
          {
            id: "int_call_2",
            name: "file_write",
            arguments: { path: "never-after-interrupt.txt", content: "NO" }
          }
        ]);
        return;
      }
      if (idx === 1) {
        // Turn 2 (right after mid-tool interrupt): proves strict transcript validity!
        writeSseTextResponse(res, req.model, "Ready after tool interrupt.");
        return;
      }
      if (idx === 2) {
        // Turn 3: mid-stream hanging SSE response to test in-flight LLM stream cancellation
        openHangingResponses.add(res);
        res.on("close", () => {
          openHangingResponses.delete(res);
          notifyServerSawStreamDisconnect();
        });
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl-hang",
            object: "chat.completion.chunk",
            created: 1,
            model: req.model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Partial streamed text before interrupt..." },
                finish_reason: null
              }
            ]
          })}\n\n`
        );
        notifyStreamChunkWritten();
        // Intentionally do NOT end `res` — client Interrupt Now must abort the HTTP stream!
        return;
      }
      // Turn 4 (right after mid-stream interrupt): proves session remains healthy!
      writeSseTextResponse(res, req.model, "Short reply after stream interrupt.");
    });
    cleanups.push(() => mockNode.close());

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "local-llm",
            name: "Local Spark",
            shortName: "Spark",
            endpoint: mockNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "interrupt-token",
      port: 0,
      pollOnStartup: true
    });
    cleanups.push(() => server.close());

    const wsPath = path.join(homeDir, "workspaces", "default");
    const ws = await openWebSocket(`${server.wsUrl}/acp?token=interrupt-token`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/config/update", { evolveWatcherEnabled: false });
    await sendJsonRpc(ws, "_zivatron/policy/update", { toolApprovalPolicy: "yolo" });
    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "local-llm"
    });

    let notifyToolStarted!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      notifyToolStarted = resolve;
    });
    let notifyFirstStreamDelta!: () => void;
    let watchForStreamDelta = false;
    const firstStreamDelta = new Promise<void>((resolve) => {
      notifyFirstStreamDelta = resolve;
    });

    const updates: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "session/update" && msg.params?.sessionId === session.id) {
        const u = msg.params.update;
        updates.push(u);
        if (u.sessionUpdate === "tool_call_started" && u.callId === "int_call_1") {
          notifyToolStarted();
        }
        if (watchForStreamDelta && u.sessionUpdate === "agent_message_chunk") {
          notifyFirstStreamDelta();
        }
      }
    });

    // --- PART A: Mid-tool subprocess Interrupt Now ---
    const t0 = Date.now();
    const turn1Promise = sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Run long shell job"
    });

    await toolStarted;
    // Allow subprocess a moment to actually launch in OS
    await new Promise((r) => setTimeout(r, 150));

    // Queue a follow-up right before interrupting — Interrupt Now must clear queued follow-ups too!
    await sendJsonRpc(ws, "_zivatron/turn/followup", {
      sessionId: session.id,
      text: "Queued note that must be cancelled on Interrupt Now"
    });

    const intAck1 = await sendJsonRpc<{ interrupted: boolean }>(ws, "_zivatron/turn/interrupt", {
      sessionId: session.id
    });
    expect(intAck1.interrupted).toBe(true);

    const turn1Res = await turn1Promise;
    const elapsedMs = Date.now() - t0;
    expect(turn1Res.stopReason).toBe("interrupted");
    expect(elapsedMs).toBeLessThan(6000); // Killed immediately, did NOT wait 25s!

    expect(fs.existsSync(path.join(wsPath, "completed-sleep.txt"))).toBe(false);
    expect(fs.existsSync(path.join(wsPath, "never-after-interrupt.txt"))).toBe(false);
    expect(updates.some((u) => u.sessionUpdate === "turn_error")).toBe(false);
    expect(
      updates.some((u) => u.sessionUpdate === "turn_interrupted" && u.status === "idle")
    ).toBe(true);

    // Verify both dangling tool_use blocks got synthetic "cancelled/aborted" tool_result events
    const loadedAfterToolInt = await sendJsonRpc<{
      allEvents: Array<{ kind: string; toolCallId?: string; text: string; isError?: boolean }>;
    }>(ws, "session/load", { sessionId: session.id });

    const tr1 = loadedAfterToolInt.allEvents.find(
      (e) => e.kind === "tool_result" && e.toolCallId === "int_call_1"
    );
    const tr2 = loadedAfterToolInt.allEvents.find(
      (e) => e.kind === "tool_result" && e.toolCallId === "int_call_2"
    );
    expect(tr1?.isError).toBe(true);
    expect(tr1?.text).toMatch(/cancelled\/aborted/i);
    expect(tr2?.isError).toBe(true);
    expect(tr2?.text).toMatch(/cancelled\/aborted/i);

    // Verify Hardware Node was NOT marked offline and has 0 active concurrency slots
    const telem1 = await sendJsonRpc<{
      telemetry: { nodes: Array<{ nodeId: string; status: string; activeSlots: number }> };
    }>(ws, "_zivatron/telemetry/get", {});
    const sparkTelem1 = telem1.telemetry.nodes.find((n) => n.nodeId === "local-llm")!;
    expect(sparkTelem1.status).not.toBe("offline");
    expect(sparkTelem1.activeSlots).toBe(0);

    // Turn 2 succeeds cleanly without provider API errors
    const turn2Res = await sendJsonRpc<{ assistantEvent: { text: string } }>(
      ws,
      "session/prompt",
      {
        sessionId: session.id,
        text: "Are you ready for a fresh task?"
      }
    );
    expect(turn2Res.assistantEvent.text).toBe("Ready after tool interrupt.");

    // --- PART B: Mid-stream LLM generation Interrupt Now ---
    watchForStreamDelta = true;
    const turn3Promise = sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Stream a long draft"
    });

    await streamChunkWritten;
    await firstStreamDelta;

    const intAck2 = await sendJsonRpc<{ interrupted: boolean }>(ws, "_zivatron/turn/interrupt", {
      sessionId: session.id
    });
    expect(intAck2.interrupted).toBe(true);

    const turn3Res = await turn3Promise;
    expect(turn3Res.stopReason).toBe("interrupted");
    await serverSawStreamDisconnect;

    // Node remains healthy with 0 active slots
    const telem2 = await sendJsonRpc<{
      telemetry: { nodes: Array<{ nodeId: string; status: string; activeSlots: number }> };
    }>(ws, "_zivatron/telemetry/get", {});
    const sparkTelem2 = telem2.telemetry.nodes.find((n) => n.nodeId === "local-llm")!;
    expect(sparkTelem2.status).not.toBe("offline");
    expect(sparkTelem2.activeSlots).toBe(0);

    // Turn 4 succeeds cleanly after mid-stream interrupt
    const turn4Res = await sendJsonRpc<{ assistantEvent: { text: string } }>(
      ws,
      "session/prompt",
      {
        sessionId: session.id,
        text: "Now give a short reply"
      }
    );
    expect(turn4Res.assistantEvent.text).toBe("Short reply after stream interrupt.");
  }, 20000);

  test("rejects concurrent session/prompt calls without corrupting active tool_call rows, injects pre-Step-0 Steer before first inference, grants an extra inference step when Steer arrives at MAX_TOOL_STEPS - 1, and resets Auto-Seed Turn 1 state when rolled back on Cloud Deny", async () => {
    const homeDir = createTempDir("zivatron-busy-edges-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let notifyStep15FetchEntered!: () => void;
    const step15FetchEntered = new Promise<void>((resolve) => {
      notifyStep15FetchEntered = resolve;
    });
    let releaseStep15Fetch!: (val: string) => void;
    const step15FetchGate = new Promise<string>((resolve) => {
      releaseStep15Fetch = resolve;
    });
    cleanups.push(() => releaseStep15Fetch("cleanup"));

    // Local primary node:
    // - Req 0 (pre-Step-0 Steer test): verifies Steer message arrived BEFORE Step 0 inference!
    // - Reqs 1..MAX_TOOL_STEPS (MAX_TOOL_STEPS consecutive tool steps, step = 0..MAX_TOOL_STEPS-1): steps 0..MAX_TOOL_STEPS-2 read note.txt, step MAX_TOOL_STEPS-1 calls web_fetch & waits for Steer + concurrent prompt check!
    // - Req MAX_TOOL_STEPS+1 (step = MAX_TOOL_STEPS granted after Steer on step MAX_TOOL_STEPS-1!): returns non-empty steered completion!
    // - Req MAX_TOOL_STEPS+2 (after Auto-Seed cloud deny rollback -> re-routed locally): returns local reply!
    const localPrimary = await startStrictTranscriptMockNode((req, idx, res) => {
      if (idx === 0) {
        writeSseTextResponse(res, req.model, "Pre-Step-0 steered response!");
        return;
      }
      if (idx >= 1 && idx <= MAX_TOOL_STEPS - 1) {
        writeSseToolCallsResponse(res, req.model, [
          { id: `step_tc_${idx}`, name: "file_read", arguments: { path: "note.txt" } }
        ]);
        return;
      }
      if (idx === MAX_TOOL_STEPS) {
        // step === MAX_TOOL_STEPS - 1
        writeSseToolCallsResponse(res, req.model, [
          {
            id: "step_tc_final_ceiling",
            name: "web_fetch",
            arguments: { url: "https://example.test/step-15-hold" }
          }
        ]);
        return;
      }
      if (idx === MAX_TOOL_STEPS + 1) {
        writeSseTextResponse(res, req.model, "Answered steer on final tool step 16!");
        return;
      }
      writeSseTextResponse(res, req.model, "Re-routed cleanly after Turn 1 cloud deny rollback!");
    });
    cleanups.push(() => localPrimary.close());

    const cloudPrimary = await startStrictTranscriptMockNode((req, _idx, res) => {
      writeSseTextResponse(res, req.model, "Cloud primary reply.");
    });
    cleanups.push(() => cloudPrimary.close());

    // Router sidecar:
    // - Route 0: routes to cloud-primary (so Cloud Confirmation fires before Step 0!)
    // - Route 1: routes to cloud-primary (user clicks deny_cloud -> rolled back!)
    // - Route 2: routes to local-llm (proves empty rolled-back session re-runs Auto-Seed cleanly!)
    let routerIdx = 0;
    const routerSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen3-3b-router", object: "model", loaded: true }]
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const rIdx = routerIdx++;
          const targetNodeId = rIdx < 2 ? "cloud-primary" : "local-llm";
          const targetModelId = rIdx < 2 ? "gpt-4o" : "qwen3-72b-fp8";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `router-${rIdx}`,
              object: "chat.completion",
              created: 1,
              model: "qwen3-3b-router",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: JSON.stringify({
                      workspaceId: "default",
                      operatingMode: "default",
                      nodeId: targetNodeId,
                      modelId: targetModelId,
                      complexity: "large",
                      skillIds: [],
                      memoryIds: [],
                      reason: `Route ${rIdx}`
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
    await new Promise<void>((resolve) => routerSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => routerSrv.close(() => resolve())));
    const routerPort = (routerSrv.address() as AddressInfo).port;

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "router-3b",
            name: "JEV Sidecar 3B",
            shortName: "JEV 3B",
            endpoint: `http://127.0.0.1:${routerPort}/v1`,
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
            id: "local-llm",
            name: "Local Spark",
            shortName: "Spark",
            endpoint: localPrimary.baseUrl,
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
            id: "cloud-primary",
            name: "Cloud Primary",
            shortName: "Cloud",
            endpoint: cloudPrimary.baseUrl,
            capabilities: ["llm"],
            defaultModel: "gpt-4o",
            loadedModels: ["gpt-4o"],
            contextWindow: 128000,
            maxSlots: 4,
            tier: "large",
            isCloud: true,
            selectableAsPrimary: true,
            apiKey: "sk-test-cloud"
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "edges-token",
      port: 0,
      pollOnStartup: false,
      webAdapter: {
        async search() {
          return [];
        },
        async fetch(url) {
          notifyStep15FetchEntered();
          const body = await step15FetchGate;
          return { url, status: 200, contentType: "text/plain", body };
        }
      }
    });
    cleanups.push(() => server.close());

    const wsPath = path.join(homeDir, "workspaces", "default");
    fs.writeFileSync(path.join(wsPath, "note.txt"), "NOTE_OK", "utf8");

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=edges-token`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/config/update", { evolveWatcherEnabled: false });
    await sendJsonRpc(ws, "_zivatron/policy/update", { toolApprovalPolicy: "yolo" });

    const cloudPauses: Array<{ sessionId: string; pauseId: string }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "cloud_confirmation_required"
      ) {
        cloudPauses.push({
          sessionId: msg.params.sessionId,
          pauseId: msg.params.update.pauseId
        });
      }
    });

    // --- 1. Pre-Step-0 Steer: Steer arrives BEFORE Step 0 inference (while paused on cloud confirmation) ---
    const preSteerSess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      seedMode: "auto"
    });
    const preSteerTurnPromise = sendJsonRpc<{
      stopReason: string;
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: preSteerSess.sessionId,
      text: "Initial prompt before Step 0"
    });

    // Wait until paused at Cloud Confirmation BEFORE Step 0 inference!
    while (cloudPauses.length < 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    // Submit Steer before Step 0 inference has even started!
    const preSteerAck = await sendJsonRpc<{ accepted: boolean }>(ws, "_zivatron/turn/steer", {
      sessionId: preSteerSess.sessionId,
      text: "Pre-Step-0 steering addendum"
    });
    expect(preSteerAck.accepted).toBe(true);

    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: cloudPauses[0].pauseId,
      action: "approve_cloud"
    });

    const preSteerRes = await preSteerTurnPromise;
    expect(preSteerRes.stopReason).toBe("end_turn");
    expect(cloudPrimary.requests).toHaveLength(1);
    const step0Msgs = cloudPrimary.requests[0].messages;
    // Step 0 saw BOTH the initial prompt AND the pre-Step-0 steering message!
    expect(step0Msgs[step0Msgs.length - 2]).toMatchObject({
      role: "user",
      content: "Initial prompt before Step 0"
    });
    expect(step0Msgs[step0Msgs.length - 1]).toMatchObject({
      role: "user",
      content: "Pre-Step-0 steering addendum"
    });

    // --- 2. Concurrent promptSession guard + Steer at step === MAX_TOOL_STEPS - 1 (step 15) ---
    const stepLimitSess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      seedMode: "manual",
      nodeId: "local-llm",
      modelId: "qwen3-72b-fp8"
    });
    // First dummy turn uses idx === 0 on localPrimary so idx 1..17 are our 16 tool steps + steered final answer
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: stepLimitSess.sessionId,
      text: "Warmup turn"
    });

    const longTurnPromise = sendJsonRpc<{
      stopReason: string;
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: stepLimitSess.sessionId,
      text: "Run 16 tool steps"
    });

    await step15FetchEntered;

    // Concurrent session/prompt MUST be rejected cleanly without corrupting live tool_call rows!
    await expect(
      sendJsonRpc(ws, "session/prompt", {
        sessionId: stepLimitSess.sessionId,
        text: "Illegal concurrent prompt"
      })
    ).rejects.toThrow(/already has a turn in progress/i);

    // Now submit Steer on step === 15 (MAX_TOOL_STEPS - 1)!
    const step15Steer = await sendJsonRpc<{ accepted: boolean }>(ws, "_zivatron/turn/steer", {
      sessionId: stepLimitSess.sessionId,
      text: "Final step 15 steering pivot — summarize right now"
    });
    expect(step15Steer.accepted).toBe(true);

    releaseStep15Fetch("STEP_15_BODY");

    const longTurnRes = await longTurnPromise;
    expect(longTurnRes.stopReason).toBe("end_turn");
    // Must NOT be empty "" — step ceiling extended by 1 so step 16 inference answered the steer!
    expect(longTurnRes.assistantEvent.text).toBe("Answered steer on final tool step 16!");

    // --- 3. Auto-Seed Turn 1 rolled back on Cloud Deny resets jev_routed = 0 & system_prompt_snapshot = null ---
    const rollbackSess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      seedMode: "auto"
    });
    const deniedTurnPromise = sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: rollbackSess.sessionId,
      text: "Attempt 1 routed to cloud then denied"
    });

    while (cloudPauses.length < 2) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: cloudPauses[1].pauseId,
      action: "deny_cloud"
    });

    const deniedRes = await deniedTurnPromise;
    expect(deniedRes.stopReason).toBe("cancelled");

    // Next attempt on the SAME empty session re-runs Auto-Seed (routerIdx === 2 -> routes to local-llm)!
    const retriedRes = await sendJsonRpc<{
      stopReason: string;
      session: { nodeId: string; hasFrozenPrefix?: boolean };
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: rollbackSess.sessionId,
      text: "Attempt 2 routes freshly to local-llm"
    });
    expect(retriedRes.stopReason).toBe("end_turn");
    expect(retriedRes.session.nodeId).toBe("local-llm");
    expect(retriedRes.assistantEvent.text).toBe(
      "Re-routed cleanly after Turn 1 cloud deny rollback!"
    );
    expect(routerIdx).toBe(3); // Proves JEV Router ran again after Turn 1 cloud deny rollback!
  });
});
