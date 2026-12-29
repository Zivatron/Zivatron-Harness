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
import { WorkbenchApp } from "../src/App.tsx";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeSidecarAdapter() {
  let nextPid = 81000;
  const adapter: SidecarProcessAdapter = {
    spawn() {
      const pid = nextPid++;
      const listeners: Array<(code: number | null) => void> = [];
      return {
        pid,
        kill() {
          for (const cb of listeners) cb(0);
        },
        onExit(cb) {
          listeners.push(cb);
        }
      };
    }
  };
  return { adapter };
}

describe("Wave 5 HITL Feedback — Web Workbench UI Verification", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("Groups 1, 2, 3 & 4: Decision Router rebrand + None(0) timeout, decluttered composer (hiding seed controls once active), Memory & Skill Z-Bolt pickers, 4-option Evolve popover & Digest with working glitz, and busy-turn Mic + non-disabled Steer/Follow-Up focus", async () => {
    const homeDir = createTempDir("ziv-w5-ui-g1234-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Stub browser MediaRecorder so VoiceDictationButton works during busy streaming turn!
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
        this.ondataavailable?.({ data: new Blob(["AUDIO"], { type: "audio/webm" }) });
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

    // Seed workspace memory & skill
    fs.mkdirSync(path.join(homeDir, "memories"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "memories", "client-slas.md"),
      "---\nname: client-slas\ndescription: Enterprise SLA response windows\n---\n## SLAs\n- P1 within 15m.\n",
      "utf8"
    );
    fs.mkdirSync(path.join(homeDir, "skills", "ops-triage"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "skills", "ops-triage", "SKILL.md"),
      "---\nname: ops-triage\ndescription: Triage production alerts\n---\n# Ops Triage\n1. Check logs.\n",
      "utf8"
    );

    let releaseBusyTurn!: () => void;
    const busyTurnGate = new Promise<void>((r) => {
      releaseBusyTurn = r;
    });
    cleanups.push(() => releaseBusyTurn());

    let releaseEvolveDraft!: () => void;
    const evolveDraftGate = new Promise<void>((r) => {
      releaseEvolveDraft = r;
    });
    cleanups.push(() => releaseEvolveDraft());

    let turnIdx = 0;
    const primarySrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-14b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", async () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model: string;
            messages: Array<{ role: string; content: string }>;
          };
          const sys = String(parsed.messages.find((m) => m.role === "system")?.content ?? "");
          if (sys.includes("Built-In Evolve Sub-Agent")) {
            await evolveDraftGate;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                id: "evo-ui",
                object: "chat.completion",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: JSON.stringify({
                        name: "ops-triage",
                        description: "Polished ops triage procedure",
                        tags: ["ops"],
                        body: "# Ops Triage\n\n## Steps\n1. Verify exit code 0.\n"
                      })
                    },
                    finish_reason: "stop"
                  }
                ]
              })
            );
            return;
          }

          const currentTurn = turnIdx++;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: `t-${currentTurn}`,
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    content:
                      currentTurn === 0
                        ? "Streaming first chunk..."
                        : "Turn 2 completed cleanly."
                  },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          if (currentTurn === 0) {
            await busyTurnGate;
          }
          res.write(
            `data: ${JSON.stringify({
              id: `t-${currentTurn}`,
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
    await new Promise<void>((resolve) => primarySrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => primarySrv.close(() => resolve())));
    const primaryUrl = `http://127.0.0.1:${(primarySrv.address() as AddressInfo).port}/v1`;

    // Warm Decision Router sidecar that returns post-turn Evolve suggestion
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
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "h2o-lightning-4b-Q4_K_M",
            answers: {
              shouldEvolve: { type: "noul", noul: 0.91 },
              suggestedKind: { type: "choice", choice: "skill" },
              focusCategory: { type: "choice", choice: "troubleshooting_fix" }
            }
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => routerSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => routerSrv.close(() => resolve())));
    const routerPort = (routerSrv.address() as AddressInfo).port;

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "ziv-w5-ui",
          toolApprovalPolicy: "yolo",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "ws-14b",
          defaultWorkspaceId: "default",
          jevRouterTimeoutMs: 3950,
          evolveWatcherEnabled: true,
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
              id: "ws-14b",
              name: "Workstation 14B",
              shortName: "WS14",
              endpoint: primaryUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-14b",
              loadedModels: ["qwen3-14b"],
              contextWindow: 65536,
              maxSlots: 4,
              tier: "medium",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "whisper-stt",
              name: "Local Whisper STT",
              shortName: "Whisper",
              endpoint: "http://127.0.0.1:19000/v1",
              capabilities: ["stt"],
              defaultModel: "whisper-base.en",
              loadedModels: ["whisper-base.en"],
              contextWindow: 4096,
              maxSlots: 2,
              tier: "small",
              isCloud: false,
              selectableAsPrimary: false
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "http://127.0.0.1:19000/v1/audio/transcriptions") {
        return new Response(JSON.stringify({ text: "Dictated mid-turn steering note" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return fetch(input, init);
    };

    const fakeSidecar = createFakeSidecarAdapter();
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: "w5-ui-token",
      pollOnStartup: false,
      fetchImpl,
      sidecarProcessAdapter: fakeSidecar.adapter
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="w5-ui-token" />);

    // Wait for ACP WebSocket connection + catalog initialization to complete
    expect(
      await screen.findByTestId("loadout-chk-inspector-memory-client-slas")
    ).toBeInTheDocument();

    // --- 1. Fresh unstarted session: composer shows Seed segmented control + Memory ▾ & Skill ▾ Z-Bolt dropdowns (and NO old Evolve kind/target selects!) ---
    expect(await screen.findByTestId("composer-seed-auto")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-evolve-kind")).toBeNull();
    expect(screen.queryByTestId("composer-evolve-target")).toBeNull();

    // Switch to Manual-Seed on fresh session -> composer-manual-seed-bar appears
    await user.click(screen.getByTestId("composer-seed-manual"));
    expect(screen.getByTestId("composer-manual-seed-bar")).toBeInTheDocument();

    // Composer Memory ▾ and Skill ▾ Z-Bolt checkbox dropdowns work right from the composer toolbar
    await user.click(screen.getByTestId("composer-memory-trigger"));
    await user.click(screen.getByTestId("loadout-chk-composer-memory-client-slas"));
    expect(screen.getByTestId("composer-memory-count")).toHaveTextContent("1");

    await user.click(screen.getByTestId("composer-skills-trigger"));
    await user.click(screen.getByTestId("loadout-chk-composer-skill-ops-triage"));
    expect(screen.getByTestId("composer-skills-count")).toHaveTextContent("1");

    // --- 2. Start Turn 1 (gated in streaming): Seed controls auto-hide, Mic stays active, and empty Steer/Follow-Up are NOT disabled ---
    const composerTextarea = screen.getByPlaceholderText(/Ask Zivatron/i) as HTMLTextAreaElement;
    await user.type(composerTextarea, "Triage our alert workflow{Enter}");

    await waitFor(() => {
      expect(screen.getByTestId("busy-turn-composer")).toBeInTheDocument();
      expect(screen.getByText(/Streaming first chunk/i)).toBeInTheDocument();
    });

    // Redundant composer Seed controls are hidden once session is active/streaming!
    expect(screen.queryByTestId("composer-seed-auto")).toBeNull();
    expect(screen.queryByTestId("composer-seed-manual")).toBeNull();
    expect(screen.queryByTestId("composer-manual-seed-bar")).toBeNull();

    // Memory ▾ and Skill ▾ remain accessible right in the composer header!
    expect(screen.getByTestId("composer-memory-trigger")).toBeInTheDocument();
    expect(screen.getByTestId("composer-skills-trigger")).toBeInTheDocument();

    // Empty-draft Steer & Queue Follow-Up are NOT disabled (no red not-allowed cursor) and focus composer when clicked!
    const steerBtn = screen.getByTestId("busy-steer-btn") as HTMLButtonElement;
    const queueBtn = screen.getByTestId("busy-queue-followup-btn") as HTMLButtonElement;
    expect(steerBtn.disabled).toBe(false);
    expect(queueBtn.disabled).toBe(false);
    expect(steerBtn.getAttribute("title")).toMatch(/Type or dictate a message first/i);
    composerTextarea.blur();
    await user.click(steerBtn);
    expect(document.activeElement).toBe(composerTextarea);

    // VoiceDictationButton remains rendered and usable DURING streaming!
    const micBtn = screen.getByTestId("voice-dictation-btn") as HTMLButtonElement;
    expect(micBtn.disabled).toBe(false);
    await user.click(micBtn); // start recording
    await user.click(micBtn); // stop & transcribe
    await waitFor(() => {
      expect(composerTextarea.value).toBe("Dictated mid-turn steering note");
    });
    await user.clear(composerTextarea);

    // Finish Turn 1 -> composer Seed controls STAY hidden on active session (`events.length > 0`)!
    releaseBusyTurn();
    await waitFor(() => {
      expect(screen.queryByTestId("busy-turn-composer")).toBeNull();
    });
    expect(screen.queryByTestId("composer-seed-auto")).toBeNull();
    expect(screen.queryByTestId("composer-manual-seed-bar")).toBeNull();

    // --- 3. Post-turn Warm Decision Router suggestion arrives: ThundercloudBoltIcon stays rendered, 4-option Evolve menu & Digest work, and drafting shows working-glitz! ---
    await waitFor(() => {
      expect(screen.getByTestId("composer-evolve-btn")).toHaveTextContent(
        /Verified troubleshooting fix/i
      );
    });
    // ThundercloudBoltIcon (`evolve-cloud-zbolt`) MUST still be inside `composer-evolve-btn`!
    expect(
      within(screen.getByTestId("composer-evolve-btn")).getByTestId("evolve-cloud-zbolt")
    ).toBeInTheDocument();

    // Open Left Sidebar Evolve Digest -> shows "Warm Decision Router" and all 4 options (Create Memory, Create Skill, Update Memory, Update Skill)
    await user.click(screen.getByTestId("sidebar-evolve-pill"));
    const digestModal = await screen.findByRole("dialog", { name: /Evolve Digest/i });
    expect(digestModal).toHaveTextContent("Warm Decision Router");
    expect(digestModal).not.toHaveTextContent("Warm JEV Watcher");
    expect(within(digestModal).getByRole("button", { name: /Create Memory/i })).toBeInTheDocument();
    expect(within(digestModal).getByRole("button", { name: /Create Skill/i })).toBeInTheDocument();
    expect(within(digestModal).getByRole("button", { name: /Update Memory/i })).toBeInTheDocument();
    expect(within(digestModal).getByRole("button", { name: /Update Skill/i })).toBeInTheDocument();
    await user.click(within(digestModal).getByRole("button", { name: /^Close$/i }));

    // Click composer Evolve button -> opens 4-option Evolve popover
    await user.click(screen.getByTestId("composer-evolve-btn"));
    const evolveMenu = await screen.findByTestId("composer-evolve-menu");
    expect(within(evolveMenu).getByTestId("evolve-action-create-memory")).toBeInTheDocument();
    expect(within(evolveMenu).getByTestId("evolve-action-create-skill")).toBeInTheDocument();
    expect(within(evolveMenu).getByTestId("evolve-action-update-memory")).toBeInTheDocument();
    expect(within(evolveMenu).getByTestId("evolve-action-update-skill")).toBeInTheDocument();

    // Select ops-triage in Update Skill (verify ZivatronMemoryWriter & ZivatronSkillWriter do NOT clutter it) and launch!
    const updateSkillSelect = within(evolveMenu).getByLabelText(
      /Select Skill to Update/i
    ) as HTMLSelectElement;
    const skillOpts = Array.from(updateSkillSelect.options).map((o) => o.textContent ?? "");
    expect(skillOpts.some((t) => t.includes("ops-triage"))).toBe(true);
    expect(skillOpts.some((t) => t.includes("ZivatronMemoryWriter"))).toBe(false);
    expect(skillOpts.some((t) => t.includes("ZivatronSkillWriter"))).toBe(false);
    await user.click(within(evolveMenu).getByTestId("evolve-action-update-skill"));

    // Animated composer drafting pill (`composer-evolve-drafting-pill`) has `.working-glitz` and `ZivatronSkillWriter` while drafting!
    const draftingPill = await screen.findByTestId("composer-evolve-drafting-pill");
    expect(draftingPill.className).toContain("working-glitz");
    expect(draftingPill).toHaveTextContent(/ZivatronSkillWriter/);

    releaseEvolveDraft();
    const diffDialog = await screen.findByRole("dialog", { name: /Evolve Diff Preview/i });
    await waitFor(() => {
      expect(within(diffDialog).getByTestId("evolve-unified-diff")).toHaveTextContent(
        "Verify exit code 0"
      );
    });
    await user.click(within(diffDialog).getByRole("button", { name: /^Cancel$/i }));

    // --- 4. Settings View: Built-in Decision Model Sidecar rebrand + setting timeout to "None" (0) from 3950! ---
    await user.click(screen.getByRole("button", { name: /^Settings$/i }));
    const routerCard = await screen.findByTestId("jev-router-settings-card");
    expect(routerCard).toHaveTextContent(/Built-in Decision Model Sidecar Status/i);
    expect(routerCard).toHaveTextContent(/Built-in Decision Model Sidecar · Online & Warm/i);
    expect(routerCard).not.toHaveTextContent(/JEV Sidecar/i);
    expect(routerCard).not.toHaveTextContent(/JEV Router/i);

    const timeoutInput = within(routerCard).getByLabelText(
      /Decision Router Timeout/i
    ) as HTMLInputElement;
    expect(timeoutInput.value).toBe("3950");
    await user.clear(timeoutInput);
    await user.type(timeoutInput, "None");

    await waitFor(() => {
      const diskCfg = JSON.parse(
        fs.readFileSync(path.join(homeDir, "config.json"), "utf8")
      ) as { jevRouterTimeoutMs?: number };
      expect(diskCfg.jevRouterTimeoutMs).toBe(0);
    });
  }, 20000);

  test("Groups 5 & 6: renders ToolApprovalCard BELOW streaming assistant card with waiting status & paused glitz, preserves manual reasoning trace collapse across view switches, updates Context Budget live per tool step, prevents 127.0.0.1 tunneled primary node VRAM misattribution, and displays Compaction Worker Node badge + transcript", async () => {
    const homeDir = createTempDir("ziv-w5-ui-g56-");
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    let releaseThinkingStep!: () => void;
    const thinkingStepGate = new Promise<void>((r) => {
      releaseThinkingStep = r;
    });
    cleanups.push(() => releaseThinkingStep());

    let stepCount = 0;
    const primarySrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen3-72b", loaded: true }]
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", async () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
          const s = stepCount++;
          res.writeHead(200, { "content-type": "text/event-stream" });

          if (s === 0) {
            // Stream thinking trace first and pause so UI test can collapse it & switch views!
            res.write(
              `data: ${JSON.stringify({
                id: "s0",
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      reasoning_content: "Analyzing multi-file schema before writing..."
                    },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
            await thinkingStepGate;
            // Emit tool_call (file_write -> triggers Balanced tool approval!) WITH 5400 token usage!
            res.write(
              `data: ${JSON.stringify({
                id: "s0",
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_approval_bottom",
                          type: "function",
                          function: {
                            name: "file_write",
                            arguments: JSON.stringify({
                              path: "schema-plan.md",
                              content: "# Schema Plan"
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
                id: "s0",
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                usage: {
                  prompt_tokens: 5200,
                  completion_tokens: 200,
                  total_tokens: 5400
                }
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }

          // Step 1 after user approves file_write
          res.write(
            `data: ${JSON.stringify({
              id: "s1",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "Schema plan written and verified." },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "s1",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 5800,
                completion_tokens: 100,
                total_tokens: 5900
              }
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
    await new Promise<void>((resolve) => primarySrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => primarySrv.close(() => resolve())));
    const primaryUrl = `http://127.0.0.1:${(primarySrv.address() as AddressInfo).port}/v1`;

    // Smaller local worker node (`Mac ultra M3` on localhost tunnel) for Compaction Sub-Agent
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
            id: "mac-comp",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    summary: "## Goal\nSchema plan written.\n## Next\nReview migrations.",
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
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "ziv-w5-g56",
          toolApprovalPolicy: "balanced",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "dgx-heavy",
          defaultWorkspaceId: "default",
          evolveWatcherEnabled: false,
          onboardingCompleted: true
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
              id: "dgx-heavy",
              name: "DGX Spark 72B",
              shortName: "DGX",
              endpoint: primaryUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b",
              loadedModels: ["qwen3-72b"],
              contextWindow: 102400,
              maxSlots: 2,
              tier: "large",
              vramCapacityGb: 128,
              modelVramGb: 42,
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
              contextWindow: 65536,
              maxSlots: 2,
              tier: "medium",
              modelVramGb: 22,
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
      accessToken: "w5-g56-token",
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="w5-g56-token" />);

    // --- 6A. Tunneled 127.0.0.1 primary node `Mac ultra M3` does NOT inherit Agent Host nvidia-smi 16GB VRAM -> shows "+ Set VRAM"! ---
    const macRackCard = await screen.findByTestId("rack-node-card-mac-ultra-m3");
    const setVramBtn = within(macRackCard).getByTestId("rack-set-vram-btn-mac-ultra-m3");
    expect(setVramBtn).toBeInTheDocument();

    // Calibrate Mac ultra M3 to 192 GB unified VRAM inline -> updates to 22 / 192 GB (11% VRAM)
    await user.click(setVramBtn);
    const vramEditor = within(macRackCard).getByTestId("rack-vram-editor-mac-ultra-m3");
    const capInput = within(vramEditor).getByLabelText(/Card \/ Host VRAM \(GB\)/i);
    await user.clear(capInput);
    await user.type(capInput, "192");
    await user.click(within(vramEditor).getByRole("button", { name: /Save VRAM/i }));

    await waitFor(() => {
      expect(within(macRackCard).getByTestId("rack-model-vram-bar-mac-ultra-m3")).toHaveTextContent(
        "22 / 192 GB"
      );
    });

    // --- 5A & 5B. Start streaming turn -> `.working-glitz` active & reasoning trace open -> collapse trace & switch Settings -> Chat -> stays collapsed! ---
    await user.click(screen.getByTestId("composer-seed-manual"));
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Draft schema plan{Enter}");

    const reasoningDetails = (await screen.findByTestId(
      "streaming-reasoning-details"
    )) as HTMLDetailsElement;
    expect(reasoningDetails.open).toBe(true);
    expect(screen.getByTestId("streaming-assistant-card").className).toContain("working-glitz");

    // User manually collapses reasoning trace
    const summaryEl = reasoningDetails.querySelector("summary")!;
    await user.click(summaryEl);
    expect(reasoningDetails.open).toBe(false);

    // Navigate away to Settings and back to Chat while turn is still streaming!
    const nav = screen.getByRole("navigation", { name: "Primary" });
    await user.click(within(nav).getByRole("button", { name: /^Settings$/i }));
    await screen.findByTestId("jev-router-settings-card");
    await user.click(within(nav).getByRole("button", { name: /^Chat/i }));

    const reasoningAfterReturn = (await screen.findByTestId(
      "streaming-reasoning-details"
    )) as HTMLDetailsElement;
    expect(reasoningAfterReturn.open).toBe(false);

    // --- 5C & 5D. Release Step 0 -> live per-step Context Budget updates to 5.4k mid-turn, ToolApprovalCard renders BELOW streaming card, status shows waiting, and glitz pauses! ---
    releaseThinkingStep();

    const approvalCard = await screen.findByTestId("tool-approval-card");
    const streamingCard = screen.getByTestId("streaming-assistant-card");

    // Verify DOM order: approvalCard is AFTER/BELOW streamingCard!
    expect(
      Boolean(
        streamingCard.compareDocumentPosition(approvalCard) & Node.DOCUMENT_POSITION_FOLLOWING
      )
    ).toBe(true);

    // Streaming assistant card shows waiting status instead of "Formulating response…" and pauses working-glitz!
    expect(streamingCard).toHaveTextContent(/Waiting for tool approval below/i);
    expect(streamingCard).not.toHaveTextContent(/Formulating response/i);
    expect(streamingCard.className).not.toContain("working-glitz");

    // Context Budget gauge ALREADY updated to 5.4k mid-turn before tool approval is resolved!
    await waitFor(() => {
      expect(screen.getByTestId("context-budget-label")).toHaveTextContent(/5\.4k \/ 100k tok/i);
    });

    // Approve tool call -> turn finishes cleanly!
    await user.click(within(approvalCard).getByRole("button", { name: /Allow Once/i }));
    await screen.findByText("Schema plan written and verified.");

    // --- 6B. Trigger compaction -> runs on `Mac ultra M3` Compaction Sub-Agent -> CompactionDivider shows worker badge & transcript modal shows Mac ultra M3! ---
    await user.click(screen.getByTestId("context-budget-compact-btn"));

    const divider = await screen.findByTestId("compaction-divider");
    const workerBadge = within(divider).getByTestId("compaction-worker-badge");
    expect(workerBadge).toHaveTextContent(/Sub-Agent:\s*Mac ultra M3\s*·\s*qwen\/qwen4-35b-a3b/i);

    await user.click(within(divider).getByTestId("compaction-inspect-transcript-btn"));
    const transcriptDialog = await screen.findByRole("dialog", { name: /Sub-Agent Transcript/i });
    expect(transcriptDialog).toHaveTextContent("Mac ultra M3");
    expect(transcriptDialog).toHaveTextContent("qwen/qwen4-35b-a3b");
  }, 20000);
});
