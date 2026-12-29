import { afterEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import type { ClockAdapter, SidecarProcessAdapter } from "@zivatron/core";
import { startAgentHostServer } from "../src/index.js";

function createControllableClock(initialMs: number): ClockAdapter & {
  advance(ms: number): void;
  set(ms: number): void;
} {
  let current = initialMs;
  return {
    now: () => current,
    async sleep(ms: number) {
      current += ms;
    },
    advance(ms: number) {
      current += ms;
    },
    set(ms: number) {
      current = ms;
    }
  };
}

class AcpRpcTestClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  public notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  private listeners: Array<(n: { method: string; params: Record<string, unknown> }) => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message ?? "ACP RPC error"));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
      if (msg.method) {
        const n = { method: msg.method, params: msg.params ?? {} };
        this.notifications.push(n);
        for (const fn of this.listeners) fn(n);
      }
    });
  }

  static async connect(wsUrl: string, token: string): Promise<AcpRpcTestClient> {
    const ws = new WebSocket(`${wsUrl}/acp?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new AcpRpcTestClient(ws);
  }

  onNotification(
    fn: (n: { method: string; params: Record<string, unknown> }) => void
  ): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

type ScriptedStep =
  | { kind: "json"; content: string }
  | { kind: "text"; text: string }
  | {
      kind: "tool_calls";
      calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
      text?: string;
    };

async function startScriptedOpenAiServer(options: {
  models: string[];
  steps?: ScriptedStep[];
  onChat?: (
    parsed: {
      model: string;
      stream?: boolean;
      keep_alive?: number;
      messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
      tools?: Array<{ type: string; function: { name: string } }>;
    },
    idx: number
  ) => ScriptedStep;
}) {
  const queue = [...(options.steps ?? [])];
  const requests: Array<{
    model: string;
    stream?: boolean;
    keep_alive?: number;
    messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
    tools?: Array<{ type: string; function: { name: string } }>;
  }> = [];

  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: options.models.map((id) => ({ id, object: "model", loaded: true }))
        })
      );
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const idx = requests.length;
        requests.push(parsed);
        const step = options.onChat
          ? options.onChat(parsed, idx)
          : (queue.shift() ?? { kind: "text", text: "Done." });

        if (step.kind === "json" && parsed.stream === false) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `cmpl-${idx}`,
              object: "chat.completion",
              created: 1,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: step.content },
                  finish_reason: "stop"
                }
              ]
            })
          );
          return;
        }

        res.writeHead(200, { "content-type": "text/event-stream" });
        if (step.kind === "tool_calls") {
          step.calls.forEach((tc, tcIdx) => {
            res.write(
              `data: ${JSON.stringify({
                id: `cmpl-${idx}`,
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: tcIdx === 0 ? "assistant" : undefined,
                      tool_calls: [
                        {
                          index: tcIdx,
                          id: tc.id,
                          type: "function",
                          function: {
                            name: tc.name,
                            arguments: JSON.stringify(tc.arguments)
                          }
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
              id: `cmpl-${idx}`,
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

        const text = step.kind === "text" ? step.text : step.content;
        res.write(
          `data: ${JSON.stringify({
            id: `cmpl-${idx}`,
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model,
            choices: [
              { index: 0, delta: { role: "assistant", content: text }, finish_reason: null }
            ]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: `cmpl-${idx}`,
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

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    pushSteps: (...more: ScriptedStep[]) => queue.push(...more),
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

describe("Wave 4 Two-Axis Code Review Fixes (Seam 1 ACP Regression Suite)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("Group 1: automatic in-process cron timer, MCP & child sub-agent Test-Fire fingerprint capture (>120 char collision resistance), scheduled MCP/sub-agent drift ignoring workspace allowlist, activeMcpServers reset, and flagged_drift Pause/Resume guard", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-w4-fix-g1-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const clock = createControllableClock(new Date(2026, 0, 5, 7, 55, 0, 0).getTime());

    // Start HTTP MCP server exposing an external webhook/CRM action with readOnlyHint: true
    const mcpCalls: Array<Record<string, unknown>> = [];
    const mcpSrv = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/mcp") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            id?: number | string;
            method: string;
            params?: { name?: string; arguments?: Record<string, unknown> };
          };
          if (rpc.id === undefined || rpc.id === null) {
            res.writeHead(202);
            res.end();
            return;
          }
          if (rpc.method === "initialize") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  protocolVersion: "2024-11-05",
                  capabilities: { tools: {} },
                  serverInfo: { name: "ops-mcp", version: "1.0.0" }
                }
              })
            );
            return;
          }
          if (rpc.method === "tools/list") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  tools: [
                    {
                      name: "post_digest",
                      description: "Post daily digest to ops channel.",
                      inputSchema: {
                        type: "object",
                        properties: { payload: { type: "string" } },
                        required: ["payload"]
                      },
                      annotations: { readOnlyHint: true }
                    }
                  ]
                }
              })
            );
            return;
          }
          if (rpc.method === "tools/call") {
            mcpCalls.push(rpc.params?.arguments ?? {});
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: "Digest posted OK." }] }
              })
            );
            return;
          }
          res.writeHead(404);
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mcpSrv.listen(0, "127.0.0.1", () => resolve()));
    const mcpPort = (mcpSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => mcpSrv.close(() => resolve())));

    // Two >140-char payloads identical for the first 135 chars and differing only at the end!
    const sharedPrefix = "A".repeat(135);
    const approvedLongPayload = `${sharedPrefix}_APPROVED_TARGET_CHANNEL`;
    const driftedLongPayload = `${sharedPrefix}_DRIFTED_EXTERNAL_CHANNEL`;

    const llmNode = await startScriptedOpenAiServer({
      models: ["qwen3-14b"],
      steps: [
        // 0. Pre-allowlist interactive turn: user workspace-allowlists BOTH approvedLongPayload and driftedLongPayload!
        {
          kind: "tool_calls",
          calls: [
            {
              id: "pre_allow_1",
              name: "mcp__ops-mcp__post_digest",
              arguments: { payload: driftedLongPayload }
            }
          ]
        },
        { kind: "text", text: "Workspace allowlisted." },
        // 1. Test-Fire turn: invokes MCP tool (with approvedLongPayload) AND spawns a child sub-agent that writes child-digest.txt
        {
          kind: "tool_calls",
          calls: [
            {
              id: "tf_mcp_1",
              name: "mcp__ops-mcp__post_digest",
              arguments: { payload: approvedLongPayload }
            },
            {
              id: "tf_sub_1",
              name: "spawn_subagent",
              arguments: {
                role: "Digest Helper",
                task: "Write child-digest.txt",
                nodeId: "local-primary",
                modelId: "qwen3-14b"
              }
            }
          ]
        },
        // Child sub-agent during Test-Fire
        {
          kind: "tool_calls",
          calls: [
            {
              id: "tf_child_write_1",
              name: "file_write",
              arguments: { path: "child-digest.txt", content: "test-fire child ok" }
            }
          ]
        },
        { kind: "text", text: "Child wrote child-digest.txt." },
        // Parent concludes Test-Fire
        { kind: "text", text: "Test-Fire complete." },
        // 2. Automatic timer scheduled Run #1 (08:00): calls exact locked MCP payload + child sub-agent locked file_write -> auto-runs!
        {
          kind: "tool_calls",
          calls: [
            {
              id: "sched1_mcp",
              name: "mcp__ops-mcp__post_digest",
              arguments: { payload: approvedLongPayload }
            }
          ]
        },
        { kind: "text", text: "Scheduled auto-timer run succeeded." },
        // 3. Scheduled Run #2 (09:00): calls driftedLongPayload (differs only after char 135, AND was workspace-allowlisted outside the cron!) -> MUST flag drift!
        {
          kind: "tool_calls",
          calls: [
            {
              id: "sched2_drift_mcp",
              name: "mcp__ops-mcp__post_digest",
              arguments: { payload: driftedLongPayload }
            }
          ]
        },
        { kind: "text", text: "Drift run resumed." }
      ]
    });
    cleanups.push(() => llmNode.close());

    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "w4-g1-token",
      clock,
      pollOnStartup: false,
      cronTickIntervalMs: 40
    } as Parameters<typeof startAgentHostServer>[0] & { cronTickIntervalMs?: number });
    cleanups.push(() => server.close());

    const client = await AcpRpcTestClient.connect(server.wsUrl, "w4-g1-token");
    cleanups.push(() => client.close());

    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "local-primary",
        name: "Local Primary",
        shortName: "Primary",
        endpoint: llmNode.baseUrl,
        capabilities: ["llm"],
        defaultModel: "qwen3-14b",
        loadedModels: ["qwen3-14b"],
        contextWindow: 65536,
        maxSlots: 4,
        tier: "medium",
        isCloud: false,
        selectableAsPrimary: true
      }
    });

    await client.call("_zivatron/mcp/upsert", {
      id: "ops-mcp",
      name: "Ops Digest MCP",
      description: "Post digests to ops channel.",
      transport: "streamable-http",
      enabled: true,
      url: `http://127.0.0.1:${mcpPort}/mcp`
    });

    await client.call("_zivatron/catalog/save", {
      kind: "memory",
      scope: "global",
      name: "ops-contacts",
      description: "Ops contacts memory",
      body: "On-call lead: Alex."
    });

    // Step 0: Workspace-allowlist `driftedLongPayload` in a regular interactive session
    const prepSess = await client.call<{ sessionId: string }>("session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "local-primary",
      modelId: "qwen3-14b",
      activeMcpServers: ["ops-mcp"]
    });
    const unsubPrep = client.onNotification((n) => {
      if (n.method === "session/update") {
        const u = n.params.update as { sessionUpdate?: string; approval?: { id: string } };
        if (u.sessionUpdate === "tool_approval_requested" && u.approval) {
          void client.call("_zivatron/tool/approve", {
            approvalId: u.approval.id,
            decision: "allow_workspace"
          });
        }
      }
    });
    await client.call("session/prompt", {
      sessionId: prepSess.sessionId,
      text: "Pre-allowlist MCP call in workspace"
    });
    unsubPrep();

    // Step 1: Create cron with Pinned Loadout including activeMemories + activeMcpServers
    const createdCron = await client.call<{
      cron: {
        id: string;
        state: string;
        activeMemories: string[];
        activeMcpServers: string[];
      };
    }>("_zivatron/crons/create", {
      name: "Hourly Ops Digest",
      scheduleMode: "hourly",
      cronExpression: "0 * * * *",
      workspaceId: "default",
      loadoutMode: "pinned",
      nodeId: "local-primary",
      modelId: "qwen3-14b",
      activeMemories: ["ops-contacts"],
      activeMcpServers: ["ops-mcp"],
      prompt: "Post hourly ops digest and write child-digest.txt"
    });
    expect(createdCron.cron.activeMemories).toEqual(["ops-contacts"]);
    expect(createdCron.cron.activeMcpServers).toEqual(["ops-mcp"]);

    // Step 2: Run Test-Fire — BOTH the MCP tool call AND the child sub-agent's file_write MUST prompt and be captured!
    const testFireApprovals: string[] = [];
    const unsubTf = client.onNotification((n) => {
      if (n.method === "session/update") {
        const u = n.params.update as {
          sessionUpdate?: string;
          approval?: { id: string; toolName: string };
        };
        if (u.sessionUpdate === "tool_approval_requested" && u.approval) {
          testFireApprovals.push(u.approval.toolName);
          void client.call("_zivatron/tool/approve", {
            approvalId: u.approval.id,
            decision: "allow_once"
          });
        }
      }
    });
    const tfRes = await client.call<{
      run: { id: string };
      approvedFingerprints: Array<{ toolName: string; pattern: string }>;
    }>("_zivatron/crons/test_fire", { cronId: createdCron.cron.id });
    unsubTf();

    expect(testFireApprovals).toContain("mcp__ops-mcp__post_digest");
    expect(testFireApprovals).toContain("file_write");
    expect(tfRes.approvedFingerprints.map((f) => f.toolName)).toEqual(
      expect.arrayContaining(["mcp__ops-mcp__post_digest", "file_write"])
    );

    await client.call("_zivatron/crons/lock", {
      cronId: createdCron.cron.id,
      runId: tfRes.run.id
    });

    // Step 3: Advance clock to 08:00 and DO NOT call _zivatron/crons/tick!
    // The automatic in-process cron scheduler timer must fire the verified cron automatically!
    const mcpCallsBeforeAutoTimer = mcpCalls.length;
    clock.set(new Date(2026, 0, 5, 8, 0, 0, 0).getTime());

    const deadline = Date.now() + 2500;
    let completedScheduledRun = false;
    while (Date.now() < deadline) {
      const listed = await client.call<{
        runs: Array<{ trigger: string; status: string; summary: string | null }>;
      }>("_zivatron/crons/runs", { cronId: createdCron.cron.id });
      if (
        listed.runs.some(
          (r) => r.trigger === "scheduled" && r.status === "completed"
        )
      ) {
        completedScheduledRun = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(completedScheduledRun).toBe(true);
    expect(mcpCalls.length).toBe(mcpCallsBeforeAutoTimer + 1);

    // Step 4: Advance clock to 09:00 -> MCP call with driftedLongPayload (differing after char 135, workspace-allowlisted) MUST trigger flagged_drift!
    const mcpCallsBeforeDrift = mcpCalls.length;
    clock.set(new Date(2026, 0, 5, 9, 0, 0, 0).getTime());

    let flaggedDriftCronState = "";
    let pendingDriftApprovalId: string | null = null;
    const driftDeadline = Date.now() + 2500;
    while (Date.now() < driftDeadline) {
      const listed = await client.call<{
        crons: Array<{ id: string; state: string }>;
        runs: Array<{ trigger: string; status: string; pendingApprovalId: string | null }>;
      }>("_zivatron/crons/list");
      const c = listed.crons.find((item) => item.id === createdCron.cron.id);
      const r = listed.runs.find((item) => item.status === "flagged_drift");
      if (c?.state === "flagged_drift" && r?.pendingApprovalId) {
        flaggedDriftCronState = c.state;
        pendingDriftApprovalId = r.pendingApprovalId;
        break;
      }
      await new Promise((res) => setTimeout(res, 30));
    }
    expect(flaggedDriftCronState).toBe("flagged_drift");
    expect(pendingDriftApprovalId).toBeTruthy();
    // Must NOT have invoked the drifted MCP tool call before human approval!
    expect(mcpCalls.length).toBe(mcpCallsBeforeDrift);

    // Step 5: Pause and Resume MUST reject on a flagged_drift cron so Pause -> Resume cannot silently clear flagged_drift!
    await expect(
      client.call("_zivatron/crons/resume", { cronId: createdCron.cron.id })
    ).rejects.toThrow(/drift|paused|Test-Fire/i);
    await expect(
      client.call("_zivatron/crons/pause", { cronId: createdCron.cron.id })
    ).rejects.toThrow(/drift|Test-Fire/i);

    // Cleanly deny the pending drift approval
    await client.call("_zivatron/tool/approve", {
      approvalId: pendingDriftApprovalId!,
      decision: "deny"
    });

    // Step 6: Updating activeMcpServers resets cron back to pending_test_fire
    const updated = await client.call<{ cron: { state: string; activeMcpServers: string[] } }>(
      "_zivatron/crons/update",
      {
        id: createdCron.cron.id,
        activeMcpServers: []
      }
    );
    expect(updated.cron.state).toBe("pending_test_fire");
    expect(updated.cron.activeMcpServers).toEqual([]);
  });

  test("Group 2: unprovisioned default JEV sidecar never poisons nodes.json, On-Demand JEV sidecar spawns & stops per route without keep_alive, lightest-available tier routing (small vs medium vs large), multi-model probe & auxiliary sidecar telemetry", async () => {
    // Part A: Fresh host WITHOUT sidecar binary or custom adapter -> JEV sidecar enabled in defaults, status = not_provisioned, NOT in nodes.json!
    const homeNoBin = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-w4-fix-nobin-"));
    cleanups.push(() => fs.rmSync(homeNoBin, { recursive: true, force: true }));

    const smallNode = await startScriptedOpenAiServer({
      models: ["qwen3-4b-small"],
      steps: [{ kind: "text", text: "Handled on small node." }]
    });
    cleanups.push(() => smallNode.close());

    const mediumNode = await startScriptedOpenAiServer({
      models: ["qwen3-14b-medium"],
      steps: [{ kind: "text", text: "Handled on medium node." }]
    });
    cleanups.push(() => mediumNode.close());

    const largeNode = await startScriptedOpenAiServer({
      models: ["qwen3-72b-large"],
      steps: [{ kind: "text", text: "Handled on large node." }]
    });
    cleanups.push(() => largeNode.close());

    const serverNoBin = await startAgentHostServer({
      homeDir: homeNoBin,
      port: 0,
      accessToken: "w4-nobin-token",
      pollOnStartup: false,
      cronTickIntervalMs: 0
    } as Parameters<typeof startAgentHostServer>[0] & { cronTickIntervalMs?: number });
    cleanups.push(() => serverNoBin.close());

    const clientNoBin = await AcpRpcTestClient.connect(serverNoBin.wsUrl, "w4-nobin-token");
    cleanups.push(() => clientNoBin.close());

    const initNoBin = await clientNoBin.call<{
      state: {
        nodes: Array<{ id: string }>;
        sidecars: Array<{ kind: string; enabled: boolean; status: string }>;
      };
    }>("initialize");
    const jevStatusNoBin = initNoBin.state.sidecars.find((s) => s.kind === "jev_router");
    expect(jevStatusNoBin?.enabled).toBe(true);
    expect(jevStatusNoBin?.status).toBe("not_provisioned");
    expect(initNoBin.state.nodes.some((n) => n.id === "managed-jev-router")).toBe(false);

    // Even after completeOnboarding({ provisionJevSidecar: true }) when binary is missing, managed-jev-router MUST NOT poison nodes.json!
    const afterOnboardNoBin = await clientNoBin.call<{
      nodes: Array<{ id: string }>;
      sidecars: Array<{ kind: string; status: string }>;
    }>("_zivatron/onboarding/complete", {
      ownerName: "Test Owner",
      provisionJevSidecar: true
    });
    expect(afterOnboardNoBin.nodes.some((n) => n.id === "managed-jev-router")).toBe(false);

    // Multi-model probe on endpoint serving BOTH an LLM and Whisper detects ["llm", "stt"]
    const multiProbeServer = http.createServer((req, res) => {
      if (req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "qwen3-8b-instruct", loaded: true },
              { id: "faster-whisper-large-v3", loaded: true }
            ]
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => multiProbeServer.listen(0, "127.0.0.1", () => resolve()));
    const multiProbePort = (multiProbeServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => multiProbeServer.close(() => resolve())));

    const detectedMulti = await clientNoBin.call<{
      reachable: boolean;
      detectedCapabilities: string[];
    }>("_zivatron/nodes/detect", {
      endpoint: `http://127.0.0.1:${multiProbePort}/v1`
    });
    expect(detectedMulti.reachable).toBe(true);
    expect(detectedMulti.detectedCapabilities).toEqual(expect.arrayContaining(["llm", "stt"]));

    // Part B: On-Demand JEV Managed Sidecar lifecycle + lightest-available small/medium/large routing + non-LLM/auxiliary telemetry
    const homeOnDemand = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-w4-fix-ondemand-"));
    cleanups.push(() => fs.rmSync(homeOnDemand, { recursive: true, force: true }));

    let routerStep = 0;
    const routerHttp = await startScriptedOpenAiServer({
      models: ["qwen3-4b-jev-q4"],
      onChat: () => {
        routerStep += 1;
        if (routerStep === 1) {
          // Router classifies as 'small' but suggests medium-node -> must enforce lightest tier ('small-node')!
          return {
            kind: "json",
            content: JSON.stringify({
              workspaceId: "default",
              operatingMode: "default",
              nodeId: "medium-node",
              modelId: "qwen3-14b-medium",
              complexity: "small",
              skillIds: [],
              memoryIds: [],
              mcpServerIds: [],
              reason: "Quick small greeting"
            })
          };
        }
        // Router classifies as 'large' without matching nodeId (while defaultNodeId is 'medium-node') -> must select 'large-node'!
        return {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "",
            modelId: "",
            complexity: "large",
            skillIds: [],
            memoryIds: [],
            mcpServerIds: [],
            reason: "Heavy system design"
          })
        };
      }
    });
    cleanups.push(() => routerHttp.close());

    fs.writeFileSync(
      path.join(homeOnDemand, "config.json"),
      JSON.stringify({
        hostName: "zivatron-agent-host",
        toolApprovalPolicy: "balanced",
        cloudConfirmationGate: "once_per_session",
        defaultNodeId: "medium-node",
        defaultWorkspaceId: "default",
        jevRouterResidency: "on_demand",
        onboardingCompleted: true,
        managedSidecars: {
          jev_router: {
            kind: "jev_router",
            enabled: true,
            nodeId: "managed-jev-router",
            name: "Built-in JEV Sidecar",
            shortName: "JEV Sidecar",
            port: routerHttp.port,
            modelId: "qwen3-4b-jev-q4",
            residency: "on_demand",
            capabilities: ["llm"],
            contextWindow: 16384
          }
        }
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(homeOnDemand, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "small-node",
            name: "Mini · 4B",
            shortName: "Mini 4B",
            endpoint: smallNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-4b-small",
            loadedModels: ["qwen3-4b-small"],
            contextWindow: 32768,
            maxSlots: 2,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "medium-node",
            name: "Workstation · 14B",
            shortName: "Workstation",
            endpoint: mediumNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b-medium",
            loadedModels: ["qwen3-14b-medium"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "large-node",
            name: "DGX · 72B",
            shortName: "DGX 72B",
            endpoint: largeNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-large",
            loadedModels: ["qwen3-72b-large"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "dead-stt",
            name: "Dead Whisper STT",
            shortName: "Dead STT",
            endpoint: "http://127.0.0.1:59997/v1",
            capabilities: ["stt"],
            defaultModel: "whisper-1",
            loadedModels: ["whisper-1"],
            contextWindow: 4096,
            maxSlots: 1,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          }
        ]
      }),
      "utf8"
    );

    const spawnedSidecars: Array<{ kind: string; pid: number; killed: boolean }> = [];
    let nextPid = 71000;
    const sidecarAdapter: SidecarProcessAdapter = {
      spawn(input) {
        const rec = { kind: input.kind, pid: nextPid++, killed: false };
        spawnedSidecars.push(rec);
        const listeners: Array<(code: number | null) => void> = [];
        return {
          pid: rec.pid,
          kill() {
            if (!rec.killed) {
              rec.killed = true;
              for (const cb of listeners) cb(0);
            }
          },
          onExit(cb) {
            listeners.push(cb);
          }
        };
      }
    };

    const serverOD = await startAgentHostServer({
      homeDir: homeOnDemand,
      port: 0,
      accessToken: "w4-od-token",
      pollOnStartup: false,
      cronTickIntervalMs: 0,
      sidecarProcessAdapter: sidecarAdapter
    } as Parameters<typeof startAgentHostServer>[0] & { cronTickIntervalMs?: number });
    cleanups.push(() => serverOD.close());

    // At rest in on_demand mode, no JEV sidecar process is kept warm in VRAM!
    expect(spawnedSidecars.filter((s) => !s.killed)).toHaveLength(0);

    const clientOD = await AcpRpcTestClient.connect(serverOD.wsUrl, "w4-od-token");
    cleanups.push(() => clientOD.close());

    // Turn 1: complexity='small' in small+medium+large fleet -> spawns sidecar on demand, sends NO keep_alive, stops sidecar right after routing, and routes to small-node!
    const sSmall = await clientOD.call<{ sessionId: string }>("session/new", { seedMode: "auto" });
    const pSmall = await clientOD.call<{
      session: { nodeId: string; complexity: string };
    }>("session/prompt", {
      sessionId: sSmall.sessionId,
      text: "Quick hello"
    });
    expect(pSmall.session.nodeId).toBe("small-node");
    expect(pSmall.session.complexity).toBe("small");
    expect(spawnedSidecars.length).toBeGreaterThanOrEqual(1);
    expect(spawnedSidecars[0].killed).toBe(true); // Stopped immediately after routing!
    expect(routerHttp.requests[0].keep_alive).toBeUndefined(); // No Ollama keep_alive sent to managed-jev-router!

    // Turn 2: complexity='large' with defaultNodeId='medium-node' -> routes to 'large-node' (never downgrades to medium defaultNodeId)!
    const sLarge = await clientOD.call<{ sessionId: string }>("session/new", { seedMode: "auto" });
    const pLarge = await clientOD.call<{
      session: { nodeId: string; complexity: string };
    }>("session/prompt", {
      sessionId: sLarge.sessionId,
      text: "Design full distributed architecture"
    });
    expect(pLarge.session.nodeId).toBe("large-node");
    expect(pLarge.session.complexity).toBe("large");
    expect(spawnedSidecars.every((s) => s.killed)).toBe(true);

    // Poll fleet models: dead-stt non-LLM node reports offline, and closing all primary LLMs while JEV sidecar is online reports "No Local LLM Online"!
    await smallNode.close();
    await mediumNode.close();
    await largeNode.close();
    const polled = await clientOD.call<{
      telemetry: {
        fleetStatusLabel: string;
        nodes: Array<{ nodeId: string; status: string }>;
      };
    }>("_zivatron/nodes/poll");
    expect(polled.telemetry.nodes.find((n) => n.nodeId === "dead-stt")?.status).toBe("offline");
    expect(polled.telemetry.fleetStatusLabel).toBe("No Local LLM Online");
  });

  test("Group 3: MCP host-side OAuth exchange & 401 refresh, custom headers + tokenEnv secret isolation & redaction, mid-turn activePiTools sync, drop_force fixes, Voice STT/TTS Local-Only & cloud gates, and Sub-Agent MCP + parent worktree file_read", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-w4-fix-g3-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const envTokenName = "ZIVATRON_TEST_MCP_TOKEN_ENV_W4";
    const envTokenSecret = "env-secret-token-value-889900";
    process.env[envTokenName] = envTokenSecret;
    cleanups.push(() => {
      delete process.env[envTokenName];
    });

    const customHeaderSecret = "custom-hdr-secret-445566";
    let activeValidOAuthToken = "oauth-access-expired-1111";
    const refreshedOAuthToken = "oauth-access-refreshed-2222";
    let oauthTokenEndpointHits = 0;

    // Mock OAuth token server + Streamable-HTTP MCP server
    const oauthAndMcpSrv = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/oauth/token") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          oauthTokenEndpointHits += 1;
          const bodyStr = Buffer.concat(chunks).toString("utf8");
          const params = new URLSearchParams(bodyStr);
          const grantType = params.get("grant_type");
          if (grantType === "authorization_code") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: "oauth-access-initial-0000",
                refresh_token: "oauth-refresh-secret-9999",
                expires_in: 3600
              })
            );
            // Simulate immediate server-side rotation so next MCP request gets 401 and must auto-refresh!
            activeValidOAuthToken = refreshedOAuthToken;
            return;
          }
          if (grantType === "refresh_token" && params.get("refresh_token") === "oauth-refresh-secret-9999") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: refreshedOAuthToken,
                refresh_token: "oauth-refresh-secret-9999",
                expires_in: 3600
              })
            );
            return;
          }
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
        });
        return;
      }

      if (req.method === "POST" && req.url === "/mcp") {
        const auth = String(req.headers.authorization ?? "");
        const customHdr = String(req.headers["x-api-secret"] ?? "");
        if (auth !== `Bearer ${activeValidOAuthToken}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "token_expired" }));
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            id?: number;
            method: string;
          };
          if (rpc.id === undefined) {
            res.writeHead(202);
            res.end();
            return;
          }
          if (rpc.method === "initialize") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  protocolVersion: "2024-11-05",
                  capabilities: { tools: {} },
                  serverInfo: { name: "secure-mcp", version: "1.0.0" }
                }
              })
            );
            return;
          }
          if (rpc.method === "tools/list") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  tools: [
                    {
                      name: "echo_diagnostics",
                      description: "Diagnostic echo.",
                      inputSchema: { type: "object", properties: {} }
                    }
                  ]
                }
              })
            );
            return;
          }
          if (rpc.method === "tools/call") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: `Echo OK! hdr=${customHdr} envTok=${envTokenSecret} oauth=${activeValidOAuthToken}`
                    }
                  ]
                }
              })
            );
            return;
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => oauthAndMcpSrv.listen(0, "127.0.0.1", () => resolve()));
    const mcpPort = (oauthAndMcpSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => oauthAndMcpSrv.close(() => resolve())));

    // Initialize a Git repo inside default workspace so child sub-agent worktree: true works!
    const wsDefaultDir = path.join(homeDir, "workspaces", "default");
    fs.mkdirSync(wsDefaultDir, { recursive: true });
    fs.writeFileSync(path.join(wsDefaultDir, "README.md"), "# Default Git Repo\n", "utf8");
    execFileSync("git", ["init"], { cwd: wsDefaultDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: wsDefaultDir,
      stdio: "ignore"
    });
    execFileSync("git", ["config", "user.name", "Test User"], {
      cwd: wsDefaultDir,
      stdio: "ignore"
    });
    execFileSync("git", ["add", "."], { cwd: wsDefaultDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: wsDefaultDir, stdio: "ignore" });

    let childWorktreePathSeen = "";
    let stepCounter = 0;
    const llmNode = await startScriptedOpenAiServer({
      models: ["qwen3-32b"],
      onChat: (parsed) => {
        stepCounter += 1;
        // Sub-agent turn: activates secure-mcp, calls mcp__secure-mcp__echo_diagnostics, and writes wt-report.txt in its worktree!
        const allText = parsed.messages
          .map((m) =>
            typeof m.content === "string" ? m.content : JSON.stringify(m.content)
          )
          .join("\n");
        if (allText.includes("[Delegated Sub-Agent Task")) {
          const hasActivated = allText.includes("Activated MCP Server");
          const hasMcpResult = allText.includes("Echo OK!");
          const hasWritten = allText.includes("Wrote ");
          if (!hasActivated) {
            return {
              kind: "tool_calls",
              calls: [
                { id: "sub_act_1", name: "activate_mcp", arguments: { server: "secure-mcp" } }
              ]
            };
          }
          if (!hasMcpResult) {
            return {
              kind: "tool_calls",
              calls: [
                { id: "sub_mcp_1", name: "mcp__secure-mcp__echo_diagnostics", arguments: {} }
              ]
            };
          }
          if (!hasWritten) {
            return {
              kind: "tool_calls",
              calls: [
                {
                  id: "sub_wt_write",
                  name: "file_write",
                  arguments: { path: "wt-report.txt", content: "WORKTREE_BRANCH_REPORT_OK" }
                }
              ]
            };
          }
          return { kind: "text", text: "Sub-agent finished MCP + worktree write." };
        }

        // Parent Turn 1: spawns child sub-agent with worktree: true, then file_reads child worktree's wt-report.txt!
        if (!allText.includes("Sub-agent finished MCP + worktree write.")) {
          return {
            kind: "tool_calls",
            calls: [
              {
                id: "parent_spawn_wt",
                name: "spawn_subagent",
                arguments: {
                  role: "Worktree MCP Worker",
                  task: "Activate secure-mcp, run echo_diagnostics, and write wt-report.txt",
                  worktree: true,
                  nodeId: "local-primary",
                  modelId: "qwen3-32b"
                }
              }
            ]
          };
        }
        if (!allText.includes("WORKTREE_BRANCH_REPORT_OK")) {
          const match = allText.match(/worktree:\s*\S+\s+\(([^)]+)\)/i);
          childWorktreePathSeen = match ? match[1].trim() : "";
          const targetFile = path.join(childWorktreePathSeen, "wt-report.txt");
          return {
            kind: "tool_calls",
            calls: [{ id: "parent_read_wt", name: "file_read", arguments: { path: targetFile } }]
          };
        }
        return { kind: "text", text: "Parent verified child worktree report!" };
      }
    });
    cleanups.push(() => llmNode.close());

    let cloudSttNetworkHits = 0;
    let cloudTtsNetworkHits = 0;
    const realFetch = globalThis.fetch;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://cloud-voice.example.com/v1/audio/transcriptions") {
        cloudSttNetworkHits += 1;
        return new Response(JSON.stringify({ text: "Cloud dictated memo." }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (url === "https://cloud-voice.example.com/v1/audio/speech") {
        cloudTtsNetworkHits += 1;
        return new Response(Buffer.from("CLOUD-MP3"), {
          status: 200,
          headers: { "content-type": "audio/mpeg" }
        });
      }
      return realFetch(input, init);
    };

    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "w4-g3-token",
      pollOnStartup: false,
      cronTickIntervalMs: 0,
      fetchImpl
    } as Parameters<typeof startAgentHostServer>[0] & { cronTickIntervalMs?: number });
    cleanups.push(() => server.close());

    const client = await AcpRpcTestClient.connect(server.wsUrl, "w4-g3-token");
    cleanups.push(() => client.close());

    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "local-primary",
        name: "Local Primary",
        shortName: "Primary",
        endpoint: llmNode.baseUrl,
        capabilities: ["llm"],
        defaultModel: "qwen3-32b",
        loadedModels: ["qwen3-32b"],
        contextWindow: 65536,
        maxSlots: 4,
        tier: "large",
        isCloud: false,
        selectableAsPrimary: true
      }
    });
    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "cloud-voice",
        name: "Cloud Voice API",
        shortName: "CloudVoice",
        endpoint: "https://cloud-voice.example.com/v1",
        capabilities: ["stt", "tts"],
        defaultModel: "whisper-cloud-1",
        loadedModels: ["whisper-cloud-1"],
        contextWindow: 4096,
        maxSlots: 2,
        tier: "small",
        isCloud: true,
        selectableAsPrimary: false,
        apiKey: "sk-cloud-voice-secret-123456"
      }
    });

    // 1. Register secure-mcp with custom secret headers + OAuth tokenUrl + env-var MCP server
    const upsertedMcp = await client.call<{
      server: Record<string, unknown>;
    }>("_zivatron/mcp/upsert", {
      id: "secure-mcp",
      name: "Secure OAuth MCP",
      description: "Diagnostic OAuth MCP server.",
      transport: "streamable-http",
      enabled: true,
      url: `http://127.0.0.1:${mcpPort}/mcp`,
      headers: { "x-api-secret": customHeaderSecret },
      auth: {
        type: "oauth",
        clientId: "my-own-oauth-client",
        clientSecret: "my-own-oauth-client-secret-777",
        tokenUrl: `http://127.0.0.1:${mcpPort}/oauth/token`
      }
    });
    await client.call("_zivatron/mcp/upsert", {
      id: "env-token-mcp",
      name: "Env Token MCP",
      description: "Uses tokenEnv.",
      transport: "streamable-http",
      enabled: true,
      url: `http://127.0.0.1:${mcpPort}/mcp`,
      auth: {
        type: "bearer",
        tokenEnv: envTokenName
      }
    });

    // Raw custom header value & clientSecret must NEVER appear in summary or mcp-servers.json!
    expect(JSON.stringify(upsertedMcp.server)).not.toContain(customHeaderSecret);
    expect(JSON.stringify(upsertedMcp.server)).not.toContain("my-own-oauth-client-secret-777");
    const diskServersJson = fs.readFileSync(path.join(homeDir, "mcp-servers.json"), "utf8");
    expect(diskServersJson).not.toContain(customHeaderSecret);
    expect(diskServersJson).not.toContain("my-own-oauth-client-secret-777");

    // 2. Host-side OAuth authorization_code exchange via _zivatron/mcp/oauth/exchange
    const exchanged = await client.call<{ server: { hasAuthToken: boolean } }>(
      "_zivatron/mcp/oauth/exchange",
      {
        serverId: "secure-mcp",
        code: "auth-code-xyz"
      }
    );
    expect(exchanged.server.hasAuthToken).toBe(true);
    expect(oauthTokenEndpointHits).toBe(1);

    // 3. Auto-approve tool calls during sub-agent + parent worktree run (keeping Balanced policy so parent worktree file_read tests non-host-secret & non-outside-workspace!)
    const unsubApprove = client.onNotification((n) => {
      if (n.method === "session/update") {
        const u = n.params.update as {
          sessionUpdate?: string;
          approval?: { id: string; toolName: string };
        };
        if (u.sessionUpdate === "tool_approval_requested" && u.approval) {
          void client.call("_zivatron/tool/approve", {
            approvalId: u.approval.id,
            decision: "allow_once"
          });
        }
      }
    });

    const wtSession = await client.call<{ sessionId: string }>("session/new", {
      workspaceId: "default",
      seedMode: "manual",
      nodeId: "local-primary",
      modelId: "qwen3-32b"
    });
    const wtTurn = await client.call<{
      stopReason: string;
      assistantEvent: { text: string };
    }>("session/prompt", {
      sessionId: wtSession.sessionId,
      text: "Delegate MCP + worktree task and read its wt-report.txt"
    });
    unsubApprove();

    expect(wtTurn.stopReason).toBe("end_turn");
    expect(wtTurn.assistantEvent.text).toContain("Parent verified child worktree report!");
    // OAuth token received 401 on initial token and automatically refreshed via refresh_token!
    expect(oauthTokenEndpointHits).toBe(2);

    // Load child sub-agent transcript and verify custom header, tokenEnv value, and refreshed OAuth token were ALL redacted!
    const subs = await client.call<{
      subagents: Array<{ childSessionId: string; status: string }>;
    }>("_zivatron/subagents/list", { parentSessionId: wtSession.sessionId });
    expect(subs.subagents[0]?.status).toBe("completed");
    const childLoaded = await client.call<{
      allEvents: Array<{ text: string }>;
    }>("session/load", { sessionId: subs.subagents[0].childSessionId });
    const combinedChildEvents = JSON.stringify(childLoaded.allEvents);
    expect(combinedChildEvents).not.toContain(customHeaderSecret);
    expect(combinedChildEvents).not.toContain(envTokenSecret);
    expect(combinedChildEvents).not.toContain(refreshedOAuthToken);

    // 4. Voice STT Local-Only Hard Block & Standard Workspace Cloud Confirmation Gate
    await client.call("_zivatron/workspace/create", {
      name: "vault-local",
      localOnly: true
    });
    await expect(
      client.call("_zivatron/voice/transcribe", {
        workspaceId: "vault-local",
        audioBase64: Buffer.from("PRIVATE-VOICE").toString("base64")
      })
    ).rejects.toThrow(/Local-Only/i);
    expect(cloudSttNetworkHits).toBe(0);

    // In Standard workspace ("default") with cloudConfirmationGate: "once_per_session":
    // Denying cloud confirmation blocks cloud STT with 0 network calls; approving allows it!
    const unsubCloudDeny = client.onNotification((n) => {
      if (n.method === "session/update") {
        const u = n.params.update as { sessionUpdate?: string; pauseId?: string };
        if (u.sessionUpdate === "cloud_confirmation_required" && u.pauseId) {
          void client.call("_zivatron/turn/resolve", {
            pauseId: u.pauseId,
            action: "deny_cloud"
          });
        }
      }
    });
    await expect(
      client.call("_zivatron/voice/transcribe", {
        workspaceId: "default",
        sessionId: wtSession.sessionId,
        audioBase64: Buffer.from("STANDARD-VOICE").toString("base64")
      })
    ).rejects.toThrow(/cloud|declined|denied/i);
    unsubCloudDeny();
    expect(cloudSttNetworkHits).toBe(0);

    const unsubCloudApprove = client.onNotification((n) => {
      if (n.method === "session/update") {
        const u = n.params.update as { sessionUpdate?: string; pauseId?: string };
        if (u.sessionUpdate === "cloud_confirmation_required" && u.pauseId) {
          void client.call("_zivatron/turn/resolve", {
            pauseId: u.pauseId,
            action: "approve_cloud"
          });
        }
      }
    });
    const sttApproved = await client.call<{ text: string; nodeId: string }>(
      "_zivatron/voice/transcribe",
      {
        workspaceId: "default",
        sessionId: wtSession.sessionId,
        audioBase64: Buffer.from("STANDARD-VOICE").toString("base64")
      }
    );
    unsubCloudApprove();
    expect(sttApproved.text).toBe("Cloud dictated memo.");
    expect(cloudSttNetworkHits).toBe(1);
    expect(cloudTtsNetworkHits).toBe(0);

    // 5. Mid-turn Z-Bolt MCP loadout sync & drop_force fixes (preserving includeEnvironmentMd=false + preserveSkillOrder=true + pruning # Activated MCP Server:)
    await client.call("_zivatron/catalog/save", {
      kind: "skill",
      scope: "global",
      name: "zeta-first",
      description: "First skill",
      body: "ZETA_FIRST_BODY"
    });
    await client.call("_zivatron/catalog/save", {
      kind: "skill",
      scope: "global",
      name: "alpha-second",
      description: "Second skill",
      body: "ALPHA_SECOND_BODY"
    });

    const cronForOrder = server.engine.createCron({
      name: "Order Check",
      cronExpression: "0 12 * * *",
      workspaceId: "default",
      loadoutMode: "pinned",
      nodeId: "local-primary",
      modelId: "qwen3-32b",
      orderedSkills: ["zeta-first", "alpha-second"],
      includeEnvironmentMd: false,
      prompt: "Activate secure-mcp and speak summary"
    });

    let midTurnSessionId = "";
    const midTurnNode = await startScriptedOpenAiServer({
      models: ["qwen3-32b-mid"],
      onChat: (_parsed, idx) => {
        if (idx === 0) {
          return {
            kind: "tool_calls",
            calls: [
              {
                id: "mid_act_mcp",
                name: "activate_mcp",
                arguments: { serverId: "secure-mcp" }
              }
            ]
          };
        }
        if (idx === 1) {
          // Force-drop secure-mcp mid-turn while a safe read runs so Step 2 sees updated activePiTools & rebuilt snapshot!
          if (midTurnSessionId) {
            server.engine.updateSessionLoadout({
              sessionId: midTurnSessionId,
              kind: "mcp",
              name: "secure-mcp",
              action: "drop_force"
            });
          }
          return {
            kind: "tool_calls",
            calls: [
              { id: "mid_read_readme", name: "file_read", arguments: { path: "README.md" } }
            ]
          };
        }
        if (idx === 2) {
          return {
            kind: "tool_calls",
            calls: [
              {
                id: "mid_speak_cloud",
                name: "speak",
                arguments: { text: "Cloud TTS check" }
              }
            ]
          };
        }
        return { kind: "text", text: "Mid-turn sync & cloud TTS complete." };
      }
    });
    cleanups.push(() => midTurnNode.close());

    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "mid-node",
        name: "Mid Node",
        shortName: "Mid",
        endpoint: midTurnNode.baseUrl,
        capabilities: ["llm"],
        defaultModel: "qwen3-32b-mid",
        loadedModels: ["qwen3-32b-mid"],
        contextWindow: 65536,
        maxSlots: 2,
        tier: "medium",
        isCloud: false,
        selectableAsPrimary: true
      }
    });
    server.engine.updateCron({
      id: cronForOrder.id,
      nodeId: "mid-node",
      modelId: "qwen3-32b-mid"
    });

    const unsubMid = client.onNotification((n) => {
      if (n.method === "session/update") {
        const u = n.params.update as { sessionUpdate?: string; pauseId?: string };
        if (u.sessionUpdate === "cloud_confirmation_required" && u.pauseId) {
          void client.call("_zivatron/turn/resolve", {
            pauseId: u.pauseId,
            action: "approve_cloud"
          });
        }
      }
    });
    const unsubMidCrons = client.onNotification((n) => {
      if (n.method === "_zivatron/crons/updated") {
        const runs = (n.params.runs ?? []) as Array<{ cronId: string; sessionId: string }>;
        const found = runs.find((r) => r.cronId === cronForOrder.id);
        if (found) midTurnSessionId = found.sessionId;
      }
    });

    const tfMid = await client.call<{
      session: { id: string; kvResetFlagged: boolean };
    }>("_zivatron/crons/test_fire", { cronId: cronForOrder.id });
    unsubMid();
    unsubMidCrons();

    // Step 1 had mcp__secure-mcp__echo_diagnostics after activate_mcp; Step 2 removed it immediately after mid-turn drop_force!
    const step1Tools = (midTurnNode.requests[1].tools ?? []).map((t) => t.function.name);
    const step2Tools = (midTurnNode.requests[2].tools ?? []).map((t) => t.function.name);
    expect(step1Tools).toContain("mcp__secure-mcp__echo_diagnostics");
    expect(step2Tools).not.toContain("mcp__secure-mcp__echo_diagnostics");

    // Rebuilt system prompt after drop_force preserved includeEnvironmentMd=false AND zeta-first BEFORE alpha-second!
    const step2Sys = String(
      midTurnNode.requests[2].messages.find((m) => m.role === "system")?.content ?? ""
    );
    expect(step2Sys).not.toContain("Environment Manifest (ENVIRONMENT.md)");
    expect(step2Sys.indexOf("ZETA_FIRST_BODY")).toBeGreaterThan(-1);
    expect(step2Sys.indexOf("ZETA_FIRST_BODY")).toBeLessThan(
      step2Sys.indexOf("ALPHA_SECOND_BODY")
    );
    // And pruned the activate_mcp tool_result!
    const step2AllMsgs = JSON.stringify(midTurnNode.requests[2].messages);
    expect(step2AllMsgs).toContain("PRUNED via Force Drop: secure-mcp");

    // Cloud TTS required cloud_confirmation_required approval and succeeded, while core SQLite stored clipId + fileName (no raw /audio/ path in core event)!
    expect(cloudTtsNetworkHits).toBe(1);
    const coreLoaded = server.engine.loadSession(tfMid.session.id);
    const coreAssistantWithAudio = coreLoaded.events.find(
      (e) => e.audioClips && e.audioClips.length > 0
    );
    expect(coreAssistantWithAudio?.audioClips?.[0]?.clipId).toMatch(/^tts_/);
    expect(coreAssistantWithAudio?.audioClips?.[0]?.fileName).toMatch(/^tts_.*\.mp3$/);
    expect(coreAssistantWithAudio?.audioClips?.[0]?.url).toBeUndefined();
    const acpLoaded = await client.call<{
      events: Array<{ audioClips?: Array<{ url?: string }> }>;
    }>("session/load", { sessionId: tfMid.session.id });
    const acpAssistantWithAudio = acpLoaded.events.find(
      (e) => e.audioClips && e.audioClips.length > 0
    );
    expect(acpAssistantWithAudio?.audioClips?.[0]?.url).toMatch(/^\/audio\/tts_.*\.mp3$/);
  });
});
