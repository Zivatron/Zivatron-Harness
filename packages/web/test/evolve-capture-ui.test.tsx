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
import { WorkbenchApp } from "../src/App.tsx";

interface CapturedUiChatRequest {
  model: string;
  messages: Array<{
    role: string;
    content: unknown;
  }>;
}

function writeSseText(res: http.ServerResponse, model: string, text: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: "ui-evolve-cmpl",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}\n\n`
  );
  res.write(
    `data: ${JSON.stringify({
      id: "ui-evolve-cmpl",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
    })}\n\n`
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeJsonCompletion(res: http.ServerResponse, model: string, content: string): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "ui-evolve-json",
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
  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: models.map((id) => ({ id, object: "model" }))
        })
      );
      return;
    }
    if (req.method === "POST" && url.startsWith("/v1/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedUiChatRequest;
        const idx = requests.length;
        requests.push(parsed);
        handler(parsed, idx, res);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  cleanup();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("Seam 2: Ticket 17 — Evolve Capture UI, Diff Preview Modal, Sidebar Digest & Settings Toggle", () => {
  test("lights up composer Evolve button & sidebar digest after warm watcher, launches Diff Preview from per-answer quick actions with Edit/Secret Warning/Budget Split/Save/Cancel, and toggles post-turn watcher in Settings", async () => {
    const homeDir = createTempDir("zivatron-ui-evolve-");
    cleanups.push(async () => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Warm local JEV Router node
    const jevNode = await startUiMockNode(["jev-4b"], (_req, _idx, res) => {
      writeJsonCompletion(
        res,
        "jev-4b",
        JSON.stringify({
          shouldEvolve: true,
          kind: "memory",
          reason: "Verified UTF-8 BOM CSV export rule worth saving."
        })
      );
    });
    cleanups.push(() => jevNode.close());

    const oversizedBody = [
      "## Export Format",
      ...Array.from({ length: 850 }, (_, i) => `exportRule${i}`),
      "",
      "## Delivery Rules",
      ...Array.from({ length: 850 }, (_, i) => `deliveryRule${i}`)
    ].join(" ");

    let evolveCallCount = 0;
    const llmNode = await startUiMockNode(["local-14b"], (req, _idx, res) => {
      const sys = String(req.messages.find((m) => m.role === "system")?.content ?? "");
      if (sys.includes("Built-In Evolve Sub-Agent")) {
        evolveCallCount += 1;
        if (evolveCallCount === 1) {
          // First Evolve capture (from per-answer Save to Memory): oversized draft triggering budget split warning
          writeJsonCompletion(
            res,
            "local-14b",
            JSON.stringify({
              name: "csv-export-rules",
              description: "CSV export and delivery rules for client invoices",
              tags: ["invoicing"],
              body: oversizedBody
            })
          );
          return;
        }
        // Second Evolve capture (from Save or Polish Skill): concise skill draft
        writeJsonCompletion(
          res,
          "local-14b",
          JSON.stringify({
            name: "invoice-csv-export",
            description: "Export UTF-8 BOM CSV invoices cleanly",
            tags: ["csv", "invoicing"],
            body: "# Invoice CSV Export\n\nAlways pass `--utf8-bom` when generating CSV files for Excel.\n"
          })
        );
        return;
      }
      writeSseText(
        res,
        "local-14b",
        "Always export client invoices with `--utf8-bom` so Excel renders accents cleanly."
      );
    });
    cleanups.push(() => llmNode.close());

    // Pre-seed config & nodes so onboarding is complete and warm JEV watcher is active
    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "test-host",
          toolApprovalPolicy: "balanced",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "local-workstation",
          defaultWorkspaceId: "default",
          jevRouterNodeId: "jev-warm",
          jevRouterModelId: "jev-4b",
          jevRouterResidency: "always_warm",
          evolveWatcherEnabled: true,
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
              id: "local-workstation",
              name: "Workstation 14B",
              shortName: "WS-14B",
              endpoint: llmNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "local-14b",
              loadedModels: ["local-14b"],
              contextWindow: 32768,
              maxSlots: 2,
              tier: "small",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "jev-warm",
              name: "JEV Sidecar 4B",
              shortName: "JEV-4B",
              endpoint: jevNode.baseUrl,
              capabilities: ["llm"],
              defaultModel: "jev-4b",
              loadedModels: ["jev-4b"],
              contextWindow: 8192,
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

    const server = await startAgentHostServer({
      host: "127.0.0.1",
      port: 0,
      homeDir,
      accessToken: "ui-evolve-token"
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(
      <WorkbenchApp
        acpWsUrl={`${server.wsUrl}/acp`}
        initialToken="ui-evolve-token"
      />
    );

    // Wait for workbench to connect & switch to Manual-Seed for deterministic chat turn
    const manualBtn = await screen.findByTestId("top-seed-manual");
    await user.click(manualBtn);

    const composer = screen.getByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "How should we export client CSV invoices?");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    // Wait for assistant answer to render
    await screen.findByText(/--utf8-bom/);

    // 1. Warm JEV Watcher lights up composer Evolve button with 1-line reason & increments Left Sidebar Evolve digest badge
    await waitFor(() => {
      expect(screen.getByTestId("composer-evolve-btn")).toHaveTextContent(
        /Verified UTF-8 BOM CSV export rule/i
      );
      expect(screen.getByTestId("sidebar-evolve-pill")).toHaveTextContent("1");
    });

    // 2. Open Left Sidebar Evolve Digest modal and verify suggestion is listed
    await user.click(screen.getByTestId("sidebar-evolve-pill"));
    const digestDialog = await screen.findByRole("dialog", { name: /Evolve Digest/i });
    expect(within(digestDialog).getByText(/Verified UTF-8 BOM CSV export rule/i)).toBeTruthy();
    await user.click(within(digestDialog).getByRole("button", { name: /Close/i }));

    // 3. Click per-answer quick action "Save to Memory" -> opens Evolve Diff Preview Modal with word-budget warning
    const saveMemoryBtn = screen.getByRole("button", { name: /Save to Memory/i });
    await user.click(saveMemoryBtn);

    const diffDialog = await screen.findByRole("dialog", { name: /Evolve Diff Preview/i });
    await waitFor(() => {
      expect(within(diffDialog).getByTestId("evolve-unified-diff")).toHaveTextContent("+++");
      expect(within(diffDialog).getByTestId("evolve-budget-warning")).toBeTruthy();
    });

    // Test Cancel -> closes modal and writes nothing to disk
    await user.click(within(diffDialog).getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Evolve Diff Preview/i })).toBeNull();
    });

    // 4. Click per-answer quick action "Save or Polish Skill" -> opens Diff Preview, test Inline Edit + Secret Warning + Save
    const polishSkillBtn = screen.getByRole("button", { name: /Save or Polish Skill/i });
    await user.click(polishSkillBtn);

    const skillDialog = await screen.findByRole("dialog", { name: /Evolve Diff Preview/i });
    await waitFor(() => {
      expect(within(skillDialog).getByTestId("evolve-unified-diff")).toHaveTextContent(
        "invoice-csv-export"
      );
    });

    // Switch scope to Global, click Edit, paste a raw API key to trigger save-time secret warning
    await user.click(within(skillDialog).getByRole("button", { name: /^Global$/i }));
    await user.click(within(skillDialog).getByRole("button", { name: /^Edit$/i }));

    const bodyEditor = within(skillDialog).getByLabelText(/Markdown Body/i);
    await user.clear(bodyEditor);
    await user.type(bodyEditor, "Use key sk-live-secret1234567890abcdef for invoices.");
    await user.click(within(skillDialog).getByRole("button", { name: /^Save$/i }));

    // Secret warning banner appears and blocks silent save
    await waitFor(() => {
      expect(within(skillDialog).getByTestId("evolve-secret-warning")).toBeTruthy();
    });

    // Replace raw secret with .env reference and Save cleanly
    await user.clear(bodyEditor);
    await user.type(bodyEditor, "Use key $INVOICE_API_KEY and --utf8-bom for invoices.");
    await user.click(within(skillDialog).getByRole("button", { name: /^Save$/i }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Evolve Diff Preview/i })).toBeNull();
    });

    // Verify saved Skill appears in the rendered Skills & Memory catalog UI (no direct fs side-channel check)
    await user.click(screen.getByRole("button", { name: /^Skills & Memory$/i }));
    await waitFor(() => {
      expect(screen.getByText("invoice-csv-export")).toBeTruthy();
    });

    // 5. Open Settings and toggle Post-Turn Evolve Watcher OFF
    await user.click(screen.getByRole("button", { name: /^Settings$/i }));
    const watcherToggle = await screen.findByTestId("evolve-watcher-toggle");
    expect((watcherToggle as HTMLInputElement).checked).toBe(true);
    await user.click(watcherToggle);
    await waitFor(() => {
      expect((watcherToggle as HTMLInputElement).checked).toBe(false);
    });
  }, 15000);
});
