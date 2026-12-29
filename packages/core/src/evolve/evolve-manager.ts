import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  CatalogSecretWarningError,
  loadCatalog,
  saveCatalogItem,
  type CatalogItem,
  type CatalogScope
} from "../catalog/catalog-loader.js";
import { serializeFrontmatterDocument } from "../catalog/frontmatter.js";
import { callOpenAiCompatibleChatCompletion } from "../fleet/http-completion.js";
import type { ClockAdapter, FetchAdapter, FleetTelemetrySnapshot } from "../fleet/types.js";
import type { JevRouter } from "../router/jev-router.js";
import { sanitizeSlug } from "../tools/path-utils.js";
import type {
  AgentHostConfig,
  HardwareNodeConfig,
  SessionEventRecord,
  SessionSummary,
  WorkspaceSummary
} from "../types.js";
import {
  ensureBuiltinEvolveSkills,
  isBuiltinEvolveSkill
} from "./builtin-skills.js";
import {
  computeUnifiedDiff,
  detectDraftSecretWarnings,
  evaluateDraftBudgetAndSuggestions,
  sanitizeDraftSecrets
} from "./diff-and-hygiene.js";
import {
  evaluateColdRouterHeuristic,
  extractFilteredTurnSummary,
  stripReasoningTraces
} from "./turn-filter.js";
import type {
  CatalogEvolutionRecord,
  EvolveCaptureKind,
  EvolveDraftItem,
  EvolveEvolutionAction,
  EvolveSkillName,
  EvolveStateSnapshot,
  EvolveSuggestion,
  PreviewEvolveDraftInput,
  SaveEvolveDraftInput,
  SaveEvolveDraftResult,
  StartEvolveCaptureInput
} from "./types.js";

export interface EvolveManagerDeps {
  db: DatabaseSync;
  homeDir: string;
  clock: ClockAdapter;
  fetchImpl?: FetchAdapter;
  jevRouter?: JevRouter;
  redact: (text: string) => string;
  readConfig: () => AgentHostConfig;
  readNodes: () => HardwareNodeConfig[];
  getTelemetrySnapshot: () => FleetTelemetrySnapshot;
  getWorkspaceById: (workspaceId: string) => WorkspaceSummary | undefined;
  getSessionById: (sessionId: string) => SessionSummary;
  getSessionEvents: (sessionId: string) => SessionEventRecord[];
  getConfiguredHostSecrets: () => string[];
  acquireNodeSlot: (nodeId: string, signal?: AbortSignal) => Promise<() => void>;
  confirmCloudAccess?: (params: {
    sessionId: string;
    workspace: WorkspaceSummary;
    config: AgentHostConfig;
    node: HardwareNodeConfig;
    modelId: string;
    signal?: AbortSignal;
  }) => Promise<"approved" | "denied" | "interrupted">;
  runProviderCompletion?: (params: {
    sessionId: string;
    node: HardwareNodeConfig;
    modelId: string;
    systemPrompt: string;
    userPrompt: string;
    signal?: AbortSignal;
  }) => Promise<string>;
  recordEvolveChildSession?: (params: {
    draftId: string;
    parentSessionId: string;
    workspaceId: string;
    skillUsed: EvolveSkillName;
    nodeId: string;
    modelId: string;
    systemPrompt: string;
    userPrompt: string;
    responseText: string;
    isError?: boolean;
    startedAt: number;
  }) => string;
  onStateChanged?: (snapshot: EvolveStateSnapshot) => void;
  onSessionEvolveUpdate?: (
    sessionId: string,
    update:
      | { sessionUpdate: "evolve_draft_updated"; draft: EvolveDraftItem }
      | { sessionUpdate: "evolve_suggestion"; suggestion: EvolveSuggestion }
  ) => void;
}

export interface EvolveManager {
  getState(): EvolveStateSnapshot;
  getDraft(draftId: string): EvolveDraftItem | null;
  listEvolutions(limit?: number): CatalogEvolutionRecord[];
  startCaptureDraft(input: StartEvolveCaptureInput): EvolveDraftItem;
  previewDraftEdits(input: PreviewEvolveDraftInput): EvolveDraftItem;
  saveDraft(input: SaveEvolveDraftInput): SaveEvolveDraftResult;
  cancelDraft(draftId: string): boolean;
  dismissSuggestion(suggestionId: string): EvolveSuggestion[];
  runPostTurnWatcher(params: {
    session: SessionSummary;
    turnEvents: SessionEventRecord[];
    turnEventId: string;
  }): void;
  close(): void;
}

function extractFirstJsonObject(text: string): string | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  const start = candidate.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }
  return null;
}

function resolveCandidateLoadedModels(
  node: HardwareNodeConfig,
  live: FleetTelemetrySnapshot["nodes"][number] | undefined
): string[] {
  if (live && (live.status === "offline" || live.status === "locked")) {
    return [];
  }
  if (live && live.lastPolledAt !== null && !node.isCloud) {
    // Strictly trust live polled VRAM residency for local nodes (never fall back to unloaded defaultModel)
    return live.loadedModels;
  }
  if (live && live.loadedModels.length > 0) {
    return live.loadedModels;
  }
  if (node.loadedModels.length > 0) {
    return node.loadedModels;
  }
  if (node.defaultModel) {
    return [node.defaultModel];
  }
  return [];
}

function listLocalEvolveCandidates(params: {
  nodes: HardwareNodeConfig[];
  telemetry: FleetTelemetrySnapshot;
  localOnly: boolean;
  sessionNodeId?: string;
}): Array<{ node: HardwareNodeConfig; modelId: string }> {
  const statusMap = new Map(params.telemetry.nodes.map((n) => [n.nodeId, n]));
  const resolved: Array<{ node: HardwareNodeConfig; modelId: string }> = [];

  for (const n of params.nodes) {
    if (!n.capabilities.includes("llm")) continue;
    if (params.localOnly && n.isCloud) continue;
    const live = statusMap.get(n.id);
    const loadedModels = resolveCandidateLoadedModels(n, live);
    if (loadedModels.length === 0) continue;
    const modelId =
      n.defaultModel && loadedModels.includes(n.defaultModel)
        ? n.defaultModel
        : loadedModels[0];
    resolved.push({ node: n, modelId });
  }

  if (resolved.length === 0) {
    throw new Error(
      params.localOnly
        ? "No local Hardware Node is available for Evolve drafting in this Local-Only Workspace."
        : "No Hardware Node is available for Evolve drafting."
    );
  }

  const tierRank = (tier: "small" | "medium" | "large") =>
    tier === "small" ? 0 : tier === "medium" ? 1 : 2;

  // Strictly prioritize ALL local LLM nodes ahead of cloud nodes;
  // within local nodes, prefer primary LLM nodes over non-primary JEV sidecars, smallest tier first!
  const sorted = [...resolved].sort((a, b) => {
    const cloudDiff = Number(Boolean(a.node.isCloud)) - Number(Boolean(b.node.isCloud));
    if (cloudDiff !== 0) return cloudDiff;
    const primaryDiff =
      Number(a.node.selectableAsPrimary === false) -
      Number(b.node.selectableAsPrimary === false);
    if (primaryDiff !== 0) return primaryDiff;
    const tierDiff = tierRank(a.node.tier) - tierRank(b.node.tier);
    if (tierDiff !== 0) return tierDiff;
    const sameAsMainA = a.node.id === params.sessionNodeId ? 1 : 0;
    const sameAsMainB = b.node.id === params.sessionNodeId ? 1 : 0;
    return sameAsMainA - sameAsMainB;
  });

  return sorted;
}

function parseDraftModelOutput(
  rawText: string,
  fallbackName: string,
  kind: EvolveCaptureKind
): { name: string; description: string; tags: string[]; body: string } {
  const cleaned = stripReasoningTraces(rawText).trim();
  const jsonStr = extractFirstJsonObject(cleaned);
  if (jsonStr) {
    try {
      const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
      const name =
        typeof parsed.name === "string" && parsed.name.trim()
          ? parsed.name.trim()
          : fallbackName;
      const description =
        typeof parsed.description === "string" && parsed.description.trim()
          ? parsed.description.trim()
          : `Captured ${kind} from session`;
      const tags = Array.isArray(parsed.tags)
        ? parsed.tags.map((t) => String(t).trim()).filter(Boolean)
        : [kind];
      const body =
        typeof parsed.body === "string" && parsed.body.trim()
          ? parsed.body.trim()
          : cleaned;
      return { name, description, tags, body };
    } catch {
      // fall through to markdown fallback
    }
  }
  return {
    name: fallbackName,
    description: `Captured ${kind} from session`,
    tags: [kind],
    body: cleaned || `# ${fallbackName}\n\n(No draft content returned.)`
  };
}

export function createEvolveManager(deps: EvolveManagerDeps): EvolveManager {
  ensureBuiltinEvolveSkills(deps.homeDir);

  deps.db.exec(`
    CREATE TABLE IF NOT EXISTS evolve_suggestions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      session_title TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      turn_event_id TEXT,
      suggested_kind TEXT NOT NULL,
      reason TEXT NOT NULL,
      source TEXT NOT NULL,
      dismissed INTEGER NOT NULL DEFAULT 0,
      captured_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_evolve_suggestions_active
      ON evolve_suggestions(dismissed, created_at DESC);

    CREATE TABLE IF NOT EXISTS catalog_evolutions (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      workspace_id TEXT,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      scope TEXT NOT NULL,
      action TEXT NOT NULL,
      file_path TEXT NOT NULL,
      word_count INTEGER NOT NULL,
      summary TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_catalog_evolutions_created
      ON catalog_evolutions(created_at DESC);

    CREATE TABLE IF NOT EXISTS evolve_drafts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      child_session_id TEXT,
      status TEXT NOT NULL,
      draft_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_evolve_drafts_updated
      ON evolve_drafts(status, updated_at DESC);
  `);

  const drafts = new Map<string, EvolveDraftItem>();
  const activeAbortControllers = new Set<AbortController>();
  let closed = false;

  const fetchFn: FetchAdapter = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);

  function persistDraftRow(draft: EvolveDraftItem): void {
    deps.db
      .prepare(
        `INSERT INTO evolve_drafts
          (id, session_id, workspace_id, child_session_id, status, draft_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           child_session_id = excluded.child_session_id,
           status = excluded.status,
           draft_json = excluded.draft_json,
           updated_at = excluded.updated_at`
      )
      .run(
        draft.id,
        draft.sessionId,
        draft.workspaceId,
        draft.childSessionId ?? null,
        draft.status,
        JSON.stringify(draft),
        draft.createdAt,
        draft.updatedAt
      );
  }

  // Hydrate persisted Evolve drafts from SQLite across restarts
  {
    const persistedRows = deps.db
      .prepare(
        `SELECT id, status, draft_json FROM evolve_drafts WHERE status != 'cancelled' ORDER BY updated_at DESC LIMIT 200`
      )
      .all() as Array<{ id: string; status: string; draft_json: string }>;

    for (const row of persistedRows) {
      try {
        const parsed = JSON.parse(row.draft_json) as EvolveDraftItem;
        if (parsed.status === "drafting") {
          const recovered: EvolveDraftItem = {
            ...parsed,
            status: "error",
            error: "Evolve sub-agent interrupted by Agent Host restart.",
            updatedAt: deps.clock.now()
          };
          drafts.set(recovered.id, recovered);
          persistDraftRow(recovered);
        } else {
          drafts.set(parsed.id, parsed);
        }
      } catch {
        // ignore malformed draft_json row
      }
    }
  }

  function listActiveSuggestions(): EvolveSuggestion[] {
    const rows = deps.db
      .prepare(
        `SELECT id, session_id, session_title, workspace_id, turn_event_id, suggested_kind, reason, source, dismissed, captured_at, created_at
         FROM evolve_suggestions
         WHERE dismissed = 0 AND captured_at IS NULL
         ORDER BY created_at DESC
         LIMIT 50`
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      sessionTitle: String(r.session_title),
      workspaceId: String(r.workspace_id),
      turnEventId: r.turn_event_id ? String(r.turn_event_id) : null,
      suggestedKind: r.suggested_kind === "skill" ? "skill" : "memory",
      reason: String(r.reason),
      source: r.source === "jev_router" ? "jev_router" : "heuristic",
      dismissed: Boolean(r.dismissed),
      capturedAt: typeof r.captured_at === "number" ? r.captured_at : null,
      createdAt: Number(r.created_at)
    }));
  }

  function listEvolutions(limit = 50): CatalogEvolutionRecord[] {
    const rows = deps.db
      .prepare(
        `SELECT id, session_id, workspace_id, kind, name, slug, scope, action, file_path, word_count, summary, created_at
         FROM catalog_evolutions
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      sessionId: r.session_id ? String(r.session_id) : null,
      workspaceId: r.workspace_id ? String(r.workspace_id) : null,
      kind: r.kind === "skill" ? "skill" : "memory",
      name: String(r.name),
      slug: String(r.slug),
      scope: r.scope === "workspace" ? "workspace" : "global",
      action: (String(r.action) as EvolveEvolutionAction) || "create",
      filePath: String(r.file_path),
      wordCount: Number(r.word_count),
      summary: String(r.summary),
      createdAt: Number(r.created_at)
    }));
  }

  function getState(): EvolveStateSnapshot {
    return {
      suggestions: listActiveSuggestions(),
      activeDrafts: Array.from(drafts.values())
        .filter((d) => d.status === "drafting" || d.status === "ready" || d.status === "error")
        .sort((a, b) => b.updatedAt - a.updatedAt),
      evolutions: listEvolutions(30)
    };
  }

  function notifyState(): void {
    if (closed) return;
    deps.onStateChanged?.(getState());
  }

  function buildDraftMetrics(params: {
    workspacePath?: string;
    workspaceId: string;
    kind: EvolveCaptureKind;
    scope: CatalogScope;
    name: string;
    description: string;
    tags: string[];
    body: string;
  }) {
    const catalog = loadCatalog(deps.homeDir, params.workspacePath, params.workspaceId);
    const pool = params.kind === "skill" ? catalog.allSkills : catalog.allMemories;
    const slug = sanitizeSlug(params.name || "captured-item", "captured-item");
    const existing = pool.find(
      (item) =>
        item.scope === params.scope &&
        (item.name.toLowerCase() === params.name.trim().toLowerCase() || item.slug === slug)
    );

    const proposedRaw = serializeFrontmatterDocument({
      name: params.name.trim() || slug,
      description: params.description.trim(),
      tags: params.tags,
      body: params.body
    });

    const fileLabel =
      params.kind === "skill"
        ? `${params.scope === "workspace" ? ".harness/" : ""}skills/${slug}/SKILL.md`
        : `${params.scope === "workspace" ? ".harness/" : ""}memories/${slug}.md`;

    const unifiedDiff = computeUnifiedDiff(existing?.raw ?? null, proposedRaw, fileLabel);
    const { wordCount, wordBudgetStatus, budgetWarning } = evaluateDraftBudgetAndSuggestions({
      kind: params.kind,
      name: params.name.trim() || slug,
      description: params.description.trim(),
      tags: params.tags,
      body: params.body
    });
    const secretWarningMatches = detectDraftSecretWarnings(
      `${params.name}\n${params.description}\n${params.body}`,
      deps.getConfiguredHostSecrets()
    );

    return {
      slug,
      action: (existing ? "update" : "create") as "create" | "update",
      existingRaw: existing?.raw ?? null,
      proposedRaw,
      unifiedDiff,
      wordCount,
      wordBudgetStatus,
      budgetWarning,
      secretWarningMatches
    };
  }

  function startCaptureDraft(input: StartEvolveCaptureInput): EvolveDraftItem {
    ensureBuiltinEvolveSkills(deps.homeDir);

    const session = deps.getSessionById(input.sessionId);
    const workspace = deps.getWorkspaceById(session.workspaceId);
    const scope: CatalogScope = input.scope === "global" ? "global" : "workspace";
    const kind: EvolveCaptureKind = input.kind === "skill" ? "skill" : "memory";
    const skillUsed: EvolveSkillName =
      kind === "skill" ? "ZivatronSkillWriter" : "ZivatronMemoryWriter";

    const candidates = listLocalEvolveCandidates({
      nodes: deps.readNodes(),
      telemetry: deps.getTelemetrySnapshot(),
      localOnly: Boolean(workspace?.localOnly),
      sessionNodeId: session.nodeId
    });
    const { node: initialNode, modelId: initialModelId } = candidates[0];

    const now = deps.clock.now();
    const draftId = `evolve_${crypto.randomUUID().slice(0, 12)}`;
    const initialDraft: EvolveDraftItem = {
      id: draftId,
      sessionId: session.id,
      workspaceId: session.workspaceId,
      sourceEventId: input.sourceEventId ?? null,
      suggestionId: input.suggestionId ?? null,
      kind,
      skillUsed,
      status: "drafting",
      nodeId: initialNode.id,
      modelId: initialModelId,
      scope,
      action: "create",
      name: input.targetName?.trim() || "",
      slug: "",
      description: "",
      tags: [],
      body: "",
      existingRaw: null,
      proposedRaw: "",
      unifiedDiff: "",
      wordCount: 0,
      wordBudgetStatus: "ok",
      budgetWarning: null,
      sanitizedSecretCount: 0,
      sanitizedSecretNotes: [],
      secretWarningMatches: [],
      createdAt: now,
      updatedAt: now
    };
    drafts.set(draftId, initialDraft);
    persistDraftRow(initialDraft);
    deps.onSessionEvolveUpdate?.(session.id, {
      sessionUpdate: "evolve_draft_updated",
      draft: initialDraft
    });
    notifyState();

    // Launch isolated background Evolve sub-agent without blocking main chat or touching main KV prefix
    const ac = new AbortController();
    activeAbortControllers.add(ac);

    void (async () => {
      let recordedSystemPrompt = "";
      let recordedUserPrompt = "";
      let usedNode = initialNode;
      let usedModelId = initialModelId;
      try {
        if (closed || ac.signal.aborted) return;

        const catalog = loadCatalog(deps.homeDir, workspace?.path, session.workspaceId);
        const builtinSkill = catalog.skills.find(
          (s) =>
            s.name.toLowerCase() === skillUsed.toLowerCase() ||
            s.slug.toLowerCase() === skillUsed.toLowerCase()
        );
        const skillBody =
          builtinSkill?.body ||
          `You are the built-in ${skillUsed} Evolve sub-agent. Draft a clean ${kind} with YAML frontmatter fields and Markdown body. Never include raw secrets; use .env or keychain references.`;

        const allEvents = deps
          .getSessionEvents(session.id)
          .filter(
            (e) =>
              e.kind !== "compaction" &&
              !Boolean(e.loadoutAppend) &&
              !(e.role === "user" && !e.userVisible)
          );
        let focusedEvents = allEvents.slice(-14);
        if (input.sourceEventId) {
          const idx = allEvents.findIndex((e) => e.id === input.sourceEventId);
          if (idx >= 0) {
            focusedEvents = allEvents.slice(Math.max(0, idx - 6), idx + 2);
          }
        }

        const transcriptLines = focusedEvents
          .filter((e) => e.role === "user" || e.role === "assistant" || e.role === "tool")
          .map((e) => {
            const text = stripReasoningTraces(e.text);
            if (!text) return null;
            const prefix =
              e.role === "tool" ? `[tool:${e.toolName ?? "tool"}${e.isError ? " ERROR" : ""}]` : `[${e.role}]`;
            return `${prefix} ${text.slice(0, 1200)}`;
          })
          .filter((l): l is string => Boolean(l));

        const rawPool = kind === "skill" ? catalog.allSkills : catalog.allMemories;
        const requestedTargetLower = input.targetName?.trim().toLowerCase() ?? "";
        const existingPool = rawPool.filter(
          (item) =>
            kind !== "skill" ||
            !isBuiltinEvolveSkill(item.name) ||
            (requestedTargetLower &&
              (item.name.toLowerCase() === requestedTargetLower ||
                item.slug.toLowerCase() === requestedTargetLower))
        );

        const existingTarget = requestedTargetLower
          ? existingPool.find(
              (item) =>
                item.scope === scope &&
                (item.name.toLowerCase() === requestedTargetLower ||
                  item.slug.toLowerCase() === requestedTargetLower)
            ) ??
            existingPool.find(
              (item) =>
                item.name.toLowerCase() === requestedTargetLower ||
                item.slug.toLowerCase() === requestedTargetLower
            )
          : undefined;

        const sameScopeExisting = existingPool.filter((item) => item.scope === scope);
        const existingNames = sameScopeExisting
          .map((item) => `${item.name}: ${item.description}`)
          .slice(0, 25);

        // When targetName was omitted, supply existing same-scope items' full Markdown content within a 16k-char budget
        // so if the sub-agent picks an existing item name, it merges into and preserves existing sections!
        const inlineExistingNames = new Set<string>();
        const inlineExistingBlocks: string[] = [];
        if (!existingTarget && sameScopeExisting.length > 0) {
          let budgetRemaining = 16_000;
          for (const item of sameScopeExisting) {
            if (item.raw.length <= budgetRemaining) {
              inlineExistingBlocks.push(`### Existing ${kind}: ${item.name}\n${item.raw}`);
              inlineExistingNames.add(item.name.toLowerCase());
              inlineExistingNames.add(item.slug.toLowerCase());
              budgetRemaining -= item.raw.length;
            }
          }
        }

        const safeSystemPrompt = deps.redact(
          [
            `# Built-In Evolve Sub-Agent (${skillUsed})`,
            skillBody,
            `Target kind: ${kind}. Target scope: ${scope}.`,
            existingTarget
              ? `You are UPDATING existing ${kind} "${existingTarget.name}". Keep its name "${existingTarget.name}" and MERGE new session lessons into its existing Markdown body while preserving all still-valid sections (never wipe existing sections!).`
              : sameScopeExisting.length > 0
                ? `If the lesson updates one of the existing ${scope} ${kind}s, return its exact name and MERGE new lessons into its existing Markdown body while preserving all still-valid sections (never wipe existing sections!). Otherwise choose a clean new slug name.`
                : null,
            `Return ONLY valid JSON: {"name":"slug","description":"1-line summary","tags":["tag"],"body":"Markdown body"}`
          ]
            .filter(Boolean)
            .join("\n\n")
        );

        const safeUserPrompt = deps.redact(
          [
            `Session title: ${session.title}`,
            input.hint ? `User focus hint: ${input.hint}` : null,
            existingNames.length > 0
              ? `Existing ${scope} ${kind}s:\n${existingNames.map((n) => `- ${n}`).join("\n")}`
              : `No existing ${scope} ${kind}s yet.`,
            existingTarget
              ? `Existing target ${kind} (${existingTarget.name}) — preserve and evolve existing sections:\n${existingTarget.raw}`
              : inlineExistingBlocks.length > 0
                ? `Existing ${scope} ${kind} bodies (preserve existing sections if updating one of these):\n\n${inlineExistingBlocks.join("\n\n")}`
                : null,
            `Session excerpt:\n${transcriptLines.join("\n")}`
          ]
            .filter(Boolean)
            .join("\n\n")
        );
        recordedSystemPrompt = safeSystemPrompt;
        recordedUserPrompt = safeUserPrompt;

        const runWorkerOnce = async (
          candidate: { node: HardwareNodeConfig; modelId: string },
          sysPrompt: string,
          usrPrompt: string
        ): Promise<string> => {
          let releaseSlot: (() => void) | null = null;
          try {
            releaseSlot = await deps.acquireNodeSlot(candidate.node.id, ac.signal);
            if (closed || ac.signal.aborted) return "";

            const isNonOpenAiProvider =
              candidate.node.endpoint.toLowerCase().includes("anthropic.com") ||
              candidate.node.id.toLowerCase().includes("anthropic") ||
              candidate.node.endpoint.toLowerCase().includes("generativelanguage.googleapis.com") ||
              candidate.node.id.toLowerCase().includes("gemini");

            if (isNonOpenAiProvider && deps.runProviderCompletion) {
              return await deps.runProviderCompletion({
                sessionId: session.id,
                node: candidate.node,
                modelId: candidate.modelId,
                systemPrompt: sysPrompt,
                userPrompt: usrPrompt,
                signal: ac.signal
              });
            }
            return await callOpenAiCompatibleChatCompletion({
              node: candidate.node,
              modelId: candidate.modelId,
              messages: [
                { role: "system", content: sysPrompt },
                { role: "user", content: usrPrompt }
              ],
              temperature: 0.2,
              fetchImpl: fetchFn,
              signal: ac.signal
            });
          } finally {
            releaseSlot?.();
          }
        };

        let rawText = "";
        let chosenCandidate = candidates[0];
        let lastErr: unknown = null;

        for (const candidate of candidates) {
          if (closed || ac.signal.aborted) return;

          if (candidate.node.isCloud) {
            if (workspace?.localOnly) {
              lastErr = new Error(
                `Cloud Hardware Node "${candidate.node.name}" is blocked in Local-Only Workspace "${workspace.id}".`
              );
              continue;
            }
            if (deps.confirmCloudAccess && workspace) {
              const gate = await deps.confirmCloudAccess({
                sessionId: session.id,
                workspace,
                config: deps.readConfig(),
                node: candidate.node,
                modelId: candidate.modelId,
                signal: ac.signal
              });
              if (closed || ac.signal.aborted) return;
              if (gate !== "approved") {
                lastErr = new Error(
                  `Cloud Hardware Node "${candidate.node.name}" was not authorized for Evolve drafting.`
                );
                continue;
              }
            }
          }

          try {
            rawText = await runWorkerOnce(candidate, safeSystemPrompt, safeUserPrompt);
            chosenCandidate = candidate;
            usedNode = candidate.node;
            usedModelId = candidate.modelId;
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
          }
        }

        if (lastErr) {
          throw lastErr;
        }
        const fallbackName =
          existingTarget?.name ||
          input.targetName?.trim() ||
          sanitizeSlug(session.title || `${kind}-lesson`, `${kind}-lesson`);
        let parsed = parseDraftModelOutput(rawText, fallbackName, kind);

        // If targetName was omitted yet the sub-agent chose an existing item whose full body was omitted for budget,
        // run a second merge pass with that existing item's full Markdown so existing sections are preserved!
        if (!existingTarget) {
          const pickedSlug = sanitizeSlug(parsed.name || fallbackName, "captured-item");
          const matchedUninlined = sameScopeExisting.find(
            (item) =>
              (item.name.toLowerCase() === parsed.name.trim().toLowerCase() ||
                item.slug === pickedSlug) &&
              !inlineExistingNames.has(item.name.toLowerCase()) &&
              !inlineExistingNames.has(item.slug.toLowerCase())
          );
          if (matchedUninlined && !closed && !ac.signal.aborted) {
            const mergePrompt = deps.redact(
              [
                `Merge the newly drafted lesson into existing ${kind} "${matchedUninlined.name}" while preserving all still-valid sections from its existing Markdown.`,
                `Existing ${kind} (${matchedUninlined.name}):\n${matchedUninlined.raw}`,
                `Drafted new lesson:\n${parsed.body}`
              ].join("\n\n")
            );
            try {
              const mergedRaw = await runWorkerOnce(
                chosenCandidate,
                safeSystemPrompt,
                mergePrompt
              );
              if (mergedRaw.trim()) {
                rawText = mergedRaw;
                parsed = parseDraftModelOutput(mergedRaw, matchedUninlined.name, kind);
              }
            } catch {
              // keep initial parsed output if secondary merge call fails
            }
          }
        }

        const childSessionId = deps.recordEvolveChildSession?.({
          draftId,
          parentSessionId: session.id,
          workspaceId: session.workspaceId,
          skillUsed,
          nodeId: usedNode.id,
          modelId: usedModelId,
          systemPrompt: recordedSystemPrompt,
          userPrompt: recordedUserPrompt,
          responseText: deps.redact(rawText),
          startedAt: now
        });

        const hostSecrets = deps.getConfiguredHostSecrets();
        const sanitizedBody = sanitizeDraftSecrets(parsed.body, hostSecrets);
        const sanitizedDesc = sanitizeDraftSecrets(parsed.description, hostSecrets);
        const sanitizedSecretCount = sanitizedBody.count + sanitizedDesc.count;
        const sanitizedSecretNotes = Array.from(
          new Set([...sanitizedBody.notes, ...sanitizedDesc.notes])
        );

        const current = drafts.get(draftId);
        if (!current || current.status === "cancelled") return;

        const metrics = buildDraftMetrics({
          workspacePath: workspace?.path,
          workspaceId: session.workspaceId,
          kind,
          scope,
          name: parsed.name,
          description: sanitizedDesc.sanitized,
          tags: parsed.tags,
          body: sanitizedBody.sanitized
        });

        const updated: EvolveDraftItem = {
          ...current,
          ...(childSessionId ? { childSessionId } : {}),
          nodeId: usedNode.id,
          modelId: usedModelId,
          status: "ready",
          name: parsed.name,
          slug: metrics.slug,
          description: sanitizedDesc.sanitized,
          tags: parsed.tags,
          body: sanitizedBody.sanitized,
          action: metrics.action,
          existingRaw: metrics.existingRaw,
          proposedRaw: metrics.proposedRaw,
          unifiedDiff: metrics.unifiedDiff,
          wordCount: metrics.wordCount,
          wordBudgetStatus: metrics.wordBudgetStatus,
          budgetWarning: metrics.budgetWarning,
          sanitizedSecretCount,
          sanitizedSecretNotes,
          secretWarningMatches: metrics.secretWarningMatches,
          updatedAt: deps.clock.now()
        };

        drafts.set(draftId, updated);
        persistDraftRow(updated);
        deps.onSessionEvolveUpdate?.(session.id, {
          sessionUpdate: "evolve_draft_updated",
          draft: updated
        });
        notifyState();
      } catch (err) {
        const current = drafts.get(draftId);
        if (!current || current.status === "cancelled" || closed) return;
        const safeErrMsg = deps.redact(err instanceof Error ? err.message : String(err));
        const failedChildId =
          recordedUserPrompt && deps.recordEvolveChildSession
            ? deps.recordEvolveChildSession({
                draftId,
                parentSessionId: session.id,
                workspaceId: session.workspaceId,
                skillUsed,
                nodeId: usedNode.id,
                modelId: usedModelId,
                systemPrompt: recordedSystemPrompt,
                userPrompt: recordedUserPrompt,
                responseText: `[Evolve sub-agent error] ${safeErrMsg}`,
                isError: true,
                startedAt: now
              })
            : undefined;
        const errored: EvolveDraftItem = {
          ...current,
          ...(failedChildId ? { childSessionId: failedChildId } : {}),
          status: "error",
          error: safeErrMsg,
          updatedAt: deps.clock.now()
        };
        drafts.set(draftId, errored);
        persistDraftRow(errored);
        deps.onSessionEvolveUpdate?.(session.id, {
          sessionUpdate: "evolve_draft_updated",
          draft: errored
        });
        notifyState();
      } finally {
        activeAbortControllers.delete(ac);
      }
    })();

    return initialDraft;
  }

  function previewDraftEdits(input: PreviewEvolveDraftInput): EvolveDraftItem {
    const existing = drafts.get(input.draftId);
    if (!existing) {
      throw new Error(`Evolve draft not found: ${input.draftId}`);
    }
    const workspace = deps.getWorkspaceById(existing.workspaceId);
    const kind = input.kind ?? existing.kind;
    const scope = input.scope;
    const tags = input.tags ?? existing.tags;

    const metrics = buildDraftMetrics({
      workspacePath: workspace?.path,
      workspaceId: existing.workspaceId,
      kind,
      scope,
      name: input.name,
      description: input.description,
      tags,
      body: input.body
    });

    const updated: EvolveDraftItem = {
      ...existing,
      kind,
      scope,
      name: input.name,
      slug: metrics.slug,
      description: input.description,
      tags,
      body: input.body,
      action: metrics.action,
      existingRaw: metrics.existingRaw,
      proposedRaw: metrics.proposedRaw,
      unifiedDiff: metrics.unifiedDiff,
      wordCount: metrics.wordCount,
      wordBudgetStatus: metrics.wordBudgetStatus,
      budgetWarning: metrics.budgetWarning,
      secretWarningMatches: metrics.secretWarningMatches,
      updatedAt: deps.clock.now()
    };
    drafts.set(existing.id, updated);
    persistDraftRow(updated);
    return updated;
  }

  function saveDraft(input: SaveEvolveDraftInput): SaveEvolveDraftResult {
    const draft = drafts.get(input.draftId);
    if (!draft) {
      throw new Error(`Evolve draft not found: ${input.draftId}`);
    }
    const workspace = deps.getWorkspaceById(draft.workspaceId);
    const kind = input.kind ?? draft.kind;
    const scope = input.scope;
    const hostSecrets = deps.getConfiguredHostSecrets();

    const itemsToWrite =
      Array.isArray(input.splitModules) && input.splitModules.length > 0
        ? input.splitModules.map((m) => ({
            name: m.name,
            description: m.description,
            tags: m.tags ?? input.tags ?? draft.tags,
            body: m.body
          }))
        : [
            {
              name: input.name,
              description: input.description,
              tags: input.tags ?? draft.tags,
              body: input.body
            }
          ];

    // Deterministic save-time secret scanner across all items before writing anything to disk
    const combinedWarnings = new Set<string>();
    for (const item of itemsToWrite) {
      const matches = detectDraftSecretWarnings(
        `${item.name}\n${item.description}\n${item.body}`,
        hostSecrets
      );
      for (const m of matches) combinedWarnings.add(m);
    }
    if (combinedWarnings.size > 0 && !input.confirmSecretWarning) {
      throw new CatalogSecretWarningError(Array.from(combinedWarnings));
    }

    const isSplit = Array.isArray(input.splitModules) && input.splitModules.length > 0;
    let supersededMonolithItem: CatalogItem | undefined;
    if (isSplit) {
      const catalogBefore = loadCatalog(deps.homeDir, workspace?.path, draft.workspaceId);
      const poolBefore = kind === "skill" ? catalogBefore.allSkills : catalogBefore.allMemories;
      const targetNameCandidates = [draft.name, input.name]
        .map((n) => n.trim().toLowerCase())
        .filter(Boolean);
      const targetSlugCandidates = new Set(
        [draft.slug, ...targetNameCandidates.map((n) => sanitizeSlug(n, "captured-item"))].filter(
          Boolean
        )
      );
      if (draft.action === "update" || targetNameCandidates.length > 0) {
        supersededMonolithItem = poolBefore.find(
          (item) =>
            item.scope === scope &&
            (targetNameCandidates.includes(item.name.toLowerCase()) ||
              targetSlugCandidates.has(item.slug))
        );
      }
    }

    const savedItems: CatalogItem[] = [];
    const now = deps.clock.now();

    for (const item of itemsToWrite) {
      const saved = saveCatalogItem(
        deps.homeDir,
        workspace?.path,
        {
          kind,
          scope,
          workspaceId: draft.workspaceId,
          name: item.name,
          description: item.description,
          tags: item.tags,
          body: item.body,
          confirmSecretWarning: input.confirmSecretWarning
        },
        { configuredHostSecrets: input.confirmSecretWarning ? [] : hostSecrets }
      );
      savedItems.push(saved);

      const action: EvolveEvolutionAction =
        input.actionOverride ?? (isSplit ? "split" : draft.action);
      deps.db
        .prepare(
          `INSERT INTO catalog_evolutions
            (id, session_id, workspace_id, kind, name, slug, scope, action, file_path, word_count, summary, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          `evo_${crypto.randomUUID().slice(0, 12)}`,
          draft.sessionId,
          draft.workspaceId,
          kind,
          saved.name,
          saved.slug,
          scope,
          action,
          saved.filePath,
          saved.wordCount,
          item.description || `${action} ${kind} ${saved.name}`,
          now
        );
    }

    // When splitting an existing monolith into focused sub-modules, delete the superseded original monolith file
    // if none of the newly written sub-modules reuses its exact file path!
    if (isSplit && supersededMonolithItem) {
      const origResolved = path.resolve(supersededMonolithItem.filePath);
      const overwrittenInPlace = savedItems.some(
        (s) => path.resolve(s.filePath) === origResolved
      );
      if (!overwrittenInPlace && fs.existsSync(origResolved)) {
        fs.rmSync(origResolved, { force: true });
        if (
          kind === "skill" &&
          path.basename(origResolved).toLowerCase() === "skill.md"
        ) {
          const skillDir = path.dirname(origResolved);
          try {
            if (fs.existsSync(skillDir) && fs.readdirSync(skillDir).length === 0) {
              fs.rmdirSync(skillDir);
            }
          } catch {
            // ignore non-empty skill dir with auxiliary scripts/references
          }
        }
      }
    }

    if (draft.suggestionId) {
      deps.db
        .prepare(`UPDATE evolve_suggestions SET captured_at = ? WHERE id = ?`)
        .run(now, draft.suggestionId);
    } else {
      // Mark active suggestions for this session as captured
      deps.db
        .prepare(
          `UPDATE evolve_suggestions SET captured_at = ? WHERE session_id = ? AND captured_at IS NULL`
        )
        .run(now, draft.sessionId);
    }

    const completedDraft: EvolveDraftItem = {
      ...draft,
      kind,
      scope,
      name: input.name,
      description: input.description,
      tags: input.tags ?? draft.tags,
      body: input.body,
      status: "saved",
      updatedAt: now
    };
    drafts.set(draft.id, completedDraft);
    persistDraftRow(completedDraft);

    const catalog = loadCatalog(deps.homeDir, workspace?.path, draft.workspaceId);
    const evolutions = listEvolutions(30);
    const suggestions = listActiveSuggestions();

    deps.onSessionEvolveUpdate?.(draft.sessionId, {
      sessionUpdate: "evolve_draft_updated",
      draft: completedDraft
    });
    notifyState();

    return {
      draft: completedDraft,
      savedItems,
      catalog,
      evolutions,
      suggestions
    };
  }

  function cancelDraft(draftId: string): boolean {
    const existing = drafts.get(draftId);
    if (!existing) return false;
    const cancelled: EvolveDraftItem = {
      ...existing,
      status: "cancelled",
      updatedAt: deps.clock.now()
    };
    drafts.delete(draftId);
    persistDraftRow(cancelled);
    deps.onSessionEvolveUpdate?.(existing.sessionId, {
      sessionUpdate: "evolve_draft_updated",
      draft: cancelled
    });
    notifyState();
    return true;
  }

  function dismissSuggestion(suggestionId: string): EvolveSuggestion[] {
    deps.db
      .prepare(`UPDATE evolve_suggestions SET dismissed = 1 WHERE id = ?`)
      .run(suggestionId);
    const remaining = listActiveSuggestions();
    notifyState();
    return remaining;
  }

  function recordSuggestion(params: {
    session: SessionSummary;
    turnEventId: string;
    kind: EvolveCaptureKind;
    reason: string;
    source: "jev_router" | "heuristic";
  }): EvolveSuggestion {
    const now = deps.clock.now();
    const suggestion: EvolveSuggestion = {
      id: `sug_${crypto.randomUUID().slice(0, 12)}`,
      sessionId: params.session.id,
      sessionTitle: params.session.title,
      workspaceId: params.session.workspaceId,
      turnEventId: params.turnEventId,
      suggestedKind: params.kind,
      reason: params.reason.replace(/\s+/g, " ").trim().slice(0, 180),
      source: params.source,
      dismissed: false,
      capturedAt: null,
      createdAt: now
    };

    deps.db
      .prepare(
        `INSERT INTO evolve_suggestions
          (id, session_id, session_title, workspace_id, turn_event_id, suggested_kind, reason, source, dismissed, captured_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`
      )
      .run(
        suggestion.id,
        suggestion.sessionId,
        suggestion.sessionTitle,
        suggestion.workspaceId,
        suggestion.turnEventId ?? null,
        suggestion.suggestedKind,
        suggestion.reason,
        suggestion.source,
        suggestion.createdAt
      );

    deps.onSessionEvolveUpdate?.(params.session.id, {
      sessionUpdate: "evolve_suggestion",
      suggestion
    });
    notifyState();
    return suggestion;
  }

  function runPostTurnWatcher(params: {
    session: SessionSummary;
    turnEvents: SessionEventRecord[];
    turnEventId: string;
  }): void {
    if (closed) return;
    // Skip watcher for child sub-agent sessions
    if (params.session.parentSessionId) return;

    const summary = extractFilteredTurnSummary(params.turnEvents);
    if (!summary.compactPromptText.trim()) return;

    const redactedSummaryText = deps.redact(summary.compactPromptText);
    const config = deps.readConfig();
    const nodes = deps.readNodes();
    const telemetry = deps.getTelemetrySnapshot();

    const applyColdHeuristicFallback = () => {
      const heuristic = evaluateColdRouterHeuristic(summary);
      if (heuristic?.shouldEvolve) {
        recordSuggestion({
          session: params.session,
          turnEventId: params.turnEventId,
          kind: heuristic.kind,
          reason: deps.redact(heuristic.reason),
          source: "heuristic"
        });
      }
    };

    if (!deps.jevRouter) {
      applyColdHeuristicFallback();
      return;
    }

    // Non-blocking async check on the always-warm local JEV Router (supports both /v1/systemone and OpenAI /v1/chat/completions)
    const ac = new AbortController();
    activeAbortControllers.add(ac);

    void (async () => {
      try {
        const decision = await deps.jevRouter!.checkEvolveOpportunity({
          redactedTurnSummary: redactedSummaryText,
          steerCount: summary.steerCount,
          errorRecoveryCount: summary.errorRecoveryCount,
          nodes,
          telemetry,
          config,
          signal: ac.signal
        });

        if (closed || ac.signal.aborted) return;

        if (!decision) {
          // Cold (`on_demand`), cloud-only, offline, or watcher disabled -> zero-cost local heuristic fallback
          applyColdHeuristicFallback();
          return;
        }

        if (decision.shouldEvolve && decision.reason.trim()) {
          recordSuggestion({
            session: params.session,
            turnEventId: params.turnEventId,
            kind: decision.kind,
            reason: deps.redact(decision.reason.trim()),
            source: "jev_router"
          });
        }
      } catch {
        if (closed || ac.signal.aborted) return;
        // Graceful fallback to zero-cost local heuristic if warm router fails
        applyColdHeuristicFallback();
      } finally {
        activeAbortControllers.delete(ac);
      }
    })();
  }

  return {
    getState,
    getDraft(draftId: string) {
      return drafts.get(draftId) ?? null;
    },
    listEvolutions,
    startCaptureDraft,
    previewDraftEdits,
    saveDraft,
    cancelDraft,
    dismissSuggestion,
    runPostTurnWatcher,
    close() {
      closed = true;
      for (const ac of activeAbortControllers) {
        ac.abort("engine_closed");
      }
      activeAbortControllers.clear();
    }
  };
}
