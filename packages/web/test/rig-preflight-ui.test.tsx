import { afterEach, describe, expect, test } from "vitest";
import React from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { sendTelemetryOnce, startAgentHostServer } from "@zivatron/server";
import { WorkbenchApp } from "../src/App.tsx";

describe("Ticket 20 Seam 2 — Settings → Fleet Health Rig Preflight Diagnostic UI", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("renders Fleet Health Rig Preflight card in Settings, probes live Hardware Nodes on click, and shows per-node /v1/models, streaming usage KV cache, Prometheus /metrics, STT transcription, and Node Telemetry Agent details", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-preflight-ui-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    // DGX Spark (:8080 style TensorRT-LLM)
    const dgxServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      req.resume();
      req.on("end", () => {
        if (req.method === "GET" && url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [{ id: "qwen3-72b-nvfp4" }] }));
          return;
        }
        if (req.method === "POST" && url === "/v1/chat/completions") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "dgx-ui-1",
              choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        if (req.method === "GET" && url === "/metrics") {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("trtllm_kv_cache_hit_rate 0.91\n");
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => dgxServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => dgxServer.close(() => resolve())));
    const dgxPort = (dgxServer.address() as AddressInfo).port;

    // LM Studio (127.0.0.1:1234 style)
    const lmsServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      req.resume();
      req.on("end", () => {
        if (req.method === "GET" && url === "/api/v0/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              object: "list",
              data: [
                { id: "qwen3-14b-instruct", state: "loaded", type: "llm" },
                { id: "deepseek-r1-70b-cold", state: "not-loaded", type: "llm" }
              ]
            })
          );
          return;
        }
        if (req.method === "POST" && url === "/v1/chat/completions") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "lms-ui-1",
              choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 20,
                completion_tokens: 1,
                total_tokens: 21,
                prompt_tokens_details: { cached_tokens: 15 }
              }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => lmsServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => lmsServer.close(() => resolve())));
    const lmsPort = (lmsServer.address() as AddressInfo).port;

    // Whisper STT server
    const sttServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      req.resume();
      req.on("end", () => {
        if (req.method === "GET" && url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "faster-whisper-medium", loaded: true }] }));
          return;
        }
        if (req.method === "POST" && url === "/v1/audio/transcriptions") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ text: "" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => sttServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => sttServer.close(() => resolve())));
    const sttPort = (sttServer.address() as AddressInfo).port;

    fs.writeFileSync(
      path.join(homeDir, "config.json"),
      JSON.stringify(
        {
          hostName: "zivatron-agent-host",
          toolApprovalPolicy: "balanced",
          cloudConfirmationGate: "once_per_session",
          defaultNodeId: "dgx-spark",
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
              id: "dgx-spark",
              name: "DGX Spark · TensorRT-LLM",
              shortName: "DGX Spark",
              endpoint: `http://127.0.0.1:${dgxPort}/v1`,
              capabilities: ["llm"],
              defaultModel: "qwen3-72b-nvfp4",
              loadedModels: ["qwen3-72b-nvfp4"],
              contextWindow: 131072,
              maxSlots: 4,
              tier: "large",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "workstation-lmstudio",
              name: "Workstation · LM Studio",
              shortName: "LM Studio",
              endpoint: `http://127.0.0.1:${lmsPort}/v1`,
              capabilities: ["llm"],
              defaultModel: "qwen3-14b-instruct",
              loadedModels: ["qwen3-14b-instruct"],
              contextWindow: 65536,
              maxSlots: 2,
              tier: "medium",
              isCloud: false,
              selectableAsPrimary: true
            },
            {
              id: "whisper-local",
              name: "Local Whisper STT",
              shortName: "Whisper",
              endpoint: `http://127.0.0.1:${sttPort}/v1`,
              capabilities: ["stt"],
              defaultModel: "faster-whisper-medium",
              loadedModels: ["faster-whisper-medium"],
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

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "ui-preflight-token",
      port: 0,
      pollOnStartup: false
    });
    cleanups.push(() => server.close());

    await sendTelemetryOnce({
      serverUrl: server.httpUrl,
      token: "ui-preflight-token",
      nodeId: "dgx-spark"
    });

    const user = userEvent.setup({ delay: null });
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="ui-preflight-token" />);

    const settingsBtn = await screen.findByRole("button", { name: /^Settings$/i });
    await user.click(settingsBtn);

    const card = await screen.findByTestId("fleet-health-preflight-card");
    expect(card).toHaveTextContent(/Fleet Health/i);

    const runBtn = within(card).getByRole("button", { name: /Run Rig Preflight/i });
    await user.click(runBtn);

    await waitFor(() => {
      expect(within(card).getByTestId("preflight-overall-badge")).toHaveTextContent(
        /Ready with Fallbacks|All Checks Passed/i
      );
    });

    // Per-node diagnostics rendered
    const dgxRow = within(card).getByTestId("preflight-node-dgx-spark");
    expect(dgxRow).toHaveTextContent(/qwen3-72b-nvfp4/);
    expect(dgxRow).toHaveTextContent(/trtllm_kv_cache_hit_rate/);
    expect(dgxRow).toHaveTextContent(/Node Telemetry Agent connected/i);

    const lmsRow = within(card).getByTestId("preflight-node-workstation-lmstudio");
    expect(lmsRow).toHaveTextContent(/LM Studio \/api\/v0\/models/);
    expect(lmsRow).toHaveTextContent(/qwen3-14b-instruct/);
    expect(lmsRow).not.toHaveTextContent(/deepseek-r1-70b-cold/);
    expect(lmsRow).toHaveTextContent(/usage\.prompt_tokens_details\.cached_tokens/);
    expect(lmsRow).toHaveTextContent(/zivatron-telemetry-agent/);

    const sttRow = within(card).getByTestId("preflight-node-whisper-local");
    expect(sttRow).toHaveTextContent(/STT \/v1\/audio\/transcriptions verified/i);
  });
});
