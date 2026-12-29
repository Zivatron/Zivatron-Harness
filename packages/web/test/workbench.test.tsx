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

interface GatedStreamController {
  releaseFinish: () => void;
  firstChunkSent: Promise<void>;
}

async function startControlledOpenAINode(): Promise<{
  baseUrl: string;
  createGateForNextTurn: (firstChunk: string, finalChunk: string) => GatedStreamController;
  queueInstantTurn: (chunks: string[]) => void;
  close: () => Promise<void>;
}> {
  type Handler = (res: http.ServerResponse, model: string) => void;
  const handlers: Handler[] = [];

  const srv = http.createServer((req, res) => {
    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      const bodyChunks: Buffer[] = [];
      req.on("data", (c: Buffer) => bodyChunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as { model: string };
        const handler = handlers.shift();
        if (handler) {
          handler(res, parsed.model);
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-fallback",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [{ index: 0, delta: { role: "assistant", content: "Default reply" }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-fallback",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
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
    createGateForNextTurn(firstChunk: string, finalChunk: string): GatedStreamController {
      let markFirstSent!: () => void;
      const firstChunkSent = new Promise<void>((resolve) => {
        markFirstSent = resolve;
      });
      let finishStream!: () => void;
      const waitFinish = new Promise<void>((resolve) => {
        finishStream = resolve;
      });

      handlers.push((res, model) => {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-gated",
            object: "chat.completion.chunk",
            created: 1,
            model,
            choices: [{ index: 0, delta: { role: "assistant", content: firstChunk }, finish_reason: null }]
          })}\n\n`
        );
        markFirstSent();

        void waitFinish.then(() => {
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-gated",
              object: "chat.completion.chunk",
              created: 1,
              model,
              choices: [{ index: 0, delta: { content: finalChunk }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-gated",
              object: "chat.completion.chunk",
              created: 1,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
        });
      });

      return {
        releaseFinish: () => finishStream(),
        firstChunkSent
      };
    },
    queueInstantTurn(chunks: string[]) {
      handlers.push((res, model) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        chunks.forEach((chunk, idx) => {
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-inst",
              object: "chat.completion.chunk",
              created: 1,
              model,
              choices: [
                {
                  index: 0,
                  delta: idx === 0 ? { role: "assistant", content: chunk } : { content: chunk },
                  finish_reason: null
                }
              ]
            })}\n\n`
          );
        });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-inst",
            object: "chat.completion.chunk",
            created: 1,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
    },
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

describe("Seam 2: 3-Zone Zivatron Workbench UI over Live ACP", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("renders 3-Zone Workbench over authenticated ACP, creates a Workspace, pulses Z-Bolt during streaming, and returns cleanly to idle", async () => {
    const mockNode = await startControlledOpenAINode();
    cleanups.push(() => mockNode.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-web-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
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
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "ui-secret-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();

    render(
      <WorkbenchApp
        acpWsUrl={`${server.wsUrl}/acp`}
        initialToken="ui-secret-token"
      />
    );

    // Wait for initial ACP state to load in 3-Zone Workbench
    await waitFor(() => {
      expect(screen.getByText("Zivatron Harness")).toBeInTheDocument();
      expect(screen.getByText("Live Hardware Rack")).toBeInTheDocument();
      expect(screen.getByText("Context & Loadout Matrix")).toBeInTheDocument();
      expect(screen.getAllByText(/DGX Spark · TensorRT-LLM/).length).toBeGreaterThanOrEqual(1);
    });

    // Verify right stacked dual-panel inspector collapses and expands
    const rightDrawer = screen.getByTestId("right-inspector-drawer");
    expect(rightDrawer).not.toHaveClass("collapsed");
    await user.click(screen.getByRole("button", { name: /Inspector/i }));
    expect(rightDrawer).toHaveClass("collapsed");
    await user.click(screen.getByRole("button", { name: /Inspector/i }));
    expect(rightDrawer).not.toHaveClass("collapsed");

    // Create a new Workspace in the Left Sidebar
    await user.click(screen.getByRole("button", { name: /\+ Workspace/i }));
    const wsInput = screen.getByPlaceholderText(/workspace-name/i);
    await user.type(wsInput, "acme-ops");
    await user.click(screen.getByRole("button", { name: /^Create$/i }));

    await waitFor(() => {
      expect(screen.getAllByText(/acme-ops/).length).toBeGreaterThanOrEqual(1);
    });

    // Gate the streaming LLM response so we can observe the Z-Bolt active electric pulse mid-flight
    const gate = mockNode.createGateForNextTurn("Scanning Q1 quotes... ", "Apex flagged at +9.5%.");

    const composer = screen.getByPlaceholderText(/Ask Zivatron/i);
    await user.type(composer, "Compare Q1 supplier quotes");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await gate.firstChunkSent;

    // Assert Z-Bolt brand mark and active assistant avatar animate with zbolt-working while streaming
    await waitFor(() => {
      expect(screen.getByTestId("brand-zbolt-mark")).toHaveClass("zbolt-working");
      expect(screen.getByTestId("assistant-zbolt-avatar")).toHaveClass("zbolt-working");
      expect(screen.getByText(/Scanning Q1 quotes/)).toBeInTheDocument();
    });

    // Release final chunk and verify Z-Bolt returns cleanly to idle
    gate.releaseFinish();

    await waitFor(() => {
      expect(screen.getByText(/Scanning Q1 quotes\.\.\. Apex flagged at \+9\.5%\./)).toBeInTheDocument();
      expect(screen.getByTestId("brand-zbolt-mark")).not.toHaveClass("zbolt-working");
      expect(screen.getByTestId("assistant-zbolt-avatar")).not.toHaveClass("zbolt-working");
    });
  });

  test("surfaces invalid-token ACP errors, restores persisted transcripts on reload, and branches from an earlier message without losing sibling branches", async () => {
    const mockNode = await startControlledOpenAINode();
    cleanups.push(() => mockNode.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-web-branch-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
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
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "valid-ui-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();

    // 1. Verify invalid token is rejected and surfaced cleanly in the UI
    const badRender = render(
      <WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="wrong-token" />
    );
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/ACP Connection Error/i);
    });
    badRender.unmount();

    // 2. Connect with valid token and run 2 turns
    mockNode.queueInstantTurn(["Base ", "RFQ ready."]);
    mockNode.queueInstantTurn(["Sent ", "to Apex."]);
    mockNode.queueInstantTurn(["Sent ", "to Northstar instead."]);

    const firstMount = render(
      <WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="valid-ui-token" />
    );

    await waitFor(() => {
      expect(screen.getAllByText(/DGX Spark · TensorRT-LLM/).length).toBeGreaterThanOrEqual(1);
    });

    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Draft base RFQ");
    await user.click(screen.getByRole("button", { name: /Send message/i }));
    await waitFor(() => {
      expect(screen.getByText("Base RFQ ready.")).toBeInTheDocument();
    });

    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Send to Apex");
    await user.click(screen.getByRole("button", { name: /Send message/i }));
    await waitFor(() => {
      expect(screen.getByText("Sent to Apex.")).toBeInTheDocument();
    });

    // 3. Simulate browser refresh: unmount and remount WorkbenchApp
    firstMount.unmount();

    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="valid-ui-token" />);

    // Select persisted session from Left Sidebar
    const sessionBtn = await screen.findByRole("button", { name: /Draft base RFQ/i });
    await user.click(sessionBtn);

    await waitFor(() => {
      expect(screen.getByText("Base RFQ ready.")).toBeInTheDocument();
      expect(screen.getByText("Sent to Apex.")).toBeInTheDocument();
    });

    // 4. Branch / rewind from Turn 1's assistant message ("Base RFQ ready.")
    const branchButtons = screen.getAllByRole("button", { name: /Branch from here/i });
    await user.click(branchButtons[0]);

    await waitFor(() => {
      expect(screen.getByText("Base RFQ ready.")).toBeInTheDocument();
      expect(screen.queryByText("Sent to Apex.")).not.toBeInTheDocument();
    });

    // Send alternate Turn 2 message on new child branch
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Send to Northstar instead");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(screen.getByText("Sent to Northstar instead.")).toBeInTheDocument();
      expect(screen.queryByText("Sent to Apex.")).not.toBeInTheDocument();
    });

    // 5. Switch back to original sibling branch to verify earlier history was preserved
    const switchBranchBtn = screen.getByRole("button", { name: /Branch 2\/2/i });
    await user.click(switchBranchBtn);

    await waitFor(() => {
      expect(screen.getByText("Sent to Apex.")).toBeInTheDocument();
      expect(screen.queryByText("Sent to Northstar instead.")).not.toBeInTheDocument();
    });
  });

  test("renders the Evolve sidebar digest and preserves newly created sessions in the sidebar and across reloads even when the target Hardware Node is offline", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-web-offline-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Point node at an unreachable localhost port to emulate an offline local AI server
    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "offline-node",
            name: "Offline Spark · TensorRT-LLM",
            shortName: "Offline Spark",
            endpoint: "http://127.0.0.1:59999/v1",
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large"
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "offline-test-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();
    const firstMount = render(
      <WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="offline-test-token" />
    );

    // Verify Evolve pill in Left Sidebar opens plain-English Skill Polishing & Modular Memory explainer
    const evolveBtn = await screen.findByRole("button", { name: /^Evolve/i });
    expect(evolveBtn).toBeInTheDocument();

    // Verify Evolve cloud bolts (sidebar + composer) use pure white (#FFFFFF) Z-Bolt path and Send button uses Z-Bolt Send Arrow SVG
    const cloudBolts = screen.getAllByTestId("evolve-cloud-zbolt");
    expect(cloudBolts.length).toBeGreaterThanOrEqual(2);
    for (const bolt of cloudBolts) {
      expect(bolt.getAttribute("fill")).toBe("#FFFFFF");
    }
    expect(screen.getByTestId("zbolt-send-icon")).toBeInTheDocument();

    // Verify Center Stage mounts the responsive 32:9 -> 1:1 WebGL2 Neural Storm Backdrop canvas WITHOUT a floating gear button next to the composer, and Backdrop controls live inside Settings
    const stormCanvas = screen.getByTestId("neural-storm-canvas");
    expect(stormCanvas.tagName.toLowerCase()).toBe("canvas");
    expect(screen.queryByRole("button", { name: /Storm controls/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Settings$/i }));
    expect(screen.getByRole("region", { name: /Backdrop controls/i })).toBeInTheDocument();

    await user.click(evolveBtn);
    expect(screen.getByText(/How Your Agent Evolves/i)).toBeInTheDocument();

    // Switch back to Chat and send a message while the Hardware Node is offline
    await user.click(screen.getByRole("button", { name: /Chat/i }));
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Test offline persistence");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    // Quality-Preserving Failover Pause modal opens even with 0 alternatives -> click Hold Session
    const pauseDialog = await screen.findByRole("dialog", { name: /Quality-Preserving Failover/i });
    expect(pauseDialog).toHaveTextContent(/Offline Spark/i);
    await user.click(screen.getByRole("button", { name: /Hold Session/i }));

    // New session immediately appears in the Left Sidebar with its auto-generated title
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Test offline persistence/i })
      ).toBeInTheDocument();
    });

    // Simulate browser reload (keep localStorage intact across remount) and verify session auto-restores
    firstMount.unmount();
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="offline-test-token" />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: /Test offline persistence/i })
      ).toBeInTheDocument();
      expect(screen.getAllByText("Test offline persistence").length).toBeGreaterThanOrEqual(2);
    });
  });
});
