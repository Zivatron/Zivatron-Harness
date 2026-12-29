import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { sendTelemetryOnce, startAgentHostServer, type AgentHostServer } from "../src/index.js";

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

async function startMockFleetNode(options: {
  models: Array<{ id: string; loaded?: boolean; state?: string; status?: string }>;
  replyChunks?: string[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens: number };
  };
}): Promise<{
  baseUrl: string;
  port: number;
  methodLog: Array<{ method: string; url: string }>;
  close: () => Promise<void>;
}> {
  const methodLog: Array<{ method: string; url: string }> = [];
  const srv = http.createServer((req, res) => {
    methodLog.push({ method: req.method ?? "GET", url: req.url ?? "/" });

    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: options.models.map((m) => ({
            object: "model",
            ...m
          }))
        })
      );
      return;
    }

    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const bodyChunks: Buffer[] = [];
      req.on("data", (c: Buffer) => bodyChunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as { model: string };
        const chunks = options.replyChunks ?? ["Telemetry ", "verified."];
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });
        chunks.forEach((delta, idx) => {
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-tel",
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
            id: "chatcmpl-tel",
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: options.usage ?? {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
              prompt_tokens_details: { cached_tokens: 80 }
            }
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
    port,
    methodLog,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

describe("Seam 1: Multi-Hardware Node Fleet, Live Telemetry & Quality-Preserving Failover", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("manages multi-capability Hardware Nodes, polls only loaded /v1/models without issuing VRAM swaps, probes ports, streams Layer-1 + Layer-2 telemetry & disk warnings, and keeps ENVIRONMENT.md byte-stable", async () => {
    const lmStudioNode = await startMockFleetNode({
      models: [
        { id: "qwen3-14b-instruct", state: "loaded" },
        { id: "llama3-70b-unloaded", state: "not-loaded" },
        { id: "mistral-7b-cold", loaded: false }
      ],
      replyChunks: ["Hello ", "from ", "local ", "fleet."],
      usage: {
        prompt_tokens: 200,
        completion_tokens: 40,
        total_tokens: 240,
        prompt_tokens_details: { cached_tokens: 160 }
      }
    });
    cleanups.push(() => lmStudioNode.close());

    const homeDir = createTempDir("zivatron-fleet-s1-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const initialEnvContent = "# Stable Environment Manifest\nOwner: Simon\n";
    fs.writeFileSync(path.join(homeDir, "ENVIRONMENT.md"), initialEnvContent, "utf8");
    fs.writeFileSync(path.join(homeDir, "nodes.json"), JSON.stringify({ nodes: [] }), "utf8");

    let fakeNow = 1_700_000_000_000;
    const server: AgentHostServer = await startAgentHostServer({
      homeDir,
      accessToken: "fleet-token",
      port: 0,
      clock: {
        now: () => {
          fakeNow += 250;
          return fakeNow;
        },
        sleep: async (ms: number) => {
          fakeNow += ms;
        }
      },
      getDiskStats: () => ({
        freeGb: 12.5,
        totalGb: 512
      })
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=fleet-token`);
    cleanups.push(() => ws.close());

    const telemetryUpdates: Array<{
      fleetStatusLabel: string;
      agentHostDisk: { freeGb: number; totalGb: number; lowDiskWarning: boolean };
      nodes: Array<{
        nodeId: string;
        status: string;
        loadedModels: string[];
        activeSlots: number;
        maxSlots: number;
        tokensPerSec: number | null;
        ttftMs: number | null;
        kvCacheHitPct: number | null;
        hostMetrics?: { gpuPct?: number; vramUsedGb?: number; vramTotalGb?: number; powerWatts?: number };
      }>;
    }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "_zivatron/telemetry") {
        telemetryUpdates.push(msg.params.telemetry);
      }
    });

    // 1. On-demand port probe discovers running local server & filters to loaded-only models
    const probeRes = await sendJsonRpc<{
      discovered: Array<{ endpoint: string; loadedModels: string[]; port: number }>;
    }>(ws, "_zivatron/nodes/probe", {
      hosts: ["127.0.0.1"],
      ports: [lmStudioNode.port]
    });

    expect(probeRes.discovered).toHaveLength(1);
    expect(probeRes.discovered[0].endpoint).toBe(lmStudioNode.baseUrl);
    expect(probeRes.discovered[0].loadedModels).toEqual(["qwen3-14b-instruct"]);

    // Verify no POST or model-load requests were issued during probing
    expect(lmStudioNode.methodLog.every((m) => m.method === "GET")).toBe(true);

    // 2. Auto-detect endpoint directly via /v1/models
    const detectRes = await sendJsonRpc<{
      reachable: boolean;
      loadedModels: string[];
    }>(ws, "_zivatron/nodes/detect", {
      endpoint: lmStudioNode.baseUrl
    });
    expect(detectRes.reachable).toBe(true);
    expect(detectRes.loadedModels).toEqual(["qwen3-14b-instruct"]);

    // 3. Register multi-capability Hardware Node via ACP
    const added = await sendJsonRpc<{
      node: { id: string; capabilities: string[]; loadedModels: string[] };
      nodes: Array<{ id: string }>;
    }>(ws, "_zivatron/nodes/upsert", {
      node: {
        id: "workstation-1",
        name: "Workstation · LM Studio",
        shortName: "Workstation",
        endpoint: lmStudioNode.baseUrl,
        capabilities: ["llm", "embeddings", "stt", "tts", "image", "video", "doc", "custom"],
        defaultModel: "qwen3-14b-instruct",
        loadedModels: ["qwen3-14b-instruct"],
        contextWindow: 65536,
        maxSlots: 2,
        tier: "medium",
        isCloud: false,
        selectableAsPrimary: true
      }
    });
    expect(added.node.id).toBe("workstation-1");
    expect(added.node.capabilities).toEqual([
      "llm",
      "embeddings",
      "stt",
      "tts",
      "image",
      "video",
      "doc",
      "custom"
    ]);

    // Poll loaded models explicitly
    const pollRes = await sendJsonRpc<{
      telemetry: {
        fleetStatusLabel: string;
        agentHostDisk: { freeGb: number; totalGb: number; lowDiskWarning: boolean };
        nodes: Array<{ nodeId: string; status: string; loadedModels: string[] }>;
      };
    }>(ws, "_zivatron/nodes/poll", {});

    expect(pollRes.telemetry.nodes[0].loadedModels).toEqual(["qwen3-14b-instruct"]);
    expect(pollRes.telemetry.nodes[0].status).toBe("online");
    expect(pollRes.telemetry.fleetStatusLabel).not.toContain("ACP Connected");
    expect(pollRes.telemetry.fleetStatusLabel).toMatch(/Ready/i);
    expect(pollRes.telemetry.agentHostDisk.freeGb).toBe(12.5);
    expect(pollRes.telemetry.agentHostDisk.totalGb).toBe(512);
    expect(pollRes.telemetry.agentHostDisk.lowDiskWarning).toBe(true);

    // 4. Run a turn to capture Layer-1 inference metrics (tok/s, TTFT, KV cache hit %)
    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "workstation-1",
      modelId: "qwen3-14b-instruct"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: session.id,
      text: "Check fleet telemetry"
    });

    // 5. Post Layer-2 Node Telemetry Agent payload via HTTP POST /telemetry
    const telemetryRes = await fetch(`${server.httpUrl}/telemetry`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer fleet-token"
      },
      body: JSON.stringify({
        nodeId: "workstation-1",
        gpuPct: 74,
        vramUsedGb: 18.4,
        vramTotalGb: 24,
        ramUsedGb: 32,
        ramTotalGb: 64,
        diskFreeGb: 420,
        diskTotalGb: 1000,
        tempC: 68,
        powerWatts: 245
      })
    });
    expect(telemetryRes.status).toBe(200);

    const latestTelemetry = await sendJsonRpc<{
      telemetry: {
        nodes: Array<{
          nodeId: string;
          tokensPerSec: number | null;
          ttftMs: number | null;
          kvCacheHitPct: number | null;
          hostMetrics?: {
            gpuPct?: number;
            vramUsedGb?: number;
            vramTotalGb?: number;
            powerWatts?: number;
          };
        }>;
      };
    }>(ws, "_zivatron/telemetry/get", {});

    const wsNodeTel = latestTelemetry.telemetry.nodes.find((n) => n.nodeId === "workstation-1")!;
    expect(wsNodeTel.tokensPerSec).toBeGreaterThan(0);
    expect(wsNodeTel.ttftMs).toBeGreaterThan(0);
    expect(wsNodeTel.kvCacheHitPct).toBe(80);
    expect(wsNodeTel.hostMetrics?.gpuPct).toBe(74);
    expect(wsNodeTel.hostMetrics?.vramUsedGb).toBe(18.4);
    expect(wsNodeTel.hostMetrics?.powerWatts).toBe(245);
    expect(telemetryUpdates.length).toBeGreaterThan(0);

    // 6. Verify ENVIRONMENT.md remained strictly byte-identical across all telemetry updates
    const finalEnvContent = fs.readFileSync(path.join(homeDir, "ENVIRONMENT.md"), "utf8");
    expect(finalEnvContent).toBe(initialEnvContent);
  });

  test("waits briefly for busy slots, reroutes same-tier or spills small tasks upward automatically, and pauses rather than silently downgrading medium/large tasks", async () => {
    // Helper for a mock node that can gate a turn to hold a concurrency slot
    async function startGatedFleetNode(replyText: string) {
      let releaseTurn: (() => void) | null = null;
      let startedResolve: (() => void) | null = null;
      let gateNext = false;
      let requestCount = 0;

      const srv = http.createServer((req, res) => {
        if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [{ id: "model-x", object: "model" }] }));
          return;
        }
        if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
          requestCount += 1;
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
            const finish = () => {
              res.writeHead(200, { "content-type": "text/event-stream" });
              res.write(
                `data: ${JSON.stringify({
                  id: "c1",
                  object: "chat.completion.chunk",
                  created: 1,
                  model: parsed.model,
                  choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }]
                })}\n\n`
              );
              res.write(
                `data: ${JSON.stringify({
                  id: "c1",
                  object: "chat.completion.chunk",
                  created: 1,
                  model: parsed.model,
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
                })}\n\n`
              );
              res.write("data: [DONE]\n\n");
              res.end();
            };

            if (gateNext) {
              gateNext = false;
              const wait = new Promise<void>((resolve) => {
                releaseTurn = resolve;
              });
              startedResolve?.();
              void wait.then(finish);
            } else {
              finish();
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
        getRequestCount: () => requestCount,
        armGate(): { started: Promise<void>; release: () => void } {
          gateNext = true;
          const started = new Promise<void>((resolve) => {
            startedResolve = resolve;
          });
          return {
            started,
            release: () => releaseTurn?.()
          };
        },
        close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
      };
    }

    const largeNodeA = await startGatedFleetNode("Reply from Large A");
    const largeNodeB = await startGatedFleetNode("Reply from Large B");
    const smallNode = await startGatedFleetNode("Reply from Small");
    cleanups.push(() => largeNodeA.close(), () => largeNodeB.close(), () => smallNode.close());

    const homeDir = createTempDir("zivatron-fleet-failover-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "large-a",
            name: "Large A",
            shortName: "Large A",
            endpoint: largeNodeA.baseUrl,
            capabilities: ["llm"],
            defaultModel: "model-x",
            loadedModels: ["model-x"],
            contextWindow: 131072,
            maxSlots: 1,
            tier: "large",
            isCloud: false
          },
          {
            id: "large-b",
            name: "Large B",
            shortName: "Large B",
            endpoint: largeNodeB.baseUrl,
            capabilities: ["llm"],
            defaultModel: "model-x",
            loadedModels: ["model-x"],
            contextWindow: 131072,
            maxSlots: 1,
            tier: "large",
            isCloud: false
          },
          {
            id: "small-1",
            name: "Small Local",
            shortName: "Small",
            endpoint: smallNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "model-x",
            loadedModels: ["model-x"],
            contextWindow: 32768,
            maxSlots: 1,
            tier: "small",
            isCloud: false
          }
        ]
      }),
      "utf8"
    );

    // Deterministic virtual clock with controllable sleep resolution
    let nowMs = 1_700_000_000_000;
    const server = await startAgentHostServer({
      homeDir,
      accessToken: "failover-token",
      port: 0,
      slotWaitTimeoutMs: 500,
      clock: {
        now: () => nowMs,
        sleep: async (ms: number) => {
          nowMs += ms;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=failover-token`);
    cleanups.push(() => ws.close());

    // 1. Same-tier automatic local reroute: hold Large A's only slot, prompt on Large A -> reroutes to Large B
    const s1 = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      nodeId: "large-a"
    });
    const s2 = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      nodeId: "large-a"
    });

    const gateA1 = largeNodeA.armGate();
    const p1 = sendJsonRpc<{ assistantEvent: { text: string; nodeId: string } }>(ws, "session/prompt", {
      sessionId: s1.session.id,
      text: "Hold Large A slot"
    });
    await gateA1.started;

    const p2 = await sendJsonRpc<{ assistantEvent: { text: string; nodeId: string } }>(ws, "session/prompt", {
      sessionId: s2.session.id,
      text: "Reroute to equivalent Large B"
    });
    expect(p2.assistantEvent.text).toBe("Reply from Large B");
    expect(p2.assistantEvent.nodeId).toBe("large-b");

    gateA1.release();
    const r1 = await p1;
    expect(r1.assistantEvent.text).toBe("Reply from Large A");

    // 2. Upward spillover: hold Small's only slot -> small task automatically spills upward to idle Large A
    const sSmall1 = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      nodeId: "small-1"
    });
    const sSmall2 = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      nodeId: "small-1"
    });
    const gateSmall = smallNode.armGate();
    const pSmall1 = sendJsonRpc(ws, "session/prompt", {
      sessionId: sSmall1.session.id,
      text: "Hold Small slot"
    });
    await gateSmall.started;

    const pSpill = await sendJsonRpc<{ assistantEvent: { text: string; nodeId: string } }>(
      ws,
      "session/prompt",
      {
        sessionId: sSmall2.session.id,
        text: "Spill upward to stronger local node"
      }
    );
    expect(pSpill.assistantEvent.nodeId).toBe("large-a");
    expect(pSpill.assistantEvent.text).toBe("Reply from Large A");

    gateSmall.release();
    await pSmall1;

    // 3. No silent downgrade on large task: hold BOTH Large A and Large B -> pauses with failover_pause_required rather than silently using Small
    const pauseEvents: Array<{
      pauseId: string;
      alternatives: Array<{ nodeId: string; tier: string }>;
    }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "session/update" && msg.params?.update?.sessionUpdate === "failover_pause_required") {
        pauseEvents.push(msg.params.update);
      }
    });

    const gateA2 = largeNodeA.armGate();
    const gateB2 = largeNodeB.armGate();
    const pHoldA = sendJsonRpc(ws, "session/prompt", {
      sessionId: s1.session.id,
      text: "Occupy Large A"
    });
    const pHoldB = sendJsonRpc(ws, "session/prompt", {
      sessionId: s2.session.id,
      nodeId: "large-b",
      text: "Occupy Large B"
    });
    await Promise.all([gateA2.started, gateB2.started]);

    const smallCountBefore = smallNode.getRequestCount();
    const s3 = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      nodeId: "large-a"
    });
    const pPaused = sendJsonRpc<{
      stopReason: string;
      assistantEvent?: { text: string; nodeId: string };
    }>(ws, "session/prompt", {
      sessionId: s3.session.id,
      text: "Large task that must not silently downgrade"
    });

    // Wait for pause notification
    await new Promise<void>((resolve) => {
      const check = () => {
        if (pauseEvents.length >= 1) resolve();
        else setTimeout(check, 10);
      };
      check();
    });

    // Small node must NOT have been called silently
    expect(smallNode.getRequestCount()).toBe(smallCountBefore);
    expect(pauseEvents[0].alternatives.some((a) => a.nodeId === "small-1")).toBe(true);

    // User approves alternative model
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: pauseEvents[0].pauseId,
      action: "approve_alternative",
      alternativeNodeId: "small-1"
    });

    const pausedResult = await pPaused;
    expect(pausedResult.stopReason).toBe("end_turn");
    expect(pausedResult.assistantEvent?.nodeId).toBe("small-1");
    expect(pausedResult.assistantEvent?.text).toBe("Reply from Small");

    gateA2.release();
    gateB2.release();
    await Promise.all([pHoldA, pHoldB]);
  });

  test("hard-blocks cloud calls in Local-Only Workspaces and enforces Cloud Confirmation Gate (once_per_session, every_turn, auto) in standard Workspaces", async () => {
    const cloudNode = await startMockFleetNode({
      models: [{ id: "gpt-4o" }],
      replyChunks: ["Cloud ", "answer."]
    });
    cleanups.push(() => cloudNode.close());

    const homeDir = createTempDir("zivatron-fleet-cloud-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "openai-cloud",
            name: "OpenAI Cloud",
            shortName: "OpenAI",
            endpoint: cloudNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "gpt-4o",
            loadedModels: ["gpt-4o"],
            contextWindow: 128000,
            maxSlots: 4,
            tier: "large",
            isCloud: true,
            apiKey: "sk-test-cloud"
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "cloud-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=cloud-token`);
    cleanups.push(() => ws.close());

    // 1. Local-Only Workspace hard-blocks cloud calls with zero outbound requests
    await sendJsonRpc(ws, "_zivatron/workspace/create", {
      name: "private-finances",
      localOnly: true
    });
    const privateSess = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "private-finances",
      nodeId: "openai-cloud"
    });

    await expect(
      sendJsonRpc(ws, "session/prompt", {
        sessionId: privateSess.session.id,
        text: "Sensitive payroll numbers"
      })
    ).rejects.toThrow(/Local-Only/i);
    expect(cloudNode.methodLog).toHaveLength(0);

    // 2. Standard Workspace enforces default Cloud Confirmation Gate (once_per_session)
    const cloudConfirmEvents: Array<{ pauseId: string; nodeId: string; gateMode: string }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "cloud_confirmation_required"
      ) {
        cloudConfirmEvents.push(msg.params.update);
      }
    });

    const stdSess = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "openai-cloud"
    });

    const turn1Promise = sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: stdSess.session.id,
      text: "First cloud turn"
    });

    await new Promise<void>((resolve) => {
      const check = () => {
        if (cloudConfirmEvents.length >= 1) resolve();
        else setTimeout(check, 10);
      };
      check();
    });
    expect(cloudNode.methodLog).toHaveLength(0);
    expect(cloudConfirmEvents[0].gateMode).toBe("once_per_session");

    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: cloudConfirmEvents[0].pauseId,
      action: "approve_cloud"
    });
    const turn1 = await turn1Promise;
    expect(turn1.assistantEvent.text).toBe("Cloud answer.");

    // Turn 2 in the SAME session should NOT prompt again under once_per_session
    const turn2 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: stdSess.session.id,
      text: "Second cloud turn in same session"
    });
    expect(turn2.assistantEvent.text).toBe("Cloud answer.");
    expect(cloudConfirmEvents).toHaveLength(1);

    // 3. Switch gate to every_turn -> Turn 3 MUST prompt again
    await sendJsonRpc(ws, "_zivatron/config/update", {
      cloudConfirmationGate: "every_turn"
    });
    const turn3Promise = sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: stdSess.session.id,
      text: "Third turn under every_turn gate"
    });
    await new Promise<void>((resolve) => {
      const check = () => {
        if (cloudConfirmEvents.length >= 2) resolve();
        else setTimeout(check, 10);
      };
      check();
    });
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: cloudConfirmEvents[1].pauseId,
      action: "approve_cloud"
    });
    await turn3Promise;

    // 4. Switch gate to auto -> Turn 4 proceeds without prompting
    await sendJsonRpc(ws, "_zivatron/config/update", {
      cloudConfirmationGate: "auto"
    });
    const turn4 = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: stdSess.session.id,
      text: "Fourth turn under auto gate"
    });
    expect(turn4.assistantEvent.text).toBe("Cloud answer.");
    expect(cloudConfirmEvents).toHaveLength(2);
  });

  test("stores node apiKey in host .env via apiKeyEnv, supports medium->large upward spillover, pauses on 0-alt offline large node, rolls back userEvent on cloud cancel, preserves busy/locked telemetry, parses Ollama /api/ps & LM Studio /api/v0/models & Prometheus /metrics", async () => {
    // 1. Mock Ollama (/api/ps) + Prometheus (/metrics) server
    const ollamaSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/ps") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen3:14b-loaded" }] }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "qwen3:14b-loaded", object: "model" },
              { id: "llama3:70b-on-disk-cold", object: "model" }
            ]
          })
        );
        return;
      }
      if (req.method === "GET" && req.url === "/metrics") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("# HELP vllm:gpu_cache_usage_perc KV cache\nvllm:gpu_cache_usage_perc 0.65\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => ollamaSrv.listen(0, "127.0.0.1", () => resolve()));
    const ollamaPort = (ollamaSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => ollamaSrv.close(() => resolve())));

    // 2. Mock LM Studio (/api/v0/models) server
    const lmsSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/v0/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "qwen3-14b-lmstudio", state: "loaded" },
              { id: "qwen3-32b-not-loaded", state: "not-loaded" }
            ]
          })
        );
        return;
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "qwen3-14b-lmstudio" },
              { id: "qwen3-32b-not-loaded" }
            ]
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => lmsSrv.listen(0, "127.0.0.1", () => resolve()));
    const lmsPort = (lmsSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => lmsSrv.close(() => resolve())));

    // 3. Mock Large node for medium->large upward spillover
    const largeNode = await startMockFleetNode({
      models: [{ id: "qwen3-72b" }],
      replyChunks: ["Spilled to Large!"]
    });
    cleanups.push(() => largeNode.close());

    // 4. Mock busy Medium node (gated)
    let releaseMed!: () => void;
    let medStarted!: () => void;
    const medStartedPromise = new Promise<void>((r) => {
      medStarted = r;
    });
    const medSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen3-14b" }] }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          medStarted();
          void new Promise<void>((r) => {
            releaseMed = r;
          }).then(() => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                id: "m1",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
                choices: [{ index: 0, delta: { role: "assistant", content: "Med reply" }, finish_reason: null }]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "m1",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
          });
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => medSrv.listen(0, "127.0.0.1", () => resolve()));
    const medPort = (medSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => medSrv.close(() => resolve())));

    const homeDir = createTempDir("zivatron-slice3-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "med-node",
            name: "Medium Box",
            shortName: "Medium",
            endpoint: `http://127.0.0.1:${medPort}/v1`,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b",
            loadedModels: ["qwen3-14b"],
            contextWindow: 65536,
            maxSlots: 1,
            tier: "medium",
            isCloud: false
          },
          {
            id: "large-node",
            name: "Large Spark",
            shortName: "Large",
            endpoint: largeNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b",
            loadedModels: ["qwen3-72b"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false
          }
        ]
      }),
      "utf8"
    );

    let nowMs = 1_700_000_000_000;
    const server = await startAgentHostServer({
      homeDir,
      accessToken: "slice3-token",
      port: 0,
      slotWaitTimeoutMs: 200,
      clock: {
        now: () => nowMs,
        sleep: async (ms: number) => {
          nowMs += ms;
          await new Promise((r) => setTimeout(r, 5));
        }
      }
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=slice3-token`);
    cleanups.push(() => ws.close());

    // 1. Upserting a cloud node stores apiKey in host .env via apiKeyEnv (not plaintext in nodes.json)
    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      node: {
        id: "cloud-test",
        name: "Cloud Test",
        shortName: "Cloud",
        endpoint: largeNode.baseUrl,
        capabilities: ["llm", "ocr"],
        defaultModel: "gpt-4o",
        loadedModels: ["gpt-4o"],
        contextWindow: 128000,
        maxSlots: 2,
        tier: "large",
        isCloud: true,
        apiKey: "sk-live-cloud-secret-999999"
      }
    });

    const rawNodesJson = fs.readFileSync(path.join(homeDir, "nodes.json"), "utf8");
    expect(rawNodesJson).not.toContain("sk-live-cloud-secret-999999");
    expect(rawNodesJson).toContain("apiKeyEnv");
    const rawDotEnv = fs.readFileSync(path.join(homeDir, ".env"), "utf8");
    expect(rawDotEnv).toContain("sk-live-cloud-secret-999999");

    // 2. Ollama /api/ps & LM Studio /api/v0/models loaded-only detection
    const ollamaDetect = await sendJsonRpc<{ reachable: boolean; loadedModels: string[] }>(
      ws,
      "_zivatron/nodes/detect",
      { endpoint: `http://127.0.0.1:${ollamaPort}/v1` }
    );
    expect(ollamaDetect.reachable).toBe(true);
    expect(ollamaDetect.loadedModels).toEqual(["qwen3:14b-loaded"]);

    const lmsDetect = await sendJsonRpc<{ reachable: boolean; loadedModels: string[] }>(
      ws,
      "_zivatron/nodes/detect",
      { endpoint: `http://127.0.0.1:${lmsPort}/v1` }
    );
    expect(lmsDetect.reachable).toBe(true);
    expect(lmsDetect.loadedModels).toEqual(["qwen3-14b-lmstudio"]);

    // 3. Prometheus /metrics scraping on poll
    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      node: {
        id: "ollama-metrics",
        name: "Ollama Metrics",
        shortName: "Ollama",
        endpoint: `http://127.0.0.1:${ollamaPort}/v1`,
        capabilities: ["llm"],
        defaultModel: "qwen3:14b-loaded",
        loadedModels: ["qwen3:14b-loaded"],
        contextWindow: 32768,
        maxSlots: 2,
        tier: "medium",
        isCloud: false
      }
    });
    const polled = await sendJsonRpc<{
      telemetry: { nodes: Array<{ nodeId: string; kvCacheHitPct: number | null }> };
    }>(ws, "_zivatron/nodes/poll", {});
    const ollamaTel = polled.telemetry.nodes.find((n) => n.nodeId === "ollama-metrics");
    expect(ollamaTel?.kvCacheHitPct).toBe(65);

    // 4. Medium -> Large upward spillover & "busy" status when maxSlots saturated
    const sMed1 = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      nodeId: "med-node"
    });
    const sMed2 = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      nodeId: "med-node"
    });

    const pMed1 = sendJsonRpc(ws, "session/prompt", {
      sessionId: sMed1.session.id,
      text: "Hold medium slot"
    });
    await medStartedPromise;

    const busySnap = await sendJsonRpc<{
      telemetry: { nodes: Array<{ nodeId: string; status: string }> };
    }>(ws, "_zivatron/telemetry/get", {});
    expect(busySnap.telemetry.nodes.find((n) => n.nodeId === "med-node")?.status).toBe("busy");

    const pMed2 = await sendJsonRpc<{ assistantEvent: { nodeId: string; text: string } }>(
      ws,
      "session/prompt",
      { sessionId: sMed2.session.id, text: "Spill medium upward to large" }
    );
    expect(pMed2.assistantEvent.nodeId).toBe("large-node");
    expect(pMed2.assistantEvent.text).toBe("Spilled to Large!");

    releaseMed();
    await pMed1;

    // 5. Cloud Cancel rollback leaves ZERO orphan user messages in session_events / FTS5
    const cloudPauseIds: string[] = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "cloud_confirmation_required"
      ) {
        cloudPauseIds.push(msg.params.update.pauseId);
        void sendJsonRpc(ws, "_zivatron/turn/resolve", {
          pauseId: msg.params.update.pauseId,
          action: "deny_cloud"
        });
      }
    });
    const sCloud = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "cloud-test"
    });
    const cancelRes = await sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: sCloud.session.id,
      text: "Cancelled unique_orphan_sentinel_xyz"
    });
    expect(cancelRes.stopReason).toBe("cancelled");
    const loadedCloud = await sendJsonRpc<{ events: unknown[]; allEvents: unknown[] }>(
      ws,
      "session/load",
      { sessionId: sCloud.session.id }
    );
    expect(loadedCloud.events).toHaveLength(0);
    expect(loadedCloud.allEvents).toHaveLength(0);
    const ftsOrphan = await sendJsonRpc<{ results: unknown[] }>(ws, "_zivatron/search/fts", {
      query: "unique_orphan_sentinel_xyz"
    });
    expect(ftsOrphan.results).toHaveLength(0);

    // 6. Local-Only workspace preserves "locked" status on cloud node across live telemetry updates
    await sendJsonRpc(ws, "_zivatron/workspace/update", { id: "default", localOnly: true });
    const postRes = await fetch(`${server.httpUrl}/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer slice3-token" },
      body: JSON.stringify({ nodeId: "large-node", gpuPct: 55 })
    });
    const postJson = (await postRes.json()) as {
      telemetry: { nodes: Array<{ nodeId: string; status: string }> };
    };
    expect(postJson.telemetry.nodes.find((n) => n.nodeId === "cloud-test")?.status).toBe("locked");

    // 7. Standalone Node Telemetry Agent posts real host RAM/disk metrics to POST /telemetry
    const agentRes = await sendTelemetryOnce({
      serverUrl: server.httpUrl,
      token: "slice3-token",
      nodeId: "large-node"
    });
    expect(agentRes.ok).toBe(true);
    expect(agentRes.status).toBe(200);
    const afterAgent = await sendJsonRpc<{
      telemetry: { nodes: Array<{ nodeId: string; hostMetrics?: { ramTotalGb?: number } }> };
    }>(ws, "_zivatron/telemetry/get", {});
    expect(
      afterAgent.telemetry.nodes.find((n) => n.nodeId === "large-node")?.hostMetrics?.ramTotalGb
    ).toBeGreaterThan(0);
  });

  test("emits failover_pause_required even when 0 alternatives exist for an offline large node", async () => {
    const homeDir = createTempDir("zivatron-slice3-0alt-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "only-large-offline",
            name: "Only Large Offline",
            shortName: "Large",
            endpoint: "http://127.0.0.1:59997/v1",
            capabilities: ["llm"],
            defaultModel: "qwen3-72b",
            loadedModels: ["qwen3-72b"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "zero-alt-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=zero-alt-token`);
    cleanups.push(() => ws.close());

    const pauses: Array<{ pauseId: string; alternatives: unknown[] }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "failover_pause_required"
      ) {
        pauses.push(msg.params.update);
        void sendJsonRpc(ws, "_zivatron/turn/resolve", {
          pauseId: msg.params.update.pauseId,
          action: "hold"
        });
      }
    });

    const { session } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      nodeId: "only-large-offline"
    });
    const res = await sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: session.id,
      text: "Try offline large node with zero alternatives"
    });
    expect(res.stopReason).toBe("held");
    expect(pauses).toHaveLength(1);
    expect(pauses[0].alternatives).toEqual([]);
  });

  test("detects tensorfold /api/v0/models without state field, parses LM Studio VLM vision + context length, probes full URLs/ports, syncs swapped models on poll & upsert, survives deleted defaultNodeId, and streams thinking_delta", async () => {
    // 1. Mock TensorFold / DGX Spark server: returns HTTP 200 on BOTH /api/v0/models and /v1/models WITHOUT LM Studio `state` field, and streams reasoning_content before content
    const tensorfoldSrv = http.createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/api/v0/models" || req.url === "/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "Qwen3.8-Flash-Next",
                object: "model",
                created: 1798414961,
                owned_by: "tensorfold"
              }
            ]
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const bodyChunks: Buffer[] = [];
        req.on("data", (c: Buffer) => bodyChunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as { model: string };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "tf-1",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", reasoning_content: "Thinking through greeting..." },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "tf-1",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: { content: `Hello from ${parsed.model}!` },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "tf-1",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 40,
                completion_tokens: 12,
                total_tokens: 52,
                prompt_tokens_details: { cached_tokens: 20 }
              }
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
    await new Promise<void>((resolve) => tensorfoldSrv.listen(0, "127.0.0.1", () => resolve()));
    const tfPort = (tensorfoldSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => tensorfoldSrv.close(() => resolve())));

    // 2. Mock LM Studio server whose loaded model swaps from inkling-2-mini -> qwen/qwen4-35b-a3b (type: "vlm", loaded_context_length: 512000)
    let activeLmsModel = "thinkingmachines/inkling-2-mini";
    const lmsSwapSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/v0/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: activeLmsModel,
                object: "model",
                type: "vlm",
                state: "loaded",
                max_context_length: 1048576,
                loaded_context_length: 512000
              },
              {
                id: "text-embedding-nomic-embed-text-v1.5",
                object: "model",
                type: "embeddings",
                state: "not-loaded",
                max_context_length: 2048
              }
            ]
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const bodyChunks: Buffer[] = [];
        req.on("data", (c: Buffer) => bodyChunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as { model: string };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "lms-1",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [{ index: 0, delta: { role: "assistant", content: `Served by ${parsed.model}` }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "lms-1",
              object: "chat.completion.chunk",
              created: 1,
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
    await new Promise<void>((resolve) => lmsSwapSrv.listen(0, "127.0.0.1", () => resolve()));
    const lmsSwapPort = (lmsSwapSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => lmsSwapSrv.close(() => resolve())));

    const homeDir = createTempDir("zivatron-real-rig-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "real-rig-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=real-rig-token`);
    cleanups.push(() => ws.close());

    // A. Detect TensorFold /api/v0/models without `state` field -> finds Qwen3.8-Flash-Next!
    const tfDetected = await sendJsonRpc<{
      reachable: boolean;
      loadedModels: string[];
    }>(ws, "_zivatron/nodes/detect", {
      endpoint: `http://127.0.0.1:${tfPort}/v1`
    });
    expect(tfDetected.reachable).toBe(true);
    expect(tfDetected.loadedModels).toEqual(["Qwen3.8-Flash-Next"]);

    // B. Probe with a full URL (`http://127.0.0.1:<port>/v1`) directly in `hosts` -> finds endpoint!
    const urlProbed = await sendJsonRpc<{
      discovered: Array<{ endpoint: string; loadedModels: string[] }>;
    }>(ws, "_zivatron/nodes/probe", {
      hosts: [`http://127.0.0.1:${tfPort}/v1`]
    });
    expect(urlProbed.discovered).toHaveLength(1);
    expect(urlProbed.discovered[0].loadedModels).toEqual(["Qwen3.8-Flash-Next"]);

    // C. Detect LM Studio VLM -> surfaces vision capability & loaded_context_length (512000)
    const lmsDetected = await sendJsonRpc<{
      reachable: boolean;
      loadedModels: string[];
      detectedCapabilities?: string[];
      detectedContextWindow?: number;
    }>(ws, "_zivatron/nodes/detect", {
      endpoint: `http://127.0.0.1:${lmsSwapPort}/v1`
    });
    expect(lmsDetected.reachable).toBe(true);
    expect(lmsDetected.loadedModels).toEqual(["thinkingmachines/inkling-2-mini"]);
    expect(lmsDetected.detectedCapabilities).toContain("vision");
    expect(lmsDetected.detectedContextWindow).toBe(512000);

    // D. Upsert LM Studio + TensorFold nodes, delete old default `local-primary` & `workstation-lmstudio`
    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      node: {
        id: "local-lmstudio-1234",
        name: "Local · LM Studio",
        shortName: "LM Studio",
        endpoint: `http://127.0.0.1:${lmsSwapPort}/v1`,
        capabilities: ["llm", "vision"],
        defaultModel: "thinkingmachines/inkling-2-mini",
        loadedModels: ["thinkingmachines/inkling-2-mini"],
        contextWindow: 512000,
        maxSlots: 2,
        tier: "medium",
        isCloud: false
      }
    });
    await sendJsonRpc(ws, "_zivatron/nodes/delete", { nodeId: "local-primary" });
    await sendJsonRpc(ws, "_zivatron/nodes/delete", { nodeId: "workstation-lmstudio" });

    // Config defaultNodeId auto-healed away from deleted `local-primary`, AND passing stale `nodeId: "local-primary"` falls back gracefully instead of throwing!
    const stateAfterDelete = await sendJsonRpc<{
      state: { config: { defaultNodeId: string } };
    }>(ws, "_zivatron/state", {});
    expect(stateAfterDelete.state.config.defaultNodeId).toBe("local-lmstudio-1234");

    const { session: staleSess } = await sendJsonRpc<{ session: { id: string; nodeId: string } }>(
      ws,
      "session/new",
      { workspaceId: "default", nodeId: "local-primary" }
    );
    expect(staleSess.nodeId).toBe("local-lmstudio-1234");

    // E. Swap model in LM Studio to qwen/qwen4-35b-a3b -> pollFleetModels syncs BOTH telemetry AND nodes.json defaultModel, and existing session uses the newly loaded model!
    activeLmsModel = "qwen/qwen4-35b-a3b";
    const pollAfterSwap = await sendJsonRpc<{
      nodes: Array<{ id: string; defaultModel: string; loadedModels: string[] }>;
      telemetry: { nodes: Array<{ nodeId: string; loadedModels: string[] }> };
    }>(ws, "_zivatron/nodes/poll", {});
    const updatedLmsNode = pollAfterSwap.nodes.find((n) => n.id === "local-lmstudio-1234");
    const updatedLmsTel = pollAfterSwap.telemetry.nodes.find((n) => n.nodeId === "local-lmstudio-1234");
    expect(updatedLmsNode?.defaultModel).toBe("qwen/qwen4-35b-a3b");
    expect(updatedLmsTel?.loadedModels).toEqual(["qwen/qwen4-35b-a3b"]);

    const swapTurn = await sendJsonRpc<{ assistantEvent: { text: string; modelId: string } }>(
      ws,
      "session/prompt",
      { sessionId: staleSess.id, text: "Hi after model swap", nodeId: "local-primary" }
    );
    expect(swapTurn.assistantEvent.modelId).toBe("qwen/qwen4-35b-a3b");
    expect(swapTurn.assistantEvent.text).toBe("Served by qwen/qwen4-35b-a3b");

    // F. Upserting a node immediately updates telemetry.nodes loadedModels too, and streaming reasoning_content emits agent_thinking_chunk
    const upsertedTf = await sendJsonRpc<{
      telemetry: { nodes: Array<{ nodeId: string; loadedModels: string[] }> };
    }>(ws, "_zivatron/nodes/upsert", {
      node: {
        id: "one-brain-cell",
        name: "DGX Spark · TensorFold",
        shortName: "DGX Spark",
        endpoint: `http://127.0.0.1:${tfPort}/v1`,
        capabilities: ["llm"],
        defaultModel: "Qwen3.8-Flash-Next",
        loadedModels: ["Qwen3.8-Flash-Next"],
        contextWindow: 131072,
        maxSlots: 2,
        tier: "large",
        isCloud: false
      }
    });
    expect(
      upsertedTf.telemetry.nodes.find((n) => n.nodeId === "one-brain-cell")?.loadedModels
    ).toEqual(["Qwen3.8-Flash-Next"]);

    const thinkingChunks: string[] = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "agent_thinking_chunk"
      ) {
        thinkingChunks.push(msg.params.update.text);
      }
    });

    const { session: tfSess } = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      nodeId: "one-brain-cell"
    });
    const tfTurn = await sendJsonRpc<{ assistantEvent: { text: string } }>(ws, "session/prompt", {
      sessionId: tfSess.id,
      text: "Hello TensorFold"
    });
    expect(tfTurn.assistantEvent.text).toBe("Hello from Qwen3.8-Flash-Next!");
    expect(thinkingChunks.join("")).toContain("Thinking through greeting...");
  });
});
