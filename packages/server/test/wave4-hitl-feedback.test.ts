import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startAgentHostServer } from "../src/index.js";
import {
  createDefaultSidecarInstaller,
  DEFAULT_JEV_MODEL_DOWNLOAD,
  DEFAULT_STT_MODEL_DOWNLOAD,
  JEV_DECISION_MODEL_PRESETS,
  type ClockAdapter,
  type SidecarInstallerAdapter,
  type SidecarProcessAdapter
} from "@zivatron/core";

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

function createFakeSidecarProcessAdapter() {
  let nextPid = 61000;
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

function createControllableClock(initialMs: number): ClockAdapter & {
  set(ms: number): void;
} {
  let current = initialMs;
  return {
    now: () => current,
    async sleep(ms: number) {
      current += ms;
    },
    set(ms: number) {
      current = ms;
    }
  };
}

describe("Seam 1: Wave 4 HITL Feedback — Sidecar Installer/Uninstaller, Whisper /inference Fallback, Multimodal Attachments & Cron Fallback Node", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("Item 1: downloads & extracts real sidecar binary + weights via createDefaultSidecarInstaller, broadcasts live progress, spawns whisper-server / llama-server with expected flags, falls back to /inference for whisper.cpp STT, and uninstalls cleanly", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-hitl-sidecar-s1-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Disable default JEV sidecar startup so we test explicit install -> running -> uninstall
    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify({
        hostName: "zivatron-agent-host",
        toolApprovalPolicy: "balanced",
        cloudConfirmationGate: "once_per_session",
        defaultNodeId: "local-primary",
        defaultWorkspaceId: "default",
        onboardingCompleted: true,
        managedSidecars: {
          jev_router: {
            kind: "jev_router",
            enabled: false,
            nodeId: "managed-jev-router",
            name: "Built-in JEV Sidecar · 2B–4B",
            shortName: "JEV Sidecar",
            port: 11435,
            modelId: DEFAULT_JEV_MODEL_DOWNLOAD.modelId,
            residency: "always_warm",
            capabilities: ["llm"],
            contextWindow: 8192
          },
          stt: {
            kind: "stt",
            enabled: false,
            nodeId: "managed-stt-whisper",
            name: "Built-in Whisper Sidecar · STT",
            shortName: "Whisper STT",
            port: 11436,
            modelId: DEFAULT_STT_MODEL_DOWNLOAD.modelId,
            capabilities: ["stt"],
            contextWindow: 4096
          }
        }
      }),
      "utf8"
    );

    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);

      // GitHub Releases metadata for ggml-org/whisper.cpp & ggml-org/llama.cpp
      if (url.includes("api.github.com/repos/ggml-org/whisper.cpp/releases/latest")) {
        return new Response(
          JSON.stringify({
            tag_name: "v1.7.6",
            assets: [
              {
                name: "whisper-bin-x64.zip",
                browser_download_url: "https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-bin-x64.zip"
              },
              {
                name: "whisper-macos-arm64.zip",
                browser_download_url: "https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-macos-arm64.zip"
              },
              {
                name: "whisper-ubuntu-x64.zip",
                browser_download_url: "https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-ubuntu-x64.zip"
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (url.includes("api.github.com/repos/ggml-org/llama.cpp/releases/latest")) {
        return new Response(
          JSON.stringify({
            tag_name: "b5092",
            assets: [
              {
                name: "llama-b5092-bin-win-cpu-x64.zip",
                browser_download_url: "https://github.com/ggml-org/llama.cpp/releases/download/b5092/llama-b5092-bin-win-cpu-x64.zip"
              },
              {
                name: "llama-b5092-bin-macos-arm64.zip",
                browser_download_url: "https://github.com/ggml-org/llama.cpp/releases/download/b5092/llama-b5092-bin-macos-arm64.zip"
              },
              {
                name: "llama-b5092-bin-ubuntu-x64.zip",
                browser_download_url: "https://github.com/ggml-org/llama.cpp/releases/download/b5092/llama-b5092-bin-ubuntu-x64.zip"
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      // Archive binary download
      if (url.endsWith(".zip") || url.endsWith(".tar.gz")) {
        const fakeArchiveBytes = Buffer.from("PK-FAKE-ZIP-ARCHIVE-BYTES-FOR-EXTRACTION");
        return new Response(fakeArchiveBytes, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(fakeArchiveBytes.length)
          }
        });
      }

      // HuggingFace weights download (Whisper ggml-base.en.bin & JEV .gguf)
      if (url.includes("huggingface.co/") && (url.endsWith(".bin") || url.endsWith(".gguf"))) {
        const fakeWeights = Buffer.from("GGUF-OR-GGML-MODEL-WEIGHTS-PAYLOAD-1234567890");
        return new Response(fakeWeights, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(fakeWeights.length)
          }
        });
      }

      // Simulate default whisper.cpp server that 404s on /v1/audio/transcriptions and serves /inference!
      if (url === "http://127.0.0.1:11436/v1/audio/transcriptions") {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "http://127.0.0.1:11436/inference") {
        return new Response(JSON.stringify({ text: "Dictated via whisper.cpp /inference fallback!" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const installer = createDefaultSidecarInstaller({
      fetchImpl,
      extractArchive: async ({ archivePath, destDir, kind }) => {
        expect(fs.existsSync(archivePath)).toBe(true);
        const binName =
          kind === "jev_router"
            ? process.platform === "win32"
              ? "llama-server.exe"
              : "llama-server"
            : process.platform === "win32"
              ? "whisper-server.exe"
              : "whisper-server";
        const nestedDir = path.join(destDir, "Release");
        fs.mkdirSync(nestedDir, { recursive: true });
        fs.writeFileSync(path.join(nestedDir, binName), "FAKE-BINARY-EXECUTABLE", "utf8");
        if (process.platform === "win32") {
          fs.writeFileSync(path.join(nestedDir, "ggml.dll"), "FAKE-DLL", "utf8");
        }
      }
    });

    const fakeProc = createFakeSidecarProcessAdapter();
    const server = await startAgentHostServer({
      homeDir,
      accessToken: "hitl-s1-token",
      port: 0,
      pollOnStartup: false,
      fetchImpl,
      sidecarProcessAdapter: fakeProc.adapter,
      sidecarInstallerAdapter: installer
    });
    cleanups.push(() => server.close());

    const client = await AcpTestClient.connect(server.wsUrl, "hitl-s1-token");
    cleanups.push(() => client.close());

    // 1. Install STT Whisper Sidecar over ACP -> downloads archive + ggml-base.en.bin, extracts binary, broadcasts progress, spawns whisper-server
    const sttInstallRes = await client.call("_zivatron/sidecars/install", { kind: "stt" });
    expect(sttInstallRes.error).toBeUndefined();
    const sttSidecar = sttInstallRes.result?.sidecar as {
      status: string;
      installed: boolean;
      port: number;
    };
    expect(sttSidecar.status).toBe("running");
    expect(sttSidecar.installed).toBe(true);
    expect(sttSidecar.port).toBe(11436);

    // Verify progress notifications were broadcast over WebSocket
    const sidecarUpdates = client.notifications.filter(
      (n) => n.method === "_zivatron/sidecars/updated"
    );
    expect(sidecarUpdates.length).toBeGreaterThanOrEqual(2);
    expect(
      sidecarUpdates.some((n) => {
        const list = (n.params.sidecars as Array<{ kind: string; status: string }>) ?? [];
        return list.some((s) => s.kind === "stt" && s.status === "installing");
      })
    ).toBe(true);

    // Verify whisper binary & ggml-base.en.bin exist in <homeDir>/sidecars/stt/
    const sttDir = path.join(homeDir, "sidecars", "stt");
    expect(fs.existsSync(path.join(sttDir, DEFAULT_STT_MODEL_DOWNLOAD.fileName))).toBe(true);
    const sttSpawn = fakeProc.spawned.find((s) => s.kind === "stt");
    expect(sttSpawn).toBeDefined();
    expect(sttSpawn!.args).toEqual(
      expect.arrayContaining(["--host", "127.0.0.1", "--port", "11436", "-m"])
    );

    // 2. Test STT voice transcription falling back seamlessly from /v1/audio/transcriptions (404) to /inference!
    const transcribeRes = await client.call("_zivatron/voice/transcribe", {
      audioBase64: Buffer.from("RIFF-FAKE-WAV").toString("base64"),
      mimeType: "audio/wav",
      filename: "clip.wav"
    });
    expect(transcribeRes.error).toBeUndefined();
    expect((transcribeRes.result as { text: string }).text).toBe(
      "Dictated via whisper.cpp /inference fallback!"
    );

    // 3. Install JEV Decision Router Sidecar -> defaults to h2o-lightning-4b-Q4_K_M and spawns with server-decision.cpp flags (-c 8192 -b 2048 -ub 2048 -np 1 -fa on -ngl 99)
    expect(DEFAULT_JEV_MODEL_DOWNLOAD.modelId).toBe("h2o-lightning-4b-Q4_K_M");
    expect(JEV_DECISION_MODEL_PRESETS.map((p) => p.modelId)).toEqual([
      "h2o-lightning-4b-Q4_K_M",
      "Kev-0.8B-Q8_0",
      "Clef-Flash-Q4_K_M"
    ]);
    const jevInstallRes = await client.call("_zivatron/sidecars/install", { kind: "jev_router" });
    expect(jevInstallRes.error).toBeUndefined();
    expect((jevInstallRes.result?.sidecar as { status: string }).status).toBe("running");
    const jevDir = path.join(homeDir, "sidecars", "jev_router");
    expect(fs.existsSync(path.join(jevDir, "h2o-lightning-4b-Q4_K_M.gguf"))).toBe(true);
    expect(requestedUrls.some((u) => u === DEFAULT_JEV_MODEL_DOWNLOAD.url)).toBe(true);
    const jevSpawn = fakeProc.spawned.find((s) => s.kind === "jev_router");
    expect(jevSpawn).toBeDefined();
    expect(jevSpawn!.args).toEqual(
      expect.arrayContaining([
        "--host",
        "127.0.0.1",
        "--port",
        "11435",
        "--alias",
        "h2o-lightning-4b-Q4_K_M",
        "-c",
        "8192",
        "-b",
        "2048",
        "-ub",
        "2048",
        "-np",
        "1",
        "-fa",
        "on",
        "-ngl",
        "99"
      ])
    );
    expect(jevSpawn!.args).not.toContain("--jinja");
    expect(jevSpawn!.args).not.toContain("--reasoning-budget");

    // Verify switching preset to Kev-0.8B-Q8_0 downloads ggml-org/Kev-0.8B-GGUF weights and spawns with --alias Kev-0.8B-Q8_0
    const kevInstallRes = await client.call("_zivatron/sidecars/install", {
      kind: "jev_router",
      config: { modelId: "Kev-0.8B-Q8_0" }
    });
    expect(kevInstallRes.error).toBeUndefined();
    expect(
      requestedUrls.some((u) =>
        u.includes("ggml-org/Kev-0.8B-GGUF/resolve/main/Kev-0.8B-Q8_0.gguf")
      )
    ).toBe(true);
    expect(fs.existsSync(path.join(jevDir, "Kev-0.8B-Q8_0.gguf"))).toBe(true);

    // 4. Uninstall both sidecars -> kills processes, deletes <homeDir>/sidecars/<kind>/, sets enabled=false, and removes from nodes.json!
    const uninstStt = await client.call("_zivatron/sidecars/uninstall", { kind: "stt" });
    expect(uninstStt.error).toBeUndefined();
    expect(sttSpawn!.killed).toBe(true);
    expect(fs.existsSync(sttDir)).toBe(false);

    const uninstJev = await client.call("_zivatron/sidecars/uninstall", { kind: "jev_router" });
    expect(uninstJev.error).toBeUndefined();
    expect(jevSpawn!.killed).toBe(true);
    expect(fs.existsSync(jevDir)).toBe(false);

    const diskNodes = JSON.parse(fs.readFileSync(path.join(homeDir, "nodes.json"), "utf8")) as {
      nodes: Array<{ id: string }>;
    };
    expect(diskNodes.nodes.some((n) => n.id === "managed-stt-whisper")).toBe(false);
    expect(diskNodes.nodes.some((n) => n.id === "managed-jev-router")).toBe(false);
  });

  test("Item 3: plumbs multimodal image & text file attachments through session/prompt, persists attachment metadata on user events in SQLite, and forwards image_url + <attached-file> blocks to OpenAI-compatible LLM nodes", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-hitl-attach-s1-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let receivedMessages: Array<{ role: string; content: unknown }> = [];
    const vlmServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen2.5-vl-7b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages: Array<{ role: string; content: unknown }>;
          };
          receivedMessages = parsed.messages;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "vlm-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen2.5-vl-7b",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "I inspected the screenshot and CSV!" },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "vlm-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen2.5-vl-7b",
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
    await new Promise<void>((resolve) => vlmServer.listen(0, "127.0.0.1", () => resolve()));
    const vlmPort = (vlmServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => vlmServer.close(() => resolve())));

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "hitl-attach-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    // Deliberately omit "vision" from capabilities to verify OpenAI-compatible VLM nodes STILL receive image blocks!
    server.engine.upsertNode({
      id: "local-vlm",
      name: "Workstation VLM",
      shortName: "VLM",
      endpoint: `http://127.0.0.1:${vlmPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "qwen2.5-vl-7b",
      loadedModels: ["qwen2.5-vl-7b"],
      contextWindow: 65536,
      maxSlots: 2,
      tier: "medium",
      isCloud: false,
      selectableAsPrimary: true
    });

    const client = await AcpTestClient.connect(server.wsUrl, "hitl-attach-token");
    cleanups.push(() => client.close());

    const newSess = await client.call("session/new", {
      seedMode: "manual",
      nodeId: "local-vlm",
      modelId: "qwen2.5-vl-7b"
    });
    const sessionId = String(newSess.result?.sessionId);

    const pngBase64 = Buffer.from("FAKE-PNG-SCREENSHOT-BYTES").toString("base64");
    const promptRes = await client.call("session/prompt", {
      sessionId,
      text: "", // Empty text allowed when attachments.length > 0!
      seedMode: "manual",
      attachments: [
        {
          id: "att-img-1",
          name: "invoice-screenshot.png",
          mimeType: "image/png",
          kind: "image",
          sizeBytes: 25,
          dataBase64: `data:image/png;base64,${pngBase64}`
        },
        {
          id: "att-txt-1",
          name: "line-items.csv",
          mimeType: "text/csv",
          kind: "text",
          sizeBytes: 28,
          textContent: "item,amount\nWidget,120.00"
        }
      ]
    });
    expect(promptRes.error).toBeUndefined();

    // Verify LLM received BOTH image_url block (without duplicate data: prefix) AND <attached-file> text block
    const userMsg = receivedMessages.find((m) => m.role === "user");
    expect(userMsg).toBeDefined();
    expect(Array.isArray(userMsg!.content)).toBe(true);
    const parts = userMsg!.content as Array<{
      type: string;
      text?: string;
      image_url?: { url: string };
    }>;
    const textPart = parts.find((p) => p.type === "text");
    const imagePart = parts.find((p) => p.type === "image_url");
    expect(textPart?.text).toContain('<attached-file name="line-items.csv">');
    expect(textPart?.text).toContain("Widget,120.00");
    expect(imagePart?.image_url?.url).toBe(`data:image/png;base64,${pngBase64}`);

    // Verify reloading session returns persisted attachments on user event
    const loaded = await client.call("session/load", { sessionId });
    const events = loaded.result?.events as Array<{
      role: string;
      attachments?: Array<{ name: string; kind: string; dataBase64?: string }>;
    }>;
    const persistedUserEv = events.find((e) => e.role === "user");
    expect(persistedUserEv?.attachments).toHaveLength(2);
    expect(persistedUserEv?.attachments?.[0]).toMatchObject({
      name: "invoice-screenshot.png",
      kind: "image",
      dataBase64: pngBase64
    });
  });

  test("Item 5: automatically fails over scheduled crons from an offline/sleeping primary node to fallbackNodeId & fallbackModelId (even across tiers without hanging on a modal), while respecting Local-Only Workspace locks", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-hitl-cron-fb-s1-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const clock = createControllableClock(new Date(2026, 0, 5, 7, 55, 0, 0).getTime());

    let primaryOnline = true;
    let primaryCalls = 0;
    let backupCalls = 0;

    const primaryServer = http.createServer((req, res) => {
      if (!primaryOnline) {
        req.socket.destroy();
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        req.resume();
        req.on("end", () => {
          primaryCalls += 1;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "p-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen3-72b-fp8",
              choices: [
                { index: 0, delta: { role: "assistant", content: "Primary DGX test-fire ok." }, finish_reason: null }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "p-1",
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
    await new Promise<void>((resolve) => primaryServer.listen(0, "127.0.0.1", () => resolve()));
    const primaryPort = (primaryServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => primaryServer.close(() => resolve())));

    const backupServer = http.createServer((req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        req.resume();
        req.on("end", () => {
          backupCalls += 1;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "b-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen3-8b-backup",
              choices: [
                { index: 0, delta: { role: "assistant", content: "Completed cleanly on backup workstation!" }, finish_reason: null }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "b-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen3-8b-backup",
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
    await new Promise<void>((resolve) => backupServer.listen(0, "127.0.0.1", () => resolve()));
    const backupPort = (backupServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => backupServer.close(() => resolve())));

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "hitl-cron-fb-token",
      port: 0,
      clock,
      pollOnStartup: false,
      cronTickIntervalMs: 0
    });
    cleanups.push(() => server.close());

    // Primary is a LARGE tier node; Backup is a SMALL tier node (testing cross-tier automatic cron fallback!)
    server.engine.upsertNode({
      id: "heavy-dgx",
      name: "DGX Spark · 72B",
      shortName: "DGX Spark",
      endpoint: `http://127.0.0.1:${primaryPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "qwen3-72b-fp8",
      loadedModels: ["qwen3-72b-fp8"],
      contextWindow: 131072,
      maxSlots: 2,
      tier: "large",
      isCloud: false,
      selectableAsPrimary: true
    });
    server.engine.upsertNode({
      id: "light-backup",
      name: "Mini PC · 8B",
      shortName: "Mini PC",
      endpoint: `http://127.0.0.1:${backupPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "qwen3-8b-backup",
      loadedModels: ["qwen3-8b-backup"],
      contextWindow: 32768,
      maxSlots: 2,
      tier: "small",
      isCloud: false,
      selectableAsPrimary: true
    });
    server.engine.upsertNode({
      id: "cloud-backup",
      name: "Cloud Backup API",
      shortName: "CloudAPI",
      endpoint: `http://127.0.0.1:${backupPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "gpt-4o-mini",
      loadedModels: ["gpt-4o-mini"],
      contextWindow: 128000,
      maxSlots: 4,
      tier: "large",
      isCloud: true,
      selectableAsPrimary: true
    });

    const client = await AcpTestClient.connect(server.wsUrl, "hitl-cron-fb-token");
    cleanups.push(() => client.close());

    // 1. Create cron with primary = heavy-dgx and fallback = light-backup
    const createRes = await client.call("_zivatron/crons/create", {
      name: "Overnight Inventory Summary",
      scheduleMode: "daily",
      cronExpression: "0 8 * * *",
      workspaceId: "default",
      loadoutMode: "pinned",
      nodeId: "heavy-dgx",
      modelId: "qwen3-72b-fp8",
      fallbackNodeId: "light-backup",
      fallbackModelId: "qwen3-8b-backup",
      prompt: "Summarize overnight inventory."
    });
    expect(createRes.error).toBeUndefined();
    const cron = createRes.result?.cron as {
      id: string;
      fallbackNodeId: string | null;
      fallbackModelId: string | null;
    };
    expect(cron.fallbackNodeId).toBe("light-backup");
    expect(cron.fallbackModelId).toBe("qwen3-8b-backup");

    // Test-Fire while primary DGX is online -> Lock & Activate
    const tfRes = await client.call("_zivatron/crons/test_fire", { cronId: cron.id });
    const tfRun = tfRes.result?.run as { id: string };
    await client.call("_zivatron/crons/lock", { cronId: cron.id, runId: tfRun.id });
    expect(primaryCalls).toBe(1);

    // 2. Simulate heavy-dgx going to sleep/offline right before 08:00 scheduled tick!
    primaryOnline = false;
    clock.set(new Date(2026, 0, 5, 8, 0, 0, 0).getTime());
    const tickRes = await client.call("_zivatron/crons/tick", {});
    expect(tickRes.error).toBeUndefined();

    const triggered = tickRes.result?.triggeredRuns as Array<{
      status: string;
      summary: string;
      sessionId: string;
    }>;
    expect(triggered).toHaveLength(1);
    expect(triggered[0].status).toBe("completed");
    expect(triggered[0].summary).toContain("Completed cleanly on backup workstation!");
    expect(backupCalls).toBe(1);

    // 3. Verify Local-Only Workspace blocks cloud fallbackNodeId!
    server.engine.createWorkspace({ name: "private-vault", localOnly: true });
    primaryOnline = true;
    const privateCronRes = await client.call("_zivatron/crons/create", {
      name: "Private Vault Audit",
      scheduleMode: "daily",
      cronExpression: "0 9 * * *",
      workspaceId: "private-vault",
      loadoutMode: "pinned",
      nodeId: "heavy-dgx",
      modelId: "qwen3-72b-fp8",
      fallbackNodeId: "cloud-backup",
      fallbackModelId: "gpt-4o-mini",
      prompt: "Audit private vault."
    });
    const privateCron = privateCronRes.result?.cron as { id: string };
    const pTf = await client.call("_zivatron/crons/test_fire", { cronId: privateCron.id });
    await client.call("_zivatron/crons/lock", {
      cronId: privateCron.id,
      runId: (pTf.result?.run as { id: string }).id
    });

    // Put primary offline again -> tick at 09:00 -> MUST fail closed rather than leaking Local-Only workspace to cloud-backup!
    primaryOnline = false;
    const prevBackupCalls = backupCalls;
    clock.set(new Date(2026, 0, 5, 9, 0, 0, 0).getTime());
    const privateTick = await client.call("_zivatron/crons/tick", {});
    const privateRuns = privateTick.result?.triggeredRuns as Array<{
      status: string;
      summary: string;
    }>;
    expect(privateRuns).toHaveLength(1);
    expect(privateRuns[0].status).toBe("failed");
    expect(privateRuns[0].summary).toMatch(/Local-Only Workspace/i);
    expect(backupCalls).toBe(prevBackupCalls);
  });

  test("System One /v1/systemone Routing: routes session-start Auto-Seed via single-pass calibrated choice + noul probabilities, enforces 0.65 confidence gate on small complexity, and escalates small sessions via noul >= 0.60 with zero /v1/chat/completions calls", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-systemone-s1-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const systemOneRequests: Array<{
      state: Record<string, unknown>;
      questions: Record<string, { type: string; instructions: string; criteria?: unknown }>;
    }> = [];
    let chatCompletionsHitOnRouter = 0;
    let systemOneCallIdx = 0;

    const systemOneServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "h2o-lightning-4b-Q4_K_M", loaded: true }]
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        chatCompletionsHitOnRouter += 1;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Generative chat completions must NOT be called!" }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/systemone") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            state: Record<string, unknown>;
            questions: Record<string, { type: string; instructions: string; criteria?: unknown }>;
          };
          systemOneRequests.push(body);

          res.writeHead(200, { "content-type": "application/json" });

          // Post-turn warm System One Evolve watcher request
          if ("shouldEvolve" in body.questions) {
            res.end(
              JSON.stringify({
                model: "h2o-lightning-4b-Q4_K_M",
                answers: {
                  shouldEvolve: { type: "noul", noul: 0.25 },
                  suggestedKind: { type: "choice", choice: "memory" },
                  focusCategory: { type: "choice", choice: "business_rule" }
                },
                usage: { input_tokens: 180, output_tokens: 0 }
              })
            );
            return;
          }

          systemOneCallIdx += 1;

          if (systemOneCallIdx === 1) {
            // Call 1: Confident small task (probabilities.small = 0.86 >= 0.65) + noul skill/memory/MCP scoring
            res.end(
              JSON.stringify({
                model: "h2o-lightning-4b-Q4_K_M",
                answers: {
                  complexity: {
                    type: "choice",
                    choice: "small",
                    probabilities: { small: 0.86, medium: 0.11, large: 0.03 },
                    confidence: 0.86
                  },
                  workspaceId: {
                    type: "choice",
                    choice: "ops-ws",
                    probabilities: { default: 0.08, "ops-ws": 0.92 },
                    confidence: 0.92
                  },
                  nodeModel: {
                    type: "choice",
                    choice: "fast-small::qwen3-4b-primary",
                    probabilities: {
                      "fast-small::qwen3-4b-primary": 0.88,
                      "mid-workstation::qwen3-14b": 0.08,
                      "heavy-dgx::qwen3-72b": 0.04
                    },
                    confidence: 0.88
                  },
                  "skill:invoice-triage": { type: "noul", noul: 0.84 },
                  "skill:unused-deploy": { type: "noul", noul: 0.12 },
                  "mem:tax-rates": { type: "noul", noul: 0.71 },
                  "mcp:playwright-mcp": { type: "noul", noul: 0.77 },
                  "mcp:chrome-devtools-mcp": { type: "noul", noul: 0.61 } // < 0.65 MCP threshold -> excluded!
                },
                usage: { input_tokens: 412, output_tokens: 0 }
              })
            );
            return;
          }

          if (systemOneCallIdx === 2) {
            // Call 2: Small-task escalation watcher (noul = 0.91 >= 0.60 -> escalate to large!)
            res.end(
              JSON.stringify({
                model: "h2o-lightning-4b-Q4_K_M",
                answers: {
                  escalate: { type: "noul", noul: 0.91 },
                  targetComplexity: {
                    type: "choice",
                    choice: "large",
                    probabilities: { medium: 0.14, large: 0.86 },
                    confidence: 0.86
                  }
                },
                usage: { input_tokens: 210, output_tokens: 0 }
              })
            );
            return;
          }

          // Call 3: Borderline 'small' choice (probabilities.small = 0.49 < 0.65) -> confidence gate upgrades to 'medium'!
          res.end(
            JSON.stringify({
              model: "h2o-lightning-4b-Q4_K_M",
              answers: {
                complexity: {
                  type: "choice",
                  choice: "small",
                  probabilities: { small: 0.49, medium: 0.41, large: 0.10 },
                  confidence: 0.49
                },
                workspaceId: {
                  type: "choice",
                  choice: "default",
                  probabilities: { default: 0.95, "ops-ws": 0.05 },
                  confidence: 0.95
                }
              },
              usage: { input_tokens: 305, output_tokens: 0 }
            })
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => systemOneServer.listen(0, "127.0.0.1", () => resolve()));
    const routerPort = (systemOneServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => systemOneServer.close(() => resolve())));

    // Primary LLM server handling all 3 primary tiers
    const primaryHits: Array<{ model: string }> = [];
    const primaryServer = http.createServer((req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
          primaryHits.push({ model: parsed.model });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "prim-1",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [
                { index: 0, delta: { role: "assistant", content: `Handled by ${parsed.model}` }, finish_reason: null }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "prim-1",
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
    await new Promise<void>((resolve) => primaryServer.listen(0, "127.0.0.1", () => resolve()));
    const primaryPort = (primaryServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => primaryServer.close(() => resolve())));

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "sys1-token",
      port: 0,
      pollOnStartup: false,
      cronTickIntervalMs: 0
    });
    cleanups.push(() => server.close());

    // Remove unlistening default placeholder nodes so only our live test fleet is registered
    server.engine.deleteNode("local-primary");
    server.engine.deleteNode("workstation-lmstudio");

    // Configure System One router node + small/medium/large primary fleet + workspace + skills/memories/MCPs
    server.engine.createWorkspace({ name: "ops-ws", localOnly: false });
    server.engine.saveCatalogItem({
      kind: "skill",
      scope: "global",
      name: "invoice-triage",
      description: "Triage incoming vendor invoices",
      body: "Verify totals."
    });
    server.engine.saveCatalogItem({
      kind: "skill",
      scope: "global",
      name: "unused-deploy",
      description: "Deploy Kubernetes cluster",
      body: "kubectl apply."
    });
    server.engine.saveCatalogItem({
      kind: "memory",
      scope: "global",
      name: "tax-rates",
      description: "2026 regional sales tax rates",
      body: "8.25% standard."
    });
    server.engine.toggleMcpTemplate("playwright-mcp", true);
    server.engine.toggleMcpTemplate("chrome-devtools-mcp", true);

    server.engine.upsertNode({
      id: "managed-jev-router",
      name: "Built-in JEV Sidecar",
      shortName: "JEV Sidecar",
      endpoint: `http://127.0.0.1:${routerPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "h2o-lightning-4b-Q4_K_M",
      loadedModels: ["h2o-lightning-4b-Q4_K_M"],
      contextWindow: 8192,
      maxSlots: 1,
      tier: "small",
      isCloud: false,
      selectableAsPrimary: false
    });
    server.engine.upsertNode({
      id: "fast-small",
      name: "Laptop Fast · 4B",
      shortName: "Fast 4B",
      endpoint: `http://127.0.0.1:${primaryPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "qwen3-4b-primary",
      loadedModels: ["qwen3-4b-primary"],
      contextWindow: 32768,
      maxSlots: 2,
      tier: "small",
      isCloud: false,
      selectableAsPrimary: true
    });
    server.engine.upsertNode({
      id: "mid-workstation",
      name: "Workstation · 14B",
      shortName: "Workstation",
      endpoint: `http://127.0.0.1:${primaryPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "qwen3-14b",
      loadedModels: ["qwen3-14b"],
      contextWindow: 65536,
      maxSlots: 2,
      tier: "medium",
      isCloud: false,
      selectableAsPrimary: true
    });
    server.engine.upsertNode({
      id: "heavy-dgx",
      name: "DGX Spark · 72B",
      shortName: "DGX Spark",
      endpoint: `http://127.0.0.1:${primaryPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "qwen3-72b",
      loadedModels: ["qwen3-72b"],
      contextWindow: 131072,
      maxSlots: 2,
      tier: "large",
      isCloud: false,
      selectableAsPrimary: true
    });

    const client = await AcpTestClient.connect(server.wsUrl, "sys1-token");
    cleanups.push(() => client.close());

    // 1. Session 1 Turn 1: Auto-Seed via /v1/systemone -> routes to ops-ws + fast-small + noul-filtered loadout!
    const s1 = await client.call("session/new", { seedMode: "auto" });
    const s1Id = String(s1.result?.sessionId);
    const p1 = await client.call("session/prompt", {
      sessionId: s1Id,
      text: "Quickly check the sales tax rate for this vendor invoice in ops"
    });
    expect(p1.error).toBeUndefined();
    expect(chatCompletionsHitOnRouter).toBe(0);
    expect(systemOneRequests).toHaveLength(1);
    expect(systemOneRequests[0].questions["skill:invoice-triage"]?.type).toBe("noul");
    expect(systemOneRequests[0].questions["mcp:playwright-mcp"]?.type).toBe("noul");

    const routedSess1 = p1.result?.session as {
      workspaceId: string;
      nodeId: string;
      modelId: string;
      complexity: string;
      activeSkills: string[];
      activeMemories: string[];
      activeMcpServers: string[];
      routeTrace: { reason?: string };
    };
    expect(routedSess1.workspaceId).toBe("ops-ws");
    expect(routedSess1.nodeId).toBe("fast-small");
    expect(routedSess1.complexity).toBe("small");
    expect(routedSess1.activeSkills).toEqual(["invoice-triage"]);
    expect(routedSess1.activeMemories).toEqual(["tax-rates"]);
    expect(routedSess1.activeMcpServers).toEqual(["playwright-mcp"]); // 0.61 chrome-devtools-mcp filtered out (< 0.65)!
    expect(routedSess1.routeTrace?.reason).toContain("/v1/systemone");

    // 2. Session 1 Turn 2: Follow-up pivots to heavy architecture -> checkSmallTaskEscalation uses /v1/systemone noul >= 0.60 -> upgrades to heavy-dgx!
    const p2 = await client.call("session/prompt", {
      sessionId: s1Id,
      text: "Now redesign our entire multi-region ledger reconciliation engine across all packages."
    });
    expect(p2.error).toBeUndefined();
    expect(chatCompletionsHitOnRouter).toBe(0);
    const routingAndEscalationSysOne = systemOneRequests.filter(
      (r) => !("shouldEvolve" in r.questions)
    );
    expect(routingAndEscalationSysOne).toHaveLength(2);
    expect(routingAndEscalationSysOne[1].questions.escalate?.type).toBe("noul");
    const escalatedSess1 = p2.result?.session as { nodeId: string; modelId: string; complexity: string };
    expect(escalatedSess1.nodeId).toBe("heavy-dgx");
    expect(escalatedSess1.modelId).toBe("qwen3-72b");
    expect(escalatedSess1.complexity).toBe("large");

    // 3. Session 2 Turn 1: Borderline 'small' choice (probabilities.small = 0.49 < 0.65) -> confidence gate upgrades to 'medium' (mid-workstation)!
    const s2 = await client.call("session/new", { seedMode: "auto" });
    const p3 = await client.call("session/prompt", {
      sessionId: String(s2.result?.sessionId),
      text: "Analyze these quarterly variances and draft adjustments."
    });
    expect(p3.error).toBeUndefined();
    const routedSess2 = p3.result?.session as { nodeId: string; complexity: string };
    expect(routedSess2.complexity).toBe("medium");
    expect(routedSess2.nodeId).toBe("mid-workstation");
    expect(chatCompletionsHitOnRouter).toBe(0);
  });

  test("Reboot persistence: once JEV Decision Model and Whisper STT sidecars are downloaded & installed, restarting Zivatron Agent Host automatically boots both sidecars on startup without user intervention", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-sidecar-reboot-s1-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const fakeInstaller: SidecarInstallerAdapter = {
      async install({ kind, sidecarDir, modelId }) {
        fs.mkdirSync(sidecarDir, { recursive: true });
        const binName =
          kind === "jev_router"
            ? process.platform === "win32"
              ? "llama-server.exe"
              : "llama-server"
            : process.platform === "win32"
              ? "whisper-server.exe"
              : "whisper-server";
        const weightName =
          kind === "jev_router" ? `${modelId}.gguf` : "ggml-base.en.bin";
        const binaryPath = path.join(sidecarDir, binName);
        const modelPath = path.join(sidecarDir, weightName);
        fs.writeFileSync(binaryPath, "PREBUILT_BIN", "utf8");
        fs.writeFileSync(modelPath, "WEIGHTS", "utf8");
        return { binaryPath, modelPath, modelId };
      }
    };

    // Launch 1: Install both JEV Decision Router and Whisper STT sidecars, then shut down server
    const procRun1 = createFakeSidecarProcessAdapter();
    const server1 = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "reboot-token",
      pollOnStartup: false,
      cronTickIntervalMs: 0,
      sidecarProcessAdapter: procRun1.adapter,
      sidecarInstallerAdapter: fakeInstaller
    });

    const client1 = await AcpTestClient.connect(server1.wsUrl, "reboot-token");
    await client1.call("initialize", { protocolVersion: 1 });
    await client1.call("_zivatron/sidecars/install", {
      kind: "jev_router",
      config: { modelId: "h2o-lightning-4b-Q4_K_M" }
    });
    await client1.call("_zivatron/sidecars/install", { kind: "stt" });
    client1.close();
    await server1.close();

    // Launch 2: Cold restart of Zivatron Agent Host on the same homeDir -> both sidecars auto-boot immediately!
    const procRun2 = createFakeSidecarProcessAdapter();
    const server2 = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "reboot-token",
      pollOnStartup: false,
      cronTickIntervalMs: 0,
      sidecarProcessAdapter: procRun2.adapter
    });
    cleanups.push(() => server2.close());

    const activeRun2 = procRun2.spawned.filter((s) => !s.killed);
    expect(activeRun2.map((s) => s.kind).sort()).toEqual(["jev_router", "stt"]);
    expect(activeRun2.find((s) => s.kind === "jev_router")?.modelId).toBe(
      "h2o-lightning-4b-Q4_K_M"
    );

    const statuses = server2.engine.getSidecars();
    expect(statuses.find((s) => s.kind === "jev_router")?.status).toBe("running");
    expect(statuses.find((s) => s.kind === "stt")?.status).toBe("running");
  });
});
