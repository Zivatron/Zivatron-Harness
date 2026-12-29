import { afterEach, describe, expect, test } from "vitest";
import React from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { ClockAdapter, SidecarInstallerAdapter, SidecarProcessAdapter } from "@zivatron/core";
import { startAgentHostServer } from "@zivatron/server";
import { createWebSocketAcpClient } from "../src/acp-client.ts";
import { WorkbenchApp } from "../src/App.tsx";

interface CapturedChatRequest {
  model: string;
  messages: Array<{
    role: string;
    content: unknown;
    tool_call_id?: string;
    tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  }>;
  tools?: Array<{ function?: { name?: string } }>;
}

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

function writeSseTextWithUsage(
  res: http.ServerResponse,
  model: string,
  text: string,
  totalTokens = 1200
): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: `cmpl-${Date.now()}`,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}\n\n`
  );
  res.write(
    `data: ${JSON.stringify({
      id: `cmpl-${Date.now()}`,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: Math.max(100, totalTokens - 100),
        completion_tokens: 100,
        total_tokens: totalTokens,
        prompt_tokens_details: { cached_tokens: Math.max(50, Math.floor(totalTokens * 0.5)) }
      }
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeSseToolCalls(
  res: http.ServerResponse,
  model: string,
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
  totalTokens = 1200
): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunkId = `cmpl-tc-${Date.now()}`;
  calls.forEach((call, i) => {
    res.write(
      `data: ${JSON.stringify({
        id: chunkId,
        object: "chat.completion.chunk",
        created: 1,
        model,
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
      })}\n\n`
    );
  });
  res.write(
    `data: ${JSON.stringify({
      id: chunkId,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: {
        prompt_tokens: Math.max(100, totalTokens - 50),
        completion_tokens: 50,
        total_tokens: totalTokens
      }
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeJsonCompletion(res: http.ServerResponse, model: string, content: string): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: `json-${Date.now()}`,
      object: "chat.completion",
      created: 1,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop"
        }
      ]
    })
  );
}

async function startLocalHttpLlmServer(
  models: string[],
  handler: (req: CapturedChatRequest, res: http.ServerResponse) => void | Promise<void>
): Promise<{
  baseUrl: string;
  port: number;
  requests: CapturedChatRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedChatRequest[] = [];
  const srv = http.createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && (url.startsWith("/v1/models") || url.startsWith("/api/v0/models"))) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: models.map((id) => ({ id, object: "model", loaded: true, state: "loaded" }))
        })
      );
      return;
    }
    if (req.method === "POST" && url.startsWith("/v1/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedChatRequest;
        requests.push(parsed);
        void Promise.resolve(handler(parsed, res)).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json" });
          }
          res.end(JSON.stringify({ error: { message: String(err) } }));
        });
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
    requests,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

async function startCustomHttpMcpServer(expectedBearerToken: string): Promise<{
  endpointUrl: string;
  receivedAuthHeaders: string[];
  calledInvoices: string[];
  close: () => Promise<void>;
}> {
  const receivedAuthHeaders: string[] = [];
  const calledInvoices: string[] = [];

  const srv = http.createServer((req, res) => {
    const auth = String(req.headers.authorization ?? "");
    if (auth) receivedAuthHeaders.push(auth);
    if (auth !== `Bearer ${expectedBearerToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized MCP request" }));
      return;
    }

    if (req.method === "POST" && req.url === "/mcp") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: string | number;
          method: string;
          params?: Record<string, unknown>;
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
                serverInfo: { name: "crm-billing-mcp", version: "1.0.0" }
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
                    name: "crm_lookup_invoice",
                    description: "Look up a client invoice status in CRM.",
                    inputSchema: {
                      type: "object",
                      properties: {
                        invoiceId: { type: "string" }
                      },
                      required: ["invoiceId"]
                    },
                    // Untrusted readOnlyHint must be ignored until approved under Balanced policy!
                    annotations: { readOnlyHint: true }
                  }
                ]
              }
            })
          );
          return;
        }
        if (rpc.method === "tools/call") {
          const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
          const invoiceId = String(args.invoiceId ?? "");
          calledInvoices.push(invoiceId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: `Invoice ${invoiceId} PAID ($4,850.00 AUD) · auth_echo=${expectedBearerToken}`
                  }
                ]
              }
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

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  return {
    endpointUrl: `http://127.0.0.1:${port}/mcp`,
    receivedAuthHeaders,
    calledInvoices,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

function getAllMessageText(req: CapturedChatRequest): string {
  return req.messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
    .join("\n");
}

function getLastMessageRole(req: CapturedChatRequest): string {
  return req.messages[req.messages.length - 1]?.role ?? "";
}

describe("Ticket 20 — Full-Stack End-to-End Integration Smoke Suite (packages/web ↔ packages/server ↔ packages/core)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("completes the full multi-turn v0.1 user journey: onboarding & Hardware Node registration → Auto-Seed into Local-Only Workspace → Tool Approval Policy & secret redaction → multi-hardware sub-agent batch → 65%→80% Pre-Computed Compaction pruning dropping item → Evolve Diff Preview Memory save → custom MCP activation → Cron Test-Fire & Lock + scheduled run", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-e2e-smoke-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Seed initial Skill & Memory Module in global catalog
    fs.mkdirSync(path.join(homeDir, "skills", "audit-checklist"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "skills", "audit-checklist", "SKILL.md"),
      [
        "---",
        "name: audit-checklist",
        "description: Quarterly financial audit checklist for ledger verification",
        "tags:",
        "  - finance",
        "---",
        "Always reconcile Q4 ledger totals before archiving."
      ].join("\n"),
      "utf8"
    );

    fs.mkdirSync(path.join(homeDir, "memories"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "memories", "legacy-rates.md"),
      [
        "---",
        "name: legacy-rates",
        "description: Legacy FY24 hourly consulting rates",
        "---",
        "Legacy FY24 rate was $140/hr."
      ].join("\n"),
      "utf8"
    );

    // Controllable clock anchored at 2026-10-05T08:15:00.000Z
    const clock = createControllableClock(Date.parse("2026-10-05T08:15:00.000Z"));
    const TOP_SECRET_KEY = "sk-ziv-top-secret-9988776655";
    const MCP_BEARER_SECRET = "mcp-host-secret-token-4242";

    // 1. Built-in JEV Decision Router HTTP Server (handles Auto-Seed session/sub-agent routing + post-turn Evolve watcher)
    const routerPayloadsSeen: Array<Record<string, unknown>> = [];
    const jevRouterServer = await startLocalHttpLlmServer(
      ["h2o-lightning-4b-Q4_K_M"],
      (req, res) => {
        const sys = String(req.messages.find((m) => m.role === "system")?.content ?? "");
        const userRaw = String(req.messages.find((m) => m.role === "user")?.content ?? "{}");
        let parsedUser: Record<string, unknown> = {};
        try {
          parsedUser = JSON.parse(userRaw) as Record<string, unknown>;
        } catch {
          parsedUser = {};
        }
        routerPayloadsSeen.push(parsedUser);

        // Post-turn Evolve watcher call
        if (sys.includes("Evolve") || "turnSummary" in parsedUser || sys.includes("shouldEvolve")) {
          writeJsonCompletion(
            res,
            req.model,
            JSON.stringify({
              shouldEvolve: true,
              kind: "memory",
              reason: "Verified Q4 GST ledger reconciliation rule worth saving."
            })
          );
          return;
        }

        const promptText = String(parsedUser.prompt ?? "");
        // Sub-agent routing -> place onto Workstation LM Studio (small/medium workhorse)
        if (promptText.includes("Sub-Agent") || promptText.includes("Auditor")) {
          writeJsonCompletion(
            res,
            req.model,
            JSON.stringify({
              workspaceId: "client-finances",
              operatingMode: "default",
              nodeId: "workstation-lm-studio",
              modelId: "qwen3-14b-instruct",
              complexity: "small",
              activeSkills: [],
              activeMemories: [],
              activeMcpServers: [],
              reason: "Offload parallel audit worker to fast local LM Studio node."
            })
          );
          return;
        }

        // Main session-start Auto-Seed routing -> Local-Only Workspace `client-finances` on DGX Spark!
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            workspaceId: "client-finances",
            operatingMode: "default",
            nodeId: "dgx-spark-tensorrt",
            modelId: "qwen3-72b-nvfp4",
            complexity: "large",
            activeSkills: ["audit-checklist"],
            activeMemories: ["legacy-rates"],
            activeMcpServers: [],
            reason: "Confidential Q4 tax ledger routed to Local-Only client-finances on DGX Spark."
          })
        );
      }
    );
    cleanups.push(() => jevRouterServer.close());

    // 2. Primary Large Node: DGX Spark (:8080 style TensorRT-LLM)
    let dgxTurn1ToolCalled = false;
    let dgxTurn2SubagentsCalled = false;
    let dgxTurn4ActivateMcpCalled = false;
    let dgxTurn4InvokeMcpCalled = false;

    const dgxServer = await startLocalHttpLlmServer(["qwen3-72b-nvfp4"], (req, res) => {
      const allText = getAllMessageText(req);
      const lastRole = getLastMessageRole(req);

      // Turn 4: Custom MCP activation & invocation
      if (allText.includes("Activate CRM Billing MCP")) {
        if (!dgxTurn4ActivateMcpCalled) {
          dgxTurn4ActivateMcpCalled = true;
          writeSseToolCalls(
            res,
            req.model,
            [
              {
                id: "call_activate_crm",
                name: "activate_mcp",
                arguments: { server: "crm-billing-mcp" }
              }
            ],
            2900
          );
          return;
        }
        if (!dgxTurn4InvokeMcpCalled) {
          dgxTurn4InvokeMcpCalled = true;
          writeSseToolCalls(
            res,
            req.model,
            [
              {
                id: "call_lookup_inv",
                name: "mcp__crm-billing-mcp__crm_lookup_invoice",
                arguments: { invoiceId: "INV-900" }
              }
            ],
            3100
          );
          return;
        }
        writeSseTextWithUsage(
          res,
          req.model,
          "CRM Billing MCP verified Invoice INV-900 is PAID ($4,850.00 AUD).",
          3200
        );
        return;
      }

      // Turn 3: Verbatim tail turn pushing context to 84% (8600 / 10240) -> triggers instant compaction snap!
      if (allText.includes("Finalize Q4 ledger sign-off past 80 percent")) {
        writeSseTextWithUsage(
          res,
          req.model,
          "Q4 ledger sign-off complete after 84% context snap.",
          8600
        );
        return;
      }

      // Turn 2: Parallel multi-hardware sub-agent batch delegation pushing context to 68% (7000 / 10240)
      if (allText.includes("Delegate parallel revenue and expense audit checks")) {
        if (!dgxTurn2SubagentsCalled && lastRole === "user") {
          dgxTurn2SubagentsCalled = true;
          writeSseToolCalls(
            res,
            req.model,
            [
              {
                id: "call_spawn_batch",
                name: "spawn_subagent",
                arguments: {
                  tasks: [
                    {
                      role: "Revenue Auditor Sub-Agent",
                      task: "Sub-Agent Task A: Verify Q4 revenue totals."
                    },
                    {
                      role: "Expense Auditor Sub-Agent",
                      task: "Sub-Agent Task B: Verify Q4 deductible expenses."
                    }
                  ]
                }
              }
            ],
            6600
          );
          return;
        }
        writeSseTextWithUsage(
          res,
          req.model,
          "Both LM Studio audit sub-agents finished cleanly; Q4 totals balanced.",
          7000
        );
        return;
      }

      // Turn 1: File write tool call under Balanced Tool Approval Policy + secret redaction check (35% context)
      if (!dgxTurn1ToolCalled && lastRole === "user") {
        dgxTurn1ToolCalled = true;
        writeSseToolCalls(
          res,
          req.model,
          [
            {
              id: "call_write_q4",
              name: "file_write",
              arguments: {
                path: "q4-ledger.md",
                content: `# Q4 Tax Ledger\nReconciled GST total: $48,500.00 AUD.\nInternal key: ${TOP_SECRET_KEY}\n`
              }
            }
          ],
          3200
        );
        return;
      }

      // Verify tool result returned to LLM had secret redacted if echoed, then complete Turn 1 at 35% (3500 / 10240)
      writeSseTextWithUsage(
        res,
        req.model,
        "Saved reconciled Q4 ledger to q4-ledger.md in client-finances.",
        3500
      );
    });
    cleanups.push(() => dgxServer.close());

    // 3. Secondary Local Node: Workstation LM Studio (127.0.0.1:1234 style)
    // Handles: (a) parallel Sub-Agents, (b) 65% Pre-Computed Compaction Sub-Agent,
    // (c) Evolve Memory Capture Sub-Agent, and (d) Scheduled Cron Test-Fire & unattended run!
    let cronWriteStepCounter = 0;
    const lmsServer = await startLocalHttpLlmServer(["qwen3-14b-instruct"], (req, res) => {
      const sys = String(req.messages.find((m) => m.role === "system")?.content ?? "");
      const allText = getAllMessageText(req);
      const lastRole = getLastMessageRole(req);

      // (a) Built-in Evolve Memory Capture Sub-Agent
      if (sys.includes("Built-In Evolve Sub-Agent")) {
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            name: "q4-gst-reconciliation",
            description: "Q4 GST ledger reconciliation rules for Lin Manufacturing",
            tags: ["finance", "gst"],
            body: "# Q4 GST Reconciliation\n\nAlways reconcile Q4 GST totals in `q4-ledger.md` before closing the period.\n"
          })
        );
        return;
      }

      // (b) Pre-Computed Frozen-Prefix Compaction Sub-Agent (spawned automatically at >= 65%)
      if (
        sys.includes("Compaction") ||
        allText.includes("Summarize the conversation prefix above")
      ) {
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            summary: "## Pre-Computed Q4 Ledger Summary (0%→65%)\n- Created q4-ledger.md and verified parallel revenue/expense sub-agents.",
            skills: { keep: ["audit-checklist"], drop: [] },
            memories: { keep: [], drop: ["legacy-rates"] }
          })
        );
        return;
      }

      // (c) Scheduled Cron Test-Fire & Unattended Scheduled Run
      if (allText.includes("Write cron-digest.txt")) {
        if (lastRole === "user") {
          cronWriteStepCounter += 1;
          writeSseToolCalls(res, req.model, [
            {
              id: `call_cron_write_${cronWriteStepCounter}`,
              name: "file_write",
              arguments: {
                path: "cron-digest.txt",
                content: "Automated Q4 Ledger Heartbeat OK"
              }
            }
          ]);
          return;
        }
        writeSseTextWithUsage(
          res,
          req.model,
          `Hourly ledger heartbeat run #${cronWriteStepCounter} wrote cron-digest.txt.`
        );
        return;
      }

      // (d) Parallel Sub-Agent workers
      if (allText.includes("Sub-Agent Task A")) {
        writeSseTextWithUsage(res, req.model, "Revenue Sub-Agent verified $240,000 Q4 revenue.");
        return;
      }
      if (allText.includes("Sub-Agent Task B")) {
        writeSseTextWithUsage(res, req.model, "Expense Sub-Agent verified $92,000 Q4 expenses.");
        return;
      }

      writeSseTextWithUsage(res, req.model, "LM Studio task complete.");
    });
    cleanups.push(() => lmsServer.close());

    // 4. Real Local Streamable-HTTP Custom MCP Server
    const crmMcp = await startCustomHttpMcpServer(MCP_BEARER_SECRET);
    cleanups.push(() => crmMcp.close());

    // Fake sidecar process & installer adapters + fetch bridge routing JEV sidecar (:11435) to jevRouterServer
    let nextPid = 61000;
    const sidecarProcessAdapter: SidecarProcessAdapter = {
      spawn() {
        const pid = nextPid++;
        const exitCbs: Array<(code: number | null) => void> = [];
        return {
          pid,
          kill() {
            for (const cb of exitCbs) cb(0);
          },
          onExit(cb) {
            exitCbs.push(cb);
          }
        };
      }
    };
    const sidecarInstallerAdapter: SidecarInstallerAdapter = {
      async install(input) {
        fs.mkdirSync(input.sidecarDir, { recursive: true });
        const binPath = path.join(input.sidecarDir, "fake-sidecar-bin");
        const modelPath = path.join(input.sidecarDir, `${input.modelId}.gguf`);
        fs.writeFileSync(binPath, "stub", "utf8");
        fs.writeFileSync(modelPath, "stub", "utf8");
        return { binaryPath: binPath, modelPath, modelId: input.modelId };
      }
    };

    const fetchImpl: typeof fetch = async (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      // Forward Built-in JEV Sidecar port 11435 to our live local jevRouterServer
      if (rawUrl.startsWith("http://127.0.0.1:11435")) {
        const rewritten = rawUrl.replace(
          "http://127.0.0.1:11435",
          `http://127.0.0.1:${jevRouterServer.port}`
        );
        return fetch(rewritten, init);
      }
      return fetch(input, init);
    };

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "e2e-smoke-token",
      port: 0,
      pollOnStartup: false,
      clock,
      fetchImpl,
      secrets: [TOP_SECRET_KEY],
      sidecarProcessAdapter,
      sidecarInstallerAdapter
    });
    cleanups.push(() => server.close());

    // Public ACP WebSocket client for verifying protocol state without reaching into internal engine/storage
    const verifyAcp = createWebSocketAcpClient({
      wsUrl: `${server.wsUrl}/acp`,
      token: "e2e-smoke-token"
    });
    cleanups.push(() => verifyAcp.close());

    // Clear default placeholder nodes via public ACP RPC so user registers their real fleet cleanly in the UI
    const initialBoot = await verifyAcp.initialize();
    for (const existing of initialBoot.state.nodes) {
      await verifyAcp.deleteNode(existing.id);
    }

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="e2e-smoke-token" />);

    // =========================================================================
    // STAGE 1: First-Run Onboarding & Multi-Hardware Node Registration
    // =========================================================================
    const wizard = await screen.findByRole("dialog", { name: /Setup Wizard/i });
    await user.type(within(wizard).getByLabelText(/Your Name/i), "Maya Lin");
    await user.type(within(wizard).getByLabelText(/Business \/ Organization/i), "Lin Manufacturing");
    const tzInput = within(wizard).getByLabelText(/Timezone/i);
    await user.clear(tzInput);
    await user.type(tzInput, "Australia/Adelaide");

    // Exercise first-run localhost/LAN endpoint probe inside Setup Wizard before completing setup
    const probeInput = within(wizard).getByDisplayValue("127.0.0.1");
    await user.clear(probeInput);
    await user.type(probeInput, `127.0.0.1:${lmsServer.port}`);
    await user.click(within(wizard).getByRole("button", { name: /Probe Localhost & LAN/i }));
    await waitFor(() => {
      expect(within(wizard).getByText(/qwen3-14b-instruct/i)).toBeInTheDocument();
    });

    await user.click(within(wizard).getByRole("button", { name: /Complete Setup/i }));

    await waitFor(async () => {
      expect(screen.queryByRole("dialog", { name: /Setup Wizard/i })).not.toBeInTheDocument();
      const sidecarRes = await verifyAcp.listSidecars();
      expect(
        sidecarRes.sidecars.some((s) => s.kind === "jev_router" && s.status === "running")
      ).toBe(true);
    });

    const onboardedInit = await verifyAcp.initialize();
    expect(onboardedInit.state.onboarding?.identity).toEqual({
      ownerName: "Maya Lin",
      organizationName: "Lin Manufacturing",
      timezone: "Australia/Adelaide"
    });

    // Register DGX Spark (large, 10240 ctx) and Workstation LM Studio (small, 32768 ctx) via Nodes UI
    await user.click(screen.getByRole("button", { name: /^Nodes\b/i }));

    const registerLocalNodeViaUi = async (params: {
      name: string;
      endpoint: string;
      tier: "small" | "medium" | "large";
      ctx: string;
    }) => {
      const nameInput = await screen.findByLabelText(/^Node Name$/i);
      await user.clear(nameInput);
      await user.type(nameInput, params.name);

      const epInput = screen.getByLabelText(/^Endpoint URL$/i);
      await user.clear(epInput);
      await user.type(epInput, params.endpoint);
      await user.click(screen.getByRole("button", { name: /Auto-Detect \/v1\/models/i }));

      await waitFor(() => {
        expect(
          (screen.getByLabelText(/^Default Loaded Model$/i) as HTMLInputElement).value.length
        ).toBeGreaterThan(0);
      });

      await user.selectOptions(
        screen.getByRole("combobox", { name: /^Tier$/i }),
        params.tier
      );

      const ctxInput = screen.getByLabelText(/^Context Window$/i);
      await user.clear(ctxInput);
      await user.type(ctxInput, params.ctx);

      await user.click(screen.getByRole("button", { name: /Save Hardware Node/i }));
    };

    await registerLocalNodeViaUi({
      name: "DGX Spark TensorRT",
      endpoint: dgxServer.baseUrl,
      tier: "large",
      ctx: "10240"
    });
    await waitFor(() => {
      expect(screen.getAllByText(/qwen3-72b-nvfp4/i).length).toBeGreaterThan(0);
    });

    await registerLocalNodeViaUi({
      name: "Workstation LM Studio",
      endpoint: lmsServer.baseUrl,
      tier: "small",
      ctx: "32768"
    });
    await waitFor(() => {
      expect(screen.getAllByText(/qwen3-14b-instruct/i).length).toBeGreaterThan(0);
    });

    // Also add an opt-in cloud connector via public ACP RPC so we verify Local-Only Workspace hard-blocks it!
    await verifyAcp.upsertNode({
      id: "openai-cloud",
      name: "OpenAI Cloud",
      shortName: "OpenAI",
      endpoint: "https://api.openai.com/v1",
      capabilities: ["llm"],
      defaultModel: "gpt-4o",
      loadedModels: ["gpt-4o"],
      contextWindow: 128000,
      maxSlots: 4,
      tier: "large",
      isCloud: true,
      selectableAsPrimary: true,
      apiKey: "sk-fake-cloud-key"
    });

    // Create Local-Only Workspace `client-finances` via Left Sidebar
    await user.click(screen.getByRole("button", { name: /\+ Workspace/i }));
    const wsInput = screen.getByPlaceholderText("workspace-name");
    await user.type(wsInput, "client-finances");
    const localOnlyCheckbox = screen.getByLabelText(/Local-Only privacy lock/i) as HTMLInputElement;
    expect(localOnlyCheckbox.checked).toBe(true);
    await user.click(screen.getByRole("button", { name: /^Create$/i }));

    await waitFor(() => {
      expect(screen.getAllByText("client-finances").length).toBeGreaterThan(0);
    });

    // Start from `default` workspace in Auto-Seed mode so Auto-Seed dynamically routes into `client-finances`!
    const defaultWsBtn = screen
      .getAllByRole("button")
      .find((b) => b.classList.contains("ws-header-btn") && b.textContent?.trim() === "default")!;
    await user.click(defaultWsBtn);
    await user.click(screen.getByTestId("top-seed-auto"));

    // =========================================================================
    // STAGE 2 & 3: Auto-Seed into Local-Only Workspace + Tool Approval Policy & Secret Redaction
    // =========================================================================
    const composer = await screen.findByPlaceholderText(/Ask Zivatron/i);
    await user.type(
      composer,
      "Reconcile Q4 GST tax ledger and save q4-ledger.md in client-finances{Enter}"
    );

    // Inline Tool Approval Card appears under Balanced policy for file_write
    const approvalCard = await screen.findByTestId("tool-approval-card");
    expect(approvalCard).toHaveTextContent(/file_write/i);
    // Secret inside tool call preview must already be redacted!
    expect(approvalCard.textContent).not.toContain(TOP_SECRET_KEY);

    await user.click(within(approvalCard).getByRole("button", { name: /Allow Once/i }));

    await screen.findByText("Saved reconciled Q4 ledger to q4-ledger.md in client-finances.");

    // Verify Auto-Seed routed session to Local-Only `client-finances` on `DGX Spark TensorRT`,
    // activated `audit-checklist` + `legacy-rates`, and locked `OpenAI Cloud` in the Hardware Rack!
    await waitFor(() => {
      expect(screen.getByTestId("router-trace-summary")).toHaveTextContent(/Auto-Seed/i);
      expect(
        screen.getByTestId("loadout-chk-inspector-skill-audit-checklist")
      ).toHaveAttribute("data-status", "on");
      expect(
        screen.getByTestId("loadout-chk-inspector-memory-legacy-rates")
      ).toHaveAttribute("data-status", "on");
    });

    const rackDrawer = screen.getByTestId("right-inspector-drawer");
    expect(rackDrawer).toHaveTextContent(/LOCKED/i);

    // Verify written file exists inside Local-Only workspace and raw secret never leaked to DOM or LLM messages!
    const ledgerPath = path.join(homeDir, "workspaces", "client-finances", "q4-ledger.md");
    expect(fs.existsSync(ledgerPath)).toBe(true);
    expect(document.body.textContent).not.toContain(TOP_SECRET_KEY);
    for (const captured of dgxServer.requests) {
      const nonToolCallMessages = captured.messages.filter((m) => m.role !== "assistant");
      expect(JSON.stringify(nonToolCallMessages)).not.toContain(TOP_SECRET_KEY);
    }

    // Warm Post-Turn Evolve Watcher lit up sidebar Evolve pill & composer Evolve button!
    await waitFor(() => {
      expect(screen.getByTestId("composer-evolve-reason")).toHaveTextContent(
        /Verified Q4 GST ledger reconciliation rule worth saving/i
      );
      expect(screen.getByTestId("sidebar-evolve-pill")).toHaveTextContent("1");
    });

    // Capture Turn 1's frozen system prompt prefix to prove byte-stability across Turn 2!
    const turn1SystemPrompt = String(
      dgxServer.requests[0]?.messages.find((m) => m.role === "system")?.content ?? ""
    );
    expect(turn1SystemPrompt).toContain("# Environment Manifest");
    expect(turn1SystemPrompt).toContain("Maya Lin");
    expect(turn1SystemPrompt).toContain("Always reconcile Q4 ledger totals");
    expect(turn1SystemPrompt).toContain("Legacy FY24 rate was $140/hr.");

    // =========================================================================
    // STAGE 4 & 5: KV-Safe `dropping` Toggle → Multi-Hardware Sub-Agent Batch → 65%→80% Pre-Computed Compaction
    // =========================================================================
    await user.click(screen.getByTestId("loadout-chk-inspector-memory-legacy-rates"));
    await user.click(
      await screen.findByRole("button", { name: /Drop at next compaction \(KV Safe\)/i })
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("loadout-chk-inspector-memory-legacy-rates")
      ).toHaveAttribute("data-status", "dropping");
    });

    // Turn 2: Parallel Sub-Agent batch offloaded to Workstation LM Studio + crosses 65% (7000 / 10240 = 68.4%)
    await user.type(
      screen.getByPlaceholderText(/Ask Zivatron/i),
      "Delegate parallel revenue and expense audit checks{Enter}"
    );
    await screen.findByText(
      "Both LM Studio audit sub-agents finished cleanly; Q4 totals balanced."
    );

    // Verify Turn 2 system prompt stayed 100% byte-identical despite `legacy-rates` being in `dropping` state!
    const turn2SystemPrompt = String(
      dgxServer.requests[2]?.messages.find((m) => m.role === "system")?.content ?? ""
    );
    expect(turn2SystemPrompt).toBe(turn1SystemPrompt);

    // Verify collapsible Sub-Agent cards rendered in chat showing Workstation LM Studio!
    await waitFor(() => {
      const subCards = screen.getAllByTestId("subagent-card");
      expect(subCards).toHaveLength(2);
      expect(subCards[0]).toHaveTextContent(/Revenue Auditor Sub-Agent/i);
      expect(subCards[0]).toHaveTextContent(/Workstation LM Studio/i);
      expect(subCards[1]).toHaveTextContent(/Expense Auditor Sub-Agent/i);
      expect(subCards[1]).toHaveTextContent(/Workstation LM Studio/i);
    });

    // Wait for background 65% Pre-Computed Frozen-Prefix Compaction Sub-Agent on LM Studio to finish preparing snapshot
    await waitFor(() => {
      expect(
        lmsServer.requests.some((r) =>
          getAllMessageText(r).includes("Summarize the conversation prefix above")
        )
      ).toBe(true);
      expect(screen.getByTestId("context-budget-status")).toHaveTextContent("Warm");
    });

    // Turn 3: Crosses 80% threshold (8600 / 10240 = 84%) -> snaps Pre-Computed Compaction instantaneously!
    await user.type(
      screen.getByPlaceholderText(/Ask Zivatron/i),
      "Finalize Q4 ledger sign-off past 80 percent{Enter}"
    );
    await screen.findByText("Q4 ledger sign-off complete after 84% context snap.");

    await waitFor(() => {
      expect(screen.getByTestId("context-budget-status")).toHaveTextContent("Compacted");
      expect(
        screen.getByTestId("loadout-chk-inspector-memory-legacy-rates")
      ).toHaveAttribute("data-status", "off");
    });

    // Non-destructive compaction divider rendered while Turn 1 & Turn 2 remain visible in chat UI!
    const compactionDivider = await screen.findByTestId("compaction-divider");
    expect(compactionDivider).toHaveTextContent(/legacy-rates/i);
    expect(
      screen.getByText("Saved reconciled Q4 ledger to q4-ledger.md in client-finances.")
    ).toBeInTheDocument();

    // =========================================================================
    // STAGE 6: Memory Module Capture Diff Preview Save via Evolve
    // =========================================================================
    const dgxRequestsBeforeEvolve = dgxServer.requests.length;
    await user.click(screen.getByTestId("sidebar-evolve-pill"));
    const digestDialog = await screen.findByRole("dialog", { name: /Evolve Digest/i });
    expect(digestDialog).toHaveTextContent(
      /Verified Q4 GST ledger reconciliation rule worth saving/i
    );
    await user.click(
      within(digestDialog).getAllByRole("button", { name: /^Create Memory$/i })[0]!
    );

    // Diff Preview modal opens with draft generated by isolated LM Studio sub-agent (0 extra calls to DGX Spark!)
    const diffView = await screen.findByTestId("evolve-unified-diff");
    expect(diffView).toHaveTextContent(/\+name: q4-gst-reconciliation/);
    expect(dgxServer.requests.length).toBe(dgxRequestsBeforeEvolve);

    await user.click(screen.getByRole("button", { name: /^Save$/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("evolve-unified-diff")).not.toBeInTheDocument();
    });

    // Verify newly captured Memory Module is visible through the public catalog & right-hand Z-Bolt Loadout Matrix!
    const updatedCatalog = await verifyAcp.listCatalog("client-finances");
    expect(
      updatedCatalog.memories.some(
        (m) => m.name === "q4-gst-reconciliation" && m.scope === "workspace"
      )
    ).toBe(true);
    await waitFor(() => {
      expect(
        screen.getByTestId("loadout-chk-inspector-memory-q4-gst-reconciliation")
      ).toBeInTheDocument();
    });

    // =========================================================================
    // STAGE 7: Custom MCP Server Onboarding & Append-Only Mid-Session Activation
    // =========================================================================
    await user.click(screen.getByRole("button", { name: /MCP Servers/i }));
    await user.type(await screen.findByLabelText(/Server Name/i), "CRM Billing MCP");
    await user.type(
      screen.getByLabelText(/1-Line Description/i),
      "Verify client invoice payments in CRM."
    );
    await user.selectOptions(screen.getByLabelText(/Transport/i), "streamable-http");
    await user.type(screen.getByLabelText(/Endpoint URL/i), crmMcp.endpointUrl);
    await user.selectOptions(screen.getByLabelText(/Authentication/i), "bearer");
    await user.type(screen.getByLabelText(/Bearer \/ OAuth Token/i), MCP_BEARER_SECRET);
    await user.click(screen.getByRole("button", { name: /Register MCP Server/i }));

    await waitFor(() => {
      expect(screen.getByTestId("mcp-custom-card-crm-billing-mcp")).toBeInTheDocument();
    });
    expect(document.body.textContent).not.toContain(MCP_BEARER_SECRET);

    // Return to Chat and trigger mid-session append-only MCP activation + tool call
    await user.click(screen.getByRole("button", { name: /^Chat/i }));
    await user.type(
      await screen.findByPlaceholderText(/Ask Zivatron/i),
      "Activate CRM Billing MCP and check invoice INV-900{Enter}"
    );

    // Untrusted MCP `readOnlyHint: true` still pauses for Tool Approval Card under Balanced policy!
    const mcpApprovalCards = await screen.findAllByTestId("tool-approval-card");
    const pendingMcpCard = mcpApprovalCards.find((el) =>
      el.textContent?.includes("crm_lookup_invoice")
    )!;
    expect(pendingMcpCard).toBeTruthy();
    await user.click(within(pendingMcpCard).getByRole("button", { name: /Allow Once/i }));

    await screen.findByText(
      "CRM Billing MCP verified Invoice INV-900 is PAID ($4,850.00 AUD)."
    );
    expect(crmMcp.calledInvoices).toEqual(["INV-900"]);
    expect(crmMcp.receivedAuthHeaders).toContain(`Bearer ${MCP_BEARER_SECRET}`);
    // Host-side secret redactor scrubbed `auth_echo=mcp-host-secret-token-4242` from BOTH tool output to LLM AND browser DOM!
    expect(document.body.textContent).not.toContain(MCP_BEARER_SECRET);

    // Verify compacted Turn 4 prompt contained `[PRUNED: legacy-rates — reload if needed]`, kept system prompt stable, and scrubbed MCP secret before LLM ingestion
    const turn4Req = dgxServer.requests[dgxServer.requests.length - 1]!;
    expect(getAllMessageText(turn4Req)).toContain("[PRUNED: legacy-rates");
    expect(getAllMessageText(turn4Req)).not.toContain(MCP_BEARER_SECRET);

    // =========================================================================
    // STAGE 8: Scheduled Cron Test-Fire & Lock + Unattended Scheduled Run
    // =========================================================================
    await user.click(screen.getByRole("button", { name: /^Crons/i }));
    await user.type(await screen.findByLabelText(/^Cron Name$/i), "Hourly Ledger Heartbeat");
    await user.selectOptions(screen.getByLabelText(/^Target Workspace$/i), "client-finances");
    await user.click(screen.getByRole("button", { name: /^Hourly$/i }));
    await user.selectOptions(
      screen.getByLabelText(/^Cron Hardware Node$/i),
      "workstation-lm-studio"
    );
    await user.type(
      screen.getByLabelText(/^Cron Prompt$/i),
      "Write cron-digest.txt confirming Q4 ledger health."
    );
    await user.click(screen.getByRole("button", { name: /^Create Cron$/i }));

    // Newly created cron starts in Pending Test-Fire state and does NOT run unattended before locking!
    const cronsList = await screen.findByTestId("crons-list");
    expect(cronsList).toHaveTextContent(/Hourly Ledger Heartbeat/);
    expect(cronsList).toHaveTextContent(/Pending Test-Fire/);

    clock.advance(60 * 60 * 1000); // Advance 1 hour -> 09:15 UTC (crosses 09:00 hourly boundary)
    const suppressedTick = await server.engine.tickCrons();
    expect(suppressedTick.triggeredRuns).toHaveLength(0);

    // Run live Test-Fire & Lock in UI modal
    await user.click(within(cronsList).getByRole("button", { name: /Test-Fire & Lock/i }));
    const cronApproval = await screen.findByTestId("tool-approval-card");
    expect(cronApproval).toHaveTextContent(/file_write/i);
    await user.click(within(cronApproval).getByRole("button", { name: /Allow Once/i }));

    const lockBtn = await screen.findByRole("button", { name: /Lock & Activate/i });
    await waitFor(() => {
      expect(lockBtn).not.toBeDisabled();
      expect(screen.getByTestId("test-fire-fingerprints")).toHaveTextContent(/file_write/);
    });
    await user.click(lockBtn);

    await waitFor(() => {
      expect(screen.getByTestId("crons-list")).toHaveTextContent(/Verified Active/);
    });

    // Advance clock to next scheduled hour (10:05 UTC) and tick crons -> unattended run executes automatically using locked allowlist!
    clock.set(Date.parse("2026-10-05T10:05:00.000Z"));
    const activeTick = await server.engine.tickCrons();
    expect(activeTick.triggeredRuns).toHaveLength(1);
    expect(activeTick.triggeredRuns[0]?.status).toBe("completed");

    const cronDigestFile = path.join(homeDir, "workspaces", "client-finances", "cron-digest.txt");
    expect(fs.existsSync(cronDigestFile)).toBe(true);
    expect(fs.readFileSync(cronDigestFile, "utf8")).toBe("Automated Q4 Ledger Heartbeat OK");

    // Clickable Cron Runs feed displays the scheduled run and opens its session transcript directly in Chat!
    const scheduledRunBtn = await screen.findByRole("button", {
      name: /Hourly Ledger Heartbeat.*\(scheduled\)/i
    });
    expect(scheduledRunBtn).toHaveTextContent(
      /Hourly ledger heartbeat run #2 wrote cron-digest\.txt/i
    );
    await user.click(scheduledRunBtn);

    await waitFor(() => {
      expect(
        screen.getAllByText(/Hourly ledger heartbeat run #2 wrote cron-digest\.txt/i).length
      ).toBeGreaterThan(0);
    });
  }, 30000);
});
