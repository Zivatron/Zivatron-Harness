import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startAgentHostServer } from "../src/index.js";

interface CapturedChatRequest {
  model: string;
  stream?: boolean;
  messages: Array<{
    role: string;
    content: unknown;
    tool_call_id?: string;
    tool_calls?: Array<{
      id: string;
      type: string;
      function: { name: string; arguments: string };
    }>;
  }>;
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function openWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", (err) => reject(err));
  });
}

function sendJsonRpc<T = unknown>(
  ws: WebSocket,
  method: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  const id = `${method}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise<T>((resolve, reject) => {
    const onClose = () => {
      ws.off("message", onMessage);
      reject(new Error("WebSocket closed before RPC response"));
    };
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id === id) {
        ws.off("message", onMessage);
        ws.off("close", onClose);
        if (msg.error) {
          const err = new Error(msg.error.message ?? JSON.stringify(msg.error)) as Error & {
            code?: number;
            data?: unknown;
          };
          err.code = msg.error.code;
          err.data = msg.error.data;
          reject(err);
        } else {
          resolve(msg.result as T);
        }
      }
    };
    ws.on("message", onMessage);
    ws.once("close", onClose);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

function writeSseText(res: http.ServerResponse, model: string, text: string): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-evolve",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}\n\n`
  );
  res.write(
    `data: ${JSON.stringify({
      id: "cmpl-evolve",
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
      id: "cmpl-json",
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

async function startMockNode(
  models: string[],
  handler: (req: CapturedChatRequest, idx: number, res: http.ServerResponse) => void
): Promise<{
  baseUrl: string;
  requests: CapturedChatRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedChatRequest[] = [];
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
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedChatRequest;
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

function extractSystemPromptText(req: CapturedChatRequest): string {
  const sys = req.messages.find((m) => m.role === "system");
  if (!sys) return "";
  return typeof sys.content === "string" ? sys.content : JSON.stringify(sys.content);
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 5000
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("Seam 1: Ticket 17 — User-Invoked Evolve Sub-Agents, Diff Preview & Warm Watcher", () => {
  test("seeds inspectable memory-writer & skill-polisher skills, never auto-writes silently, drafts on smaller local node without mutating main KV prefix, and supports Cancel vs Save with SQLite evolution history", async () => {
    const homeDir = createTempDir("zivatron-evolve-home-");
    cleanups.push(async () => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Heavy orchestrator node (large)
    const heavyNode = await startMockNode(["heavy-70b"], (_req, idx, res) => {
      writeSseText(
        res,
        "heavy-70b",
        idx === 0
          ? "We fixed the invoice export by passing --utf8-bom to the CSV exporter so Excel opens accents cleanly."
          : "Confirmed, continuing the main chat smoothly."
      );
    });
    cleanups.push(() => heavyNode.close());

    // Smaller local node (small) for background Evolve sub-agent
    const smallNode = await startMockNode(["local-8b"], (req, _idx, res) => {
      const sysPrompt = extractSystemPromptText(req);
      // Verify the background Evolve sub-agent loads the built-in ZivatronMemoryWriter / ZivatronSkillWriter skill
      const isSkillPolisher = sysPrompt.includes("ZivatronSkillWriter");
      if (isSkillPolisher) {
        writeJsonCompletion(
          res,
          "local-8b",
          JSON.stringify({
            name: "csv-invoice-export",
            description: "Export UTF-8 BOM CSV invoices cleanly for Excel",
            tags: ["invoicing", "csv"],
            body: "# CSV Invoice Export\n\nAlways pass `--utf8-bom` so Excel preserves accented characters.\n"
          })
        );
      } else {
        writeJsonCompletion(
          res,
          "local-8b",
          JSON.stringify({
            name: "invoicing-rules",
            description: "Client invoicing and CSV export rules",
            tags: ["invoicing", "excel"],
            body: "## CSV Export\n- Always pass `--utf8-bom` when exporting invoices for Excel.\n"
          })
        );
      }
    });
    cleanups.push(() => smallNode.close());

    // Cloud node that MUST NOT be chosen in a Local-Only workspace
    const cloudNode = await startMockNode(["cloud-fast"], (_req, _idx, res) => {
      writeJsonCompletion(res, "cloud-fast", "{}");
    });
    cleanups.push(() => cloudNode.close());

    const server = await startAgentHostServer({
      host: "127.0.0.1",
      port: 0,
      homeDir,
      accessToken: "evolve-test-token"
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=evolve-test-token`);
    cleanups.push(async () => {
      ws.close();
    });

    // Register nodes: heavy (large), small (local small), cloud (cloud small)
    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "heavy-node",
      name: "DGX Heavy",
      shortName: "DGX",
      endpoint: heavyNode.baseUrl,
      capabilities: ["llm"],
      defaultModel: "heavy-70b",
      loadedModels: ["heavy-70b"],
      contextWindow: 32768,
      maxSlots: 2,
      tier: "large",
      isCloud: false
    });
    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "small-local",
      name: "Workstation 8B",
      shortName: "WS-8B",
      endpoint: smallNode.baseUrl,
      capabilities: ["llm"],
      defaultModel: "local-8b",
      loadedModels: ["local-8b"],
      contextWindow: 16384,
      maxSlots: 2,
      tier: "small",
      isCloud: false
    });
    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "cloud-node",
      name: "Cloud Fast",
      shortName: "Cloud",
      endpoint: cloudNode.baseUrl,
      capabilities: ["llm"],
      defaultModel: "cloud-fast",
      loadedModels: ["cloud-fast"],
      contextWindow: 32768,
      maxSlots: 4,
      tier: "small",
      isCloud: true
    });

    // Mark default workspace Local-Only and disable JEV router auto-seed for deterministic pinning
    await sendJsonRpc(ws, "_zivatron/workspace/update", {
      id: "default",
      localOnly: true
    });

    // 1. Verify built-in inspectable memory-writer and skill-polisher skills exist in catalog
    const catalogBefore = await sendJsonRpc<{
      skills: Array<{ name: string; filePath: string; body: string }>;
      memories: Array<{ name: string }>;
    }>(ws, "_zivatron/catalog/list", { workspaceId: "default" });

    const memWriter = catalogBefore.skills.find((s) => s.name === "ZivatronMemoryWriter");
    const skillPolisher = catalogBefore.skills.find((s) => s.name === "ZivatronSkillWriter");
    expect(memWriter).toBeDefined();
    expect(skillPolisher).toBeDefined();
    expect(fs.existsSync(memWriter!.filePath)).toBe(true);
    expect(fs.existsSync(skillPolisher!.filePath)).toBe(true);
    expect(memWriter!.body).toMatch(/\.env|keychain/i);
    expect(skillPolisher!.body).toMatch(/\.env|keychain/i);
    expect(catalogBefore.memories).toHaveLength(0);

    // 2. Run a normal turn on the heavy node — zero silent auto-writes to memories/ or skills/
    const created = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "heavy-node",
      modelId: "heavy-70b",
      seedMode: "manual"
    });
    const sessionId = created.session.id;

    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "How did we fix the CSV invoice export?",
      seedMode: "manual",
      nodeId: "heavy-node",
      modelId: "heavy-70b"
    });

    const catalogAfterTurn = await sendJsonRpc<{
      memories: Array<{ name: string }>;
      skills: Array<{ name: string }>;
    }>(ws, "_zivatron/catalog/list", { workspaceId: "default" });
    expect(catalogAfterTurn.memories).toHaveLength(0);
    expect(catalogAfterTurn.skills.map((s) => s.name).sort()).toEqual([
      "ZivatronMemoryWriter",
      "ZivatronSkillWriter"
    ]);

    const firstTurnSystemPrompt = extractSystemPromptText(heavyNode.requests[0]);

    // 3. User invokes Evolve Capture (memory) -> spawns background sub-agent on smaller local node
    const captureStart = await sendJsonRpc<{
      draft: { id: string; status: string };
    }>(ws, "_zivatron/evolve/capture", {
      sessionId,
      kind: "memory",
      scope: "workspace"
    });
    expect(captureStart.draft.id).toBeTruthy();

    // Wait for background Evolve sub-agent draft to become ready
    const readyDraft = await waitFor(async () => {
      const res = await sendJsonRpc<{
        draft: {
          id: string;
          status: string;
          nodeId: string;
          modelId: string;
          skillUsed: string;
          scope: string;
          name: string;
          description: string;
          body: string;
          unifiedDiff: string;
        };
      }>(ws, "_zivatron/evolve/draft/get", { draftId: captureStart.draft.id });
      return res.draft.status === "ready" ? res.draft : null;
    });

    expect(readyDraft.nodeId).toBe("small-local");
    expect(readyDraft.modelId).toBe("local-8b");
    expect(readyDraft.skillUsed).toBe("ZivatronMemoryWriter");
    expect(readyDraft.scope).toBe("workspace");
    expect(readyDraft.name).toBe("invoicing-rules");
    expect(readyDraft.unifiedDiff).toContain("+++");
    expect(readyDraft.unifiedDiff).toContain("--utf8-bom");
    // Cloud node was never touched in Local-Only workspace
    expect(cloudNode.requests).toHaveLength(0);
    // Built-in ZivatronMemoryWriter skill was loaded into the background Evolve sub-agent prompt
    expect(smallNode.requests.length).toBeGreaterThanOrEqual(1);
    expect(extractSystemPromptText(smallNode.requests[0])).toContain("ZivatronMemoryWriter");
    // Zero disk writes before user clicks Save
    const catalogBeforeSave = await sendJsonRpc<{
      memories: Array<{ name: string }>;
    }>(ws, "_zivatron/catalog/list", { workspaceId: "default" });
    expect(catalogBeforeSave.memories).toHaveLength(0);

    // 4. Main chat continues while/after Evolve runs -> frozen system prompt prefix is 100% byte-identical
    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Great, keep going with our main session.",
      seedMode: "manual",
      nodeId: "heavy-node",
      modelId: "heavy-70b"
    });
    expect(extractSystemPromptText(heavyNode.requests[1])).toBe(firstTurnSystemPrompt);

    // 5. Cancel writes nothing to disk
    await sendJsonRpc(ws, "_zivatron/evolve/draft/cancel", { draftId: readyDraft.id });
    const catalogAfterCancel = await sendJsonRpc<{
      memories: Array<{ name: string }>;
    }>(ws, "_zivatron/catalog/list", { workspaceId: "default" });
    expect(catalogAfterCancel.memories).toHaveLength(0);

    // 6. Invoke again and Save -> writes Markdown file, refreshes catalog immediately, persists SQLite evolution history
    const capture2 = await sendJsonRpc<{ draft: { id: string } }>(
      ws,
      "_zivatron/evolve/capture",
      {
        sessionId,
        kind: "memory",
        scope: "workspace"
      }
    );
    const readyDraft2 = await waitFor(async () => {
      const res = await sendJsonRpc<{
        draft: {
          id: string;
          status: string;
          name: string;
          description: string;
          tags: string[];
          body: string;
          scope: "global" | "workspace";
        };
      }>(ws, "_zivatron/evolve/draft/get", { draftId: capture2.draft.id });
      return res.draft.status === "ready" ? res.draft : null;
    });

    const saveRes = await sendJsonRpc<{
      savedItems: Array<{ name: string; scope: string; filePath: string }>;
      catalog: { memories: Array<{ name: string; scope: string }> };
      evolutions: Array<{
        id: string;
        sessionId: string | null;
        kind: string;
        name: string;
        scope: string;
        action: string;
        createdAt: number;
      }>;
    }>(ws, "_zivatron/evolve/draft/save", {
      draftId: readyDraft2.id,
      scope: "workspace",
      name: readyDraft2.name,
      description: readyDraft2.description,
      tags: readyDraft2.tags,
      body: readyDraft2.body
    });

    expect(saveRes.savedItems).toHaveLength(1);
    expect(fs.existsSync(saveRes.savedItems[0].filePath)).toBe(true);
    expect(saveRes.catalog.memories.some((m) => m.name === "invoicing-rules" && m.scope === "workspace")).toBe(true);

    // Verify SQLite evolution timestamp persisted and queryable via ACP
    const evoList = await sendJsonRpc<{
      evolutions: Array<{
        sessionId: string | null;
        kind: string;
        name: string;
        scope: string;
        action: string;
        createdAt: number;
      }>;
    }>(ws, "_zivatron/evolve/evolutions", {});
    expect(evoList.evolutions.length).toBeGreaterThanOrEqual(1);
    expect(evoList.evolutions[0]).toMatchObject({
      sessionId,
      kind: "memory",
      name: "invoicing-rules",
      scope: "workspace",
      action: "create"
    });
    expect(typeof evoList.evolutions[0].createdAt).toBe("number");
    expect(evoList.evolutions[0].createdAt).toBeGreaterThan(0);
  });

  test("flags soft ~1,500-2,000-word budget warnings with split/prune proposals (no silent truncation), sanitizes raw secrets to .env/keychain refs, and warns on user-edited secrets at save time", async () => {
    const homeDir = createTempDir("zivatron-evolve-budget-secrets-");
    cleanups.push(async () => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Build an oversized >1,700-word draft with two clear sections + raw secrets embedded
    const repeatedBilling = Array.from(
      { length: 900 },
      (_, i) => `billingRule${i}`
    ).join(" ");
    const repeatedShipping = Array.from(
      { length: 900 },
      (_, i) => `shippingRule${i}`
    ).join(" ");
    const oversizedBodyWithSecrets = [
      "## Billing Policies",
      `Use Stripe key sk-live-9876543210abcdef123456 and STRIPE_SECRET=supersecretvalue99.`,
      repeatedBilling,
      "",
      "## Shipping Policies",
      `Use GitHub token ghp_abcdefghijklmnopqrstuvwxyz123456 for release manifests.`,
      repeatedShipping
    ].join("\n");

    const localNode = await startMockNode(["local-14b"], (req, _idx, res) => {
      const sys = extractSystemPromptText(req);
      if (sys.includes("Built-In Evolve Sub-Agent")) {
        writeJsonCompletion(
          res,
          "local-14b",
          JSON.stringify({
            name: "ops-handbook",
            description: "Operations handbook with billing and shipping rules",
            tags: ["ops"],
            body: oversizedBodyWithSecrets
          })
        );
        return;
      }
      writeSseText(res, "local-14b", "Recorded the billing and shipping policies.");
    });
    cleanups.push(() => localNode.close());

    const server = await startAgentHostServer({
      host: "127.0.0.1",
      port: 0,
      homeDir,
      accessToken: "evolve-budget-token"
    });
    cleanups.push(() => server.close());

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=evolve-budget-token`);
    cleanups.push(async () => {
      ws.close();
    });

    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "ws-14b",
      name: "Workstation 14B",
      shortName: "WS-14B",
      endpoint: localNode.baseUrl,
      capabilities: ["llm"],
      defaultModel: "local-14b",
      loadedModels: ["local-14b"],
      contextWindow: 32768,
      maxSlots: 2,
      tier: "small",
      isCloud: false
    });

    const created = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "ws-14b",
      modelId: "local-14b",
      seedMode: "manual"
    });
    const sessionId = created.session.id;

    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Document our ops billing and shipping handbook.",
      seedMode: "manual",
      nodeId: "ws-14b",
      modelId: "local-14b"
    });

    const startCap = await sendJsonRpc<{ draft: { id: string } }>(
      ws,
      "_zivatron/evolve/capture",
      { sessionId, kind: "memory", scope: "global" }
    );

    const ready = await waitFor(async () => {
      const r = await sendJsonRpc<{
        draft: {
          id: string;
          status: string;
          body: string;
          wordCount: number;
          wordBudgetStatus: string;
          sanitizedSecretCount: number;
          sanitizedSecretNotes: string[];
          budgetWarning: {
            exceeded: boolean;
            wordCount: number;
            suggestedSplit: Array<{
              name: string;
              description: string;
              tags: string[];
              body: string;
              wordCount: number;
            }>;
            suggestedPrunedBody: string;
          } | null;
        };
      }>(ws, "_zivatron/evolve/draft/get", { draftId: startCap.draft.id });
      return r.draft.status === "ready" ? r.draft : null;
    });

    // 1. Draft sanitizer replaced raw secrets with .env/keychain variable refs (zero raw secret leakage)
    expect(ready.sanitizedSecretCount).toBeGreaterThanOrEqual(3);
    expect(ready.body).not.toContain("sk-live-9876543210abcdef123456");
    expect(ready.body).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
    expect(ready.body).not.toContain("supersecretvalue99");
    expect(ready.body).toContain("${API_KEY}");
    expect(ready.body).toContain("${GITHUB_TOKEN}");
    expect(ready.body).toContain("${STRIPE_SECRET}");

    // 2. Soft word-budget warning flagged with concrete split & prune proposals (NOT silently truncated)
    expect(ready.wordCount).toBeGreaterThan(1500);
    expect(ready.wordBudgetStatus).toBe("approaching");
    expect(ready.budgetWarning).not.toBeNull();
    expect(ready.budgetWarning!.exceeded).toBe(true);
    expect(ready.budgetWarning!.suggestedSplit.length).toBeGreaterThanOrEqual(2);
    expect(ready.budgetWarning!.suggestedPrunedBody.length).toBeGreaterThan(0);

    // 3. User manually edits Markdown and accidentally pastes a raw API key -> save-time secret scanner warns (-32010)
    await expect(
      sendJsonRpc(ws, "_zivatron/evolve/draft/save", {
        draftId: ready.id,
        scope: "global",
        name: "ops-handbook",
        description: "Ops handbook",
        body: "Always authenticate with sk-ant-manualsecretkey1234567890"
      })
    ).rejects.toMatchObject({
      code: -32010,
      data: expect.objectContaining({ secretWarning: true })
    });

    // Nothing was written to disk when blocked by secret scanner
    const catAfterBlocked = await sendJsonRpc<{ memories: Array<{ name: string }> }>(
      ws,
      "_zivatron/catalog/list",
      { workspaceId: "default" }
    );
    expect(catAfterBlocked.memories).toHaveLength(0);

    // 4. User chooses to split into focused sub-modules (with sanitized content) -> writes multiple focused files
    const splitSave = await sendJsonRpc<{
      savedItems: Array<{ name: string; scope: string; filePath: string }>;
      catalog: { memories: Array<{ name: string }> };
      evolutions: Array<{ name: string; action: string }>;
    }>(ws, "_zivatron/evolve/draft/save", {
      draftId: ready.id,
      scope: "global",
      name: "ops-handbook",
      description: "Ops handbook",
      body: ready.body,
      splitModules: ready.budgetWarning!.suggestedSplit.map((m) => ({
        name: m.name,
        description: m.description,
        tags: m.tags,
        body: m.body
      }))
    });

    expect(splitSave.savedItems.length).toBeGreaterThanOrEqual(2);
    for (const item of splitSave.savedItems) {
      expect(fs.existsSync(item.filePath)).toBe(true);
    }
    expect(splitSave.evolutions.some((e) => e.action === "split")).toBe(true);
  });

  test("post-turn warm JEV Router watcher mechanically strips <think> traces and emits 1-line Evolve suggestion; cold/disabled router falls back to zero-cost local heuristics", async () => {
    const homeDir = createTempDir("zivatron-evolve-watcher-");
    cleanups.push(async () => fs.rmSync(homeDir, { recursive: true, force: true }));

    // Warm local JEV Router node
    const jevRouterNode = await startMockNode(["jev-4b"], (_req, _idx, res) => {
      writeJsonCompletion(
        res,
        "jev-4b",
        JSON.stringify({
          shouldEvolve: true,
          kind: "memory",
          reason: "Verified PostgreSQL pool timeout fix worth saving to Memory."
        })
      );
    });
    cleanups.push(() => jevRouterNode.close());

    // Main LLM node: Turn 1 returns <think> raw reasoning trace + final answer;
    // Turn 2 triggers a tool error -> recovery transition for heuristic fallback test
    let mainTurn = 0;
    const mainNode = await startMockNode(["main-32b"], (req, _idx, res) => {
      const lastMsg = req.messages[req.messages.length - 1];
      if (mainTurn === 0) {
        mainTurn += 1;
        writeSseText(
          res,
          "main-32b",
          "<think>RAW_INTERNAL_CHAIN_OF_THOUGHT_DO_NOT_SEND_TO_WATCHER_991</think>\nFixed the PostgreSQL pool timeout by setting idleTimeoutMillis to 30000."
        );
        return;
      }
      // Turn 2: call read_file on a missing file (error), then recover on a real file (ok)
      if (lastMsg.role === "user") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "tc-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "main-32b",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_missing",
                      type: "function",
                      function: {
                        name: "file_read",
                        arguments: JSON.stringify({ path: "does-not-exist.txt" })
                      }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: "tc-1",
            object: "chat.completion.chunk",
            created: 1,
            model: "main-32b",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (lastMsg.role === "tool" && lastMsg.tool_call_id === "call_missing") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "tc-2",
            object: "chat.completion.chunk",
            created: 1,
            model: "main-32b",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_ok",
                      type: "function",
                      function: {
                        name: "file_read",
                        arguments: JSON.stringify({ path: "notes.txt" })
                      }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: "tc-2",
            object: "chat.completion.chunk",
            created: 1,
            model: "main-32b",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      writeSseText(res, "main-32b", "Recovered by reading notes.txt instead.");
    });
    cleanups.push(() => mainNode.close());

    const server = await startAgentHostServer({
      host: "127.0.0.1",
      port: 0,
      homeDir,
      accessToken: "evolve-watcher-token"
    });
    cleanups.push(() => server.close());

    // Create a file in default workspace for the recovery tool call
    fs.writeFileSync(path.join(homeDir, "workspaces", "default", "notes.txt"), "hello world\n", "utf8");

    const ws = await openWebSocket(`${server.wsUrl}/acp?token=evolve-watcher-token`);
    cleanups.push(async () => {
      ws.close();
    });

    const sessionUpdates: Array<{ sessionId: string; update: Record<string, unknown> }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "session/update") {
        sessionUpdates.push(msg.params);
      }
    });

    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "main-node",
      name: "Main 32B",
      shortName: "Main-32B",
      endpoint: mainNode.baseUrl,
      capabilities: ["llm"],
      defaultModel: "main-32b",
      loadedModels: ["main-32b"],
      contextWindow: 32768,
      maxSlots: 2,
      tier: "large",
      isCloud: false
    });
    await sendJsonRpc(ws, "_zivatron/nodes/upsert", {
      id: "jev-warm",
      name: "JEV Sidecar 4B",
      shortName: "JEV-4B",
      endpoint: jevRouterNode.baseUrl,
      capabilities: ["llm"],
      defaultModel: "jev-4b",
      loadedModels: ["jev-4b"],
      contextWindow: 8192,
      maxSlots: 2,
      tier: "small",
      isCloud: false,
      selectableAsPrimary: false
    });
    await sendJsonRpc(ws, "_zivatron/config/update", {
      jevRouterNodeId: "jev-warm",
      jevRouterModelId: "jev-4b",
      jevRouterResidency: "always_warm",
      evolveWatcherEnabled: true
    });

    const created = await sendJsonRpc<{ session: { id: string } }>(ws, "session/new", {
      workspaceId: "default",
      nodeId: "main-node",
      modelId: "main-32b",
      seedMode: "manual"
    });
    const sessionId = created.session.id;

    // Turn 1: Warm local JEV watcher runs asynchronously and strips <think> traces
    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Fix our PostgreSQL pool timeout.",
      seedMode: "manual",
      nodeId: "main-node",
      modelId: "main-32b"
    });

    const warmSuggestion = await waitFor(() => {
      const hit = sessionUpdates.find(
        (u) => u.sessionId === sessionId && u.update.sessionUpdate === "evolve_suggestion"
      );
      return hit ? (hit.update.suggestion as { reason: string; source: string; suggestedKind: string }) : null;
    });

    expect(warmSuggestion.source).toBe("jev_router");
    expect(warmSuggestion.reason).toContain("PostgreSQL pool timeout");
    expect(jevRouterNode.requests).toHaveLength(1);
    const watcherPayload = JSON.stringify(jevRouterNode.requests[0].messages);
    expect(watcherPayload).not.toContain("RAW_INTERNAL_CHAIN_OF_THOUGHT_DO_NOT_SEND_TO_WATCHER_991");
    expect(watcherPayload).toContain("idleTimeoutMillis");

    // Turn 2: Switch router to cold (`on_demand`) -> ZERO watcher LLM calls, falls back to local tool error->recovery heuristic
    await sendJsonRpc(ws, "_zivatron/config/update", {
      jevRouterResidency: "on_demand"
    });
    const jevCountBeforeColdTurn = jevRouterNode.requests.length;

    await sendJsonRpc(ws, "session/prompt", {
      sessionId,
      text: "Read our notes file.",
      seedMode: "manual",
      nodeId: "main-node",
      modelId: "main-32b"
    });

    const heuristicSuggestion = await waitFor(async () => {
      const state = await sendJsonRpc<{
        suggestions: Array<{ reason: string; source: string; suggestedKind: string }>;
      }>(ws, "_zivatron/evolve/state", {});
      return state.suggestions.find((s) => s.source === "heuristic") ?? null;
    });

    expect(jevRouterNode.requests.length).toBe(jevCountBeforeColdTurn);
    expect(heuristicSuggestion.source).toBe("heuristic");
    expect(heuristicSuggestion.reason).toMatch(/Recovered from file_read error/i);
  });
});
