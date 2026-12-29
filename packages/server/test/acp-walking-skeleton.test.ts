import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { startAgentHostServer, type AgentHostServer } from "../src/index.js";

interface CapturedChatRequest {
  model: string;
  messages: Array<{ role: string; content: unknown }>;
  stream?: boolean;
}

async function startMockOpenAINode(scriptedChunksQueue: string[][]): Promise<{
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
        const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as CapturedChatRequest;
        requests.push(parsed);

        const deltas = scriptedChunksQueue[callIdx] ?? ["OK"];
        callIdx += 1;

        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });

        const chunkId = `chatcmpl-${callIdx}`;
        let step = 0;
        const sendNext = () => {
          if (step < deltas.length) {
            const payload = {
              id: chunkId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: step === 0 ? { role: "assistant", content: deltas[step] } : { content: deltas[step] },
                  finish_reason: null
                }
              ]
            };
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
            step += 1;
            setTimeout(sendNext, 8);
          } else {
            const stopPayload = {
              id: chunkId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 48,
                completion_tokens: deltas.length * 2,
                total_tokens: 48 + deltas.length * 2
              }
            };
            res.write(`data: ${JSON.stringify(stopPayload)}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
          }
        };
        sendNext();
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

function openWebSocket(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("open", () => resolve(ws));
    ws.once("error", (err) => reject(err));
    ws.once("unexpected-response", (_req, res) => {
      reject(new Error(`Unexpected HTTP status ${res.statusCode}`));
    });
  });
}

describe("Seam 1: Remote Agent Host ACP Walking Skeleton", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("initializes Agent Host home layout in SQLite WAL mode, rejects unauthenticated HTTP/WS requests, and returns initial workspace, session, and Hardware Node state on authenticated ACP initialize", async () => {
    const homeDir = createTempDir("zivatron-home-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const server: AgentHostServer = await startAgentHostServer({
      homeDir,
      accessToken: "secret-host-token-123",
      port: 0
    });
    cleanups.push(() => server.close());

    // 1. Verify Agent Host home directory layout
    expect(fs.existsSync(path.join(homeDir, "ENVIRONMENT.md"))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, "config.json"))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, "nodes.json"))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, "sessions.db"))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, "memories"))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, "skills"))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, "workspaces", "default"))).toBe(true);

    // Verify SQLite sessions.db is running in WAL journal mode
    const checkDb = new DatabaseSync(path.join(homeDir, "sessions.db"), { open: true });
    const journalRow = checkDb.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
    checkDb.close();
    expect(journalRow.journal_mode.toLowerCase()).toBe("wal");

    // 2. Reject unauthenticated HTTP requests to /acp
    const unauthHttp = await fetch(`${server.httpUrl}/acp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "1", method: "initialize", params: {} })
    });
    expect(unauthHttp.status).toBe(401);

    const wrongTokenHttp = await fetch(`${server.httpUrl}/acp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "2", method: "initialize", params: {} })
    });
    expect(wrongTokenHttp.status).toBe(401);

    // 3. Reject unauthenticated WebSocket upgrade to /acp
    await expect(openWebSocket(`${server.wsUrl}/acp`)).rejects.toThrow(/401/);

    // 4. Accept authenticated WebSocket ACP connection and return initial state on initialize
    const ws = await openWebSocket(`${server.wsUrl}/acp?token=secret-host-token-123`);
    cleanups.push(() => ws.close());

    const initResult = await sendJsonRpc<{
      protocolVersion: number;
      agentInfo: { name: string; version: string };
      state: {
        workspaces: Array<{ id: string; name: string; localOnly: boolean }>;
        sessions: Array<{ id: string; workspaceId: string; title: string }>;
        nodes: Array<{ id: string; name: string; capabilities: string[] }>;
      };
    }>(ws, "initialize", {
      protocolVersion: 1,
      clientInfo: { name: "zivatron-test-client", version: "0.1.0" }
    });

    expect(initResult.protocolVersion).toBe(1);
    expect(initResult.agentInfo.name).toBe("zivatron-harness");
    expect(initResult.state.workspaces.map((w) => w.id)).toContain("default");
    expect(initResult.state.sessions).toEqual([]);
    expect(initResult.state.nodes.length).toBeGreaterThanOrEqual(1);
    expect(initResult.state.nodes[0].capabilities).toContain("llm");
  });

  test("loads ENVIRONMENT.md and Workspace AGENTS.md at top of prompt, streams assistant deltas via pi-ai over ACP notifications, and chains multi-turn events in SQLite", async () => {
    const mockNode = await startMockOpenAINode([
      ["Apex ", "exceeds ", "cap by 9.5%."],
      ["Northstar ", "is +1.8% (within cap)."]
    ]);
    cleanups.push(() => mockNode.close());

    const homeDir = createTempDir("zivatron-stream-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
      path.join(homeDir, "ENVIRONMENT.md"),
      "# Acme Owner Identity\nOwner: Simon at Acme Packaging Co.",
      "utf8"
    );
    fs.writeFileSync(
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
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "stream-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=stream-token`);
    cleanups.push(() => ws.close());

    // Create acme-ops workspace via ACP
    const wsCreated = await sendJsonRpc<{ workspace: { id: string; path: string; localOnly: boolean } }>(
      ws,
      "_zivatron/workspace/create",
      { name: "acme-ops", localOnly: true }
    );
    expect(wsCreated.workspace.id).toBe("acme-ops");
    expect(wsCreated.workspace.localOnly).toBe(true);

    // Add Workspace AGENTS.md
    fs.writeFileSync(
      path.join(wsCreated.workspace.path, "AGENTS.md"),
      "# Acme Ops Rules\nFlag any vendor quote jump above 6%.",
      "utf8"
    );

    // Start new session in acme-ops
    const createdSession = await sendJsonRpc<{
      session: { id: string; workspaceId: string; nodeId: string; modelId: string };
    }>(ws, "session/new", {
      workspaceId: "acme-ops",
      title: "Q1 Supplier Quote Audit",
      nodeId: "dgx-spark"
    });
    expect(createdSession.session.workspaceId).toBe("acme-ops");
    expect(createdSession.session.nodeId).toBe("dgx-spark");

    // Capture ACP session/update notifications during Turn 1
    const notifications: Array<{
      method: string;
      params: {
        sessionId: string;
        update: { sessionUpdate: string; text?: string; status?: string };
      };
    }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "session/update") {
        notifications.push(msg);
      }
    });

    const turn1 = await sendJsonRpc<{
      stopReason: string;
      userEvent: { id: string; parentId: string | null; userVisible: boolean; agentVisible: boolean };
      assistantEvent: { id: string; parentId: string | null; text: string; userVisible: boolean; agentVisible: boolean };
    }>(ws, "session/prompt", {
      sessionId: createdSession.session.id,
      text: "Audit Apex Packaging quote."
    });

    expect(turn1.stopReason).toBe("end_turn");
    expect(turn1.userEvent.parentId).toBeNull();
    expect(turn1.userEvent.userVisible).toBe(true);
    expect(turn1.userEvent.agentVisible).toBe(true);
    expect(turn1.assistantEvent.parentId).toBe(turn1.userEvent.id);
    expect(turn1.assistantEvent.text).toBe("Apex exceeds cap by 9.5%.");
    expect(turn1.assistantEvent.userVisible).toBe(true);
    expect(turn1.assistantEvent.agentVisible).toBe(true);

    // Verify streamed delta notifications arrived in order with working -> chunks -> idle lifecycle
    const updateTypes = notifications.map((n) => n.params.update.sessionUpdate);
    expect(updateTypes[0]).toBe("turn_started");
    expect(updateTypes[updateTypes.length - 1]).toBe("turn_completed");

    const chunkTexts = notifications
      .filter((n) => n.params.update.sessionUpdate === "agent_message_chunk")
      .map((n) => n.params.update.text);
    expect(chunkTexts).toEqual(["Apex ", "exceeds ", "cap by 9.5%."]);

    // Verify prompt hierarchy sent to Hardware Node: ENVIRONMENT.md at top -> Workspace AGENTS.md below
    expect(mockNode.requests).toHaveLength(1);
    const systemMsg = mockNode.requests[0].messages.find((m) => m.role === "system");
    expect(systemMsg).toBeDefined();
    const systemText =
      typeof systemMsg!.content === "string"
        ? systemMsg!.content
        : JSON.stringify(systemMsg!.content);
    const envIdx = systemText.indexOf("# Acme Owner Identity");
    const agentsIdx = systemText.indexOf("# Acme Ops Rules");
    expect(envIdx).toBeGreaterThanOrEqual(0);
    expect(agentsIdx).toBeGreaterThan(envIdx);

    // Turn 2: verify multi-turn history and parentId chaining
    const turn2 = await sendJsonRpc<{
      userEvent: { id: string; parentId: string | null };
      assistantEvent: { id: string; parentId: string | null; text: string };
    }>(ws, "session/prompt", {
      sessionId: createdSession.session.id,
      text: "What about Northstar?"
    });

    expect(turn2.userEvent.parentId).toBe(turn1.assistantEvent.id);
    expect(turn2.assistantEvent.parentId).toBe(turn2.userEvent.id);
    expect(turn2.assistantEvent.text).toBe("Northstar is +1.8% (within cap).");
    expect(mockNode.requests).toHaveLength(2);
    const secondReqText = JSON.stringify(mockNode.requests[1].messages);
    expect(secondReqText).toContain("Audit Apex Packaging quote.");
    expect(secondReqText).toContain("Apex exceeds cap by 9.5%.");
    expect(secondReqText).toContain("What about Northstar?");
  });

  test("restores persisted sessions across server restarts and branches from an earlier event without mutating or deleting prior history", async () => {
    const mockNode = await startMockOpenAINode([
      ["Drafted ", "base RFQ."],
      ["Addressed ", "to Apex."],
      ["Addressed ", "to Northstar instead."]
    ]);
    cleanups.push(() => mockNode.close());

    const homeDir = createTempDir("zivatron-branch-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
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
      }),
      "utf8"
    );

    const server1 = await startAgentHostServer({
      homeDir,
      accessToken: "branch-token",
      port: 0
    });

    const ws1 = await openWebSocket(`${server1.wsUrl}/acp?token=branch-token`);
    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws1, "session/new", {
      workspaceId: "default",
      title: "RFQ Branching Test"
    });

    const t1 = await sendJsonRpc<{
      userEvent: { id: string; createdAt: number; text: string };
      assistantEvent: { id: string; createdAt: number; text: string };
    }>(ws1, "session/prompt", {
      sessionId: session.id,
      text: "Draft quote request"
    });

    const t2 = await sendJsonRpc<{
      userEvent: { id: string; createdAt: number; text: string };
      assistantEvent: { id: string; createdAt: number; text: string };
    }>(ws1, "session/prompt", {
      sessionId: session.id,
      text: "Address it to Apex"
    });

    ws1.close();
    await server1.close();

    // Restart Agent Host on the same homeDir to verify durable SQLite WAL persistence
    const server2 = await startAgentHostServer({
      homeDir,
      accessToken: "branch-token",
      port: 0
    });
    cleanups.push(() => server2.close());

    const ws2 = await openWebSocket(`${server2.wsUrl}/acp?token=branch-token`);
    cleanups.push(() => ws2.close());

    const loadedBeforeBranch = await sendJsonRpc<{
      session: { id: string; leafEventId: string | null };
      events: Array<{ id: string; parentId: string | null; text: string }>;
      allEvents: Array<{ id: string; parentId: string | null; text: string; createdAt: number }>;
    }>(ws2, "session/load", { sessionId: session.id });

    expect(loadedBeforeBranch.session.leafEventId).toBe(t2.assistantEvent.id);
    expect(loadedBeforeBranch.events.map((e) => e.text)).toEqual([
      "Draft quote request",
      "Drafted base RFQ.",
      "Address it to Apex",
      "Addressed to Apex."
    ]);

    // Rewind / branch active pointer to Turn 1 assistant event
    const rewound = await sendJsonRpc<{
      session: { leafEventId: string | null };
      events: Array<{ id: string; text: string }>;
    }>(ws2, "_zivatron/session/branch", {
      sessionId: session.id,
      targetEventId: t1.assistantEvent.id
    });
    expect(rewound.session.leafEventId).toBe(t1.assistantEvent.id);
    expect(rewound.events.map((e) => e.text)).toEqual(["Draft quote request", "Drafted base RFQ."]);

    // Send alternate Turn 2 on the new branch
    const t2Branch = await sendJsonRpc<{
      userEvent: { id: string; parentId: string | null; text: string };
      assistantEvent: { id: string; parentId: string | null; text: string };
    }>(ws2, "session/prompt", {
      sessionId: session.id,
      text: "Address it to Northstar instead"
    });

    expect(t2Branch.userEvent.parentId).toBe(t1.assistantEvent.id);
    expect(t2Branch.assistantEvent.text).toBe("Addressed to Northstar instead.");

    // Verify the LLM prompt on the new branch excluded the abandoned Apex branch
    const thirdRequestPayload = JSON.stringify(mockNode.requests[2].messages);
    expect(thirdRequestPayload).toContain("Draft quote request");
    expect(thirdRequestPayload).toContain("Drafted base RFQ.");
    expect(thirdRequestPayload).toContain("Address it to Northstar instead");
    expect(thirdRequestPayload).not.toContain("Address it to Apex");
    expect(thirdRequestPayload).not.toContain("Addressed to Apex.");

    // Verify full tree preserves all 6 events untouched without mutating prior rows
    const loadedAfterBranch = await sendJsonRpc<{
      events: Array<{ id: string; text: string }>;
      allEvents: Array<{ id: string; parentId: string | null; text: string; createdAt: number }>;
    }>(ws2, "session/load", { sessionId: session.id });

    expect(loadedAfterBranch.events.map((e) => e.text)).toEqual([
      "Draft quote request",
      "Drafted base RFQ.",
      "Address it to Northstar instead",
      "Addressed to Northstar instead."
    ]);
    expect(loadedAfterBranch.allEvents).toHaveLength(6);

    const originalT2Assistant = loadedAfterBranch.allEvents.find((e) => e.id === t2.assistantEvent.id);
    expect(originalT2Assistant).toBeDefined();
    expect(originalT2Assistant!.text).toBe("Addressed to Apex.");
    expect(originalT2Assistant!.createdAt).toBe(t2.assistantEvent.createdAt);
  });
});
