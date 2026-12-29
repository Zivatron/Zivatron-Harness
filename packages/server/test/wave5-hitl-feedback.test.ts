import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import {
  createDefaultSidecarInstaller,
  createMcpTransportConnection,
  createTelemetryMonitor,
  DEFAULT_JEV_SIDECAR_CONFIG,
  ensureBuiltinEvolveSkills,
  isBuiltinEvolveSkill,
  MAX_CHILD_STEPS,
  MAX_STEER_STEP_CEILING,
  MAX_TOOL_STEPS,
  type SidecarProcessAdapter
} from "@zivatron/core";
import { startAgentHostServer } from "../src/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function openWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

let rpcCounter = 1;
function sendJsonRpc<T = unknown>(
  ws: WebSocket,
  method: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = `w5-hitl-${rpcCounter++}`;
    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString());
      if (parsed.id !== id) return;
      ws.off("message", onMessage);
      if (parsed.error) {
        reject(new Error(parsed.error.message ?? JSON.stringify(parsed.error)));
      } else {
        resolve(parsed.result as T);
      }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

function writeSseText(res: http.ServerResponse, model: string, text: string, totalTokens = 120): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-w5",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}\n\n`
  );
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-w5",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: Math.max(1, totalTokens - 20),
        completion_tokens: 20,
        total_tokens: totalTokens
      }
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function createFakeSidecarProcessAdapter() {
  let nextPid = 71000;
  const spawned: Array<{ kind: string; port: number; modelId: string; pid: number; killed: boolean }> = [];
  const adapter: SidecarProcessAdapter = {
    spawn(input) {
      const pid = nextPid++;
      const entry = {
        kind: input.kind,
        port: input.port,
        modelId: input.modelId,
        pid,
        killed: false
      };
      spawned.push(entry);
      const exitListeners: Array<(code: number | null) => void> = [];
      return {
        pid,
        kill() {
          if (!entry.killed) {
            entry.killed = true;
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

describe("Wave 5 HITL Feedback & SQLite Audit Fixes — Backend Verification", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("Group 1 & 2: Vulkan GPU binary priority on win32 (with offline Vulkan fallback & CPU fallback when absent), Decision Router 0-timeout default, big-prompt head+tail excerpting, and Built-in Decision Model Sidecar legacy name migration", async () => {
    const tempRoot = createTempDir("ziv-w5-g12-");
    cleanups.push(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

    // --- 1A. win32 Vulkan available -> prefers win-vulkan-x64.zip BEFORE win-cpu-x64.zip ---
    const vulkanRequestedUrls: string[] = [];
    const releaseAssets = [
      {
        name: "llama-b5092-bin-win-cpu-x64.zip",
        browser_download_url: "https://github.com/ggml-org/llama.cpp/releases/download/b5092/llama-b5092-bin-win-cpu-x64.zip"
      },
      {
        name: "llama-b5092-bin-win-vulkan-x64.zip",
        browser_download_url: "https://github.com/ggml-org/llama.cpp/releases/download/b5092/llama-b5092-bin-win-vulkan-x64.zip"
      }
    ];

    const makeInstallerFetch = (recordUrls: string[], failGithubApi = false): typeof fetch => {
      return async (input) => {
        const url = String(input);
        recordUrls.push(url);
        if (url.includes("api.github.com/repos/ggml-org/llama.cpp/releases/latest")) {
          if (failGithubApi) {
            throw new Error("GitHub API offline");
          }
          return new Response(JSON.stringify({ tag_name: "b5092", assets: releaseAssets }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(Buffer.from("FAKE_ARCHIVE_OR_GGUF"), {
          status: 200,
          headers: { "content-length": "20" }
        });
      };
    };

    const fakeExtract = async ({ destDir }: { destDir: string }) => {
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, "llama-server.exe"), "BIN", "utf8");
    };

    const vulkanInstaller = createDefaultSidecarInstaller({
      platform: "win32",
      arch: "x64",
      hasVulkanRuntime: () => true,
      fetchImpl: makeInstallerFetch(vulkanRequestedUrls, false),
      extractArchive: fakeExtract
    });
    await vulkanInstaller.install({
      kind: "jev_router",
      sidecarDir: path.join(tempRoot, "sc-vulkan"),
      modelId: "h2o-lightning-4b-Q4_K_M",
      onProgress: () => {}
    });
    expect(
      vulkanRequestedUrls.some((u) => u.includes("win-vulkan-x64.zip"))
    ).toBe(true);
    expect(
      vulkanRequestedUrls.some((u) => u.includes("win-cpu-x64.zip"))
    ).toBe(false);

    // --- 1B. win32 Vulkan available + GitHub API unreachable -> uses win-vulkan-x64.zip fallback URL ---
    const offlineVulkanUrls: string[] = [];
    const offlineVulkanInstaller = createDefaultSidecarInstaller({
      platform: "win32",
      arch: "x64",
      hasVulkanRuntime: true,
      fetchImpl: makeInstallerFetch(offlineVulkanUrls, true),
      extractArchive: fakeExtract
    });
    await offlineVulkanInstaller.install({
      kind: "jev_router",
      sidecarDir: path.join(tempRoot, "sc-vulkan-offline"),
      modelId: "h2o-lightning-4b-Q4_K_M",
      onProgress: () => {}
    });
    expect(
      offlineVulkanUrls.some((u) => /win-vulkan-x64\.zip$/i.test(u))
    ).toBe(true);

    // --- 1C. win32 Vulkan absent -> falls back to win-cpu-x64.zip ---
    const cpuOnlyUrls: string[] = [];
    const cpuOnlyInstaller = createDefaultSidecarInstaller({
      platform: "win32",
      arch: "x64",
      hasVulkanRuntime: () => false,
      fetchImpl: makeInstallerFetch(cpuOnlyUrls, false),
      extractArchive: fakeExtract
    });
    await cpuOnlyInstaller.install({
      kind: "jev_router",
      sidecarDir: path.join(tempRoot, "sc-cpu"),
      modelId: "h2o-lightning-4b-Q4_K_M",
      onProgress: () => {}
    });
    expect(cpuOnlyUrls.some((u) => u.includes("win-cpu-x64.zip"))).toBe(true);
    expect(cpuOnlyUrls.some((u) => u.includes("win-vulkan-x64.zip"))).toBe(false);

    // --- 2. DEFAULT_JEV_SIDECAR_CONFIG & automatic migration of legacy "Built-in JEV Sidecar" names ---
    expect(DEFAULT_JEV_SIDECAR_CONFIG.name).toBe("Built-in Decision Model Sidecar");
    expect(DEFAULT_JEV_SIDECAR_CONFIG.shortName).toBe("Decision Sidecar");

    const homeDir = path.join(tempRoot, "host-home");
    fs.mkdirSync(homeDir, { recursive: true });

    let routerDelayMs = 80;
    const capturedSystemOnePrompts: string[] = [];
    const routerSrv = http.createServer((req, res) => {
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
      if (req.method === "POST" && req.url?.endsWith("/systemone")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model: string;
            state: { prompt?: string; followUpPrompt?: string };
          };
          capturedSystemOnePrompts.push(
            String(body.state.prompt ?? body.state.followUpPrompt ?? "")
          );
          setTimeout(() => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                model: body.model,
                answers: {
                  complexity: {
                    type: "choice",
                    choice: "small",
                    probabilities: { small: 0.9, medium: 0.08, large: 0.02 }
                  },
                  escalate: { type: "noul", noul: 0.1 }
                }
              })
            );
          }, routerDelayMs);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => routerSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => routerSrv.close(() => resolve())));
    const routerPort = (routerSrv.address() as AddressInfo).port;

    const capturedPrimaryUserMessages: string[] = [];
    const primarySrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-14b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model: string;
            messages: Array<{ role: string; content: string }>;
          };
          const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
          capturedPrimaryUserMessages.push(String(lastUser?.content ?? ""));
          writeSseText(res, body.model, "Handled huge prompt cleanly.");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => primarySrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => primarySrv.close(() => resolve())));
    const primaryPort = (primarySrv.address() as AddressInfo).port;

    // Seed legacy "Built-in JEV Sidecar · System One" in config.json AND nodes.json
    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-agent-host",
          toolApprovalPolicy: "balanced",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "primary-14b",
          defaultWorkspaceId: "default",
          evolveWatcherEnabled: false,
          onboardingCompleted: true,
          managedSidecars: {
            jev_router: {
              kind: "jev_router",
              enabled: true,
              nodeId: "managed-jev-router",
              name: "Built-in JEV Sidecar · System One",
              shortName: "JEV Sidecar",
              port: routerPort,
              modelId: "h2o-lightning-4b-Q4_K_M",
              residency: "always_warm",
              capabilities: ["llm"],
              contextWindow: 8192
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
              id: "managed-jev-router",
              name: "Built-in JEV Sidecar · System One",
              shortName: "JEV Sidecar",
              endpoint: `http://127.0.0.1:${routerPort}/v1`,
              capabilities: ["llm"],
              defaultModel: "h2o-lightning-4b-Q4_K_M",
              loadedModels: ["h2o-lightning-4b-Q4_K_M"],
              contextWindow: 8192,
              maxSlots: 4,
              tier: "small",
              isCloud: false,
              selectableAsPrimary: false
            },
            {
              id: "primary-14b",
              name: "Workstation 14B",
              shortName: "WS14B",
              endpoint: `http://127.0.0.1:${primaryPort}/v1`,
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

    const fakeProc = createFakeSidecarProcessAdapter();

    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "w5-g12-token",
      pollOnStartup: false,
      sidecarProcessAdapter: fakeProc.adapter
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=w5-g12-token`);
    cleanups.push(() => ws.close());

    const init = await sendJsonRpc<{
      state: {
        config: { jevRouterTimeoutMs?: number };
        nodes: Array<{ id: string; name: string; shortName: string }>;
        sidecars: Array<{ kind: string; name: string }>;
      };
    }>(ws, "initialize");

    // Default timeout is 0 (None)
    expect(init.state.config.jevRouterTimeoutMs ?? 0).toBe(0);

    // Legacy "Built-in JEV Sidecar · System One" migrated automatically in both sidecars & nodes.json!
    const migratedNode = init.state.nodes.find((n) => n.id === "managed-jev-router");
    expect(migratedNode?.name).toBe("Built-in Decision Model Sidecar");
    expect(migratedNode?.shortName).toBe("Decision Sidecar");
    const migratedSidecar = init.state.sidecars.find((s) => s.kind === "jev_router");
    expect(migratedSidecar?.name).toBe("Built-in Decision Model Sidecar");

    // Custom user-edited sidecar name in nodes.json is preserved on subsequent restarts!
    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "managed-jev-router",
      name: "Simon Custom Vulkan Sidecar",
      shortName: "Simon Vulkan",
      endpoint: `http://127.0.0.1:${routerPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "h2o-lightning-4b-Q4_K_M",
      loadedModels: ["h2o-lightning-4b-Q4_K_M"],
      contextWindow: 8192,
      maxSlots: 4,
      tier: "small",
      isCloud: false,
      selectableAsPrimary: false
    });
    server.engine.restartSidecar("jev_router");
    expect(
      server.engine.listNodes().find((n) => n.id === "managed-jev-router")?.name
    ).toBe("Simon Custom Vulkan Sidecar");

    // Setting jevRouterTimeoutMs: 0 explicitly via _zivatron/config/update persists 0
    await sendJsonRpc(ws, "_zivatron/config/update", { jevRouterTimeoutMs: 2500 });
    const resetZero = await sendJsonRpc<{ config: { jevRouterTimeoutMs?: number } }>(
      ws,
      "_zivatron/config/update",
      { jevRouterTimeoutMs: 0 }
    );
    expect(resetZero.config.jevRouterTimeoutMs).toBe(0);

    // Big-prompt head+tail slicing (> 2400 chars) + 0-timeout awaiting 80ms response cleanly
    const headMarker = "HEAD_MARKER_START_" + "A".repeat(1590);
    const middleDropped = "MIDDLE_ONLY_NOISE_" + "M".repeat(8000);
    const tailMarker = "Z".repeat(580) + "_TAIL_MARKER_END";
    const giantPrompt = `${headMarker}${middleDropped}${tailMarker}`;
    expect(giantPrompt.length).toBeGreaterThan(10_000);

    const sess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "auto"
    });
    const turn1 = await sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: sess.sessionId,
      text: giantPrompt,
      seedMode: "auto"
    });
    expect(turn1.stopReason).toBe("end_turn");

    // Decision Router received compact head+tail excerpt with truncation marker, NOT the 8000-char middle!
    expect(capturedSystemOnePrompts).toHaveLength(1);
    const routedExcerpt = capturedSystemOnePrompts[0];
    expect(routedExcerpt.length).toBeLessThan(2400);
    expect(routedExcerpt).toContain("HEAD_MARKER_START_");
    expect(routedExcerpt).toContain("_TAIL_MARKER_END");
    expect(routedExcerpt).toContain("…[middle truncated for fast routing]…");
    expect(routedExcerpt).not.toContain("MIDDLE_ONLY_NOISE_");

    // Primary LLM still received the complete untruncated 10,000+ char prompt!
    expect(capturedPrimaryUserMessages[0]).toBe(giantPrompt);

    // Turn 2 on same small session triggers Small-Task Escalation Watcher -> also slices huge follow-up prompt!
    const turn2 = await sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: sess.sessionId,
      text: giantPrompt,
      seedMode: "auto"
    });
    expect(turn2.stopReason).toBe("end_turn");
    expect(capturedSystemOnePrompts).toHaveLength(2);
    expect(capturedSystemOnePrompts[1].length).toBeLessThan(2400);
    expect(capturedSystemOnePrompts[1]).toContain("…[middle truncated for fast routing]…");

    // Explicit positive timeout (jevRouterTimeoutMs: 25 with 250ms router delay) STILL times out fail-closed!
    routerDelayMs = 250;
    await sendJsonRpc(ws, "_zivatron/config/update", { jevRouterTimeoutMs: 25 });
    const timeoutSess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "auto"
    });

    let failedPauseId: string | null = null;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.sessionId === timeoutSess.sessionId &&
        msg.params?.update?.sessionUpdate === "jev_router_failed"
      ) {
        failedPauseId = msg.params.update.pauseId;
      }
    });

    const timeoutTurnPromise = sendJsonRpc<{ stopReason: string }>(ws, "session/prompt", {
      sessionId: timeoutSess.sessionId,
      text: "Check explicit positive timeout",
      seedMode: "auto"
    });
    while (!failedPauseId) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await sendJsonRpc(ws, "_zivatron/turn/resolve", {
      pauseId: failedPauseId,
      action: "hold"
    });
    const heldRes = await timeoutTurnPromise;
    expect(heldRes.stopReason).toBe("held");
  });

  test("Group 3: renames built-in Evolve skills to ZivatronMemoryWriter & ZivatronSkillWriter with writing-for-agents craft, cleans up unedited legacy folders while preserving user edits, and excludes them from Auto-Seed & Available Catalog Index", async () => {
    const homeDir = createTempDir("ziv-w5-g3-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Seed unedited legacy `memory-writer` AND a custom user-edited `skill-polisher`
    const legacyMemDir = path.join(homeDir, "skills", "memory-writer");
    const legacySkillDir = path.join(homeDir, "skills", "skill-polisher");
    fs.mkdirSync(legacyMemDir, { recursive: true });
    fs.mkdirSync(legacySkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyMemDir, "SKILL.md"),
      `---\nname: memory-writer\ndescription: Legacy\n---\n# Memory Writer (Built-In Evolve Skill)\nLegacy unedited body.\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(legacySkillDir, "SKILL.md"),
      `---\nname: skill-polisher\ndescription: Custom user skill\n---\n# Simon Custom Polisher\nPreserve user custom edits!\n`,
      "utf8"
    );

    ensureBuiltinEvolveSkills(homeDir);

    // Unedited legacy `memory-writer` folder cleaned up; custom user-edited `skill-polisher` preserved!
    expect(fs.existsSync(path.join(legacyMemDir, "SKILL.md"))).toBe(false);
    expect(fs.existsSync(legacyMemDir)).toBe(false);
    expect(fs.existsSync(path.join(legacySkillDir, "SKILL.md"))).toBe(true);

    // New `ZivatronMemoryWriter` and `ZivatronSkillWriter` seeded on disk
    const memWriterPath = path.join(homeDir, "skills", "ZivatronMemoryWriter", "SKILL.md");
    const skillWriterPath = path.join(homeDir, "skills", "ZivatronSkillWriter", "SKILL.md");
    expect(fs.existsSync(memWriterPath)).toBe(true);
    expect(fs.existsSync(skillWriterPath)).toBe(true);

    const memRaw = fs.readFileSync(memWriterPath, "utf8");
    const skillRaw = fs.readFileSync(skillWriterPath, "utf8");

    expect(memRaw).toContain("name: ZivatronMemoryWriter");
    expect(memRaw).toContain("disable-model-invocation: true");
    expect(skillRaw).toContain("name: ZivatronSkillWriter");
    expect(skillRaw).toContain("disable-model-invocation: true");

    // Verify deep writing-for-agents & SKILL-MECHANICS.md craft inside ZivatronSkillWriter & ZivatronMemoryWriter
    expect(skillRaw).toMatch(/context pointer/i);
    expect(skillRaw).toMatch(/disable-model-invocation:\s*true/i);
    expect(skillRaw).toMatch(/progressive disclosure/i);
    expect(skillRaw).toMatch(/completion criterion|completion criteria/i);
    expect(skillRaw).toMatch(/leading word/i);
    expect(skillRaw).toMatch(/positive/i);
    expect(skillRaw).toMatch(/sediment|no-op/i);
    expect(skillRaw).toMatch(/\.env|keychain/i);
    expect(skillRaw).toMatch(/1,500.*2,000/);

    expect(memRaw).toMatch(/single source of truth/i);
    expect(memRaw).toMatch(/co-locat/i);
    expect(memRaw).toMatch(/sediment|no-op/i);
    expect(memRaw).toMatch(/positive/i);
    expect(memRaw).toMatch(/\.env|keychain/i);
    expect(memRaw).toMatch(/1,500.*2,000/);

    // Backwards-compatible case-insensitive isBuiltinEvolveSkill
    expect(isBuiltinEvolveSkill("ZivatronMemoryWriter")).toBe(true);
    expect(isBuiltinEvolveSkill("zivatronskillwriter")).toBe(true);
    expect(isBuiltinEvolveSkill("memory-writer")).toBe(true);
    expect(isBuiltinEvolveSkill("skill-polisher")).toBe(true);
    expect(isBuiltinEvolveSkill("normal-user-skill")).toBe(false);

    // Clean out custom legacy folder so we test a fresh host catalog + Evolve capture end-to-end
    fs.rmSync(legacySkillDir, { recursive: true, force: true });

    const evolveSystemPrompts: string[] = [];
    const primarySystemPrompts: string[] = [];
    const mockSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-8b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model: string;
            messages: Array<{ role: string; content: string }>;
          };
          const sys = String(body.messages.find((m) => m.role === "system")?.content ?? "");
          if (sys.includes("Built-In Evolve Sub-Agent")) {
            evolveSystemPrompts.push(sys);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                id: "evo-1",
                object: "chat.completion",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: JSON.stringify({
                        name: sys.includes("ZivatronSkillWriter") ? "pg-restore-check" : "pg- conventions",
                        description: "Verify pg_restore exit codes",
                        tags: ["postgres"],
                        body: "## Steps\n1. Run `pg_restore --exit-on-error` until exit code is 0."
                      })
                    },
                    finish_reason: "stop"
                  }
                ]
              })
            );
            return;
          }
          primarySystemPrompts.push(sys);
          writeSseText(res, body.model, "Use pg_restore --exit-on-error for deterministic checks.");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => mockSrv.close(() => resolve())));
    const mockUrl = `http://127.0.0.1:${(mockSrv.address() as AddressInfo).port}/v1`;

    fs.mkdirSync(path.join(homeDir, "skills", "user-deploy"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "skills", "user-deploy", "SKILL.md"),
      "---\nname: user-deploy\ndescription: Deploy app\n---\nRun deploy.\n",
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "w5-g3-token",
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=w5-g3-token`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "local-8b",
      name: "Workstation 8B",
      shortName: "WS8B",
      endpoint: mockUrl,
      capabilities: ["llm"],
      defaultModel: "qwen3-8b",
      loadedModels: ["qwen3-8b"],
      contextWindow: 32768,
      maxSlots: 2,
      tier: "small",
      isCloud: false,
      selectableAsPrimary: true
    });
    await sendJsonRpc(ws, "_zivatron/config/update", {
      defaultNodeId: "local-8b",
      evolveWatcherEnabled: false
    });

    const cat = await sendJsonRpc<{ skills: Array<{ name: string; wordBudgetStatus: string }> }>(
      ws,
      "_zivatron/catalog/list",
      { workspaceId: "default" }
    );
    expect(cat.skills.map((s) => s.name)).toEqual([
      "user-deploy",
      "ZivatronMemoryWriter",
      "ZivatronSkillWriter"
    ]);
    expect(
      cat.skills.find((s) => s.name === "ZivatronSkillWriter")?.wordBudgetStatus
    ).toBe("ok");

    const sess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "local-8b",
      modelId: "qwen3-8b"
    });
    await sendJsonRpc(ws, "session/prompt", {
      sessionId: sess.sessionId,
      text: "How do we verify pg_restore?",
      seedMode: "manual",
      nodeId: "local-8b",
      modelId: "qwen3-8b"
    });

    // Main-session Available Catalog Index includes user-deploy, NOT ZivatronMemoryWriter or ZivatronSkillWriter!
    expect(primarySystemPrompts[0]).toContain("user-deploy");
    expect(primarySystemPrompts[0]).not.toContain("ZivatronMemoryWriter");
    expect(primarySystemPrompts[0]).not.toContain("ZivatronSkillWriter");

    // Start Evolve capture for both memory and skill
    const memCap = await sendJsonRpc<{ draft: { id: string; skillUsed: string } }>(
      ws,
      "_zivatron/evolve/capture",
      { sessionId: sess.sessionId, kind: "memory", scope: "workspace" }
    );
    expect(memCap.draft.skillUsed).toBe("ZivatronMemoryWriter");

    const skillCap = await sendJsonRpc<{ draft: { id: string; skillUsed: string } }>(
      ws,
      "_zivatron/evolve/capture",
      { sessionId: sess.sessionId, kind: "skill", scope: "workspace" }
    );
    expect(skillCap.draft.skillUsed).toBe("ZivatronSkillWriter");

    while (evolveSystemPrompts.length < 2) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(evolveSystemPrompts.some((s) => s.includes("ZivatronMemoryWriter"))).toBe(true);
    expect(evolveSystemPrompts.some((s) => s.includes("ZivatronSkillWriter"))).toBe(true);
  });

  test("Groups 5d, 6 & 7: emits live per-step context_usage_updated during >16-step tool loops (MAX_TOOL_STEPS=128), attributes local GPU VRAM only to managed sidecars (never tunneled 127.0.0.1 primary nodes), records workerNodeName on compaction commits, spawns win32 npx/.cmd MCP servers without EINVAL, and closes terminal_exec stdin", async () => {
    const tempDir = createTempDir("ziv-w5-g567-");
    cleanups.push(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    // --- 7A. Step ceilings raised so coding/creative turns never stop silently at 16 tool calls ---
    expect(MAX_TOOL_STEPS).toBe(128);
    expect(MAX_CHILD_STEPS).toBe(48);
    expect(MAX_STEER_STEP_CEILING).toBe(144);

    // --- 6A. Hardware Rack VRAM attribution: managed sidecar inherits getLocalHostVramGb(), tunneled 127.0.0.1:1234 primary node NEVER does ---
    const monitor = createTelemetryMonitor({
      homeDir: tempDir,
      getLocalHostVramGb: () => 16
    });
    const nodesForVram = [
      {
        id: "mac-studio-tunnel",
        name: "Mac ultra M3 (SSH Tunnel)",
        shortName: "Mac M3",
        endpoint: "http://127.0.0.1:1234/v1",
        capabilities: ["llm" as const],
        defaultModel: "qwen/qwen4-35b-a3b",
        loadedModels: ["qwen/qwen4-35b-a3b"],
        contextWindow: 131072,
        maxSlots: 2,
        tier: "medium" as const,
        isCloud: false,
        selectableAsPrimary: true
      },
      {
        id: "managed-jev-router",
        name: "Built-in Decision Model Sidecar",
        shortName: "Decision Sidecar",
        endpoint: "http://127.0.0.1:11435/v1",
        capabilities: ["llm" as const],
        defaultModel: "h2o-lightning-4b-Q4_K_M",
        loadedModels: ["h2o-lightning-4b-Q4_K_M"],
        contextWindow: 8192,
        maxSlots: 4,
        tier: "small" as const,
        modelVramGb: 3.2,
        isCloud: false,
        selectableAsPrimary: false
      }
    ];

    const snapBeforeSet = monitor.getSnapshot(nodesForVram);
    const macLiveBefore = snapBeforeSet.nodes.find((n) => n.nodeId === "mac-studio-tunnel")!;
    const sidecarLive = snapBeforeSet.nodes.find((n) => n.nodeId === "managed-jev-router")!;
    expect(macLiveBefore.vramCapacityGb).toBeNull();
    expect(macLiveBefore.modelVramPct).toBeNull();
    expect(sidecarLive.vramCapacityGb).toBe(16);
    expect(sidecarLive.modelVramPct).toBe(20);

    // Once user sets vramCapacityGb = 192 (or telemetry agent ingests vramTotalGb), primary node reports 192 GB!
    const snapAfterSet = monitor.getSnapshot([
      { ...nodesForVram[0], vramCapacityGb: 192, modelVramGb: 24 },
      nodesForVram[1]
    ]);
    const macLiveAfter = snapAfterSet.nodes.find((n) => n.nodeId === "mac-studio-tunnel")!;
    expect(macLiveAfter.vramCapacityGb).toBe(192);
    expect(macLiveAfter.modelVramPct).toBe(13);

    // --- 7B. Windows MCP stdio `npx` / `.cmd` spawning via cmd.exe /d /s /c ---
    const capturedSpawns: Array<{
      cmd: string;
      args: string[];
      opts: Record<string, unknown>;
    }> = [];
    const fakeWin32Conn = createMcpTransportConnection({
      server: {
        id: "playwright-mcp",
        name: "Playwright MCP",
        description: "Browser automation",
        transport: "stdio",
        enabled: true,
        command: "npx",
        args: ["-y", "@playwright/mcp@latest", "--user-data-dir", "C:\\Program Files\\Playwright Data"],
        createdAt: 1,
        updatedAt: 1
      },
      baseEnv: process.env,
      fetchImpl: fetch,
      platform: "win32",
      spawnImpl: ((cmd: string, args: string[], opts: Record<string, unknown>) => {
        capturedSpawns.push({ cmd, args, opts });
        throw new Error("STOP_AFTER_SPAWN_CAPTURE");
      }) as unknown as typeof import("node:child_process").spawn
    });
    await expect(fakeWin32Conn.listTools()).rejects.toThrow("STOP_AFTER_SPAWN_CAPTURE");
    expect(capturedSpawns).toHaveLength(1);
    expect(capturedSpawns[0].cmd.toLowerCase()).toContain("cmd");
    expect(capturedSpawns[0].args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(capturedSpawns[0].args[3]).toContain("npx");
    expect(capturedSpawns[0].args[3]).toContain("@playwright/mcp@latest");
    expect(capturedSpawns[0].args[3]).toContain('"C:\\Program Files\\Playwright Data"');

    // Also run a REAL stdio MCP server script wrapped in a `.cmd` shim on Windows (or `.sh` on POSIX)
    const mcpScriptJs = path.join(tempDir, "real-mcp-echo.mjs");
    fs.writeFileSync(
      mcpScriptJs,
      [
        'import readline from "node:readline";',
        "const label = process.argv[2] || 'none';",
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "cmd-shim-mcp", version: "1.0.0" } } }) + "\\n");',
        '  } else if (msg.method === "tools/list") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping_shim", description: "Shim label: " + label, inputSchema: { type: "object", properties: {} } }] } }) + "\\n");',
        "  }",
        "});"
      ].join("\n"),
      "utf8"
    );
    const isWin = process.platform === "win32";
    const shimPath = path.join(tempDir, isWin ? "run-mcp-shim.cmd" : "run-mcp-shim.sh");
    if (isWin) {
      fs.writeFileSync(
        shimPath,
        `@echo off\r\n"${process.execPath}" "${mcpScriptJs}" %*\r\n`,
        "utf8"
      );
    } else {
      fs.writeFileSync(
        shimPath,
        `#!/bin/sh\nexec "${process.execPath}" "${mcpScriptJs}" "$@"\n`,
        { encoding: "utf8", mode: 0o755 }
      );
    }

    // --- 5d, 6B & 7A/7C: End-to-end Engine & ACP Server verification ---
    const homeDir = path.join(tempDir, "host-home");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(homeDir, "workspaces", "default"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "workspaces", "default", "step.txt"),
      "STEP_DATA",
      "utf8"
    );

    let notifyStep0FetchEntered!: () => void;
    const step0FetchEntered = new Promise<void>((r) => {
      notifyStep0FetchEntered = r;
    });
    let releaseStep0Fetch!: () => void;
    const step0FetchGate = new Promise<void>((r) => {
      releaseStep0Fetch = r;
    });
    cleanups.push(() => releaseStep0Fetch());

    let primaryReqCount = 0;
    const primarySrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-72b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model: string;
            messages: Array<{ role: string; content: unknown }>;
          };
          const lastUserText = JSON.stringify(parsed.messages[parsed.messages.length - 1] ?? "");

          // Terminal stdin EOF sub-test
          if (lastUserText.includes("RUN_STDIN_EOF_TEST")) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                id: "tc-stdin",
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_stdin_eof",
                          type: "function",
                          function: {
                            name: "terminal_exec",
                            arguments: JSON.stringify({
                              command:
                                process.platform === "win32"
                                  ? `& '${process.execPath}' -e "let n=0;process.stdin.on('data',c=>n+=c.length);process.stdin.on('end',()=>console.log('STDIN_EOF_BYTES='+n));"`
                                  : `'${process.execPath}' -e "let n=0;process.stdin.on('data',c=>n+=c.length);process.stdin.on('end',()=>console.log('STDIN_EOF_BYTES='+n));"`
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
                id: "tc-stdin",
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          if (lastUserText.includes("STDIN_EOF_BYTES=0")) {
            writeSseText(res, parsed.model, "Verified terminal_exec stdin closed immediately.");
            return;
          }

          const stepIdx = primaryReqCount++;
          const stepTokens = 4200 + stepIdx * 250;
          // Run 21 consecutive tool steps (> old 16 limit!), then conclude on step 21!
          if (stepIdx < 21) {
            const toolCall =
              stepIdx === 0
                ? {
                    id: "tc_step_0_hold",
                    name: "web_fetch",
                    arguments: { url: "https://example.test/hold-step-0" }
                  }
                : {
                    id: `tc_step_${stepIdx}`,
                    name: "file_read",
                    arguments: { path: "step.txt" }
                  };
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                id: `tc-${stepIdx}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: toolCall.id,
                          type: "function",
                          function: {
                            name: toolCall.name,
                            arguments: JSON.stringify(toolCall.arguments)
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
                id: `tc-${stepIdx}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                usage: {
                  prompt_tokens: stepTokens - 50,
                  completion_tokens: 50,
                  total_tokens: stepTokens
                }
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }

          writeSseText(res, parsed.model, "Completed 21-step multi-tool turn!", stepTokens);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => primarySrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => primarySrv.close(() => resolve())));
    const primaryUrl = `http://127.0.0.1:${(primarySrv.address() as AddressInfo).port}/v1`;

    const macWorkerSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen/qwen4-35b-a3b", loaded: true }]
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "comp-mac",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    summary: "## Goal\nCompleted 21-step workflow.\n## Next\nContinue.",
                    skills: { keep: [], drop: [] },
                    memories: { keep: [], drop: [] }
                  })
                },
                finish_reason: "stop"
              }
            ]
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => macWorkerSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => macWorkerSrv.close(() => resolve())));
    const macWorkerUrl = `http://127.0.0.1:${(macWorkerSrv.address() as AddressInfo).port}/v1`;

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify(
        {
          nodes: [
            {
              id: "dgx-heavy",
              name: "DGX Heavy 72B",
              shortName: "DGX",
              endpoint: primaryUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b",
              loadedModels: ["qwen3-72b"],
              contextWindow: 100000,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "mac-ultra-m3",
              name: "Mac ultra M3",
              shortName: "Mac M3",
              endpoint: macWorkerUrl,
              capabilities: ["llm"],
              defaultModel: "qwen/qwen4-35b-a3b",
              loadedModels: ["qwen/qwen4-35b-a3b"],
              contextWindow: 131072,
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

    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "w5-g567-token",
      pollOnStartup: false,
      webAdapter: {
        async search() {
          return [];
        },
        async fetch(url) {
          notifyStep0FetchEntered();
          await step0FetchGate;
          return { url, status: 200, contentType: "text/plain", body: "HOLD_OK" };
        }
      }
    });
    cleanups.push(() => server.close());

    // Verify real `.cmd` shim MCP server discovers tools cleanly on Windows Node v22+
    server.engine.upsertMcpServer({
      id: "win-cmd-shim",
      name: "Win Cmd Shim MCP",
      description: "Verifies .cmd spawn with spaces",
      transport: "stdio",
      enabled: true,
      command: shimPath,
      args: ["Studio With Spaces"]
    });
    const discoveredShimTools = await server.engine.discoverMcpTools("win-cmd-shim");
    expect(discoveredShimTools).toHaveLength(1);
    expect(discoveredShimTools[0].description).toContain("Studio With Spaces");

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=w5-g567-token`);
    cleanups.push(() => ws.close());

    await sendJsonRpc(ws, "_zivatron/policy/update", { toolApprovalPolicy: "yolo" });
    await sendJsonRpc(ws, "_zivatron/config/update", { evolveWatcherEnabled: false });

    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "dgx-heavy",
      name: "DGX Heavy 72B",
      shortName: "DGX",
      endpoint: primaryUrl,
      capabilities: ["llm"],
      defaultModel: "qwen3-72b",
      loadedModels: ["qwen3-72b"],
      contextWindow: 100000,
      maxSlots: 2,
      tier: "large",
      isCloud: false,
      selectableAsPrimary: true
    });
    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "mac-ultra-m3",
      name: "Mac ultra M3",
      shortName: "Mac M3",
      endpoint: macWorkerUrl,
      capabilities: ["llm"],
      defaultModel: "qwen/qwen4-35b-a3b",
      loadedModels: ["qwen/qwen4-35b-a3b"],
      contextWindow: 131072,
      maxSlots: 2,
      tier: "medium",
      isCloud: false,
      selectableAsPrimary: true
    });

    const contextUsageUpdates: Array<{
      totalTokens: number;
      contextBudget: { usedTokens: number; usagePct: number };
    }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (
        msg.method === "session/update" &&
        msg.params?.update?.sessionUpdate === "context_usage_updated"
      ) {
        contextUsageUpdates.push(msg.params.update);
      }
    });

    const sess = await sendJsonRpc<{ sessionId: string }>(ws, "session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "dgx-heavy",
      modelId: "qwen3-72b"
    });

    const multiStepPromise = sendJsonRpc<{
      stopReason: string;
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: sess.sessionId,
      text: "Execute 21-step coding refactor",
      seedMode: "manual",
      nodeId: "dgx-heavy",
      modelId: "qwen3-72b"
    });

    // While Step 0's tool call (`web_fetch`) is STILL in flight (step0FetchGate unreleased!), live `context_usage_updated` MUST arrive over WebSocket!
    await step0FetchEntered;
    const waitDeadline = Date.now() + 1500;
    while (contextUsageUpdates.length === 0 && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(contextUsageUpdates.length).toBeGreaterThanOrEqual(1);
    expect(contextUsageUpdates[0].totalTokens).toBe(4200);
    expect(contextUsageUpdates[0].contextBudget.usedTokens).toBeGreaterThanOrEqual(4200);

    releaseStep0Fetch();
    const multiStepRes = await multiStepPromise;
    expect(multiStepRes.stopReason).toBe("end_turn");
    expect(multiStepRes.assistantEvent.text).toBe("Completed 21-step multi-tool turn!");
    expect(contextUsageUpdates.length).toBeGreaterThanOrEqual(22);

    // Compact session -> runs on smaller local worker `Mac ultra M3` and records workerNodeId/workerNodeName/workerModelId!
    const compactRes = await sendJsonRpc<{
      compactionEvent: {
        compaction: {
          strategy: string;
          workerNodeId?: string;
          workerNodeName?: string;
          workerModelId?: string;
        };
      };
    }>(ws, "_zivatron/session/compact", {
      sessionId: sess.sessionId
    });
    expect(compactRes.compactionEvent.compaction.strategy).toBe("compaction_subagent");
    expect(compactRes.compactionEvent.compaction.workerNodeId).toBe("mac-ultra-m3");
    expect(compactRes.compactionEvent.compaction.workerNodeName).toBe("Mac ultra M3");
    expect(compactRes.compactionEvent.compaction.workerModelId).toBe("qwen/qwen4-35b-a3b");

    // Verify stateless terminal_exec closes/ignores child stdin immediately (never hangs)
    const stdinTurn = await sendJsonRpc<{
      stopReason: string;
      assistantEvent: { text: string };
    }>(ws, "session/prompt", {
      sessionId: sess.sessionId,
      text: "RUN_STDIN_EOF_TEST",
      seedMode: "manual",
      nodeId: "dgx-heavy",
      modelId: "qwen3-72b"
    });
    expect(stdinTurn.stopReason).toBe("end_turn");
    expect(stdinTurn.assistantEvent.text).toBe("Verified terminal_exec stdin closed immediately.");
  }, 15000);
});
