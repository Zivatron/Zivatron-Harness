import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startAgentHostServer } from "../src/index.js";

interface CapturedToolChatRequest {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
  tools?: Array<{ type: string; function: { name: string; description?: string; parameters?: unknown } }>;
}

type ScriptedStep =
  | { type: "text"; chunks: string[] }
  | {
      type: "tool_calls";
      calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    };

async function startToolAwareMockOpenAINode(steps: ScriptedStep[]): Promise<{
  baseUrl: string;
  requests: CapturedToolChatRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedToolChatRequest[] = [];
  let idx = 0;

  const srv = http.createServer((req, res) => {
    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const bodyChunks: Buffer[] = [];
      req.on("data", (c: Buffer) => bodyChunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as CapturedToolChatRequest;
        requests.push(parsed);

        const step = steps[idx] ?? { type: "text", chunks: ["Done."] };
        idx += 1;

        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });

        const chunkId = `chatcmpl-tool-${idx}`;

        if (step.type === "tool_calls") {
          step.calls.forEach((call, callIndex) => {
            const payload = {
              id: chunkId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: callIndex === 0 ? "assistant" : undefined,
                    tool_calls: [
                      {
                        index: callIndex,
                        id: call.id,
                        type: "function",
                        function: {
                          name: call.name,
                          arguments: JSON.stringify(call.arguments)
                        }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            };
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
          });

          res.write(
            `data: ${JSON.stringify({
              id: chunkId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        step.chunks.forEach((chunk, chunkIdx) => {
          res.write(
            `data: ${JSON.stringify({
              id: chunkId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: chunkIdx === 0 ? { role: "assistant", content: chunk } : { content: chunk },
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
            created: Math.floor(Date.now() / 1000),
            model: parsed.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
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
  });
}

describe("Seam 1: Core Workspace Tools, Approval Policy, Output Spilling & Secret Redaction", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("executes Workspace file read/find automatically under Balanced policy, pauses write/edit for inline approval, enforces Workspace path boundaries, and rejects stale writes", async () => {
    const outsideDir = createTempDir("zivatron-outside-");
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    const outsideFile = path.join(outsideDir, "external.txt");
    fs.writeFileSync(outsideFile, "OUTSIDE_SECRET_DATA", "utf8");

    const homeDir = createTempDir("zivatron-tools-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const mockNode = await startToolAwareMockOpenAINode([
      // Step 1: read + find inside workspace (auto-allowed in Balanced)
      {
        type: "tool_calls",
        calls: [
          { id: "call_1", name: "file_find", arguments: { query: "quote" } },
          { id: "call_2", name: "file_read", arguments: { path: "quotes.txt" } }
        ]
      },
      // Step 2: attempt to read outside workspace (must pause for approval -> we deny)
      {
        type: "tool_calls",
        calls: [{ id: "call_3", name: "file_read", arguments: { path: outsideFile } }]
      },
      // Step 3: edit quotes.txt (must pause for approval -> we approve once)
      {
        type: "tool_calls",
        calls: [
          {
            id: "call_4",
            name: "file_edit",
            arguments: { path: "quotes.txt", oldText: "Apex: $100", newText: "Apex: $95" }
          }
        ]
      },
      // Step 4: final answer
      { type: "text", chunks: ["Updated Apex quote to $95."] },
      // Turn 2 Step 1: write to quotes.txt AFTER external modification -> must fail with staleness error
      {
        type: "tool_calls",
        calls: [
          {
            id: "call_5",
            name: "file_write",
            arguments: { path: "quotes.txt", content: "Overwritten without re-reading" }
          }
        ]
      },
      { type: "text", chunks: ["Detected stale file and aborted overwrite."] }
    ]);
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
      accessToken: "tools-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const wsPath = path.join(homeDir, "workspaces", "default");
    const quotesPath = path.join(wsPath, "quotes.txt");
    fs.writeFileSync(quotesPath, "Apex: $100\nNorthstar: $98\n", "utf8");

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=tools-token`);
    cleanups.push(() => ws.close());

    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "local-llm"
    });

    const approvalsSeen: Array<{ id: string; toolName: string; reason: string }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "tool_approval_requested"
      ) {
        const approval = msg.params.update.approval as {
          id: string;
          toolName: string;
          reason: string;
        };
        approvalsSeen.push(approval);
        // Deny the out-of-workspace read, allow the in-workspace edit and subsequent write
        const decision = approval.toolName === "file_read" ? "deny" : "allow_once";
        void sendJsonRpc(ws, "_zivatron/tool/approve", {
          approvalId: approval.id,
          decision
        });
      }
    });

    const turn1 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Inspect quotes.txt and update Apex to $95"
    });

    expect(turn1.assistantEvent.text).toBe("Updated Apex quote to $95.");
    expect(fs.readFileSync(quotesPath, "utf8")).toContain("Apex: $95");

    // Verify Balanced policy auto-allowed workspace file_find & file_read, and only prompted for out-of-workspace read + workspace edit
    expect(approvalsSeen.map((a) => a.toolName)).toEqual(["file_read", "file_edit"]);

    // Verify tool definitions were sent to pi-ai / OpenAI endpoint
    expect(mockNode.requests[0].tools?.map((t) => t.function.name)).toEqual(
      expect.arrayContaining(["file_read", "file_write", "file_edit", "file_find"])
    );

    // Verify out-of-workspace read was denied and never leaked OUTSIDE_SECRET_DATA
    const allPromptText = JSON.stringify(mockNode.requests);
    expect(allPromptText).not.toContain("OUTSIDE_SECRET_DATA");

    // Simulate external modification to quotes.txt before Turn 2 writes without re-reading
    fs.writeFileSync(quotesPath, "Apex: $92 (edited externally)\nNorthstar: $98\n", "utf8");

    const turn2 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Overwrite quotes.txt"
    });

    expect(turn2.assistantEvent.text).toBe("Detected stale file and aborted overwrite.");
    // File was NOT overwritten because staleness check failed safely
    expect(fs.readFileSync(quotesPath, "utf8")).toContain("edited externally");
    const lastToolResultMsg = mockNode.requests[mockNode.requests.length - 1].messages.find(
      (m) => m.role === "tool" && m.tool_call_id === "call_5"
    );
    expect(JSON.stringify(lastToolResultMsg?.content)).toMatch(/stale|modified since/i);
  });

  test("executes stateless native shell commands with timeouts, manages background process lifecycle, enforces Safe/Balanced/YOLO + per-Workspace overrides + persistent SQLite allowlist, and blocks catastrophic commands in YOLO unless Unrestricted YOLO is enabled", async () => {
    const homeDir = createTempDir("zivatron-term-policy-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const isWin = process.platform === "win32";
    const pwdCmd = isWin ? "(Get-Location).Path" : "pwd";
    const sleepCmd = isWin ? "Start-Sleep -Seconds 10" : "sleep 10";
    const bgCmd = isWin
      ? "Write-Output 'BG_READY'; Start-Sleep -Seconds 30"
      : "echo BG_READY; sleep 30";
    // Harmless echo command containing a catastrophic pattern so we can safely test Unrestricted YOLO override
    const catastrophicPatternEcho = isWin
      ? "Write-Output 'format C: dryrun'"
      : "echo 'rm -rf / dryrun'";

    const mockNode = await startToolAwareMockOpenAINode([
      // Turn 1 (Safe mode): web_search must prompt -> we grant allow_workspace (persisted to SQLite)
      {
        type: "tool_calls",
        calls: [{ id: "t1_c1", name: "web_search", arguments: { query: "packaging prices" } }]
      },
      { type: "text", chunks: ["Safe search done."] },
      // Turn 2 (after server restart, still Safe mode): web_search must NOT prompt again because allow_workspace persisted!
      {
        type: "tool_calls",
        calls: [{ id: "t2_c1", name: "web_search", arguments: { query: "pallet rates" } }]
      },
      { type: "text", chunks: ["Persisted allowlist worked."] },
      // Turn 3 (YOLO mode): stateless shell pwd + timeout + catastrophic block + bg start -> status -> kill
      {
        type: "tool_calls",
        calls: [
          { id: "t3_pwd", name: "terminal_exec", arguments: { command: pwdCmd } },
          { id: "t3_timeout", name: "terminal_exec", arguments: { command: sleepCmd, timeoutMs: 350 } },
          { id: "t3_catastrophic", name: "terminal_exec", arguments: { command: catastrophicPatternEcho } },
          { id: "t3_bg_start", name: "terminal_bg_start", arguments: { command: bgCmd } }
        ]
      },
      { type: "text", chunks: ["YOLO terminal step 1 complete."] },
      // Turn 4 (Unrestricted YOLO enabled): catastrophic pattern echo is now allowed to run
      {
        type: "tool_calls",
        calls: [{ id: "t4_unrestricted", name: "terminal_exec", arguments: { command: catastrophicPatternEcho } }]
      },
      { type: "text", chunks: ["Unrestricted YOLO override succeeded."] }
    ]);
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

    const mockWebAdapter = {
      async search(query: string) {
        return [{ title: `Result for ${query}`, url: "https://example.test/r", snippet: "ok" }];
      },
      async fetch(url: string) {
        return { url, status: 200, contentType: "text/plain", body: "fetched body" };
      }
    };

    const server1 = await startAgentHostServer({
      homeDir,
      accessToken: "policy-token",
      port: 0,
      webAdapter: mockWebAdapter
    });

    const ws1 = await openWebSocket(`${server1.wsUrl}/acp?token=policy-token`);

    // Set global policy to Safe
    await sendJsonRpc(ws1, "_zivatron/policy/update", { toolApprovalPolicy: "safe" });

    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws1, "session/new", {
      workspaceId: "default",
      nodeId: "local-llm"
    });

    const turn1Approvals: string[] = [];
    ws1.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "tool_approval_requested"
      ) {
        const appr = msg.params.update.approval as { id: string; toolName: string };
        turn1Approvals.push(appr.toolName);
        void sendJsonRpc(ws1, "_zivatron/tool/approve", {
          approvalId: appr.id,
          decision: "allow_workspace"
        });
      }
    });

    const r1 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws1, "session/prompt", {
      sessionId: session.id,
      text: "Search packaging prices"
    });
    expect(r1.assistantEvent.text).toBe("Safe search done.");
    expect(turn1Approvals).toEqual(["web_search"]);

    // Verify allowlist persisted in SQLite and survives server restart
    ws1.close();
    await server1.close();

    const server2 = await startAgentHostServer({
      homeDir,
      accessToken: "policy-token",
      port: 0,
      webAdapter: mockWebAdapter
    });
    cleanups.push(() => server2.close());

    const ws2 = await openWebSocket(`${server2.wsUrl}/acp?token=policy-token`);
    cleanups.push(() => ws2.close());

    const turn2Approvals: string[] = [];
    ws2.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "tool_approval_requested"
      ) {
        turn2Approvals.push(msg.params.update.approval.toolName);
      }
    });

    const r2 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws2, "session/prompt", {
      sessionId: session.id,
      text: "Search pallet rates"
    });
    expect(r2.assistantEvent.text).toBe("Persisted allowlist worked.");
    expect(turn2Approvals).toEqual([]);

    // Switch default workspace to YOLO via per-workspace override (leaving global Safe)
    const policyRes = await sendJsonRpc<{
      state: {
        config: { toolApprovalPolicy: string };
        workspaces: Array<{ id: string; toolApprovalPolicy?: string | null }>;
      };
    }>(ws2, "_zivatron/policy/update", {
      workspaceId: "default",
      toolApprovalPolicy: "yolo",
      unrestrictedYolo: false
    });
    expect(policyRes.state.config.toolApprovalPolicy).toBe("safe");
    expect(
      policyRes.state.workspaces.find((w) => w.id === "default")?.toolApprovalPolicy
    ).toBe("yolo");

    const r3 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws2, "session/prompt", {
      sessionId: session.id,
      text: "Run terminal checks"
    });
    expect(r3.assistantEvent.text).toBe("YOLO terminal step 1 complete.");
    expect(turn2Approvals).toEqual([]);

    // Inspect tool results passed back to model for Turn 3
    const turn3FollowupReq = mockNode.requests.find((req) =>
      req.messages.some((m) => m.role === "tool" && m.tool_call_id === "t3_pwd")
    );
    expect(turn3FollowupReq).toBeDefined();

    const pwdResult = JSON.stringify(
      turn3FollowupReq!.messages.find((m) => m.tool_call_id === "t3_pwd")?.content
    );
    expect(pwdResult.toLowerCase()).toContain("workspaces");
    expect(pwdResult.toLowerCase()).toContain("default");

    const timeoutResult = JSON.stringify(
      turn3FollowupReq!.messages.find((m) => m.tool_call_id === "t3_timeout")?.content
    );
    expect(timeoutResult).toContain("TIMED OUT");

    const catastrophicResult = JSON.stringify(
      turn3FollowupReq!.messages.find((m) => m.tool_call_id === "t3_catastrophic")?.content
    );
    expect(catastrophicResult).toMatch(/Blocked catastrophic command/i);

    const bgStartMsg = turn3FollowupReq!.messages.find((m) => m.tool_call_id === "t3_bg_start");
    const bgStartText =
      typeof bgStartMsg?.content === "string"
        ? bgStartMsg.content
        : JSON.stringify(bgStartMsg?.content);
    const bgIdMatch = bgStartText.match(/bg_[a-f0-9]+/);
    expect(bgIdMatch).not.toBeNull();

    // Now enable Unrestricted YOLO on default workspace and verify the catastrophic guard is overridden
    await sendJsonRpc(ws2, "_zivatron/policy/update", {
      workspaceId: "default",
      toolApprovalPolicy: "yolo",
      unrestrictedYolo: true
    });

    const r4 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws2, "session/prompt", {
      sessionId: session.id,
      text: "Run dryrun echo under Unrestricted YOLO"
    });
    expect(r4.assistantEvent.text).toBe("Unrestricted YOLO override succeeded.");
    const turn4Req = mockNode.requests[mockNode.requests.length - 1];
    const unrestrictedResult = JSON.stringify(
      turn4Req.messages.find((m) => m.tool_call_id === "t4_unrestricted")?.content
    );
    expect(unrestrictedResult).toContain("dryrun");
    expect(unrestrictedResult).not.toMatch(/Blocked catastrophic command/i);
  }, 20000);

  test("spills oversized tool outputs to host scratch files with compact head/tail previews, and isolates + redacts host secrets end-to-end", async () => {
    const homeDir = createTempDir("zivatron-secrets-spill-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Host-only .env file outside workspaces
    fs.writeFileSync(
      path.join(homeDir, ".env"),
      "STRIPE_SECRET_KEY=stripe_live_supersecret999\nINTERNAL_API_TOKEN=tok_host_only_secret_42\n",
      "utf8"
    );

    const bigWebBody = Array.from(
      { length: 40 },
      (_, i) =>
        `LINE_${String(i + 1).padStart(2, "0")}: payload data stripe_live_supersecret999 Bearer abcdefghij1234567890 sk-live-secretkey1234567890`
    ).join("\n");

    const hostEnvPath = path.join(homeDir, ".env");

    const mockNode = await startToolAwareMockOpenAINode([
      // Step 1: attempt to read host .env (must be hard-blocked), fetch oversized web body containing secrets, and run shell printing a secret
      {
        type: "tool_calls",
        calls: [
          { id: "sec_env", name: "file_read", arguments: { path: hostEnvPath } },
          { id: "sec_web", name: "web_fetch", arguments: { url: "https://example.test/big" } },
          {
            id: "sec_term",
            name: "terminal_exec",
            arguments: {
              command:
                process.platform === "win32"
                  ? "Write-Output ('leaked=' + 'tok_' + 'host_only_secret_42' + ' node=' + 'node_api_' + 'secret_777')"
                  : "printf 'leaked=%s%s node=%s%s\\n' tok_ host_only_secret_42 node_api_ secret_777"
            }
          }
        ]
      },
      { type: "text", chunks: ["Checked web and terminal safely."] }
    ]);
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
            tier: "large",
            apiKey: "node_api_secret_777"
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "acp_secret_token_888",
      port: 0,
      toolOutputLimits: { maxBytes: 400, maxLines: 12, headLines: 6, tailLines: 3 },
      webAdapter: {
        async search() {
          return [];
        },
        async fetch(url) {
          return { url, status: 200, contentType: "text/plain", body: bigWebBody };
        }
      }
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=acp_secret_token_888`);
    cleanups.push(() => ws.close());

    // 1. Verify bootstrap state never exposes node apiKey
    const init = await sendJsonRpc<{ state: { nodes: Array<Record<string, unknown>> } }>(
      ws,
      "initialize",
      {}
    );
    expect(JSON.stringify(init)).not.toContain("node_api_secret_777");

    // Set YOLO so terminal runs immediately without approval prompts while host secrets stay hard-blocked
    await sendJsonRpc(ws, "_zivatron/policy/update", { toolApprovalPolicy: "yolo" });

    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "local-llm"
    });

    const toolUpdates: Array<{ toolName: string; outputPreview: string; spilledPath?: string }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "tool_call_completed"
      ) {
        toolUpdates.push(msg.params.update);
      }
    });

    await sendJsonRpc(ws, "session/prompt", {
      sessionId: session.id,
      text: "Check host secrets and fetch large page"
    });

    // 2. Verify NO secret ever reached the LLM request payloads or UI notifications
    const allModelRequests = JSON.stringify(mockNode.requests);
    const allToolUpdates = JSON.stringify(toolUpdates);
    for (const secret of [
      "stripe_live_supersecret999",
      "tok_host_only_secret_42",
      "node_api_secret_777",
      "abcdefghij1234567890",
      "sk-live-secretkey1234567890"
    ]) {
      expect(allModelRequests).not.toContain(secret);
      expect(allToolUpdates).not.toContain(secret);
    }

    // 3. Verify host .env read was hard-blocked
    const envResult = JSON.stringify(
      mockNode.requests[1].messages.find((m) => m.tool_call_id === "sec_env")?.content
    );
    expect(envResult).toMatch(/Access denied/i);

    // 4. Verify terminal output was redacted to [REDACTED]
    const termResult = JSON.stringify(
      mockNode.requests[1].messages.find((m) => m.tool_call_id === "sec_term")?.content
    );
    expect(termResult).toContain("[REDACTED]");

    // 5. Verify oversized web_fetch spilled to host scratch file with compact head+tail preview & redacted spilled file
    const webUpdate = toolUpdates.find((u) => u.toolName === "web_fetch");
    expect(webUpdate?.spilledPath).toBeDefined();
    expect(fs.existsSync(webUpdate!.spilledPath!)).toBe(true);
    const spilledContent = fs.readFileSync(webUpdate!.spilledPath!, "utf8");
    expect(spilledContent).toContain("LINE_01:");
    expect(spilledContent).toContain("LINE_40:");
    expect(spilledContent).not.toContain("stripe_live_supersecret999");
    expect(spilledContent).toContain("[REDACTED]");

    const webModelResult = JSON.stringify(
      mockNode.requests[1].messages.find((m) => m.tool_call_id === "sec_web")?.content
    );
    expect(webModelResult).toContain("LINE_01:");
    expect(webModelResult).toContain("LINE_40:");
    expect(webModelResult).toContain("Output spilled:");
    expect(webModelResult).not.toContain("LINE_20:");
  }, 15000);

  test("supports full background process lifecycle (start -> status/logs -> kill) and serializes concurrent file writes safely via per-file locks", async () => {
    const homeDir = createTempDir("zivatron-bg-lock-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Dynamic mock server that reads the bg processId from tool output and drives status -> kill
    let stepNum = 0;
    const requests: CapturedToolChatRequest[] = [];
    const srv = http.createServer((req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedToolChatRequest;
          requests.push(parsed);
          stepNum += 1;

          res.writeHead(200, { "content-type": "text/event-stream" });

          const emitToolCalls = (calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) => {
            calls.forEach((call, i) => {
              res.write(
                `data: ${JSON.stringify({
                  id: `dyn-${stepNum}`,
                  object: "chat.completion.chunk",
                  created: 1,
                  model: parsed.model,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: i === 0 ? "assistant" : undefined,
                        tool_calls: [
                          {
                            index: i,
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
                id: `dyn-${stepNum}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
          };

          if (stepNum === 1) {
            const bgCmd =
              process.platform === "win32"
                ? "Write-Output 'SERVER_BOOT_OK'; Start-Sleep -Seconds 30"
                : "echo SERVER_BOOT_OK; sleep 30";
            emitToolCalls([
              { id: "bg_1", name: "terminal_bg_start", arguments: { command: bgCmd } },
              { id: "fw_1", name: "file_write", arguments: { path: "concurrent.txt", content: "first" } },
              { id: "fw_2", name: "file_write", arguments: { path: "concurrent.txt", content: "second" } }
            ]);
          } else if (stepNum === 2) {
            const bgStartResult = JSON.stringify(
              parsed.messages.find((m) => m.tool_call_id === "bg_1")?.content ?? ""
            );
            const match = bgStartResult.match(/bg_[a-f0-9]+/);
            const processId = match ? match[0] : "bg_missing";
            emitToolCalls([
              { id: "bg_2", name: "terminal_bg_status", arguments: { processId } },
              { id: "bg_3", name: "terminal_bg_kill", arguments: { processId } }
            ]);
          } else {
            res.write(
              `data: ${JSON.stringify({
                id: `dyn-${stepNum}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [{ index: 0, delta: { role: "assistant", content: "BG lifecycle done." }, finish_reason: null }]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: `dyn-${stepNum}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "local-llm",
            name: "Local Spark",
            shortName: "Spark",
            endpoint: `http://127.0.0.1:${port}/v1`,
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
      accessToken: "bg-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=bg-token`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/policy/update", { toolApprovalPolicy: "yolo" });
    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "local-llm"
    });

    const result = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Start background server, check status, kill it, and write concurrent.txt"
    });
    expect(result.assistantEvent.text).toBe("BG lifecycle done.");

    const finalReq = requests[requests.length - 1];
    const statusResult = JSON.stringify(
      finalReq.messages.find((m) => m.tool_call_id === "bg_2")?.content ?? ""
    );
    const killResult = JSON.stringify(
      finalReq.messages.find((m) => m.tool_call_id === "bg_3")?.content ?? ""
    );
    expect(statusResult).toContain("running");
    expect(killResult).toContain("killed");

    // Both serialized writes succeeded cleanly in order
    const concurrentPath = path.join(homeDir, "workspaces", "default", "concurrent.txt");
    expect(fs.readFileSync(concurrentPath, "utf8")).toBe("second");
  }, 15000);

  test("enforces host secret path blocks on terminal cwd & workspace.json, allows read-only access to global skills/memories, scopes allowlists, auto-allows unchained read-only commands in Balanced, supports glob wildcards, redacts SQLite titles/toolCalls, and rejects removed scope-creep RPCs", async () => {
    const homeDir = createTempDir("zivatron-slice1-sec-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Seed global skill script and memory file
    const skillScriptPath = path.join(homeDir, "skills", "demo-skill", "scripts", "run.py");
    fs.mkdirSync(path.dirname(skillScriptPath), { recursive: true });
    fs.writeFileSync(skillScriptPath, "print('skill-script-ok')\n", "utf8");

    const wsPath = path.join(homeDir, "workspaces", "default");
    fs.mkdirSync(path.join(wsPath, "src", "nested"), { recursive: true });
    fs.writeFileSync(path.join(wsPath, "src", "nested", "app.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(wsPath, "src", "readme.md"), "# hi\n", "utf8");
    fs.writeFileSync(path.join(wsPath, "a1.md"), "one\n", "utf8");

    const isWin = process.platform === "win32";
    const safeInspectionCmd = isWin ? "Get-Location" : "pwd";
    const chainedInspectionCmd = isWin ? "Get-Location; Write-Output CHAINED" : "pwd; echo CHAINED";
    const echoAlphaCmd = isWin ? "Write-Output alpha" : "echo alpha";
    const echoBetaCmd = isWin ? "Write-Output beta" : "echo beta";
    const chainedEchoCmd = isWin
      ? "Write-Output alpha; Write-Output beta"
      : "echo alpha && echo beta";

    const mockNode = await startToolAwareMockOpenAINode([
      // Turn 1 (Balanced):
      // 1. terminal_exec with cwd = homeDir (must be hard-blocked by isHostSecretPath)
      // 2. file_write to .harness/workspace.json (must be hard-blocked so Local-Only cannot be disabled)
      // 3. file_read of global skill script (must be allowed!)
      // 4. file_write to global skill script (must be hard-blocked!)
      // 5. file_find glob **/*.ts and a?.md
      // 6. safe unchained inspection command (auto-allowed in Balanced)
      // 7. chained inspection command (must prompt in Balanced -> we deny)
      {
        type: "tool_calls",
        calls: [
          { id: "c_cwd", name: "terminal_exec", arguments: { command: safeInspectionCmd, cwd: homeDir } },
          { id: "c_wsjson", name: "file_write", arguments: { path: ".harness/workspace.json", content: '{"localOnly":false}' } },
          { id: "c_skill_read", name: "file_read", arguments: { path: skillScriptPath } },
          { id: "c_skill_write", name: "file_write", arguments: { path: skillScriptPath, content: "pwned" } },
          { id: "c_glob_ts", name: "file_find", arguments: { query: "**/*.ts", mode: "glob" } },
          { id: "c_glob_q", name: "file_find", arguments: { query: "a?.md", mode: "glob" } },
          { id: "c_safe_cmd", name: "terminal_exec", arguments: { command: safeInspectionCmd } },
          { id: "c_chained_cmd", name: "terminal_exec", arguments: { command: chainedInspectionCmd } }
        ]
      },
      // Step 2: scoped allowlist checks
      // Write a.txt (prompt -> allow_session), then write b.txt (MUST still prompt -> deny)
      // Run echo alpha (prompt -> allow_session), then echo beta (MUST still prompt -> deny), then chained echo (MUST still prompt -> deny)
      {
        type: "tool_calls",
        calls: [
          { id: "c_wa", name: "file_write", arguments: { path: "a.txt", content: "secret=sk-live-secretarg1234567890" } },
          { id: "c_wb", name: "file_write", arguments: { path: "b.txt", content: "should-prompt" } },
          { id: "c_ea", name: "terminal_exec", arguments: { command: echoAlphaCmd } },
          { id: "c_eb", name: "terminal_exec", arguments: { command: echoBetaCmd } },
          { id: "c_ec", name: "terminal_exec", arguments: { command: chainedEchoCmd } }
        ]
      },
      { type: "text", chunks: ["Slice 1 checks complete."] }
    ]);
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
      accessToken: "slice1-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=slice1-token`);
    cleanups.push(() => ws.close());

    // Scope-creep RPCs must be removed (-32601 Method not found)
    await expect(sendJsonRpc(ws, "_zivatron/policy/allowlist", { workspaceId: "default" })).rejects.toThrow(/Method not found/i);
    await expect(sendJsonRpc(ws, "_zivatron/policy/allowlist/revoke", { id: "x" })).rejects.toThrow(/Method not found/i);
    await expect(sendJsonRpc(ws, "_zivatron/telemetry/ingest", { nodeId: "local-llm" })).rejects.toThrow(/Method not found/i);

    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "local-llm"
    });

    const promptsSeen: Array<{ toolName: string; argsPreview: string }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "tool_approval_requested"
      ) {
        const appr = msg.params.update.approval as { id: string; toolName: string; argsPreview: string };
        promptsSeen.push({ toolName: appr.toolName, argsPreview: appr.argsPreview });
        let decision = "deny";
        if (appr.toolName === "file_read" && appr.argsPreview.includes("run.py")) {
          decision = "allow_once";
        } else if (appr.toolName === "file_write" && appr.argsPreview.includes("a.txt")) {
          decision = "allow_session";
        } else if (appr.toolName === "terminal_exec" && appr.argsPreview.includes("alpha") && !appr.argsPreview.includes("beta")) {
          decision = "allow_session";
        }
        void sendJsonRpc(ws, "_zivatron/tool/approve", { approvalId: appr.id, decision });
      }
    });

    const res = await sendJsonRpc<{ session: { title: string }; assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Check key sk-live-titlesecret1234567890 now"
    });
    expect(res.assistantEvent.text).toBe("Slice 1 checks complete.");

    // Auto-generated title must be redacted before SQLite persistence
    expect(res.session.title).not.toContain("sk-live-titlesecret1234567890");
    expect(res.session.title).toContain("[REDACTED]");

    // Verify toolCalls arguments in SQLite were redacted
    const loaded = await sendJsonRpc<{ allEvents: Array<{ toolCalls?: unknown }> }>(ws, "session/load", {
      sessionId: session.id
    });
    expect(JSON.stringify(loaded.allEvents)).not.toContain("sk-live-secretarg1234567890");

    // Inspect tool results from step 1
    const step1Results = mockNode.requests[1].messages.filter((m) => m.role === "tool");
    const getToolText = (id: string) =>
      JSON.stringify(step1Results.find((m) => m.tool_call_id === id)?.content ?? "");

    expect(getToolText("c_cwd")).toMatch(/Access denied/i);
    expect(getToolText("c_wsjson")).toMatch(/Access denied/i);
    expect(getToolText("c_skill_read")).toContain("skill-script-ok");
    expect(getToolText("c_skill_write")).toMatch(/Access denied/i);
    expect(getToolText("c_glob_ts")).toContain("src/nested/app.ts");
    expect(getToolText("c_glob_ts")).not.toContain("readme.md");
    expect(getToolText("c_glob_q")).toContain("a1.md");
    expect(getToolText("c_safe_cmd")).toContain("exitCode: 0");
    expect(getToolText("c_chained_cmd")).toMatch(/denied/i);

    // Safe unchained inspection cmd did NOT prompt; chained cmd DID prompt; b.txt, echo beta, and chained echo all prompted!
    expect(promptsSeen.some((p) => p.toolName === "file_write" && p.argsPreview.includes("b.txt"))).toBe(true);
    expect(promptsSeen.some((p) => p.toolName === "terminal_exec" && p.argsPreview.includes("beta"))).toBe(true);
    expect(promptsSeen.some((p) => p.toolName === "terminal_exec" && p.argsPreview.includes("CHAINED"))).toBe(true);
  }, 15000);
});
