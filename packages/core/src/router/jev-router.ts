import fs from "node:fs";
import path from "node:path";
import {
  loadCatalog,
  loadOperatingModeContent,
  type CatalogItem
} from "../catalog/catalog-loader.js";
import { isBuiltinEvolveSkill } from "../evolve/builtin-skills.js";
import {
  buildChatCompletionsUrl,
  buildSystemOneUrl,
  resolveNodeAuthHeaders
} from "../fleet/http-completion.js";
import type {
  ClockAdapter,
  FetchAdapter,
  FleetTelemetrySnapshot
} from "../fleet/types.js";
import {
  TurnInterruptedError,
  type AgentHostConfig,
  type HardwareNodeConfig,
  type WorkspaceSummary
} from "../types.js";
import type {
  ClientContextHint,
  JevEscalationDecision,
  JevEvolveOpportunityDecision,
  JevRouteDecision,
  JevRouterResidency,
  ManualSeedPins,
  TaskComplexity
} from "./types.js";

export class JevRouterError extends Error {
  readonly isTimeout: boolean;
  readonly routerNodeId: string;
  readonly routerNodeName: string;
  readonly latencyMs: number;

  constructor(params: {
    message: string;
    isTimeout: boolean;
    routerNodeId: string;
    routerNodeName: string;
    latencyMs: number;
  }) {
    super(params.message);
    this.name = "JevRouterError";
    this.isTimeout = params.isTimeout;
    this.routerNodeId = params.routerNodeId;
    this.routerNodeName = params.routerNodeName;
    this.latencyMs = params.latencyMs;
  }
}

export interface RouterCandidateNode {
  id: string;
  name: string;
  shortName: string;
  tier: "small" | "medium" | "large";
  isCloud: boolean;
  status: string;
  activeSlots: number;
  maxSlots: number;
  loadedModels: string[];
}

export interface RouterCatalogSnapshot {
  workspaces: Array<{
    id: string;
    name: string;
    localOnly: boolean;
    description: string;
  }>;
  operatingModes: Array<{
    name: string;
    description: string;
  }>;
  skills: Array<{
    name: string;
    slug: string;
    description: string;
    tags: string[];
    scope: string;
    workspaceId?: string;
  }>;
  memories: Array<{
    name: string;
    slug: string;
    description: string;
    tags: string[];
    scope: string;
    workspaceId?: string;
  }>;
  mcpServers: Array<{
    id: string;
    name: string;
    description: string;
  }>;
}

export interface RouteSessionStartInput {
  prompt: string;
  currentWorkspaceId: string;
  workspaces: WorkspaceSummary[];
  nodes: HardwareNodeConfig[];
  telemetry: FleetTelemetrySnapshot;
  config: AgentHostConfig;
  clientContext?: ClientContextHint;
  manualSeed?: ManualSeedPins;
  signal?: AbortSignal;
  authorizeCloudRouter?: (
    node: HardwareNodeConfig,
    modelId: string
  ) => Promise<"approved" | "denied" | "interrupted">;
}

export interface CheckSmallTaskEscalationInput {
  followUpPrompt: string;
  priorTurnSummary: string;
  workspace: WorkspaceSummary;
  currentNodeId: string;
  currentModelId: string;
  nodes: HardwareNodeConfig[];
  telemetry: FleetTelemetrySnapshot;
  config: AgentHostConfig;
  signal?: AbortSignal;
  authorizeCloudRouter?: (
    node: HardwareNodeConfig,
    modelId: string
  ) => Promise<"approved" | "denied" | "interrupted">;
}

export interface CheckEvolveOpportunityInput {
  redactedTurnSummary: string;
  steerCount?: number;
  errorRecoveryCount?: number;
  nodes: HardwareNodeConfig[];
  telemetry: FleetTelemetrySnapshot;
  config: AgentHostConfig;
  signal?: AbortSignal;
}

export interface ResolvedRouterTarget {
  configured: boolean;
  node?: HardwareNodeConfig;
  modelId?: string;
  missingNodeId?: string;
  usedCloudFallback?: boolean;
}

function summarizeFirstLine(markdown: string | null | undefined, fallback: string): string {
  if (!markdown) return fallback;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    const cleaned = trimmed.replace(/^[-*]\s+/, "");
    if (cleaned) {
      return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
    }
  }
  return fallback;
}

function readWorkspaceOneLine(wsPath: string, localOnly: boolean): string {
  const candidates = [
    path.join(wsPath, ".harness", "AGENTS.md"),
    path.join(wsPath, "AGENTS.md")
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        return summarizeFirstLine(
          fs.readFileSync(candidate, "utf8"),
          localOnly ? "Local-Only project workspace" : "Project workspace"
        );
      } catch {
        // ignore read error
      }
    }
  }
  return localOnly ? "Local-Only workspace" : "Standard workspace";
}

function extractFirstJsonObject(rawText: string): Record<string, unknown> {
  const withoutThink = rawText.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = withoutThink.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : withoutThink).trim();

  try {
    const direct = JSON.parse(candidate);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // try brace extraction below
  }

  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const slice = candidate.slice(firstBrace, lastBrace + 1);
    const parsed = JSON.parse(slice);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  }

  throw new Error("JEV Router response did not contain a valid JSON decision object");
}

function parseCompletionPayload(rawBody: string, contentType: string): string {
  const trimmed = rawBody.trim();
  if (contentType.includes("text/event-stream") || trimmed.startsWith("data:")) {
    let acc = "";
    for (const line of rawBody.split(/\r?\n/)) {
      const l = line.trim();
      if (!l.startsWith("data:")) continue;
      const dataStr = l.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") continue;
      try {
        const chunk = JSON.parse(dataStr) as {
          choices?: Array<{
            delta?: { content?: string };
            message?: { content?: string };
          }>;
        };
        const piece =
          chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content ?? "";
        if (piece) acc += piece;
      } catch {
        // ignore non-json SSE comment/frame
      }
    }
    return acc;
  }

  const parsed = JSON.parse(trimmed) as {
    choices?: Array<{
      message?: { content?: string };
      delta?: { content?: string };
      text?: string;
    }>;
  };
  return (
    parsed.choices?.[0]?.message?.content ??
    parsed.choices?.[0]?.delta?.content ??
    parsed.choices?.[0]?.text ??
    ""
  );
}

const TIER_RANK: Record<"small" | "medium" | "large", number> = {
  small: 0,
  medium: 1,
  large: 2
};

function selectCandidateForComplexity(
  candidates: RouterCandidateNode[],
  complexity: TaskComplexity,
  requestedNodeId: string,
  defaultNodeId: string
): RouterCandidateNode | undefined {
  if (candidates.length === 0) return undefined;

  if (complexity === "small") {
    const minRank = Math.min(...candidates.map((c) => TIER_RANK[c.tier]));
    const lightestTier = candidates.filter((c) => TIER_RANK[c.tier] === minRank);
    const requested = candidates.find((c) => c.id === requestedNodeId);
    if (requested && TIER_RANK[requested.tier] === minRank) {
      return requested;
    }
    return (
      lightestTier.find((c) => !c.isCloud && c.id === defaultNodeId) ??
      lightestTier.find((c) => !c.isCloud) ??
      lightestTier[0]
    );
  }

  if (complexity === "large") {
    const maxRank = Math.max(...candidates.map((c) => TIER_RANK[c.tier]));
    const heaviestTier = candidates.filter((c) => TIER_RANK[c.tier] === maxRank);
    const requested = candidates.find((c) => c.id === requestedNodeId);
    if (requested && TIER_RANK[requested.tier] === maxRank) {
      return requested;
    }
    return (
      heaviestTier.find((c) => !c.isCloud && c.id === defaultNodeId) ??
      heaviestTier.find((c) => !c.isCloud) ??
      heaviestTier[0]
    );
  }

  const requested = candidates.find((c) => c.id === requestedNodeId);
  if (requested) return requested;
  const mediumTier = candidates.filter((c) => c.tier === "medium");
  if (mediumTier.length > 0) {
    return (
      mediumTier.find((c) => !c.isCloud && c.id === defaultNodeId) ??
      mediumTier.find((c) => !c.isCloud) ??
      mediumTier[0]
    );
  }

  return (
    candidates.find((c) => c.id === defaultNodeId) ??
    candidates[0]
  );
}

function normalizeComplexity(val: unknown, fallbackTier?: "small" | "medium" | "large"): TaskComplexity {
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (lower === "small" || lower === "medium" || lower === "large") {
      return lower;
    }
  }
  return fallbackTier ?? "medium";
}

function resolveCatalogItemNames(
  requested: unknown,
  pool: CatalogItem[],
  pinned: string[] | undefined,
  excludeBuiltinEvolveForUnpinned = false
): string[] {
  const out = new Set<string>();
  const matchOne = (raw: string, allowBuiltinEvolve: boolean): string | null => {
    const needle = raw.trim();
    if (!needle) return null;
    const candidates = allowBuiltinEvolve
      ? pool
      : pool.filter((i) => !isBuiltinEvolveSkill(i.name) && !isBuiltinEvolveSkill(i.slug));
    const exact = candidates.find((i) => i.name === needle || i.slug === needle);
    if (exact) return exact.name;
    const ci = candidates.find(
      (i) =>
        i.name.toLowerCase() === needle.toLowerCase() ||
        i.slug.toLowerCase() === needle.toLowerCase()
    );
    return ci ? ci.name : null;
  };

  for (const pin of pinned ?? []) {
    const matched = matchOne(pin, true);
    if (matched) out.add(matched);
  }
  if (Array.isArray(requested)) {
    for (const item of requested) {
      if (typeof item === "string") {
        const matched = matchOne(item, !excludeBuiltinEvolveForUnpinned);
        if (matched) out.add(matched);
      }
    }
  }

  return Array.from(out).sort((a, b) => a.localeCompare(b));
}

export function resolveConfiguredRouterNode(
  config: AgentHostConfig,
  nodes: HardwareNodeConfig[]
): ResolvedRouterTarget {
  const explicitId = config.jevRouterNodeId?.trim();
  if (explicitId) {
    const found = nodes.find((n) => n.id === explicitId);
    if (!found) {
      return { configured: true, missingNodeId: explicitId };
    }
    const modelId =
      config.jevRouterModelId?.trim() || found.defaultModel || found.loadedModels[0] || "";
    return { configured: true, node: found, modelId };
  }

  const sidecar = nodes.find(
    (n) => !n.isCloud && n.capabilities.includes("llm") && n.selectableAsPrimary === false
  );
  if (sidecar) {
    const modelId =
      config.jevRouterModelId?.trim() || sidecar.defaultModel || sidecar.loadedModels[0] || "";
    return { configured: true, node: sidecar, modelId };
  }

  const fallbackId = config.jevRouterCloudFallbackNodeId?.trim();
  if (fallbackId) {
    const foundFallback = nodes.find((n) => n.id === fallbackId && n.capabilities.includes("llm"));
    if (!foundFallback) {
      return { configured: true, missingNodeId: fallbackId };
    }
    const modelId =
      config.jevRouterCloudFallbackModelId?.trim() ||
      config.jevRouterModelId?.trim() ||
      foundFallback.defaultModel ||
      foundFallback.loadedModels[0] ||
      "";
    return {
      configured: true,
      node: foundFallback,
      modelId,
      usedCloudFallback: Boolean(foundFallback.isCloud)
    };
  }

  return { configured: false };
}

export function buildLoadedOnlyPrimaryCandidates(
  nodes: HardwareNodeConfig[],
  telemetry: FleetTelemetrySnapshot,
  isLocalOnly: boolean
): RouterCandidateNode[] {
  const liveById = new Map(telemetry.nodes.map((t) => [t.nodeId, t]));
  const eligible = nodes.filter(
    (n) =>
      n.capabilities.includes("llm") &&
      n.selectableAsPrimary !== false &&
      (!isLocalOnly || !n.isCloud)
  );

  const candidates: RouterCandidateNode[] = [];
  for (const node of eligible) {
    const live = liveById.get(node.id);
    if (live && (live.status === "offline" || live.status === "locked")) {
      continue;
    }

    let loadedModels: string[];
    if (live && live.lastPolledAt !== null && !node.isCloud) {
      // Strictly trust live polled VRAM telemetry for local nodes (empty VRAM => 0 loaded models)
      loadedModels = live.loadedModels;
    } else if (live && live.loadedModels.length > 0) {
      loadedModels = live.loadedModels;
    } else if (node.loadedModels.length > 0) {
      loadedModels = node.loadedModels;
    } else if (node.defaultModel) {
      loadedModels = [node.defaultModel];
    } else {
      loadedModels = [];
    }

    if (loadedModels.length === 0) continue;

    candidates.push({
      id: node.id,
      name: node.name,
      shortName: node.shortName,
      tier: node.tier,
      isCloud: Boolean(node.isCloud),
      status: live?.status ?? "online",
      activeSlots: live?.activeSlots ?? 0,
      maxSlots: live?.maxSlots ?? node.maxSlots,
      loadedModels: [...loadedModels]
    });
  }

  return candidates;
}

export interface JevRouter {
  buildCatalogSnapshot(
    workspaces: WorkspaceSummary[],
    pinnedWorkspaceId: string | undefined,
    currentWorkspaceId: string
  ): RouterCatalogSnapshot;
  routeSessionStart(input: RouteSessionStartInput): Promise<{
    decision: JevRouteDecision;
    candidateCatalog: Record<string, unknown>;
  }>;
  checkSmallTaskEscalation(input: CheckSmallTaskEscalationInput): Promise<JevEscalationDecision>;
  checkEvolveOpportunity(
    input: CheckEvolveOpportunityInput
  ): Promise<JevEvolveOpportunityDecision | null>;
}

type SystemOneQuestionSpec =
  | {
      type: "choice";
      instructions: string;
      criteria: Record<string, string | null>;
    }
  | {
      type: "noul";
      instructions: string;
    };

interface SystemOneChoiceAnswer {
  type?: "choice";
  choice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
}

interface SystemOneNoulAnswer {
  type?: "noul";
  noul?: number;
}

type SystemOneAnswer = SystemOneChoiceAnswer & SystemOneNoulAnswer;

interface SystemOneResponsePayload {
  model?: string;
  answers?: Record<string, SystemOneAnswer>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
}

const SYSTEM_ONE_MODEL_PATTERN = /^(h2o-lightning|kev|clef|laya|winnow|lev)/i;
const MAX_SYSTEM_ONE_NOUL_QUESTIONS = 24;

export const ROUTER_PROMPT_MAX_CHARS = 2400;
export const ROUTER_PROMPT_HEAD_CHARS = 1600;
export const ROUTER_PROMPT_TAIL_CHARS = 600;
export const ROUTER_PROMPT_TRUNCATION_MARKER = "\n…[middle truncated for fast routing]…\n";

export function excerptPromptForRouting(prompt: string): string {
  if (prompt.length <= ROUTER_PROMPT_MAX_CHARS) {
    return prompt;
  }
  return (
    prompt.slice(0, ROUTER_PROMPT_HEAD_CHARS) +
    ROUTER_PROMPT_TRUNCATION_MARKER +
    prompt.slice(prompt.length - ROUTER_PROMPT_TAIL_CHARS)
  );
}

function resolveRouterTimeoutMs(config: AgentHostConfig): number {
  if (
    typeof config.jevRouterTimeoutMs === "number" &&
    Number.isFinite(config.jevRouterTimeoutMs) &&
    config.jevRouterTimeoutMs > 0
  ) {
    return Math.round(config.jevRouterTimeoutMs);
  }
  return 0;
}

function scoreCandidateRelevance(promptLower: string, name: string, description: string, tags: string[] = []): number {
  let score = 0;
  const nameLower = name.toLowerCase();
  if (promptLower.includes(nameLower)) score += 6;
  for (const tag of tags) {
    if (tag && promptLower.includes(tag.toLowerCase())) score += 3;
  }
  for (const word of `${nameLower} ${description.toLowerCase()}`.split(/[^a-z0-9]+/)) {
    if (word.length >= 4 && promptLower.includes(word)) {
      score += 1;
    }
  }
  return score;
}

export function createJevRouter(options: {
  homeDir: string;
  clock: ClockAdapter;
  fetchImpl?: FetchAdapter;
  listEnabledMcpServers?: () => Array<{ id: string; name: string; description: string }>;
  withRouterExecution?: <T>(
    node: HardwareNodeConfig,
    residency: JevRouterResidency,
    fn: () => Promise<T>
  ) => Promise<T>;
}): JevRouter {
  const { homeDir, clock } = options;
  const fetchFn: FetchAdapter = options.fetchImpl ?? fetch;
  const workspacesDir = path.join(homeDir, "workspaces");
  const strictOpenAiNodeIds = new Set<string>(["managed-jev-router"]);
  const chatOnlyTargets = new Set<string>();

  function shouldTrySystemOne(node: HardwareNodeConfig, modelId: string): boolean {
    const cacheKey = `${node.endpoint.replace(/\/+$/, "")}::${modelId}`;
    if (chatOnlyTargets.has(cacheKey)) return false;
    return (
      node.id === "managed-jev-router" ||
      SYSTEM_ONE_MODEL_PATTERN.test(modelId.trim())
    );
  }

  function markChatOnlyTarget(node: HardwareNodeConfig, modelId: string): void {
    chatOnlyTargets.add(`${node.endpoint.replace(/\/+$/, "")}::${modelId}`);
  }

  async function postSystemOneRaw(params: {
    node: HardwareNodeConfig;
    modelId: string;
    state: Record<string, unknown>;
    questions: Record<string, SystemOneQuestionSpec>;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<
    | { kind: "ok"; answers: Record<string, SystemOneAnswer>; latencyMs: number }
    | { kind: "unsupported" }
  > {
    if (params.signal?.aborted) {
      throw new TurnInterruptedError();
    }
    const startMs = clock.now();
    const url = buildSystemOneUrl(params.node.endpoint);

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    params.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const headers = resolveNodeAuthHeaders(params.node);

    const timeoutPromise =
      params.timeoutMs > 0
        ? clock.sleep(params.timeoutMs).then(() => {
            if (params.signal?.aborted) {
              throw new TurnInterruptedError();
            }
            timedOut = true;
            controller.abort();
            throw new JevRouterError({
              message: `Decision Router timed out after ${params.timeoutMs}ms on ${params.node.name}`,
              isTimeout: true,
              routerNodeId: params.node.id,
              routerNodeName: params.node.name,
              latencyMs: Math.max(1, clock.now() - startMs)
            });
          })
        : null;

    const fetchPromise = (async (): Promise<
      | { kind: "ok"; answers: Record<string, SystemOneAnswer>; latencyMs: number }
      | { kind: "unsupported" }
    > => {
      let res: Response;
      try {
        res = await fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: params.modelId,
            state: params.state,
            questions: params.questions
          }),
          signal: controller.signal
        });
      } catch (err) {
        if (params.signal?.aborted) {
          throw new TurnInterruptedError();
        }
        if (timedOut) {
          throw new JevRouterError({
            message: `Decision Router timed out after ${params.timeoutMs}ms on ${params.node.name}`,
            isTimeout: true,
            routerNodeId: params.node.id,
            routerNodeName: params.node.name,
            latencyMs: Math.max(1, clock.now() - startMs)
          });
        }
        throw new JevRouterError({
          message: `Decision Router unreachable on ${params.node.name}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          isTimeout: false,
          routerNodeId: params.node.id,
          routerNodeName: params.node.name,
          latencyMs: Math.max(1, clock.now() - startMs)
        });
      }

      if (params.signal?.aborted) {
        throw new TurnInterruptedError();
      }

      // HTTP 404/405/501 means target server/model is an OpenAI generative endpoint rather than a System One decision model
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        markChatOnlyTarget(params.node, params.modelId);
        return { kind: "unsupported" };
      }

      const bodyText = await res.text();
      if (!res.ok) {
        throw new JevRouterError({
          message: `JEV Router HTTP ${res.status} on ${params.node.name}: ${bodyText.slice(0, 180)}`,
          isTimeout: false,
          routerNodeId: params.node.id,
          routerNodeName: params.node.name,
          latencyMs: Math.max(1, clock.now() - startMs)
        });
      }

      let parsed: SystemOneResponsePayload & { choices?: unknown };
      try {
        parsed = JSON.parse(bodyText) as SystemOneResponsePayload & { choices?: unknown };
      } catch (err) {
        throw new JevRouterError({
          message: `JEV Router (/v1/systemone) returned invalid JSON on ${params.node.name}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          isTimeout: false,
          routerNodeId: params.node.id,
          routerNodeName: params.node.name,
          latencyMs: Math.max(1, clock.now() - startMs)
        });
      }

      if (!parsed || typeof parsed.answers !== "object" || parsed.answers === null) {
        if (Array.isArray(parsed?.choices)) {
          markChatOnlyTarget(params.node, params.modelId);
          return { kind: "unsupported" };
        }
        throw new JevRouterError({
          message: `JEV Router (/v1/systemone) response missing 'answers' object on ${params.node.name}`,
          isTimeout: false,
          routerNodeId: params.node.id,
          routerNodeName: params.node.name,
          latencyMs: Math.max(1, clock.now() - startMs)
        });
      }

      return {
        kind: "ok",
        answers: parsed.answers,
        latencyMs: Math.max(1, clock.now() - startMs)
      };
    })();

    try {
      return timeoutPromise ? await Promise.race([fetchPromise, timeoutPromise]) : await fetchPromise;
    } finally {
      params.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async function callRouterChatCompletion(params: {
    node: HardwareNodeConfig;
    modelId: string;
    systemInstruction: string;
    userPayload: Record<string, unknown>;
    timeoutMs: number;
    residency: JevRouterResidency;
    signal?: AbortSignal;
    skipRouterExecutionLease?: boolean;
  }): Promise<{ rawContent: string; parsed: Record<string, unknown>; latencyMs: number }> {
    if (params.signal?.aborted) {
      throw new TurnInterruptedError();
    }
    const startMs = clock.now();
    const url = buildChatCompletionsUrl(params.node.endpoint);

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => {
      controller.abort();
    };
    params.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const headers = resolveNodeAuthHeaders(params.node);

    const baseRequestBody = {
      model: params.modelId,
      stream: false,
      temperature: 0,
      max_tokens: 256,
      messages: [
        { role: "system", content: params.systemInstruction },
        { role: "user", content: JSON.stringify(params.userPayload) }
      ]
    };
    const sendWithKeepAlive =
      !params.node.isCloud && !strictOpenAiNodeIds.has(params.node.id);
    const initialBody = sendWithKeepAlive
      ? { ...baseRequestBody, keep_alive: params.residency === "on_demand" ? 0 : -1 }
      : baseRequestBody;

    const timeoutPromise =
      params.timeoutMs > 0
        ? clock.sleep(params.timeoutMs).then(() => {
            if (params.signal?.aborted) {
              throw new TurnInterruptedError();
            }
            timedOut = true;
            controller.abort();
            throw new JevRouterError({
              message: `Decision Router timed out after ${params.timeoutMs}ms on ${params.node.name}`,
              isTimeout: true,
              routerNodeId: params.node.id,
              routerNodeName: params.node.name,
              latencyMs: Math.max(1, clock.now() - startMs)
            });
          })
        : null;

    const fetchPromise = (async () => {
      const executePost = async (payloadBody: Record<string, unknown>): Promise<Response> => {
        try {
          return await fetchFn(url, {
            method: "POST",
            headers,
            body: JSON.stringify(payloadBody),
            signal: controller.signal
          });
        } catch (err) {
          if (params.signal?.aborted) {
            throw new TurnInterruptedError();
          }
          if (timedOut) {
            throw new JevRouterError({
              message: `Decision Router timed out after ${params.timeoutMs}ms on ${params.node.name}`,
              isTimeout: true,
              routerNodeId: params.node.id,
              routerNodeName: params.node.name,
              latencyMs: Math.max(1, clock.now() - startMs)
            });
          }
          throw new JevRouterError({
            message: `Decision Router unreachable on ${params.node.name}: ${
              err instanceof Error ? err.message : String(err)
            }`,
            isTimeout: false,
            routerNodeId: params.node.id,
            routerNodeName: params.node.name,
            latencyMs: Math.max(1, clock.now() - startMs)
          });
        }
      };

      let res = await executePost(initialBody);
      if (params.signal?.aborted) {
        throw new TurnInterruptedError();
      }

      // Retry once without Ollama-specific `keep_alive` if a strict OpenAI/vLLM/TensorRT-LLM local server rejected it with HTTP 400/422
      if (sendWithKeepAlive && (res.status === 400 || res.status === 422)) {
        strictOpenAiNodeIds.add(params.node.id);
        res = await executePost(baseRequestBody);
        if (params.signal?.aborted) {
          throw new TurnInterruptedError();
        }
      }

      const bodyText = await res.text();
      if (!res.ok) {
        throw new JevRouterError({
          message: `JEV Router HTTP ${res.status} on ${params.node.name}: ${bodyText.slice(0, 180)}`,
          isTimeout: false,
          routerNodeId: params.node.id,
          routerNodeName: params.node.name,
          latencyMs: Math.max(1, clock.now() - startMs)
        });
      }

      const contentType = res.headers.get("content-type") ?? "";
      let rawContent: string;
      let parsed: Record<string, unknown>;
      try {
        rawContent = parseCompletionPayload(bodyText, contentType);
        parsed = extractFirstJsonObject(rawContent);
      } catch (err) {
        throw new JevRouterError({
          message: `JEV Router returned invalid JSON on ${params.node.name}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          isTimeout: false,
          routerNodeId: params.node.id,
          routerNodeName: params.node.name,
          latencyMs: Math.max(1, clock.now() - startMs)
        });
      }

      return {
        rawContent,
        parsed,
        latencyMs: Math.max(1, clock.now() - startMs)
      };
    })();

    const runCompletion = () =>
      timeoutPromise ? Promise.race([fetchPromise, timeoutPromise]) : fetchPromise;
    try {
      if (!params.skipRouterExecutionLease && options.withRouterExecution) {
        return await options.withRouterExecution(params.node, params.residency, runCompletion);
      }
      return await runCompletion();
    } finally {
      params.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  function callRouterChatCompletionWithoutLease(params: {
    node: HardwareNodeConfig;
    modelId: string;
    systemInstruction: string;
    userPayload: Record<string, unknown>;
    timeoutMs: number;
    residency: JevRouterResidency;
    signal?: AbortSignal;
  }) {
    return callRouterChatCompletion({
      ...params,
      skipRouterExecutionLease: true
    });
  }

  function buildCatalogSnapshotForRouting(
    workspaces: WorkspaceSummary[],
    pinnedWorkspaceId: string | undefined,
    currentWorkspaceId: string
  ): RouterCatalogSnapshot {
    const targetWorkspaces = pinnedWorkspaceId
      ? workspaces.filter((w) => w.id === pinnedWorkspaceId)
      : workspaces;

    const primaryWsId = pinnedWorkspaceId ?? currentWorkspaceId;
    const primaryWsPath = path.join(workspacesDir, primaryWsId);
    const primaryCatalog = loadCatalog(
      homeDir,
      fs.existsSync(primaryWsPath) ? primaryWsPath : undefined,
      primaryWsId
    );

    const skillMap = new Map<string, RouterCatalogSnapshot["skills"][number]>();
    const memoryMap = new Map<string, RouterCatalogSnapshot["memories"][number]>();
    const modeSet = new Set<string>(primaryCatalog.operatingModes);

    for (const s of primaryCatalog.skills) {
      if (s.disableModelInvocation || isBuiltinEvolveSkill(s.name) || isBuiltinEvolveSkill(s.slug)) {
        continue;
      }
      skillMap.set(`${s.scope}:${s.workspaceId ?? ""}:${s.name}`, {
        name: s.name,
        slug: s.slug,
        description: s.description || "Procedural skill",
        tags: s.tags,
        scope: s.scope,
        ...(s.workspaceId ? { workspaceId: s.workspaceId } : {})
      });
    }
    for (const m of primaryCatalog.memories) {
      memoryMap.set(`${m.scope}:${m.workspaceId ?? ""}:${m.name}`, {
        name: m.name,
        slug: m.slug,
        description: m.description || "Topic-scoped memory module",
        tags: m.tags,
        scope: m.scope,
        ...(m.workspaceId ? { workspaceId: m.workspaceId } : {})
      });
    }

    if (!pinnedWorkspaceId) {
      for (const ws of targetWorkspaces) {
        if (ws.id === primaryWsId) continue;
        const cat = loadCatalog(homeDir, ws.path, ws.id);
        for (const mode of cat.operatingModes) modeSet.add(mode);
        for (const s of cat.skills) {
          if (s.disableModelInvocation || isBuiltinEvolveSkill(s.name) || isBuiltinEvolveSkill(s.slug)) {
            continue;
          }
          if (s.scope === "workspace") {
            skillMap.set(`workspace:${ws.id}:${s.name}`, {
              name: s.name,
              slug: s.slug,
              description: s.description || "Workspace procedural skill",
              tags: s.tags,
              scope: "workspace",
              workspaceId: ws.id
            });
          }
        }
        for (const m of cat.memories) {
          if (m.scope === "workspace") {
            memoryMap.set(`workspace:${ws.id}:${m.name}`, {
              name: m.name,
              slug: m.slug,
              description: m.description || "Workspace memory module",
              tags: m.tags,
              scope: "workspace",
              workspaceId: ws.id
            });
          }
        }
      }
    }

    const operatingModes = Array.from(modeSet)
      .sort((a, b) => a.localeCompare(b))
      .map((mode) => ({
        name: mode,
        description:
          mode === "default"
            ? summarizeFirstLine(
                loadOperatingModeContent(homeDir, primaryWsPath, "default"),
                "General-purpose default workbench operating mode"
              )
            : summarizeFirstLine(
                loadOperatingModeContent(homeDir, primaryWsPath, mode),
                `Operating mode: ${mode}`
              )
      }));

    return {
      workspaces: targetWorkspaces.map((w) => ({
        id: w.id,
        name: w.name,
        localOnly: w.localOnly,
        description: readWorkspaceOneLine(w.path, w.localOnly)
      })),
      operatingModes,
      skills: Array.from(skillMap.values()),
      memories: Array.from(memoryMap.values()),
      mcpServers: (options.listEnabledMcpServers ? options.listEnabledMcpServers() : []).map(
        (m) => ({
          id: m.id,
          name: m.name,
          description: m.description
        })
      )
    };
  }

  return {
    buildCatalogSnapshot: buildCatalogSnapshotForRouting,

    async routeSessionStart(input: RouteSessionStartInput) {
      const target = resolveConfiguredRouterNode(input.config, input.nodes);
      if (!target.configured) {
        throw new JevRouterError({
          message: "No JEV Router Hardware Node is configured",
          isTimeout: false,
          routerNodeId: "unconfigured",
          routerNodeName: "Unconfigured Router",
          latencyMs: 0
        });
      }
      if (!target.node) {
        throw new JevRouterError({
          message: `Configured JEV Router node '${target.missingNodeId}' was not found in nodes.json`,
          isTimeout: false,
          routerNodeId: target.missingNodeId ?? "missing",
          routerNodeName: target.missingNodeId ?? "Missing Router Node",
          latencyMs: 0
        });
      }

      const pinnedWsId = input.manualSeed?.workspaceId?.trim() || undefined;
      const pinnedWs = pinnedWsId
        ? input.workspaces.find((w) => w.id === pinnedWsId)
        : undefined;
      const currentWs = input.workspaces.find((w) => w.id === input.currentWorkspaceId);
      const effectiveLocalOnlyForRouter = Boolean(pinnedWs?.localOnly || currentWs?.localOnly);
      const cloudSafeWorkspaces = input.workspaces.filter((w) => !w.localOnly);
      const routingPrompt = excerptPromptForRouting(input.prompt);

      const preparePayloadForNode = (routerNode: HardwareNodeConfig) => {
        if (routerNode.isCloud) {
          if (effectiveLocalOnlyForRouter || cloudSafeWorkspaces.length === 0) {
            throw new JevRouterError({
              message: `Decision Router node '${routerNode.name}' is a cloud node and blocked by Local-Only Workspace lock`,
              isTimeout: false,
              routerNodeId: routerNode.id,
              routerNodeName: routerNode.name,
              latencyMs: 0
            });
          }
          const safeCurrentWsId = cloudSafeWorkspaces.some(
            (w) => w.id === input.currentWorkspaceId
          )
            ? input.currentWorkspaceId
            : cloudSafeWorkspaces[0].id;
          const safePinnedWsId =
            pinnedWsId && cloudSafeWorkspaces.some((w) => w.id === pinnedWsId)
              ? pinnedWsId
              : undefined;
          const nodesSnap = buildLoadedOnlyPrimaryCandidates(
            input.nodes,
            input.telemetry,
            false
          );
          const catalogSnap = buildCatalogSnapshotForRouting(
            cloudSafeWorkspaces,
            safePinnedWsId,
            safeCurrentWsId
          );
          return {
            liveNodes: nodesSnap,
            catalogSummary: catalogSnap,
            userPayload: {
              task: "session_start_route",
              prompt: routingPrompt,
              ...(input.clientContext !== undefined ? { clientContext: input.clientContext } : {}),
              ...(input.manualSeed ? { manualSeed: input.manualSeed } : {}),
              liveNodes: nodesSnap,
              catalog: catalogSnap
            }
          };
        }

        const nodesSnap = buildLoadedOnlyPrimaryCandidates(
          input.nodes,
          input.telemetry,
          effectiveLocalOnlyForRouter
        );
        const catalogSnap = buildCatalogSnapshotForRouting(
          input.workspaces,
          pinnedWsId,
          input.currentWorkspaceId
        );
        return {
          liveNodes: nodesSnap,
          catalogSummary: catalogSnap,
          userPayload: {
            task: "session_start_route",
            prompt: routingPrompt,
            ...(input.clientContext !== undefined ? { clientContext: input.clientContext } : {}),
            ...(input.manualSeed ? { manualSeed: input.manualSeed } : {}),
            liveNodes: nodesSnap,
            catalog: catalogSnap
          }
        };
      };

      const ensureCloudAuthorized = async (
        routerNode: HardwareNodeConfig,
        routerModelId: string
      ): Promise<void> => {
        if (!routerNode.isCloud || !input.authorizeCloudRouter) return;
        const gateOutcome = await input.authorizeCloudRouter(routerNode, routerModelId);
        if (gateOutcome === "interrupted" || input.signal?.aborted) {
          throw new TurnInterruptedError();
        }
        if (gateOutcome === "denied") {
          throw new JevRouterError({
            message: `Cloud JEV Router '${routerNode.name}' was declined by user; staying local`,
            isTimeout: false,
            routerNodeId: routerNode.id,
            routerNodeName: routerNode.name,
            latencyMs: 0
          });
        }
      };

      const systemInstruction =
        "You are the Zivatron Decision Router (Auto-Seed). Inspect the opening prompt, optional clientContext, optional manualSeed pins, liveNodes (loaded-only models), and 1-line catalog descriptions (including enabled MCP servers). " +
        "For complexity 'small', always pick the lightest available primary tier (small -> medium -> large). " +
        "Respond ONLY with compact JSON: {\"workspaceId\":string,\"operatingMode\":string,\"nodeId\":string,\"modelId\":string,\"complexity\":\"small\"|\"medium\"|\"large\",\"skillIds\":string[],\"memoryIds\":string[],\"mcpServerIds\":string[],\"reason\":string}.";

      const timeoutMs = resolveRouterTimeoutMs(input.config);
      const residency: JevRouterResidency =
        input.config.jevRouterResidency === "on_demand" ? "on_demand" : "always_warm";

      const buildSystemOneRouteRequest = (prepared: {
        liveNodes: RouterCandidateNode[];
        catalogSummary: RouterCatalogSnapshot;
      }): {
        state: Record<string, unknown>;
        questions: Record<string, SystemOneQuestionSpec>;
      } => {
        const questions: Record<string, SystemOneQuestionSpec> = {};
        const hasPinnedNode = Boolean(input.manualSeed?.nodeId?.trim());
        const hasPinnedMode = Boolean(input.manualSeed?.operatingMode?.trim());

        if (!hasPinnedNode) {
          questions.complexity = {
            type: "choice",
            instructions:
              "Select the reasoning and execution complexity tier required for the user's request.",
            criteria: {
              small: "Quick factual Q&A, simple formatting, or single-step lookup",
              medium:
                "Multi-step coding, file editing, tool orchestration, or business analysis",
              large:
                "Deep architecture, hard debugging, multi-file refactor, or high-stakes reasoning"
            }
          };
        }

        if (!pinnedWsId && prepared.catalogSummary.workspaces.length > 1) {
          questions.workspaceId = {
            type: "choice",
            instructions: "Select the best matching workspace for the user's request.",
            criteria: Object.fromEntries(
              prepared.catalogSummary.workspaces.map((w) => [w.id, w.description])
            )
          };
        }

        if (!hasPinnedMode && prepared.catalogSummary.operatingModes.length > 1) {
          questions.operatingMode = {
            type: "choice",
            instructions: "Select the best operating mode for the user's request.",
            criteria: Object.fromEntries(
              prepared.catalogSummary.operatingModes.map((m) => [m.name, m.description])
            )
          };
        }

        if (!hasPinnedNode) {
          const nodeModelCriteria: Record<string, string> = {};
          for (const cand of prepared.liveNodes) {
            const freeSlots = Math.max(0, cand.maxSlots - cand.activeSlots);
            for (const mid of cand.loadedModels) {
              nodeModelCriteria[`${cand.id}::${mid}`] =
                `tier=${cand.tier}, local=${!cand.isCloud}, freeSlots=${freeSlots}/${cand.maxSlots}`;
            }
          }
          if (Object.keys(nodeModelCriteria).length > 1) {
            questions.nodeModel = {
              type: "choice",
              instructions:
                "Select the best loaded Hardware Node and model pair for this request.",
              criteria: nodeModelCriteria
            };
          }
        }

        const pinnedSkillLower = new Set(
          (input.manualSeed?.activeSkills ?? []).map((s) => s.trim().toLowerCase())
        );
        const pinnedMemLower = new Set(
          (input.manualSeed?.activeMemories ?? []).map((m) => m.trim().toLowerCase())
        );
        const pinnedMcpLower = new Set(
          (input.manualSeed?.activeMcpServers ?? []).map((m) => m.trim().toLowerCase())
        );

        const promptLower = routingPrompt.toLowerCase();
        const candidateNoulItems: Array<{
          key: string;
          instructions: string;
          relevance: number;
        }> = [];

        for (const sk of prepared.catalogSummary.skills) {
          if (
            pinnedSkillLower.has(sk.name.toLowerCase()) ||
            pinnedSkillLower.has(sk.slug.toLowerCase())
          ) {
            continue;
          }
          const tagSuffix = sk.tags.length > 0 ? ` [${sk.tags.join(", ")}]` : "";
          candidateNoulItems.push({
            key: `skill:${sk.name}`,
            instructions: `Should procedural skill '${sk.name}' (${sk.description}${tagSuffix}) be pre-loaded for this prompt?`,
            relevance: scoreCandidateRelevance(promptLower, sk.name, sk.description, sk.tags)
          });
        }

        for (const mem of prepared.catalogSummary.memories) {
          if (
            pinnedMemLower.has(mem.name.toLowerCase()) ||
            pinnedMemLower.has(mem.slug.toLowerCase())
          ) {
            continue;
          }
          const tagSuffix = mem.tags.length > 0 ? ` [${mem.tags.join(", ")}]` : "";
          candidateNoulItems.push({
            key: `mem:${mem.name}`,
            instructions: `Is memory module '${mem.name}' (${mem.description}${tagSuffix}) relevant to this prompt?`,
            relevance: scoreCandidateRelevance(promptLower, mem.name, mem.description, mem.tags)
          });
        }

        for (const mcp of prepared.catalogSummary.mcpServers) {
          if (
            pinnedMcpLower.has(mcp.id.toLowerCase()) ||
            pinnedMcpLower.has(mcp.name.toLowerCase())
          ) {
            continue;
          }
          candidateNoulItems.push({
            key: `mcp:${mcp.id}`,
            instructions: `Does this prompt require tools from MCP server '${mcp.name}' (${mcp.description})?`,
            relevance: scoreCandidateRelevance(promptLower, mcp.name, mcp.description)
          });
        }

        const boundedNoul =
          candidateNoulItems.length > MAX_SYSTEM_ONE_NOUL_QUESTIONS
            ? [...candidateNoulItems]
                .sort((a, b) => b.relevance - a.relevance)
                .slice(0, MAX_SYSTEM_ONE_NOUL_QUESTIONS)
            : candidateNoulItems;

        for (const item of boundedNoul) {
          questions[item.key] = {
            type: "noul",
            instructions: item.instructions
          };
        }

        // Ensure at least one question exists even if every single field was pinned
        if (Object.keys(questions).length === 0) {
          questions.complexity = {
            type: "choice",
            instructions: "Classify request complexity.",
            criteria: { small: "Quick lookup", medium: "Multi-step task", large: "Deep reasoning" }
          };
        }

        return {
          state: {
            prompt: routingPrompt,
            ...(input.clientContext !== undefined ? { clientContext: input.clientContext } : {}),
            currentWorkspaceId: input.currentWorkspaceId
          },
          questions
        };
      };

      const convertSystemOneAnswersToRawDecision = (
        answers: Record<string, SystemOneAnswer>
      ): Record<string, unknown> => {
        const compAns = answers.complexity;
        let resolvedComp: TaskComplexity = "medium";
        let compConfLabel = "";
        if (compAns && typeof compAns.choice === "string") {
          const rawChoice = normalizeComplexity(compAns.choice, "medium");
          const probs = compAns.probabilities ?? {};
          // Quality-preserving confidence gating (ADR-0003): only assign 'small' if P(small) >= 0.65
          if (
            rawChoice === "small" &&
            typeof probs.small === "number" &&
            probs.small < 0.65
          ) {
            resolvedComp = (probs.large ?? 0) > (probs.medium ?? 0) ? "large" : "medium";
            const gatedProb = probs[resolvedComp] ?? compAns.confidence;
            compConfLabel =
              typeof gatedProb === "number" ? ` (${gatedProb.toFixed(2)}, gated)` : " (gated)";
          } else {
            resolvedComp = rawChoice;
            const prob = probs[resolvedComp] ?? compAns.confidence;
            compConfLabel = typeof prob === "number" ? ` (${prob.toFixed(2)})` : "";
          }
        }

        const wsChoice =
          typeof answers.workspaceId?.choice === "string"
            ? answers.workspaceId.choice
            : undefined;
        const modeChoice =
          typeof answers.operatingMode?.choice === "string"
            ? answers.operatingMode.choice
            : undefined;

        let nodeChoice: string | undefined;
        let modelChoice: string | undefined;
        const nmRaw = answers.nodeModel?.choice;
        if (typeof nmRaw === "string" && nmRaw.includes("::")) {
          const sepIdx = nmRaw.indexOf("::");
          nodeChoice = nmRaw.slice(0, sepIdx);
          modelChoice = nmRaw.slice(sepIdx + 2);
        }

        const scoredSkills: Array<{ name: string; p: number }> = [];
        const scoredMems: Array<{ name: string; p: number }> = [];
        const scoredMcps: Array<{ id: string; p: number }> = [];

        for (const [qKey, ans] of Object.entries(answers)) {
          const p = typeof ans?.noul === "number" ? ans.noul : -1;
          if (qKey.startsWith("skill:") && p >= 0.55) {
            scoredSkills.push({ name: qKey.slice("skill:".length), p });
          } else if (qKey.startsWith("mem:") && p >= 0.55) {
            scoredMems.push({ name: qKey.slice("mem:".length), p });
          } else if (qKey.startsWith("mcp:") && p >= 0.65) {
            scoredMcps.push({ id: qKey.slice("mcp:".length), p });
          }
        }

        const topSkills = scoredSkills
          .sort((a, b) => b.p - a.p)
          .slice(0, 5)
          .map((x) => x.name);
        const topMems = scoredMems
          .sort((a, b) => b.p - a.p)
          .slice(0, 5)
          .map((x) => x.name);
        const topMcps = scoredMcps
          .sort((a, b) => b.p - a.p)
          .slice(0, 3)
          .map((x) => x.id);

        const reasonParts = [`complexity=${resolvedComp}${compConfLabel}`];
        if (wsChoice) reasonParts.push(`ws=${wsChoice}`);
        if (modeChoice) reasonParts.push(`mode=${modeChoice}`);
        if (nodeChoice) reasonParts.push(`node=${nodeChoice}`);
        if (topSkills.length > 0) reasonParts.push(`+${topSkills.length} skill(s)`);
        if (topMems.length > 0) reasonParts.push(`+${topMems.length} mem(s)`);
        if (topMcps.length > 0) reasonParts.push(`+${topMcps.length} MCP(s)`);

        return {
          ...(wsChoice ? { workspaceId: wsChoice } : {}),
          ...(modeChoice ? { operatingMode: modeChoice } : {}),
          ...(nodeChoice ? { nodeId: nodeChoice } : {}),
          ...(modelChoice ? { modelId: modelChoice } : {}),
          complexity: resolvedComp,
          skillIds: topSkills,
          memoryIds: topMems,
          mcpServerIds: topMcps,
          reason: `Auto-Seed (/v1/systemone): ${reasonParts.join(", ")}`
        };
      };

      const executeRouteOnNode = async (
        routerNode: HardwareNodeConfig,
        routerModelId: string,
        prepared: {
          liveNodes: RouterCandidateNode[];
          catalogSummary: RouterCatalogSnapshot;
          userPayload: Record<string, unknown>;
        }
      ): Promise<{ rawContent: string; parsed: Record<string, unknown>; latencyMs: number }> => {
        if (shouldTrySystemOne(routerNode, routerModelId)) {
          const sysOneReq = buildSystemOneRouteRequest(prepared);
          const runSysOneOrFallback = async () => {
            const sysRes = await postSystemOneRaw({
              node: routerNode,
              modelId: routerModelId,
              state: sysOneReq.state,
              questions: sysOneReq.questions,
              timeoutMs,
              signal: input.signal
            });
            if (sysRes.kind === "ok") {
              const converted = convertSystemOneAnswersToRawDecision(sysRes.answers);
              return {
                rawContent: JSON.stringify(sysRes.answers),
                parsed: converted,
                latencyMs: sysRes.latencyMs
              };
            }
            return null;
          };

          const maybeSysOne = options.withRouterExecution
            ? await options.withRouterExecution(routerNode, residency, async () => {
                const firstTry = await runSysOneOrFallback();
                if (firstTry) return firstTry;
                // Fallback within the same On-Demand sidecar execution lease
                return await callRouterChatCompletionWithoutLease({
                  node: routerNode,
                  modelId: routerModelId,
                  systemInstruction,
                  userPayload: prepared.userPayload,
                  timeoutMs,
                  residency,
                  signal: input.signal
                });
              })
            : await runSysOneOrFallback();

          if (maybeSysOne) {
            return maybeSysOne;
          }
        }

        return await callRouterChatCompletion({
          node: routerNode,
          modelId: routerModelId,
          systemInstruction,
          userPayload: prepared.userPayload,
          timeoutMs,
          residency,
          signal: input.signal
        });
      };

      let usedNode = target.node;
      let usedModelId = target.modelId || target.node.defaultModel || target.node.loadedModels[0];
      let usedCloudFallback = Boolean(target.usedCloudFallback);
      let activePrepared = preparePayloadForNode(usedNode);
      let completion: { rawContent: string; parsed: Record<string, unknown>; latencyMs: number };

      try {
        await ensureCloudAuthorized(usedNode, usedModelId);
        completion = await executeRouteOnNode(usedNode, usedModelId, activePrepared);
      } catch (primaryErr) {
        if (input.signal?.aborted || primaryErr instanceof TurnInterruptedError) {
          throw primaryErr;
        }
        const fallbackId = input.config.jevRouterCloudFallbackNodeId?.trim();
        const fallbackNode =
          fallbackId && fallbackId !== target.node.id
            ? input.nodes.find((n) => n.id === fallbackId && n.capabilities.includes("llm"))
            : undefined;

        if (
          fallbackNode &&
          (!fallbackNode.isCloud ||
            (!effectiveLocalOnlyForRouter && cloudSafeWorkspaces.length > 0))
        ) {
          usedNode = fallbackNode;
          usedModelId =
            input.config.jevRouterCloudFallbackModelId?.trim() ||
            fallbackNode.defaultModel ||
            fallbackNode.loadedModels[0];
          usedCloudFallback = Boolean(fallbackNode.isCloud);
          activePrepared = preparePayloadForNode(usedNode);
          await ensureCloudAuthorized(usedNode, usedModelId);
          completion = await executeRouteOnNode(usedNode, usedModelId, activePrepared);
        } else {
          throw primaryErr;
        }
      }

      const { liveNodes, catalogSummary } = activePrepared;
      const raw = completion.parsed;

      // 1. Resolve workspaceId (Manual-Seed pin strictly wins; cloud router cannot select Local-Only workspaces)
      const eligibleTargetWorkspaces = usedNode.isCloud ? cloudSafeWorkspaces : input.workspaces;
      const requestedWs =
        typeof raw.workspaceId === "string" ? raw.workspaceId.trim() : "";
      const chosenWs =
        (pinnedWsId
          ? eligibleTargetWorkspaces.find((w) => w.id === pinnedWsId)
          : undefined) ??
        eligibleTargetWorkspaces.find((w) => w.id === requestedWs) ??
        (currentWs && (!usedNode.isCloud || !currentWs.localOnly) ? currentWs : undefined) ??
        eligibleTargetWorkspaces[0];
      const finalWorkspaceId = chosenWs?.id ?? input.currentWorkspaceId;
      const finalIsLocalOnly = Boolean(chosenWs?.localOnly);

      // 2. Resolve nodeId + modelId against loaded-only eligible primary nodes (respecting final workspace Local-Only!)
      const finalNodeCandidates = buildLoadedOnlyPrimaryCandidates(
        input.nodes,
        input.telemetry,
        finalIsLocalOnly
      );

      const pinnedNodeId = input.manualSeed?.nodeId?.trim();
      const requestedNodeId = typeof raw.nodeId === "string" ? raw.nodeId.trim() : "";
      const requestedComplexity =
        typeof raw.complexity === "string"
          ? normalizeComplexity(raw.complexity)
          : undefined;

      const chosenCandidate =
        (pinnedNodeId
          ? finalNodeCandidates.find((c) => c.id === pinnedNodeId)
          : undefined) ??
        (requestedComplexity
          ? selectCandidateForComplexity(
              finalNodeCandidates,
              requestedComplexity,
              requestedNodeId,
              input.config.defaultNodeId
            )
          : undefined) ??
        finalNodeCandidates.find((c) => c.id === requestedNodeId) ??
        finalNodeCandidates.find((c) => c.id === input.config.defaultNodeId) ??
        finalNodeCandidates[0];

      if (!chosenCandidate) {
        throw new JevRouterError({
          message: "No eligible loaded primary Hardware Node is available for Auto-Seed routing",
          isTimeout: false,
          routerNodeId: usedNode.id,
          routerNodeName: usedNode.name,
          latencyMs: completion.latencyMs
        });
      }

      const pinnedModelId = input.manualSeed?.modelId?.trim();
      const requestedModelId = typeof raw.modelId === "string" ? raw.modelId.trim() : "";
      const finalModelId =
        (pinnedModelId && chosenCandidate.loadedModels.includes(pinnedModelId)
          ? pinnedModelId
          : undefined) ||
        (requestedModelId && chosenCandidate.loadedModels.includes(requestedModelId)
          ? requestedModelId
          : chosenCandidate.loadedModels[0]);

      // 3. Resolve Operating Mode, Skills, and Memory Modules against final workspace catalog
      const finalWsPath = path.join(workspacesDir, finalWorkspaceId);
      const finalCatalog = loadCatalog(
        homeDir,
        fs.existsSync(finalWsPath) ? finalWsPath : undefined,
        finalWorkspaceId
      );

      const pinnedMode = input.manualSeed?.operatingMode?.trim();
      const requestedMode =
        typeof raw.operatingMode === "string" ? raw.operatingMode.trim() : "";
      const finalOperatingMode =
        (pinnedMode && finalCatalog.operatingModes.includes(pinnedMode)
          ? pinnedMode
          : undefined) ||
        (requestedMode && finalCatalog.operatingModes.includes(requestedMode)
          ? requestedMode
          : "default");

      const finalSkills = resolveCatalogItemNames(
        raw.skillIds ?? raw.activeSkills,
        finalCatalog.skills,
        input.manualSeed?.activeSkills,
        true
      );
      const finalMemories = resolveCatalogItemNames(
        raw.memoryIds ?? raw.activeMemories,
        finalCatalog.memories,
        input.manualSeed?.activeMemories
      );
      const enabledMcpPool = options.listEnabledMcpServers ? options.listEnabledMcpServers() : [];
      const finalMcpSet = new Set<string>();
      const matchMcp = (rawId: string): string | null => {
        const needle = rawId.trim().toLowerCase();
        if (!needle) return null;
        const found = enabledMcpPool.find(
          (m) => m.id.toLowerCase() === needle || m.name.toLowerCase() === needle
        );
        return found ? found.id : null;
      };
      for (const pin of input.manualSeed?.activeMcpServers ?? []) {
        const matched = matchMcp(pin);
        if (matched) finalMcpSet.add(matched);
      }
      const requestedMcps = raw.mcpServerIds ?? raw.activeMcpServers;
      if (Array.isArray(requestedMcps)) {
        for (const item of requestedMcps) {
          if (typeof item === "string") {
            const matched = matchMcp(item);
            if (matched) finalMcpSet.add(matched);
          }
        }
      }
      const finalMcpServers = Array.from(finalMcpSet).sort((a, b) => a.localeCompare(b));

      const finalComplexity = normalizeComplexity(raw.complexity, chosenCandidate.tier);

      const decision: JevRouteDecision = {
        workspaceId: finalWorkspaceId,
        operatingMode: finalOperatingMode,
        nodeId: chosenCandidate.id,
        modelId: finalModelId,
        complexity: finalComplexity,
        activeSkills: finalSkills,
        activeMemories: finalMemories,
        activeMcpServers: finalMcpServers,
        reason: typeof raw.reason === "string" ? raw.reason.trim() : undefined,
        routerNodeId: usedNode.id,
        routerModelId: usedModelId,
        latencyMs: completion.latencyMs,
        usedCloudFallback
      };

      return {
        decision,
        candidateCatalog: {
          liveNodes,
          catalog: catalogSummary
        }
      };
    },

    async checkSmallTaskEscalation(
      input: CheckSmallTaskEscalationInput
    ): Promise<JevEscalationDecision> {
      const target = resolveConfiguredRouterNode(input.config, input.nodes);
      if (!target.configured || !target.node) {
        return {
          escalate: false,
          complexity: "small",
          routerNodeId: "unconfigured",
          routerModelId: "",
          latencyMs: 0
        };
      }

      if (input.workspace.localOnly && target.node.isCloud) {
        return {
          escalate: false,
          complexity: "small",
          routerNodeId: target.node.id,
          routerModelId: target.modelId ?? "",
          latencyMs: 0
        };
      }

      const candidates = buildLoadedOnlyPrimaryCandidates(
        input.nodes,
        input.telemetry,
        input.workspace.localOnly
      );
      const heavyCandidates = candidates.filter(
        (c) => c.tier === "large" || c.tier === "medium"
      );

      if (heavyCandidates.length === 0) {
        return {
          escalate: false,
          complexity: "small",
          routerNodeId: target.node.id,
          routerModelId: target.modelId ?? "",
          latencyMs: 0
        };
      }

      const timeoutMs = resolveRouterTimeoutMs(input.config);
      const residency: JevRouterResidency =
        input.config.jevRouterResidency === "on_demand" ? "on_demand" : "always_warm";
      const usedModelId =
        target.modelId || target.node.defaultModel || target.node.loadedModels[0];

      if (target.node.isCloud && input.authorizeCloudRouter) {
        const auth = await input.authorizeCloudRouter(target.node, usedModelId);
        if (auth === "interrupted" || input.signal?.aborted) {
          throw new TurnInterruptedError();
        }
        if (auth === "denied") {
          return {
            escalate: false,
            complexity: "small",
            routerNodeId: target.node.id,
            routerModelId: usedModelId,
            latencyMs: 0
          };
        }
      }

      const systemInstruction =
        "You are the Zivatron Small-Task Escalation Watcher. Decide if the user's follow-up prompt pivots from a quick small task to complex multi-step work requiring a heavy orchestrator Hardware Node. " +
        "Respond ONLY with JSON: {\"escalate\":boolean,\"complexity\":\"small\"|\"medium\"|\"large\",\"nodeId\":string,\"modelId\":string,\"reason\":string}.";

      const routingFollowUp = excerptPromptForRouting(input.followUpPrompt);
      const routingPriorSummary = excerptPromptForRouting(input.priorTurnSummary);

      const chatFallbackPayload = {
        task: "small_task_escalation_check",
        followUpPrompt: routingFollowUp,
        priorTurnSummary: routingPriorSummary,
        currentNodeId: input.currentNodeId,
        currentModelId: input.currentModelId,
        heavyNodes: heavyCandidates
      };

      let completion: { rawContent: string; parsed: Record<string, unknown>; latencyMs: number };

      if (shouldTrySystemOne(target.node, usedModelId)) {
        const heavyNodeModelCriteria: Record<string, string> = {};
        for (const hc of heavyCandidates) {
          const freeSlots = Math.max(0, hc.maxSlots - hc.activeSlots);
          for (const mid of hc.loadedModels) {
            heavyNodeModelCriteria[`${hc.id}::${mid}`] =
              `tier=${hc.tier}, local=${!hc.isCloud}, freeSlots=${freeSlots}/${hc.maxSlots}`;
          }
        }

        const escalationQuestions: Record<string, SystemOneQuestionSpec> = {
          escalate: {
            type: "noul",
            instructions:
              "Has the user's follow-up pivoted into multi-step coding, complex reasoning, or tool execution that exceeds a small fast model?"
          },
          targetComplexity: {
            type: "choice",
            instructions:
              "If escalating beyond a small model, select the required target complexity tier.",
            criteria: {
              medium:
                "Multi-step coding, file editing, tool orchestration, or business analysis",
              large:
                "Deep architecture, hard debugging, multi-file refactor, or high-stakes reasoning"
            }
          },
          ...(Object.keys(heavyNodeModelCriteria).length > 1
            ? {
                nodeModel: {
                  type: "choice" as const,
                  instructions: "If escalating, select the best heavy Hardware Node and model.",
                  criteria: heavyNodeModelCriteria
                }
              }
            : {})
        };
        const escalationState = {
          priorTurnSummary: routingPriorSummary,
          followUpPrompt: routingFollowUp,
          currentTier: "small"
        };

        const evalSysOneEscalation = async () => {
          const sysRes = await postSystemOneRaw({
            node: target.node!,
            modelId: usedModelId,
            state: escalationState,
            questions: escalationQuestions,
            timeoutMs,
            signal: input.signal
          });
          if (sysRes.kind === "ok") {
            const escProb =
              typeof sysRes.answers.escalate?.noul === "number"
                ? sysRes.answers.escalate.noul
                : 0;
            const shouldEsc = escProb >= 0.6;
            const rawTarget =
              sysRes.answers.targetComplexity?.choice === "large" ? "large" : "medium";
            let escNodeId: string | undefined;
            let escModelId: string | undefined;
            const nmRaw = sysRes.answers.nodeModel?.choice;
            if (typeof nmRaw === "string" && nmRaw.includes("::")) {
              const sep = nmRaw.indexOf("::");
              escNodeId = nmRaw.slice(0, sep);
              escModelId = nmRaw.slice(sep + 2);
            }
            return {
              rawContent: JSON.stringify(sysRes.answers),
              parsed: {
                escalate: shouldEsc,
                complexity: shouldEsc ? rawTarget : "small",
                ...(escNodeId ? { nodeId: escNodeId } : {}),
                ...(escModelId ? { modelId: escModelId } : {}),
                reason: `Escalation check (/v1/systemone): P(escalate)=${escProb.toFixed(2)}${
                  shouldEsc ? ` -> ${rawTarget}` : ""
                }`
              },
              latencyMs: sysRes.latencyMs
            };
          }
          return null;
        };

        if (options.withRouterExecution) {
          completion = await options.withRouterExecution(target.node, residency, async () => {
            const sysOut = await evalSysOneEscalation();
            if (sysOut) return sysOut;
            return await callRouterChatCompletionWithoutLease({
              node: target.node!,
              modelId: usedModelId,
              systemInstruction,
              userPayload: chatFallbackPayload,
              timeoutMs,
              residency,
              signal: input.signal
            });
          });
        } else {
          const sysOut = await evalSysOneEscalation();
          completion =
            sysOut ??
            (await callRouterChatCompletion({
              node: target.node,
              modelId: usedModelId,
              systemInstruction,
              userPayload: chatFallbackPayload,
              timeoutMs,
              residency,
              signal: input.signal
            }));
        }
      } else {
        completion = await callRouterChatCompletion({
          node: target.node,
          modelId: usedModelId,
          systemInstruction,
          userPayload: chatFallbackPayload,
          timeoutMs,
          residency,
          signal: input.signal
        });
      }

      const raw = completion.parsed;
      const nextComplexity = normalizeComplexity(raw.complexity, "small");
      const wantsEscalate =
        Boolean(raw.escalate) || nextComplexity === "medium" || nextComplexity === "large";

      if (!wantsEscalate) {
        return {
          escalate: false,
          complexity: "small",
          reason: typeof raw.reason === "string" ? raw.reason.trim() : undefined,
          routerNodeId: target.node.id,
          routerModelId: usedModelId,
          latencyMs: completion.latencyMs
        };
      }

      const requestedNodeId = typeof raw.nodeId === "string" ? raw.nodeId.trim() : "";
      const chosenHeavy =
        heavyCandidates.find((c) => c.id === requestedNodeId) ??
        heavyCandidates.find((c) => c.tier === "large") ??
        heavyCandidates[0];

      const requestedModelId = typeof raw.modelId === "string" ? raw.modelId.trim() : "";
      const chosenModelId =
        requestedModelId && chosenHeavy.loadedModels.includes(requestedModelId)
          ? requestedModelId
          : chosenHeavy.loadedModels[0];

      return {
        escalate: true,
        complexity: nextComplexity === "small" ? chosenHeavy.tier : nextComplexity,
        nodeId: chosenHeavy.id,
        modelId: chosenModelId,
        reason: typeof raw.reason === "string" ? raw.reason.trim() : undefined,
        routerNodeId: target.node.id,
        routerModelId: usedModelId,
        latencyMs: completion.latencyMs
      };
    },

    async checkEvolveOpportunity(
      input: CheckEvolveOpportunityInput
    ): Promise<JevEvolveOpportunityDecision | null> {
      const residency: JevRouterResidency =
        input.config.jevRouterResidency === "on_demand" ? "on_demand" : "always_warm";
      if (input.config.evolveWatcherEnabled === false || residency !== "always_warm") {
        return null;
      }

      const target = resolveConfiguredRouterNode(input.config, input.nodes);
      if (!target.configured || !target.node || target.node.isCloud) {
        return null;
      }

      const routerNode = target.node;
      const routerTelemetry = input.telemetry.nodes.find((t) => t.nodeId === routerNode.id);
      if (
        routerTelemetry &&
        (routerTelemetry.status === "offline" || routerTelemetry.status === "locked")
      ) {
        return null;
      }
      if (
        routerTelemetry &&
        routerTelemetry.lastPolledAt !== null &&
        routerTelemetry.loadedModels.length === 0
      ) {
        return null;
      }

      const usedModelId =
        target.modelId ||
        (routerTelemetry?.loadedModels?.[0]) ||
        routerNode.defaultModel ||
        routerNode.loadedModels[0] ||
        "";
      if (!usedModelId) {
        return null;
      }

      const timeoutMs = resolveRouterTimeoutMs(input.config);

      const systemInstruction =
        "You are the Zivatron post-turn Evolve watcher. Decide if this completed turn contains a reusable business rule, durable user preference, or verified troubleshooting fix to surface in Evolve as a Memory Module or Skill. " +
        'Return ONLY JSON: {"shouldEvolve":true|false,"kind":"memory"|"skill","reason":"Concise 1-line reason"}';

      const routingTurnSummary = excerptPromptForRouting(input.redactedTurnSummary);

      const chatFallbackPayload = {
        task: "post_turn_evolve_check",
        turnSummary: routingTurnSummary,
        steerCount: input.steerCount ?? 0,
        errorRecoveryCount: input.errorRecoveryCount ?? 0
      };

      const FOCUS_REASON_LABELS: Record<string, string> = {
        troubleshooting_fix: "Verified troubleshooting fix ready to capture in Evolve.",
        workflow_procedure: "Repeatable procedure ready to polish into a Skill.",
        user_preference: "Durable user preference or course-correction ready for Memory.",
        business_rule: "Reusable operational or business rule ready for Memory."
      };

      let completion: { rawContent: string; parsed: Record<string, unknown>; latencyMs: number };

      if (shouldTrySystemOne(routerNode, usedModelId)) {
        const evolveQuestions: Record<string, SystemOneQuestionSpec> = {
          shouldEvolve: {
            type: "noul",
            instructions:
              "Does this completed turn contain a reusable business rule, durable user preference, or verified troubleshooting fix that should be surfaced in Evolve?"
          },
          suggestedKind: {
            type: "choice",
            instructions:
              "If surfaced in Evolve, should this lesson become a topic-scoped Memory Module or a procedural Skill?",
            criteria: {
              memory: "Durable fact, client preference, operational constraint, or business rule",
              skill:
                "Repeatable multi-step procedure, command workflow, or troubleshooting recovery"
            }
          },
          focusCategory: {
            type: "choice",
            instructions: "Classify the primary kind of reusable lesson in this turn.",
            criteria: {
              troubleshooting_fix: "Verified troubleshooting fix or error recovery",
              workflow_procedure: "Repeatable multi-step workflow or command pattern",
              user_preference: "Durable user preference or mid-turn course-correction",
              business_rule: "Operational constraint, client rule, or business policy"
            }
          }
        };

        const evolveState = {
          turnSummary: routingTurnSummary,
          steerCount: input.steerCount ?? 0,
          errorRecoveryCount: input.errorRecoveryCount ?? 0
        };

        const evalSysOneEvolve = async () => {
          const sysRes = await postSystemOneRaw({
            node: routerNode,
            modelId: usedModelId,
            state: evolveState,
            questions: evolveQuestions,
            timeoutMs,
            signal: input.signal
          });
          if (sysRes.kind === "ok") {
            const prob =
              typeof sysRes.answers.shouldEvolve?.noul === "number"
                ? sysRes.answers.shouldEvolve.noul
                : 0;
            const shouldEvolve = prob >= 0.55;
            const chosenKind =
              sysRes.answers.suggestedKind?.choice === "skill" ? "skill" : "memory";
            const focusKey =
              typeof sysRes.answers.focusCategory?.choice === "string"
                ? sysRes.answers.focusCategory.choice
                : "";
            const baseReason =
              FOCUS_REASON_LABELS[focusKey] ??
              (chosenKind === "skill"
                ? "Verified procedure ready to polish into a Skill."
                : "Reusable lesson ready to save as a Memory Module.");
            return {
              rawContent: JSON.stringify(sysRes.answers),
              parsed: {
                shouldEvolve,
                kind: chosenKind,
                reason: baseReason
              },
              latencyMs: sysRes.latencyMs
            };
          }
          return null;
        };

        if (options.withRouterExecution) {
          completion = await options.withRouterExecution(routerNode, residency, async () => {
            const sysOut = await evalSysOneEvolve();
            if (sysOut) return sysOut;
            return await callRouterChatCompletionWithoutLease({
              node: routerNode,
              modelId: usedModelId,
              systemInstruction,
              userPayload: chatFallbackPayload,
              timeoutMs,
              residency,
              signal: input.signal
            });
          });
        } else {
          const sysOut = await evalSysOneEvolve();
          completion =
            sysOut ??
            (await callRouterChatCompletion({
              node: routerNode,
              modelId: usedModelId,
              systemInstruction,
              userPayload: chatFallbackPayload,
              timeoutMs,
              residency,
              signal: input.signal
            }));
        }
      } else {
        completion = await callRouterChatCompletion({
          node: routerNode,
          modelId: usedModelId,
          systemInstruction,
          userPayload: chatFallbackPayload,
          timeoutMs,
          residency,
          signal: input.signal
        });
      }

      const raw = completion.parsed;
      const shouldEvolve = Boolean(raw.shouldEvolve);
      const kind: "memory" | "skill" = raw.kind === "skill" ? "skill" : "memory";
      const reason =
        typeof raw.reason === "string" && raw.reason.trim()
          ? raw.reason.trim()
          : kind === "skill"
            ? "Reusable procedure ready to polish into a Skill."
            : "Reusable lesson ready to save as a Memory Module.";

      return {
        shouldEvolve,
        kind,
        reason,
        routerNodeId: routerNode.id,
        routerModelId: usedModelId,
        latencyMs: completion.latencyMs
      };
    }
  };
}
