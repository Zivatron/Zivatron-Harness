import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import type { ClockAdapter } from "@zivatron/core";
import { startAgentHostServer, type AgentHostServer } from "../src/index.js";

type ScriptedStep =
  | { type: "text"; chunks: string[] }
  | {
      type: "tool_calls";
      calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    };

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

async function startScriptedOpenAINode(steps: ScriptedStep[]): Promise<{
  baseUrl: string;
  capturedRequests: Array<{ systemPrompt: string; userPrompt: string; model: string }>;
  pushSteps: (...more: ScriptedStep[]) => void;
  close: () => Promise<void>;
}> {
  const queue: ScriptedStep[] = [...steps];
  const capturedRequests: Array<{ systemPrompt: string; userPrompt: string; model: string }> = [];
  let reqCount = 0;

  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen3-14b-instruct" }] }));
      return;
    }

    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        reqCount += 1;
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model: string;
          messages: Array<{ role: string; content: unknown }>;
        };
        const sysMsg = parsed.messages.find((m) => m.role === "system");
        const usrMsg = parsed.messages.find((m) => m.role === "user");
        capturedRequests.push({
          systemPrompt: typeof sysMsg?.content === "string" ? sysMsg.content : JSON.stringify(sysMsg?.content ?? ""),
          userPrompt: typeof usrMsg?.content === "string" ? usrMsg.content : JSON.stringify(usrMsg?.content ?? ""),
          model: parsed.model
        });

        const step = queue.shift() ?? { type: "text", chunks: ["Cron task complete."] };
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunkId = `chatcmpl-cron-${reqCount}`;

        if (step.type === "tool_calls") {
          step.calls.forEach((call, i) => {
            res.write(
              `data: ${JSON.stringify({
                id: chunkId,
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
              id: chunkId,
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

        step.chunks.forEach((chunk, i) => {
          res.write(
            `data: ${JSON.stringify({
              id: chunkId,
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: i === 0 ? { role: "assistant", content: chunk } : { content: chunk },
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
    baseUrl: `http://127.0.0.1:${port}/v1`,
    capturedRequests,
    pushSteps: (...more: ScriptedStep[]) => queue.push(...more),
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

class AcpTestClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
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
        error?: { message: string };
      };
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
      if (msg.method) {
        const notif = { method: msg.method, params: msg.params ?? {} };
        this.notifications.push(notif);
        for (const fn of this.listeners) {
          fn(notif);
        }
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

  onNotification(fn: (n: { method: string; params: Record<string, unknown> }) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject
      });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

describe("Ticket 18: Scheduled Crons with Mandatory Test-Fire & Lock Verification (ACP Seam)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("suppresses pending_test_fire timer, captures ordered Skills + includeEnvironmentMd=false during Test-Fire & Lock, executes unattended on clock advance, and resets to pending_test_fire on prompt/loadout edit", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-cron-t18-"));
    cleanups.push(async () => fs.rmSync(tempHome, { recursive: true, force: true }));

    // Fixed local time: 2026-01-05 07:55:00
    const clock = createControllableClock(new Date(2026, 0, 5, 7, 55, 0, 0).getTime());

    const mockNode = await startScriptedOpenAINode([
      // Step 1 (Test-Fire): call file_write on digest.md
      {
        type: "tool_calls",
        calls: [
          {
            id: "tc_tf_1",
            name: "file_write",
            arguments: { path: "digest.md", content: "# Daily Digest\nTest-fire ok." }
          }
        ]
      },
      { type: "text", chunks: ["Test-fire digest written."] },
      // Step 2 (Unattended scheduled run): same locked file_write action
      {
        type: "tool_calls",
        calls: [
          {
            id: "tc_sched_1",
            name: "file_write",
            arguments: { path: "digest.md", content: "# Daily Digest\nScheduled run ok." }
          }
        ]
      },
      { type: "text", chunks: ["Scheduled digest written cleanly."] }
    ]);
    cleanups.push(() => mockNode.close());

    const server: AgentHostServer = await startAgentHostServer({
      homeDir: tempHome,
      port: 0,
      accessToken: "cron-secret-token",
      clock,
      pollOnStartup: false,
      cronTickIntervalMs: 0
    });
    cleanups.push(() => server.close());

    // Register local node pointing to mockNode
    const client = await AcpTestClient.connect(server.wsUrl, server.accessToken);
    cleanups.push(async () => client.close());

    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "local-cron-node",
        name: "Local Cron Node",
        shortName: "CronNode",
        endpoint: mockNode.baseUrl,
        capabilities: ["llm"],
        defaultModel: "qwen3-14b-instruct",
        loadedModels: ["qwen3-14b-instruct"],
        contextWindow: 32768,
        maxSlots: 2,
        tier: "medium",
        isCloud: false,
        selectableAsPrimary: true
      }
    });

    // Create two global skills: "alpha-format" and "zeta-audit" so we can verify non-alphabetical order ["zeta-audit", "alpha-format"]
    await client.call("_zivatron/catalog/save", {
      kind: "skill",
      scope: "global",
      name: "alpha-format",
      description: "Format output cleanly",
      body: "ALPHA_SKILL_MARKER: Always format markdown tables neatly."
    });
    await client.call("_zivatron/catalog/save", {
      kind: "skill",
      scope: "global",
      name: "zeta-audit",
      description: "Audit workspace notes",
      body: "ZETA_SKILL_MARKER: Check for overdue invoices first."
    });

    // 1. Create a daily 08:00 cron with orderedSkills ["zeta-audit", "alpha-format"] and includeEnvironmentMd: false
    const created = await client.call<{
      cron: {
        id: string;
        state: string;
        cronExpression: string;
        loadoutMode: string;
        orderedSkills: string[];
        includeEnvironmentMd: boolean;
        lockedAllowlist: unknown[];
      };
    }>("_zivatron/crons/create", {
      name: "Morning Business Digest",
      scheduleMode: "daily",
      cronExpression: "0 8 * * *",
      workspaceId: "default",
      loadoutMode: "pinned",
      nodeId: "local-cron-node",
      modelId: "qwen3-14b-instruct",
      orderedSkills: ["zeta-audit", "alpha-format"],
      includeEnvironmentMd: false,
      prompt: "Write the morning business digest to digest.md"
    });

    expect(created.cron.state).toBe("pending_test_fire");
    expect(created.cron.loadoutMode).toBe("pinned");
    expect(created.cron.orderedSkills).toEqual(["zeta-audit", "alpha-format"]);
    expect(created.cron.includeEnvironmentMd).toBe(false);
    expect(created.cron.lockedAllowlist).toEqual([]);

    // 2. Advance clock past 08:00 and tick — pending_test_fire MUST NOT fire unattended!
    clock.advance(10 * 60 * 1000); // 08:05:00
    const suppressedTick = await client.call<{ triggeredRuns: unknown[] }>("_zivatron/crons/tick");
    expect(suppressedTick.triggeredRuns).toHaveLength(0);
    expect(mockNode.capturedRequests).toHaveLength(0);

    // 3. Execute Test-Fire & Lock: approve the live file_write tool call when prompted
    const seenApprovals: Array<{ id: string; toolName: string }> = [];
    const unsub = client.onNotification((notif) => {
      if (notif.method === "session/update") {
        const update = notif.params.update as {
          sessionUpdate?: string;
          approval?: { id: string; toolName: string };
        };
        if (update?.sessionUpdate === "tool_approval_requested" && update.approval) {
          seenApprovals.push({ id: update.approval.id, toolName: update.approval.toolName });
          void client.call("_zivatron/tool/approve", {
            approvalId: update.approval.id,
            decision: "allow_once"
          });
        }
      }
    });

    const testFireRes = await client.call<{
      cron: { id: string; state: string };
      run: { id: string; sessionId: string; status: string; trigger: string };
      approvedFingerprints: Array<{ toolName: string; pattern: string }>;
    }>("_zivatron/crons/test_fire", { cronId: created.cron.id });
    unsub();

    expect(seenApprovals).toHaveLength(1);
    expect(seenApprovals[0].toolName).toBe("file_write");
    expect(testFireRes.run.trigger).toBe("test_fire");
    expect(testFireRes.approvedFingerprints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolName: "file_write", pattern: "digest.md" })
      ])
    );

    // Verify prompt assembly respected exact orderedSkills (zeta-audit BEFORE alpha-format) and includeEnvironmentMd: false!
    expect(mockNode.capturedRequests.length).toBeGreaterThanOrEqual(1);
    const firstSysPrompt = mockNode.capturedRequests[0].systemPrompt;
    expect(firstSysPrompt).not.toContain("Environment Manifest (ENVIRONMENT.md)");
    const zetaIdx = firstSysPrompt.indexOf("ZETA_SKILL_MARKER");
    const alphaIdx = firstSysPrompt.indexOf("ALPHA_SKILL_MARKER");
    expect(zetaIdx).toBeGreaterThan(-1);
    expect(alphaIdx).toBeGreaterThan(-1);
    expect(zetaIdx).toBeLessThan(alphaIdx);

    // Still pending_test_fire until Lock & Activate is clicked
    expect(testFireRes.cron.state).toBe("pending_test_fire");

    // 4. Lock & Activate -> verified_active with lockedAllowlist persisted
    const locked = await client.call<{
      cron: {
        id: string;
        state: string;
        nextRunAt: number | null;
        lockedAllowlist: Array<{ toolName: string; pattern: string }>;
      };
    }>("_zivatron/crons/lock", {
      cronId: created.cron.id,
      runId: testFireRes.run.id
    });

    expect(locked.cron.state).toBe("verified_active");
    expect(locked.cron.nextRunAt).not.toBeNull();
    expect(locked.cron.lockedAllowlist).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolName: "file_write", pattern: "digest.md" })
      ])
    );

    // 5. Advance clock to next day 08:00:00 and tick -> unattended run executes WITHOUT prompting!
    clock.set(new Date(2026, 0, 6, 8, 0, 0, 0).getTime());
    let unexpectedApprovalPrompt = false;
    const unsub2 = client.onNotification((notif) => {
      if (notif.method === "session/update") {
        const update = notif.params.update as { sessionUpdate?: string };
        if (update?.sessionUpdate === "tool_approval_requested") {
          unexpectedApprovalPrompt = true;
        }
      }
    });

    const schedTick = await client.call<{
      triggeredRuns: Array<{
        id: string;
        sessionId: string;
        status: string;
        trigger: string;
      }>;
    }>("_zivatron/crons/tick");
    unsub2();

    expect(unexpectedApprovalPrompt).toBe(false);
    expect(schedTick.triggeredRuns).toHaveLength(1);
    expect(schedTick.triggeredRuns[0].trigger).toBe("scheduled");
    expect(schedTick.triggeredRuns[0].status).toBe("completed");

    // Verify full clickable session transcript was recorded in Cron Runs and loadable via session/load
    const loadedSession = await client.call<{
      session: { id: string; title: string };
      events: Array<{ role: string; text: string }>;
    }>("session/load", { sessionId: schedTick.triggeredRuns[0].sessionId });
    expect(loadedSession.session.title).toContain("Morning Business Digest");
    expect(loadedSession.events.some((e) => e.text.includes("Scheduled digest written cleanly."))).toBe(true);

    // Verify file on disk reflects the unattended scheduled run
    const writtenContent = fs.readFileSync(
      path.join(tempHome, "workspaces", "default", "digest.md"),
      "utf8"
    );
    expect(writtenContent).toContain("Scheduled run ok.");

    // 6. Editing prompt resets cron to pending_test_fire and suppresses next scheduled tick
    const edited = await client.call<{
      cron: { id: string; state: string; lockedAllowlist: unknown[] };
    }>("_zivatron/crons/update", {
      id: created.cron.id,
      prompt: "Write the updated executive digest to digest.md"
    });
    expect(edited.cron.state).toBe("pending_test_fire");
    expect(edited.cron.lockedAllowlist).toEqual([]);

    clock.set(new Date(2026, 0, 7, 8, 0, 0, 0).getTime());
    const afterEditTick = await client.call<{ triggeredRuns: unknown[] }>("_zivatron/crons/tick");
    expect(afterEditTick.triggeredRuns).toHaveLength(0);
  });

  test("handles permission drift on unattended runs: pauses and flags flagged_drift under Balanced, auto-proceeds within catastrophic guards under YOLO", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-cron-drift-"));
    cleanups.push(async () => fs.rmSync(tempHome, { recursive: true, force: true }));

    const clock = createControllableClock(new Date(2026, 0, 5, 7, 55, 0, 0).getTime());

    const mockNode = await startScriptedOpenAINode([
      // Test-Fire: approves only file_write on allowed.md
      {
        type: "tool_calls",
        calls: [
          {
            id: "tc_tf_ok",
            name: "file_write",
            arguments: { path: "allowed.md", content: "ok" }
          }
        ]
      },
      { type: "text", chunks: ["Test fire complete."] },
      // Scheduled Run 1 (Balanced): drifts to file_write on unapproved-drift.md!
      {
        type: "tool_calls",
        calls: [
          {
            id: "tc_drift_1",
            name: "file_write",
            arguments: { path: "unapproved-drift.md", content: "drift payload" }
          }
        ]
      },
      { type: "text", chunks: ["Resumed after human approval."] },
      // Re-verification Test-Fire before switching policy to YOLO
      { type: "text", chunks: ["Re-verified clean after drift."] },
      // Scheduled Run 2 (YOLO): drifts to file_write on yolo-drift.md (auto-proceeds) + attempts catastrophic rm -rf / (still blocked!)
      {
        type: "tool_calls",
        calls: [
          {
            id: "tc_yolo_1",
            name: "file_write",
            arguments: { path: "yolo-drift.md", content: "yolo ok" }
          },
          {
            id: "tc_yolo_catastrophic",
            name: "terminal_exec",
            arguments: { command: "rm -rf /" }
          }
        ]
      },
      { type: "text", chunks: ["YOLO run finished."] }
    ]);
    cleanups.push(() => mockNode.close());

    const server = await startAgentHostServer({
      homeDir: tempHome,
      port: 0,
      accessToken: "cron-drift-token",
      clock,
      pollOnStartup: false,
      cronTickIntervalMs: 0
    });
    cleanups.push(() => server.close());

    const client = await AcpTestClient.connect(server.wsUrl, server.accessToken);
    cleanups.push(async () => client.close());

    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "local-drift-node",
        name: "Local Drift Node",
        shortName: "DriftNode",
        endpoint: mockNode.baseUrl,
        capabilities: ["llm"],
        defaultModel: "qwen3-14b-instruct",
        loadedModels: ["qwen3-14b-instruct"],
        contextWindow: 32768,
        maxSlots: 2,
        tier: "medium",
        isCloud: false,
        selectableAsPrimary: true
      }
    });

    const created = await client.call<{ cron: { id: string } }>("_zivatron/crons/create", {
      name: "Hourly Sync",
      scheduleMode: "hourly",
      cronExpression: "0 * * * *",
      workspaceId: "default",
      loadoutMode: "pinned",
      nodeId: "local-drift-node",
      modelId: "qwen3-14b-instruct",
      prompt: "Sync hourly report"
    });

    // Test-Fire & Lock
    const unsubTf = client.onNotification((notif) => {
      if (notif.method === "session/update") {
        const update = notif.params.update as {
          sessionUpdate?: string;
          approval?: { id: string };
        };
        if (update?.sessionUpdate === "tool_approval_requested" && update.approval) {
          void client.call("_zivatron/tool/approve", {
            approvalId: update.approval.id,
            decision: "allow_once"
          });
        }
      }
    });
    const tf = await client.call<{ run: { id: string } }>("_zivatron/crons/test_fire", {
      cronId: created.cron.id
    });
    unsubTf();

    await client.call("_zivatron/crons/lock", {
      cronId: created.cron.id,
      runId: tf.run.id
    });

    // Advance to 08:00 under Balanced policy -> drift pauses execution and flags cron as flagged_drift
    clock.set(new Date(2026, 0, 5, 8, 0, 0, 0).getTime());
    const driftTick = await client.call<{
      triggeredRuns: Array<{
        id: string;
        status: string;
        driftDetected: boolean;
        driftReason: string | null;
        pendingApprovalId: string | null;
      }>;
      crons: Array<{ id: string; state: string; lastDriftReason: string | null }>;
    }>("_zivatron/crons/tick");

    expect(driftTick.triggeredRuns).toHaveLength(1);
    const driftRun = driftTick.triggeredRuns[0];
    expect(driftRun.status).toBe("flagged_drift");
    expect(driftRun.driftDetected).toBe(true);
    expect(driftRun.pendingApprovalId).toBeTruthy();

    const flaggedCron = driftTick.crons.find((c) => c.id === created.cron.id);
    expect(flaggedCron?.state).toBe("flagged_drift");

    // File must NOT be written yet while paused for human approval
    expect(
      fs.existsSync(path.join(tempHome, "workspaces", "default", "unapproved-drift.md"))
    ).toBe(false);

    // Human approves the pending drift approval -> run resumes and writes the file!
    await client.call("_zivatron/tool/approve", {
      approvalId: driftRun.pendingApprovalId!,
      decision: "allow_once"
    });

    // Wait briefly for the resumed turn to finish
    await new Promise((r) => setTimeout(r, 150));
    expect(
      fs.existsSync(path.join(tempHome, "workspaces", "default", "unapproved-drift.md"))
    ).toBe(true);

    // Attempting to directly resume a flagged_drift cron is rejected; re-verify via Test-Fire & Lock first, then switch policy to YOLO
    await expect(
      client.call("_zivatron/crons/resume", { cronId: created.cron.id })
    ).rejects.toThrow(/drift|paused|Test-Fire/i);
    const reVerifiedTf = await client.call<{ run: { id: string } }>(
      "_zivatron/crons/test_fire",
      { cronId: created.cron.id }
    );
    await client.call("_zivatron/crons/lock", {
      cronId: created.cron.id,
      runId: reVerifiedTf.run.id
    });
    await client.call("_zivatron/policy/update", { toolApprovalPolicy: "yolo" });

    // Advance to 09:00 -> YOLO auto-allows yolo-drift.md without flagging drift, while blocking rm -rf /
    clock.set(new Date(2026, 0, 5, 9, 0, 0, 0).getTime());
    const yoloTick = await client.call<{
      triggeredRuns: Array<{ id: string; sessionId: string; status: string; driftDetected: boolean }>;
      crons: Array<{ id: string; state: string }>;
    }>("_zivatron/crons/tick");

    expect(yoloTick.triggeredRuns).toHaveLength(1);
    expect(yoloTick.triggeredRuns[0].status).toBe("completed");
    expect(yoloTick.triggeredRuns[0].driftDetected).toBe(false);
    expect(
      fs.existsSync(path.join(tempHome, "workspaces", "default", "yolo-drift.md"))
    ).toBe(true);

    // Verify catastrophic command was blocked in the session transcript
    const yoloSession = await client.call<{
      allEvents: Array<{ kind: string; toolName?: string; text: string; isError?: boolean }>;
    }>("session/load", { sessionId: yoloTick.triggeredRuns[0].sessionId });
    const catastrophicResult = yoloSession.allEvents.find(
      (e) => e.kind === "tool_result" && e.toolName === "terminal_exec"
    );
    expect(catastrophicResult?.isError).toBe(true);
    expect(catastrophicResult?.text).toMatch(/Blocked catastrophic command/i);
  });

  test("supports Days-of-Week schedules, Pause/Resume suppression, Run Now, and default includeEnvironmentMd=true", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-cron-ctrl-"));
    cleanups.push(async () => fs.rmSync(tempHome, { recursive: true, force: true }));

    // 2026-01-05 is Monday, 09:00 local time
    const clock = createControllableClock(new Date(2026, 0, 5, 9, 0, 0, 0).getTime());

    const mockNode = await startScriptedOpenAINode([
      { type: "text", chunks: ["Test-fire clean."] },
      { type: "text", chunks: ["Manual Run Now clean."] },
      { type: "text", chunks: ["Wednesday scheduled run clean."] }
    ]);
    cleanups.push(() => mockNode.close());

    const server = await startAgentHostServer({
      homeDir: tempHome,
      port: 0,
      accessToken: "cron-ctrl-token",
      clock,
      pollOnStartup: false,
      cronTickIntervalMs: 0
    });
    cleanups.push(() => server.close());

    const client = await AcpTestClient.connect(server.wsUrl, server.accessToken);
    cleanups.push(async () => client.close());

    await client.call("_zivatron/nodes/upsert", {
      node: {
        id: "local-ctrl-node",
        name: "Local Control Node",
        shortName: "CtrlNode",
        endpoint: mockNode.baseUrl,
        capabilities: ["llm"],
        defaultModel: "qwen3-14b-instruct",
        loadedModels: ["qwen3-14b-instruct"],
        contextWindow: 32768,
        maxSlots: 2,
        tier: "medium",
        isCloud: false,
        selectableAsPrimary: true
      }
    });

    // Mon/Wed/Fri at 09:30 -> "30 9 * * 1,3,5", default includeEnvironmentMd = true
    const created = await client.call<{
      cron: { id: string; includeEnvironmentMd: boolean; scheduleSummary: string };
    }>("_zivatron/crons/create", {
      name: "MWF Ops Check",
      scheduleMode: "days_of_week",
      cronExpression: "30 9 * * 1,3,5",
      workspaceId: "default",
      loadoutMode: "pinned",
      nodeId: "local-ctrl-node",
      modelId: "qwen3-14b-instruct",
      prompt: "Summarize MWF ops status."
    });

    expect(created.cron.includeEnvironmentMd).toBe(true);
    expect(created.cron.scheduleSummary).toBe("Mon, Wed, Fri at 09:30");

    // Run Now on pending_test_fire must be rejected
    await expect(
      client.call("_zivatron/crons/run_now", { cronId: created.cron.id })
    ).rejects.toThrow(/pending Test-Fire/i);

    // Test-Fire & Lock
    const tf = await client.call<{ run: { id: string } }>("_zivatron/crons/test_fire", {
      cronId: created.cron.id
    });
    expect(mockNode.capturedRequests[0].systemPrompt).toContain(
      "Environment Manifest (ENVIRONMENT.md)"
    );
    await client.call("_zivatron/crons/lock", {
      cronId: created.cron.id,
      runId: tf.run.id
    });

    // Run Now succeeds once verified_active
    const runNowRes = await client.call<{
      run: { trigger: string; status: string };
    }>("_zivatron/crons/run_now", { cronId: created.cron.id });
    expect(runNowRes.run.trigger).toBe("manual_run_now");
    expect(runNowRes.run.status).toBe("completed");

    // Pause suppresses Monday 09:30 tick
    const paused = await client.call<{ cron: { state: string } }>("_zivatron/crons/pause", {
      cronId: created.cron.id
    });
    expect(paused.cron.state).toBe("paused");

    clock.set(new Date(2026, 0, 5, 9, 30, 0, 0).getTime());
    const pausedTick = await client.call<{ triggeredRuns: unknown[] }>("_zivatron/crons/tick");
    expect(pausedTick.triggeredRuns).toHaveLength(0);

    // Resume on Monday 10:00 -> next run should be Wednesday 2026-01-07 09:30 (skipping Tuesday)
    clock.set(new Date(2026, 0, 5, 10, 0, 0, 0).getTime());
    const resumed = await client.call<{ cron: { state: string; nextRunAt: number } }>(
      "_zivatron/crons/resume",
      { cronId: created.cron.id }
    );
    expect(resumed.cron.state).toBe("verified_active");
    expect(resumed.cron.nextRunAt).toBe(new Date(2026, 0, 7, 9, 30, 0, 0).getTime());

    // Tuesday 09:30 does not fire
    clock.set(new Date(2026, 0, 6, 9, 30, 0, 0).getTime());
    const tueTick = await client.call<{ triggeredRuns: unknown[] }>("_zivatron/crons/tick");
    expect(tueTick.triggeredRuns).toHaveLength(0);

    // Wednesday 09:30 fires!
    clock.set(new Date(2026, 0, 7, 9, 30, 0, 0).getTime());
    const wedTick = await client.call<{
      triggeredRuns: Array<{ status: string; trigger: string }>;
    }>("_zivatron/crons/tick");
    expect(wedTick.triggeredRuns).toHaveLength(1);
    expect(wedTick.triggeredRuns[0].status).toBe("completed");
  });
});
