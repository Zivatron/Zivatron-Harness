import { afterEach, describe, expect, test } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { startAgentHostServer } from "@zivatron/server";
import type { SidecarInstallerAdapter, SidecarProcessAdapter } from "@zivatron/core";
import { WorkbenchApp } from "../src/App.tsx";

function createFakeSidecarProcessAdapter() {
  let nextPid = 71000;
  const spawned: Array<{ kind: string; port: number; modelId: string; pid: number; killed: boolean }> = [];
  const adapter: SidecarProcessAdapter = {
    spawn(input) {
      const pid = nextPid++;
      const record = { kind: input.kind, port: input.port, modelId: input.modelId, pid, killed: false };
      spawned.push(record);
      const listeners: Array<(code: number | null) => void> = [];
      return {
        pid,
        kill() {
          if (!record.killed) {
            record.killed = true;
            for (const cb of listeners) cb(0);
          }
        },
        onExit(cb) {
          listeners.push(cb);
        }
      };
    }
  };
  return { adapter, spawned };
}

describe("Seam 2: Wave 4 HITL Feedback UI — Sidecar Install/Uninstall Cards, Refined Setup Wizard, Composer Attachments/Paste, MCP Quick-Fill Presets & Cron Fallback Picker", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("Items 1 & 2: Setup Wizard hides Close & Skip on mandatory first run, removes 'Use as JEV Router' from Section 2, expands inline 'I have my own already configured' panels in Section 3, and Settings renders Install/Progress/Uninstall for both JEV & Whisper STT sidecars", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-hitl-wiz-ui-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "http://127.0.0.1:1234/v1/models") {
        return new Response(
          JSON.stringify({ object: "list", data: [{ id: "qwen3-32b-instruct", loaded: true }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "http://127.0.0.1:11434/v1/models") {
        return new Response(
          JSON.stringify({ object: "list", data: [{ id: "qwen3-4b-local", loaded: true }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      throw new Error("ECONNREFUSED");
    };

    let releaseInstallGate!: () => void;
    const installGate = new Promise<void>((r) => {
      releaseInstallGate = r;
    });

    const fakeInstaller: SidecarInstallerAdapter = {
      async install({ kind, sidecarDir, modelId, onProgress }) {
        fs.mkdirSync(sidecarDir, { recursive: true });
        onProgress({ kind, progressPct: 42, progressLabel: `Downloading ${kind} weights (42%)…` });
        if (kind === "stt") {
          await installGate;
        }
        const binPath = path.join(sidecarDir, kind === "jev_router" ? "llama-server.exe" : "whisper-server.exe");
        const modelPath = path.join(sidecarDir, kind === "jev_router" ? `${modelId}.gguf` : "ggml-base.en.bin");
        fs.writeFileSync(binPath, "BIN", "utf8");
        fs.writeFileSync(modelPath, "WEIGHTS", "utf8");
        onProgress({ kind, progressPct: 100, progressLabel: "Ready" });
        return { binaryPath: binPath, modelPath, modelId };
      }
    };

    const fakeProc = createFakeSidecarProcessAdapter();
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "hitl-wiz-ui-token",
      pollOnStartup: false,
      fetchImpl,
      sidecarProcessAdapter: fakeProc.adapter,
      sidecarInstallerAdapter: fakeInstaller
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="hitl-wiz-ui-token" />);

    // 1. Mandatory first-run Setup Wizard: NO "Skip for Now" and NO "Close" button!
    const wizard = await screen.findByRole("dialog", { name: /Setup Wizard/i });
    expect(within(wizard).queryByRole("button", { name: /Skip for Now/i })).not.toBeInTheDocument();
    expect(within(wizard).queryByRole("button", { name: /^Close$/i })).not.toBeInTheDocument();

    // 2. Section 2 heading & discovered endpoints show "Use Existing LLM" WITHOUT "Use as JEV Router"
    expect(
      within(wizard).getByText(/2\. Probe Local LLM & Configure Decision Model and STT Endpoints/i)
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(within(wizard).getByText(/qwen3-32b-instruct/i)).toBeInTheDocument();
    });
    expect(
      within(wizard).getAllByRole("button", { name: /Use Existing LLM/i }).length
    ).toBeGreaterThanOrEqual(1);
    expect(
      within(wizard).queryByRole("button", { name: /Use as JEV Router/i })
    ).not.toBeInTheDocument();

    // 3. Section 3 cards have "I have my own already configured" opt-in checkboxes
    const jevCard = within(wizard).getByTestId("wizard-jev-sidecar-card");
    const sttCard = within(wizard).getByTestId("wizard-stt-sidecar-card");
    expect(sttCard).toBeInTheDocument();

    // Hardware-based recommendation renders uniform bracketed label + halftone-gray "Recommended" after the brackets!
    const wizardHalftoneRec = within(jevCard).getByTestId("preset-recommended-halftone");
    expect(wizardHalftoneRec).toHaveTextContent("Recommended");
    expect(jevCard).toHaveTextContent("H2O-Lightning-4B (2.7 GB · #1 Decision Bench)");

    const jevOwnCheckbox = within(jevCard).getByLabelText(/I have my own already configured/i);
    await user.click(jevOwnCheckbox);

    // Inline configuration panel expands inside the JEV card!
    const customJevEndpointInput = within(jevCard).getByLabelText(/Decision Router Endpoint URL/i);
    const customJevModelInput = within(jevCard).getByLabelText(/Decision Router Model Name/i);
    await user.clear(customJevEndpointInput);
    await user.type(customJevEndpointInput, "http://127.0.0.1:11434/v1");
    await user.clear(customJevModelInput);
    await user.type(customJevModelInput, "qwen3-4b-local");

    // Leave Whisper STT unchecked ("I have my own already configured" = false) -> Complete Setup
    await user.click(within(wizard).getByRole("button", { name: /Complete Setup/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Setup Wizard/i })).not.toBeInTheDocument();
    });

    // JEV built-in sidecar was overridden & stopped in favor of custom JEV endpoint!
    expect(
      fakeProc.spawned.filter((s) => s.kind === "jev_router").every((s) => s.killed)
    ).toBe(true);
    expect(
      server.engine.getSidecars().find((s) => s.kind === "jev_router")?.status
    ).toBe("overridden");

    // 4. Open Settings -> Re-opening Setup Wizard from Settings NOW shows the "Close" button!
    await user.click(screen.getByRole("button", { name: /^Settings$/i }));
    await user.click(await screen.findByRole("button", { name: /Open Setup Wizard/i }));
    const reopenedWizard = await screen.findByRole("dialog", { name: /Setup Wizard/i });
    const closeBtn = within(reopenedWizard).getByRole("button", { name: /^Close$/i });
    await user.click(closeBtn);

    // 5. Companion Whisper STT Sidecar card in Settings: test Install & Start live progress -> Running -> Uninstall Sidecar!
    const whisperSettingsCard = await screen.findByTestId("whisper-stt-settings-card");
    // Unblock any pending install or trigger fresh Uninstall -> Install cycle
    releaseInstallGate();
    await waitFor(() => {
      expect(
        within(whisperSettingsCard).queryByRole("button", { name: /Uninstall Sidecar/i }) ||
          within(whisperSettingsCard).queryByRole("button", { name: /Install & Start/i })
      ).toBeTruthy();
    });

    if (within(whisperSettingsCard).queryByRole("button", { name: /Uninstall Sidecar/i })) {
      await user.click(within(whisperSettingsCard).getByRole("button", { name: /Uninstall Sidecar/i }));
      await waitFor(() => {
        expect(within(whisperSettingsCard).getByRole("button", { name: /Install & Start/i })).toBeInTheDocument();
      });
    }

    // Gate the next install so we can observe the live progress bar in the UI!
    let finishSecondInstall!: () => void;
    const secondGate = new Promise<void>((r) => {
      finishSecondInstall = r;
    });
    const origInstall = fakeInstaller.install.bind(fakeInstaller);
    fakeInstaller.install = async (args) => {
      args.onProgress({
        kind: args.kind,
        progressPct: 42,
        progressLabel: "Downloading Whisper weights (42%)…"
      });
      await secondGate;
      return origInstall(args);
    };

    await user.click(within(whisperSettingsCard).getByRole("button", { name: /Install & Start/i }));
    await waitFor(() => {
      expect(whisperSettingsCard).toHaveTextContent(/Downloading Whisper weights \(42%\)/i);
    });

    finishSecondInstall();
    await waitFor(() => {
      expect(whisperSettingsCard).toHaveTextContent(/Built-in Whisper Sidecar · Online/i);
    });

    // Click Uninstall Sidecar -> removes binary/weights & returns to Not Installed!
    await user.click(within(whisperSettingsCard).getByRole("button", { name: /Uninstall Sidecar/i }));
    await waitFor(() => {
      expect(within(whisperSettingsCard).getByRole("button", { name: /Install & Start/i })).toBeInTheDocument();
    });

    // 6. Decision Model Preset selector on Built-in JEV Sidecar card offers all 3 verified Apache-2.0 /v1/systemone GGUFs!
    const jevSettingsCard = await screen.findByTestId("jev-router-settings-card");
    const presetSelect = within(jevSettingsCard).getByLabelText(
      /Decision Model Preset/i
    ) as HTMLSelectElement;
    expect(Array.from(presetSelect.options).map((o) => o.value)).toEqual([
      "h2o-lightning-4b-Q4_K_M",
      "Kev-0.8B-Q8_0",
      "Clef-Flash-Q4_K_M"
    ]);
    await user.selectOptions(presetSelect, "Kev-0.8B-Q8_0");
    await user.click(within(jevSettingsCard).getByRole("button", { name: /Install & Start/i }));
    await waitFor(() => {
      expect(jevSettingsCard).toHaveTextContent(/Kev-0\.8B-Q8_0/i);
    });
  }, 20000);

  test("Items 3, 4 & 5: Composer + Attach & Ctrl+V image paste send multimodal attachments and render chips in chat history, MCP Servers renders page-scroll + Quick-Fill Integration Presets, and Crons supports Fallback Hardware Node & Model", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-hitl-ui-345-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let lastPostedChatBody: Record<string, unknown> | null = null;
    const llmServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen2.5-vl-32b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          lastPostedChatBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "ui-vlm-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen2.5-vl-32b",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "Received your pasted image and notes!" },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "ui-vlm-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "qwen2.5-vl-32b",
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
    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", () => resolve()));
    const llmPort = (llmServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => llmServer.close(() => resolve())));

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify({
        hostName: "zivatron-agent-host",
        toolApprovalPolicy: "balanced",
        cloudConfirmationGate: "once_per_session",
        defaultNodeId: "primary-vlm",
        defaultWorkspaceId: "default",
        onboardingCompleted: true
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "hitl-ui-345-token",
      pollOnStartup: false,
      cronTickIntervalMs: 0
    });
    cleanups.push(() => server.close());

    server.engine.upsertNode({
      id: "primary-vlm",
      name: "DGX Spark · VLM",
      shortName: "DGX Spark",
      endpoint: `http://127.0.0.1:${llmPort}/v1`,
      capabilities: ["llm", "vision"],
      defaultModel: "qwen2.5-vl-32b",
      loadedModels: ["qwen2.5-vl-32b"],
      contextWindow: 131072,
      maxSlots: 2,
      tier: "large",
      isCloud: false,
      selectableAsPrimary: true
    });
    server.engine.upsertNode({
      id: "backup-workstation",
      name: "Workstation · 14B",
      shortName: "Workstation",
      endpoint: `http://127.0.0.1:${llmPort}/v1`,
      capabilities: ["llm"],
      defaultModel: "qwen3-14b-backup",
      loadedModels: ["qwen3-14b-backup"],
      contextWindow: 65536,
      maxSlots: 2,
      tier: "medium",
      isCloud: false,
      selectableAsPrimary: true
    });

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="hitl-ui-345-token" />);

    // ==================== ITEM 3: COMPOSER + ATTACH & CTRL+V IMAGE PASTE ====================
    const attachBtn = await screen.findByTestId("composer-attach-btn");
    expect(attachBtn).toBeInTheDocument();

    // Upload a text file via the hidden file input
    const fileInput = screen.getByTestId("composer-file-input") as HTMLInputElement;
    const textFile = new File(["revenue,42000"], "q1-metrics.csv", { type: "text/csv" });
    await user.upload(fileInput, textFile);

    // Paste a screenshot image onto the composer textarea via Ctrl+V (onPaste)!
    const composer = screen.getByPlaceholderText(/Ask Zivatron/i);
    const pastedImage = new File(["PNG-CLIPBOARD-DATA"], "clipboard-shot.png", {
      type: "image/png"
    });
    fireEvent.paste(composer, {
      clipboardData: {
        items: [
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => pastedImage
          }
        ],
        files: [pastedImage]
      }
    });

    const attachmentsBar = await screen.findByTestId("composer-attachments-bar");
    await waitFor(() => {
      expect(within(attachmentsBar).getByText("q1-metrics.csv")).toBeInTheDocument();
      expect(within(attachmentsBar).getByText("clipboard-shot.png")).toBeInTheDocument();
    });

    // Send WITHOUT typing any prompt text (allowed because attachments.length > 0!)
    const sendBtn = screen.getByRole("button", { name: /Send message/i }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    await user.click(sendBtn);

    await screen.findByText("Received your pasted image and notes!");
    expect(lastPostedChatBody).not.toBeNull();

    // Verify chat history user bubble displays both the attached image thumbnail and file chip!
    expect(screen.getByText("q1-metrics.csv")).toBeInTheDocument();
    expect(screen.getByAltText("clipboard-shot.png")).toBeInTheDocument();

    // ==================== ITEM 4: UN-HIDE MCP SERVERS PAGE + QUICK-FILL PRESETS ====================
    await user.click(screen.getByRole("button", { name: /MCP Servers/i }));
    const mcpView = await screen.findByTestId("mcp-servers-view");
    expect(mcpView.className).toContain("page-scroll");

    const presetsBar = within(mcpView).getByTestId("mcp-quick-fill-presets");
    const registerBtn = within(mcpView).getByRole("button", { name: /Register MCP Server/i });
    // Quick-Fill Integration Presets sits at the bottom BELOW the Register Custom MCP Server form!
    expect(
      Boolean(registerBtn.compareDocumentPosition(presetsBar) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);
    await user.click(within(presetsBar).getByRole("button", { name: /Google Workspace MCP/i }));

    const serverNameInput = within(mcpView).getByLabelText(/Server Name/i) as HTMLInputElement;
    expect(serverNameInput.value).toBe("Google Workspace MCP");
    const envTextarea = within(mcpView).getByLabelText(/Host-Side Environment Secrets/i) as HTMLTextAreaElement;
    expect(envTextarea.value).toContain("GOOGLE_OAUTH_CLIENT_ID=");

    await user.click(within(presetsBar).getByRole("button", { name: /Discord MCP/i }));
    expect(serverNameInput.value).toBe("Discord MCP");
    expect(envTextarea.value).toContain("DISCORD_BOT_TOKEN=");

    // ==================== ITEM 5: CRONS FALLBACK HARDWARE NODE & MODEL PICKER ====================
    await user.click(screen.getByRole("button", { name: /^Crons$/i }));
    const cronBuilder = await screen.findByTestId("cron-inline-builder");

    const fallbackNodeSelect = within(cronBuilder).getByLabelText(
      /Cron Fallback Hardware Node/i
    ) as HTMLSelectElement;
    await user.selectOptions(fallbackNodeSelect, "backup-workstation");

    const fallbackModelSelect = within(cronBuilder).getByLabelText(
      /Cron Fallback Model/i
    ) as HTMLSelectElement;
    expect(fallbackModelSelect.value).toBe("qwen3-14b-backup");

    await user.type(within(cronBuilder).getByLabelText(/Cron Name/i), "Resilient Nightly Brief");
    await user.type(
      within(cronBuilder).getByLabelText(/Cron Prompt/i),
      "Compile nightly sales brief."
    );
    await user.click(within(cronBuilder).getByRole("button", { name: /Create Cron/i }));

    const cronList = await screen.findByTestId("crons-list");
    await waitFor(() => {
      expect(within(cronList).getByText("Resilient Nightly Brief")).toBeInTheDocument();
      expect(within(cronList).getByText(/Fallback:\s*backup-workstation/i)).toBeInTheDocument();
    });

    // ==================== LIVE HARDWARE RACK INLINE RENAME + PER-MODEL VRAM BAR ====================
    const rack = screen.getByTestId("environment-monitor-rack");
    const backupCard = within(rack).getByTestId("rack-node-card-backup-workstation");

    // 1. Click inline ✎ pencil next to node name and rename to "DGX Spark Backup"
    const renameBtn = within(backupCard).getByRole("button", { name: /Rename/i });
    await user.click(renameBtn);
    const renameInput = within(backupCard).getByRole("textbox", { name: /Edit name for/i });
    await user.clear(renameInput);
    await user.type(renameInput, "DGX Spark Backup{Enter}");
    await waitFor(() => {
      expect(within(backupCard).getByText("DGX Spark Backup")).toBeInTheDocument();
    });

    // 2. Configure 8 GB model footprint on 16 GB card -> renders "50% VRAM" slot under status bubble + Model VRAM gauge bar!
    const vramTrigger =
      within(backupCard).queryByTestId("rack-vram-slot-backup-workstation") ??
      within(backupCard).getByTestId("rack-set-vram-btn-backup-workstation");
    await user.click(vramTrigger);
    const vramEditor = within(backupCard).getByTestId("rack-vram-editor-backup-workstation");
    const modelFpInput = within(vramEditor).getByLabelText(/Model Footprint \(GB\)/i);
    const cardVramInput = within(vramEditor).getByLabelText(/Card \/ Host VRAM \(GB\)/i);
    await user.clear(modelFpInput);
    await user.type(modelFpInput, "8");
    await user.clear(cardVramInput);
    await user.type(cardVramInput, "16");
    await user.click(within(vramEditor).getByRole("button", { name: /Save VRAM/i }));

    await waitFor(() => {
      expect(within(backupCard).getByTestId("rack-vram-slot-backup-workstation")).toHaveTextContent(
        "50% VRAM"
      );
      expect(
        within(backupCard).getByTestId("rack-model-vram-bar-backup-workstation")
      ).toHaveTextContent("8 / 16 GB");
    });
  }, 20000);
});
