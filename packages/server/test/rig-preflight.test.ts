import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { runServerCli } from "../src/cli.js";
import { sendTelemetryOnce, startAgentHostServer } from "../src/index.js";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class AcpTestClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: JsonRpcResponse) => void; reject: (e: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as JsonRpcResponse;
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        entry.resolve(msg);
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

describe("Ticket 20 Seam 1 — Rig Preflight Diagnostic (ACP & CLI)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("probes DGX Spark (TensorRT-LLM), LM Studio (/api/v0/models), Managed JEV Sidecar, and Whisper STT node over ACP, reporting loaded-only residency, streaming usage cache fields, Prometheus /metrics, STT transcription, and Node Telemetry Agent status with graceful fallbacks", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-preflight-s1-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // 1. Simulated DGX Spark (:8080 style TensorRT-LLM):
    // - Standard OpenAI /v1/models (no LM Studio /api/v0/models)
    // - Streaming /v1/chat/completions returning basic usage WITHOUT prompt_tokens_details (tests fallback to Prometheus)
    // - Exposes Prometheus /metrics with trtllm_kv_cache_hit_rate and vllm:generation_tokens_per_second
    const dgxRequests: Array<{ method: string; url: string; body?: string }> = [];
    const dgxServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : undefined;
        dgxRequests.push({ method: req.method ?? "GET", url, body });

        if (req.method === "GET" && url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              object: "list",
              data: [{ id: "qwen3-72b-nvfp4", object: "model" }]
            })
          );
          return;
        }
        if (req.method === "POST" && url === "/v1/chat/completions") {
          const parsed = JSON.parse(body ?? "{}") as { model: string };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl-dgx-1",
              object: "chat.completion.chunk",
              model: parsed.model,
              choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl-dgx-1",
              object: "chat.completion.chunk",
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 16, completion_tokens: 1, total_tokens: 17 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        if (req.method === "GET" && url === "/metrics") {
          res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
          res.end(
            [
              "# HELP trtllm_kv_cache_hit_rate TensorRT-LLM KV cache hit ratio",
              "trtllm_kv_cache_hit_rate 0.84",
              "vllm:generation_tokens_per_second 62.5"
            ].join("\n")
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => dgxServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => dgxServer.close(() => resolve())));
    const dgxPort = (dgxServer.address() as AddressInfo).port;

    // 2. Simulated Workstation LM Studio (127.0.0.1:1234 style):
    // - /api/v0/models with 1 loaded model + 1 unloaded cold model (must NOT load the cold model!)
    // - Streaming /v1/chat/completions with usage.prompt_tokens_details.cached_tokens
    // - /metrics returns 404 (standard LM Studio behavior -> graceful fallback)
    const lmsModelsRequested: string[] = [];
    const lmsServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : undefined;
        if (req.method === "GET" && url === "/api/v0/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              object: "list",
              data: [
                {
                  id: "qwen3-14b-instruct",
                  state: "loaded",
                  type: "llm",
                  quantization: "Q4_K_M",
                  loaded_context_length: 65536
                },
                {
                  id: "llama-3.3-70b-cold-on-disk",
                  state: "not-loaded",
                  type: "llm"
                }
              ]
            })
          );
          return;
        }
        if (req.method === "POST" && url === "/v1/chat/completions") {
          const parsed = JSON.parse(body ?? "{}") as { model: string };
          lmsModelsRequested.push(parsed.model);
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl-lms-1",
              object: "chat.completion.chunk",
              model: parsed.model,
              choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl-lms-1",
              object: "chat.completion.chunk",
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 24,
                completion_tokens: 1,
                total_tokens: 25,
                prompt_tokens_details: { cached_tokens: 18 }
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
    await new Promise<void>((resolve) => lmsServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => lmsServer.close(() => resolve())));
    const lmsPort = (lmsServer.address() as AddressInfo).port;

    // 3. Simulated Whisper STT Server:
    // - /v1/models lists faster-whisper-medium
    // - /v1/audio/transcriptions accepts multipart WAV probe
    let sttProbeReceived = false;
    const sttServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "GET" && url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              object: "list",
              data: [{ id: "faster-whisper-medium", loaded: true }]
            })
          );
          return;
        }
        if (req.method === "POST" && url === "/v1/audio/transcriptions") {
          const rawBuf = Buffer.concat(chunks);
          if (rawBuf.includes(Buffer.from("RIFF")) && rawBuf.includes(Buffer.from("WAVE"))) {
            sttProbeReceived = true;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ text: "" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => sttServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => sttServer.close(() => resolve())));
    const sttPort = (sttServer.address() as AddressInfo).port;

    // Configure nodes.json with DGX Spark, LM Studio, Whisper STT, and one offline node
    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "dgx-spark",
              name: "DGX Spark · TensorRT-LLM",
              shortName: "DGX Spark",
              endpoint: `http://127.0.0.1:${dgxPort}/v1`,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b-nvfp4",
              loadedModels: ["qwen3-72b-nvfp4"],
              contextWindow: 131072,
              maxSlots: 4,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "workstation-lmstudio",
              name: "Workstation · LM Studio",
              shortName: "LM Studio",
              endpoint: `http://127.0.0.1:${lmsPort}/v1`,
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
              id: "local-whisper-stt",
              name: "Local Whisper STT",
              shortName: "Whisper",
              endpoint: `http://127.0.0.1:${sttPort}/v1`,
              capabilities: ["stt"],
              defaultModel: "faster-whisper-medium",
              loadedModels: ["faster-whisper-medium"],
              contextWindow: 4096,
              maxSlots: 2,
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
      accessToken: "preflight-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    // Push Node Telemetry Agent Layer-2 metrics ONLY for dgx-spark (LM Studio tests Layer-1 graceful fallback)
    const telemetryPush = await sendTelemetryOnce({
      serverUrl: server.httpUrl,
      token: "preflight-token",
      nodeId: "dgx-spark"
    });
    expect(telemetryPush.ok).toBe(true);

    const client = await AcpTestClient.connect(server.wsUrl, "preflight-token");
    cleanups.push(() => client.close());

    const rpcRes = await client.call("_zivatron/preflight/run", {});
    expect(rpcRes.error).toBeUndefined();

    const report = rpcRes.result?.report as {
      overallStatus: "pass" | "ready_with_fallbacks" | "action_needed";
      summary: string;
      sttSummary: { status: string; detail: string; fallbackDetail?: string };
      telemetryAgentSummary: {
        status: string;
        connectedNodeIds: string[];
        detail: string;
        launchCommandExample: string;
      };
      nodes: Array<{
        nodeId: string;
        nodeName: string;
        endpoint: string;
        modelsCheck: {
          status: string;
          source: string;
          loadedModels: string[];
          detail: string;
          fallbackDetail?: string;
        };
        streamingUsageCheck: {
          status: string;
          detectedCacheFields: string[];
          detail: string;
          fallbackDetail?: string;
        };
        prometheusCheck: {
          status: string;
          detectedMetrics: string[];
          detail: string;
          fallbackDetail?: string;
        };
        sttCheck: {
          status: string;
          detail: string;
          fallbackDetail?: string;
        };
        telemetryAgentCheck: {
          status: string;
          detail: string;
          fallbackDetail?: string;
        };
      }>;
    };

    expect(["pass", "ready_with_fallbacks"]).toContain(report.overallStatus);
    expect(report.nodes).toHaveLength(3);

    // Verify DGX Spark diagnostics
    const dgx = report.nodes.find((n) => n.nodeId === "dgx-spark")!;
    expect(dgx.modelsCheck.status).toBe("pass");
    expect(dgx.modelsCheck.source).toBe("openai_v1");
    expect(dgx.modelsCheck.loadedModels).toEqual(["qwen3-72b-nvfp4"]);
    expect(dgx.streamingUsageCheck.status).toBe("fallback");
    expect(dgx.streamingUsageCheck.fallbackDetail).toMatch(/Prometheus|Environment Monitor/i);
    expect(dgx.prometheusCheck.status).toBe("pass");
    expect(dgx.prometheusCheck.detectedMetrics).toEqual(
      expect.arrayContaining(["trtllm_kv_cache_hit_rate", "vllm:generation_tokens_per_second"])
    );
    expect(dgx.telemetryAgentCheck.status).toBe("pass");

    // Verify LM Studio diagnostics (loaded-only residency + streaming prompt_tokens_details.cached_tokens + /metrics fallback)
    const lms = report.nodes.find((n) => n.nodeId === "workstation-lmstudio")!;
    expect(lms.modelsCheck.status).toBe("pass");
    expect(lms.modelsCheck.source).toBe("lmstudio_v0");
    expect(lms.modelsCheck.loadedModels).toEqual(["qwen3-14b-instruct"]);
    expect(lmsModelsRequested).toEqual(["qwen3-14b-instruct"]);
    expect(lms.streamingUsageCheck.status).toBe("pass");
    expect(lms.streamingUsageCheck.detectedCacheFields).toContain(
      "usage.prompt_tokens_details.cached_tokens"
    );
    expect(lms.prometheusCheck.status).toBe("fallback");
    expect(lms.prometheusCheck.fallbackDetail).toMatch(/streaming usage|Layer-1/i);
    expect(lms.telemetryAgentCheck.status).toBe("fallback");
    expect(lms.telemetryAgentCheck.fallbackDetail).toMatch(/zivatron-telemetry-agent/i);

    // Verify Whisper STT diagnostics
    expect(sttProbeReceived).toBe(true);
    const stt = report.nodes.find((n) => n.nodeId === "local-whisper-stt")!;
    expect(stt.sttCheck.status).toBe("pass");
    expect(report.sttSummary.status).toBe("pass");
    expect(report.telemetryAgentSummary.connectedNodeIds).toEqual(["dgx-spark"]);
  });

  test("runs one-command CLI Rig Preflight (`zivatron-server preflight` and `--json`) and reports actionable failure when a configured local node is offline", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-preflight-cli-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // One reachable strict server rejecting stream_options (tests automatic retry fallback) + one unreachable server
    let sawStreamOptions = false;
    let retriedWithoutStreamOptions = false;
    const strictTrtServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "{}";
        if (req.method === "GET" && url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "trtllm-qwen-32b" }] }));
          return;
        }
        if (req.method === "POST" && url === "/v1/chat/completions") {
          const parsed = JSON.parse(body) as { stream_options?: unknown };
          if (parsed.stream_options) {
            sawStreamOptions = true;
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "Extra inputs are not permitted: stream_options" }));
            return;
          }
          retriedWithoutStreamOptions = true;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl-strict",
              choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }]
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
    await new Promise<void>((resolve) => strictTrtServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => strictTrtServer.close(() => resolve())));
    const strictPort = (strictTrtServer.address() as AddressInfo).port;

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "dgx-strict",
              name: "DGX Spark Strict TRT-LLM",
              shortName: "DGX Strict",
              endpoint: `http://127.0.0.1:${strictPort}/v1`,
              capabilities: ["llm"],
              defaultModel: "trtllm-qwen-32b",
              loadedModels: ["trtllm-qwen-32b"],
              contextWindow: 131072,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "offline-lmstudio",
              name: "Offline Workstation LM Studio",
              shortName: "LM Studio",
              endpoint: "http://127.0.0.1:19/v1",
              capabilities: ["llm"],
              defaultModel: "qwen3-14b",
              loadedModels: ["qwen3-14b"],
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

    const humanLines: string[] = [];
    const humanExit = await runServerCli(["preflight", "--home", homeDir, "--timeout", "600"], {
      log: (line) => humanLines.push(line)
    });
    expect(sawStreamOptions).toBe(true);
    expect(retriedWithoutStreamOptions).toBe(true);
    expect(humanExit.exitCode).toBe(1); // action_needed because offline-lmstudio is unreachable
    const humanOutput = humanLines.join("\n");
    expect(humanOutput).toMatch(/Rig Preflight Diagnostic/i);
    expect(humanOutput).toMatch(/DGX Spark Strict TRT-LLM/);
    expect(humanOutput).toMatch(/Offline Workstation LM Studio/);
    expect(humanOutput).toMatch(/STT Transcription/i);
    expect(humanOutput).toMatch(/Node Telemetry Agent/i);

    const jsonLines: string[] = [];
    await runServerCli(["preflight", "--home", homeDir, "--timeout", "600", "--json"], {
      log: (line) => jsonLines.push(line)
    });
    const parsedJson = JSON.parse(jsonLines.join("\n")) as {
      overallStatus: string;
      nodes: Array<{ nodeId: string; modelsCheck: { status: string }; streamingUsageCheck: { status: string } }>;
    };
    expect(parsedJson.overallStatus).toBe("action_needed");
    const strictNode = parsedJson.nodes.find((n) => n.nodeId === "dgx-strict")!;
    expect(strictNode.modelsCheck.status).toBe("pass");
    expect(strictNode.streamingUsageCheck.status).toBe("fallback");
    const offlineNode = parsedJson.nodes.find((n) => n.nodeId === "offline-lmstudio")!;
    expect(offlineNode.modelsCheck.status).toBe("fail");
  });
});
