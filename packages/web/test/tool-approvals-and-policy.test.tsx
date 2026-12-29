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

type ScriptedStep =
  | { type: "text"; chunks: string[] }
  | {
      type: "tool_calls";
      calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    };

async function startToolMockOpenAINode(steps: ScriptedStep[]): Promise<{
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
        const step = steps[idx] ?? { type: "text", chunks: ["Done."] };
        idx += 1;

        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunkId = `chatcmpl-ui-${idx}`;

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

describe("Seam 2: Tool Approval Policy Cards, YOLO Warning Banner & Inline Chat Approval Cards", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("switches Tool Approval Policy via Calm Studio Settings cards, shows persistent YOLO warning banner, supports per-Workspace overrides, and resolves inline chat approval cards (Deny & Always Allow)", async () => {
    const mockNode = await startToolMockOpenAINode([
      // Step 1: request file_write -> user will Deny
      {
        type: "tool_calls",
        calls: [
          {
            id: "ui_call_1",
            name: "file_write",
            arguments: { path: "blocked.txt", content: "should not exist" }
          }
        ]
      },
      // Step 2: request file_write -> user will click Always Allow (this Workspace)
      {
        type: "tool_calls",
        calls: [
          {
            id: "ui_call_2",
            name: "file_write",
            arguments: { path: "approved.txt", content: "written after click" }
          }
        ]
      },
      { type: "text", chunks: ["Approved write finished cleanly."] }
    ]);
    cleanups.push(() => mockNode.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-ui-policy-"));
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
      accessToken: "ui-policy-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();
    render(
      <WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="ui-policy-token" />
    );

    await waitFor(() => {
      expect(screen.getByText("Zivatron Harness")).toBeInTheDocument();
    });

    // 1. No YOLO warning banner initially under default Balanced policy
    expect(screen.queryByTestId("yolo-warning-banner")).not.toBeInTheDocument();

    // 2. Open Settings and verify Safe / Balanced / YOLO Calm Studio policy cards + Advanced ACP section
    await user.click(screen.getByRole("button", { name: /^Settings$/i }));
    await waitFor(() => {
      expect(screen.getByText("Global Tool Approval Policy")).toBeInTheDocument();
      expect(screen.getByText("Advanced · Remote Agent Host Connection")).toBeInTheDocument();
    });

    // Select YOLO globally -> persistent top YOLO warning banner appears
    await user.click(screen.getByTestId("policy-card-yolo"));
    await waitFor(() => {
      expect(screen.getByTestId("yolo-warning-banner")).toBeInTheDocument();
      expect(screen.getByTestId("yolo-warning-banner")).toHaveTextContent(/YOLO Mode Active/i);
    });

    // Apply per-Workspace override (Balanced) for default workspace -> YOLO banner disappears for this workspace
    const wsOverrideSelect = screen.getByLabelText(/Workspace Tool Policy Override/i);
    await user.selectOptions(wsOverrideSelect, "balanced");
    await waitFor(() => {
      expect(screen.queryByTestId("yolo-warning-banner")).not.toBeInTheDocument();
    });

    // Clear workspace override back to inherit global YOLO -> banner reappears, then click Switch to Balanced on banner
    await user.selectOptions(wsOverrideSelect, "inherit");
    await waitFor(() => {
      expect(screen.getByTestId("yolo-warning-banner")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Switch to Balanced/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("yolo-warning-banner")).not.toBeInTheDocument();
    });

    // 3. Return to Chat and send a prompt that triggers two tool approval cards
    await user.click(screen.getByRole("button", { name: /^Chat/i }));
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Write files with approval");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    // First approval card appears for blocked.txt -> click Deny
    await waitFor(() => {
      expect(screen.getByTestId("tool-approval-card")).toBeInTheDocument();
      expect(screen.getByTestId("tool-approval-card")).toHaveTextContent(/file_write/);
      expect(screen.getByTestId("tool-approval-card")).toHaveTextContent(/blocked\.txt/);
    });
    await user.click(screen.getByRole("button", { name: /^Deny$/i }));

    // Second approval card appears for approved.txt -> click Always Allow (this Workspace)
    await waitFor(() => {
      expect(screen.getByTestId("tool-approval-card")).toHaveTextContent(/approved\.txt/);
    });
    await user.click(screen.getByRole("button", { name: /Always Allow \(this Workspace\)/i }));

    // Turn finishes cleanly; blocked.txt was NOT created, approved.txt WAS created
    await waitFor(() => {
      expect(screen.getByText("Approved write finished cleanly.")).toBeInTheDocument();
      expect(screen.getByTestId("turn-tool-activity")).toHaveTextContent(/Tool activity \(2 calls\)/i);
      expect(screen.getByTestId("context-budget-label")).toHaveTextContent(/128k tok/i);
    });
    const fillStyle = screen.getByTestId("context-budget-fill").getAttribute("style") ?? "";
    const widthMatch = /width:\s*([\d.]+)%/.exec(fillStyle);
    expect(widthMatch).not.toBeNull();
    expect(Number(widthMatch![1])).toBeLessThan(5);
    const wsPath = path.join(homeDir, "workspaces", "default");
    expect(fs.existsSync(path.join(wsPath, "blocked.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(wsPath, "approved.txt"), "utf8")).toBe("written after click");
  }, 15000);
});
