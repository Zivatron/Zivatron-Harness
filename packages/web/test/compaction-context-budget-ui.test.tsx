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
import { createWebSocketAcpClient } from "../src/acp-client.ts";
import { WorkbenchApp } from "../src/App.tsx";

interface CapturedUiChatRequest {
  model: string;
  messages: Array<{
    role: string;
    content: unknown;
  }>;
}

function writeSseTextWithUsage(
  res: http.ServerResponse,
  model: string,
  text: string,
  totalTokens: number
): void {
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
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: Math.max(100, totalTokens - 100),
        completion_tokens: 100,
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
  handler: (
    req: CapturedUiChatRequest,
    idx: number,
    res: http.ServerResponse
  ) => void | Promise<void>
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
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedUiChatRequest;
        const idx = requests.length;
        requests.push(parsed);
        void Promise.resolve(handler(parsed, idx, res)).catch((err) => {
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
  const addr = srv.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

describe("Ticket 16 Seam 2 — Context Budget Gauge, Non-Destructive Compaction Divider & In-Band Settings UI", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("Context Budget gauge transitions Warm → Pre-compacting 0%→65%… → Compacted, renders non-destructive chat divider preserving older turns, and transitions dropping loadout items to off", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ziv-ui-compact-c5-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.mkdirSync(path.join(homeDir, "skills", "audit-checklist"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, "skills", "audit-checklist", "SKILL.md"),
      `---\nname: audit-checklist\ndescription: Quarterly audit checklist\n---\nAudit instructions body.`,
      "utf8"
    );

    let notifySmallStarted!: () => void;
    let releaseSmallGate!: () => void;
    const smallStarted = new Promise<void>((resolve) => {
      notifySmallStarted = resolve;
    });
    const smallGate = new Promise<void>((resolve) => {
      releaseSmallGate = resolve;
    });

    const primaryReplies = [
      { text: "Assistant Turn 1 baseline at 32% context.", tok: 3200 },
      { text: "Assistant Turn 2 crossing 65% threshold at 68%.", tok: 6800 },
      { text: "Assistant Turn 3 tail turn crossing 80% snap at 84%.", tok: 8400 }
    ];

    const primaryNode = await startUiMockNode(["qwen3-72b-fp8"], (req, idx, res) => {
      const item = primaryReplies[idx] ?? { text: "Follow-up reply", tok: 2000 };
      writeSseTextWithUsage(res, req.model, item.text, item.tok);
    });
    cleanups.push(() => primaryNode.close());

    const smallNode = await startUiMockNode(["qwen3-4b-instruct"], async (req, _idx, res) => {
      notifySmallStarted();
      await smallGate;
      writeJsonCompletion(
        res,
        req.model,
        JSON.stringify({
          summary: "## Compacted UI Prefix\n- Retained Q3 baseline and audit setup.",
          skills: { keep: [], drop: [] },
          memories: { keep: [], drop: [] }
        })
      );
    });
    cleanups.push(() => smallNode.close());

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-ui-host",
          toolApprovalPolicy: "balanced",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "dgx-primary",
          defaultWorkspaceId: "default",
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
              id: "dgx-primary",
              name: "DGX Primary",
              shortName: "DGX",
              endpoint: primaryNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b-fp8",
              loadedModels: ["qwen3-72b-fp8"],
              contextWindow: 10240,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "mini-local",
              name: "Mini Local 4B",
              shortName: "Mini",
              endpoint: smallNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-4b-instruct",
              loadedModels: ["qwen3-4b-instruct"],
              contextWindow: 32768,
              maxSlots: 2,
              tier: "small",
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

    const token = "ui-compact-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();
    render(
      <WorkbenchApp
        acpWsUrl={`ws://127.0.0.1:${server.port}/acp`}
        initialToken={token}
      />
    );

    // Wait for Right Inspector Context Budget gauge & catalog skill row to appear
    const budgetCard = await screen.findByTestId("context-budget-card");
    expect(within(budgetCard).getByText("65% Pre-Compact")).toBeTruthy();
    expect(within(budgetCard).getByText("80% Snap")).toBeTruthy();
    expect(within(budgetCard).getByTestId("context-budget-status").textContent).toBe("Warm");

    // Switch to Manual-Seed and tick audit-checklist ON before Turn 1
    await user.click(screen.getByTestId("composer-seed-manual"));
    const skillChk = await screen.findByTestId("loadout-chk-inspector-skill-audit-checklist");
    await user.click(skillChk);
    expect(skillChk.getAttribute("data-status")).toBe("on");

    // Turn 1: 3200 / 10240 (~31.3%) -> status stays Warm
    const composer = screen.getByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "UI Turn 1: Early supplier notes{Enter}");
    await screen.findByText("Assistant Turn 1 baseline at 32% context.");

    await waitFor(() => {
      expect(screen.getByTestId("context-budget-label").textContent).toContain("3.2k / 10k tok");
      expect(screen.getByTestId("context-budget-status").textContent).toBe("Warm");
    });

    // Queue audit-checklist for KV-safe drop at next compaction -> status becomes `dropping`
    await user.click(screen.getByTestId("loadout-chk-inspector-skill-audit-checklist"));
    const dropKvSafeBtn = await screen.findByRole("button", {
      name: /Drop at next compaction \(KV Safe\)/i
    });
    await user.click(dropKvSafeBtn);
    await waitFor(() => {
      expect(
        screen.getByTestId("loadout-chk-inspector-skill-audit-checklist").getAttribute("data-status")
      ).toBe("dropping");
    });

    // Turn 2: crosses 65% (6800 / 10240 = 66.4%) -> Context Budget shows "Pre-compacting 0%→65%…" while smallNode is gated!
    await user.type(composer, "UI Turn 2: Push past 65 percent{Enter}");
    await screen.findByText("Assistant Turn 2 crossing 65% threshold at 68%.");
    await smallStarted;

    await waitFor(() => {
      expect(screen.getByTestId("context-budget-status").textContent).toBe(
        "Pre-compacting 0%→65%…"
      );
    });

    // Release smallNode background pre-compaction, then send Turn 3 crossing 80% snap!
    releaseSmallGate();
    await waitFor(() => {
      expect(screen.getByTestId("context-budget-status").textContent).toBe("Warm");
    });

    await user.type(composer, "UI Turn 3: Verbatim tail turn pushing past 80 percent{Enter}");
    await screen.findByText("Assistant Turn 3 tail turn crossing 80% snap at 84%.");

    // Verify Context Budget status becomes "Compacted", dropping skill transitioned to "off",
    // non-destructive compaction divider is rendered, AND older turns are still visible in chat!
    await waitFor(() => {
      expect(screen.getByTestId("context-budget-status").textContent).toBe("Compacted");
      expect(
        screen.getByTestId("loadout-chk-inspector-skill-audit-checklist").getAttribute("data-status")
      ).toBe("off");
    });

    const divider = await screen.findByTestId("compaction-divider");
    expect(divider.textContent).toMatch(/Compacted/i);
    expect(divider.textContent).toContain("audit-checklist");

    const turn1Bubble = screen
      .getAllByText("UI Turn 1: Early supplier notes")
      .find((el) => el.classList.contains("msg-user-text"))!;
    expect(turn1Bubble).toBeTruthy();
    const turn1Assistant = screen.getByText("Assistant Turn 1 baseline at 32% context.");
    const turn2Bubble = screen.getByText("UI Turn 2: Push past 65 percent");
    const turn3Bubble = screen.getByText(
      "UI Turn 3: Verbatim tail turn pushing past 80 percent"
    );

    // Verify DOM ordering: older 0%→65% turns sit ABOVE the divider, verbatim 65%→80% tail sits BELOW the divider!
    expect(
      Boolean(turn1Bubble.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);
    expect(
      Boolean(turn2Bubble.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);
    expect(
      Boolean(divider.compareDocumentPosition(turn3Bubble) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);
    expect(turn1Assistant).toBeTruthy();
  });

  test("Settings toggle enables opt-in In-Band warm-cache compaction and manual /compact triggers compaction in chat", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ziv-ui-compact-c6-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const primaryNode = await startUiMockNode(["qwen3-72b-fp8"], (req, _idx, res) => {
      const last = req.messages[req.messages.length - 1];
      const lastText =
        typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
      if (lastText.includes("Summarize the conversation prefix above")) {
        writeJsonCompletion(
          res,
          req.model,
          JSON.stringify({
            summary: "## UI In-Band Summary\n- Summarized directly via warm KV cache on primary node.",
            skills: { keep: [], drop: [] },
            memories: { keep: [], drop: [] }
          })
        );
        return;
      }
      writeSseTextWithUsage(res, req.model, "Primary chat reply before manual compact.", 2400);
    });
    cleanups.push(() => primaryNode.close());

    const smallNode = await startUiMockNode(["qwen3-4b-instruct"], (req, _idx, res) => {
      writeJsonCompletion(
        res,
        req.model,
        JSON.stringify({
          summary: "Should not be called when In-Band preference is enabled",
          skills: { keep: [], drop: [] },
          memories: { keep: [], drop: [] }
        })
      );
    });
    cleanups.push(() => smallNode.close());

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-ui-host",
          toolApprovalPolicy: "balanced",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "dgx-primary",
          defaultWorkspaceId: "default",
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
              id: "dgx-primary",
              name: "DGX Primary",
              shortName: "DGX",
              endpoint: primaryNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b-fp8",
              loadedModels: ["qwen3-72b-fp8"],
              contextWindow: 10240,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "mini-local",
              name: "Mini Local 4B",
              shortName: "Mini",
              endpoint: smallNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-4b-instruct",
              loadedModels: ["qwen3-4b-instruct"],
              contextWindow: 32768,
              maxSlots: 2,
              tier: "small",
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

    const token = "ui-compact-c6-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();
    render(
      <WorkbenchApp
        acpWsUrl={`ws://127.0.0.1:${server.port}/acp`}
        initialToken={token}
      />
    );

    await screen.findByTestId("context-budget-card");

    // 1. Open Settings and enable opt-in "Prefer In-Band warm-cache compaction"
    const nav = screen.getByRole("navigation", { name: "Primary" });
    await user.click(within(nav).getByRole("button", { name: /Settings/i }));

    const inBandToggle = (await screen.findByLabelText(
      "Prefer In-Band warm-cache compaction"
    )) as HTMLInputElement;
    expect(inBandToggle.checked).toBe(false);
    await user.click(inBandToggle);
    await waitFor(() => {
      expect(inBandToggle.checked).toBe(true);
    });

    // Verify persisted in Agent Host config via ACP client seam (no direct fs side-channel read)
    const verifyClient = createWebSocketAcpClient({
      wsUrl: `ws://127.0.0.1:${server.port}/acp`,
      token
    });
    try {
      const initialized = await verifyClient.initialize();
      expect(initialized.state.config.preferInBandCompaction).toBe(true);
    } finally {
      verifyClient.close();
    }

    // 2. Return to Chat, send a turn, and trigger `/compact` from the composer
    await user.click(within(nav).getByRole("button", { name: /^Chat/i }));
    await user.click(screen.getByTestId("composer-seed-manual"));

    const composer = screen.getByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "Prepare Q4 tax reconciliation summary{Enter}");
    await screen.findByText("Primary chat reply before manual compact.");

    await user.type(composer, "/compact{Enter}");

    const divider = await screen.findByTestId("compaction-divider");
    expect(divider.textContent).toContain("In-Band Warm Cache");
    expect(screen.getByTestId("context-budget-status").textContent).toBe("Compacted");
    expect(smallNode.requests).toHaveLength(0);

    // Earlier turn remains visible above the divider, and no fake "/compact" user bubble was added
    const originalBubble = screen
      .getAllByText("Prepare Q4 tax reconciliation summary")
      .find((el) => el.classList.contains("msg-user-text"))!;
    expect(originalBubble).toBeTruthy();
    expect(screen.queryByText("/compact", { selector: ".msg-user-text" })).toBeNull();

    // 3. Send one more turn and test clicking the `/compact` button inside the Right Inspector Context Budget card
    await user.type(composer, "Add final payroll verification line{Enter}");
    await waitFor(() => {
      expect(screen.getAllByText("Primary chat reply before manual compact.")).toHaveLength(2);
    });

    const compactBtn = screen.getByTestId("context-budget-compact-btn");
    await user.click(compactBtn);

    await waitFor(() => {
      expect(screen.getAllByTestId("compaction-divider")).toHaveLength(2);
    });
    expect(smallNode.requests).toHaveLength(0);
  });
});
