import { afterEach, describe, expect, test } from "vitest";
import React from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { ClockAdapter } from "@zivatron/core";
import { startAgentHostServer } from "@zivatron/server";
import { WorkbenchApp } from "../src/App.tsx";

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

describe("Wave 4 Two-Axis Code Review Fixes (Seam 2 Web UI Regression Suite)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("Setup Wizard auto-probes on initial open, hides Skip & Close on mandatory first run, configures custom Decision Router via Section 3 'I have my own already configured', and persists completion across reloads", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-w4-ui-wiz-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "http://127.0.0.1:11434/v1/models") {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen3-4b-router-local", loaded: true }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      throw new Error("ECONNREFUSED");
    };

    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "w4-ui-wiz-token",
      pollOnStartup: false,
      fetchImpl
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    const firstRender = render(
      <WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="w4-ui-wiz-token" />
    );

    // 1. Setup Wizard opens AND auto-probes without clicking "Probe Localhost & LAN"!
    const wizard = await screen.findByRole("dialog", { name: /Setup Wizard/i });
    await waitFor(() => {
      expect(within(wizard).getByText(/qwen3-4b-router-local/i)).toBeInTheDocument();
    });

    // 2. Discovered LLM endpoint shows "Use Existing LLM" (not "Use as JEV Router"), and Section 3 offers "I have my own already configured"
    expect(within(wizard).queryByRole("button", { name: /Use as JEV Router/i })).not.toBeInTheDocument();
    expect(within(wizard).queryByRole("button", { name: /Skip for Now/i })).not.toBeInTheDocument();

    const jevCard = within(wizard).getByTestId("wizard-jev-sidecar-card");
    await user.click(within(jevCard).getByLabelText(/I have my own already configured/i));
    await user.selectOptions(
      within(jevCard).getByLabelText(/Quick-Pick Decision Router Daemon/i),
      "http://127.0.0.1:11434/v1"
    );

    // Also opt out of installing Whisper STT sidecar in this offline probe test by checking custom STT
    const sttCard = within(wizard).getByTestId("wizard-stt-sidecar-card");
    await user.click(within(sttCard).getByLabelText(/I have my own already configured/i));

    // 3. Clicking "Complete Setup" persists onboardingCompleted so reloading WorkbenchApp does NOT re-open Setup Wizard
    await user.click(within(wizard).getByRole("button", { name: /Complete Setup/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Setup Wizard/i })).not.toBeInTheDocument();
    });

    firstRender.unmount();
    cleanup();

    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="w4-ui-wiz-token" />);
    await screen.findByText("Zivatron Harness");
    // Give initialize() a tick to settle and confirm Setup Wizard stays completed
    await new Promise((r) => setTimeout(r, 120));
    expect(screen.queryByRole("dialog", { name: /Setup Wizard/i })).not.toBeInTheDocument();
  });

  test("Crons Pinned Loadout Memory & MCP pickers, CronTestFireModal session filtering + Cancel abort, and Flagged Drift hiding Pause", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-w4-ui-cron-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const clock = createControllableClock(new Date(2026, 0, 5, 7, 55, 0, 0).getTime());

    let holdFirstTestFire = true;
    let releaseFirstTestFire!: () => void;
    const holdGate = new Promise<void>((r) => {
      releaseFirstTestFire = r;
    });

    let callIdx = 0;
    const llmSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen3-14b" }] }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", async () => {
          callIdx += 1;
          if (callIdx === 1 && holdFirstTestFire) {
            // Keep first Test-Fire SSE stream in-flight until aborted by Cancel!
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.on("close", () => releaseFirstTestFire());
            await holdGate;
            if (!res.writableEnded) res.end();
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (callIdx === 2) {
            // Second Test-Fire completes cleanly with 0 tools
            res.write(
              `data: ${JSON.stringify({
                id: "c2",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
                choices: [
                  { index: 0, delta: { role: "assistant", content: "Clean test-fire." }, finish_reason: null }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "c2",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          // Call 3: Scheduled run drifts by attempting unapproved file_write!
          res.write(
            `data: ${JSON.stringify({
              id: "c3",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen3-14b",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "drift_tc_1",
                        type: "function",
                        function: {
                          name: "file_write",
                          arguments: JSON.stringify({ path: "drift.txt", content: "drift" })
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
              id: "c3",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen3-14b",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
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
    await new Promise<void>((resolve) => llmSrv.listen(0, "127.0.0.1", () => resolve()));
    const llmPort = (llmSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => llmSrv.close(() => resolve())));

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify({
        hostName: "zivatron-agent-host",
        toolApprovalPolicy: "balanced",
        cloudConfirmationGate: "once_per_session",
        defaultNodeId: "local-primary",
        defaultWorkspaceId: "default",
        onboardingCompleted: true
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "w4-ui-cron-token",
      clock,
      pollOnStartup: false,
      cronTickIntervalMs: 0,
      mcpTransportFactory: () => ({
        listTools: async () => [
          {
            name: "browser_navigate",
            description: "Navigate to URL",
            inputSchema: { type: "object", properties: { url: { type: "string" } } }
          }
        ],
        callTool: async () => ({ text: "ok", isError: false }),
        close: async () => {}
      })
    } as Parameters<typeof startAgentHostServer>[0] & { cronTickIntervalMs?: number });
    cleanups.push(() => server.close());

    server.engine.upsertNode({
      id: "local-primary",
      name: "Local Primary",
      shortName: "Primary",
      endpoint: `http://127.0.0.1:${llmPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "qwen3-14b",
      loadedModels: ["qwen3-14b"],
      contextWindow: 32768,
      maxSlots: 2,
      tier: "medium",
      isCloud: false,
      selectableAsPrimary: true
    });
    server.engine.saveCatalogItem({
      kind: "memory",
      scope: "global",
      name: "vendor-list",
      description: "Approved vendor list",
      body: "Acme Corp"
    });
    server.engine.toggleMcpTemplate("playwright-mcp", true);

    const user = userEvent.setup({ delay: null });
    render(
      <WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="w4-ui-cron-token" />
    );

    await user.click(await screen.findByRole("button", { name: /^Crons$/i }));
    const builder = await screen.findByTestId("cron-inline-builder");

    // Memory Modules and MCP Servers checkbox pickers appear in Pinned Loadout mode
    const memPicker = await within(builder).findByTestId("cron-memories-picker");
    const mcpPicker = await within(builder).findByTestId("cron-mcp-servers-picker");
    await user.click(await within(memPicker).findByLabelText(/vendor-list/i));
    await user.click(await within(mcpPicker).findByLabelText(/Playwright MCP/i));

    await user.type(within(builder).getByLabelText(/Cron Name/i), "Vendor Check");
    await user.type(within(builder).getByLabelText(/Cron Prompt/i), "Check vendor updates.");
    await user.click(within(builder).getByRole("button", { name: /Create Cron/i }));

    const cronList = await screen.findByTestId("crons-list");
    await waitFor(() => {
      expect(within(cronList).getByText("Vendor Check")).toBeInTheDocument();
    });
    expect(server.engine.listCrons()[0]?.activeMemories).toEqual(["vendor-list"]);
    expect(server.engine.listCrons()[0]?.activeMcpServers).toEqual(["playwright-mcp"]);

    // Open Test-Fire modal -> first Test-Fire hangs -> clicking Cancel aborts in-flight Test-Fire session!
    await user.click(within(cronList).getByRole("button", { name: /Test-Fire & Lock/i }));
    const modal1 = await screen.findByTestId("cron-test-fire-modal");
    await new Promise((r) => setTimeout(r, 80));
    await user.click(within(modal1).getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("cron-test-fire-modal")).not.toBeInTheDocument();
    });
    await waitFor(() => {
      const runs = server.engine.listCronRuns();
      expect(runs[0]?.status).toBe("cancelled");
    });

    // Second Test-Fire succeeds -> Lock & Activate
    holdFirstTestFire = false;
    await user.click(within(cronList).getByRole("button", { name: /Test-Fire & Lock/i }));
    const modal2 = await screen.findByTestId("cron-test-fire-modal");
    const lockBtn = await within(modal2).findByRole("button", { name: /Lock & Activate/i });
    await waitFor(() => expect((lockBtn as HTMLButtonElement).disabled).toBe(false));
    await user.click(lockBtn);

    await waitFor(() => {
      expect(within(cronList).getByText(/Verified Active/i)).toBeInTheDocument();
    });

    // Trigger scheduled drift -> cron card shows Flagged Drift and does NOT render Pause button!
    clock.set(new Date(2026, 0, 5, 8, 0, 0, 0).getTime());
    await server.engine.tickCrons();

    await waitFor(() => {
      expect(within(cronList).getByText(/Flagged Drift/i)).toBeInTheDocument();
    });
    expect(within(cronList).queryByRole("button", { name: /^Pause$/i })).not.toBeInTheDocument();
  });

  test("Interrupt Now stays visible and cancels async: true background sub-agents after parent turn completes", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-w4-ui-async-sub-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let releaseBgWorker!: () => void;
    const bgGate = new Promise<void>((r) => {
      releaseBgWorker = r;
    });

    const llmSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen3-32b" }] }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", async () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages: Array<{ role: string; content: unknown }>;
          };
          const raw = JSON.stringify(parsed.messages);
          if (raw.includes("[Delegated Sub-Agent Task")) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.on("close", () => releaseBgWorker());
            await bgGate;
            if (!res.writableEnded) res.end();
            return;
          }
          const hasToolResult = parsed.messages.some((m) => m.role === "tool");
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (!hasToolResult) {
            res.write(
              `data: ${JSON.stringify({
                id: "p1",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-32b",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: "spawn_bg_1",
                          type: "function",
                          function: {
                            name: "spawn_subagent",
                            arguments: JSON.stringify({
                              role: "Background Indexer",
                              task: "Run long background indexing",
                              async: true,
                              nodeId: "local-primary",
                              modelId: "qwen3-32b"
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
                id: "p1",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-32b",
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
              })}\n\n`
            );
          } else {
            res.write(
              `data: ${JSON.stringify({
                id: "p2",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-32b",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      content: "Started background indexer; parent turn finished!"
                    },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "p2",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-32b",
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
    await new Promise<void>((resolve) => llmSrv.listen(0, "127.0.0.1", () => resolve()));
    const llmPort = (llmSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => llmSrv.close(() => resolve())));

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify({
        hostName: "zivatron-agent-host",
        toolApprovalPolicy: "balanced",
        cloudConfirmationGate: "once_per_session",
        defaultNodeId: "local-primary",
        defaultWorkspaceId: "default",
        onboardingCompleted: true
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "w4-ui-bg-token",
      pollOnStartup: false,
      cronTickIntervalMs: 0
    } as Parameters<typeof startAgentHostServer>[0] & { cronTickIntervalMs?: number });
    cleanups.push(() => server.close());

    server.engine.upsertNode({
      id: "local-primary",
      name: "Local Primary",
      shortName: "Primary",
      endpoint: `http://127.0.0.1:${llmPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "qwen3-32b",
      loadedModels: ["qwen3-32b"],
      contextWindow: 65536,
      maxSlots: 4,
      tier: "large",
      isCloud: false,
      selectableAsPrimary: true
    });

    const user = userEvent.setup({ delay: null });
    render(
      <WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="w4-ui-bg-token" />
    );

    const composer = await screen.findByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "Launch async background indexer");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    // Wait until parent turn has completely finished while background sub-agent is STILL running!
    await screen.findByText("Started background indexer; parent turn finished!");
    const subCard = await screen.findByTestId("subagent-card");
    expect(within(subCard).getByTestId("subagent-status-badge")).toHaveTextContent(/Running/i);

    // Interrupt Now button MUST still be visible and enabled!
    const interruptBtn = await screen.findByTestId("busy-interrupt-btn");
    await user.click(interruptBtn);

    await waitFor(() => {
      expect(within(screen.getByTestId("subagent-card")).getByTestId("subagent-status-badge")).toHaveTextContent(
        /Cancelled/i
      );
    });
  });

  test("Voice Dictation passes active workspaceId and hard-blocks cloud STT inside a Local-Only Workspace", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-w4-ui-stt-lock-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const origMediaDevices = navigator.mediaDevices;
    const origMediaRecorder = (globalThis as unknown as { MediaRecorder?: unknown }).MediaRecorder;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop: () => {} }]
        })
      }
    });
    class FakeMediaRecorder {
      mimeType = "audio/webm";
      state: "inactive" | "recording" = "inactive";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["PRIVATE-AUDIO"], { type: "audio/webm" }) });
        this.onstop?.();
      }
    }
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder = FakeMediaRecorder;
    cleanups.push(() => {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: origMediaDevices
      });
      (globalThis as unknown as { MediaRecorder?: unknown }).MediaRecorder = origMediaRecorder;
    });

    let cloudSttHit = false;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).includes("cloud-stt.example.com")) {
        cloudSttHit = true;
      }
      throw new Error("Unexpected network fetch");
    };

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify({
        hostName: "zivatron-agent-host",
        toolApprovalPolicy: "balanced",
        cloudConfirmationGate: "auto",
        defaultNodeId: "local-primary",
        defaultWorkspaceId: "private-ws",
        onboardingCompleted: true
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "w4-ui-stt-lock-token",
      pollOnStartup: false,
      cronTickIntervalMs: 0,
      fetchImpl
    });
    cleanups.push(() => server.close());

    server.engine.createWorkspace({ name: "private-ws", localOnly: true });
    server.engine.upsertNode({
      id: "cloud-stt",
      name: "Cloud Whisper API",
      shortName: "CloudSTT",
      endpoint: "https://cloud-stt.example.com/v1",
      capabilities: ["stt"],
      defaultModel: "whisper-1",
      loadedModels: ["whisper-1"],
      contextWindow: 4096,
      maxSlots: 2,
      tier: "small",
      isCloud: true,
      selectableAsPrimary: false,
      apiKey: "sk-cloud-stt-123456"
    });

    const user = userEvent.setup({ delay: null });
    render(
      <WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="w4-ui-stt-lock-token" />
    );

    await screen.findByText(/New Session in private-ws/i);
    const micBtn = await screen.findByTestId("voice-dictation-btn");
    await user.click(micBtn);
    await user.click(micBtn);

    const alertBanner = await screen.findByRole("alert");
    expect(alertBanner).toHaveTextContent(/Local-Only Workspace/i);
    expect(cloudSttHit).toBe(false);
  });
});
