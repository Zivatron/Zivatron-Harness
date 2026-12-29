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

async function startSimpleMockOpenAINode(replies: string[]): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  let idx = 0;
  const srv = http.createServer((req, res) => {
    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
        const reply = replies[idx] ?? "OK";
        idx += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${idx}`,
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model,
            choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${idx}`,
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

function writeFileEnsuringDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

describe("Seam 2: Skills & Memory View and Sidebar FTS5 Search over Live ACP", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("renders Skills & Memory view with Evolve explainer, scope badges, token estimates, word-budget status, and edits/creates items over ACP", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-web-catalog-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Seed a global Skill and a global oversized Memory Module (> 2,000 words)
    writeFileEnsuringDir(
      path.join(homeDir, "skills", "vendor-rfq", "SKILL.md"),
      `---\nname: vendor-rfq\ndescription: Standard vendor RFQ steps\ntags:\n  - procurement\n---\nRequest 3 quotes before approving purchase orders.`
    );
    const oversizedWords = Array.from({ length: 2050 }, (_, i) => `note${i}`).join(" ");
    writeFileEnsuringDir(
      path.join(homeDir, "memories", "clients.md"),
      `---\nname: clients\ndescription: Global client directory\ntags:\n  - billing\n---\n${oversizedWords}`
    );
    // Seed a Workspace override for "clients" in the default workspace
    writeFileEnsuringDir(
      path.join(homeDir, "workspaces", "default", ".harness", "memories", "clients.md"),
      `---\nname: clients\ndescription: Default workspace client rates\ntags:\n  - local\n---\nDefault workspace client rate is $180/hr.`
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "web-catalog-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();
    render(
      <WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="web-catalog-token" />
    );

    // Navigate to Skills & Memory view
    const skillsNavBtn = await screen.findByRole("button", { name: /Skills & Memory/i });
    await user.click(skillsNavBtn);

    // 1. Plain-English Evolve explainer is visible
    expect(
      screen.getByText(/How Your Agent Evolves — Skill Polishing & Modular Memory/i)
    ).toBeInTheDocument();

    // 2. Global and Workspace items are listed with token estimates, scope badges, and word-budget status
    await waitFor(() => {
      expect(screen.getByText("vendor-rfq")).toBeInTheDocument();
      expect(screen.getAllByText("clients").length).toBeGreaterThanOrEqual(2);
    });

    expect(screen.getAllByText(/Global/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/Workspace/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Overrides Global/i)).toBeInTheDocument();
    expect(screen.getByText(/Over budget/i)).toBeInTheDocument();
    expect(screen.getAllByText(/tok/i).length).toBeGreaterThanOrEqual(1);

    // 3. Click vendor-rfq to open Markdown/frontmatter editor, update body, and Save
    await user.click(screen.getByRole("button", { name: /vendor-rfq/i }));
    const bodyEditor = await screen.findByLabelText(/Markdown Body/i);
    await user.clear(bodyEditor);
    await user.type(bodyEditor, "Request 4 competing quotes and log lead times.");
    await user.click(screen.getByRole("button", { name: /Save Changes/i }));

    await waitFor(() => {
      expect(screen.getByText(/Saved vendor-rfq/i)).toBeInTheDocument();
    });

    // Verify edit persisted on disk in Agent Host homeDir
    const updatedSkillFile = fs.readFileSync(
      path.join(homeDir, "skills", "vendor-rfq", "SKILL.md"),
      "utf8"
    );
    expect(updatedSkillFile).toContain("Request 4 competing quotes and log lead times.");

    // 4. Create a new Memory Module from the UI (verifying glossary label + secret warning UX)
    await user.click(screen.getByRole("button", { name: /\+ New Memory Module/i }));
    await user.type(screen.getByLabelText(/^Name$/i), "shipping");
    await user.type(screen.getByLabelText(/^Description$/i), "Preferred freight carriers");
    await user.type(
      screen.getByLabelText(/Markdown Body/i),
      "Use UPS Ground. Key sk-live-secret1234567890"
    );
    await user.click(screen.getByRole("button", { name: /Save Changes/i }));

    // Secret warning banner appears with explicit confirmation button
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/secret/i);
      expect(screen.getByRole("button", { name: /Save Anyway/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Save Anyway/i }));

    await waitFor(() => {
      expect(screen.getByText("shipping")).toBeInTheDocument();
    });
  });

  test("searches past sessions via Left Sidebar FTS5 search bar and opens matching session on click", async () => {
    const mockNode = await startSimpleMockOpenAINode([
      "Confirmed corrugator pallet #7712 ships Tuesday.",
      "Quarterly tax reminder saved."
    ]);
    cleanups.push(() => mockNode.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-web-fts-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    writeFileEnsuringDir(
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
      })
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "web-fts-token",
      port: 0
    });
    cleanups.push(() => server.close());

    // Seed two persisted sessions via the Agent Host engine
    const s1 = server.engine.createSession({
      workspaceId: "default",
      title: "Corrugator Pallet Shipment",
      nodeId: "dgx-spark"
    });
    await server.engine.promptSession({
      sessionId: s1.id,
      text: "Check corrugator pallet #7712 dispatch."
    });

    const s2 = server.engine.createSession({
      workspaceId: "default",
      title: "Quarterly Tax Prep",
      nodeId: "dgx-spark"
    });
    await server.engine.promptSession({
      sessionId: s2.id,
      text: "Remind me about quarterly taxes."
    });

    const user = userEvent.setup();
    render(
      <WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="web-fts-token" />
    );

    // Wait for sidebar to load
    await screen.findByRole("button", { name: /Quarterly Tax Prep/i });

    // Switch to Skills view so we also prove clicking an FTS5 result navigates back to Chat
    await user.click(screen.getByRole("button", { name: /Skills & Memory/i }));

    // Type a partial prefix ("corrug") that exists inside the transcript to verify live FTS5 prefix matching
    const searchInput = screen.getByPlaceholderText(/Search sessions/i);
    await user.type(searchInput, "corrug");

    // Verify FTS5 search results popover displays matching past session & snippet
    const ftsRegion = await screen.findByRole("region", { name: /FTS5 Search Results/i });
    const resultBtns = await within(ftsRegion).findAllByRole("button", {
      name: /Corrugator Pallet Shipment/i
    });
    expect(resultBtns.length).toBeGreaterThanOrEqual(1);
    expect(resultBtns[0]).toHaveTextContent(/corrugator/i);

    // Click result and verify the session opens in Chat view
    await user.click(resultBtns[0]);

    await waitFor(() => {
      expect(
        screen.getByText("Confirmed corrugator pallet #7712 ships Tuesday.")
      ).toBeInTheDocument();
    });
  });
});
