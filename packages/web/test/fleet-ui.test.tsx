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

async function startMockUiNode(options: {
  models: Array<{ id: string; state?: string; loaded?: boolean }>;
  replyText: string;
  cachedTokens?: number;
}) {
  let requestCount = 0;
  const srv = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: options.models.map((m) => ({ object: "model", ...m }))
        })
      );
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      requestCount += 1;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "c-ui",
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model,
            choices: [{ index: 0, delta: { role: "assistant", content: options.replyText }, finish_reason: null }]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: "c-ui",
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 25,
              total_tokens: 125,
              prompt_tokens_details: { cached_tokens: options.cachedTokens ?? 75 }
            }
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
    port,
    getRequestCount: () => requestCount,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve()))
  };
}

describe("Seam 2: Fleet Nodes View, Live Environment Monitor, Privacy Locks & Failover Modals", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("renders live top-left fleet status subtitle (never ACP Connected), Layer-1 + Layer-2 Environment Monitor gauges & low-disk warning, and supports probing & auto-detecting nodes in Nodes view", async () => {
    const localNode = await startMockUiNode({
      models: [
        { id: "qwen3-14b-instruct", state: "loaded" },
        { id: "cold-model-on-disk", state: "not-loaded" }
      ],
      replyText: "Live telemetry check complete.",
      cachedTokens: 80
    });
    cleanups.push(() => localNode.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-web-fleet-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "workstation-1",
            name: "Workstation · LM Studio",
            shortName: "Workstation",
            endpoint: localNode.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-14b-instruct",
            loadedModels: ["qwen3-14b-instruct"],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false
          }
        ]
      }),
      "utf8"
    );

    let fakeNow = 1_700_000_000_000;
    const server = await startAgentHostServer({
      homeDir,
      accessToken: "ui-fleet-token",
      port: 0,
      clock: {
        now: () => {
          fakeNow += 200;
          return fakeNow;
        },
        sleep: async (ms: number) => {
          fakeNow += ms;
        }
      },
      getDiskStats: () => ({ freeGb: 14.2, totalGb: 512 })
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="ui-fleet-token" />);

    // 1. Live top-left fleet status subtitle never shows static "ACP Connected"
    const statusSub = await screen.findByTestId("brand-fleet-status");
    await waitFor(() => {
      expect(statusSub.textContent).not.toMatch(/ACP Connected/i);
      expect(statusSub.textContent).toMatch(/Ready · Workstation Warm|Ready · 1 Local/i);
    });

    // 2. Agent Host disk gauge with low-disk warning is visible in Environment Monitor
    const rack = screen.getByTestId("environment-monitor-rack");
    expect(within(rack).getByText(/14\.2\s*\/\s*512 GB/i)).toBeInTheDocument();
    expect(within(rack).getByText(/Low Disk/i)).toBeInTheDocument();

    // 3. Send a turn and verify Layer-1 metrics (tok/s, TTFT, KV cache %) stream into Environment Monitor
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Run telemetry turn");
    await user.click(screen.getByRole("button", { name: /Send message/i }));
    await waitFor(() => {
      expect(screen.getByText("Live telemetry check complete.")).toBeInTheDocument();
      expect(within(rack).getByText(/KV 80%/i)).toBeInTheDocument();
      expect(within(rack).getByText(/tok\/s/i)).toBeInTheDocument();
    });

    // 4. Post Layer-2 Node Telemetry Agent metrics via HTTP POST /telemetry -> gauges appear live in rack
    const postRes = await fetch(`${server.httpUrl}/telemetry`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer ui-fleet-token"
      },
      body: JSON.stringify({
        nodeId: "workstation-1",
        gpuPct: 82,
        vramUsedGb: 19.5,
        vramTotalGb: 24,
        ramUsedGb: 28,
        ramTotalGb: 64,
        diskFreeGb: 310,
        diskTotalGb: 1000,
        tempC: 71,
        powerWatts: 260
      })
    });
    expect(postRes.status).toBe(200);

    await waitFor(() => {
      expect(within(rack).getByText(/82%/)).toBeInTheDocument();
      expect(within(rack).getByText(/19\.5\s*\/\s*24 GB/i)).toBeInTheDocument();
      expect(within(rack).getByText(/71°C/)).toBeInTheDocument();
      expect(within(rack).getByText(/260W/)).toBeInTheDocument();
    });

    // 5. Switch to Nodes view, auto-detect /v1/models (loaded-only), and save a new node
    await user.click(screen.getByRole("button", { name: /^Nodes/i }));
    const endpointInput = screen.getByLabelText(/Endpoint URL/i);
    await user.clear(endpointInput);
    await user.type(endpointInput, localNode.baseUrl);
    await user.click(screen.getByRole("button", { name: /Auto-Detect \/v1\/models/i }));

    await waitFor(() => {
      expect(screen.getByText(/Detected 1 loaded model/i)).toBeInTheDocument();
      expect(screen.queryByText(/cold-model-on-disk/i)).not.toBeInTheDocument();
    });

    await user.type(screen.getByLabelText(/Node Name/i), "Second Local Box");
    await user.click(screen.getByRole("button", { name: /Save Hardware Node/i }));

    await waitFor(() => {
      expect(screen.getAllByText(/Second Local Box/i).length).toBeGreaterThanOrEqual(1);
    });

    // 6. Verify "ocr" capability and Gemini + ElevenLabs cloud presets are present in NodesView
    expect(screen.getByLabelText(/^ocr$/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /\+ Configure Cloud Connector/i }));
    expect(screen.getByRole("button", { name: /\+ Gemini/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /\+ ElevenLabs/i })).toBeInTheDocument();

    // 7. Verify top-bar node dropdown does not misleadingly prefix manual options with "Auto-Seed ·"
    await user.click(screen.getByRole("button", { name: /^Chat/i }));
    const nodeSelect = screen.getByLabelText(/Target Hardware Node/i);
    expect(nodeSelect.textContent).not.toMatch(/Auto-Seed/i);
  });

  test("toggles Local-Only lock in Settings (marking cloud nodes Locked (Local-Only) and hard-blocking calls), enforces Cloud Confirmation modal, and opens Failover Pause modal rather than silently downgrading", async () => {
    const smallLocal = await startMockUiNode({
      models: [{ id: "qwen3-4b" }],
      replyText: "Approved small fallback reply."
    });
    const cloudMock = await startMockUiNode({
      models: [{ id: "gpt-4o" }],
      replyText: "Approved cloud reply."
    });
    cleanups.push(() => smallLocal.close(), () => cloudMock.close());

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-web-modals-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    fs.writeFileSync(
      path.join(homeDir, "nodes.json"),
      JSON.stringify({
        nodes: [
          {
            id: "large-offline",
            name: "DGX Spark (Offline)",
            shortName: "DGX Spark",
            endpoint: "http://127.0.0.1:59998/v1",
            capabilities: ["llm"],
            defaultModel: "qwen3-72b-fp8",
            loadedModels: ["qwen3-72b-fp8"],
            contextWindow: 131072,
            maxSlots: 2,
            tier: "large",
            isCloud: false
          },
          {
            id: "small-local",
            name: "Mini PC · 4B",
            shortName: "Mini PC",
            endpoint: smallLocal.baseUrl,
            capabilities: ["llm"],
            defaultModel: "qwen3-4b",
            loadedModels: ["qwen3-4b"],
            contextWindow: 32768,
            maxSlots: 2,
            tier: "small",
            isCloud: false
          },
          {
            id: "openai-cloud",
            name: "OpenAI Cloud",
            shortName: "OpenAI",
            endpoint: cloudMock.baseUrl,
            capabilities: ["llm"],
            defaultModel: "gpt-4o",
            loadedModels: ["gpt-4o"],
            contextWindow: 128000,
            maxSlots: 4,
            tier: "large",
            isCloud: true,
            apiKey: "sk-ui-test"
          }
        ]
      }),
      "utf8"
    );

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "ui-modal-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="ui-modal-token" />);

    await waitFor(() => {
      expect(screen.getByTestId("environment-monitor-rack")).toBeInTheDocument();
    });

    // 1. Toggle Workspace Local-Only ON in Calm Studio Settings -> Cloud node marked Locked (Local-Only) in Environment Monitor
    await user.click(screen.getByRole("button", { name: /^Settings$/i }));
    const localOnlyToggle = screen.getByRole("switch", { name: /Local-Only/i });
    await user.click(localOnlyToggle);

    const rack = screen.getByTestId("environment-monitor-rack");
    await waitFor(() => {
      expect(within(rack).getByText(/Locked \(Local-Only\)/i)).toBeInTheDocument();
    });

    // 2. Toggle Local-Only OFF and send a message to OpenAI Cloud -> Cloud Confirmation Modal opens
    await user.click(localOnlyToggle);
    await waitFor(() => {
      expect(within(rack).queryByText(/Locked \(Local-Only\)/i)).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /^Chat/i }));
    await user.selectOptions(screen.getByLabelText(/Target Hardware Node/i), "openai-cloud");
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Ask cloud with confirmation");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    const cloudModal = await screen.findByRole("dialog", { name: /Cloud Confirmation/i });
    expect(within(cloudModal).getByText(/OpenAI Cloud/i)).toBeInTheDocument();
    expect(cloudMock.getRequestCount()).toBe(0);

    await user.click(within(cloudModal).getByRole("button", { name: /Approve Cloud Call/i }));
    await waitFor(() => {
      expect(screen.getByText("Approved cloud reply.")).toBeInTheDocument();
    });

    // 3. Target offline large node when only small local is available -> Failover Pause Modal opens instead of silent downgrade
    await user.click(screen.getByRole("button", { name: /\+ New Chat/i }));
    await user.selectOptions(screen.getByLabelText(/Target Hardware Node/i), "large-offline");
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Heavy task on offline large node");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    const failoverModal = await screen.findByRole("dialog", { name: /Quality-Preserving Failover/i });
    expect(within(failoverModal).getByRole("button", { name: /Wait \/ Retry/i })).toBeInTheDocument();
    expect(within(failoverModal).getByRole("button", { name: /Hold Session/i })).toBeInTheDocument();
    expect(smallLocal.getRequestCount()).toBe(0);

    // Approve Mini PC alternative model
    await user.click(within(failoverModal).getByRole("button", { name: /Approve.*Mini PC/i }));
    await waitFor(() => {
      expect(screen.getByText("Approved small fallback reply.")).toBeInTheDocument();
    });
  });

  test("supports vision capability checkbox, Enter-to-probe full URLs, live Refresh Loaded Models sync across Nodes & Hardware Rack, and chatting after deleting the initial default node", async () => {
    let loadedModel = "Qwen3.8-Flash-Next";
    const liveSrv = http.createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/api/v0/models" || req.url === "/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: loadedModel, object: "model", owned_by: "tensorfold" }]
          })
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: string };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "c1",
              object: "chat.completion.chunk",
              created: 1,
              model: parsed.model,
              choices: [{ index: 0, delta: { role: "assistant", content: `Live reply from ${parsed.model}` }, finish_reason: null }]
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: "c1",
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
    await new Promise<void>((resolve) => liveSrv.listen(0, "127.0.0.1", () => resolve()));
    const livePort = (liveSrv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => liveSrv.close(() => resolve())));

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "zivatron-rig-ui-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));

    const server = await startAgentHostServer({
      homeDir,
      accessToken: "rig-ui-token",
      port: 0
    });
    cleanups.push(() => server.close());

    const user = userEvent.setup();
    render(<WorkbenchApp acpWsUrl={`${server.wsUrl}/acp`} initialToken="rig-ui-token" />);

    await waitFor(() => {
      expect(screen.getByTestId("environment-monitor-rack")).toBeInTheDocument();
    });

    // Open Nodes view
    await user.click(screen.getByRole("button", { name: /^Nodes/i }));

    // 1. Vision capability checkbox is present
    expect(screen.getByRole("checkbox", { name: /^vision$/i })).toBeInTheDocument();

    // 2. Paste full URL into Probe hosts input and press Enter -> discovers TensorFold endpoint!
    const probeInput = screen.getByLabelText(/Probe hosts/i);
    await user.clear(probeInput);
    await user.type(probeInput, `http://127.0.0.1:${livePort}/v1{Enter}`);

    await waitFor(() => {
      expect(screen.getByText(/Qwen3\.8-Flash-Next/)).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Use Endpoint/i }));
    await user.click(screen.getByRole("checkbox", { name: /^vision$/i }));
    await user.click(screen.getByRole("button", { name: /Save Hardware Node/i }));

    // 3. Remove BOTH default placeholder nodes (`local-primary` and `workstation-lmstudio`)
    const removeBtns = await screen.findAllByRole("button", { name: /^Remove$/i });
    // Remove first two default nodes, keeping our newly saved live node
    await user.click(removeBtns[0]);
    const remainingRemoveBtns = await screen.findAllByRole("button", { name: /^Remove$/i });
    if (remainingRemoveBtns.length > 1) {
      await user.click(remainingRemoveBtns[0]);
    }

    // 4. Simulate model swap on server -> click Refresh Loaded Models -> updates BOTH Nodes list and Live Hardware Rack!
    loadedModel = "qwen/qwen4-35b-a3b";
    await user.click(screen.getByRole("button", { name: /Refresh Loaded Models/i }));

    const rack = screen.getByTestId("environment-monitor-rack");
    await waitFor(() => {
      expect(within(rack).getByText(/qwen\/qwen4-35b-a3b/)).toBeInTheDocument();
    });

    // 5. Switch to Chat and send message -> succeeds without "Configured Hardware Node not found: local-primary"!
    await user.click(screen.getByRole("button", { name: /^Chat/i }));
    await user.type(screen.getByPlaceholderText(/Ask Zivatron/i), "Hi after deleting defaults");
    await user.click(screen.getByRole("button", { name: /Send message/i }));

    await waitFor(() => {
      expect(screen.getByText("Live reply from qwen/qwen4-35b-a3b")).toBeInTheDocument();
    });
  });
});
