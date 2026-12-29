import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startAgentHostServer } from "../src/index.js";
import type { SidecarProcessAdapter } from "@zivatron/core";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class AcpTestClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: JsonRpcResponse) => void; reject: (e: Error) => void }>();
  readonly notifications: Array<{ method: string; params: Record<string, unknown> }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as JsonRpcResponse & {
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        entry.resolve(msg);
      } else if (msg.method) {
        this.notifications.push({ method: msg.method, params: msg.params ?? {} });
      }
    });
  }

  static async connect(wsUrl: string, token: string): Promise<AcpTestClient> {
    const ws = new WebSocket(`${wsUrl}/acp?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new AcpTestClient(ws);
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

function createFakeSidecarAdapter() {
  let nextPid = 41000;
  const spawned: Array<{
    kind: string;
    command: string;
    args: string[];
    cwd: string;
    port: number;
    modelId: string;
    pid: number;
    killed: boolean;
  }> = [];

  const adapter: SidecarProcessAdapter = {
    spawn(input) {
      const pid = nextPid++;
      const record = { ...input, pid, killed: false };
      spawned.push(record);
      const exitListeners: Array<(code: number | null) => void> = [];
      return {
        pid,
        kill() {
          if (!record.killed) {
            record.killed = true;
            for (const cb of exitListeners) cb(0);
          }
        },
        onExit(cb) {
          exitListeners.push(cb);
        }
      };
    }
  };

  return { adapter, spawned };
}

describe("Seam 1: Voice (STT/TTS), First-Run Onboarding, Managed Sidecars & Wave 3 Follow-Ups", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("auto-boots enabled JEV Router (always_warm) and STT Managed Sidecars on server start, registers them with selectableAsPrimary=false in nodes.json & Environment Monitor, skips overridden sidecars, and shuts down cleanly", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-sidecar-s1-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Pre-configure enabled JEV Router + STT sidecars in config.json
    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-agent-host",
          toolApprovalPolicy: "balanced",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "local-primary",
          defaultWorkspaceId: "default",
          onboardingCompleted: true,
          managedSidecars: {
            jev_router: {
              kind: "jev_router",
              enabled: true,
              nodeId: "managed-jev-router",
              name: "Built-in JEV Sidecar · 3B",
              shortName: "JEV Sidecar",
              port: 11435,
              modelId: "qwen3-4b-jev-q4",
              residency: "always_warm",
              capabilities: ["llm"],
              contextWindow: 16384
            },
            stt: {
              kind: "stt",
              enabled: true,
              nodeId: "managed-stt-whisper",
              name: "Built-in Whisper Sidecar · STT",
              shortName: "Whisper STT",
              port: 11436,
              modelId: "whisper-medium-en",
              capabilities: ["stt"],
              contextWindow: 4096
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const fakeProc = createFakeSidecarAdapter();

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "sidecar-token-1",
      port: 0,
      pollOnStartup: false,
      sidecarProcessAdapter: fakeProc.adapter
    });
    let closed = false;
    cleanups.push(async () => {
      if (!closed) {
        closed = true;
        await server.close();
      }
    });

    const client = await AcpTestClient.connect(server.wsUrl, "sidecar-token-1");
    cleanups.push(() => client.close());

    // 1. Both sidecars should have booted automatically on startup
    expect(fakeProc.spawned).toHaveLength(2);
    expect(fakeProc.spawned.map((s) => s.kind).sort()).toEqual(["jev_router", "stt"]);
    expect(fakeProc.spawned.every((s) => s.cwd.includes("sidecars"))).toBe(true);

    // 2. Initialize returns sidecar runtime statuses, registered nodes with selectableAsPrimary: false, and Environment Monitor entries
    const initRes = await client.call("initialize");
    const state = initRes.result?.state as {
      nodes: Array<{ id: string; selectableAsPrimary?: boolean; capabilities: string[] }>;
      telemetry: { nodes: Array<{ nodeId: string }> };
      sidecars: Array<{ kind: string; status: string; residency: string; port: number; pid: number | null }>;
    };

    expect(state.sidecars).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "jev_router",
          status: "running",
          residency: "always_warm",
          port: 11435
        }),
        expect.objectContaining({
          kind: "stt",
          status: "running",
          port: 11436
        })
      ])
    );

    const jevNode = state.nodes.find((n) => n.id === "managed-jev-router");
    const sttNode = state.nodes.find((n) => n.id === "managed-stt-whisper");
    expect(jevNode).toBeDefined();
    expect(jevNode?.selectableAsPrimary).toBe(false);
    expect(sttNode).toBeDefined();
    expect(sttNode?.selectableAsPrimary).toBe(false);
    expect(sttNode?.capabilities).toContain("stt");

    // Both appear in Environment Monitor telemetry snapshot
    expect(state.telemetry.nodes.map((t) => t.nodeId)).toEqual(
      expect.arrayContaining(["managed-jev-router", "managed-stt-whisper"])
    );

    // Verify nodes.json on disk also has selectableAsPrimary: false
    const diskNodes = JSON.parse(fs.readFileSync(path.join(homeDir, "nodes.json"), "utf8")) as {
      nodes: Array<{ id: string; selectableAsPrimary?: boolean }>;
    };
    expect(diskNodes.nodes.find((n) => n.id === "managed-jev-router")?.selectableAsPrimary).toBe(false);
    expect(diskNodes.nodes.find((n) => n.id === "managed-stt-whisper")?.selectableAsPrimary).toBe(false);

    // 3. Restarting a sidecar via ACP kills the old process and spawns a fresh one
    const restartRes = await client.call("_zivatron/sidecars/restart", { kind: "jev_router" });
    expect((restartRes.result?.sidecar as { status: string }).status).toBe("running");
    expect(fakeProc.spawned).toHaveLength(3);
    expect(fakeProc.spawned[0].killed).toBe(true);

    // 4. Closing the server terminates all remaining sidecar processes cleanly
    closed = true;
    await server.close();
    expect(fakeProc.spawned.every((s) => s.killed)).toBe(true);

    // 5. Overriding jevRouterNodeId skips spawning the JEV sidecar on startup
    const overrideHome = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-sidecar-ov-"));
    cleanups.push(() => fs.rmSync(overrideHome, { recursive: true, force: true }));
    fs.writeFileSync(
      path.join(overrideHome, "config.json"),
      JSON.stringify({
        hostName: "zivatron-agent-host",
        toolApprovalPolicy: "balanced",
        cloudConfirmationGate: "once_per_session",
        defaultNodeId: "local-primary",
        defaultWorkspaceId: "default",
        jevRouterNodeId: "external-router-node",
        managedSidecars: {
          jev_router: {
            kind: "jev_router",
            enabled: true,
            nodeId: "managed-jev-router",
            name: "Built-in JEV Sidecar · 3B",
            shortName: "JEV Sidecar",
            port: 11435,
            modelId: "qwen3-4b-jev-q4",
            residency: "always_warm",
            capabilities: ["llm"]
          }
        }
      }),
      "utf8"
    );
    const fakeProc2 = createFakeSidecarAdapter();
    const server2 = await startAgentHostServer({
      homeDir: overrideHome,
      accessToken: "sidecar-token-2",
      port: 0,
      pollOnStartup: false,
      sidecarProcessAdapter: fakeProc2.adapter
    });
    cleanups.push(() => server2.close());
    expect(fakeProc2.spawned).toHaveLength(0);
    expect(server2.engine.getSidecars().find((s) => s.kind === "jev_router")).toMatchObject({
      status: "overridden",
      overriddenByNodeId: "external-router-node"
    });
  });

  test("first-run onboarding probes localhost/LAN for LLM and STT endpoints, writes owner/org/timezone into ENVIRONMENT.md, skips redundant STT sidecar when existing STT endpoint is selected, and provisions JEV sidecar", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-onboard-s2-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Stubbed fetch simulating an existing local LLM on :1234 and an existing Whisper STT server on :9000
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "http://127.0.0.1:1234/v1/models") {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen3-14b-instruct", loaded: true }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "http://127.0.0.1:9000/v1/models") {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [{ id: "faster-whisper-medium", loaded: true }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      throw new Error("ECONNREFUSED");
    };

    const fakeProc = createFakeSidecarAdapter();
    const server = await startAgentHostServer({
      homeDir,
      accessToken: "onboard-token",
      port: 0,
      pollOnStartup: false,
      fetchImpl,
      sidecarProcessAdapter: fakeProc.adapter
    });
    cleanups.push(() => server.close());

    const client = await AcpTestClient.connect(server.wsUrl, "onboard-token");
    cleanups.push(() => client.close());

    // 1. Fresh install reports onboarding.completed === false
    const initRes = await client.call("initialize");
    const initState = initRes.result?.state as {
      onboarding: { completed: boolean; identity: { ownerName: string; organizationName: string; timezone: string } };
    };
    expect(initState.onboarding.completed).toBe(false);

    // 2. Probing localhost/LAN detects both LLM (:1234) and STT (:9000) endpoints
    const probeRes = await client.call("_zivatron/nodes/probe", {
      hosts: ["127.0.0.1"],
      ports: [1234, 9000]
    });
    const discovered = probeRes.result?.discovered as Array<{
      endpoint: string;
      capabilities: string[];
      loadedModels: string[];
    }>;
    expect(discovered).toHaveLength(2);
    expect(discovered.find((d) => d.endpoint === "http://127.0.0.1:1234/v1")?.capabilities).toContain("llm");
    expect(discovered.find((d) => d.endpoint === "http://127.0.0.1:9000/v1")?.capabilities).toContain("stt");

    // 3. Complete onboarding: write ENVIRONMENT.md identity, use existing STT endpoint (skipping STT sidecar), and provision JEV sidecar
    const completeRes = await client.call("_zivatron/onboarding/complete", {
      ownerName: "Simon Carter",
      organizationName: "Northwind Advisory LLC",
      timezone: "America/Chicago",
      selectedSttEndpoint: "http://127.0.0.1:9000/v1",
      selectedSttModel: "faster-whisper-medium",
      provisionJevSidecar: true,
      provisionSttSidecar: true
    });
    expect(completeRes.error).toBeUndefined();
    const onboardingResult = completeRes.result?.onboarding as {
      completed: boolean;
      identity: { ownerName: string; organizationName: string; timezone: string };
    };
    expect(onboardingResult.completed).toBe(true);
    expect(onboardingResult.identity).toEqual({
      ownerName: "Simon Carter",
      organizationName: "Northwind Advisory LLC",
      timezone: "America/Chicago"
    });

    // Verify ENVIRONMENT.md was updated cleanly with owner/org/timezone
    const envMd = fs.readFileSync(path.join(homeDir, "ENVIRONMENT.md"), "utf8");
    expect(envMd).toContain("Simon Carter");
    expect(envMd).toContain("Northwind Advisory LLC");
    expect(envMd).toContain("America/Chicago");

    // Verify JEV sidecar was provisioned & started, while redundant STT sidecar was SKIPPED in favor of existing STT server
    expect(fakeProc.spawned.map((s) => s.kind)).toEqual(["jev_router"]);
    const nodes = completeRes.result?.nodes as Array<{ id: string; endpoint: string; capabilities: string[] }>;
    expect(nodes.some((n) => n.endpoint === "http://127.0.0.1:9000/v1" && n.capabilities.includes("stt"))).toBe(true);
  });

  test("Auto-Seed routes complexity='small' tasks to the lightest available primary tier (medium in a medium+large fleet rather than staying stuck on large), and multi-step tool-loop prose blocks separate cleanly with \\n\\n", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-tier-prose-s3-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let routerCall = 0;
    const routerServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-4b-router", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          routerCall += 1;
          const decision =
            routerCall === 1
              ? // Router classifies simple letter as 'small' (even naively suggesting large-dgx) -> harness must map to lightest primary tier ('medium')!
                {
                  workspaceId: "default",
                  operatingMode: "default",
                  nodeId: "large-dgx",
                  modelId: "qwen3-72b-fp8",
                  complexity: "small",
                  skillIds: [],
                  memoryIds: [],
                  reason: "Simple thank-you letter"
                }
              : {
                  workspaceId: "default",
                  operatingMode: "default",
                  nodeId: "large-dgx",
                  modelId: "qwen3-72b-fp8",
                  complexity: "large",
                  skillIds: [],
                  memoryIds: [],
                  reason: "Complex architecture audit"
                };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `r-${routerCall}`,
              object: "chat.completion",
              created: 1,
              model: "qwen3-4b-router",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: JSON.stringify(decision) },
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
    await new Promise<void>((resolve) => routerServer.listen(0, "127.0.0.1", () => resolve()));
    const routerPort = (routerServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => routerServer.close(() => resolve())));

    let mediumHits = 0;
    const mediumServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-14b-med", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          mediumHits += 1;
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (mediumHits === 1) {
            // Step 0: emit prose + read tool call
            res.write(
              `data: ${JSON.stringify({
                id: "m-1",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b-med",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      content: "Checking the workspace note first.",
                      tool_calls: [
                        {
                          index: 0,
                          id: "call-read-1",
                          type: "function",
                          function: {
                            name: "read",
                            arguments: JSON.stringify({ path: "note.txt" })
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
                id: "m-1",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b-med",
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
          } else {
            // Step 1: emit follow-up prose without leading newline -> must be separated by \n\n!
            res.write(
              `data: ${JSON.stringify({
                id: "m-2",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b-med",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "Here is your thank-you letter." },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "m-2",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b-med",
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
    await new Promise<void>((resolve) => mediumServer.listen(0, "127.0.0.1", () => resolve()));
    const mediumPort = (mediumServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => mediumServer.close(() => resolve())));

    let largeHits = 0;
    const largeServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-72b-fp8", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          largeHits += 1;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "l-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen3-72b-fp8",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "Deep audit complete on large node." },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "l-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen3-72b-fp8",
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
    await new Promise<void>((resolve) => largeServer.listen(0, "127.0.0.1", () => resolve()));
    const largePort = (largeServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => largeServer.close(() => resolve())));

    fs.mkdirSync(path.join(homeDir, "workspaces", "default"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, "workspaces", "default", "note.txt"), "Client: Acme Co", "utf8");
    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify({
        hostName: "zivatron-agent-host",
        toolApprovalPolicy: "balanced",
        cloudConfirmationGate: "once_per_session",
        defaultNodeId: "large-dgx",
        defaultWorkspaceId: "default",
        onboardingCompleted: true
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-sidecar",
            name: "Built-in JEV Sidecar",
            shortName: "JEV",
            endpoint: `http://127.0.0.1:${routerPort}/v1`,
            capabilities: ["llm"],
            defaultModel: "qwen3-4b-router",
            loadedModels: ["qwen3-4b-router"],
            contextWindow: 16384,
            maxSlots: 4,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          },
          {
            id: "medium-ws",
            name: "Workstation · 14B",
            shortName: "Workstation",
            endpoint: `http://127.0.0.1:${mediumPort}/v1`,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b-med",
            loadedModels: ["qwen3-14b-med"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "large-dgx",
            name: "DGX Spark · 72B",
            shortName: "DGX Spark",
            endpoint: `http://127.0.0.1:${largePort}/v1`,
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
      accessToken: "tier-prose-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const client = await AcpTestClient.connect(server.wsUrl, "tier-prose-token");
    cleanups.push(() => client.close());

    // 1. Small task in a medium + large primary fleet routes to 'medium-ws' (NOT stuck on 'large-dgx')
    const s1 = await client.call("session/new", { seedMode: "auto" });
    const session1Id = String(s1.result?.sessionId);
    const p1 = await client.call("session/prompt", {
      sessionId: session1Id,
      text: "Write a brief thank-you letter using note.txt"
    });
    expect(p1.error).toBeUndefined();
    const s1After = p1.result?.session as { nodeId: string; modelId: string; complexity: string };
    expect(s1After.nodeId).toBe("medium-ws");
    expect(s1After.modelId).toBe("qwen3-14b-med");
    expect(mediumHits).toBe(2);
    expect(largeHits).toBe(0);

    // Verify multi-step tool-loop prose blocks are separated by \n\n both in persisted assistantEvent and streamed chunks
    const assistantEv = p1.result?.assistantEvent as { text: string };
    expect(assistantEv.text).toBe("Checking the workspace note first.\n\nHere is your thank-you letter.");

    const streamedChunks = client.notifications
      .filter(
        (n) =>
          n.method === "session/update" &&
          n.params.sessionId === session1Id &&
          (n.params.update as { sessionUpdate?: string })?.sessionUpdate === "agent_message_chunk"
      )
      .map((n) => (n.params.update as { text: string }).text)
      .join("");
    expect(streamedChunks).toBe("Checking the workspace note first.\n\nHere is your thank-you letter.");

    // 2. Large task still routes to 'large-dgx'
    const s2 = await client.call("session/new", { seedMode: "auto" });
    const p2 = await client.call("session/prompt", {
      sessionId: String(s2.result?.sessionId),
      text: "Perform a full multi-module distributed architecture audit"
    });
    expect((p2.result?.session as { nodeId: string }).nodeId).toBe("large-dgx");
    expect(largeHits).toBe(1);
  });

  test("transcribes voice dictation via configured STT Hardware Node (/v1/audio/transcriptions), returns clear configuration hint from speak tool when no TTS node exists, and synthesizes + serves inline TTS audio clips when a TTS node is configured", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-voice-s4-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // 1. Mock LLM that invokes the built-in `speak` tool on step 0, then replies on step 1
    let llmStep = 0;
    const llmToolResults: string[] = [];
    const llmServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-14b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages: Array<{ role: string; content: string }>;
          };
          for (const m of parsed.messages) {
            if (m.role === "tool" && typeof m.content === "string") {
              llmToolResults.push(m.content);
            }
          }
          llmStep += 1;
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (llmStep % 2 === 1) {
            res.write(
              `data: ${JSON.stringify({
                id: `v-${llmStep}`,
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      content: "Speaking your summary now.",
                      tool_calls: [
                        {
                          index: 0,
                          id: `call-speak-${llmStep}`,
                          type: "function",
                          function: {
                            name: "speak",
                            arguments: JSON.stringify({
                              text: "Good morning! Revenue is up twelve percent.",
                              voice: "nova"
                            })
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
                id: `v-${llmStep}`,
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
              })}\n\n`
            );
          } else {
            res.write(
              `data: ${JSON.stringify({
                id: `v-${llmStep}`,
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "Done." },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: `v-${llmStep}`,
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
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
    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", () => resolve()));
    const llmPort = (llmServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => llmServer.close(() => resolve())));

    // 2. Stubbed fetch for STT (/v1/audio/transcriptions) & TTS (/v1/audio/speech)
    const fakeMp3Bytes = Buffer.from("ID3-FAKE-MP3-AUDIO-PAYLOAD");
    let sttCalled = false;
    let ttsRequestBody: Record<string, unknown> | null = null;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "http://127.0.0.1:9000/v1/audio/transcriptions") {
        sttCalled = true;
        return new Response(JSON.stringify({ text: "Draft a quick invoice reminder for Acme." }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (url === "http://127.0.0.1:9005/v1/audio/speech") {
        ttsRequestBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(fakeMp3Bytes, {
          status: 200,
          headers: { "content-type": "audio/mpeg" }
        });
      }
      return fetch(input, init);
    };

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify({
        hostName: "zivatron-agent-host",
        toolApprovalPolicy: "balanced",
        cloudConfirmationGate: "once_per_session",
        defaultNodeId: "local-llm",
        defaultWorkspaceId: "default",
        onboardingCompleted: true
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "local-llm",
            name: "Workstation LLM",
            shortName: "Workstation",
            endpoint: `http://127.0.0.1:${llmPort}/v1`,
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
            id: "whisper-stt",
            name: "Local Whisper STT",
            shortName: "Whisper",
            endpoint: "http://127.0.0.1:9000/v1",
            capabilities: ["stt"],
            defaultModel: "whisper-medium",
            loadedModels: ["whisper-medium"],
            contextWindow: 4096,
            maxSlots: 2,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "voice-token-4",
      port: 0,
      pollOnStartup: false,
      fetchImpl
    });
    cleanups.push(() => server.close());

    const client = await AcpTestClient.connect(server.wsUrl, "voice-token-4");
    cleanups.push(() => client.close());

    // A. STT transcription over ACP
    const sttRes = await client.call("_zivatron/voice/transcribe", {
      audioBase64: Buffer.from("FAKE-WEBM-AUDIO").toString("base64"),
      mimeType: "audio/webm",
      filename: "dictation.webm"
    });
    expect(sttRes.error).toBeUndefined();
    expect(sttCalled).toBe(true);
    expect(sttRes.result).toMatchObject({
      text: "Draft a quick invoice reminder for Acme.",
      nodeId: "whisper-stt",
      modelId: "whisper-medium"
    });

    // B. Built-in `speak` tool WITHOUT any TTS node registered returns a clear configuration hint
    const s1 = await client.call("session/new", { seedMode: "manual", nodeId: "local-llm" });
    const p1 = await client.call("session/prompt", {
      sessionId: String(s1.result?.sessionId),
      text: "Read my morning briefing aloud"
    });
    expect(p1.error).toBeUndefined();
    expect(llmToolResults.some((t) => /No TTS Hardware Node/i.test(t))).toBe(true);

    // C. Register a TTS Hardware Node, run `speak` again -> synthesizes audio clip, attaches to assistantEvent, and serves over HTTP with auth
    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "kokoro-tts",
        name: "Local Kokoro TTS",
        shortName: "Kokoro",
        endpoint: "http://127.0.0.1:9005/v1",
        capabilities: ["tts"],
        defaultModel: "kokoro-v1",
        loadedModels: ["kokoro-v1"],
        contextWindow: 4096,
        maxSlots: 2,
        tier: "small",
        isCloud: false,
        selectableAsPrimary: false
      }
    });

    const p2 = await client.call("session/prompt", {
      sessionId: String(s1.result?.sessionId),
      text: "Now speak the briefing with Kokoro"
    });
    expect(p2.error).toBeUndefined();
    expect(ttsRequestBody).toMatchObject({
      model: "kokoro-v1",
      input: "Good morning! Revenue is up twelve percent.",
      voice: "nova"
    });

    const assistantEv = p2.result?.assistantEvent as {
      audioClips?: Array<{ id: string; url: string; mimeType: string; text: string }>;
    };
    expect(assistantEv.audioClips).toHaveLength(1);
    const clip = assistantEv.audioClips![0];
    expect(clip.mimeType).toBe("audio/mpeg");
    expect(clip.url).toMatch(/^\/audio\//);

    // Unauthenticated fetch to /audio/:filename is rejected with 401
    const unauthRes = await fetch(`${server.httpUrl}${clip.url}`);
    expect(unauthRes.status).toBe(401);

    // Authenticated fetch returns the exact synthesized audio bytes
    const authRes = await fetch(`${server.httpUrl}${clip.url}?token=voice-token-4`);
    expect(authRes.status).toBe(200);
    expect(authRes.headers.get("content-type")).toBe("audio/mpeg");
    const fetchedBytes = Buffer.from(await authRes.arrayBuffer());
    expect(fetchedBytes.equals(fakeMp3Bytes)).toBe(true);
  });
});
