import { afterEach, describe, expect, test } from "vitest";
import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { startAgentHostServer } from "@zivatron/server";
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

async function startScriptableMockNode(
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
      res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-72b-fp8", object: "model" }] }));
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(
          Buffer.concat(chunks).toString("utf8")
        ) as CapturedUiChatRequest;

        // Strict provider transcript invariant check
        for (let i = 0; i < parsed.messages.length; i++) {
          const m = parsed.messages[i];
          if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
            const missing = new Set(m.tool_calls.map((tc) => tc.id));
            let j = i + 1;
            while (j < parsed.messages.length && parsed.messages[j].role === "tool") {
              if (parsed.messages[j].tool_call_id) {
                missing.delete(parsed.messages[j].tool_call_id!);
              }
              j++;
            }
            if (missing.size > 0) {
              res.writeHead(400, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  error: {
                    message: `Orphaned tool_use ids: ${Array.from(missing).join(",")}`
                  }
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

describe("Seam 2: Busy-Turn Composer Controls (Steer, Queue Follow-Up, Interrupt Now) & Crash Recovery UI", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("switches composer into busy-turn mode, steers mid-tool on Enter without running remaining unstarted tools, batches multiple Queue Follow-Up items with live count/preview pill into one combined turn, and interrupts active turns cleanly", async () => {
    let releaseSteerFetch!: (val: string) => void;
    const steerFetchGate = new Promise<string>((resolve) => {
      releaseSteerFetch = resolve;
    });

    let releaseFollowUpFetch!: (val: string) => void;
    const followUpFetchGate = new Promise<string>((resolve) => {
      releaseFollowUpFetch = resolve;
    });

    let releaseInterruptFetch!: (val: string) => void;
    const interruptFetchGate = new Promise<string>((resolve) => {
      releaseInterruptFetch = resolve;
    });

    const mockNode = await startScriptableMockNode((req, idx, res) => {
      if (idx === 0) {
        // Turn 1 (Steer test): two tool calls -> second writes unstarted-ui.txt and MUST be skipped when user presses Enter to Steer
        writeSseTools(res, req.model, [
          {
            id: "ui_steer_1",
            name: "web_fetch",
            arguments: { url: "https://example.test/steer-hold" }
          },
          {
            id: "ui_steer_2",
            name: "file_write",
            arguments: { path: "unstarted-ui.txt", content: "NEVER" }
          }
        ]);
        return;
      }
      if (idx === 1) {
        // Resumed inference after Enter-to-Steer
        writeSseText(res, req.model, "Pivoted to steered supplier summary.");
        return;
      }
      if (idx === 2) {
        // Turn 2 (Queue Follow-Up batch test): holds on web_fetch while user queues 2 follow-ups
        writeSseTools(res, req.model, [
          {
            id: "ui_fu_1",
            name: "web_fetch",
            arguments: { url: "https://example.test/followup-hold" }
          }
        ]);
        return;
      }
      if (idx === 3) {
        // Completes Turn 2
        writeSseText(res, req.model, "Base report completed.");
        return;
      }
      if (idx === 4) {
        // Drained combined follow-up turn (both queued notes together!)
        writeSseText(res, req.model, "Batched follow-up answered in one turn.");
        return;
      }
      if (idx === 5) {
        // Turn 4 (Interrupt Now test): hangs inside web_fetch until user clicks Interrupt Now
        writeSseTools(res, req.model, [
          {
            id: "ui_int_1",
            name: "web_fetch",
            arguments: { url: "https://example.test/interrupt-hold" }
          }
        ]);
        return;
      }
      // Turn 5 (Post-interrupt recovery verification)
      writeSseText(res, req.model, "Clean reply after UI Interrupt Now.");
    });
    cleanups.push(() => mockNode.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-ui-busy-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    cleanups.push(() => {
      releaseSteerFetch("cleanup");
      releaseFollowUpFetch("cleanup");
      releaseInterruptFetch("cleanup");
    });

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-agent-host",
          toolApprovalPolicy: "yolo",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "dgx-spark",
          defaultWorkspaceId: "default"
        },
        null,
        2
      ),
      "utf8"
    );

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "dgx-spark",
            name: "DGX Spark · TensorRT-LLM",
            shortName: "DGX Spark",
            endpoint: mockNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "ui-busy-token",
      port: 0,
      pollOnStartup: false,
      webAdapter: {
        async search() {
          return [];
        },
        async fetch(url) {
          if (url.includes("steer-hold")) {
            const body = await steerFetchGate;
            return { url, status: 200, contentType: "text/plain", body };
          }
          if (url.includes("followup-hold")) {
            const body = await followUpFetchGate;
            return { url, status: 200, contentType: "text/plain", body };
          }
          const body = await interruptFetchGate;
          return { url, status: 200, contentType: "text/plain", body };
        }
      }
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="ui-busy-token" />);

    await waitFor(() => {
      expect(screen.getByText("Zivatron Harness")).toBeInTheDocument();
    });

    // Initially idle: busy-turn controls are not shown
    expect(screen.queryByTestId("busy-turn-composer")).not.toBeInTheDocument();

    // --- 1. Start Turn 1 & verify busy-turn composer controls + Enter-to-Steer ---
    const composer = screen.getByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "Audit all supplier files");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(screen.getByTestId("busy-turn-composer")).toBeInTheDocument();
      expect(screen.getByTestId("busy-steer-btn")).toBeInTheDocument();
      expect(screen.getByTestId("busy-queue-followup-btn")).toBeInTheDocument();
      expect(screen.getByTestId("busy-interrupt-btn")).toBeInTheDocument();
      expect(screen.getByText(/Running web_fetch/i)).toBeInTheDocument();
    });

    // Type a steering instruction and press Enter (default busy-turn action = Steer)
    await user.type(
      screen.getByPlaceholderText(/Ask Zivatron/i),
      "Skip file writes and summarize Apex only{Enter}"
    );

    // Release the single in-flight tool call
    releaseSteerFetch("APEX_RAW_QUOTE_95");

    await waitFor(() => {
      expect(screen.getByText("Skip file writes and summarize Apex only")).toBeInTheDocument();
      expect(screen.getByText("Pivoted to steered supplier summary.")).toBeInTheDocument();
      expect(screen.queryByTestId("busy-turn-composer")).not.toBeInTheDocument();
    });

    const wsPath = path.join(homeDir, "workspaces", "default");
    expect(fs.existsSync(path.join(wsPath, "unstarted-ui.txt"))).toBe(false);

    // --- 2. Start Turn 2 & queue TWO Follow-Up messages with live count/preview pill ---
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Generate base report");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(screen.getByTestId("busy-turn-composer")).toBeInTheDocument();
      expect(screen.getByTestId("followup-count-badge")).toHaveTextContent("0");
    });

    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Include freight column");
    await user.click(screen.getByTestId("busy-queue-followup-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("followup-count-badge")).toHaveTextContent("1");
      expect(screen.getByTestId("queued-followups-pill")).toHaveTextContent(/1 Follow-Up Queued/i);
      expect(screen.getByTestId("queued-followups-pill")).toHaveTextContent("Include freight column");
    });

    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Sort ascending by unit price");
    await user.click(screen.getByTestId("busy-queue-followup-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("followup-count-badge")).toHaveTextContent("2");
      expect(screen.getByTestId("queued-followups-pill")).toHaveTextContent(/2 Follow-Ups Queued/i);
      expect(screen.getByTestId("queued-followups-pill")).toHaveTextContent(
        "Sort ascending by unit price"
      );
    });

    // Release Turn 2's tool call -> Turn 2 finishes AND drains both follow-ups together as ONE combined turn!
    releaseFollowUpFetch("BASE_REPORT_SOURCE");

    await waitFor(() => {
      expect(screen.getByText("Base report completed.")).toBeInTheDocument();
      expect(screen.getByText("Batched follow-up answered in one turn.")).toBeInTheDocument();
      expect(screen.queryByTestId("queued-followups-pill")).not.toBeInTheDocument();
      expect(screen.queryByTestId("busy-turn-composer")).not.toBeInTheDocument();
    });

    // Verify the combined user message bubble contains both queued items together
    expect(
      screen.getByText(/Include freight column[\s\S]*Sort ascending by unit price/)
    ).toBeInTheDocument();

    // --- 3. Start Turn 4 & click Interrupt Now mid-tool ---
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Run hanging fetch");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(screen.getByTestId("busy-interrupt-btn")).toBeInTheDocument();
      expect(screen.getByText(/Running web_fetch/i)).toBeInTheDocument();
    });

    await user.click(screen.getByTestId("busy-interrupt-btn"));

    // Session returns cleanly to idle with [Turn interrupted], no Turn Error alert, and cancelled/aborted tool trace
    await waitFor(() => {
      expect(screen.queryByTestId("busy-turn-composer")).not.toBeInTheDocument();
      expect(screen.getByText(/\[Turn interrupted\]/)).toBeInTheDocument();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Verify next user message works cleanly without provider API errors
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Ping after interrupt");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(screen.getByText("Clean reply after UI Interrupt Now.")).toBeInTheDocument();
    });
  }, 20000);

  test("reopening a crashed mid-turn session in the Web UI surfaces recovered 'cancelled/aborted' tool activity and accepts new turns cleanly", async () => {
    let notifyCrashFetchEntered!: () => void;
    const crashFetchEntered = new Promise<void>((resolve) => {
      notifyCrashFetchEntered = resolve;
    });
    let releaseCrashFetch!: (val: string) => void;
    const crashFetchGate = new Promise<string>((resolve) => {
      releaseCrashFetch = resolve;
    });
    cleanups.push(() => releaseCrashFetch("cleanup"));

    const mockNode = await startScriptableMockNode((req, idx, res) => {
      if (idx === 0) {
        writeSseTools(res, req.model, [
          {
            id: "orphan_ui_1",
            name: "web_fetch",
            arguments: { url: "https://example.test/payroll-export-crash" }
          }
        ]);
        return;
      }
      writeSseText(res, req.model, "Resumed smoothly in UI after crash recovery.");
    });
    cleanups.push(() => mockNode.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-ui-crash-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-agent-host",
          toolApprovalPolicy: "yolo",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "dgx-spark",
          defaultWorkspaceId: "default"
        },
        null,
        2
      ),
      "utf8"
    );

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "dgx-spark",
            name: "DGX Spark · TensorRT-LLM",
            shortName: "DGX Spark",
            endpoint: mockNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      }),
      "utf8"
    );

    // Boot server1, start a real turn whose tool call blocks mid-execution, and abruptly shut down server1 (zero raw SQL!)
    const server1 = await startAgentHostServer({
      homeDir,
      accessToken: "ui-crash-token",
      port: 0,
      pollOnStartup: false,
      webAdapter: {
        async search() {
          return [];
        },
        async fetch(url) {
          notifyCrashFetchEntered();
          const body = await crashFetchGate;
          return { url, status: 200, contentType: "text/plain", body };
        }
      }
    });
    const created = server1.engine.createSession({
      workspaceId: "default",
      nodeId: "dgx-spark",
      title: "Crashed Payroll Run"
    });
    const inFlightTurn = server1.engine
      .promptSession({
        sessionId: created.id,
        text: "Export March payroll CSV"
      })
      .catch(() => {
        // Expected rejection after abrupt server1.close()
      });

    await crashFetchEntered;
    await server1.close();
    releaseCrashFetch("late-after-close");
    await inFlightTurn;

    const server2 = await startAgentHostServer({
      homeDir,
      accessToken: "ui-crash-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server2.close());

    const user = userEvent.setup();
    render(<WorkbenchApp acpWsUrl={`${server2.wsUrl}/acp`} initialToken="ui-crash-token" />);

    await waitFor(() => {
      expect(screen.getByText("Crashed Payroll Run")).toBeInTheDocument();
    });

    // Click the crashed session in the sidebar to reopen it
    await user.click(screen.getByRole("button", { name: /Crashed Payroll Run/i }));

    await waitFor(() => {
      expect(screen.getByText("Export March payroll CSV")).toBeInTheDocument();
      expect(screen.getByTestId("recovered-tool-activity")).toBeInTheDocument();
      expect(screen.getByTestId("recovered-tool-activity")).toHaveTextContent(/cancelled\/aborted/i);
    });

    // Send a new turn on the recovered session -> succeeds without orphaned tool_use errors
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Retry March payroll summary");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(
        screen.getByText("Resumed smoothly in UI after crash recovery.")
      ).toBeInTheDocument();
    });
  }, 15000);
});
