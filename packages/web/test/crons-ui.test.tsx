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

async function startScriptedNode(steps: ScriptedStep[]): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const queue = [...steps];
  let idx = 0;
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
        idx += 1;
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
        const step = queue.shift() ?? { type: "text", chunks: ["Done."] };

        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunkId = `chatcmpl-ui-cron-${idx}`;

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
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

describe("Ticket 18: Scheduled Crons & Test-Fire Lock UI (Web UI Seam)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    cleanup();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("inline cron builder with ordered Skills & ENVIRONMENT.md toggle, live Test-Fire & Lock modal, clickable Cron Runs transcript, and Flagged Drift badge", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-ui-cron-"));
    cleanups.push(async () => fs.rmSync(tempHome, { recursive: true, force: true }));

    const clock = createControllableClock(new Date(2026, 0, 5, 7, 55, 0, 0).getTime());

    const mockNode = await startScriptedNode([
      // 1. Test-Fire live tool call
      {
        type: "tool_calls",
        calls: [
          {
            id: "tc_ui_tf_1",
            name: "file_write",
            arguments: { path: "digest.md", content: "Daily summary ok" }
          }
        ]
      },
      { type: "text", chunks: ["Test-fire completed successfully."] },
      // 2. Scheduled run matching locked allowlist
      {
        type: "tool_calls",
        calls: [
          {
            id: "tc_ui_sched_1",
            name: "file_write",
            arguments: { path: "digest.md", content: "Scheduled summary ok" }
          }
        ]
      },
      { type: "text", chunks: ["Scheduled morning digest delivered."] },
      // 3. Second scheduled run drifts to unapproved file!
      {
        type: "tool_calls",
        calls: [
          {
            id: "tc_ui_drift_1",
            name: "file_write",
            arguments: { path: "unexpected-drift.md", content: "drift!" }
          }
        ]
      },
      { type: "text", chunks: ["Drift run done."] }
    ]);
    cleanups.push(() => mockNode.close());

    const server = await startAgentHostServer({
      homeDir: tempHome,
      port: 0,
      accessToken: "ui-cron-token",
      clock,
      pollOnStartup: false,
      cronTickIntervalMs: 0
    });
    cleanups.push(() => server.close());

    server.engine.upsertNode({
      id: "local-primary",
      name: "DGX Spark · TensorRT-LLM",
      shortName: "DGX Spark",
      endpoint: mockNode.baseUrl,
      capabilities: ["llm"],
      defaultModel: "qwen3-14b-instruct",
      loadedModels: ["qwen3-14b-instruct"],
      contextWindow: 32768,
      maxSlots: 2,
      tier: "medium",
      isCloud: false,
      selectableAsPrimary: true
    });

    server.engine.saveCatalogItem({
      kind: "skill",
      scope: "global",
      name: "alpha-format",
      description: "Format tables cleanly",
      body: "Format markdown tables."
    });
    server.engine.saveCatalogItem({
      kind: "skill",
      scope: "global",
      name: "zeta-audit",
      description: "Audit overdue items",
      body: "Check overdue items."
    });

    const user = userEvent.setup();
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken={server.accessToken} />);

    // Open Crons view
    const cronsNavBtn = await screen.findByRole("button", { name: /^Crons$/i });
    await user.click(cronsNavBtn);

    // Inline visual Cron builder should be visible directly below plain-English explainer
    const builder = await screen.findByTestId("cron-inline-builder");
    expect(builder).toBeTruthy();

    // Wait for catalog skills to load into the inline builder
    const addAlphaBtn = await within(builder).findByTestId("cron-add-skill-alpha-format");

    // Fill name & prompt
    await user.type(within(builder).getByLabelText(/Cron Name/i), "Morning Digest");
    await user.type(
      within(builder).getByLabelText(/Cron Prompt/i),
      "Write morning digest to digest.md"
    );

    // Add both skills and reorder zeta-audit above alpha-format
    await user.click(addAlphaBtn);
    await user.click(within(builder).getByTestId("cron-add-skill-zeta-audit"));
    await user.click(within(builder).getByTestId("cron-skill-move-up-zeta-audit"));

    // Toggle Include ENVIRONMENT.md OFF
    const envToggle = within(builder).getByLabelText(/Include ENVIRONMENT\.md/i) as HTMLInputElement;
    expect(envToggle.checked).toBe(true);
    await user.click(envToggle);
    expect(envToggle.checked).toBe(false);

    // Create Cron
    await user.click(within(builder).getByRole("button", { name: /Create Cron/i }));

    // Verify cron card appears in Pending Test-Fire state with ordered Skills & Omitted ENVIRONMENT.md
    const cronList = await screen.findByTestId("crons-list");
    await waitFor(() => {
      expect(within(cronList).getByText("Morning Digest")).toBeTruthy();
      expect(within(cronList).getByText(/Pending Test-Fire/i)).toBeTruthy();
      expect(within(cronList).getByText(/ENVIRONMENT\.md:\s*Omitted/i)).toBeTruthy();
    });

    // Click Test-Fire & Lock to open live interactive modal
    await user.click(within(cronList).getByRole("button", { name: /Test-Fire & Lock/i }));

    const modal = await screen.findByTestId("cron-test-fire-modal");
    // Approve the live tool call inside the Test-Fire modal
    const allowBtn = await within(modal).findByRole("button", { name: /^Allow Once$/i });
    await user.click(allowBtn);

    // Wait for fingerprint capture & Lock & Activate button to become enabled
    const lockBtn = await within(modal).findByRole("button", { name: /Lock & Activate/i });
    const fpBox = within(modal).getByTestId("test-fire-fingerprints");
    await waitFor(() => {
      expect((lockBtn as HTMLButtonElement).disabled).toBe(false);
      expect(within(fpBox).getByText(/file_write/i)).toBeTruthy();
      expect(within(fpBox).getByText(/digest\.md/i)).toBeTruthy();
    });

    await user.click(lockBtn);

    // Cron transitions to Verified Active
    await waitFor(() => {
      expect(within(cronList).getByText(/Verified Active/i)).toBeTruthy();
    });

    // Advance clock to 08:00 and trigger scheduled tick via engine
    clock.set(new Date(2026, 0, 5, 8, 0, 0, 0).getTime());
    await server.engine.tickCrons();

    // Cron Runs feed updates with the completed scheduled run
    const runsFeed = await screen.findByTestId("cron-runs-feed");
    await waitFor(() => {
      expect(within(runsFeed).getByText(/Scheduled morning digest delivered/i)).toBeTruthy();
    });

    // Advance clock to next day 08:00 -> drift run pauses and shows Flagged Drift alert badge!
    clock.set(new Date(2026, 0, 6, 8, 0, 0, 0).getTime());
    await server.engine.tickCrons();

    await waitFor(() => {
      expect(within(cronList).getByText(/Flagged Drift/i)).toBeTruthy();
      expect(within(runsFeed).getAllByText(/Flagged Drift/i).length).toBeGreaterThanOrEqual(1);
    });

    // Clicking the completed run in Cron Runs opens its full session transcript in the Chat view
    const completedRunBtn = within(runsFeed).getByText(/Scheduled morning digest delivered/i).closest("button");
    expect(completedRunBtn).toBeTruthy();
    await user.click(completedRunBtn!);

    await waitFor(() => {
      expect(screen.getByText(/Scheduled morning digest delivered\./i)).toBeTruthy();
    });
  });

  test("supports Raw 5-field cron expression, Auto-Seed opt-in, Pause/Resume, and Edit resetting to Pending Test-Fire", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-ui-cron-edit-"));
    cleanups.push(async () => fs.rmSync(tempHome, { recursive: true, force: true }));

    const clock = createControllableClock(new Date(2026, 0, 5, 7, 55, 0, 0).getTime());

    const mockNode = await startScriptedNode([
      { type: "text", chunks: ["Quick check ok."] }
    ]);
    cleanups.push(() => mockNode.close());

    const server = await startAgentHostServer({
      homeDir: tempHome,
      port: 0,
      accessToken: "ui-cron-edit-token",
      clock,
      pollOnStartup: false,
      cronTickIntervalMs: 0
    });
    cleanups.push(() => server.close());

    server.engine.upsertNode({
      id: "local-primary",
      name: "DGX Spark · TensorRT-LLM",
      shortName: "DGX Spark",
      endpoint: mockNode.baseUrl,
      capabilities: ["llm"],
      defaultModel: "qwen3-14b-instruct",
      loadedModels: ["qwen3-14b-instruct"],
      contextWindow: 32768,
      maxSlots: 2,
      tier: "medium",
      isCloud: false,
      selectableAsPrimary: true
    });

    const user = userEvent.setup();
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken={server.accessToken} />);

    await user.click(await screen.findByRole("button", { name: /^Crons$/i }));
    const builder = await screen.findByTestId("cron-inline-builder");

    // Switch to Raw Cron (5-field) and Auto-Seed
    await user.click(within(builder).getByRole("button", { name: /Raw Cron \(5-field\)/i }));
    const rawInput = within(builder).getByLabelText(/Raw Cron Expression/i);
    await user.clear(rawInput);
    await user.type(rawInput, "15 9 * * 1-5");

    await user.click(within(builder).getByRole("button", { name: /^Auto-Seed$/i }));
    await user.type(within(builder).getByLabelText(/Cron Name/i), "Weekday Triage");
    await user.type(within(builder).getByLabelText(/Cron Prompt/i), "Triage weekday inbox.");
    await user.click(within(builder).getByRole("button", { name: /Create Cron/i }));

    const cronList = await screen.findByTestId("crons-list");
    await waitFor(() => {
      expect(within(cronList).getByText("Weekday Triage")).toBeTruthy();
      expect(within(cronList).getByText(/15 9 \* \* 1-5/)).toBeTruthy();
      expect(within(cronList).getByText(/Loadout:\s*Auto-Seed/i)).toBeTruthy();
    });

    // Pause -> Paused, Resume -> Pending Test-Fire (since never verified)
    await user.click(within(cronList).getByRole("button", { name: /^Pause$/i }));
    await waitFor(() => {
      expect(within(cronList).getByText(/^Paused$/i)).toBeTruthy();
    });

    await user.click(within(cronList).getByRole("button", { name: /^Resume$/i }));
    await waitFor(() => {
      expect(within(cronList).getByText(/Pending Test-Fire/i)).toBeTruthy();
    });

    // Edit prompt via inline builder
    await user.click(within(cronList).getByRole("button", { name: /^Edit$/i }));
    const promptBox = within(builder).getByLabelText(/Cron Prompt/i);
    await user.clear(promptBox);
    await user.type(promptBox, "Triage weekday inbox with priority flags.");
    await user.click(within(builder).getByRole("button", { name: /Save Changes/i }));

    await waitFor(() => {
      expect(within(cronList).getByText(/Triage weekday inbox with priority flags\./i)).toBeTruthy();
      expect(within(cronList).getByText(/Pending Test-Fire/i)).toBeTruthy();
    });
  });
});
