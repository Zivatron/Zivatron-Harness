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

interface CapturedUiRequest {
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
      id: "ui-w5-cmpl",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}\n\n`
  );
  res.write(
    `data: ${JSON.stringify({
      id: "ui-w5-cmpl",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: Math.max(50, totalTokens - 50),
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
      id: "ui-w5-json",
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

describe("Wave 5 Two-Axis Code Review Fixes (Seam 2 Web UI Regression Suite)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("1. Composer Evolve Kind & Existing Target picker launches targeted update, supports Split-mode unified diff preview (with monolith removal) & inline sub-module body editing + save, and re-drafting inside modal", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ziv-w5-ui-evolve-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Seed an existing workspace Skill `ops-runbook` so we can pick `Skill` + `ops-runbook` from the composer
    const existingSkillDir = path.join(
      homeDir,
      "workspaces",
      "default",
      ".harness",
      "skills",
      "ops-runbook"
    );
    fs.mkdirSync(existingSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(existingSkillDir, "SKILL.md"),
      [
        "---",
        "name: ops-runbook",
        "description: Core operations runbook",
        "tags:",
        "  - ops",
        "---",
        "## Existing Backup Step",
        "1. Verify nightly pg_dump checksum before rotation."
      ].join("\n"),
      "utf8"
    );

    const evolveRequests: CapturedUiRequest[] = [];
    const paddedPart1 = Array.from({ length: 820 }, (_, i) => `failoverStep${i}`).join(" ");
    const paddedPart2 = Array.from({ length: 820 }, (_, i) => `restoreStep${i}`).join(" ");

    const mockServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "local-14b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedUiRequest;
          const sys = String(parsed.messages.find((m) => m.role === "system")?.content ?? "");
          if (sys.includes("Built-In Evolve Sub-Agent")) {
            evolveRequests.push(parsed);
            if (sys.includes("ZivatronMemoryWriter") || sys.includes("memory-writer")) {
              writeJsonCompletion(
                res,
                "local-14b",
                JSON.stringify({
                  name: "redrafted-ops-memory",
                  description: "Re-drafted as Memory Module inside modal",
                  tags: ["ops"],
                  body: "## Redrafted Memory\n- Keep warm standby replica healthy.\n"
                })
              );
              return;
            }
            writeJsonCompletion(
              res,
              "local-14b",
              JSON.stringify({
                name: "ops-runbook",
                description: "Expanded operations runbook",
                tags: ["ops", "dr"],
                body: [
                  "## Existing Backup Step\n1. Verify nightly pg_dump checksum before rotation.",
                  `## Failover Procedure\n${paddedPart1}`,
                  `## Restore Verification\n${paddedPart2}`
                ].join("\n\n")
              })
            );
            return;
          }
          writeSseTextWithUsage(
            res,
            "local-14b",
            "Added failover and restore verification procedures to our operations checklist.",
            1800
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => mockServer.close(() => resolve())));
    const baseUrl = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}/v1`;

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "ziv-w5-ui",
          toolApprovalPolicy: "balanced",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "ws-14b",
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
              id: "ws-14b",
              name: "Workstation 14B",
              shortName: "WS14",
              endpoint: baseUrl,
              capabilities: ["llm"],
              defaultModel: "local-14b",
              loadedModels: ["local-14b"],
              contextWindow: 32768,
              maxSlots: 4,
              tier: "medium",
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

    const token = "w5-ui-evo-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken={token} />);

    await user.click(await screen.findByTestId("composer-seed-manual"));
    const composer = screen.getByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "Document failover and restore steps for ops{Enter}");
    await screen.findByText(/Added failover and restore verification procedures/i);

    // 1. Open composer Evolve popover, verify built-in ZivatronMemoryWriter & ZivatronSkillWriter do NOT clutter Update Skill picker, select "ops-runbook", and click Update Skill!
    await user.click(screen.getByTestId("composer-evolve-btn"));
    const evolveMenu = await screen.findByTestId("composer-evolve-menu");

    const targetSelect = within(evolveMenu).getByLabelText(
      "Select Skill to Update"
    ) as HTMLSelectElement;
    const optionTexts = Array.from(targetSelect.options).map((o) => o.textContent ?? "");
    expect(optionTexts.some((t) => t.includes("ops-runbook"))).toBe(true);
    expect(optionTexts.some((t) => t.includes("ZivatronMemoryWriter"))).toBe(false);
    expect(optionTexts.some((t) => t.includes("ZivatronSkillWriter"))).toBe(false);
    expect(optionTexts.some((t) => t.includes("memory-writer"))).toBe(false);
    expect(optionTexts.some((t) => t.includes("skill-polisher"))).toBe(false);

    const opsOption = Array.from(targetSelect.options).find((o) =>
      (o.textContent ?? "").includes("ops-runbook")
    )!;
    await user.selectOptions(targetSelect, opsOption.value);

    await user.click(within(evolveMenu).getByTestId("evolve-action-update-skill"));

    const modal = await screen.findByRole("dialog", { name: /Evolve Diff Preview/i });
    await waitFor(() => {
      expect(within(modal).getByTestId("evolve-budget-warning")).toBeTruthy();
    });

    // Verify existing target ops-runbook content was passed to the Evolve sub-agent
    expect(evolveRequests).toHaveLength(1);
    expect(JSON.stringify(evolveRequests[0].messages)).toContain("Existing Backup Step");

    // 2. Activate Split mode -> unified diff now shows split sub-modules AND removal of superseded `ops-runbook` monolith!
    const splitToggleBtn = within(modal).getByRole("button", { name: /Split into/i });
    await user.click(splitToggleBtn);

    const splitDiffBeforeEdit = within(modal).getByTestId("evolve-unified-diff");
    expect(splitDiffBeforeEdit.textContent).toContain("--- a/.harness/skills/ops-runbook/SKILL.md");
    expect(splitDiffBeforeEdit.textContent).toContain("+++ /dev/null");
    expect(splitDiffBeforeEdit.textContent).toContain("ops-runbook-");

    // 3. Click Edit in Split mode -> edit Split Module 1 Body inline -> toggle Preview Diff -> verify edited text appears in diff -> Save Split!
    await user.click(within(modal).getByRole("button", { name: /^Edit$/i }));
    const splitBody1 = within(modal).getByLabelText("Split Module 1 Body") as HTMLTextAreaElement;
    await user.clear(splitBody1);
    await user.type(splitBody1, "## Custom Split Submodule 1\n- CUSTOM_EDITED_SPLIT_MARKER_4242");

    await user.click(within(modal).getByRole("button", { name: /Preview Diff/i }));
    expect(within(modal).getByTestId("evolve-unified-diff").textContent).toContain(
      "CUSTOM_EDITED_SPLIT_MARKER_4242"
    );

    await user.click(within(modal).getByRole("button", { name: /Save Split/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Evolve Diff Preview/i })).toBeNull();
    });

    // 4. Verify through the rendered Skills & Memory UI seam (no fs.readFileSync!) that the split skills exist
    //    with our inline-edited body AND the superseded `ops-runbook` monolith was deleted from the catalog!
    const nav = screen.getByRole("navigation", { name: "Primary" });
    await user.click(within(nav).getByRole("button", { name: /Skills & Memory/i }));

    await waitFor(() => {
      const skillEntries = screen.getAllByText(/ops-runbook-/i);
      expect(skillEntries.length).toBeGreaterThanOrEqual(2);
    });
    // Exact standalone monolith `ops-runbook` is gone from catalog items
    expect(screen.queryByText(/^ops-runbook$/i)).toBeNull();

    // 5. Return to Chat, open Evolve popover -> Create Skill, and verify switching kind to Memory Module + clicking Re-Draft inside the modal!
    await user.click(within(nav).getByRole("button", { name: /^Chat/i }));
    await user.click(screen.getByTestId("composer-evolve-btn"));
    await user.click(
      within(await screen.findByTestId("composer-evolve-menu")).getByTestId(
        "evolve-action-create-skill"
      )
    );
    const modal2 = await screen.findByRole("dialog", { name: /Evolve Diff Preview/i });
    await waitFor(() => {
      expect(within(modal2).queryByTestId("evolve-drafting-status")).toBeNull();
    });

    const modalKindSelect = within(modal2).getByLabelText("Modal Evolve Kind");
    await user.selectOptions(modalKindSelect, "memory");
    await user.click(within(modal2).getByTestId("evolve-redraft-btn"));

    await waitFor(() => {
      expect(within(modal2).getByTestId("evolve-unified-diff").textContent).toContain(
        "redrafted-ops-memory"
      );
    });
    await user.click(within(modal2).getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Evolve Diff Preview/i })).toBeNull();
    });
  }, 15000);

  test("2. CompactionDivider renders click-to-inspect Sub-Agent Transcript button when compactionChildSessionId is present and opens SubagentTranscriptModal", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ziv-w5-ui-compact-sub-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const primaryNode = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-72b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        writeSseTextWithUsage(res, "qwen3-72b", "Primary baseline turn before compaction.", 3000);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => primaryNode.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => primaryNode.close(() => resolve())));
    const primaryUrl = `http://127.0.0.1:${(primaryNode.address() as AddressInfo).port}/v1`;

    const smallNode = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "mini-4b", loaded: true }] }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
        writeJsonCompletion(
          res,
          "mini-4b",
          JSON.stringify({
            summary: "## Child Sub-Agent Checkpoint\n- CHILD_TRANSCRIPT_VERIFICATION_TOKEN_9001",
            skills: { keep: [], drop: [] },
            memories: { keep: [], drop: [] }
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => smallNode.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => smallNode.close(() => resolve())));
    const smallUrl = `http://127.0.0.1:${(smallNode.address() as AddressInfo).port}/v1`;

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "ziv-w5-ui-c",
          toolApprovalPolicy: "balanced",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "dgx-72b",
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
              id: "dgx-72b",
              name: "DGX 72B",
              shortName: "DGX",
              endpoint: primaryUrl,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b",
              loadedModels: ["qwen3-72b"],
              contextWindow: 10000,
              maxSlots: 2,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "mini-4b",
              name: "Mini 4B Compactor",
              shortName: "Mini",
              endpoint: smallUrl,
              capabilities: ["llm"],
              defaultModel: "mini-4b",
              loadedModels: ["mini-4b"],
              contextWindow: 16384,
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

    const token = "w5-ui-compact-sub-token";
    const server = await startAgentHostServer({
      homeDir,
      port: 0,
      accessToken: token,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken={token} />);

    await user.click(await screen.findByTestId("composer-seed-manual"));
    const composer = screen.getByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "Turn 1: Baseline before compacting on smaller local node{Enter}");
    await screen.findByText("Primary baseline turn before compaction.");

    // Trigger manual compaction via Context Budget card button -> runs on mini-4b Compaction Sub-Agent!
    await user.click(screen.getByTestId("context-budget-compact-btn"));

    const divider = await screen.findByTestId("compaction-divider");
    const inspectBtn = within(divider).getByTestId("compaction-inspect-transcript-btn");
    expect(inspectBtn).toBeTruthy();

    await user.click(inspectBtn);

    const transcriptDialog = await screen.findByRole("dialog", {
      name: /Sub-Agent Transcript/i
    });
    await waitFor(() => {
      expect(transcriptDialog.textContent).toContain(
        "CHILD_TRANSCRIPT_VERIFICATION_TOKEN_9001"
      );
      expect(transcriptDialog.textContent).toContain(
        "Turn 1: Baseline before compacting on smaller local node"
      );
    });
    await user.click(within(transcriptDialog).getByRole("button", { name: /Close Transcript/i }));
  }, 15000);
});
