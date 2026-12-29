import { afterEach, describe, expect, test } from "vitest";
import React from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { startAgentHostServer } from "@zivatron/server";
import type { SidecarProcessAdapter } from "@zivatron/core";
import { createWebSocketAcpClient } from "../src/acp-client.ts";
import { WorkbenchApp } from "../src/App.tsx";

function createFakeSidecarAdapter() {
  let nextPid = 52000;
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

describe("Seam 2: Voice (STT/TTS), First-Run Onboarding, Zero-Config JEV Sidecar Card & Inline Node Tiers", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("auto-shows First-Run Setup Wizard, saves ENVIRONMENT.md identity, probes LLM & STT endpoints, provisions Built-in JEV Sidecar, renders zero-config JEV Sidecar Status card with collapsed Advanced drawer, and supports inline Node tier editing", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-voice-ui-s5-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "http://127.0.0.1:1234/v1/models") {
        return new Response(
          JSON.stringify({ object: "list", data: [{ id: "qwen3-14b-instruct", loaded: true }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "http://127.0.0.1:9000/v1/models") {
        return new Response(
          JSON.stringify({ object: "list", data: [{ id: "faster-whisper-medium", loaded: true }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      throw new Error("ECONNREFUSED");
    };

    const fakeProc = createFakeSidecarAdapter();
    const server = await startAgentHostServer({
      homeDir,
      accessToken: "ui-s5-token",
      port: 0,
      pollOnStartup: false,
      fetchImpl,
      sidecarProcessAdapter: fakeProc.adapter
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="ui-s5-token" />);

    // 1. Setup Wizard auto-opens on first launch
    const wizard = await screen.findByRole("dialog", { name: /Setup Wizard/i });
    await user.type(within(wizard).getByLabelText(/Your Name/i), "Elena Vance");
    await user.type(within(wizard).getByLabelText(/Business \/ Organization/i), "Vance Studio");
    const tzInput = within(wizard).getByLabelText(/Timezone/i);
    await user.clear(tzInput);
    await user.type(tzInput, "America/New_York");

    // Probe localhost/LAN inside Setup Wizard -> discovers LLM + STT
    await user.click(within(wizard).getByRole("button", { name: /Probe Localhost & LAN/i }));
    await waitFor(() => {
      expect(within(wizard).getByText(/faster-whisper-medium/i)).toBeInTheDocument();
      expect(within(wizard).getByText(/qwen3-14b-instruct/i)).toBeInTheDocument();
    });

    // Select detected existing STT server -> skips redundant Whisper sidecar
    await user.click(within(wizard).getByRole("button", { name: /Use Existing STT/i }));
    await user.click(within(wizard).getByRole("button", { name: /Complete Setup/i }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Setup Wizard/i })).not.toBeInTheDocument();
    });

    // Verify ENVIRONMENT.md identity persisted via public ACP initialize() state and JEV sidecar provisioned
    const verifyClient = createWebSocketAcpClient({
      wsUrl: `${server.wsUrl}/acp`,
      token: "ui-s5-token"
    });
    cleanups.push(() => verifyClient.close());
    const verifiedInit = await verifyClient.initialize();
    expect(verifiedInit.state.onboarding?.completed).toBe(true);
    expect(verifiedInit.state.onboarding?.identity).toEqual({
      ownerName: "Elena Vance",
      organizationName: "Vance Studio",
      timezone: "America/New_York"
    });
    expect(fakeProc.spawned.map((s) => s.kind)).toEqual(["jev_router"]);

    // 2. Settings View -> Zero-config Built-in Decision Model Sidecar Status card + collapsed Advanced drawer
    await user.click(screen.getByRole("button", { name: /^Settings$/i }));
    const jevCard = await screen.findByTestId("jev-router-settings-card");
    expect(jevCard).toHaveTextContent(/Built-in Decision Model Sidecar · Online & Warm/i);
    expect(jevCard).toHaveTextContent(/h2o-lightning-4b-Q4_K_M/i);
    expect(jevCard).toHaveTextContent(/11435/);

    // Advanced drawer is collapsed by default
    const advancedDrawer = within(jevCard).getByTestId("jev-advanced-drawer") as HTMLDetailsElement;
    expect(advancedDrawer.open).toBe(false);

    // Toggle On-Demand residency
    await user.click(within(jevCard).getByRole("button", { name: /On-Demand/i }));
    await waitFor(() => {
      expect(jevCard).toHaveTextContent(/Built-in Decision Model Sidecar · Online & On-Demand/i);
    });

    // Can re-open Setup Wizard from Settings
    await user.click(screen.getByRole("button", { name: /Open Setup Wizard/i }));
    expect(await screen.findByRole("dialog", { name: /Setup Wizard/i })).toBeInTheDocument();
    await user.click(within(screen.getByRole("dialog", { name: /Setup Wizard/i })).getByRole("button", { name: /Close/i }));

    // 3. Nodes View -> Primary node tier is directly editable inline on each node card
    await user.click(screen.getByRole("button", { name: /^Nodes\b/i }));
    const tierSelect = await screen.findByLabelText(/Tier for Workstation · LM Studio/i);
    expect((tierSelect as HTMLSelectElement).value).toBe("medium");
    await user.selectOptions(tierSelect, "small");

    await waitFor(async () => {
      const listed = await verifyClient.initialize();
      expect(
        listed.state.nodes.find((n) => n.id === "workstation-lmstudio")?.tier
      ).toBe("small");
    });
  }, 15000);

  test("records voice dictation via composer mic button and inserts STT transcript into composer, renders inline TTS audio player inside assistant message from speak tool, and persists Auto-play audio toggle", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-voice-ui-s6-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Stub browser MediaRecorder + navigator.mediaDevices.getUserMedia in jsdom
    const origMediaDevices = navigator.mediaDevices;
    const origMediaRecorder = (globalThis as unknown as { MediaRecorder?: unknown }).MediaRecorder;

    const stopTrack = () => {};
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop: stopTrack }]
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
        this.ondataavailable?.({ data: new Blob(["FAKE-AUDIO-BYTES"], { type: "audio/webm" }) });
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

    // Scripted local LLM that calls `speak` tool then completes
    let step = 0;
    const llmServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-14b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          step += 1;
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (step === 1) {
            res.write(
              `data: ${JSON.stringify({
                id: "u1",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      content: "Playing your briefing now.",
                      tool_calls: [
                        {
                          index: 0,
                          id: "call-speak-ui-1",
                          type: "function",
                          function: {
                            name: "speak",
                            arguments: JSON.stringify({
                              text: "All local systems are green."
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
                id: "u1",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
              })}\n\n`
            );
          } else {
            res.write(
              `data: ${JSON.stringify({
                id: "u2",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "Briefing ready." },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: "u2",
                object: "chat.completion.chunk",
                created: 1,
                model: "qwen3-14b",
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
    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", () => resolve()));
    const llmPort = (llmServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => llmServer.close(() => resolve())));

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "http://127.0.0.1:9000/v1/audio/transcriptions") {
        return new Response(JSON.stringify({ text: "Summarize today's fleet status aloud." }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (url === "http://127.0.0.1:9005/v1/audio/speech") {
        return new Response(Buffer.from("FAKE-MP3"), {
          status: 200,
          headers: { "content-type": "audio/mpeg" }
        });
      }
      return fetch(input, init);
    };

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify({
        hostName: "zivatron-agent-host",
        toolApprovalPolicy: "balanced",
        cloudConfirmationGate: "once_per_session",
        defaultNodeId: "local-llm",
        defaultWorkspaceId: "default",
        onboardingCompleted: true,
        autoPlayAudio: false
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "local-llm",
            name: "Workstation LLM",
            shortName: "Workstation",
            endpoint: `http://127.0.0.1:${llmPort}/v1`,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b",
            loadedModels: ["qwen3-14b"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "whisper-stt",
            name: "Local Whisper STT",
            shortName: "Whisper",
            endpoint: "http://127.0.0.1:9000/v1",
            capabilities: ["stt"],
            defaultModel: "whisper-medium",
            loadedModels: ["whisper-medium"],
            contextWindow: 4096,
            maxSlots: 2,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          },
          {
            id: "kokoro-tts",
            name: "Local Kokoro TTS",
            shortName: "Kokoro",
            endpoint: "http://127.0.0.1:9005/v1",
            capabilities: ["tts"],
            defaultModel: "kokoro-v1",
            loadedModels: ["kokoro-v1"],
            contextWindow: 4096,
            maxSlots: 2,
            tier: "small",
            isCloud: false,
            selectableAsPrimary: false
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "ui-s6-token",
      port: 0,
      pollOnStartup: false,
      fetchImpl
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="ui-s6-token" />);

    // 1. Toggle "Auto-play audio" ON from top controls and verify persistence
    const autoPlayToggle = await screen.findByTestId("auto-play-audio-toggle");
    expect(autoPlayToggle).toHaveAttribute("aria-pressed", "false");
    await user.click(autoPlayToggle);
    await waitFor(() => {
      expect(autoPlayToggle).toHaveAttribute("aria-pressed", "true");
    });

    // 2. Click composer Voice Dictation mic button (start -> stop) -> inserts STT transcript into composer!
    const micBtn = screen.getByTestId("voice-dictation-btn");
    await user.click(micBtn); // start recording
    await user.click(micBtn); // stop recording & transcribe

    const composer = screen.getByPlaceholderText(/Ask Zivatron/i) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(composer.value).toBe("Summarize today's fleet status aloud.");
    });

    // 3. Send the dictated message -> assistant calls `speak` -> renders inline playable <audio> clip with autoPlay=true!
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    const player = await screen.findByTestId("inline-tts-audio-player");
    const audioEl = within(player).getByTestId("inline-tts-audio-element") as HTMLAudioElement;
    expect(audioEl.getAttribute("src")).toMatch(/\/audio\/tts_.*\.mp3\?token=ui-s6-token/);
    expect(audioEl.autoplay).toBe(true);
    expect(player).toHaveTextContent(/All local systems are green\./i);
  }, 15000);
});
