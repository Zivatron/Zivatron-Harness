import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import WebSocket from "ws";
import type { SidecarProcessAdapter } from "@zivatron/core";
import { runServerCli } from "../src/cli.js";
import { sendTelemetryOnce, startAgentHostServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function connectAcp(wsUrl: string, token: string) {
  const ws = new WebSocket(`${wsUrl}/acp?token=${encodeURIComponent(token)}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  let nextId = 1;
  const pending = new Map<number, (v: JsonRpcResponse) => void>();
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as JsonRpcResponse;
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const resolve = pending.get(msg.id)!;
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  return {
    call(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    },
    close() {
      ws.close();
    }
  };
}

describe("Ticket 20 Two-Axis Code Review Fixes (Seam 1 Regression Suite)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("C1 + C4: CLI server mints random token (never hardcoded zivatron-local-dev), CLI preflight queries live running Agent Host without spawning duplicate sidecars or wiping nodes.json (preserving Node Telemetry Agent metrics), and sleeping on_demand sidecars do not fail preflight", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ziv-t20-c1-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Primary local LLM server
    const primarySrv = http.createServer((req, res) => {
      const url = req.url ?? "/";
      req.resume();
      req.on("end", () => {
        if (req.method === "GET" && url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "qwen3-14b-instruct" }] }));
          return;
        }
        if (req.method === "POST" && url === "/v1/chat/completions") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "c1-1",
              choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 16,
                completion_tokens: 1,
                total_tokens: 17,
                prompt_tokens_details: { cached_tokens: 12 }
              }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => primarySrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => primarySrv.close(() => resolve())));
    const primaryPort = (primarySrv.address() as AddressInfo).port;

    // Create installed on_demand JEV sidecar files on disk
    const sidecarDir = path.join(homeDir, "sidecars", "jev_router");
    fs.mkdirSync(sidecarDir, { recursive: true });
    fs.writeFileSync(path.join(sidecarDir, "llama-server.exe"), "stub", "utf8");
    fs.writeFileSync(path.join(sidecarDir, "llama-server"), "stub", "utf8");
    fs.writeFileSync(path.join(sidecarDir, "h2o-lightning-4b-Q4_K_M.gguf"), "stub", "utf8");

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
          jevRouterResidency: "on_demand",
          managedSidecars: {
            jev_router: {
              kind: "jev_router",
              enabled: true,
              installed: true,
              nodeId: "managed-jev-router",
              name: "Built-in Decision Model Sidecar",
              shortName: "Decision Sidecar",
              port: 19,
              modelId: "h2o-lightning-4b-Q4_K_M",
              residency: "on_demand",
              capabilities: ["llm"],
              contextWindow: 16384,
              binaryPath: path.join(
                sidecarDir,
                process.platform === "win32" ? "llama-server.exe" : "llama-server"
              ),
              modelPath: path.join(sidecarDir, "h2o-lightning-4b-Q4_K_M.gguf")
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "local-primary",
              name: "Local Primary Node",
              shortName: "Primary",
              endpoint: `http://127.0.0.1:${primaryPort}/v1`,
              capabilities: ["llm"],
              defaultModel: "qwen3-14b-instruct",
              loadedModels: ["qwen3-14b-instruct"],
              contextWindow: 65536,
              maxSlots: 2,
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

    let spawnCount = 0;
    const sidecarAdapter: SidecarProcessAdapter = {
      spawn() {
        spawnCount += 1;
        const exitCbs: Array<(code: number | null) => void> = [];
        return {
          pid: 70000 + spawnCount,
          kill() {
            for (const cb of exitCbs) cb(0);
          },
          onExit(cb) {
            exitCbs.push(cb);
          }
        };
      }
    };

    // Start Agent Host omitting accessToken -> must mint random token, NEVER "zivatron-local-dev"
    const prevEnvToken = process.env.ZIVATRON_TOKEN;
    delete process.env.ZIVATRON_TOKEN;
    cleanups.push(() => {
      if (prevEnvToken !== undefined) process.env.ZIVATRON_TOKEN = prevEnvToken;
    });

    const server = await startAgentHostServer({
      homeDir,
      host: "0.0.0.0",
      port: 0,
      pollOnStartup: false,
      sidecarProcessAdapter: sidecarAdapter
    });
    cleanups.push(() => server.close());

    expect(server.accessToken).not.toBe("zivatron-local-dev");
    expect(server.accessToken.length).toBeGreaterThanOrEqual(32);

    // Push live Layer-2 Node Telemetry Agent metrics to the running server
    const pushRes = await sendTelemetryOnce({
      serverUrl: `http://127.0.0.1:${server.port}`,
      token: server.accessToken,
      nodeId: "local-primary"
    });
    expect(pushRes.ok).toBe(true);

    // Run CLI `preflight` against the same `homeDir` while server is online:
    // 1. Must query the live server via `.agent-host-runtime.json`
    // 2. Must NOT spawn duplicate sidecars or delete `managed-jev-router` from `nodes.json`
    // 3. Must see the connected Node Telemetry Agent AND handle the sleeping `on_demand` sidecar cleanly!
    // 4. Launch command hint must NOT advertise `http://0.0.0.0:...`!
    const cliJsonLines: string[] = [];
    const cliRes = await runServerCli(["preflight", "--home", homeDir, "--json"], {
      log: (line) => cliJsonLines.push(line)
    });
    expect(cliRes.exitCode).toBe(0);
    expect(spawnCount).toBe(0);

    const report = JSON.parse(cliJsonLines.join("\n")) as {
      overallStatus: string;
      telemetryAgentSummary: { connectedNodeIds: string[]; launchCommandExample: string };
      nodes: Array<{ nodeId: string; modelsCheck: { status: string } }>;
    };
    expect(["pass", "ready_with_fallbacks"]).toContain(report.overallStatus);
    expect(report.telemetryAgentSummary.connectedNodeIds).toEqual(["local-primary"]);
    expect(report.telemetryAgentSummary.launchCommandExample).not.toContain("0.0.0.0");

    const onDemandNode = report.nodes.find((n) => n.nodeId === "managed-jev-router")!;
    expect(onDemandNode).toBeDefined();
    expect(onDemandNode.modelsCheck.status).toBe("fallback");

    // Verify `managed-jev-router` is STILL intact in `nodes.json` on disk!
    const nodesOnDisk = JSON.parse(fs.readFileSync(path.join(homeDir, "nodes.json"), "utf8")) as {
      nodes: Array<{ id: string }>;
    };
    expect(nodesOnDisk.nodes.some((n) => n.id === "managed-jev-router")).toBe(true);

    // Also verify standalone GET /telemetry-agent.mjs is served for zero-install remote LAN execution
    const scriptRes = await fetch(`http://127.0.0.1:${server.port}/telemetry-agent.mjs`);
    expect(scriptRes.ok).toBe(true);
    const scriptBody = await scriptRes.text();
    expect(scriptBody).toContain("collectHostTelemetryMetrics");
  });

  test("C2 + C3: strict TensorRT-LLM rejecting stream_options succeeds on real chat turns while preserving Prometheus kvCacheHitPct (including spaced labels & vLLM prefix counters), and llama-server timings.cache_n updates live KV cache %", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ziv-t20-c2c3-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // 1. Strict TensorRT-LLM server:
    // - Rejects `stream_options` with HTTP 400 on /v1/chat/completions
    // - Exposes Prometheus /metrics with spaces inside label values + vLLM counter pairs
    let rejectedStreamOptionsOnce = false;
    const strictTrtSrv = http.createServer((req, res) => {
      const url = req.url ?? "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET" && url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "qwen3-72b-trt" }] }));
          return;
        }
        if (req.method === "GET" && url === "/metrics") {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(
            [
              'trtllm_kv_cache_hit_rate{model_name="Qwen3 72B NVFP4"} 0.88',
              'vllm:generation_tokens_per_second{model_name="Qwen3 72B NVFP4"} 74.2'
            ].join("\n")
          );
          return;
        }
        if (req.method === "POST" && url === "/v1/chat/completions") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model: string;
            stream_options?: unknown;
          };
          if (body.stream_options) {
            rejectedStreamOptionsOnce = true;
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Unknown field: stream_options" } }));
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "trt-1",
              object: "chat.completion.chunk",
              model: body.model,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "Hello from strict TensorRT-LLM!" },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "trt-1",
              object: "chat.completion.chunk",
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              // Basic usage WITHOUT prompt_tokens_details -> must NOT overwrite Prometheus 88% with 0%!
              usage: { prompt_tokens: 32, completion_tokens: 6, total_tokens: 38 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => strictTrtSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => strictTrtSrv.close(() => resolve())));
    const trtPort = (strictTrtSrv.address() as AddressInfo).port;

    // 2. llama-server returning `timings.cache_n` + `timings.prompt_n` without `prompt_tokens_details`
    const llamaSrv = http.createServer((req, res) => {
      const url = req.url ?? "/";
      req.resume();
      req.on("end", () => {
        if (req.method === "GET" && url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "qwen3-8b-gguf" }] }));
          return;
        }
        if (req.method === "POST" && url === "/v1/chat/completions") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "llama-1",
              object: "chat.completion.chunk",
              model: "qwen3-8b-gguf",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "Hello from llama-server!" },
                  finish_reason: "stop"
                }
              ],
              timings: { cache_n: 75, prompt_n: 25, predicted_n: 5 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => llamaSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => llamaSrv.close(() => resolve())));
    const llamaPort = (llamaSrv.address() as AddressInfo).port;

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "dgx-trt",
              name: "DGX Spark TensorRT-LLM",
              shortName: "DGX",
              endpoint: `http://127.0.0.1:${trtPort}/v1`,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b-trt",
              loadedModels: ["qwen3-72b-trt"],
              contextWindow: 131072,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "llama-box",
              name: "Llama.cpp Box",
              shortName: "Llama",
              endpoint: `http://127.0.0.1:${llamaPort}/v1`,
              capabilities: ["llm"],
              defaultModel: "qwen3-8b-gguf",
              loadedModels: ["qwen3-8b-gguf"],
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

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "c2c3-token",
      port: 0,
      pollOnStartup: true
    });
    cleanups.push(() => server.close());

    const client = await connectAcp(server.wsUrl, "c2c3-token");
    cleanups.push(() => client.close());

    // Poll fleet so Prometheus 88% KV cache hit rate is scraped (despite space in model_name="Qwen3 72B NVFP4")
    const pollRes = await client.call("_zivatron/nodes/poll");
    const initialTrtTel = (
      pollRes.result?.telemetry as { nodes: Array<{ nodeId: string; kvCacheHitPct: number | null }> }
    ).nodes.find((n) => n.nodeId === "dgx-trt")!;
    expect(initialTrtTel.kvCacheHitPct).toBe(88);

    // Run real chat turn on strict TensorRT-LLM node (seedMode: "manual")
    const s1 = await client.call("session/new", {
      seedMode: "manual",
      nodeId: "dgx-trt",
      modelId: "qwen3-72b-trt"
    });
    const sessionId1 = String(s1.result?.sessionId);
    const prompt1 = await client.call("session/prompt", {
      sessionId: sessionId1,
      text: "Ping strict TensorRT-LLM",
      seedMode: "manual",
      nodeId: "dgx-trt",
      modelId: "qwen3-72b-trt"
    });
    expect(prompt1.error).toBeUndefined();
    expect(rejectedStreamOptionsOnce).toBe(true);
    expect((prompt1.result?.assistantEvent as { text: string }).text).toContain(
      "Hello from strict TensorRT-LLM!"
    );

    // Prometheus 88% kvCacheHitPct must NOT have been overwritten with 0%!
    const afterTrtTel = (
      (await client.call("_zivatron/telemetry/get")).result?.telemetry as {
        nodes: Array<{ nodeId: string; kvCacheHitPct: number | null }>;
      }
    ).nodes.find((n) => n.nodeId === "dgx-trt")!;
    expect(afterTrtTel.kvCacheHitPct).toBe(88);

    // Run real chat turn on llama-server node -> `timings.cache_n` (75 / (75+25) = 75%) updates kvCacheHitPct!
    const s2 = await client.call("session/new", {
      seedMode: "manual",
      nodeId: "llama-box",
      modelId: "qwen3-8b-gguf"
    });
    const sessionId2 = String(s2.result?.sessionId);
    const prompt2 = await client.call("session/prompt", {
      sessionId: sessionId2,
      text: "Ping llama-server",
      seedMode: "manual",
      nodeId: "llama-box",
      modelId: "qwen3-8b-gguf"
    });
    expect(prompt2.error).toBeUndefined();
    const afterLlamaTel = (
      (await client.call("_zivatron/telemetry/get")).result?.telemetry as {
        nodes: Array<{ nodeId: string; kvCacheHitPct: number | null }>;
      }
    ).nodes.find((n) => n.nodeId === "llama-box")!;
    expect(afterLlamaTel.kvCacheHitPct).toBe(75);
  });

  test("C5 + C6 + C7: LM Studio co-resident embeddings+LLM picks LLM for streaming probe, STT server without /v1/models or /health still passes /inference preflight, and symlinked zivatron-telemetry-agent executes cleanly", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ziv-t20-c567-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // C5: LM Studio with `nomic-embed-text-v1.5` at index 0 and `qwen3-14b-instruct` at index 1
    const lmsSrv = http.createServer((req, res) => {
      const url = req.url ?? "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET" && url === "/api/v0/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              data: [
                { id: "nomic-embed-text-v1.5", state: "loaded", type: "embeddings" },
                { id: "qwen3-14b-instruct", state: "loaded", type: "llm" }
              ]
            })
          );
          return;
        }
        if (req.method === "POST" && url === "/v1/chat/completions") {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
          if (parsed.model.includes("embed")) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "Cannot run chat completions on embedding model" }));
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "lms-c5",
              choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 10,
                completion_tokens: 1,
                total_tokens: 11,
                prompt_tokens_details: { cached_tokens: 8 }
              }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => lmsSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => lmsSrv.close(() => resolve())));
    const lmsPort = (lmsSrv.address() as AddressInfo).port;

    // C6: whisper.cpp server returning 404 on BOTH /v1/models AND /health, serving ONLY POST /inference!
    const whisperCppSrv = http.createServer((req, res) => {
      const url = req.url ?? "/";
      req.resume();
      req.on("end", () => {
        if (req.method === "POST" && url === "/inference") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ text: "" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => whisperCppSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => whisperCppSrv.close(() => resolve())));
    const whisperPort = (whisperCppSrv.address() as AddressInfo).port;

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "lms-dual",
              name: "LM Studio Dual Models",
              shortName: "LM Studio",
              endpoint: `http://127.0.0.1:${lmsPort}/v1`,
              capabilities: ["llm", "embeddings"],
              defaultModel: "qwen3-14b-instruct",
              loadedModels: ["qwen3-14b-instruct"],
              contextWindow: 65536,
              maxSlots: 2,
              tier: "medium",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "whisper-cpp-raw",
              name: "Whisper.cpp Raw Inference",
              shortName: "Whisper",
              endpoint: `http://127.0.0.1:${whisperPort}/v1`,
              capabilities: ["stt"],
              defaultModel: "ggml-base.en",
              loadedModels: ["ggml-base.en"],
              contextWindow: 4096,
              maxSlots: 1,
              tier: "small",
              isCloud: false,
              selectableAsPrimary: false
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "c567-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    // C7: Execute `dist/telemetry-agent.js` via a non-.js symlink (or extensionless bin file inside packages/server if Windows blocks unprivileged symlinks)
    const builtTelemetryScript = path.resolve(__dirname, "../dist/telemetry-agent.js");
    const serverPkgDir = path.resolve(__dirname, "..");
    const binAliasPath = path.join(serverPkgDir, `zivatron-telemetry-agent-test-${process.pid}`);
    cleanups.push(() => {
      try {
        if (fs.existsSync(binAliasPath)) fs.unlinkSync(binAliasPath);
      } catch {
        // ignore cleanup
      }
    });
    try {
      fs.symlinkSync(builtTelemetryScript, binAliasPath);
    } catch {
      fs.copyFileSync(builtTelemetryScript, binAliasPath);
    }
    const subExitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          binAliasPath,
          "--server",
          server.httpUrl,
          "--token",
          "c567-token",
          "--node",
          "lms-dual",
          "--once"
        ],
        { stdio: "ignore" }
      );
      child.once("error", reject);
      child.once("exit", (code) => resolve(code));
    });
    expect(subExitCode).toBe(0);

    const client = await connectAcp(server.wsUrl, "c567-token");
    cleanups.push(() => client.close());

    const preflightRes = await client.call("_zivatron/preflight/run", {});
    const report = preflightRes.result?.report as {
      overallStatus: string;
      sttSummary: { status: string };
      telemetryAgentSummary: { connectedNodeIds: string[] };
      nodes: Array<{
        nodeId: string;
        streamingUsageCheck: { status: string; probedModelId?: string };
        sttCheck: { status: string };
      }>;
    };

    expect(["pass", "ready_with_fallbacks"]).toContain(report.overallStatus);
    const lmsNode = report.nodes.find((n) => n.nodeId === "lms-dual")!;
    expect(lmsNode.streamingUsageCheck.status).toBe("pass");
    expect(lmsNode.streamingUsageCheck.probedModelId).toBe("qwen3-14b-instruct");

    const sttNode = report.nodes.find((n) => n.nodeId === "whisper-cpp-raw")!;
    expect(sttNode.sttCheck.status).toBe("pass");
    expect(report.sttSummary.status).toBe("pass");
    expect(report.telemetryAgentSummary.connectedNodeIds).toEqual(["lms-dual"]);
  });
});
