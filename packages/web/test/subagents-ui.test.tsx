import { afterEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import React from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { startAgentHostServer } from "@zivatron/server";
import { createWebSocketAcpClient } from "../src/acp-client.ts";
import { WorkbenchApp } from "../src/App.tsx";

interface CapturedUiChatRequest {
  model: string;
  messages: Array<{
    role: string;
    content: unknown;
    tool_call_id?: string;
    tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  }>;
}

function writeSseText(res: http.ServerResponse, model: string, text: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: "ui-cmpl",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}\n\n`
  );
  res.write(
    `data: ${JSON.stringify({
      id: "ui-cmpl",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeSseTools(
  res: http.ServerResponse,
  model: string,
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  calls.forEach((call, i) => {
    res.write(
      `data: ${JSON.stringify({
        id: "ui-tc",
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
      id: "ui-tc",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeJsonCompletion(res: http.ServerResponse, model: string, content: string): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "ui-json",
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

async function startUiMockNode(
  models: string[],
  handler: (req: CapturedUiChatRequest, idx: number, res: http.ServerResponse) => void
): Promise<{
  baseUrl: string;
  requests: CapturedUiChatRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedUiChatRequest[] = [];
  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: models.map((id) => ({ id, object: "model", loaded: true }))
        })
      );
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(
          Buffer.concat(chunks).toString("utf8")
        ) as CapturedUiChatRequest;
        for (let i = 0; i < parsed.messages.length; i++) {
          const m = parsed.messages[i];
          if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
            const missing = new Set(m.tool_calls.map((tc) => tc.id));
            let j = i + 1;
            while (j < parsed.messages.length && parsed.messages[j].role === "tool") {
              if (parsed.messages[j].tool_call_id) missing.delete(parsed.messages[j].tool_call_id!);
              j++;
            }
            if (missing.size > 0) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  error: { message: `Missing tool_result for ${Array.from(missing).join(",")}` }
                })
              );
              return;
            }
          }
        }
        const idx = requests.length;
        requests.push(parsed);
        handler(parsed, idx, res);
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

function writeFileEnsuringDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

describe("Seam 2: Sub-Agent Live Collapsible Cards, Click-to-Inspect Child Transcript Modal, Settings Depth Cap & Interrupt Propagation", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("renders live collapsible sub-agent cards with Hardware Node, model, and status, opens full child transcript modal on click, configures maxSubagentDepth in Settings, and cancels active child sub-agents via Interrupt Now", async () => {
    let releaseFirstSubagent!: () => void;
    const firstSubagentGate = new Promise<void>((r) => {
      releaseFirstSubagent = r;
    });

    const routerSidecar = await startUiMockNode(["qwen3-3b-router"], (req, _idx, res) => {
      const raw = JSON.stringify(req.messages);
      if (raw.includes("Inspect Q1 freight log")) {
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "lmstudio-14b",
            modelId: "qwen3-14b-instruct",
            complexity: "medium",
            skillIds: [],
            memoryIds: [],
            reason: "Route freight log inspection to LM Studio 14B"
          })
        );
        return;
      }
      writeJsonCompletion(
        res,
        req.model,
        JSON.stringify({
          workspaceId: "default",
          operatingMode: "default",
          nodeId: "dgx-spark",
          modelId: "qwen3-72b-fp8",
          complexity: "large",
          skillIds: [],
          memoryIds: [],
          reason: "Route main orchestration to DGX Spark 72B"
        })
      );
    });
    cleanups.push(() => routerSidecar.close());

    const lmStudioWorker = await startUiMockNode(["qwen3-14b-instruct"], (req, _idx, res) => {
      const raw = JSON.stringify(req.messages);
      const hasTool = req.messages.some((m) => m.role === "tool");

      // Turn 2 interruptible long worker
      if (raw.includes("LONG_RUNNING_SUBAGENT_FOR_UI_INTERRUPT")) {
        const sleepCmd =
          process.platform === "win32" ? "Start-Sleep -Seconds 15" : "sleep 15";
        writeSseTools(res, req.model, [
          {
            id: "call_ui_child_sleep",
            name: "terminal_exec",
            arguments: { command: sleepCmd }
          }
        ]);
        return;
      }

      // Turn 1 freight log inspector
      if (!hasTool) {
        void firstSubagentGate.then(() => {
          writeSseTools(res, req.model, [
            {
              id: "call_ui_child_read",
              name: "file_read",
              arguments: { path: "q1-freight.log" }
            }
          ]);
        });
      } else {
        writeSseText(
          res,
          req.model,
          "Freight audit summary: 2 carrier surcharges flagged ($185)."
        );
      }
    });
    cleanups.push(() => lmStudioWorker.close());

    const dgxSpark = await startUiMockNode(["qwen3-72b-fp8"], (req, idx, res) => {
      if (idx === 0) {
        writeSseTools(res, req.model, [
          {
            id: "call_ui_spawn_1",
            name: "spawn_subagent",
            arguments: {
              role: "Freight Auditor",
              task: "Inspect Q1 freight log in q1-freight.log"
            }
          }
        ]);
        return;
      }
      if (idx === 1) {
        writeSseText(res, req.model, "Main summary: $185 carrier surcharges ready for dispute.");
        return;
      }
      if (idx === 2) {
        writeSseTools(res, req.model, [
          {
            id: "call_ui_spawn_abort",
            name: "spawn_subagent",
            arguments: {
              role: "Deep Scanner",
              task: "Run LONG_RUNNING_SUBAGENT_FOR_UI_INTERRUPT",
              nodeId: "lmstudio-14b",
              modelId: "qwen3-14b-instruct"
            }
          }
        ]);
        return;
      }
      writeSseText(res, req.model, "Recovered cleanly after interrupt.");
    });
    cleanups.push(() => dgxSpark.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-subagents-ui-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "default", "q1-freight.log"),
      "CHILD_ONLY_RAW_LOG_SENTINEL_774411\nCarrier surcharge +$95\nCarrier surcharge +$90\n"
    );
    writeFileEnsuringDir(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-agent-host",
          toolApprovalPolicy: "yolo",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "dgx-spark",
          defaultWorkspaceId: "default",
          maxSubagentDepth: 1
        },
        null,
        2
      )
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-sidecar",
            name: "Managed Sidecar · JEV 3B",
            shortName: "JEV 3B",
            endpoint: routerSidecar.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-3b-router",
            loadedModels: ["qwen3-3b-router"],
            contextWindow: 16384,
            maxSlots: 4,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          },
          {
            id: "lmstudio-14b",
            name: "Workstation · LM Studio",
            shortName: "LM Studio",
            endpoint: lmStudioWorker.baseUrl,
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
            id: "dgx-spark",
            name: "DGX Spark · TensorRT-LLM",
            shortName: "DGX Spark",
            endpoint: dgxSpark.baseUrl,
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
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "subagent-ui-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="subagent-ui-token" />);

    const composer = await screen.findByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "Audit Q1 freight charges with a sub-agent");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    // 1. Live Sub-Agent Card appears while running, showing role, target Hardware Node, model, and live Running status
    const liveCard = await screen.findByTestId("subagent-card");
    expect(within(liveCard).getByText("Freight Auditor")).toBeTruthy();
    expect(within(liveCard).getByText(/Workstation · LM Studio/i)).toBeTruthy();
    expect(within(liveCard).getByText(/qwen3-14b-instruct/i)).toBeTruthy();
    expect(within(liveCard).getByTestId("subagent-status-badge").textContent).toMatch(/Running/i);

    // Release sub-agent so turn completes
    releaseFirstSubagent();

    await waitFor(() => {
      expect(
        screen.getByText(/\$185 carrier surcharges ready for dispute/i)
      ).toBeTruthy();
    });

    // Main chat stream does NOT contain the child's raw file_read payload
    expect(screen.queryByText(/CHILD_ONLY_RAW_LOG_SENTINEL_774411/i)).toBeNull();

    // Card transitions to Completed and expands when toggled
    const completedCard = screen.getByTestId("subagent-card");
    expect(within(completedCard).getByTestId("subagent-status-badge").textContent).toMatch(
      /Completed/i
    );
    await user.click(within(completedCard).getByTestId("subagent-card-toggle"));
    expect(
      within(completedCard).getByText(/2 carrier surcharges flagged/i)
    ).toBeTruthy();

    // 2. Clicking "Inspect Transcript" opens modal displaying the child sub-agent's full persisted transcript (including raw file_read output!)
    await user.click(within(completedCard).getByTestId("subagent-inspect-transcript-btn"));
    const modal = await screen.findByRole("dialog", {
      name: /Sub-Agent Transcript: Freight Auditor/i
    });
    await waitFor(() => {
      expect(within(modal).getByText(/CHILD_ONLY_RAW_LOG_SENTINEL_774411/i)).toBeTruthy();
    });
    expect(within(modal).getByText(/2 carrier surcharges flagged/i)).toBeTruthy();

    // Close modal
    await user.click(within(modal).getByRole("button", { name: /Close Transcript/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: /Sub-Agent Transcript: Freight Auditor/i })
      ).toBeNull();
    });

    // 3. Configure maxSubagentDepth in Settings (default 1 -> switch to 2)
    await user.click(screen.getByRole("button", { name: /^Settings$/i }));
    const depth1Btn = await screen.findByTestId("subagent-depth-1-btn");
    const depth2Btn = screen.getByTestId("subagent-depth-2-btn");
    expect(depth1Btn.className).toContain("selected");
    await user.click(depth2Btn);
    await waitFor(() => {
      expect(screen.getByTestId("subagent-depth-2-btn").className).toContain("selected");
    });
    const checkClient = createWebSocketAcpClient({
      wsUrl: `${server.wsUrl}/acp`,
      token: "subagent-ui-token"
    });
    try {
      const checkState = await checkClient.initialize();
      expect(checkState.state.config.maxSubagentDepth).toBe(2);
    } finally {
      checkClient.close();
    }

    // 4. Return to Chat, trigger long-running child sub-agent, and click Interrupt Now on parent composer
    await user.click(screen.getByRole("button", { name: /^Chat/i }));
    const chatComposer = await screen.findByPlaceholderText(/Ask Zivatron/i);
    await user.type(chatComposer, "Run deep scanner");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      const cards = screen.getAllByTestId("subagent-card");
      expect(cards.some((c) => c.textContent?.includes("Deep Scanner"))).toBe(true);
    });

    const interruptBtn = await screen.findByTestId("busy-interrupt-btn");
    await user.click(interruptBtn);

    await screen.findByText(/\[Turn interrupted\]/i);

    await waitFor(() => {
      const cards = screen.getAllByTestId("subagent-card");
      const deepCard = cards.find((c) => c.textContent?.includes("Deep Scanner"));
      expect(deepCard).toBeTruthy();
      expect(
        within(deepCard!).getByTestId("subagent-status-badge").textContent
      ).toMatch(/Cancelled/i);
    });

    // Inspecting the cancelled child sub-agent's transcript shows synthetic fail-closed "cancelled/aborted" recovery
    const deepCard = screen
      .getAllByTestId("subagent-card")
      .find((c) => c.textContent?.includes("Deep Scanner"))!;
    await user.click(within(deepCard).getByTestId("subagent-card-toggle"));
    await user.click(within(deepCard).getByTestId("subagent-inspect-transcript-btn"));

    const cancelledModal = await screen.findByRole("dialog", {
      name: /Sub-Agent Transcript: Deep Scanner/i
    });
    await waitFor(() => {
      expect(within(cancelledModal).getByText(/cancelled\/aborted/i)).toBeTruthy();
    });
  });

  test("displays Queued (Slot Wait), Forked, and Git Worktree badges on parallel sub-agent cards while keeping child transcripts out of the Left Sidebar session list", async () => {
    const workerGates: Array<() => void> = [];

    const singleSlotCoder = await startUiMockNode(["qwen3-14b-coder"], (req, _idx, res) => {
      const text = JSON.stringify(req.messages);
      const isAlpha = text.includes("BUILD_UI_VARIANT_A");
      workerGates.push(() => {
        writeSseText(
          res,
          req.model,
          isAlpha ? "Variant A ready in isolated branch." : "Variant B forked verification ready."
        );
      });
    });
    cleanups.push(() => singleSlotCoder.close());

    const orchestrator = await startUiMockNode(["qwen3-72b-fp8"], (req, idx, res) => {
      if (idx === 0) {
        writeSseTools(res, req.model, [
          {
            id: "call_ui_parallel_pair",
            name: "spawn_subagent",
            arguments: {
              tasks: [
                {
                  role: "Worktree Builder A",
                  task: "Run BUILD_UI_VARIANT_A",
                  worktree: true,
                  nodeId: "coder-1slot",
                  modelId: "qwen3-14b-coder"
                },
                {
                  role: "Forked Reviewer B",
                  task: "Run BUILD_UI_VARIANT_B",
                  fork: true,
                  nodeId: "coder-1slot",
                  modelId: "qwen3-14b-coder"
                }
              ]
            }
          }
        ]);
        return;
      }
      writeSseText(res, req.model, "Parallel worktree + forked pair complete.");
    });
    cleanups.push(() => orchestrator.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-subagents-ui2-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const repoDir = path.join(homeDir, "workspaces", "default");
    writeFileEnsuringDir(path.join(repoDir, "README.md"), "# Default Git Workspace\n");
    execFileSync("git", ["-C", repoDir, "init"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "ui@zivatron.local"], {
      stdio: "ignore"
    });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Zivatron UI"], {
      stdio: "ignore"
    });
    execFileSync("git", ["-C", repoDir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init repo"], { stdio: "ignore" });

    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "dgx-spark",
            name: "DGX Spark · 72B",
            shortName: "DGX Spark",
            endpoint: orchestrator.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "coder-1slot",
            name: "Coder Box · 14B",
            shortName: "Coder 14B",
            endpoint: singleSlotCoder.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b-coder",
            loadedModels: ["qwen3-14b-coder"],
            contextWindow: 65536,
            maxSlots: 1,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "subagent-ui2-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="subagent-ui2-token" />);

    const composer = await screen.findByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "Launch parallel worktree and forked sub-agents");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    // Wait until both cards appear — one Running on the 1-slot node and one Queued (Slot Wait)!
    await waitFor(() => {
      const cards = screen.getAllByTestId("subagent-card");
      expect(cards).toHaveLength(2);
      const statuses = cards.map(
        (c) => within(c).getByTestId("subagent-status-badge").textContent ?? ""
      );
      expect(statuses.some((s) => /Running/i.test(s))).toBe(true);
      expect(statuses.some((s) => /Queued/i.test(s))).toBe(true);
    });

    // Release first worker, wait for second worker to start, then release second worker
    await waitFor(() => expect(workerGates.length).toBe(1));
    workerGates.shift()!();
    await waitFor(() => expect(workerGates.length).toBe(1));
    workerGates.shift()!();

    await screen.findByText(/Parallel worktree \+ forked pair complete/i);

    const finalCards = screen.getAllByTestId("subagent-card");
    expect(finalCards).toHaveLength(2);
    const wtCard = finalCards.find((c) => c.textContent?.includes("Worktree Builder A"))!;
    const forkCard = finalCards.find((c) => c.textContent?.includes("Forked Reviewer B"))!;
    expect(wtCard.textContent).toMatch(/Worktree: zivatron\/sub_/i);
    expect(forkCard.textContent).toMatch(/Forked/i);

    // Left Sidebar only shows the user's parent session — never `[Sub-Agent] ...` child rows
    const sidebar = document.querySelector("aside.sidebar")!;
    expect(sidebar.textContent).not.toContain("[Sub-Agent]");
  });
});
