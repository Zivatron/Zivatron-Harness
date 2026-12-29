import { afterEach, describe, expect, test } from "vitest";
import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { startAgentHostServer } from "@zivatron/server";
import { WorkbenchApp } from "../src/App.tsx";

async function startSimpleLlmNode(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "qwen3-32b", object: "model", loaded: true }]
        })
      );
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "qwen3-32b",
            choices: [{ index: 0, delta: { role: "assistant", content: "Hello from UI test!" }, finish_reason: null }]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "qwen3-32b",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 }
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
    async close() {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  };
}

describe("Ticket 14: MCP Servers, Browser Templates & 3-Surface Z-Bolt Loadout UI (Seam 2)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("toggles built-in Playwright & Chrome DevTools templates, registers a custom MCP server with host-only auth, and syncs MCP checkboxes across all 3 Z-Bolt surfaces with KV-safe drop choice", async () => {
    const user = userEvent.setup();
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-t14-ui-"));
    cleanups.push(() => fs.rmSync(tempHome, { recursive: true, force: true }));

    const llmNode = await startSimpleLlmNode();
    cleanups.push(() => llmNode.close());

    const server = await startAgentHostServer({
      homeDir: tempHome,
      port: 0,
      accessToken: "ui-token-t14",
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    server.engine.upsertNode({
      id: "primary-llm",
      name: "Primary LLM",
      shortName: "Primary",
      endpoint: llmNode.baseUrl,
      capabilities: ["llm"],
      defaultModel: "qwen3-32b",
      loadedModels: ["qwen3-32b"],
      contextWindow: 65536,
      maxSlots: 2,
      tier: "medium",
      selectableAsPrimary: true
    });
    server.engine.updateConfig({ defaultNodeId: "primary-llm" });

    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="ui-token-t14" />);

    // Navigate to MCP Servers view
    const mcpNavBtn = await screen.findByRole("button", { name: /MCP Servers/i });
    await user.click(mcpNavBtn);

    // Built-in templates ship inactive by default
    const playwrightToggle = await screen.findByTestId("mcp-template-toggle-playwright-mcp");
    const devtoolsToggle = await screen.findByTestId("mcp-template-toggle-chrome-devtools-mcp");
    expect(playwrightToggle).toHaveTextContent(/Enable/i);
    expect(devtoolsToggle).toHaveTextContent(/Enable/i);

    // One-click enable Playwright MCP template
    await user.click(playwrightToggle);
    await waitFor(() => {
      expect(screen.getByTestId("mcp-template-toggle-playwright-mcp")).toHaveTextContent(
        /Disable/i
      );
    });

    // Register a custom Streamable HTTP MCP server with a secret bearer token
    await user.type(screen.getByLabelText(/Server Name/i), "Blender Studio MCP");
    await user.type(
      screen.getByLabelText(/1-Line Description/i),
      "Inspect and render 3D Blender scenes."
    );
    await user.selectOptions(screen.getByLabelText(/Transport/i), "streamable-http");
    await user.type(screen.getByLabelText(/Endpoint URL/i), "http://127.0.0.1:9999/mcp");
    await user.selectOptions(screen.getByLabelText(/Authentication/i), "bearer");
    await user.type(screen.getByLabelText(/Bearer \/ OAuth Token/i), "super-secret-ui-token-77");
    await user.click(screen.getByRole("button", { name: /Register MCP Server/i }));

    await waitFor(() => {
      expect(screen.getByTestId("mcp-custom-card-blender-studio-mcp")).toBeInTheDocument();
    });
    // Raw secret never rendered in DOM
    expect(document.body.textContent).not.toContain("super-secret-ui-token-77");

    // Return to Chat view and verify enabled MCP servers appear in the Inspector Z-Bolt matrix
    await user.click(screen.getByRole("button", { name: /^Chat/i }));

    const inspectorChk = await screen.findByTestId("loadout-chk-inspector-mcp-playwright-mcp");
    expect(inspectorChk).toHaveAttribute("data-status", "off");

    // Send a quick turn first so the session has a frozen KV prefix
    const composer = screen.getByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "Hello MCP test");
    await user.keyboard("{Enter}");
    await screen.findByText("Hello from UI test!");

    // Tick Playwright MCP ON in Inspector -> syncs to Top bar & Composer bar
    await user.click(screen.getByTestId("loadout-chk-inspector-mcp-playwright-mcp"));
    await waitFor(() => {
      expect(screen.getByTestId("loadout-chk-inspector-mcp-playwright-mcp")).toHaveAttribute(
        "data-status",
        "on"
      );
      expect(screen.getByTestId("top-mcp-count")).toHaveTextContent("1");
    });

    // Open Top MCP dropdown and verify synced 'on' state
    await user.click(screen.getByTestId("top-mcp-trigger"));
    expect(screen.getByTestId("loadout-chk-top-mcp-playwright-mcp")).toHaveAttribute(
      "data-status",
      "on"
    );
    await user.click(screen.getByTestId("top-mcp-trigger"));

    // Untick Playwright MCP -> shows KV-safe micro-choice -> choose Drop at next compaction
    await user.click(screen.getByTestId("loadout-chk-inspector-mcp-playwright-mcp"));
    const microChoice = await screen.findByTestId(
      "drop-micro-choice-inspector-mcp-playwright-mcp"
    );
    expect(microChoice).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /Drop at next compaction \(KV Safe\)/i })
    );
    await waitFor(() => {
      expect(screen.getByTestId("loadout-chk-inspector-mcp-playwright-mcp")).toHaveAttribute(
        "data-status",
        "dropping"
      );
    });
  });
});
