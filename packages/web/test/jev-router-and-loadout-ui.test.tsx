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

interface CapturedReq {
  model: string;
  messages: Array<{ role: string; content: unknown }>;
}

type MockReply =
  | { kind: "json"; content: string; delayMs?: number }
  | { kind: "sse"; chunks: string[] }
  | { kind: "error"; statusCode: number; message: string };

async function startUiScriptedNode(options: {
  models: string[];
  replies?: MockReply[];
  defaultReply?: string;
}): Promise<{
  baseUrl: string;
  requests: CapturedReq[];
  enqueue: (r: MockReply) => void;
  close: () => Promise<void>;
}> {
  const requests: CapturedReq[] = [];
  const queue: MockReply[] = [...(options.replies ?? [])];

  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: options.models.map((id) => ({ id, object: "model", loaded: true }))
        })
      );
      return;
    }

    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const buf: Buffer[] = [];
      req.on("data", (c: Buffer) => buf.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(buf).toString("utf8")) as CapturedReq & {
          stream?: boolean;
        };
        requests.push(parsed);

        const next: MockReply = queue.shift() ?? {
          kind: "sse",
          chunks: [options.defaultReply ?? "Node reply OK."]
        };

        const send = () => {
          if (next.kind === "error") {
            res.writeHead(next.statusCode, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: next.message } }));
            return;
          }
          if (next.kind === "json" && parsed.stream === false) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                id: "cmpl-ui",
                object: "chat.completion",
                created: 1,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    message: { role: "assistant", content: next.content },
                    finish_reason: "stop"
                  }
                ]
              })
            );
            return;
          }
          const chunks = next.kind === "json" ? [next.content] : next.chunks;
          res.writeHead(200, { "content-type": "text/event-stream" });
          chunks.forEach((c, idx) => {
            res.write(
              `data: ${JSON.stringify({
                id: "cmpl-sse",
                object: "chat.completion.chunk",
                created: 1,
                model: parsed.model,
                choices: [
                  {
                    index: 0,
                    delta: idx === 0 ? { role: "assistant", content: c } : { content: c },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            );
          });
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl-sse",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
        };

        if (next.kind === "json" && next.delayMs) {
          setTimeout(send, next.delayMs);
        } else {
          send();
        }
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
    enqueue: (r) => queue.push(r),
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

function writeFileEnsuringDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

describe("Seam 2: JEV Router (Auto-Seed / Manual-Seed), 3-Surface Z-Bolt Loadout Matrix & Distillation Export", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("routes Auto-Seed sessions with complexity badge, escalates small sessions to heavy orchestrator on pivot (zero router calls once large), supports Manual-Seed partial pins & full bypass, and recovers from router failure modal", async () => {
    const routerNode = await startUiScriptedNode({
      models: ["qwen3-3b-router"],
      replies: [
        // 1. Session 1 Turn 1: Auto-Seed routes as 'small' to mini-4b + selects skill 'quick-lookup'
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "mini-4b",
            modelId: "qwen3-4b",
            complexity: "small",
            skillIds: ["quick-lookup"],
            memoryIds: [],
            reason: "Quick shipping cutoff question"
          })
        },
        // 2. Session 1 Turn 2: follow-up pivots to heavy multi-step task -> escalates to dgx-spark ('large')
        {
          kind: "json",
          content: JSON.stringify({
            escalate: true,
            complexity: "large",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            reason: "Multi-step Q1 audit pivot"
          })
        },
        // 3. Session 2: Partial Manual-Seed pins (pinned memory 'acme-suppliers') + Auto-Seed builds upon it
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "business-ops",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            complexity: "medium",
            skillIds: ["invoice-audit"],
            memoryIds: [],
            reason: "Added invoice-audit skill on top of pinned supplier memory"
          })
        },
        // 4. Session 4: Router error -> opens JEV Router Failure modal -> user clicks Enter via Manual-Seed
        {
          kind: "error",
          statusCode: 503,
          message: "Local 3B router unavailable"
        }
      ]
    });
    cleanups.push(() => routerNode.close());

    const mini4b = await startUiScriptedNode({
      models: ["qwen3-4b"],
      defaultReply: "Cutoff is 4:00 PM."
    });
    cleanups.push(() => mini4b.close());

    const dgxSpark = await startUiScriptedNode({
      models: ["qwen3-72b-fp8"],
      defaultReply: "Completed heavy analysis on DGX Spark."
    });
    cleanups.push(() => dgxSpark.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-jev-ui1-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "modes", "business-ops.md"),
      "# Operating Mode: business-ops\nCheck Net-30 margins."
    );
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "quick-lookup", "SKILL.md"),
      `---\nname: quick-lookup\ndescription: Fast operational reference lookup\n---\n# Quick Lookup`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "invoice-audit", "SKILL.md"),
      `---\nname: invoice-audit\ndescription: Audit vendor invoices\n---\n# Invoice Audit`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "acme-suppliers.md"),
      `---\nname: acme-suppliers\ndescription: Approved Q1 suppliers\n---\n# Acme Suppliers`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-sidecar",
            name: "Managed Sidecar · JEV 3B",
            shortName: "JEV 3B",
            endpoint: routerNode.baseUrl,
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
            id: "mini-4b",
            name: "Mini Node · 4B",
            shortName: "Mini 4B",
            endpoint: mini4b.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-4b",
            loadedModels: ["qwen3-4b"],
            contextWindow: 32768,
            maxSlots: 2,
            tier: "small",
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
      accessToken: "jev-ui-token",
      port: 0
    });
    server.engine.updateConfig({ evolveWatcherEnabled: false });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="jev-ui-token" />);

    await waitFor(() => {
      expect(screen.getByText("Zivatron Harness")).toBeInTheDocument();
      expect(screen.getByTestId("inspector-loadout-matrix")).toBeInTheDocument();
    });

    // 1. Auto-Seed session start -> routes to mini-4b and shows 'small' complexity badge
    await user.type(
      screen.getByPlaceholderText(/Ask Zivatron/i),
      "What time is our warehouse shipping cutoff?"
    );
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(screen.getByText("Cutoff is 4:00 PM.")).toBeInTheDocument();
      expect(screen.getByTestId("session-complexity-badge")).toHaveTextContent(/small/i);
    });
    expect(routerNode.requests).toHaveLength(1);
    expect(mini4b.requests).toHaveLength(1);

    // Follow-up pivot on 'small' session -> escalates to DGX Spark ('large')!
    await user.type(
      screen.getByPlaceholderText(/Ask Zivatron/i),
      "Now run a full multi-vendor Q1 contract audit and draft negotiation memos"
    );
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(screen.getByText("Completed heavy analysis on DGX Spark.")).toBeInTheDocument();
      expect(screen.getByTestId("session-complexity-badge")).toHaveTextContent(/large/i);
    });
    expect(routerNode.requests).toHaveLength(2);
    expect(dgxSpark.requests).toHaveLength(1);

    // Follow-up turn once session is 'large' -> ZERO router calls!
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Add executive summary bullet");
    await user.click(screen.getByRole("button", { name: /Send message/i }));
    await waitFor(() => {
      expect(dgxSpark.requests).toHaveLength(2);
      expect(screen.getAllByText("Completed heavy analysis on DGX Spark.")).toHaveLength(2);
    });
    expect(routerNode.requests).toHaveLength(2); // Zero new router invocations!

    // 2. Partial Manual-Seed constraints seeded into Auto-Seed
    await user.click(screen.getByRole("button", { name: /\+ New Chat/i }));
    await user.click(screen.getByTestId("composer-seed-manual"));
    expect(screen.getByTestId("composer-manual-seed-bar")).toBeInTheDocument();

    // Tick 'acme-suppliers' ON in Manual-Seed, then switch back to Auto-Seed so Auto-Seed builds upon the pin
    await user.click(screen.getByTestId("loadout-chk-inspector-memory-acme-suppliers"));
    await user.click(screen.getByTestId("composer-seed-auto"));

    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Compare Q1 supplier quotes");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(screen.getByTestId("session-complexity-badge")).toHaveTextContent(/medium/i);
    });
    expect(routerNode.requests).toHaveLength(3);
    // Both pinned 'acme-suppliers' AND router-selected 'invoice-audit' are active in the Inspector Loadout Matrix!
    expect(
      screen.getByTestId("loadout-chk-inspector-memory-acme-suppliers")
    ).toHaveAttribute("data-status", "on");
    expect(
      screen.getByTestId("loadout-chk-inspector-skill-invoice-audit")
    ).toHaveAttribute("data-status", "on");

    // 3. Full Manual-Seed bypasses JEV Router completely (0 new router calls)
    await user.click(screen.getByRole("button", { name: /\+ New Chat/i }));
    await user.click(screen.getByTestId("composer-seed-manual"));
    await user.selectOptions(
      screen.getByLabelText(/Manual-Seed Operating Mode/i),
      "business-ops"
    );
    await user.selectOptions(screen.getByLabelText(/Manual-Seed Hardware Node/i), "dgx-spark");

    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Direct manual bypass turn");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(dgxSpark.requests).toHaveLength(4);
    });
    expect(routerNode.requests).toHaveLength(3); // Zero router calls during Manual-Seed!

    // 4. Router Failure Modal in Auto-Seed -> never fails open -> user recovers via Manual-Seed
    await user.click(screen.getByRole("button", { name: /\+ New Chat/i }));
    await user.click(screen.getByTestId("composer-seed-auto"));
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Trigger router failure modal");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    const failureModal = await screen.findByRole("dialog", { name: /Decision Router Failure/i });
    expect(within(failureModal).getByText(/Local 3B router unavailable/i)).toBeInTheDocument();
    expect(dgxSpark.requests).toHaveLength(4); // Did NOT fail open!

    await user.click(
      within(failureModal).getByRole("button", { name: /Enter via Manual-Seed/i })
    );

    await waitFor(() => {
      expect(dgxSpark.requests).toHaveLength(5);
    });
  }, 15000);

  test("synchronizes all 3 Z-Bolt checkbox surfaces across off -> on -> dropping (Drop @ 65%) -> cancel -> force-drop (KV Reset), supports Retry Auto-Seed in failure modal, and exports SQLite distillation log to JSONL from Settings", async () => {
    const routerNode = await startUiScriptedNode({
      models: ["qwen3-3b-router"],
      replies: [
        // 1st attempt fails -> user clicks Retry Auto-Seed in failure modal
        { kind: "error", statusCode: 503, message: "Warming local 3B weights" },
        // 2nd attempt succeeds!
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "default",
            operatingMode: "default",
            nodeId: "dgx-spark",
            modelId: "qwen3-72b-fp8",
            complexity: "medium",
            skillIds: ["invoice-audit"],
            memoryIds: [],
            reason: "Routed after retry"
          })
        }
      ]
    });
    cleanups.push(() => routerNode.close());

    const dgxSpark = await startUiScriptedNode({
      models: ["qwen3-72b-fp8"],
      defaultReply: "DGX turn complete."
    });
    cleanups.push(() => dgxSpark.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-jev-ui2-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "skills", "invoice-audit", "SKILL.md"),
      `---\nname: invoice-audit\ndescription: Audit vendor invoices\n---\n# Invoice Audit Body`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "freight-rates.md"),
      `---\nname: freight-rates\ndescription: Freight rate schedule\n---\n# Freight Rates Body`
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-sidecar",
            name: "Managed Sidecar · JEV 3B",
            shortName: "JEV 3B",
            endpoint: routerNode.baseUrl,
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
      accessToken: "jev-ui2-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="jev-ui2-token" />);

    await waitFor(() => {
      expect(screen.getByTestId("inspector-loadout-matrix")).toBeInTheDocument();
    });

    // 1. Start Auto-Seed session -> hits temporary error -> Retry Auto-Seed succeeds!
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Audit Q1 freight invoices");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    const modal = await screen.findByRole("dialog", { name: /Decision Router Failure/i });
    expect(within(modal).getByText(/Warming local 3B weights/i)).toBeInTheDocument();
    await user.click(within(modal).getByRole("button", { name: /Retry Auto-Seed/i }));

    await waitFor(() => {
      expect(screen.getByText("DGX turn complete.")).toBeInTheDocument();
      expect(
        screen.getByTestId("loadout-chk-inspector-skill-invoice-audit")
      ).toHaveAttribute("data-status", "on");
    });

    // Switch session to Manual-Seed from Top Bar; once active, composer declutters redundant seed bars while keeping permanent Memory ▾ & Skill ▾ Z-Bolt pickers synchronized with Top Bar & Right Inspector
    await user.click(screen.getByTestId("top-seed-manual"));
    expect(screen.queryByTestId("composer-manual-seed-bar")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-memory-trigger")).toBeInTheDocument();
    expect(screen.getByTestId("composer-skills-trigger")).toBeInTheDocument();

    // 2. Surface 1 (Top Session Loadout Bar): tick 'freight-rates' memory ON ('off' -> 'on')
    await user.click(screen.getByTestId("top-memory-trigger"));
    expect(screen.getByTestId("loadout-chk-top-memory-freight-rates")).toHaveAttribute(
      "data-status",
      "off"
    );
    await user.click(screen.getByTestId("loadout-chk-top-memory-freight-rates"));

    // Verify all 3 surfaces synchronize to 'on' in real time!
    await waitFor(() => {
      expect(screen.getByTestId("loadout-chk-top-memory-freight-rates")).toHaveAttribute(
        "data-status",
        "on"
      );
      expect(screen.getByTestId("loadout-chk-inspector-memory-freight-rates")).toHaveAttribute(
        "data-status",
        "on"
      );
    });
    await user.click(screen.getByTestId("composer-memory-trigger"));
    expect(screen.getByTestId("loadout-chk-composer-memory-freight-rates")).toHaveAttribute(
      "data-status",
      "on"
    );

    // 3. Surface 3 (Right Inspector Loadout Matrix): untick 'invoice-audit' -> micro-choice -> "Drop at next compaction (KV Safe)" -> 'dropping' ("Drop @ 65%") across all 3 surfaces!
    await user.click(screen.getByTestId("loadout-chk-inspector-skill-invoice-audit"));
    const microChoice = screen.getByTestId("drop-micro-choice-inspector-skill-invoice-audit");
    await user.click(
      within(microChoice).getByRole("button", { name: /Drop at next compaction \(KV Safe\)/i })
    );

    await waitFor(() => {
      expect(screen.getByTestId("loadout-chk-inspector-skill-invoice-audit")).toHaveAttribute(
        "data-status",
        "dropping"
      );
      expect(
        screen.getByTestId("drop-badge-inspector-skill-invoice-audit")
      ).toHaveTextContent("Drop @ 65%");
    });

    // Check Surface 1 & Surface 2 also show 'dropping' + "Drop @ 65%"!
    await user.click(screen.getByTestId("top-skills-trigger"));
    expect(screen.getByTestId("loadout-chk-top-skill-invoice-audit")).toHaveAttribute(
      "data-status",
      "dropping"
    );
    expect(screen.getByTestId("drop-badge-top-skill-invoice-audit")).toHaveTextContent(
      "Drop @ 65%"
    );

    await user.click(screen.getByTestId("composer-skills-trigger"));
    expect(screen.getByTestId("loadout-chk-composer-skill-invoice-audit")).toHaveAttribute(
      "data-status",
      "dropping"
    );
    expect(screen.getByTestId("drop-badge-composer-skill-invoice-audit")).toHaveTextContent(
      "Drop @ 65%"
    );

    // 4. Surface 2 (Composer Manual-Seed Bar): click 'dropping' item again -> cancels scheduled drop -> returns to 'on' across all 3 surfaces!
    await user.click(screen.getByTestId("loadout-chk-composer-skill-invoice-audit"));
    await waitFor(() => {
      expect(screen.getByTestId("loadout-chk-composer-skill-invoice-audit")).toHaveAttribute(
        "data-status",
        "on"
      );
      expect(screen.getByTestId("loadout-chk-inspector-skill-invoice-audit")).toHaveAttribute(
        "data-status",
        "on"
      );
    });

    // 5. Force drop now (Resets KV) -> transitions to 'off' across all 3 surfaces & flags KV Reset!
    await user.click(screen.getByTestId("loadout-chk-inspector-skill-invoice-audit"));
    const microChoice2 = screen.getByTestId("drop-micro-choice-inspector-skill-invoice-audit");
    await user.click(
      within(microChoice2).getByRole("button", { name: /Force drop now \(Resets KV\)/i })
    );

    await waitFor(() => {
      expect(screen.getByTestId("loadout-chk-inspector-skill-invoice-audit")).toHaveAttribute(
        "data-status",
        "off"
      );
      expect(screen.getByTestId("loadout-chk-composer-skill-invoice-audit")).toHaveAttribute(
        "data-status",
        "off"
      );
      expect(screen.getByTestId("kv-status-pill")).toHaveTextContent(/KV Reset/i);
    });

    // 6. Settings View: toggle On-Demand residency & export local SQLite distillation log to .jsonl
    await user.click(screen.getByRole("button", { name: /^Settings$/i }));
    const routerCard = await screen.findByTestId("jev-router-settings-card");
    await user.click(within(routerCard).getByRole("button", { name: /On-Demand/i }));
    await user.click(
      within(routerCard).getByRole("button", {
        name: /Export Decision Router Distillation JSONL \(\.jsonl\)/i
      })
    );

    const statusEl = await screen.findByTestId("distillation-export-status");
    const statusText = statusEl.textContent ?? "";
    const match = statusText.match(/→\s*(.+\.jsonl)$/);
    expect(match).not.toBeNull();
    const exportedPath = match![1].trim();
    expect(fs.existsSync(exportedPath)).toBe(true);

    const lines = fs
      .readFileSync(exportedPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { eventType: string });
    expect(lines.some((l) => l.eventType === "auto_seed_error")).toBe(true);
    expect(lines.some((l) => l.eventType === "auto_seed_route")).toBe(true);
    expect(lines.filter((l) => l.eventType === "loadout_toggle").length).toBe(4);
  }, 15000);

  test("omits Client Context dropdown, supports direct pre-session Z-Bolt unticking & outside/Escape dismissal, reflects empty-VRAM polled telemetry, clears stale workspace pins on Sidebar click, preserves prompt on Hold, exposes full Manual-Seed controls in Router Failure Modal + Turn 2 model switch, and persists full Router Settings fields", async () => {
    const routerNode = await startUiScriptedNode({
      models: ["qwen3-3b-router"],
      replies: [
        // 1. After Sidebar workspace switch -> routes freely without stale workspace pin!
        {
          kind: "json",
          content: JSON.stringify({
            workspaceId: "ops-ws",
            operatingMode: "default",
            nodeId: "warm-ws",
            modelId: "qwen3-14b-main",
            complexity: "medium",
            skillIds: [],
            memoryIds: [],
            reason: "Routed freely to ops-ws"
          })
        },
        // 2. Fails so user clicks Hold Session (promptDraft preserved!)
        { kind: "error", statusCode: 503, message: "Router offline for Hold test" },
        // 3. Fails again so user uses full Manual-Seed controls in JevRouterFailureModal!
        { kind: "error", statusCode: 503, message: "Router offline for full Modal Manual-Seed" }
      ]
    });
    cleanups.push(() => routerNode.close());

    // Empty-VRAM local node: returns 0 loaded models on /v1/models despite static nodes.json having cold-70b
    const emptyVramSrv = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "cold-70b-unloaded", object: "model", state: "not-loaded" }]
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => emptyVramSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => emptyVramSrv.close(() => resolve())));
    const emptyPort = (emptyVramSrv.address() as AddressInfo).port;

    const warmWs = await startUiScriptedNode({
      models: ["qwen3-14b-main", "qwen3-14b-alt"],
      defaultReply: "Warm workstation reply."
    });
    cleanups.push(() => warmWs.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-jev-ui3-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
      path.join(homeDir, "modes", "audit-mode.md"),
      "# Operating Mode: audit-mode\nStrict audit mode."
    );
    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "ops-ws", ".harness", "workspace.json"),
      JSON.stringify({ localOnly: false }, null, 2)
    );
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "tax-check", "SKILL.md"),
      "---\nname: tax-check\ndescription: Check GST tax lines\n---\n# Tax Check Body"
    );
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "vendor-terms.md"),
      "---\nname: vendor-terms\ndescription: Net-30 vendor terms\n---\n# Vendor Terms Body"
    );
    writeFileEnsuringDir(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "jev-sidecar",
            name: "Managed Sidecar · JEV 3B",
            shortName: "JEV 3B",
            endpoint: routerNode.baseUrl,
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
            id: "warm-ws",
            name: "Warm Workstation",
            shortName: "Warm WS",
            endpoint: warmWs.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b-main",
            loadedModels: ["qwen3-14b-main", "qwen3-14b-alt"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "empty-vram",
            name: "Cold Box",
            shortName: "Cold Box",
            endpoint: `http://127.0.0.1:${emptyPort}/v1`,
            capabilities: ["llm"],
            defaultModel: "cold-70b-unloaded",
            loadedModels: ["cold-70b-unloaded"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "large",
            isCloud: false,
            selectableAsPrimary: true
          },
          {
            id: "cloud-fallback",
            name: "OpenAI Router Cloud",
            shortName: "OpenAI",
            endpoint: routerNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "gpt-4o-mini",
            loadedModels: ["gpt-4o-mini"],
            contextWindow: 128000,
            maxSlots: 4,
            tier: "small",
            isCloud: true,
            selectableAsPrimary: false,
            apiKey: "sk-test"
          }
        ]
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "jev-ui3-token",
      port: 0,
      pollOnStartup: true
    });
    server.engine.updateConfig({ evolveWatcherEnabled: false });
    cleanups.push(() => server.close());

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="jev-ui3-token" />);

    await waitFor(() => {
      expect(screen.getByTestId("inspector-loadout-matrix")).toBeInTheDocument();
    });

    // 1. Scope-creep Client Context dropdown is completely gone from UI
    expect(screen.queryByLabelText(/Client Context/i)).not.toBeInTheDocument();

    // 2. Pre-session draft Z-Bolt checkboxes (activeSession === null):
    //    Tick ON -> untick OFF directly WITHOUT drop micro-choice or fake "KV Reset (Rebuilt)" badge!
    const draftSkillChk = await screen.findByTestId("loadout-chk-inspector-skill-tax-check");
    expect(draftSkillChk).toHaveAttribute("data-status", "off");
    await user.click(draftSkillChk);
    expect(draftSkillChk).toHaveAttribute("data-status", "on");
    await user.click(draftSkillChk);
    expect(draftSkillChk).toHaveAttribute("data-status", "off");
    expect(
      screen.queryByTestId("drop-micro-choice-inspector-skill-tax-check")
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("kv-status-pill")).not.toHaveTextContent(/KV Reset/i);

    // 3. Floating Z-Bolt dropdown menus dismiss on Escape key and on outside click!
    await user.click(screen.getByTestId("top-skills-trigger"));
    expect(screen.getByTestId("top-skills-menu")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByTestId("top-skills-menu")).not.toBeInTheDocument();
    });

    await user.click(screen.getByTestId("top-memory-trigger"));
    expect(screen.getByTestId("top-memory-menu")).toBeInTheDocument();
    await user.click(screen.getByRole("heading", { name: /New Session/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("top-memory-menu")).not.toBeInTheDocument();
    });

    // 4. Polled local node with empty VRAM reports 0 loaded models in Manual-Seed Model select (never falls back to static cold-70b-unloaded)
    await user.click(screen.getByTestId("composer-seed-manual"));
    await user.selectOptions(screen.getByLabelText(/Manual-Seed Hardware Node/i), "empty-vram");
    await waitFor(() => {
      const modelSel = screen.getByLabelText(/Manual-Seed Model/i);
      expect(modelSel.textContent).not.toContain("cold-70b-unloaded");
    });

    // 5. Pin workspace "default" in Manual-Seed, then click "ops-ws" in Left Sidebar & switch to Auto-Seed -> stale workspace pin is cleared!
    await user.selectOptions(screen.getByLabelText(/Manual-Seed Workspace/i), "default");
    await user.click(screen.getByTestId("composer-seed-auto"));
    await user.click(screen.getByRole("button", { name: /^ops-ws$/i }));

    await user.type(
      screen.getByPlaceholderText(/Ask Zivatron/i),
      "Check ops-ws routing without stale default pin"
    );
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(screen.getByText("Warm workstation reply.")).toBeInTheDocument();
    });
    expect(routerNode.requests).toHaveLength(1);
    const firstRouterBody = JSON.stringify(routerNode.requests[0].messages);
    // Automatic desktop 3-zone-workbench clientContext hint still sent, and NO stale workspaceId: "default" pin!
    expect(firstRouterBody).toContain("3-zone-workbench");
    expect(firstRouterBody).not.toContain('"workspaceId":"default"');

    // 6. Router failure -> Hold Session preserves user's typed prompt in composer textarea!
    await user.click(screen.getByRole("button", { name: /\+ New Chat/i }));
    const preservedPrompt = "Important multi-line supplier audit draft to preserve on Hold";
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), preservedPrompt);
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    const holdModal = await screen.findByRole("dialog", { name: /Decision Router Failure/i });
    await user.click(within(holdModal).getByRole("button", { name: /Hold Session/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: /Decision Router Failure/i })
      ).not.toBeInTheDocument();
      expect(
        (screen.getByPlaceholderText(/Ask Zivatron/i) as HTMLTextAreaElement).value
      ).toBe(preservedPrompt);
    });

    // 7. Submit preserved prompt again -> Decision Router Failure Modal exposes Workspace, Node, Loaded Model, Operating Mode, and Skill/Memory checkboxes!
    await user.click(screen.getByRole("button", { name: /Send message/i }));
    const fullModal = await screen.findByRole("dialog", { name: /Decision Router Failure/i });

    await user.selectOptions(
      within(fullModal).getByLabelText(/Modal Manual-Seed Workspace/i),
      "ops-ws"
    );
    await user.selectOptions(
      within(fullModal).getByLabelText(/Modal Manual-Seed Hardware Node/i),
      "warm-ws"
    );
    await user.selectOptions(
      within(fullModal).getByLabelText(/Modal Manual-Seed Loaded Model/i),
      "qwen3-14b-alt"
    );
    await user.selectOptions(
      within(fullModal).getByLabelText(/Modal Manual-Seed Operating Mode/i),
      "audit-mode"
    );
    await user.click(within(fullModal).getByTestId("modal-pin-skill-tax-check"));
    await user.click(within(fullModal).getByTestId("modal-pin-memory-vendor-terms"));

    await user.click(within(fullModal).getByRole("button", { name: /Enter via Manual-Seed/i }));

    await waitFor(() => {
      expect(warmWs.requests).toHaveLength(2);
      expect(screen.getByText("Warm workstation reply.")).toBeInTheDocument();
      expect(
        screen.getByTestId("loadout-chk-inspector-skill-tax-check")
      ).toHaveAttribute("data-status", "on");
      expect(
        screen.getByTestId("loadout-chk-inspector-memory-vendor-terms")
      ).toHaveAttribute("data-status", "on");
    });
    expect(warmWs.requests[1].model).toBe("qwen3-14b-alt");

    // 8. Mid-session Turn 2 Manual-Seed model switch ("qwen3-14b-alt" -> "qwen3-14b-main") persists & routes to "qwen3-14b-main"!
    await user.selectOptions(screen.getByLabelText(/Manual-Seed Model/i), "qwen3-14b-main");
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Turn 2 on switched model");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(warmWs.requests).toHaveLength(3);
    });
    expect(warmWs.requests[2].model).toBe("qwen3-14b-main");

    // 9. Settings View: JevRouterSettingsCard exposes Router Model, Cloud Fallback Model, and Router Timeout (ms) and persists updates!
    await user.click(screen.getByRole("button", { name: /^Settings$/i }));
    const settingsCard = await screen.findByTestId("jev-router-settings-card");

    const routerModelInput = within(settingsCard).getByLabelText(/Decision Router Model/i);
    await user.clear(routerModelInput);
    await user.type(routerModelInput, "qwen3-4b-router-v2");

    const cloudModelInput = within(settingsCard).getByLabelText(
      /Decision Router Cloud Fallback Model/i
    );
    await user.clear(cloudModelInput);
    await user.type(cloudModelInput, "gpt-4.1-nano");

    const timeoutInput = within(settingsCard).getByLabelText(/Decision Router Timeout \(ms\)/i);
    await user.clear(timeoutInput);
    await user.type(timeoutInput, "2750");

    await waitFor(() => {
      const diskCfg = JSON.parse(
        fs.readFileSync(path.join(homeDir, "config.json"), "utf8")
      ) as Record<string, unknown>;
      expect(diskCfg.jevRouterModelId).toBe("qwen3-4b-router-v2");
      expect(diskCfg.jevRouterCloudFallbackModelId).toBe("gpt-4.1-nano");
      expect(diskCfg.jevRouterTimeoutMs).toBe(2750);
    });
  }, 20000);
});
