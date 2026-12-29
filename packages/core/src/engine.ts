import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  normalizeContext,
  type AssistantMessage,
  type Message as PiMessage,
  type Model,
  type ToolCall,
  type Usage
} from "@earendil-works/pi-ai";
import { stream as streamOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { stream as streamAnthropicMessages } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as streamGoogleGenerativeAI } from "@earendil-works/pi-ai/api/google-generative-ai";
import {
  loadCatalog,
  saveCatalogItem as saveCatalogItemOnDisk,
  type CatalogItem,
  type CatalogSnapshot,
  type SaveCatalogItemInput
} from "./catalog/catalog-loader.js";
import { createEvolveManager } from "./evolve/evolve-manager.js";
import { stripReasoningTraces } from "./evolve/turn-filter.js";
import {
  normalizeOpenAiBaseUrl,
  parseOpenAiCompletionBody,
  resolveNodeApiKey
} from "./fleet/http-completion.js";
import type {
  CatalogEvolutionRecord,
  EvolveDraftItem,
  EvolveStateSnapshot,
  EvolveSuggestion,
  PreviewEvolveDraftInput,
  SaveEvolveDraftInput,
  SaveEvolveDraftResult,
  StartEvolveCaptureInput
} from "./evolve/types.js";
import {
  executeCatalogTool,
  findCatalogItemByNameOrSlug,
  getCatalogToolDefinitions,
  isExplicitTranscriptSearchRequest,
  type CatalogToolResult
} from "./catalog/catalog-tools.js";
import {
  indexSessionEventFts,
  initFtsIndex,
  searchSessionTranscripts,
  type FtsSearchHit,
  type FtsSearchQuery
} from "./catalog/fts-search.js";
import { assemblePromptHierarchy } from "./catalog/prompt-hierarchy.js";
import {
  TurnInterruptedError,
  type AgentHostConfig,
  type AgentHostHardwareInfo,
  type AudioClipAttachment,
  type BootstrapState,
  type HardwareNodeConfig,
  type PendingToolApproval,
  type PromptAttachment,
  type RecordedToolCall,
  type SessionEventRecord,
  type SessionSummary,
  type ToolApprovalDecision,
  type ToolApprovalPolicyMode,
  type TurnPauseResolution,
  type WorkspaceSummary,
  type WorkspaceToolAllowlistEntry
} from "./types.js";
import {
  createApprovalPolicyManager,
  createDefaultWebToolAdapter,
  createFileToolsRuntime,
  createSecretRedactor,
  createTerminalToolsRuntime,
  createToolPipeline,
  sanitizeSlug,
  spillToolOutputIfNeeded,
  type CronToolExecutionContext,
  type ToolOutputLimits,
  type WebToolAdapter
} from "./tools/index.js";
import { createCronManager } from "./crons/cron-manager.js";
import { computeNextRunAt } from "./crons/cron-schedule.js";
import type {
  CreateCronJobInput,
  CronApprovedFingerprint,
  CronJobRecord,
  CronRunExecutionResult,
  CronRunRecord,
  CronTestFireResult,
  CronTickResult,
  UpdateCronJobInput
} from "./crons/types.js";
import { createNodeRegistry } from "./fleet/node-registry.js";
import { detectEndpointModels, probeLocalAndLanPorts } from "./fleet/port-prober.js";
import { createTelemetryMonitor } from "./fleet/telemetry-monitor.js";
import {
  createFailoverDispatcher,
  type CloudConfirmEvent
} from "./fleet/failover-dispatcher.js";
import {
  runRigPreflightDiagnostic,
  type RigPreflightReport,
  type RunRigPreflightInput
} from "./fleet/rig-preflight.js";
import {
  buildLoadedOnlyPrimaryCandidates,
  createJevRouter,
  JevRouterError,
  resolveConfiguredRouterNode
} from "./router/jev-router.js";
import { createDistillationStore } from "./router/distillation-store.js";
import {
  createMcpManager,
  getMcpDiscoveryToolDefinitions,
  isQualifiedMcpToolName,
  type McpOAuthExchangeInput,
  type McpOAuthExchangeResult,
  type McpServerSummary,
  type McpToolDescriptor,
  type McpTransportFactory,
  type UpsertMcpServerInput
} from "./mcp/index.js";
import type {
  ClientContextHint,
  JevDistillationExportResult,
  JevDistillationLogEntry,
  JevRouteDecision,
  ManualSeedPins,
  SeedMode,
  TaskComplexity
} from "./router/types.js";
import type {
  ClockAdapter,
  DiscoveredEndpoint,
  DiskStatsAdapter,
  EndpointDetectionResult,
  FailoverAlternative,
  FetchAdapter,
  FleetTelemetrySnapshot,
  NodeTelemetryIngestPayload,
  ProbePortsInput
} from "./fleet/types.js";
import { createGitWorktreeIsolator } from "./subagents/git-worktree.js";
import {
  createSubagentManager,
  type CreateChildSessionParams,
  type GitWorktreeIsolator,
  type RunChildInferenceInput
} from "./subagents/subagent-manager.js";
import {
  DEFAULT_MAX_SUBAGENT_DEPTH,
  normalizeMaxSubagentDepth,
  type SubagentSummary
} from "./subagents/types.js";
import {
  createManagedSidecarSupervisor,
  DEFAULT_JEV_SIDECAR_CONFIG,
  isLegacyDefaultJevSidecarName,
  isLegacyDefaultJevSidecarShortName,
  type ManagedSidecarSupervisor
} from "./sidecars/sidecar-supervisor.js";
import {
  readOnboardingIdentity,
  writeOnboardingIdentity,
  type CompleteOnboardingInput,
  type OnboardingState
} from "./sidecars/onboarding.js";
import type {
  ManagedSidecarConfig,
  ManagedSidecarRuntimeStatus,
  SidecarInstallerAdapter,
  SidecarKind,
  SidecarProcessAdapter
} from "./sidecars/types.js";
import {
  getSpeakToolDefinition,
  resolveAudioArtifactPath,
  synthesizeSpeechWithNode,
  transcribeAudioWithNode,
  type TranscribeAudioInput,
  type TranscribeAudioResult
} from "./voice/voice-tools.js";
import {
  createCompactionCoordinator,
  DEFAULT_PERSISTED_COMPACTION_STATE,
  type CommitCompactionDbInput,
  type CompactionCommitMetadata,
  type CompactionCoordinator,
  type ContextBudgetSnapshot,
  type PersistedSessionCompactionState,
  type SessionCompactionSnapshotRow
} from "./compaction/index.js";

export const ZIVATRON_VERSION = "0.1.0";
export const MAX_TOOL_STEPS = 128;
export const MAX_CHILD_STEPS = 48;
export const MAX_STEER_STEP_CEILING = MAX_TOOL_STEPS + 16;

let cachedLocalGpuProbe: { gpuName?: string; vramTotalGb?: number } | null = null;

function probeLocalHostGpuOnce(): { gpuName?: string; vramTotalGb?: number } {
  if (cachedLocalGpuProbe !== null) return cachedLocalGpuProbe;
  try {
    const res = spawnSync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
      { encoding: "utf8", timeout: 800, windowsHide: true }
    );
    if (res.status === 0 && res.stdout) {
      const firstLine = res.stdout.trim().split(/\r?\n/)[0];
      if (firstLine) {
        const parts = firstLine.split(",").map((s) => s.trim());
        const gpuName = parts[0] || undefined;
        const vramMb = Number(parts[1]);
        const vramTotalGb =
          Number.isFinite(vramMb) && vramMb > 0
            ? Math.round((vramMb / 1024) * 10) / 10
            : undefined;
        cachedLocalGpuProbe = {
          ...(gpuName ? { gpuName } : {}),
          ...(vramTotalGb !== undefined ? { vramTotalGb } : {})
        };
        return cachedLocalGpuProbe;
      }
    }
  } catch {
    // nvidia-smi optional
  }
  cachedLocalGpuProbe = {};
  return cachedLocalGpuProbe;
}

function buildAgentHostHardwareInfo(
  telemetry?: FleetTelemetrySnapshot
): AgentHostHardwareInfo {
  const ramTotalGb = Math.round((os.totalmem() / 1024 ** 3) * 10) / 10;
  const localGpu = probeLocalHostGpuOnce();
  let fleetMaxVramGb = 0;
  for (const n of telemetry?.nodes ?? []) {
    const v = n.hostMetrics?.vramTotalGb;
    if (typeof v === "number" && Number.isFinite(v) && v > fleetMaxVramGb) {
      fleetMaxVramGb = v;
    }
  }
  const effectiveVramGb = Math.max(localGpu.vramTotalGb ?? 0, fleetMaxVramGb);
  const isLowPowerHost =
    (localGpu.vramTotalGb !== undefined && effectiveVramGb > 0 && effectiveVramGb < 6) ||
    (effectiveVramGb === 0 && ramTotalGb < 16);
  const recommendedDecisionModelId = isLowPowerHost
    ? "Kev-0.8B-Q8_0"
    : "h2o-lightning-4b-Q4_K_M";
  return {
    ramTotalGb,
    ...(localGpu.vramTotalGb !== undefined
      ? { vramTotalGb: localGpu.vramTotalGb }
      : fleetMaxVramGb > 0
        ? { vramTotalGb: fleetMaxVramGb }
        : {}),
    ...(localGpu.gpuName ? { gpuName: localGpu.gpuName } : {}),
    recommendedDecisionModelId
  };
}

export const DEFAULT_ENVIRONMENT_MD = `# Environment Manifest (ENVIRONMENT.md)

## Owner & Organization
- Workbench: Zivatron Harness (Local-AI-First Multi-Hardware Workbench)
- Execution Isolation: Dedicated Agent Host speaking ACP over WebSocket/HTTP

## Hardware Fleet & Multi-Hardware Sub-Agent Delegation Guidance
- Keep active session context lean and focused so tasks finish cleanly within a single context window while preserving warm KV caches.
- Prefer local Hardware Nodes first; respect Workspace Local-Only privacy boundaries at all times.
- Across any Operating Mode, invoke \`spawn_subagent\` (single worker via \`task\`/\`role\` or parallel batch via \`tasks: [...]\`) to offload independent research, verification, drafting, or parallel file subtasks across the Hardware Node fleet.
- Sub-agents default to **fresh-context** sessions placed onto suitable Hardware Nodes by the **Decision Router** (\`Auto-Seed\`) and return only concise summaries to keep parent context lean; pass \`fork: true\` only when full parent conversation context is explicitly required.
- Sub-agent batches coordinate via **Wait-for-Batch** by default (or \`async: true\` for non-blocking background workers) within per-node concurrency slots and configured depth limits.
- Concurrent sub-agents read Workspace files in parallel and serialize direct edits via per-file write locks; pass \`worktree: true\` when parallel sub-agents mutate files concurrently inside a Git Workspace.
`;

const DEFAULT_CONFIG: AgentHostConfig = {
  hostName: "zivatron-agent-host",
  toolApprovalPolicy: "balanced",
  cloudConfirmationGate: "once_per_session",
  defaultNodeId: "local-primary",
  defaultWorkspaceId: "default",
  jevRouterTimeoutMs: 0,
  evolveWatcherEnabled: true,
  maxSubagentDepth: DEFAULT_MAX_SUBAGENT_DEPTH
};

const DEFAULT_NODES: HardwareNodeConfig[] = [
  {
    id: "local-primary",
    name: "DGX Spark · TensorRT-LLM",
    shortName: "DGX Spark",
    endpoint: "http://127.0.0.1:8080/v1",
    capabilities: ["llm"],
    defaultModel: "qwen3-72b-fp8",
    loadedModels: ["qwen3-72b-fp8"],
    contextWindow: 131072,
    maxSlots: 2,
    tier: "large",
    isCloud: false,
    selectableAsPrimary: true
  },
  {
    id: "workstation-lmstudio",
    name: "Workstation · LM Studio",
    shortName: "LM Studio",
    endpoint: "http://127.0.0.1:1234/v1",
    capabilities: ["llm"],
    defaultModel: "qwen3-14b-instruct",
    loadedModels: ["qwen3-14b-instruct"],
    contextWindow: 65536,
    maxSlots: 2,
    tier: "medium",
    isCloud: false,
    selectableAsPrimary: true
  }
];

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0
  }
};

export type EngineStreamUpdate =
  | { sessionUpdate: "turn_started"; status: "working"; nodeId: string; modelId: string }
  | { sessionUpdate: "agent_thinking_chunk"; text: string }
  | { sessionUpdate: "agent_message_chunk"; text: string }
  | { sessionUpdate: "tool_call_started"; callId: string; toolName: string; argsPreview: string }
  | { sessionUpdate: "tool_approval_requested"; approval: PendingToolApproval }
  | {
      sessionUpdate: "tool_approval_resolved";
      approvalId: string;
      decision: ToolApprovalDecision;
      toolName: string;
    }
  | {
      sessionUpdate: "tool_call_completed";
      callId: string;
      toolName: string;
      isError: boolean;
      outputPreview: string;
      spilledPath?: string;
    }
  | {
      sessionUpdate: "failover_pause_required";
      status: "paused";
      pauseId: string;
      reason: string;
      targetNodeId: string;
      targetNodeName: string;
      targetTier: "small" | "medium" | "large";
      alternatives: FailoverAlternative[];
    }
  | {
      sessionUpdate: "cloud_confirmation_required";
      status: "paused";
      pauseId: string;
      nodeId: string;
      nodeName: string;
      modelId: string;
      workspaceId: string;
      gateMode: AgentHostConfig["cloudConfirmationGate"];
    }
  | {
      sessionUpdate: "jev_route_completed";
      decision: JevRouteDecision;
      session: SessionSummary;
    }
  | {
      sessionUpdate: "jev_router_failed";
      status: "paused";
      pauseId: string;
      reason: string;
      routerNodeId: string;
      routerNodeName: string;
      isTimeout: boolean;
    }
  | {
      sessionUpdate: "jev_escalated";
      previousNodeId: string;
      previousModelId: string;
      nodeId: string;
      modelId: string;
      complexity: TaskComplexity;
      reason?: string;
    }
  | {
      sessionUpdate: "session_loadout_updated";
      session: SessionSummary;
    }
  | {
      sessionUpdate: "subagent_updated";
      subagent: SubagentSummary;
    }
  | {
      sessionUpdate: "compaction_status_updated";
      contextBudget: ContextBudgetSnapshot;
      session: SessionSummary;
    }
  | {
      sessionUpdate: "context_usage_updated";
      totalTokens: number;
      contextBudget: ContextBudgetSnapshot;
    }
  | {
      sessionUpdate: "compaction_committed";
      compactionEvent: SessionEventRecord;
      contextBudget: ContextBudgetSnapshot;
      session: SessionSummary;
    }
  | { sessionUpdate: "steer_queued"; pendingSteerCount: number; text: string }
  | {
      sessionUpdate: "steer_injected";
      userEvent: SessionEventRecord;
      priorAssistantEvent?: SessionEventRecord;
    }
  | { sessionUpdate: "followup_queue_updated"; queuedCount: number; items: string[] }
  | {
      sessionUpdate: "followup_drained";
      status: "working";
      batchedCount: number;
      priorAssistantEvent: SessionEventRecord;
      userEvent: SessionEventRecord;
    }
  | {
      sessionUpdate: "turn_interrupted";
      status: "idle";
      assistantEvent?: SessionEventRecord;
      recoveredToolCallIds: string[];
    }
  | { sessionUpdate: "turn_held"; status: "idle"; reason: string }
  | { sessionUpdate: "turn_completed"; status: "idle"; assistantEvent: SessionEventRecord }
  | { sessionUpdate: "turn_error"; status: "idle"; message: string }
  | { sessionUpdate: "evolve_draft_updated"; draft: EvolveDraftItem }
  | { sessionUpdate: "evolve_suggestion"; suggestion: EvolveSuggestion };

export interface CreateWorkspaceInput {
  name: string;
  localOnly?: boolean;
}

export interface CreateSessionInput {
  workspaceId?: string;
  title?: string;
  nodeId?: string;
  modelId?: string;
  operatingMode?: string;
  activeSkills?: string[];
  activeMemories?: string[];
  activeMcpServers?: string[];
  seedMode?: SeedMode;
  manualSeed?: ManualSeedPins;
  clientContext?: ClientContextHint;
  complexity?: TaskComplexity | null;
  includeEnvironmentMd?: boolean;
  preserveSkillOrder?: boolean;
}

export interface PromptSessionInput {
  sessionId: string;
  text: string;
  attachments?: PromptAttachment[];
  parentId?: string | null;
  nodeId?: string;
  modelId?: string;
  seedMode?: SeedMode;
  manualSeed?: ManualSeedPins;
  clientContext?: ClientContextHint;
  cronExecution?: CronToolExecutionContext;
  preferredFallback?: {
    nodeId: string;
    modelId?: string | null;
  };
  onUpdate?: (update: EngineStreamUpdate) => void;
}

export interface UpdateSessionLoadoutInput {
  sessionId: string;
  kind: "skill" | "memory" | "mcp";
  name: string;
  action: "enable" | "drop_compact" | "drop_force" | "cancel_drop";
}

export interface PromptSessionResult {
  stopReason: "end_turn" | "held" | "cancelled" | "interrupted";
  session: SessionSummary;
  userEvent: SessionEventRecord;
  assistantEvent?: SessionEventRecord;
}

export interface LoadedSessionView {
  session: SessionSummary;
  events: SessionEventRecord[];
  allEvents: SessionEventRecord[];
  subagents: SubagentSummary[];
}

export interface UpdateToolPolicyInput {
  toolApprovalPolicy?: ToolApprovalPolicyMode | null;
  unrestrictedYolo?: boolean | null;
  workspaceId?: string;
}

export interface HarnessEngineOptions {
  homeDir?: string;
  webAdapter?: WebToolAdapter;
  secrets?: Record<string, string> | string[];
  toolOutputLimits?: ToolOutputLimits;
  clock?: ClockAdapter;
  fetchImpl?: FetchAdapter;
  getDiskStats?: DiskStatsAdapter;
  lowDiskThresholdGb?: number;
  slotWaitTimeoutMs?: number;
  telemetryPollIntervalMs?: number;
  cronTickIntervalMs?: number;
  pollOnStartup?: boolean;
  autoStartSidecars?: boolean;
  sidecarProcessAdapter?: SidecarProcessAdapter;
  sidecarInstallerAdapter?: SidecarInstallerAdapter;
  mcpTransportFactory?: McpTransportFactory;
  worktreeIsolator?: GitWorktreeIsolator;
}

export interface HarnessEngine {
  readonly homeDir: string;
  getBootstrapState(): BootstrapState;
  createWorkspace(input: CreateWorkspaceInput): WorkspaceSummary;
  updateWorkspace(input: { id: string; localOnly?: boolean }): WorkspaceSummary;
  updateConfig(patch: Partial<AgentHostConfig>): AgentHostConfig;
  createSession(input?: CreateSessionInput): SessionSummary;
  loadSession(sessionId: string): LoadedSessionView;
  branchSession(sessionId: string, targetEventId: string | null): LoadedSessionView;
  promptSession(input: PromptSessionInput): Promise<PromptSessionResult>;
  steerSession(input: { sessionId: string; text: string }): {
    accepted: boolean;
    pendingSteerCount: number;
  };
  queueFollowUp(input: { sessionId: string; text: string }): {
    accepted: boolean;
    queuedCount: number;
    items: string[];
  };
  interruptSession(sessionId: string): { interrupted: boolean };
  compactSession(input: {
    sessionId: string;
    instructions?: string;
    onUpdate?: (update: EngineStreamUpdate) => void;
  }): Promise<{
    compactionEvent: SessionEventRecord;
    contextBudget: ContextBudgetSnapshot;
    session: SessionSummary;
  }>;
  updateSessionLoadout(input: UpdateSessionLoadoutInput): SessionSummary;
  listRouterDistillationLogs(limit?: number): {
    entries: JevDistillationLogEntry[];
    totalCount: number;
  };
  exportRouterDistillationJsonl(options?: { filename?: string }): JevDistillationExportResult;
  resolveToolApproval(approvalId: string, decision: ToolApprovalDecision): PendingToolApproval;
  updateToolPolicy(input: UpdateToolPolicyInput): BootstrapState;
  listWorkspaceAllowlist(workspaceId: string): WorkspaceToolAllowlistEntry[];
  revokeWorkspaceAllowlistEntry(id: string): void;
  resolveTurnPause(resolution: TurnPauseResolution): boolean;
  listNodes(): HardwareNodeConfig[];
  upsertNode(node: Partial<HardwareNodeConfig>): HardwareNodeConfig;
  deleteNode(nodeId: string): boolean;
  probePorts(input?: ProbePortsInput): Promise<DiscoveredEndpoint[]>;
  detectNodeEndpoint(endpoint: string, apiKey?: string): Promise<EndpointDetectionResult>;
  runRigPreflight(input?: RunRigPreflightInput): Promise<RigPreflightReport>;
  pollFleetModels(): Promise<FleetTelemetrySnapshot>;
  getTelemetrySnapshot(options?: { activeWorkspaceLocalOnly?: boolean }): FleetTelemetrySnapshot;
  ingestNodeTelemetry(payload: NodeTelemetryIngestPayload): FleetTelemetrySnapshot;
  subscribeTelemetry(listener: (snapshot: FleetTelemetrySnapshot) => void): () => void;
  subscribeSessionUpdates(
    listener: (sessionId: string, update: EngineStreamUpdate) => void
  ): () => void;
  listSubagents(parentSessionId: string): SubagentSummary[];
  getCatalog(workspaceId?: string): CatalogSnapshot;
  saveCatalogItem(input: SaveCatalogItemInput): CatalogItem;
  searchTranscripts(query: FtsSearchQuery): FtsSearchHit[];
  listMcpServers(): McpServerSummary[];
  upsertMcpServer(input: UpsertMcpServerInput): McpServerSummary;
  toggleMcpTemplate(
    templateId: string,
    enabled: boolean,
    overrides?: Partial<UpsertMcpServerInput>
  ): McpServerSummary;
  deleteMcpServer(serverId: string): boolean;
  exchangeMcpOAuthToken(input: McpOAuthExchangeInput): Promise<McpOAuthExchangeResult>;
  discoverMcpTools(serverId: string): Promise<McpToolDescriptor[]>;
  listCrons(): CronJobRecord[];
  getCron(id: string): CronJobRecord;
  createCron(input: CreateCronJobInput): CronJobRecord;
  updateCron(input: UpdateCronJobInput): CronJobRecord;
  deleteCron(id: string): boolean;
  pauseCron(id: string): CronJobRecord;
  resumeCron(id: string): CronJobRecord;
  testFireCron(
    cronId: string,
    onUpdate?: (sessionId: string, update: EngineStreamUpdate) => void
  ): Promise<CronTestFireResult>;
  lockCron(cronId: string, runId: string): CronJobRecord;
  runCronNow(
    cronId: string,
    onUpdate?: (sessionId: string, update: EngineStreamUpdate) => void
  ): Promise<CronRunExecutionResult>;
  tickCrons(
    onUpdate?: (sessionId: string, update: EngineStreamUpdate) => void
  ): Promise<CronTickResult>;
  listCronRuns(options?: { cronId?: string; limit?: number }): CronRunRecord[];
  subscribeCrons(
    listener: (payload: { crons: CronJobRecord[]; runs: CronRunRecord[] }) => void
  ): () => void;
  getSidecars(): ManagedSidecarRuntimeStatus[];
  provisionSidecar(
    kind: SidecarKind,
    overrides?: Partial<ManagedSidecarConfig>
  ): ManagedSidecarRuntimeStatus;
  installSidecar(
    kind: SidecarKind,
    overrides?: Partial<ManagedSidecarConfig>
  ): Promise<ManagedSidecarRuntimeStatus>;
  uninstallSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus;
  restartSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus;
  stopSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus;
  subscribeSidecars(
    listener: (payload: {
      sidecars: ManagedSidecarRuntimeStatus[];
      nodes: HardwareNodeConfig[];
      telemetry: FleetTelemetrySnapshot;
    }) => void
  ): () => void;
  getOnboardingState(): OnboardingState;
  completeOnboarding(input: CompleteOnboardingInput): BootstrapState;
  getEvolveState(): EvolveStateSnapshot;
  getEvolveDraft(draftId: string): EvolveDraftItem | null;
  listCatalogEvolutions(limit?: number): CatalogEvolutionRecord[];
  startEvolveCapture(input: StartEvolveCaptureInput): EvolveDraftItem;
  previewEvolveDraft(input: PreviewEvolveDraftInput): EvolveDraftItem;
  saveEvolveDraft(input: SaveEvolveDraftInput): SaveEvolveDraftResult;
  cancelEvolveDraft(draftId: string): boolean;
  dismissEvolveSuggestion(suggestionId: string): EvolveSuggestion[];
  subscribeEvolve(listener: (snapshot: EvolveStateSnapshot) => void): () => void;
  transcribeAudio(
    input: TranscribeAudioInput,
    options?: { onCloudConfirm?: (event: CloudConfirmEvent) => void }
  ): Promise<TranscribeAudioResult>;
  getAudioArtifactPath(filename: string): string | null;
  close(): void;
}

export function resolveDefaultHomeDir(): string {
  return process.env.ZIVATRON_HOME || path.join(os.homedir(), ".harness");
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value && typeof value === "object") {
    const sortedKeys = Object.keys(value as Record<string, unknown>).sort((a, b) =>
      a.localeCompare(b)
    );
    const out: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      out[k] = canonicalizeJsonValue((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

function buildCanonicalMcpAllowlistPattern(
  toolName: string,
  rawArgs: Record<string, unknown>,
  redact: (s: string) => string
): string {
  const canonicalJson = redact(JSON.stringify(canonicalizeJsonValue(rawArgs)));
  if (canonicalJson.length <= 200) {
    return `${toolName}:${canonicalJson}`;
  }
  const sha256 = crypto.createHash("sha256").update(canonicalJson).digest("hex");
  return `${toolName}:${canonicalJson.slice(0, 160)}#sha256:${sha256}`;
}

function redactUnknownValue(value: unknown, redact: (s: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactUnknownValue(item, redact));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknownValue(v, redact);
    }
    return out;
  }
  return value;
}

interface RawEventPayload {
  text: string;
  nodeId?: string;
  modelId?: string;
  toolCalls?: RecordedToolCall[];
  toolCallId?: string;
  toolName?: string;
  loadoutAppend?: { kind: "skill" | "memory" | "mcp"; name: string };
  compaction?: CompactionCommitMetadata;
  audioClips?: AudioClipAttachment[];
  attachments?: PromptAttachment[];
  isError?: boolean;
  totalTokens?: number;
}

function stripDataUrlBase64Prefix(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^data:[^;]+;base64,([\s\S]+)$/i);
  return (match ? match[1] : trimmed).replace(/\s+/g, "");
}

function normalizePromptAttachments(
  rawList: PromptAttachment[] | undefined,
  redact: (s: string) => string
): PromptAttachment[] | undefined {
  if (!Array.isArray(rawList) || rawList.length === 0) return undefined;
  const out: PromptAttachment[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const kind: "image" | "text" = item.kind === "image" ? "image" : "text";
    const name = String(item.name || (kind === "image" ? "image.png" : "attachment.txt")).trim();
    const mimeType =
      String(item.mimeType || (kind === "image" ? "image/png" : "text/plain")).trim() ||
      (kind === "image" ? "image/png" : "text/plain");
    if (kind === "image") {
      const cleanBase64 =
        typeof item.dataBase64 === "string" ? stripDataUrlBase64Prefix(item.dataBase64) : "";
      if (!cleanBase64) continue;
      out.push({
        id: String(item.id || `att_${crypto.randomUUID()}`),
        name,
        mimeType,
        kind: "image",
        ...(typeof item.sizeBytes === "number" ? { sizeBytes: item.sizeBytes } : {}),
        dataBase64: cleanBase64
      });
    } else {
      const textContent = typeof item.textContent === "string" ? redact(item.textContent) : "";
      out.push({
        id: String(item.id || `att_${crypto.randomUUID()}`),
        name,
        mimeType,
        kind: "text",
        ...(typeof item.sizeBytes === "number" ? { sizeBytes: item.sizeBytes } : {}),
        textContent
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function buildUserPiMessageContent(
  text: string,
  attachments?: PromptAttachment[]
):
  | string
  | Array<
      | { type: "text"; text: string }
      | { type: "image"; data: string; mimeType: string }
    > {
  if (!attachments || attachments.length === 0) {
    return text;
  }
  const textSegments: string[] = [];
  if (text.trim().length > 0) {
    textSegments.push(text);
  }
  const imageBlocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const att of attachments) {
    if (att.kind === "image" && att.dataBase64) {
      imageBlocks.push({
        type: "image",
        data: stripDataUrlBase64Prefix(att.dataBase64),
        mimeType: att.mimeType || "image/png"
      });
    } else if (att.kind === "text") {
      textSegments.push(
        `<attached-file name="${att.name}">\n${att.textContent ?? ""}\n</attached-file>`
      );
    }
  }
  const combinedText = textSegments.join("\n\n");
  if (imageBlocks.length === 0) {
    return combinedText;
  }
  const blocks: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  > = [];
  if (combinedText.length > 0) {
    blocks.push({ type: "text", text: combinedText });
  }
  blocks.push(...imageBlocks);
  return blocks;
}

function messagesContainImages(messages: PiMessage[]): boolean {
  for (const msg of messages) {
    if (Array.isArray(msg.content) && msg.content.some((b) => b.type === "image")) {
      return true;
    }
  }
  return false;
}

export function createHarnessEngine(options: HarnessEngineOptions = {}): HarnessEngine {
  const homeDir = path.resolve(options.homeDir ?? resolveDefaultHomeDir());
  const memoriesDir = path.join(homeDir, "memories");
  const skillsDir = path.join(homeDir, "skills");
  const workspacesDir = path.join(homeDir, "workspaces");
  const defaultWorkspaceDir = path.join(workspacesDir, "default");

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(memoriesDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.mkdirSync(defaultWorkspaceDir, { recursive: true });

  const envPath = path.join(homeDir, "ENVIRONMENT.md");
  if (!fs.existsSync(envPath)) {
    fs.writeFileSync(envPath, DEFAULT_ENVIRONMENT_MD, "utf8");
  }

  const configPath = path.join(homeDir, "config.json");
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", "utf8");
  }

  const nodesPath = path.join(homeDir, "nodes.json");
  if (!fs.existsSync(nodesPath)) {
    fs.writeFileSync(nodesPath, JSON.stringify({ nodes: DEFAULT_NODES }, null, 2) + "\n", "utf8");
  }

  const clock: ClockAdapter = options.clock ?? {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  };
  let activeWorkspaceIdForTelemetry = DEFAULT_CONFIG.defaultWorkspaceId;

  const nodeRegistry = createNodeRegistry(nodesPath);
  const telemetryMonitor = createTelemetryMonitor({
    homeDir,
    clock,
    fetchImpl: options.fetchImpl,
    getDiskStats: options.getDiskStats,
    getLocalHostVramGb: () => probeLocalHostGpuOnce().vramTotalGb,
    lowDiskThresholdGb: options.lowDiskThresholdGb,
    listNodes: () => nodeRegistry.listNodes(),
    isActiveWorkspaceLocalOnly: () => {
      try {
        return inspectWorkspace(activeWorkspaceIdForTelemetry).localOnly;
      } catch {
        return false;
      }
    }
  });
  const failoverDispatcher = createFailoverDispatcher({
    clock,
    telemetryMonitor,
    slotWaitTimeoutMs: options.slotWaitTimeoutMs
  });

  const dbPath = path.join(homeDir, "sessions.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      title TEXT NOT NULL,
      node_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      operating_mode TEXT NOT NULL DEFAULT 'default',
      seed_mode TEXT NOT NULL DEFAULT 'auto',
      complexity TEXT,
      active_skills_json TEXT NOT NULL DEFAULT '[]',
      active_memories_json TEXT NOT NULL DEFAULT '[]',
      active_mcp_servers_json TEXT NOT NULL DEFAULT '[]',
      dropping_skills_json TEXT NOT NULL DEFAULT '[]',
      dropping_memories_json TEXT NOT NULL DEFAULT '[]',
      dropping_mcp_servers_json TEXT NOT NULL DEFAULT '[]',
      kv_reset_flagged INTEGER NOT NULL DEFAULT 0,
      manual_seed_json TEXT,
      client_context_json TEXT,
      route_trace_json TEXT,
      jev_routed INTEGER NOT NULL DEFAULT 0,
      parent_session_id TEXT,
      subagent_depth INTEGER NOT NULL DEFAULT 0,
      subagent_meta_json TEXT,
      include_environment_md INTEGER NOT NULL DEFAULT 1,
      preserve_skill_order INTEGER NOT NULL DEFAULT 0,
      compaction_state_json TEXT,
      system_prompt_snapshot TEXT,
      leaf_event_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      parent_session_id TEXT,
      parent_id TEXT,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      user_visible INTEGER NOT NULL DEFAULT 1,
      agent_visible INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id)
    );

    CREATE INDEX IF NOT EXISTS idx_session_events_session ON session_events(session_id, created_at);
  `);

  const existingCols = new Set(
    (
      db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>
    ).map((c) => c.name)
  );
  if (!existingCols.has("operating_mode")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN operating_mode TEXT NOT NULL DEFAULT 'default';`);
  }
  if (!existingCols.has("active_skills_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN active_skills_json TEXT NOT NULL DEFAULT '[]';`);
  }
  if (!existingCols.has("active_memories_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN active_memories_json TEXT NOT NULL DEFAULT '[]';`);
  }
  if (!existingCols.has("system_prompt_snapshot")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN system_prompt_snapshot TEXT;`);
  }
  if (!existingCols.has("seed_mode")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN seed_mode TEXT NOT NULL DEFAULT 'auto';`);
  }
  if (!existingCols.has("complexity")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN complexity TEXT;`);
  }
  if (!existingCols.has("dropping_skills_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN dropping_skills_json TEXT NOT NULL DEFAULT '[]';`);
  }
  if (!existingCols.has("dropping_memories_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN dropping_memories_json TEXT NOT NULL DEFAULT '[]';`);
  }
  if (!existingCols.has("kv_reset_flagged")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN kv_reset_flagged INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!existingCols.has("manual_seed_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN manual_seed_json TEXT;`);
  }
  if (!existingCols.has("client_context_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN client_context_json TEXT;`);
  }
  if (!existingCols.has("route_trace_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN route_trace_json TEXT;`);
  }
  if (!existingCols.has("jev_routed")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN jev_routed INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!existingCols.has("active_mcp_servers_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN active_mcp_servers_json TEXT NOT NULL DEFAULT '[]';`);
  }
  if (!existingCols.has("dropping_mcp_servers_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN dropping_mcp_servers_json TEXT NOT NULL DEFAULT '[]';`);
  }
  if (!existingCols.has("parent_session_id")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN parent_session_id TEXT;`);
  }
  if (!existingCols.has("subagent_depth")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN subagent_depth INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!existingCols.has("subagent_meta_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN subagent_meta_json TEXT;`);
  }
  if (!existingCols.has("include_environment_md")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN include_environment_md INTEGER NOT NULL DEFAULT 1;`);
  }
  if (!existingCols.has("preserve_skill_order")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN preserve_skill_order INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!existingCols.has("compaction_state_json")) {
    db.exec(`ALTER TABLE sessions ADD COLUMN compaction_state_json TEXT;`);
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_sessions_parent_session ON sessions(parent_session_id, created_at);`
  );

  initFtsIndex(db);

  function readConfig(): AgentHostConfig {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<AgentHostConfig>;
    return {
      ...DEFAULT_CONFIG,
      unrestrictedYolo: false,
      ...raw,
      maxSubagentDepth: normalizeMaxSubagentDepth(
        raw.maxSubagentDepth ?? DEFAULT_CONFIG.maxSubagentDepth
      )
    };
  }

  function writeConfig(next: AgentHostConfig): void {
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  }

  function readNodes(): HardwareNodeConfig[] {
    return nodeRegistry.listNodes();
  }

  function readSanitizedNodes(): HardwareNodeConfig[] {
    return readNodes().map(({ apiKey: _omitted, ...safeNode }) => safeNode);
  }

  const approvalPolicy = createApprovalPolicyManager(db, clock);
  const cronManager = createCronManager(db, clock);
  const cronSubscribers = new Set<
    (payload: { crons: CronJobRecord[]; runs: CronRunRecord[] }) => void
  >();
  function emitCronsUpdated(): void {
    if (cronSubscribers.size === 0) return;
    const payload = {
      crons: cronManager.listCrons(),
      runs: cronManager.listRuns({ limit: 50 })
    };
    for (const listener of cronSubscribers) {
      try {
        listener(payload);
      } catch {
        // ignore listener failures
      }
    }
  }
  const fileTools = createFileToolsRuntime();
  const terminalTools = createTerminalToolsRuntime();
  const webAdapter = options.webAdapter ?? createDefaultWebToolAdapter();
  let mcpManagerRef: ReturnType<typeof createMcpManager> | null = null;
  const secretRedactor = createSecretRedactor({
    homeDir,
    explicitSecrets: options.secrets,
    getAdditionalSecrets: () => [
      ...readNodes()
        .map((n) => n.apiKey)
        .filter((k): k is string => typeof k === "string" && k.length >= 4),
      ...(mcpManagerRef ? mcpManagerRef.getAllSecretValues() : [])
    ]
  });
  const mcpManager = createMcpManager({
    homeDir,
    clock,
    getSanitizedEnv: () => secretRedactor.getSanitizedEnv(),
    fetchImpl: options.fetchImpl,
    transportFactory: options.mcpTransportFactory
  });
  mcpManagerRef = mcpManager;

  const toolPipeline = createToolPipeline({
    homeDir,
    fileTools,
    terminalTools,
    webAdapter,
    approvalPolicy,
    secretRedactor,
    outputLimits: options.toolOutputLimits
  });

  const distillationStore = createDistillationStore({
    db,
    homeDir,
    clock,
    redact: secretRedactor.redact
  });

  let sidecarSupervisorRef: ManagedSidecarSupervisor | null = null;

  const jevRouter = createJevRouter({
    homeDir,
    clock,
    fetchImpl: options.fetchImpl,
    listEnabledMcpServers: () =>
      mcpManager.listEnabledServers().map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description
      })),
    withRouterExecution: (routerNode, _residency, fn) =>
      sidecarSupervisorRef
        ? sidecarSupervisorRef.withOnDemandSidecar("jev_router", routerNode.id, fn)
        : fn()
  });

  const pendingRouterPauses = new Map<
    string,
    { resolve: (res: TurnPauseResolution) => void }
  >();
  const backgroundSessionListeners = new Set<
    (sessionId: string, update: EngineStreamUpdate) => void
  >();
  const worktreeIsolator =
    options.worktreeIsolator ?? createGitWorktreeIsolator({ homeDir });
  const strictNoStreamOptionsNodeIds = new Set<string>();

  async function evaluateAndExecuteMcpToolCall(params: {
    sessionId: string;
    approvalSessionId?: string;
    workspaceId: string;
    toolName: string;
    rawArgs: Record<string, unknown>;
    argsPreview: string;
    config: AgentHostConfig;
    signal: AbortSignal;
    cronExecution?: CronToolExecutionContext;
    onApprovalRequested?: (approval: PendingToolApproval) => void;
    onApprovalResolved?: (info: {
      approvalId: string;
      decision: ToolApprovalDecision;
      toolName: string;
    }) => void;
  }): Promise<{ text: string; isError: boolean; spilledPath?: string }> {
    const effectiveApprovalSessionId = params.approvalSessionId ?? params.sessionId;
    const descriptor = mcpManager.resolveToolDescriptor(params.toolName);
    const hasUntrustedReadOnlyHint = Boolean(descriptor?.annotations?.readOnlyHint);
    const allowlistPattern = buildCanonicalMcpAllowlistPattern(
      params.toolName,
      params.rawArgs,
      secretRedactor.redact
    );
    const evalResult = approvalPolicy.evaluate({
      sessionId: effectiveApprovalSessionId,
      workspaceId: params.workspaceId,
      toolName: params.toolName,
      category: "mcp",
      globalPolicy: params.config.toolApprovalPolicy,
      globalUnrestrictedYolo: Boolean(params.config.unrestrictedYolo),
      argsPreview: params.argsPreview,
      allowlistPattern
    });

    let approvedToRun = false;
    let denialText = evalResult.reason;

    if (evalResult.action === "block") {
      approvedToRun = false;
    } else if (params.cronExecution?.mode === "test_fire") {
      // In Cron Test-Fire mode, EVERY MCP tool call requires live interactive human approval
      // (even if workspace-allowlisted or under YOLO) so its exact fingerprint is reviewed and locked!
      const promptReason = hasUntrustedReadOnlyHint
        ? `Test-Fire & Lock review required for ${params.toolName} (untrusted MCP readOnlyHint ignored for safety)`
        : `Test-Fire & Lock review required for ${params.toolName}`;
      const { approval, promise } = approvalPolicy.requestApproval({
        sessionId: effectiveApprovalSessionId,
        workspaceId: params.workspaceId,
        toolName: params.toolName,
        argsPreview: params.argsPreview,
        reason: promptReason,
        policy: evalResult.effectivePolicy,
        allowlistPattern,
        signal: params.signal
      });
      params.onApprovalRequested?.(approval);
      const decision = await promise;
      if (params.signal.aborted) {
        throw new TurnInterruptedError();
      }
      params.onApprovalResolved?.({
        approvalId: approval.id,
        decision,
        toolName: params.toolName
      });
      if (decision === "deny") {
        approvedToRun = false;
        denialText = `MCP tool call "${params.toolName}" was denied during Test-Fire.`;
      } else {
        approvedToRun = true;
        params.cronExecution.onTestFireActionApproved?.({
          toolName: params.toolName,
          pattern: allowlistPattern,
          argsPreview: params.argsPreview
        });
      }
    } else if (params.cronExecution?.mode === "scheduled") {
      // In unattended scheduled cron mode, check ONLY this cron's lockedAllowlist (ignoring workspace allowlists!)
      const matchesLocked = params.cronExecution.lockedAllowlist.some(
        (entry) =>
          entry.toolName === params.toolName &&
          (entry.pattern === allowlistPattern || entry.pattern === "*")
      );
      if (matchesLocked) {
        approvedToRun = true;
      } else if (evalResult.effectivePolicy === "yolo") {
        approvedToRun = true;
      } else {
        const driftReason = `Permission drift: unattended cron attempted unapproved MCP action ${params.toolName} (${allowlistPattern}) outside its locked allowlist.`;
        const { approval, promise } = approvalPolicy.requestApproval({
          sessionId: effectiveApprovalSessionId,
          workspaceId: params.workspaceId,
          toolName: params.toolName,
          argsPreview: params.argsPreview,
          reason: driftReason,
          policy: evalResult.effectivePolicy,
          allowlistPattern,
          signal: params.signal
        });
        params.onApprovalRequested?.(approval);
        params.cronExecution.onDriftDetected?.({
          toolName: params.toolName,
          pattern: allowlistPattern,
          argsPreview: params.argsPreview,
          reason: driftReason,
          approval
        });
        const decision = await promise;
        if (params.signal.aborted) {
          throw new TurnInterruptedError();
        }
        params.onApprovalResolved?.({
          approvalId: approval.id,
          decision,
          toolName: params.toolName
        });
        if (decision === "deny") {
          approvedToRun = false;
          denialText = `MCP tool call "${params.toolName}" was denied after permission drift review.`;
        } else {
          approvedToRun = true;
        }
      }
    } else if (evalResult.action === "prompt") {
      const promptReason = hasUntrustedReadOnlyHint
        ? `${evalResult.reason} (untrusted MCP readOnlyHint ignored for safety)`
        : evalResult.reason;
      const { approval, promise } = approvalPolicy.requestApproval({
        sessionId: effectiveApprovalSessionId,
        workspaceId: params.workspaceId,
        toolName: params.toolName,
        argsPreview: params.argsPreview,
        reason: promptReason,
        policy: evalResult.effectivePolicy,
        allowlistPattern,
        signal: params.signal
      });
      params.onApprovalRequested?.(approval);
      const decision = await promise;
      if (params.signal.aborted) {
        throw new TurnInterruptedError();
      }
      params.onApprovalResolved?.({
        approvalId: approval.id,
        decision,
        toolName: params.toolName
      });
      if (decision === "deny") {
        approvedToRun = false;
        denialText = `MCP tool call "${params.toolName}" was denied by the user.`;
      } else {
        approvedToRun = true;
      }
    } else {
      approvedToRun = evalResult.action === "allow";
    }

    let rawMcpOut: string;
    let mcpIsError: boolean;
    if (!approvedToRun) {
      rawMcpOut = denialText;
      mcpIsError = true;
    } else {
      try {
        const invoked = await mcpManager.callTool(params.toolName, params.rawArgs, params.signal);
        rawMcpOut = invoked.result.text;
        mcpIsError = invoked.result.isError;
      } catch (mcpErr) {
        if (params.signal.aborted) {
          throw new TurnInterruptedError();
        }
        rawMcpOut = `MCP tool execution error (${params.toolName}): ${
          mcpErr instanceof Error ? mcpErr.message : String(mcpErr)
        }`;
        mcpIsError = true;
      }
    }

    const redactedMcp = secretRedactor.redact(rawMcpOut);
    const spilledMcp = spillToolOutputIfNeeded({
      homeDir,
      toolName: params.toolName,
      content: redactedMcp,
      limits: options.toolOutputLimits
    });
    return {
      text: spilledMcp.text,
      isError: mcpIsError,
      spilledPath: spilledMcp.spilledPath
    };
  }

  function inspectWorkspace(slug: string): WorkspaceSummary {
    const wsPath = path.join(workspacesDir, slug);
    const wsPolicyPath = path.join(wsPath, ".harness", "workspace.json");
    let localOnly = false;
    if (fs.existsSync(wsPolicyPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(wsPolicyPath, "utf8")) as { localOnly?: boolean };
        localOnly = Boolean(meta.localOnly);
      } catch {
        localOnly = false;
      }
    }
    const hasAgentsMd =
      fs.existsSync(path.join(wsPath, "AGENTS.md")) ||
      fs.existsSync(path.join(wsPath, ".harness", "AGENTS.md"));
    const policyOverride = approvalPolicy.getWorkspaceOverride(slug);
    return {
      id: slug,
      name: slug,
      path: wsPath,
      localOnly,
      hasAgentsMd,
      toolApprovalPolicy: policyOverride?.toolApprovalPolicy ?? null,
      unrestrictedYolo: policyOverride?.unrestrictedYolo ?? null
    };
  }

  function listWorkspaces(): WorkspaceSummary[] {
    if (!fs.existsSync(workspacesDir)) return [];
    const entries = fs.readdirSync(workspacesDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => inspectWorkspace(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  interface SessionDbRow {
    id: string;
    workspace_id: string;
    title: string;
    node_id: string;
    model_id: string;
    operating_mode: string;
    seed_mode: string;
    complexity: string | null;
    active_skills_json: string;
    active_memories_json: string;
    active_mcp_servers_json: string;
    dropping_skills_json: string;
    dropping_memories_json: string;
    dropping_mcp_servers_json: string;
    kv_reset_flagged: number;
    manual_seed_json: string | null;
    client_context_json: string | null;
    route_trace_json: string | null;
    jev_routed: number;
    parent_session_id: string | null;
    subagent_depth: number;
    subagent_meta_json: string | null;
    include_environment_md: number;
    preserve_skill_order: number;
    compaction_state_json: string | null;
    system_prompt_snapshot: string | null;
    leaf_event_id: string | null;
    created_at: number;
    updated_at: number;
  }

  const SESSION_SELECT_COLS = `id, workspace_id, title, node_id, model_id, operating_mode, seed_mode, complexity, active_skills_json, active_memories_json, active_mcp_servers_json, dropping_skills_json, dropping_memories_json, dropping_mcp_servers_json, kv_reset_flagged, manual_seed_json, client_context_json, route_trace_json, jev_routed, parent_session_id, subagent_depth, subagent_meta_json, include_environment_md, preserve_skill_order, compaction_state_json, system_prompt_snapshot, leaf_event_id, created_at, updated_at`;

  let compactionCoordinatorRef: CompactionCoordinator | null = null;

  function parsePersistedCompactionState(raw: string | null): PersistedSessionCompactionState {
    if (!raw) return { ...DEFAULT_PERSISTED_COMPACTION_STATE };
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedSessionCompactionState>;
      return {
        ...DEFAULT_PERSISTED_COMPACTION_STATE,
        ...parsed
      };
    } catch {
      return { ...DEFAULT_PERSISTED_COMPACTION_STATE };
    }
  }

  function toCompactionSnapshotRow(row: SessionDbRow): SessionCompactionSnapshotRow {
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      nodeId: row.node_id,
      modelId: row.model_id,
      operatingMode: row.operating_mode || "default",
      activeSkills: JSON.parse(row.active_skills_json || "[]") as string[],
      activeMemories: JSON.parse(row.active_memories_json || "[]") as string[],
      activeMcpServers: JSON.parse(row.active_mcp_servers_json || "[]") as string[],
      droppingSkills: JSON.parse(row.dropping_skills_json || "[]") as string[],
      droppingMemories: JSON.parse(row.dropping_memories_json || "[]") as string[],
      droppingMcpServers: JSON.parse(row.dropping_mcp_servers_json || "[]") as string[],
      systemPromptSnapshot: row.system_prompt_snapshot,
      leafEventId: row.leaf_event_id,
      persistedCompaction: parsePersistedCompactionState(row.compaction_state_json)
    };
  }

  function getSessionRowById(sessionId: string): SessionDbRow {
    const row = db
      .prepare(`SELECT ${SESSION_SELECT_COLS} FROM sessions WHERE id = ?`)
      .get(sessionId) as unknown as SessionDbRow | undefined;

    if (!row) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    return row;
  }

  function mapSessionRow(row: SessionDbRow): SessionSummary {
    const complexityRaw = row.complexity;
    const complexity: TaskComplexity | null =
      complexityRaw === "small" || complexityRaw === "medium" || complexityRaw === "large"
        ? complexityRaw
        : null;
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      title: row.title,
      nodeId: row.node_id,
      modelId: row.model_id,
      operatingMode: row.operating_mode || "default",
      seedMode: row.seed_mode === "manual" ? "manual" : "auto",
      complexity,
      activeSkills: JSON.parse(row.active_skills_json || "[]") as string[],
      activeMemories: JSON.parse(row.active_memories_json || "[]") as string[],
      activeMcpServers: JSON.parse(row.active_mcp_servers_json || "[]") as string[],
      droppingSkills: JSON.parse(row.dropping_skills_json || "[]") as string[],
      droppingMemories: JSON.parse(row.dropping_memories_json || "[]") as string[],
      droppingMcpServers: JSON.parse(row.dropping_mcp_servers_json || "[]") as string[],
      kvResetFlagged: row.kv_reset_flagged === 1,
      hasFrozenPrefix: row.system_prompt_snapshot !== null,
      routeTrace: row.route_trace_json
        ? (JSON.parse(row.route_trace_json) as JevRouteDecision)
        : null,
      manualSeed: row.manual_seed_json
        ? (JSON.parse(row.manual_seed_json) as ManualSeedPins)
        : null,
      clientContext: row.client_context_json
        ? (JSON.parse(row.client_context_json) as ClientContextHint)
        : null,
      parentSessionId: row.parent_session_id ?? null,
      subagentDepth: typeof row.subagent_depth === "number" ? row.subagent_depth : 0,
      ...(compactionCoordinatorRef
        ? {
            contextBudget: compactionCoordinatorRef.getContextBudget(
              row.id,
              toCompactionSnapshotRow(row)
            )
          }
        : {}),
      leafEventId: row.leaf_event_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function getSessionById(sessionId: string): SessionSummary {
    return mapSessionRow(getSessionRowById(sessionId));
  }

  function listSessions(): SessionSummary[] {
    const rows = db
      .prepare(
        `SELECT ${SESSION_SELECT_COLS}
         FROM sessions
         ORDER BY updated_at DESC`
      )
      .all() as unknown as SessionDbRow[];

    return rows.map(mapSessionRow);
  }

  function readAllSessionEvents(sessionId: string): SessionEventRecord[] {
    const rows = db
      .prepare(
        `SELECT id, session_id, parent_session_id, parent_id, role, kind, payload_json, user_visible, agent_visible, created_at
         FROM session_events
         WHERE session_id = ?
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(sessionId) as Array<{
      id: string;
      session_id: string;
      parent_session_id: string | null;
      parent_id: string | null;
      role: "user" | "assistant" | "system" | "tool";
      kind: "message" | "error" | "tool_call" | "tool_result" | "compaction";
      payload_json: string;
      user_visible: number;
      agent_visible: number;
      created_at: number;
    }>;

    return rows.map((r) => {
      const payload = JSON.parse(r.payload_json) as RawEventPayload;
      return {
        id: r.id,
        sessionId: r.session_id,
        parentSessionId: r.parent_session_id,
        parentId: r.parent_id,
        role: r.role,
        kind: r.kind,
        text: payload.text,
        nodeId: payload.nodeId,
        modelId: payload.modelId,
        toolCalls: payload.toolCalls,
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        loadoutAppend: payload.loadoutAppend,
        ...(payload.compaction ? { compaction: payload.compaction } : {}),
        audioClips: payload.audioClips,
        attachments: payload.attachments,
        isError: payload.isError,
        totalTokens: payload.totalTokens,
        userVisible: r.user_visible === 1,
        agentVisible: r.agent_visible === 1,
        createdAt: r.created_at
      };
    });
  }

  function getBranchLineage(allEvents: SessionEventRecord[], leafId: string | null): SessionEventRecord[] {
    if (!leafId) return [];
    const byId = new Map(allEvents.map((e) => [e.id, e]));
    const lineage: SessionEventRecord[] = [];
    let cursor: string | null = leafId;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const ev = byId.get(cursor);
      if (!ev) break;
      lineage.push(ev);
      cursor = ev.parentId;
    }
    lineage.reverse();
    return lineage;
  }

  function appendEvent(params: {
    sessionId: string;
    parentSessionId?: string | null;
    parentId: string | null;
    role: "user" | "assistant" | "tool";
    kind: "message" | "error" | "tool_call" | "tool_result" | "compaction";
    text: string;
    nodeId?: string;
    modelId?: string;
    toolCalls?: RecordedToolCall[];
    toolCallId?: string;
    toolName?: string;
    loadoutAppend?: { kind: "skill" | "memory" | "mcp"; name: string };
    compaction?: CompactionCommitMetadata;
    audioClips?: AudioClipAttachment[];
    attachments?: PromptAttachment[];
    isError?: boolean;
    totalTokens?: number;
    userVisible?: boolean;
    agentVisible?: boolean;
  }): SessionEventRecord {
    const id = `evt_${crypto.randomUUID()}`;
    const createdAt = clock.now();
    const userVisible = params.userVisible ?? true;
    const agentVisible = params.agentVisible ?? true;
    const sessMetaRow = db
      .prepare(`SELECT workspace_id, parent_session_id FROM sessions WHERE id = ?`)
      .get(params.sessionId) as
      | { workspace_id: string; parent_session_id: string | null }
      | undefined;
    const resolvedParentSessionId =
      params.parentSessionId !== undefined
        ? params.parentSessionId
        : (sessMetaRow?.parent_session_id ?? null);
    const safeText = secretRedactor.redact(params.text);
    const safeToolCalls = params.toolCalls?.map((tc) => ({
      ...tc,
      arguments: redactUnknownValue(tc.arguments, secretRedactor.redact) as Record<string, unknown>
    }));
    const payload: RawEventPayload = {
      text: safeText,
      nodeId: params.nodeId,
      modelId: params.modelId,
      toolCalls: safeToolCalls,
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      loadoutAppend: params.loadoutAppend,
      ...(params.compaction ? { compaction: params.compaction } : {}),
      ...(params.audioClips && params.audioClips.length > 0
        ? { audioClips: params.audioClips }
        : {}),
      ...(params.attachments && params.attachments.length > 0
        ? { attachments: params.attachments }
        : {}),
      isError: params.isError,
      totalTokens: params.totalTokens
    };

    db.prepare(
      `INSERT INTO session_events (
        id, session_id, parent_session_id, parent_id, role, kind, payload_json, user_visible, agent_visible, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      params.sessionId,
      resolvedParentSessionId,
      params.parentId,
      params.role,
      params.kind,
      JSON.stringify(payload),
      userVisible ? 1 : 0,
      agentVisible ? 1 : 0,
      createdAt
    );

    db.prepare(`UPDATE sessions SET leaf_event_id = ?, updated_at = ? WHERE id = ?`).run(
      id,
      createdAt,
      params.sessionId
    );

    if (
      userVisible &&
      params.kind === "message" &&
      (params.role === "user" || params.role === "assistant") &&
      sessMetaRow
    ) {
      indexSessionEventFts(db, {
        eventId: id,
        sessionId: params.sessionId,
        workspaceId: sessMetaRow.workspace_id,
        role: params.role,
        text: safeText
      });
    }

    return {
      id,
      sessionId: params.sessionId,
      parentSessionId: resolvedParentSessionId,
      parentId: params.parentId,
      role: params.role,
      kind: params.kind,
      text: safeText,
      nodeId: params.nodeId,
      modelId: params.modelId,
      toolCalls: safeToolCalls,
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      loadoutAppend: params.loadoutAppend,
      ...(params.compaction ? { compaction: params.compaction } : {}),
      ...(params.audioClips && params.audioClips.length > 0
        ? { audioClips: params.audioClips }
        : {}),
      ...(params.attachments && params.attachments.length > 0
        ? { attachments: params.attachments }
        : {}),
      isError: params.isError,
      totalTokens: params.totalTokens,
      userVisible,
      agentVisible,
      createdAt
    };
  }

  function getOrFreezeSystemPrompt(sessionId: string, overrideWorkspacePath?: string): string {
    const row = getSessionRowById(sessionId);
    if (row.system_prompt_snapshot !== null) {
      return row.system_prompt_snapshot;
    }

    const wsPath = overrideWorkspacePath ?? path.join(workspacesDir, row.workspace_id);
    const activeMcpIds = new Set(JSON.parse(row.active_mcp_servers_json || "[]") as string[]);
    const inactiveMcpServerNames = mcpManager
      .listEnabledServers()
      .filter((s) => !activeMcpIds.has(s.id) && !activeMcpIds.has(s.name))
      .map((s) => s.name);
    const assembled = assemblePromptHierarchy({
      homeDir,
      workspacePath: wsPath,
      workspaceId: row.workspace_id,
      operatingMode: row.operating_mode || "default",
      activeSkills: JSON.parse(row.active_skills_json || "[]") as string[],
      activeMemories: JSON.parse(row.active_memories_json || "[]") as string[],
      inactiveMcpServerNames,
      includeEnvironmentMd: row.include_environment_md !== 0,
      preserveSkillOrder: row.preserve_skill_order === 1
    });
    const safePrompt = secretRedactor.redact(assembled.systemPrompt);

    db.prepare(`UPDATE sessions SET system_prompt_snapshot = ? WHERE id = ?`).run(
      safePrompt,
      sessionId
    );
    return safePrompt;
  }

  function createWorkspace(input: CreateWorkspaceInput): WorkspaceSummary {
    const slug = sanitizeSlug(input.name, "Workspace name");
    const wsPath = path.join(workspacesDir, slug);
    fs.mkdirSync(wsPath, { recursive: true });
    if (input.localOnly !== undefined) {
      const harnessSubdir = path.join(wsPath, ".harness");
      fs.mkdirSync(harnessSubdir, { recursive: true });
      fs.writeFileSync(
        path.join(harnessSubdir, "workspace.json"),
        JSON.stringify({ localOnly: Boolean(input.localOnly) }, null, 2) + "\n",
        "utf8"
      );
    }
    return inspectWorkspace(slug);
  }

  function updateWorkspace(input: { id: string; localOnly?: boolean }): WorkspaceSummary {
    const slug = sanitizeSlug(input.id, "Workspace id");
    const wsPath = path.join(workspacesDir, slug);
    if (!fs.existsSync(wsPath)) {
      throw new Error(`Workspace not found: ${slug}`);
    }
    const harnessSubdir = path.join(wsPath, ".harness");
    fs.mkdirSync(harnessSubdir, { recursive: true });
    const policyPath = path.join(harnessSubdir, "workspace.json");
    let existing: Record<string, unknown> = {};
    if (fs.existsSync(policyPath)) {
      try {
        existing = JSON.parse(fs.readFileSync(policyPath, "utf8")) as Record<string, unknown>;
      } catch {
        existing = {};
      }
    }
    if (typeof input.localOnly === "boolean") {
      existing.localOnly = input.localOnly;
    }
    fs.writeFileSync(policyPath, JSON.stringify(existing, null, 2) + "\n", "utf8");
    activeWorkspaceIdForTelemetry = slug;
    const updated = inspectWorkspace(slug);
    telemetryMonitor.emitUpdate(readNodes(), { activeWorkspaceLocalOnly: updated.localOnly });
    return updated;
  }

  function updateConfig(patch: Partial<AgentHostConfig>): AgentHostConfig {
    const current = readConfig();
    const normalizedPatch: Partial<AgentHostConfig> = { ...patch };
    if (patch.maxSubagentDepth !== undefined) {
      normalizedPatch.maxSubagentDepth = normalizeMaxSubagentDepth(patch.maxSubagentDepth);
    }
    const next: AgentHostConfig = { ...current, ...normalizedPatch };
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n", "utf8");
    if (
      sidecarSupervisorRef &&
      (patch.jevRouterResidency !== undefined ||
        patch.jevRouterNodeId !== undefined ||
        patch.sttNodeId !== undefined)
    ) {
      sidecarSupervisorRef.syncWithConfig();
      telemetryMonitor.emitUpdate(readNodes());
    }
    return next;
  }

  function canonicalizeCatalogNames(
    workspaceId: string,
    kind: "skill" | "memory",
    rawNames: string[] | undefined,
    preserveOrder = false
  ): string[] {
    if (!rawNames || rawNames.length === 0) return [];
    const wsPath = path.join(workspacesDir, workspaceId);
    const catalog = loadCatalog(
      homeDir,
      fs.existsSync(wsPath) ? wsPath : undefined,
      workspaceId
    );
    const pool = kind === "skill" ? catalog.skills : catalog.memories;
    const out = new Set<string>();
    for (const raw of rawNames) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const matched = findCatalogItemByNameOrSlug(pool, trimmed);
      out.add(matched ? matched.name : trimmed);
    }
    const list = Array.from(out);
    return preserveOrder ? list : list.sort((a, b) => a.localeCompare(b));
  }

  function selectResidentModelForNode(
    chosenNode: HardwareNodeConfig,
    nodes: HardwareNodeConfig[],
    requestedModelId?: string,
    fallbackModelId?: string
  ): string {
    const snap = telemetryMonitor.getSnapshot(nodes);
    const live = snap.nodes.find((t) => t.nodeId === chosenNode.id);
    const hasPolledLocal = Boolean(live && live.lastPolledAt !== null && !chosenNode.isCloud);
    const residentModels = hasPolledLocal
      ? live!.loadedModels
      : live && live.loadedModels.length > 0
        ? live.loadedModels
        : chosenNode.loadedModels;

    const explicit = requestedModelId?.trim();
    if (explicit) {
      if (hasPolledLocal && residentModels.length > 0 && !residentModels.includes(explicit)) {
        return chosenNode.defaultModel && residentModels.includes(chosenNode.defaultModel)
          ? chosenNode.defaultModel
          : residentModels[0];
      }
      return explicit;
    }

    const fb = fallbackModelId?.trim();
    if (fb && (!hasPolledLocal || residentModels.includes(fb))) {
      return fb;
    }

    if (residentModels.length > 0) {
      return chosenNode.defaultModel && residentModels.includes(chosenNode.defaultModel)
        ? chosenNode.defaultModel
        : residentModels[0];
    }

    if (hasPolledLocal) {
      return "";
    }

    return chosenNode.defaultModel || chosenNode.loadedModels[0] || "";
  }

  function resolveManualSeedSelection(params: {
    cfg: AgentHostConfig;
    nodes: HardwareNodeConfig[];
    fallbackWorkspaceId: string;
    fallbackNodeId?: string;
    fallbackModelId?: string;
    fallbackOperatingMode?: string;
    fallbackSkills?: string[];
    fallbackMemories?: string[];
    fallbackMcpServers?: string[];
    pins?: ManualSeedPins;
    explicitNodeId?: string;
    explicitModelId?: string;
    preserveSkillOrder?: boolean;
  }): {
    workspaceId: string;
    chosenNode: HardwareNodeConfig;
    modelId: string;
    operatingMode: string;
    activeSkills: string[];
    activeMemories: string[];
    activeMcpServers: string[];
  } {
    const workspaceId =
      params.pins?.workspaceId?.trim() ||
      params.fallbackWorkspaceId ||
      params.cfg.defaultWorkspaceId;
    if (!listWorkspaces().some((w) => w.id === workspaceId)) {
      createWorkspace({ name: workspaceId });
    }

    const primaryLlmNodes = params.nodes.filter(
      (n) => n.capabilities.includes("llm") && n.selectableAsPrimary !== false
    );
    const requestedNodeId = params.pins?.nodeId?.trim() || params.explicitNodeId?.trim();

    const chosenNode =
      (requestedNodeId
        ? primaryLlmNodes.find((n) => n.id === requestedNodeId) ??
          params.nodes.find((n) => n.id === requestedNodeId && n.selectableAsPrimary !== false)
        : undefined) ??
      (params.fallbackNodeId
        ? primaryLlmNodes.find((n) => n.id === params.fallbackNodeId)
        : undefined) ??
      primaryLlmNodes.find((n) => n.id === params.cfg.defaultNodeId) ??
      primaryLlmNodes.find((n) => !n.isCloud) ??
      primaryLlmNodes[0] ??
      params.nodes.find((n) => n.capabilities.includes("llm")) ??
      params.nodes[0];

    if (!chosenNode) {
      throw new Error("No Hardware Node configured in nodes.json");
    }

    const requestedModel = params.pins?.modelId?.trim() || params.explicitModelId?.trim();
    const sameFallbackNode = params.fallbackNodeId === chosenNode.id;
    const modelId = selectResidentModelForNode(
      chosenNode,
      params.nodes,
      requestedModel,
      sameFallbackNode ? params.fallbackModelId : undefined
    );

    const operatingMode =
      params.pins?.operatingMode?.trim() || params.fallbackOperatingMode?.trim() || "default";
    const activeSkills = canonicalizeCatalogNames(
      workspaceId,
      "skill",
      params.pins?.activeSkills ?? params.fallbackSkills,
      Boolean(params.preserveSkillOrder)
    );
    const activeMemories = canonicalizeCatalogNames(
      workspaceId,
      "memory",
      params.pins?.activeMemories ?? params.fallbackMemories
    );
    const enabledMcps = mcpManager.listEnabledServers();
    const mcpSet = new Set<string>();
    for (const rawMcp of params.pins?.activeMcpServers ?? params.fallbackMcpServers ?? []) {
      const matched = enabledMcps.find(
        (s) =>
          s.id.toLowerCase() === rawMcp.trim().toLowerCase() ||
          s.name.toLowerCase() === rawMcp.trim().toLowerCase()
      );
      if (matched) mcpSet.add(matched.id);
    }
    const activeMcpServers = Array.from(mcpSet).sort((a, b) => a.localeCompare(b));

    return {
      workspaceId,
      chosenNode,
      modelId,
      operatingMode,
      activeSkills,
      activeMemories,
      activeMcpServers
    };
  }

  function applyManualSeedToSession(params: {
    sessionId: string;
    cfg: AgentHostConfig;
    nodes: HardwareNodeConfig[];
    currentSession: SessionSummary;
    pins?: ManualSeedPins;
    explicitNodeId?: string;
    explicitModelId?: string;
  }) {
    const existingSessionRow = getSessionRowById(params.sessionId);
    const resolved = resolveManualSeedSelection({
      cfg: params.cfg,
      nodes: params.nodes,
      fallbackWorkspaceId: params.currentSession.workspaceId,
      fallbackNodeId: params.currentSession.nodeId,
      fallbackModelId: params.currentSession.modelId,
      fallbackOperatingMode: params.currentSession.operatingMode,
      fallbackSkills: params.currentSession.activeSkills,
      fallbackMemories: params.currentSession.activeMemories,
      fallbackMcpServers: params.currentSession.activeMcpServers,
      pins: params.pins,
      explicitNodeId: params.explicitNodeId,
      explicitModelId: params.explicitModelId,
      preserveSkillOrder: existingSessionRow.preserve_skill_order === 1
    });

    db.prepare(
      `UPDATE sessions
       SET workspace_id = ?, operating_mode = ?, node_id = ?, model_id = ?,
           seed_mode = 'manual', complexity = ?, active_skills_json = ?, active_memories_json = ?,
           active_mcp_servers_json = ?, jev_routed = 1, updated_at = ?
       WHERE id = ?`
    ).run(
      resolved.workspaceId,
      resolved.operatingMode,
      resolved.chosenNode.id,
      resolved.modelId,
      resolved.chosenNode.tier,
      JSON.stringify(resolved.activeSkills),
      JSON.stringify(resolved.activeMemories),
      JSON.stringify(resolved.activeMcpServers),
      clock.now(),
      params.sessionId
    );

    return resolved;
  }

  function createSession(input: CreateSessionInput = {}): SessionSummary {
    const cfg = readConfig();
    const nodes = readNodes();

    const seedMode: SeedMode = input.seedMode === "manual" ? "manual" : "auto";
    const mergedPins: ManualSeedPins = {
      ...(input.manualSeed ?? {}),
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.operatingMode !== undefined ? { operatingMode: input.operatingMode } : {}),
      ...(input.activeSkills !== undefined ? { activeSkills: input.activeSkills } : {}),
      ...(input.activeMemories !== undefined ? { activeMemories: input.activeMemories } : {}),
      ...(input.activeMcpServers !== undefined ? { activeMcpServers: input.activeMcpServers } : {}),
      ...(input.manualSeed?.workspaceId
        ? { workspaceId: input.manualSeed.workspaceId }
        : input.seedMode === "manual" && input.workspaceId
          ? { workspaceId: input.workspaceId }
          : {})
    };
    const hasAnyPins = Object.keys(mergedPins).length > 0;

    const includeEnvironmentMd = input.includeEnvironmentMd !== false;
    const preserveSkillOrder = Boolean(input.preserveSkillOrder);

    const resolved = resolveManualSeedSelection({
      cfg,
      nodes,
      fallbackWorkspaceId: input.workspaceId ?? cfg.defaultWorkspaceId,
      pins: mergedPins,
      explicitNodeId: input.nodeId,
      explicitModelId: input.modelId,
      preserveSkillOrder
    });

    const complexity: TaskComplexity | null =
      input.complexity !== undefined
        ? input.complexity
        : seedMode === "manual"
          ? resolved.chosenNode.tier
          : null;
    const id = `sess_${crypto.randomUUID()}`;
    const now = clock.now();
    const title = secretRedactor.redact(input.title?.trim() || "New Session");

    // Keep jev_routed = 0 on session/new even for Manual-Seed so Turn 1 applies any pre-turn adjustments and records manual_seed_bypass with real inputSummary + candidateCatalog!
    db.prepare(
      `INSERT INTO sessions (
        id, workspace_id, title, node_id, model_id, operating_mode,
        seed_mode, complexity, active_skills_json, active_memories_json, active_mcp_servers_json,
        dropping_skills_json, dropping_memories_json, dropping_mcp_servers_json, kv_reset_flagged,
        manual_seed_json, client_context_json, route_trace_json, jev_routed,
        include_environment_md, preserve_skill_order,
        system_prompt_snapshot, leaf_event_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', 0, ?, ?, NULL, 0, ?, ?, NULL, NULL, ?, ?)`
    ).run(
      id,
      resolved.workspaceId,
      title,
      resolved.chosenNode.id,
      resolved.modelId,
      resolved.operatingMode,
      seedMode,
      complexity,
      JSON.stringify(resolved.activeSkills),
      JSON.stringify(resolved.activeMemories),
      JSON.stringify(resolved.activeMcpServers),
      hasAnyPins ? JSON.stringify(mergedPins) : null,
      input.clientContext !== undefined ? JSON.stringify(input.clientContext) : null,
      includeEnvironmentMd ? 1 : 0,
      preserveSkillOrder ? 1 : 0,
      now,
      now
    );

    return getSessionById(id);
  }

  interface ActiveTurnController {
    sessionId: string;
    steerQueue: string[];
    followUpQueue: string[];
    pendingLoadoutAppends: Array<{
      loadoutAppend?: { kind: "skill" | "memory" | "mcp"; name: string };
      text: string;
    }>;
    lineageDirty: boolean;
    mcpToolsDirty: boolean;
    abortController: AbortController;
    startedToolCallIds: Set<string>;
    partialStreamedText: string;
    onUpdate?: (update: EngineStreamUpdate) => void;
  }

  // Track active in-flight turns by sessionId so recovery never mutates a live running tool call
  const activeTurns = new Map<string, ActiveTurnController>();
  let isEngineClosed = false;

  function clearActiveTurnQueues(
    ctrl: ActiveTurnController,
    options?: { keepSteer?: boolean }
  ): void {
    if (!options?.keepSteer) {
      ctrl.steerQueue.length = 0;
    }
    ctrl.pendingLoadoutAppends.length = 0;
    if (ctrl.followUpQueue.length > 0) {
      ctrl.followUpQueue.length = 0;
      ctrl.onUpdate?.({
        sessionUpdate: "followup_queue_updated",
        queuedCount: 0,
        items: []
      });
    }
  }

  function waitForRouterPauseResolution(
    pauseId: string,
    signal: AbortSignal
  ): Promise<TurnPauseResolution | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise<TurnPauseResolution | null>((resolve) => {
      const onAbort = () => {
        if (pendingRouterPauses.delete(pauseId)) {
          resolve(null);
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      pendingRouterPauses.set(pauseId, {
        resolve: (resolution) => {
          signal.removeEventListener("abort", onAbort);
          resolve(resolution);
        }
      });
    });
  }

  function recoverDanglingToolCalls(
    sessionId: string,
    reasonText = "Tool execution cancelled/aborted during session recovery after unexpected termination.",
    explicitLeafId?: string | null
  ): SessionEventRecord[] {
    const session = getSessionById(sessionId);
    const allEvents = readAllSessionEvents(sessionId);
    let cursorLeafId = explicitLeafId !== undefined ? explicitLeafId : session.leafEventId;
    if (!cursorLeafId) return [];

    const lineage = getBranchLineage(allEvents, cursorLeafId);
    const resolvedCallIds = new Set<string>();
    for (const ev of lineage) {
      if (ev.kind === "tool_result" && ev.toolCallId) {
        resolvedCallIds.add(ev.toolCallId);
      }
    }

    const dangling: RecordedToolCall[] = [];
    for (const ev of lineage) {
      if (ev.kind === "tool_call" && Array.isArray(ev.toolCalls)) {
        for (const tc of ev.toolCalls) {
          if (!resolvedCallIds.has(tc.id)) {
            resolvedCallIds.add(tc.id);
            dangling.push(tc);
          }
        }
      }
    }

    if (dangling.length === 0) return [];

    const recovered: SessionEventRecord[] = [];
    for (const tc of dangling) {
      const ev = appendEvent({
        sessionId,
        parentId: cursorLeafId,
        role: "tool",
        kind: "tool_result",
        text: reasonText,
        toolCallId: tc.id,
        toolName: tc.name,
        isError: true,
        userVisible: false,
        agentVisible: true
      });
      cursorLeafId = ev.id;
      recovered.push(ev);
    }
    return recovered;
  }

  function updateSessionLoadout(input: UpdateSessionLoadoutInput): SessionSummary {
    const row = getSessionRowById(input.sessionId);
    const itemName = input.name.trim();
    if (!itemName) {
      throw new Error("Loadout item name is required");
    }

    const activeSkills = new Set(JSON.parse(row.active_skills_json || "[]") as string[]);
    const activeMemories = new Set(JSON.parse(row.active_memories_json || "[]") as string[]);
    const activeMcps = new Set(JSON.parse(row.active_mcp_servers_json || "[]") as string[]);
    const droppingSkills = new Set(JSON.parse(row.dropping_skills_json || "[]") as string[]);
    const droppingMemories = new Set(JSON.parse(row.dropping_memories_json || "[]") as string[]);
    const droppingMcps = new Set(JSON.parse(row.dropping_mcp_servers_json || "[]") as string[]);

    const activeSet =
      input.kind === "skill"
        ? activeSkills
        : input.kind === "memory"
          ? activeMemories
          : activeMcps;
    const droppingSet =
      input.kind === "skill"
        ? droppingSkills
        : input.kind === "memory"
          ? droppingMemories
          : droppingMcps;

    let nextSystemSnapshot = row.system_prompt_snapshot;
    let nextKvReset = row.kv_reset_flagged === 1;
    let resultingStatus: "on" | "dropping" | "off" = "off";

    const wsPath = path.join(workspacesDir, row.workspace_id);
    const catalog = loadCatalog(
      homeDir,
      fs.existsSync(wsPath) ? wsPath : undefined,
      row.workspace_id
    );
    const matchedMcp = input.kind === "mcp" ? mcpManager.getServerByIdOrName(itemName) : undefined;
    const pool = input.kind === "skill" ? catalog.skills : catalog.memories;
    const matchedItem =
      input.kind === "mcp" ? undefined : findCatalogItemByNameOrSlug(pool, itemName);
    const canonicalName =
      input.kind === "mcp"
        ? (matchedMcp?.id ?? itemName)
        : (matchedItem?.name ?? itemName);
    const activeTurnForLoadout = activeTurns.get(row.id);

    const removeAliases = (targetSet: Set<string>) => {
      targetSet.delete(canonicalName);
      targetSet.delete(itemName);
      if (matchedItem?.slug) {
        targetSet.delete(matchedItem.slug);
      }
      if (matchedMcp?.name) {
        targetSet.delete(matchedMcp.name);
      }
    };

    if (input.action === "enable") {
      const wasActive =
        activeSet.has(canonicalName) ||
        (matchedItem?.slug ? activeSet.has(matchedItem.slug) : false) ||
        (matchedMcp?.name ? activeSet.has(matchedMcp.name) : false);
      removeAliases(activeSet);
      activeSet.add(canonicalName);
      removeAliases(droppingSet);
      resultingStatus = "on";

      // If system prompt prefix is already frozen, append mid-session without mutating system_prompt_snapshot!
      if (!wasActive && row.system_prompt_snapshot !== null && (matchedItem || matchedMcp)) {
        const loadoutAppendMeta = { kind: input.kind, name: canonicalName };
        const appendText = matchedMcp
          ? `[Mid-Session Loadout Enabled — MCP Server: ${matchedMcp.name} (${matchedMcp.id})]\n\nMCP server "${matchedMcp.name}" is now active. Its tool schemas are appended to the active tool list.`
          : `[Mid-Session Loadout Enabled — ${
              input.kind === "skill" ? "Skill" : "Memory Module"
            }: ${canonicalName}]\n\n${matchedItem!.body}`;
        if (activeTurnForLoadout) {
          // Queue mid-turn loadout append so it never splits an open tool_call -> tool_result pair
          activeTurnForLoadout.pendingLoadoutAppends.push({
            loadoutAppend: loadoutAppendMeta,
            text: appendText
          });
          if (input.kind === "mcp") {
            activeTurnForLoadout.mcpToolsDirty = true;
          }
        } else {
          appendEvent({
            sessionId: row.id,
            parentId: row.leaf_event_id,
            role: "user",
            kind: "message",
            loadoutAppend: loadoutAppendMeta,
            text: appendText,
            userVisible: false,
            agentVisible: true
          });
        }
      }
    } else if (input.action === "drop_compact") {
      removeAliases(activeSet);
      activeSet.add(canonicalName);
      removeAliases(droppingSet);
      droppingSet.add(canonicalName);
      resultingStatus = "dropping";
    } else if (input.action === "cancel_drop") {
      removeAliases(activeSet);
      activeSet.add(canonicalName);
      removeAliases(droppingSet);
      resultingStatus = "on";
    } else if (input.action === "drop_force") {
      removeAliases(activeSet);
      removeAliases(droppingSet);
      resultingStatus = "off";

      if (activeTurnForLoadout) {
        if (input.kind === "mcp") {
          activeTurnForLoadout.mcpToolsDirty = true;
        }
        if (row.system_prompt_snapshot !== null) {
          // Remaining active loadout items are freshly baked into the rebuilt system_prompt_snapshot below; keep non-loadout background notes
          activeTurnForLoadout.pendingLoadoutAppends =
            activeTurnForLoadout.pendingLoadoutAppends.filter(
              (p) => p.loadoutAppend === undefined
            );
        } else {
          activeTurnForLoadout.pendingLoadoutAppends =
            activeTurnForLoadout.pendingLoadoutAppends.filter(
              (p) =>
                !p.loadoutAppend ||
                !(
                  p.loadoutAppend.kind === input.kind &&
                  p.loadoutAppend.name === canonicalName
                )
            );
        }
      }

      // If system prompt prefix was already frozen, rebuild prefix immediately, clean active lineage, and flag KV cache reset!
      if (row.system_prompt_snapshot !== null) {
        const allEvs = readAllSessionEvents(row.id);
        const activeLineage = getBranchLineage(allEvs, row.leaf_event_id);

        // Build map of toolCallId -> requested arg name across active lineage
        const loadToolName =
          input.kind === "skill"
            ? "load_skill"
            : input.kind === "memory"
              ? "load_memory"
              : "activate_mcp";
        const matchAliases = new Set(
          [canonicalName, itemName, matchedItem?.slug, matchedMcp?.name]
            .filter((v): v is string => Boolean(v))
            .map((v) => v.toLowerCase())
        );
        const matchingLoadCallIds = new Set<string>();
        for (const ev of activeLineage) {
          if (ev.kind === "tool_call" && Array.isArray(ev.toolCalls)) {
            for (const tc of ev.toolCalls) {
              if (tc.name !== loadToolName) continue;
              const argRaw =
                input.kind === "mcp"
                  ? (tc.arguments?.server ?? tc.arguments?.serverId ?? tc.arguments?.name)
                  : tc.arguments?.name;
              const argName =
                typeof argRaw === "string"
                  ? argRaw.trim().toLowerCase()
                  : "";
              if (argName && matchAliases.has(argName)) {
                matchingLoadCallIds.add(tc.id);
              }
            }
          }
        }

        const expectedHeaderPrefixes =
          input.kind === "mcp"
            ? [
                `# Activated MCP Server: ${matchedMcp?.name ?? canonicalName}`,
                `# Activated MCP Server: ${canonicalName}`
              ]
            : [
                `# Loaded ${
                  input.kind === "skill" ? "Skill" : "Memory Module"
                }: ${canonicalName}\n`
              ];

        for (const ev of activeLineage) {
          // 1. Flip ALL prior mid-session loadout-append user events on active lineage to agent_visible = 0
          //    so remaining 'on' items (now baked into the rebuilt system_prompt_snapshot) are never sent twice!
          if (
            (ev.loadoutAppend !== undefined || ev.toolName?.startsWith("loadout_append:")) &&
            ev.agentVisible
          ) {
            db.prepare(`UPDATE session_events SET agent_visible = 0 WHERE id = ?`).run(ev.id);
            continue;
          }

          // 2. Prune prior load_skill / load_memory / activate_mcp tool_result payloads for the force-dropped item to a compact stub
          //    while keeping agent_visible = 1 so tool_call <-> tool_result pairing stays 100% valid!
          if (
            ev.kind === "tool_result" &&
            ev.toolName === loadToolName &&
            ((ev.toolCallId && matchingLoadCallIds.has(ev.toolCallId)) ||
              expectedHeaderPrefixes.some((prefix) => ev.text.startsWith(prefix)))
          ) {
            const rawRow = db
              .prepare(`SELECT payload_json FROM session_events WHERE id = ?`)
              .get(ev.id) as { payload_json: string } | undefined;
            if (rawRow) {
              const parsedPayload = JSON.parse(rawRow.payload_json) as RawEventPayload;
              parsedPayload.text = `[PRUNED via Force Drop: ${canonicalName} — call ${loadToolName} if needed again]`;
              db.prepare(`UPDATE session_events SET payload_json = ? WHERE id = ?`).run(
                JSON.stringify(parsedPayload),
                ev.id
              );
            }
          }
        }

        const preserveSkillOrder = row.preserve_skill_order === 1;
        const includeEnvironmentMd = row.include_environment_md !== 0;
        const orderedSkillsForPrompt = preserveSkillOrder
          ? Array.from(activeSkills)
          : Array.from(activeSkills).sort((a, b) => a.localeCompare(b));
        const sortedMemories = Array.from(activeMemories).sort((a, b) => a.localeCompare(b));
        const inactiveMcpNames = mcpManager
          .listEnabledServers()
          .filter((s) => !activeMcps.has(s.id) && !activeMcps.has(s.name))
          .map((s) => s.name);
        const rebuilt = assemblePromptHierarchy({
          homeDir,
          workspacePath: wsPath,
          workspaceId: row.workspace_id,
          operatingMode: row.operating_mode || "default",
          activeSkills: orderedSkillsForPrompt,
          activeMemories: sortedMemories,
          inactiveMcpServerNames: inactiveMcpNames,
          includeEnvironmentMd,
          preserveSkillOrder
        });
        nextSystemSnapshot = secretRedactor.redact(rebuilt.systemPrompt);
        nextKvReset = true;
        if (activeTurnForLoadout) {
          activeTurnForLoadout.lineageDirty = true;
        }
        telemetryMonitor.recordInferenceMetrics(
          row.node_id,
          { tokensPerSec: null, ttftMs: null, kvCacheHitPct: 0 },
          readNodes()
        );
      }
    }

    const sortedActiveSkills =
      row.preserve_skill_order === 1
        ? Array.from(activeSkills)
        : Array.from(activeSkills).sort((a, b) => a.localeCompare(b));
    const sortedActiveMemories = Array.from(activeMemories).sort((a, b) => a.localeCompare(b));
    const sortedActiveMcps = Array.from(activeMcps).sort((a, b) => a.localeCompare(b));
    const sortedDroppingSkills = Array.from(droppingSkills).sort((a, b) => a.localeCompare(b));
    const sortedDroppingMemories = Array.from(droppingMemories).sort((a, b) => a.localeCompare(b));
    const sortedDroppingMcps = Array.from(droppingMcps).sort((a, b) => a.localeCompare(b));

    db.prepare(
      `UPDATE sessions
       SET active_skills_json = ?,
           active_memories_json = ?,
           active_mcp_servers_json = ?,
           dropping_skills_json = ?,
           dropping_memories_json = ?,
           dropping_mcp_servers_json = ?,
           system_prompt_snapshot = ?,
           kv_reset_flagged = ?,
           updated_at = ?
       WHERE id = ?`
    ).run(
      JSON.stringify(sortedActiveSkills),
      JSON.stringify(sortedActiveMemories),
      JSON.stringify(sortedActiveMcps),
      JSON.stringify(sortedDroppingSkills),
      JSON.stringify(sortedDroppingMemories),
      JSON.stringify(sortedDroppingMcps),
      nextSystemSnapshot,
      nextKvReset ? 1 : 0,
      clock.now(),
      row.id
    );

    compactionCoordinatorRef?.recordLoadoutOverride(
      row.id,
      input.kind,
      canonicalName,
      input.action
    );

    distillationStore.record({
      sessionId: row.id,
      eventType: "loadout_toggle",
      seedMode: row.seed_mode === "manual" ? "manual" : "auto",
      workspaceId: row.workspace_id,
      decision: {
        kind: input.kind,
        name: canonicalName,
        action: input.action,
        status: resultingStatus,
        kvReset: nextKvReset && input.action === "drop_force"
      },
      latencyMs: 0
    });

    return getSessionById(row.id);
  }

  function normalizeProjectionKey(raw: string): string {
    return raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  }

  function buildPostCompactionTailProjections(eventsList: SessionEventRecord[]): {
    hiddenLoadoutAppendIds: Set<string>;
    projectedToolResultTextById: Map<string, string>;
  } {
    const hiddenLoadoutAppendIds = new Set<string>();
    const projectedToolResultTextById = new Map<string, string>();

    for (let i = 0; i < eventsList.length; i++) {
      const compEv = eventsList[i];
      if (compEv.kind !== "compaction" || !compEv.compaction) continue;
      const meta = compEv.compaction;

      const tailIdSet =
        Array.isArray(meta.preservedTailEventIds) && meta.preservedTailEventIds.length > 0
          ? new Set(meta.preservedTailEventIds)
          : new Set(
              eventsList
                .slice(i + 1, i + 1 + Math.max(0, meta.preservedTailEventCount))
                .map((e) => e.id)
            );
      if (tailIdSet.size === 0) continue;

      const prunedSkills = meta.prunedSkills ?? meta.droppedSkills ?? [];
      const prunedMemories = meta.prunedMemories ?? meta.droppedMemories ?? [];
      const prunedMcps = meta.prunedMcpServers ?? meta.droppedMcpServers ?? [];
      const keptSkills = meta.keptSkills ?? [];
      const keptMemories = meta.keptMemories ?? [];
      const keptMcps = meta.keptMcpServers ?? [];

      const prunedNameByKey = new Map<string, string>();
      for (const n of [...prunedSkills, ...prunedMemories, ...prunedMcps]) {
        prunedNameByKey.set(normalizeProjectionKey(n), n);
      }

      const keptNameByKey = new Map<string, string>();
      for (const n of [...keptSkills, ...keptMemories, ...keptMcps]) {
        keptNameByKey.set(normalizeProjectionKey(n), n);
      }

      const callInfoById = new Map<string, { toolName: string; argName: string }>();
      for (let j = i + 1; j < eventsList.length; j++) {
        const tev = eventsList[j];
        if (!tailIdSet.has(tev.id)) continue;

        if (tev.loadoutAppend !== undefined) {
          hiddenLoadoutAppendIds.add(tev.id);
          continue;
        }

        if (tev.kind === "tool_call" && Array.isArray(tev.toolCalls)) {
          for (const tc of tev.toolCalls) {
            if (
              tc.name === "load_skill" ||
              tc.name === "load_memory" ||
              tc.name === "activate_mcp"
            ) {
              const rawArg =
                tc.name === "activate_mcp"
                  ? (tc.arguments?.server ?? tc.arguments?.serverId ?? tc.arguments?.name)
                  : tc.arguments?.name;
              if (typeof rawArg === "string" && rawArg.trim()) {
                callInfoById.set(tc.id, { toolName: tc.name, argName: rawArg.trim() });
              }
            }
          }
        }
      }

      for (let j = i + 1; j < eventsList.length; j++) {
        const tev = eventsList[j];
        if (!tailIdSet.has(tev.id)) continue;
        if (tev.kind !== "tool_result" || tev.isError) continue;

        const callInfo = tev.toolCallId ? callInfoById.get(tev.toolCallId) : undefined;
        let resolvedArgName = callInfo?.argName ?? "";
        const effToolName = callInfo?.toolName ?? tev.toolName ?? "";
        if (
          !resolvedArgName &&
          (effToolName === "load_skill" ||
            effToolName === "load_memory" ||
            effToolName === "activate_mcp")
        ) {
          const headerMatch = tev.text.match(
            /^#\s+(?:Loaded (?:Skill|Memory Module)|Activated MCP Server):\s+([^\n(]+)/
          );
          if (headerMatch?.[1]) {
            resolvedArgName = headerMatch[1].trim();
          }
        }
        if (!resolvedArgName) continue;

        const normKey = normalizeProjectionKey(resolvedArgName);
        if (prunedNameByKey.has(normKey)) {
          const display = prunedNameByKey.get(normKey)!;
          projectedToolResultTextById.set(
            tev.id,
            `[PRUNED: ${display} — reload if needed]`
          );
        } else if (
          keptNameByKey.has(normKey) &&
          (effToolName === "load_skill" || effToolName === "load_memory")
        ) {
          const display = keptNameByKey.get(normKey)!;
          projectedToolResultTextById.set(
            tev.id,
            `[Already loaded in active system prefix: ${display}]`
          );
        }
      }
    }

    return { hiddenLoadoutAppendIds, projectedToolResultTextById };
  }

  function mapEventsToPiMessages(
    eventsList: SessionEventRecord[],
    fallbackProvider: string,
    fallbackModel: string
  ): PiMessage[] {
    const { hiddenLoadoutAppendIds, projectedToolResultTextById } =
      buildPostCompactionTailProjections(eventsList);

    const visibleEvents =
      hiddenLoadoutAppendIds.size > 0
        ? eventsList.filter((ev) => !hiddenLoadoutAppendIds.has(ev.id))
        : eventsList;

    return visibleEvents.map((ev): PiMessage => {
      if (ev.role === "assistant" && ev.kind === "tool_call" && ev.toolCalls) {
        const contentBlocks: Array<{ type: "text"; text: string } | ToolCall> = [];
        if (ev.text) {
          contentBlocks.push({ type: "text", text: ev.text });
        }
        for (const tc of ev.toolCalls) {
          contentBlocks.push({
            type: "toolCall",
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments as ToolCall["arguments"]
          });
        }
        return {
          role: "assistant",
          content: contentBlocks,
          api: "openai-completions",
          provider: ev.nodeId ?? fallbackProvider,
          model: ev.modelId ?? fallbackModel,
          usage: ZERO_USAGE,
          stopReason: "toolUse",
          timestamp: ev.createdAt
        };
      }
      if (ev.role === "tool" && ev.kind === "tool_result") {
        const projectedText = projectedToolResultTextById.get(ev.id) ?? ev.text;
        return {
          role: "toolResult",
          toolCallId: ev.toolCallId ?? ev.id,
          toolName: ev.toolName ?? "unknown",
          content: [{ type: "text", text: projectedText }],
          isError: Boolean(ev.isError),
          timestamp: ev.createdAt
        };
      }
      if (ev.role === "assistant") {
        return {
          role: "assistant",
          content: [{ type: "text", text: ev.text }],
          api: "openai-completions",
          provider: ev.nodeId ?? fallbackProvider,
          model: ev.modelId ?? fallbackModel,
          usage: ZERO_USAGE,
          stopReason: "stop",
          timestamp: ev.createdAt
        };
      }
      return {
        role: "user",
        content: buildUserPiMessageContent(ev.text, ev.attachments),
        timestamp: ev.createdAt
      };
    });
  }

  function extractForkableLineage(
    allEvents: SessionEventRecord[],
    leafId: string | null
  ): SessionEventRecord[] {
    const lineage = getBranchLineage(allEvents, leafId).filter((e) => e.agentVisible);
    const resolvedIds = new Set<string>();
    for (const ev of lineage) {
      if (ev.kind === "tool_result" && ev.toolCallId) {
        resolvedIds.add(ev.toolCallId);
      }
    }
    const validCallIds = new Set<string>();
    for (const ev of lineage) {
      if (
        ev.kind === "tool_call" &&
        Array.isArray(ev.toolCalls) &&
        ev.toolCalls.length > 0 &&
        ev.toolCalls.every((tc) => resolvedIds.has(tc.id))
      ) {
        for (const tc of ev.toolCalls) {
          validCallIds.add(tc.id);
        }
      }
    }
    return lineage.filter((ev) => {
      if (ev.kind === "tool_call") {
        return (
          Array.isArray(ev.toolCalls) &&
          ev.toolCalls.length > 0 &&
          ev.toolCalls.every((tc) => validCallIds.has(tc.id))
        );
      }
      if (ev.kind === "tool_result") {
        return Boolean(ev.toolCallId && validCallIds.has(ev.toolCallId));
      }
      return true;
    });
  }

  function normalizeSseChunkCacheUsage(
    rawDataJson: string,
    onExplicitCacheField?: () => void
  ): string {
    if (
      !rawDataJson.includes("cached_tokens") &&
      !rawDataJson.includes("prompt_cache_hit_tokens") &&
      !rawDataJson.includes("cache_read_input_tokens") &&
      !rawDataJson.includes("cache_n")
    ) {
      return rawDataJson;
    }
    try {
      const obj = JSON.parse(rawDataJson) as Record<string, unknown>;
      const usage =
        obj.usage && typeof obj.usage === "object"
          ? (obj.usage as Record<string, unknown>)
          : undefined;
      const details =
        usage?.prompt_tokens_details && typeof usage.prompt_tokens_details === "object"
          ? (usage.prompt_tokens_details as Record<string, unknown>)
          : undefined;

      if (
        typeof details?.cached_tokens === "number" ||
        typeof usage?.prompt_cache_hit_tokens === "number" ||
        typeof usage?.cached_tokens === "number"
      ) {
        onExplicitCacheField?.();
        return rawDataJson;
      }

      if (typeof usage?.cache_read_input_tokens === "number") {
        onExplicitCacheField?.();
        const cached = usage.cache_read_input_tokens;
        const basePrompt =
          typeof usage.prompt_tokens === "number"
            ? usage.prompt_tokens
            : typeof usage.input_tokens === "number"
              ? usage.input_tokens + cached
              : cached;
        const comp =
          typeof usage.completion_tokens === "number"
            ? usage.completion_tokens
            : typeof usage.output_tokens === "number"
              ? usage.output_tokens
              : 0;
        obj.usage = {
          ...usage,
          prompt_tokens: basePrompt,
          completion_tokens: comp,
          total_tokens:
            typeof usage.total_tokens === "number" ? usage.total_tokens : basePrompt + comp,
          prompt_tokens_details: { ...(details ?? {}), cached_tokens: cached }
        };
        return JSON.stringify(obj);
      }

      const timings =
        obj.timings && typeof obj.timings === "object"
          ? (obj.timings as Record<string, unknown>)
          : undefined;
      if (typeof timings?.cache_n === "number") {
        onExplicitCacheField?.();
        const cached = Math.max(0, Math.round(timings.cache_n));
        const uncachedPrompt =
          typeof timings.prompt_n === "number" ? Math.max(0, Math.round(timings.prompt_n)) : 0;
        const predicted =
          typeof timings.predicted_n === "number"
            ? Math.max(0, Math.round(timings.predicted_n))
            : 0;
        const totalPrompt =
          typeof usage?.prompt_tokens === "number"
            ? Math.max(usage.prompt_tokens, cached + uncachedPrompt)
            : cached + uncachedPrompt;
        const comp =
          typeof usage?.completion_tokens === "number" ? usage.completion_tokens : predicted;
        obj.usage = {
          ...(usage ?? {}),
          prompt_tokens: totalPrompt,
          completion_tokens: comp,
          total_tokens:
            typeof usage?.total_tokens === "number" ? usage.total_tokens : totalPrompt + comp,
          prompt_tokens_details: { ...(details ?? {}), cached_tokens: cached }
        };
        return JSON.stringify(obj);
      }
    } catch {
      // leave malformed SSE JSON line untouched
    }
    return rawDataJson;
  }

  function createProviderStream(params: {
    execNode: HardwareNodeConfig;
    execModelId: string;
    sessionId: string;
    systemPrompt: string;
    messages: PiMessage[];
    tools: ReturnType<typeof toolPipeline.getPiTools>;
    signal: AbortSignal;
    onExplicitCacheField?: () => void;
  }) {
    const endpointLower = params.execNode.endpoint.toLowerCase();
    const nodeIdLower = params.execNode.id.toLowerCase();
    const providerKind: "anthropic" | "google" | "openai" =
      endpointLower.includes("anthropic.com") || nodeIdLower.includes("anthropic")
        ? "anthropic"
        : endpointLower.includes("generativelanguage.googleapis.com") ||
            nodeIdLower.includes("gemini")
          ? "google"
          : "openai";

    const contextWindow = params.execNode.contextWindow || 131072;
    const maxTokens = Math.min(8192, Math.floor(contextWindow / 4));
    const modalities: Array<"text" | "image"> =
      params.execNode.capabilities.includes("vision") || messagesContainImages(params.messages)
        ? ["text", "image"]
        : ["text"];
    const normalizedCtx = normalizeContext({
      systemPrompt: params.systemPrompt,
      messages: params.messages,
      tools: params.tools
    });
    const baseFetch: FetchAdapter = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const providerFetch: typeof globalThis.fetch = async (reqInput, reqInit) => {
      let res = await baseFetch(reqInput as string | URL | Request, reqInit);

      // Automatic fallback for strict local OpenAI-compatible servers (e.g. older TensorRT-LLM builds)
      // that reject `stream_options: { include_usage: true }` with HTTP 400 or 422
      if (
        providerKind === "openai" &&
        !params.execNode.isCloud &&
        (res.status === 400 || res.status === 422) &&
        typeof reqInit?.body === "string" &&
        reqInit.body.includes('"stream_options"')
      ) {
        try {
          const parsedReq = JSON.parse(reqInit.body) as Record<string, unknown>;
          if ("stream_options" in parsedReq) {
            delete parsedReq.stream_options;
            strictNoStreamOptionsNodeIds.add(params.execNode.id);
            res = await baseFetch(reqInput as string | URL | Request, {
              ...reqInit,
              body: JSON.stringify(parsedReq)
            });
          }
        } catch {
          // keep original response if request body wasn't JSON
        }
      }

      if (providerKind === "openai" && res.ok) {
        const ct = res.headers.get("content-type") ?? "";
        if (ct.includes("application/json")) {
          const rawJson = await res.text();
          const normalizedJson = normalizeSseChunkCacheUsage(
            rawJson,
            params.onExplicitCacheField
          );
          let usagePayload: unknown;
          try {
            usagePayload = (JSON.parse(normalizedJson) as { usage?: unknown }).usage;
          } catch {
            usagePayload = undefined;
          }
          const contentText = parseOpenAiCompletionBody(rawJson, ct);
          const sseFrames =
            `data: ${JSON.stringify({
              id: "cmpl-wrapped-json",
              object: "chat.completion.chunk",
              created: 1,
              model: params.execModelId,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: contentText },
                  finish_reason: null
                }
              ]
            })}\n\n` +
            `data: ${JSON.stringify({
              id: "cmpl-wrapped-json",
              object: "chat.completion.chunk",
              created: 1,
              model: params.execModelId,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              ...(usagePayload !== undefined ? { usage: usagePayload } : {})
            })}\n\n` +
            `data: [DONE]\n\n`;
          return new Response(sseFrames, {
            status: res.status,
            headers: { "content-type": "text/event-stream" }
          });
        }

        if (ct.includes("text/event-stream") && res.body) {
          const decoder = new TextDecoder();
          const encoder = new TextEncoder();
          let carry = "";
          const transformed = res.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                carry += decoder.decode(chunk, { stream: true });
                const lines = carry.split("\n");
                carry = lines.pop() ?? "";
                const outLines = lines.map((rawLine) => {
                  const trimmed = rawLine.trim();
                  if (!trimmed.startsWith("data:")) return rawLine;
                  const payload = trimmed.slice(5).trim();
                  if (!payload || payload === "[DONE]" || !payload.startsWith("{")) {
                    return rawLine;
                  }
                  const normalized = normalizeSseChunkCacheUsage(
                    payload,
                    params.onExplicitCacheField
                  );
                  return normalized === payload ? rawLine : `data: ${normalized}`;
                });
                if (outLines.length > 0) {
                  controller.enqueue(encoder.encode(`${outLines.join("\n")}\n`));
                }
              },
              flush(controller) {
                carry += decoder.decode();
                if (carry) {
                  const trimmed = carry.trim();
                  if (trimmed.startsWith("data:")) {
                    const payload = trimmed.slice(5).trim();
                    if (payload && payload !== "[DONE]" && payload.startsWith("{")) {
                      const normalized = normalizeSseChunkCacheUsage(
                        payload,
                        params.onExplicitCacheField
                      );
                      controller.enqueue(encoder.encode(`data: ${normalized}\n`));
                      return;
                    }
                  }
                  controller.enqueue(encoder.encode(carry));
                }
              }
            })
          );
          return new Response(transformed, {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers
          });
        }
      }
      return res;
    };

    const streamOpts = {
      apiKey: resolveNodeApiKey(params.execNode) || "local-no-key",
      sessionId: params.sessionId,
      maxRetries: 0,
      signal: params.signal,
      fetch: providerFetch
    };

    return providerKind === "anthropic"
      ? streamAnthropicMessages(
          {
            id: params.execModelId,
            name: `${params.execNode.shortName} (${params.execModelId})`,
            api: "anthropic-messages",
            provider: params.execNode.id,
            baseUrl: params.execNode.endpoint,
            reasoning: false,
            input: modalities,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow,
            maxTokens
          } as Model<"anthropic-messages">,
          normalizedCtx,
          streamOpts
        )
      : providerKind === "google"
        ? streamGoogleGenerativeAI(
            {
              id: params.execModelId,
              name: `${params.execNode.shortName} (${params.execModelId})`,
              api: "google-generative-ai",
              provider: params.execNode.id,
              baseUrl: params.execNode.endpoint,
              reasoning: false,
              input: modalities,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow,
              maxTokens
            } as Model<"google-generative-ai">,
            normalizedCtx,
            streamOpts
          )
        : streamOpenAICompletions(
            {
              id: params.execModelId,
              name: `${params.execNode.shortName} (${params.execModelId})`,
              api: "openai-completions",
              provider: params.execNode.id,
              baseUrl: normalizeOpenAiBaseUrl(params.execNode.endpoint),
              reasoning: false,
              input: modalities,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow,
              maxTokens,
              compat: {
                supportsDeveloperRole: false,
                supportsReasoningEffort: false,
                supportsStore: false,
                maxTokensField: "max_tokens",
                ...(strictNoStreamOptionsNodeIds.has(params.execNode.id)
                  ? { supportsUsageInStreaming: false }
                  : {})
              }
            } as Model<"openai-completions">,
            normalizedCtx,
            streamOpts
          );
  }

  async function runSingleTextProviderCompletion(params: {
    execNode: HardwareNodeConfig;
    execModelId: string;
    sessionId: string;
    systemPrompt: string;
    messages: PiMessage[];
    signal?: AbortSignal;
  }): Promise<string> {
    const fallbackCtrl = new AbortController();
    const effectiveSignal = params.signal ?? fallbackCtrl.signal;
    const stream = createProviderStream({
      execNode: params.execNode,
      execModelId: params.execModelId,
      sessionId: params.sessionId,
      systemPrompt: params.systemPrompt,
      messages: params.messages,
      tools: [],
      signal: effectiveSignal
    });
    let accText = "";
    for await (const ev of stream) {
      if (effectiveSignal.aborted) {
        throw new TurnInterruptedError();
      }
      if (ev.type === "text_delta") {
        accText += ev.delta;
      } else if (ev.type === "error") {
        if (effectiveSignal.aborted || ev.reason === "aborted") {
          throw new TurnInterruptedError();
        }
        throw new Error(
          ev.error.errorMessage || `Provider completion failed on ${params.execNode.name}`
        );
      }
    }
    return stripReasoningTraces(accText);
  }

  function listPersistedSubagentsTree(parentSessionId: string): SubagentSummary[] {
    const out: SubagentSummary[] = [];
    const queue = [parentSessionId];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const pid = queue.shift()!;
      if (visited.has(pid)) continue;
      visited.add(pid);
      const rows = db
        .prepare(
          `SELECT id, subagent_meta_json FROM sessions WHERE parent_session_id = ? ORDER BY created_at ASC`
        )
        .all(pid) as Array<{ id: string; subagent_meta_json: string | null }>;
      for (const r of rows) {
        if (r.subagent_meta_json) {
          try {
            out.push(JSON.parse(r.subagent_meta_json) as SubagentSummary);
          } catch {
            // ignore malformed meta row
          }
        }
        queue.push(r.id);
      }
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  const subagentManager = createSubagentManager({
    clock,
    telemetryMonitor,
    jevRouter,
    distillationStore,
    redact: secretRedactor.redact,
    readConfig,
    readNodes,
    listWorkspaces,
    selectResidentModel: (chosenNode, nodesList, requestedModelId) =>
      selectResidentModelForNode(chosenNode, nodesList, requestedModelId),
    confirmCloudAccess: (cloudParams) =>
      failoverDispatcher.confirmCloudAccess({
        ...cloudParams,
        onCloudConfirm: (confirmEv) => {
          const active = activeTurns.get(cloudParams.sessionId);
          const update: EngineStreamUpdate = {
            sessionUpdate: "cloud_confirmation_required",
            status: "paused",
            ...confirmEv
          };
          active?.onUpdate?.(update);
          if (!active) {
            for (const listener of backgroundSessionListeners) {
              listener(cloudParams.sessionId, update);
            }
          }
        }
      }),
    worktreeIsolator,
    createChildSessionInDb: (params: CreateChildSessionParams) => {
      const now = clock.now();
      db.prepare(
        `INSERT INTO sessions (
          id, workspace_id, title, node_id, model_id, operating_mode,
          seed_mode, complexity, active_skills_json, active_memories_json, active_mcp_servers_json,
          dropping_skills_json, dropping_memories_json, dropping_mcp_servers_json, kv_reset_flagged,
          manual_seed_json, client_context_json, route_trace_json, jev_routed,
          parent_session_id, subagent_depth, subagent_meta_json,
          system_prompt_snapshot, leaf_event_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'auto', ?, ?, ?, ?, '[]', '[]', '[]', 0, NULL, NULL, NULL, 1, ?, ?, ?, NULL, NULL, ?, ?)`
      ).run(
        params.childSessionId,
        params.workspaceId,
        secretRedactor.redact(params.title),
        params.nodeId,
        params.modelId,
        params.operatingMode,
        params.complexity,
        JSON.stringify(params.activeSkills),
        JSON.stringify(params.activeMemories),
        JSON.stringify(params.activeMcpServers ?? []),
        params.parentSessionId,
        params.depth,
        JSON.stringify(params.meta),
        now,
        now
      );

      let cursorParentId: string | null = null;
      for (const fev of params.forkedEvents) {
        const cloned = appendEvent({
          sessionId: params.childSessionId,
          parentSessionId: params.parentSessionId,
          parentId: cursorParentId,
          role: fev.role === "system" ? "user" : fev.role,
          kind: fev.kind,
          text: fev.text,
          nodeId: fev.nodeId,
          modelId: fev.modelId,
          toolCalls: fev.toolCalls,
          toolCallId: fev.toolCallId,
          toolName: fev.toolName,
          loadoutAppend: fev.loadoutAppend,
          compaction: fev.compaction,
          isError: fev.isError,
          userVisible: false,
          agentVisible: true
        });
        cursorParentId = cloned.id;
      }
    },
    updateChildSubagentMeta: (childSessionId, meta) => {
      if (isEngineClosed) return;
      db.prepare(
        `UPDATE sessions SET subagent_meta_json = ?, node_id = ?, model_id = ?, updated_at = ? WHERE id = ?`
      ).run(JSON.stringify(meta), meta.nodeId, meta.modelId, clock.now(), childSessionId);
    },
    listPersistedSubagentsForParent: listPersistedSubagentsTree,
    recoverCancelledChildSession: (
      childSessionId,
      parentSessionId,
      nodeId,
      modelId,
      reason
    ) => {
      if (isEngineClosed) return;
      const recovered = recoverDanglingToolCalls(childSessionId, reason);
      const childRow = getSessionRowById(childSessionId);
      const leafAfterRecovery =
        recovered.length > 0 ? recovered[recovered.length - 1].id : childRow.leaf_event_id;
      appendEvent({
        sessionId: childSessionId,
        parentSessionId,
        parentId: leafAfterRecovery,
        role: "assistant",
        kind: "message",
        text: "[Sub-agent interrupted]",
        nodeId,
        modelId
      });
    },
    emitBackgroundSessionUpdate: (rootSessionId, subagent) => {
      if (
        subagent.async &&
        (subagent.status === "completed" || subagent.status === "failed")
      ) {
        const detail =
          subagent.status === "completed"
            ? (subagent.summary ?? "")
            : `Error: ${subagent.error ?? "failed"}`;
        const bgNote =
          `[Background Sub-Agent ${subagent.status === "completed" ? "Completed" : "Failed"} — ` +
          `${subagent.role} (${subagent.nodeName} / ${subagent.modelId} · session: ${subagent.childSessionId})]\n` +
          detail;
        const activeParent = activeTurns.get(rootSessionId);
        if (activeParent) {
          activeParent.pendingLoadoutAppends.push({ text: bgNote });
        } else if (!isEngineClosed) {
          try {
            const rootRow = getSessionRowById(rootSessionId);
            appendEvent({
              sessionId: rootSessionId,
              parentId: rootRow.leaf_event_id,
              role: "user",
              kind: "message",
              text: bgNote,
              userVisible: false,
              agentVisible: true
            });
          } catch {
            // ignore if parent session no longer exists
          }
        }
      }

      const update: EngineStreamUpdate = {
        sessionUpdate: "subagent_updated",
        subagent
      };
      const active = activeTurns.get(rootSessionId);
      if (active?.onUpdate) {
        active.onUpdate(update);
      } else {
        for (const listener of backgroundSessionListeners) {
          listener(rootSessionId, update);
        }
      }
    },
    runChildSessionTurn: async (childInput: RunChildInferenceInput) => {
      const childRow = getSessionRowById(childInput.childSessionId);
      const priorEvents = getBranchLineage(
        readAllSessionEvents(childInput.childSessionId),
        childRow.leaf_event_id
      ).filter((e) => e.agentVisible);

      const childUserEvent = appendEvent({
        sessionId: childInput.childSessionId,
        parentSessionId: childInput.parentSessionId,
        parentId: childRow.leaf_event_id,
        role: "user",
        kind: "message",
        text: childInput.taskPrompt
      });

      const workingMessages: PiMessage[] = mapEventsToPiMessages(
        priorEvents,
        childInput.node.id,
        childInput.modelId
      );
      workingMessages.push({
        role: "user",
        content: childUserEvent.text,
        timestamp: childUserEvent.createdAt
      });

      getOrFreezeSystemPrompt(childInput.childSessionId, childInput.effectiveWorkspacePath);

      const catalogToolNames = new Set(["load_skill", "load_memory"]);
      const mcpDiscoveryToolNames = new Set(["search_mcp_tools", "activate_mcp"]);
      const initialChildActiveMcps = JSON.parse(
        childRow.active_mcp_servers_json || "[]"
      ) as string[];
      const appendedChildMcpTools = [
        ...(await mcpManager.getPiToolsForActiveServers(initialChildActiveMcps, childInput.signal))
      ];
      const rebuildChildTools = () => [
        ...toolPipeline.getPiTools(),
        ...getCatalogToolDefinitions(false),
        ...getMcpDiscoveryToolDefinitions(),
        subagentManager.getToolDefinition(),
        getSpeakToolDefinition(),
        ...appendedChildMcpTools
      ];
      let childTools = rebuildChildTools();

      let committedChildParentId: string | null = childUserEvent.id;
      let concludingText = "";
      let accumulatedText = "";
      const childAudioClips: AudioClipAttachment[] = [];
      let ttftMs: number | null = null;
      let kvCacheHitPct: number | null = null;
      let totalInferenceMs = 0;
      let totalEffectiveTokens = 0;
      let lastTotalTokens: number | undefined;

      for (let step = 0; step < MAX_CHILD_STEPS; step++) {
        if (childInput.signal.aborted) {
          throw new TurnInterruptedError();
        }
        let stepText = "";
        const stepToolCalls: ToolCall[] = [];
        let doneMessage: AssistantMessage | null = null;
        const stepStartMs = clock.now();
        let stepFirstTokenMs: number | null = null;
        let stepChunkCount = 0;
        let stepCompletionTokens = 0;
        let stepKvCacheHitPct: number | null = null;
        let stepSawExplicitCacheUsage = false;

        const systemPrompt = getOrFreezeSystemPrompt(
          childInput.childSessionId,
          childInput.effectiveWorkspacePath
        );
        const eventStream = createProviderStream({
          execNode: childInput.node,
          execModelId: childInput.modelId,
          sessionId: childInput.childSessionId,
          systemPrompt,
          messages: workingMessages,
          tools: childTools,
          signal: childInput.signal,
          onExplicitCacheField: () => {
            stepSawExplicitCacheUsage = true;
          }
        });

        for await (const ev of eventStream) {
          if (childInput.signal.aborted) {
            throw new TurnInterruptedError();
          }
          if (ev.type === "thinking_delta") {
            if (stepFirstTokenMs === null) stepFirstTokenMs = clock.now();
            stepChunkCount += 1;
          } else if (ev.type === "text_delta") {
            if (stepFirstTokenMs === null) stepFirstTokenMs = clock.now();
            stepChunkCount += 1;
            stepText += secretRedactor.redact(ev.delta);
          } else if (ev.type === "toolcall_end") {
            if (stepFirstTokenMs === null) stepFirstTokenMs = clock.now();
            stepToolCalls.push(ev.toolCall);
          } else if (ev.type === "done") {
            doneMessage = ev.message;
            const usage = ev.message.usage;
            if (usage) {
              stepCompletionTokens = usage.output || stepChunkCount;
              const totalPrompt = usage.input + usage.cacheRead + usage.cacheWrite;
              if (usage.totalTokens > 0) {
                lastTotalTokens = usage.totalTokens;
              } else if (totalPrompt + stepCompletionTokens > 0) {
                lastTotalTokens = totalPrompt + stepCompletionTokens;
              }
              if (
                totalPrompt > 0 &&
                (stepSawExplicitCacheUsage || usage.cacheRead > 0 || usage.cacheWrite > 0)
              ) {
                stepKvCacheHitPct = Math.round((usage.cacheRead / totalPrompt) * 100);
              }
            }
          } else if (ev.type === "error") {
            if (childInput.signal.aborted || ev.reason === "aborted") {
              throw new TurnInterruptedError();
            }
            throw new Error(
              ev.error.errorMessage || `Sub-agent inference failed on ${childInput.node.name}`
            );
          }
        }

        if (childInput.signal.aborted) {
          throw new TurnInterruptedError();
        }

        if (stepText.trim()) {
          accumulatedText = accumulatedText ? `${accumulatedText}\n\n${stepText}` : stepText;
        }

        const stepEndMs = clock.now();
        totalInferenceMs += Math.max(1, stepEndMs - stepStartMs);
        totalEffectiveTokens +=
          stepCompletionTokens > 0
            ? stepCompletionTokens
            : Math.max(1, stepChunkCount + stepToolCalls.length);
        if (ttftMs === null && stepFirstTokenMs !== null) {
          ttftMs = Math.max(1, stepFirstTokenMs - stepStartMs);
        }
        if (stepKvCacheHitPct !== null) {
          kvCacheHitPct = stepKvCacheHitPct;
        }
        const elapsedSec = Math.max(0.001, totalInferenceMs / 1000);
        const tokensPerSec = Math.round((totalEffectiveTokens / elapsedSec) * 10) / 10;
        telemetryMonitor.recordInferenceMetrics(
          childInput.node.id,
          { tokensPerSec, ttftMs, kvCacheHitPct },
          readNodes()
        );

        const finalToolCalls =
          stepToolCalls.length > 0
            ? stepToolCalls
            : (doneMessage?.content.filter((c): c is ToolCall => c.type === "toolCall") ?? []);

        if (finalToolCalls.length === 0) {
          concludingText = stepText.trim() || accumulatedText;
          break;
        }

        const recordedCalls: RecordedToolCall[] = finalToolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments: (tc.arguments ?? {}) as Record<string, unknown>
        }));

        const persistedToolCall = appendEvent({
          sessionId: childInput.childSessionId,
          parentSessionId: childInput.parentSessionId,
          parentId: committedChildParentId,
          role: "assistant",
          kind: "tool_call",
          text: stepText,
          nodeId: childInput.node.id,
          modelId: childInput.modelId,
          toolCalls: recordedCalls,
          userVisible: false,
          agentVisible: true
        });
        committedChildParentId = persistedToolCall.id;

        const assistantContent: AssistantMessage["content"] = [];
        if (stepText) assistantContent.push({ type: "text", text: stepText });
        for (const tc of finalToolCalls) assistantContent.push(tc);

        workingMessages.push(
          doneMessage ?? {
            role: "assistant",
            content: assistantContent,
            api: "openai-completions",
            provider: childInput.node.id,
            model: childInput.modelId,
            usage: ZERO_USAGE,
            stopReason: "toolUse",
            timestamp: clock.now()
          }
        );

        const liveCfg = readConfig();
        for (const tc of finalToolCalls) {
          if (childInput.signal.aborted) {
            throw new TurnInterruptedError();
          }
          const rawArgs = (tc.arguments ?? {}) as Record<string, unknown>;
          let outcomeText: string;
          let outcomeIsError: boolean;

          if (tc.name === "spawn_subagent") {
            const runNested = () =>
              subagentManager.executeSpawnTool({
                parentSessionId: childInput.childSessionId,
                rootSessionId: childInput.rootSessionId,
                parentDepth: childInput.depth,
                parentWorkspace: {
                  ...inspectWorkspace(childInput.workspaceId),
                  path: childInput.effectiveWorkspacePath
                },
                parentOperatingMode:
                  getSessionRowById(childInput.childSessionId).operating_mode || "default",
                parentNodeId: childInput.node.id,
                parentModelId: childInput.modelId,
                toolCallId: tc.id,
                rawArgs,
                parentSignal: childInput.signal,
                cronExecution: childInput.cronExecution,
                getForkableParentEvents: () =>
                  extractForkableLineage(
                    readAllSessionEvents(childInput.childSessionId),
                    committedChildParentId
                  ),
                onSubagentUpdate: childInput.onSubagentUpdate,
                onApprovalRequested: childInput.onApprovalRequested,
                onApprovalResolved: childInput.onApprovalResolved
              });
            const nestedRes =
              !Boolean(rawArgs.async) && childInput.yieldSlotDuringWait
                ? await childInput.yieldSlotDuringWait(runNested)
                : await runNested();
            outcomeText = nestedRes.text;
            outcomeIsError = nestedRes.isError;
          } else if (catalogToolNames.has(tc.name)) {
            const catRes = executeCatalogTool(tc.name, rawArgs, {
              homeDir,
              workspacePath: childInput.effectiveWorkspacePath,
              workspaceId: childInput.workspaceId,
              searchTranscripts: () => []
            });
            const spilled = spillToolOutputIfNeeded({
              homeDir,
              toolName: tc.name,
              content: secretRedactor.redact(catRes.text),
              limits: options.toolOutputLimits
            });
            outcomeText = spilled.text;
            outcomeIsError = catRes.isError;
          } else if (mcpDiscoveryToolNames.has(tc.name)) {
            let rawDiscText = "";
            let discIsErr = false;
            try {
              if (tc.name === "search_mcp_tools") {
                const queryStr = String(rawArgs.query ?? "").trim();
                const serverFilter =
                  typeof rawArgs.serverId === "string" && rawArgs.serverId.trim()
                    ? rawArgs.serverId.trim()
                    : undefined;
                const matches = await mcpManager.searchTools(
                  queryStr,
                  serverFilter,
                  childInput.signal
                );
                rawDiscText =
                  matches.length === 0
                    ? `No enabled MCP tools matched query "${queryStr}".`
                    : [
                        `Found ${matches.length} matching MCP tool(s):`,
                        ...matches.map(
                          (m, i) =>
                            `${i + 1}. ${m.qualifiedName} (server: ${m.serverId} / ${m.serverName}, tool: ${m.toolName})\n   ${m.description}`
                        ),
                        `\nCall \`activate_mcp\` with the server ID to append its tool schemas.`
                      ].join("\n");
              } else {
                const requestedServer = String(
                  rawArgs.server ?? rawArgs.serverId ?? rawArgs.name ?? ""
                ).trim();
                const foundServer = mcpManager.getServerByIdOrName(requestedServer);
                if (!foundServer || !foundServer.enabled) {
                  const available =
                    mcpManager
                      .listEnabledServers()
                      .map((s) => `${s.name} (${s.id})`)
                      .join(", ") || "(none)";
                  rawDiscText = `Enabled MCP Server '${requestedServer}' not found. Available enabled servers: ${available}`;
                  discIsErr = true;
                } else {
                  const discoveredTools = await mcpManager.discoverServerTools(
                    foundServer.id,
                    childInput.signal
                  );
                  const liveChildRow = getSessionRowById(childInput.childSessionId);
                  const actSet = new Set(
                    JSON.parse(liveChildRow.active_mcp_servers_json || "[]") as string[]
                  );
                  actSet.add(foundServer.id);
                  db.prepare(
                    `UPDATE sessions SET active_mcp_servers_json = ?, updated_at = ? WHERE id = ?`
                  ).run(
                    JSON.stringify(Array.from(actSet).sort((a, b) => a.localeCompare(b))),
                    clock.now(),
                    childInput.childSessionId
                  );
                  const existingNames = new Set(appendedChildMcpTools.map((t) => t.name));
                  const newlyBuilt = await mcpManager.getPiToolsForActiveServers(
                    [foundServer.id],
                    childInput.signal
                  );
                  for (const nt of newlyBuilt) {
                    if (!existingNames.has(nt.name)) {
                      appendedChildMcpTools.push(nt);
                      existingNames.add(nt.name);
                    }
                  }
                  childTools = rebuildChildTools();
                  rawDiscText = [
                    `# Activated MCP Server: ${foundServer.name} (${foundServer.id})`,
                    `Appended ${discoveredTools.length} tool schema(s) without mutating the cached system prompt:`,
                    ...discoveredTools.map((d) => `- ${d.qualifiedName}: ${d.description}`)
                  ].join("\n");
                }
              }
            } catch (discErr) {
              if (childInput.signal.aborted) {
                throw new TurnInterruptedError();
              }
              discIsErr = true;
              rawDiscText = `MCP discovery error (${tc.name}): ${
                discErr instanceof Error ? discErr.message : String(discErr)
              }`;
            }
            const spilled = spillToolOutputIfNeeded({
              homeDir,
              toolName: tc.name,
              content: secretRedactor.redact(rawDiscText),
              limits: options.toolOutputLimits
            });
            outcomeText = spilled.text;
            outcomeIsError = discIsErr;
          } else if (isQualifiedMcpToolName(tc.name)) {
            const rawArgsJson = secretRedactor.redact(JSON.stringify(rawArgs));
            const argsPreview =
              rawArgsJson.length > 260 ? `${rawArgsJson.slice(0, 257)}...` : rawArgsJson;
            const mcpRes = await evaluateAndExecuteMcpToolCall({
              sessionId: childInput.childSessionId,
              approvalSessionId: childInput.rootSessionId,
              workspaceId: childInput.workspaceId,
              toolName: tc.name,
              rawArgs,
              argsPreview,
              config: liveCfg,
              signal: childInput.signal,
              cronExecution: childInput.cronExecution,
              onApprovalRequested: childInput.onApprovalRequested,
              onApprovalResolved: childInput.onApprovalResolved
            });
            outcomeText = mcpRes.text;
            outcomeIsError = mcpRes.isError;
          } else if (tc.name === "speak") {
            const childWs = inspectWorkspace(childInput.workspaceId);
            const ttsRes = await synthesizeSpeechWithNode(
              {
                text: typeof rawArgs.text === "string" ? rawArgs.text : "",
                voice: typeof rawArgs.voice === "string" ? rawArgs.voice : undefined
              },
              {
                homeDir,
                config: liveCfg,
                nodes: readNodes(),
                isLocalOnly: childWs.localOnly,
                fetchImpl: options.fetchImpl,
                signal: childInput.signal,
                authorizeCloudTts: (cloudNode, cloudModelId) =>
                  failoverDispatcher.confirmCloudAccess({
                    sessionId: childInput.rootSessionId,
                    workspace: childWs,
                    config: liveCfg,
                    node: cloudNode,
                    modelId: cloudModelId,
                    signal: childInput.signal,
                    onCloudConfirm: (confirmEv) => {
                      const active = activeTurns.get(childInput.rootSessionId);
                      const update: EngineStreamUpdate = {
                        sessionUpdate: "cloud_confirmation_required",
                        status: "paused",
                        ...confirmEv
                      };
                      active?.onUpdate?.(update);
                      if (!active) {
                        for (const listener of backgroundSessionListeners) {
                          listener(childInput.rootSessionId, update);
                        }
                      }
                    }
                  })
              }
            );
            if (ttsRes.ok) {
              childAudioClips.push(ttsRes.clip);
              outcomeText = `Synthesized speech clip (${ttsRes.clip.fileName}) via ${ttsRes.clip.nodeId} (${ttsRes.clip.modelId}).`;
              outcomeIsError = false;
            } else {
              outcomeText = ttsRes.hint;
              outcomeIsError = true;
            }
          } else {
            const outcome = await toolPipeline.executeToolCall(
              {
                sessionId: childInput.childSessionId,
                approvalSessionId: childInput.rootSessionId,
                workspaceId: childInput.workspaceId,
                workspacePath: childInput.effectiveWorkspacePath,
                config: liveCfg,
                signal: childInput.signal,
                cronExecution: childInput.cronExecution,
                onApprovalRequested: childInput.onApprovalRequested,
                onApprovalResolved: childInput.onApprovalResolved
              },
              {
                id: tc.id,
                name: tc.name,
                arguments: rawArgs
              }
            );
            if (childInput.signal.aborted) {
              throw new TurnInterruptedError();
            }
            outcomeText = outcome.text;
            outcomeIsError = outcome.isError;
          }

          const persistedResult = appendEvent({
            sessionId: childInput.childSessionId,
            parentSessionId: childInput.parentSessionId,
            parentId: committedChildParentId,
            role: "tool",
            kind: "tool_result",
            text: outcomeText,
            toolCallId: tc.id,
            toolName: tc.name,
            isError: outcomeIsError,
            userVisible: false,
            agentVisible: true
          });
          committedChildParentId = persistedResult.id;

          workingMessages.push({
            role: "toolResult",
            toolCallId: tc.id,
            toolName: tc.name,
            content: [{ type: "text", text: outcomeText }],
            isError: outcomeIsError,
            timestamp: clock.now()
          });
        }
      }

      const finalResponseText = concludingText || accumulatedText;
      appendEvent({
        sessionId: childInput.childSessionId,
        parentSessionId: childInput.parentSessionId,
        parentId: committedChildParentId,
        role: "assistant",
        kind: "message",
        text: finalResponseText,
        nodeId: childInput.node.id,
        modelId: childInput.modelId,
        ...(childAudioClips.length > 0 ? { audioClips: childAudioClips } : {}),
        totalTokens: lastTotalTokens
      });

      return { finalText: finalResponseText };
    }
  });

  const evolveSubscribers = new Set<(snapshot: EvolveStateSnapshot) => void>();

  const evolveManager = createEvolveManager({
    db,
    homeDir,
    clock,
    fetchImpl: options.fetchImpl,
    jevRouter,
    redact: secretRedactor.redact,
    readConfig,
    readNodes,
    getTelemetrySnapshot: () => telemetryMonitor.getSnapshot(readNodes()),
    getWorkspaceById: (workspaceId) =>
      listWorkspaces().find((w) => w.id === workspaceId) ?? inspectWorkspace(workspaceId),
    getSessionById,
    getSessionEvents: (sessionId) => {
      const sess = getSessionById(sessionId);
      const all = readAllSessionEvents(sessionId);
      return getBranchLineage(all, sess.leafEventId);
    },
    getConfiguredHostSecrets: () => secretRedactor.getConfiguredSecrets(),
    acquireNodeSlot: (nodeId, signal) => subagentManager.acquireNodeSlot(nodeId, signal),
    confirmCloudAccess: (cloudParams) =>
      failoverDispatcher.confirmCloudAccess({
        ...cloudParams,
        onCloudConfirm: (confirmEv) => {
          emitSessionOrBackgroundUpdate(cloudParams.sessionId, {
            sessionUpdate: "cloud_confirmation_required",
            status: "paused",
            ...confirmEv
          });
        }
      }),
    runProviderCompletion: (compParams) =>
      runSingleTextProviderCompletion({
        execNode: compParams.node,
        execModelId: compParams.modelId,
        sessionId: compParams.sessionId,
        systemPrompt: compParams.systemPrompt,
        messages: [
          {
            role: "user",
            content: compParams.userPrompt,
            timestamp: clock.now()
          }
        ],
        signal: compParams.signal
      }),
    recordEvolveChildSession: (evoChild) => {
      const childSessionId = `sess_evolve_${crypto.randomUUID()}`;
      const completedAt = clock.now();
      const parentRow = db
        .prepare(`SELECT parent_session_id, subagent_depth FROM sessions WHERE id = ?`)
        .get(evoChild.parentSessionId) as
        | { parent_session_id: string | null; subagent_depth: number }
        | undefined;
      const matchedNode = readNodes().find((n) => n.id === evoChild.nodeId);
      const safeSystem = secretRedactor.redact(evoChild.systemPrompt);
      const safeUser = secretRedactor.redact(evoChild.userPrompt);
      const safeResponse = secretRedactor.redact(evoChild.responseText);
      const evolveMeta: SubagentSummary = {
        subagentId: evoChild.draftId,
        childSessionId,
        parentSessionId: evoChild.parentSessionId,
        rootSessionId: parentRow?.parent_session_id ?? evoChild.parentSessionId,
        parentToolCallId: "system:evolve",
        role: `Evolve Sub-Agent (${evoChild.skillUsed})`,
        task: `Draft Evolve lesson via ${evoChild.skillUsed}`,
        depth: (parentRow?.subagent_depth ?? 0) + 1,
        fork: false,
        async: true,
        worktree: false,
        nodeId: evoChild.nodeId,
        nodeName: matchedNode?.name ?? evoChild.nodeId,
        modelId: evoChild.modelId,
        complexity: matchedNode?.tier ?? "small",
        status: evoChild.isError ? "failed" : "completed",
        ...(evoChild.isError
          ? { error: safeResponse.slice(0, 240) }
          : { summary: safeResponse.slice(0, 240) }),
        startedAt: evoChild.startedAt,
        completedAt
      };
      db.prepare(
        `INSERT INTO sessions (
          id, workspace_id, title, node_id, model_id, operating_mode,
          seed_mode, complexity, active_skills_json, active_memories_json, active_mcp_servers_json,
          dropping_skills_json, dropping_memories_json, dropping_mcp_servers_json, kv_reset_flagged,
          manual_seed_json, client_context_json, route_trace_json, jev_routed,
          parent_session_id, subagent_depth, subagent_meta_json,
          system_prompt_snapshot, leaf_event_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'default', 'auto', ?, ?, '[]', '[]', '[]', '[]', '[]', 0, NULL, NULL, NULL, 1, ?, ?, ?, ?, NULL, ?, ?)`
      ).run(
        childSessionId,
        evoChild.workspaceId,
        `[Evolve Sub-Agent] ${evoChild.skillUsed}`,
        evoChild.nodeId,
        evoChild.modelId,
        evolveMeta.complexity ?? "small",
        JSON.stringify([evoChild.skillUsed]),
        evoChild.parentSessionId,
        evolveMeta.depth,
        JSON.stringify(evolveMeta),
        safeSystem,
        evoChild.startedAt,
        completedAt
      );
      const uEv = appendEvent({
        sessionId: childSessionId,
        parentSessionId: evoChild.parentSessionId,
        parentId: null,
        role: "user",
        kind: "message",
        text: safeUser,
        userVisible: true,
        agentVisible: true
      });
      appendEvent({
        sessionId: childSessionId,
        parentSessionId: evoChild.parentSessionId,
        parentId: uEv.id,
        role: "assistant",
        kind: evoChild.isError ? "error" : "message",
        text: safeResponse,
        nodeId: evoChild.nodeId,
        modelId: evoChild.modelId,
        isError: evoChild.isError,
        userVisible: true,
        agentVisible: true
      });
      return childSessionId;
    },
    onStateChanged: (snapshot) => {
      for (const listener of evolveSubscribers) {
        try {
          listener(snapshot);
        } catch {
          // ignore listener errors
        }
      }
    },
    onSessionEvolveUpdate: (sessionId, update) => {
      for (const listener of backgroundSessionListeners) {
        try {
          listener(sessionId, update);
        } catch {
          // ignore listener errors
        }
      }
    }
  });

  function loadSession(sessionId: string): LoadedSessionView {
    if (!activeTurns.has(sessionId) && !subagentManager.hasActiveBackgroundSubagents(sessionId)) {
      recoverDanglingToolCalls(sessionId);
    }
    const session = getSessionById(sessionId);
    const allEvents = readAllSessionEvents(sessionId);
    const events = getBranchLineage(allEvents, session.leafEventId).filter((e) => e.userVisible);
    const subagents = subagentManager.listSubagentsForParent(sessionId);
    return {
      session,
      events,
      allEvents,
      subagents
    };
  }

  function emitSessionOrBackgroundUpdate(sessionId: string, update: EngineStreamUpdate): void {
    const active = activeTurns.get(sessionId);
    if (active?.onUpdate) {
      active.onUpdate(update);
    } else {
      for (const listener of backgroundSessionListeners) {
        listener(sessionId, update);
      }
    }
  }

  const compactionCoordinator = createCompactionCoordinator({
    clock,
    fetchImpl: options.fetchImpl,
    redact: secretRedactor.redact,
    readConfig,
    readNodes,
    getTelemetrySnapshot: () => telemetryMonitor.getSnapshot(readNodes()),
    inspectWorkspace,
    getWorkspacePath: (wsId) => path.join(workspacesDir, wsId),
    selectResidentModel: (chosenNode, nodesList) =>
      selectResidentModelForNode(chosenNode, nodesList),
    acquireNodeSlot: (nodeId, signal) => subagentManager.acquireNodeSlot(nodeId, signal),
    confirmCloudAccess: (cloudParams) =>
      failoverDispatcher.confirmCloudAccess({
        ...cloudParams,
        onCloudConfirm: (confirmEv) => {
          emitSessionOrBackgroundUpdate(cloudParams.sessionId, {
            sessionUpdate: "cloud_confirmation_required",
            status: "paused",
            ...confirmEv
          });
        }
      }),
    runInBandProviderCompaction: (inBandParams) => {
      const mappedPrefix = mapEventsToPiMessages(
        inBandParams.prefixEvents,
        inBandParams.node.id,
        inBandParams.modelId
      );
      mappedPrefix.push({
        role: "user",
        content: inBandParams.compactionInstruction,
        timestamp: clock.now()
      });
      return runSingleTextProviderCompletion({
        execNode: inBandParams.node,
        execModelId: inBandParams.modelId,
        sessionId: inBandParams.sessionId,
        systemPrompt: inBandParams.systemPrompt,
        messages: mappedPrefix,
        signal: inBandParams.signal
      });
    },
    readSessionSnapshot: (sessionId) => toCompactionSnapshotRow(getSessionRowById(sessionId)),
    getSessionSummary: (sessionId) => getSessionById(sessionId),
    getOrFreezeSystemPrompt: (sessionId) => getOrFreezeSystemPrompt(sessionId),
    getActiveBranchLineage: (sessionId, leafId) => {
      const all = readAllSessionEvents(sessionId);
      const effectiveLeaf =
        leafId !== undefined ? leafId : getSessionRowById(sessionId).leaf_event_id;
      return getBranchLineage(all, effectiveLeaf);
    },
    savePersistedCompactionState: (sessionId, state) => {
      if (isEngineClosed) return;
      db.prepare(`UPDATE sessions SET compaction_state_json = ?, updated_at = ? WHERE id = ?`).run(
        JSON.stringify(state),
        clock.now(),
        sessionId
      );
    },
    recordCompactionChildSession: (childParams) => {
      const childSessionId = `sess_compact_${crypto.randomUUID()}`;
      const now = clock.now();
      const parentRow = db
        .prepare(`SELECT parent_session_id, subagent_depth FROM sessions WHERE id = ?`)
        .get(childParams.parentSessionId) as
        | { parent_session_id: string | null; subagent_depth: number }
        | undefined;
      const matchedNode = readNodes().find((n) => n.id === childParams.nodeId);
      const safePrompt = secretRedactor.redact(childParams.promptText);
      const safeResponse = secretRedactor.redact(childParams.responseText);
      const compactionSubagentMeta: SubagentSummary = {
        subagentId: `sub_compact_${crypto.randomUUID().slice(0, 10)}`,
        childSessionId,
        parentSessionId: childParams.parentSessionId,
        rootSessionId: parentRow?.parent_session_id ?? childParams.parentSessionId,
        parentToolCallId: "system:compaction",
        role: "Compaction Sub-Agent (0%→65%)",
        task: "Summarize frozen conversation prefix (0%→65%) and evaluate keep/drop loadout",
        depth: (parentRow?.subagent_depth ?? 0) + 1,
        fork: false,
        async: true,
        worktree: false,
        nodeId: childParams.nodeId,
        nodeName: matchedNode?.name ?? childParams.nodeId,
        modelId: childParams.modelId,
        complexity: matchedNode?.tier ?? "small",
        status: "completed",
        summary: safeResponse.slice(0, 240),
        startedAt: now,
        completedAt: now
      };
      db.prepare(
        `INSERT INTO sessions (
          id, workspace_id, title, node_id, model_id, operating_mode,
          seed_mode, complexity, active_skills_json, active_memories_json, active_mcp_servers_json,
          dropping_skills_json, dropping_memories_json, dropping_mcp_servers_json, kv_reset_flagged,
          manual_seed_json, client_context_json, route_trace_json, jev_routed,
          parent_session_id, subagent_depth, subagent_meta_json,
          system_prompt_snapshot, leaf_event_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'default', 'auto', 'small', '[]', '[]', '[]', '[]', '[]', '[]', 0, NULL, NULL, NULL, 1, ?, ?, ?, NULL, NULL, ?, ?)`
      ).run(
        childSessionId,
        childParams.workspaceId,
        "Compaction Sub-Agent (0%→65% Frozen Prefix)",
        childParams.nodeId,
        childParams.modelId,
        childParams.parentSessionId,
        compactionSubagentMeta.depth,
        JSON.stringify(compactionSubagentMeta),
        now,
        now
      );
      const uEv = appendEvent({
        sessionId: childSessionId,
        parentSessionId: childParams.parentSessionId,
        parentId: null,
        role: "user",
        kind: "message",
        text: safePrompt,
        userVisible: true,
        agentVisible: true
      });
      appendEvent({
        sessionId: childSessionId,
        parentSessionId: childParams.parentSessionId,
        parentId: uEv.id,
        role: "assistant",
        kind: "message",
        text: safeResponse,
        nodeId: childParams.nodeId,
        modelId: childParams.modelId,
        userVisible: true,
        agentVisible: true
      });
      return childSessionId;
    },
    commitCompactionInDb: (commitInput: CommitCompactionDbInput) => {
      const row = getSessionRowById(commitInput.sessionId);
      const allEvs = readAllSessionEvents(commitInput.sessionId);
      const currentLeafId = row.leaf_event_id;
      const lineage = getBranchLineage(allEvs, currentLeafId);
      const cutoffIdx = lineage.findIndex((e) => e.id === commitInput.cutoffEventId);
      if (cutoffIdx === -1) {
        throw new Error(
          `Cannot commit compaction: cutoff event ${commitInput.cutoffEventId} not found in active lineage`
        );
      }

      const prefixSlice = lineage.slice(0, cutoffIdx + 1);
      const tailSlice = lineage.slice(cutoffIdx + 1);

      // Prepare rebuilt system_prompt_snapshot before opening transaction
      const preserveSkillOrder = row.preserve_skill_order === 1;
      const includeEnvironmentMd = row.include_environment_md !== 0;
      const orderedSkills = preserveSkillOrder
        ? [...commitInput.keptSkills]
        : [...commitInput.keptSkills].sort((a, b) => a.localeCompare(b));
      const sortedMemories = [...commitInput.keptMemories].sort((a, b) => a.localeCompare(b));
      const sortedMcps = [...commitInput.keptMcpServers].sort((a, b) => a.localeCompare(b));
      const keptMcpSet = new Set(sortedMcps);
      const inactiveMcpNames = mcpManager
        .listEnabledServers()
        .filter((s) => !keptMcpSet.has(s.id) && !keptMcpSet.has(s.name))
        .map((s) => s.name);

      const wsPath = path.join(workspacesDir, row.workspace_id);
      const rebuiltPrompt = assemblePromptHierarchy({
        homeDir,
        workspacePath: wsPath,
        workspaceId: row.workspace_id,
        operatingMode: row.operating_mode || "default",
        activeSkills: orderedSkills,
        activeMemories: sortedMemories,
        inactiveMcpServerNames: inactiveMcpNames,
        includeEnvironmentMd,
        preserveSkillOrder
      });
      const safeSystemPrompt = secretRedactor.redact(rebuiltPrompt.systemPrompt);

      const compactionEventId = `evt_compact_${crypto.randomUUID()}`;
      const createdAt = clock.now();
      const safeFormattedText = secretRedactor.redact(commitInput.formattedText);
      const compactionPayload: RawEventPayload = {
        text: safeFormattedText,
        nodeId: commitInput.metadata.compactionNodeId,
        modelId: commitInput.metadata.compactionModelId,
        compaction: commitInput.metadata
      };
      const nextLeafEventId =
        tailSlice.length > 0
          ? (currentLeafId ?? tailSlice[tailSlice.length - 1].id)
          : compactionEventId;

      const finalizedCompactionState: PersistedSessionCompactionState = {
        ...commitInput.nextCompactionState,
        lastCompactionEventId: compactionEventId,
        lastCompactedLeafEventId: nextLeafEventId,
        stagedPrecomputation: null
      };

      // Atomic SQLite transaction: NEVER overwrites historical session_events.payload_json on disk!
      db.exec("BEGIN IMMEDIATE");
      try {
        // 1. Flip compacted prefix events to agent_visible = 0 while keeping user_visible & payload_json 100% untouched!
        const markPrefixHiddenStmt = db.prepare(
          `UPDATE session_events SET agent_visible = 0 WHERE id = ?`
        );
        for (const pev of prefixSlice) {
          if (pev.agentVisible) {
            markPrefixHiddenStmt.run(pev.id);
          }
        }

        // 2. Insert the non-destructive compaction summary & divider event right after cutoffEventId
        db.prepare(
          `INSERT INTO session_events (
            id, session_id, parent_session_id, parent_id, role, kind, payload_json, user_visible, agent_visible, created_at
          ) VALUES (?, ?, ?, ?, 'user', 'compaction', ?, 1, 1, ?)`
        ).run(
          compactionEventId,
          commitInput.sessionId,
          row.parent_session_id ?? null,
          commitInput.cutoffEventId,
          JSON.stringify(compactionPayload),
          createdAt
        );

        // 3. Splice verbatim tail ahead of compactionEvent without mutating any tail payload_json on disk
        if (tailSlice.length > 0) {
          const firstTail = tailSlice[0];
          db.prepare(`UPDATE session_events SET parent_id = ? WHERE id = ?`).run(
            compactionEventId,
            firstTail.id
          );
        }

        // 4. Atomically update session loadout, rebuilt system_prompt_snapshot, compaction_state_json, and leaf_event_id
        db.prepare(
          `UPDATE sessions
           SET active_skills_json = ?,
               active_memories_json = ?,
               active_mcp_servers_json = ?,
               dropping_skills_json = '[]',
               dropping_memories_json = '[]',
               dropping_mcp_servers_json = '[]',
               system_prompt_snapshot = ?,
               compaction_state_json = ?,
               leaf_event_id = ?,
               updated_at = ?
           WHERE id = ?`
        ).run(
          JSON.stringify(orderedSkills),
          JSON.stringify(sortedMemories),
          JSON.stringify(sortedMcps),
          safeSystemPrompt,
          JSON.stringify(finalizedCompactionState),
          nextLeafEventId,
          createdAt,
          commitInput.sessionId
        );

        db.exec("COMMIT");
      } catch (txErr) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore rollback error if transaction already aborted
        }
        throw txErr;
      }

      const activeTurnForSession = activeTurns.get(commitInput.sessionId);
      if (activeTurnForSession) {
        activeTurnForSession.lineageDirty = true;
        if (commitInput.metadata.droppedMcpServers.length > 0) {
          activeTurnForSession.mcpToolsDirty = true;
        }
      }

      return {
        id: compactionEventId,
        sessionId: commitInput.sessionId,
        parentSessionId: row.parent_session_id ?? null,
        parentId: commitInput.cutoffEventId,
        role: "user",
        kind: "compaction",
        text: safeFormattedText,
        nodeId: commitInput.metadata.compactionNodeId,
        modelId: commitInput.metadata.compactionModelId,
        compaction: commitInput.metadata,
        userVisible: true,
        agentVisible: true,
        createdAt
      };
    },
    emitCompactionStatusUpdate: (targetSessionId, contextBudget, updatedSess) => {
      emitSessionOrBackgroundUpdate(targetSessionId, {
        sessionUpdate: "compaction_status_updated",
        contextBudget,
        session: updatedSess
      });
    },
    emitCompactionCommitted: (targetSessionId, compactionEvent, contextBudget, updatedSess) => {
      emitSessionOrBackgroundUpdate(targetSessionId, {
        sessionUpdate: "compaction_committed",
        compactionEvent,
        contextBudget,
        session: updatedSess
      });
      emitSessionOrBackgroundUpdate(targetSessionId, {
        sessionUpdate: "session_loadout_updated",
        session: updatedSess
      });
    }
  });
  compactionCoordinatorRef = compactionCoordinator;

  function branchSession(sessionId: string, targetEventId: string | null): LoadedSessionView {
    const session = getSessionById(sessionId);
    const allEvents = readAllSessionEvents(sessionId);
    if (targetEventId !== null && !allEvents.some((e) => e.id === targetEventId)) {
      throw new Error(`Target event not found in session ${sessionId}: ${targetEventId}`);
    }
    const now = clock.now();
    db.prepare(`UPDATE sessions SET leaf_event_id = ?, updated_at = ? WHERE id = ?`).run(
      targetEventId,
      now,
      session.id
    );
    compactionCoordinator.invalidateForBranch(session.id, targetEventId);
    return loadSession(session.id);
  }

  async function compactSession(compactInput: {
    sessionId: string;
    instructions?: string;
    parentId?: string | null;
    onUpdate?: (update: EngineStreamUpdate) => void;
  }) {
    if (activeTurns.has(compactInput.sessionId)) {
      throw new Error(
        `Session ${compactInput.sessionId} already has a turn in progress; wait for completion or interrupt before compacting`
      );
    }
    recoverDanglingToolCalls(
      compactInput.sessionId,
      "Tool execution cancelled/aborted before manual compaction.",
      compactInput.parentId
    );
    const compactCtrl: ActiveTurnController = {
      sessionId: compactInput.sessionId,
      steerQueue: [],
      followUpQueue: [],
      pendingLoadoutAppends: [],
      lineageDirty: false,
      mcpToolsDirty: false,
      abortController: new AbortController(),
      startedToolCallIds: new Set<string>(),
      partialStreamedText: "",
      onUpdate: compactInput.onUpdate
    };
    activeTurns.set(compactInput.sessionId, compactCtrl);
    try {
      return await compactionCoordinator.compactNow({
        sessionId: compactInput.sessionId,
        customInstructions: compactInput.instructions?.trim() || undefined,
        signal: compactCtrl.abortController.signal
      });
    } finally {
      activeTurns.delete(compactInput.sessionId);
    }
  }

  async function promptSession(input: PromptSessionInput): Promise<PromptSessionResult> {
    const normalizedAttachments = normalizePromptAttachments(
      input.attachments,
      secretRedactor.redact
    );
    const rawText = input.text.trim();
    if (!rawText && (!normalizedAttachments || normalizedAttachments.length === 0)) {
      throw new Error("Prompt text must not be empty");
    }
    const text = rawText;

    // Slash command `/compact [optional focus]` delegates directly to `compactSession`
    const slashCompactMatch =
      (!normalizedAttachments || normalizedAttachments.length === 0)
        ? text.match(/^\/compact(?:\s+([\s\S]*))?$/i)
        : null;
    if (slashCompactMatch) {
      const customInstructions = slashCompactMatch[1]?.trim() || undefined;
      const compacted = await compactSession({
        sessionId: input.sessionId,
        instructions: customInstructions,
        parentId: input.parentId,
        onUpdate: input.onUpdate
      });
      input.onUpdate?.({
        sessionUpdate: "turn_completed",
        status: "idle",
        assistantEvent: compacted.compactionEvent
      });
      return {
        stopReason: "end_turn",
        session: compacted.session,
        userEvent: compacted.compactionEvent,
        assistantEvent: compacted.compactionEvent
      };
    }

    const effectiveSummaryText =
      text ||
      `[Attached ${normalizedAttachments!.map((a) => a.name).join(", ")}]`;

    let sessionRow = getSessionRowById(input.sessionId);
    let session = mapSessionRow(sessionRow);
    if (activeTurns.has(session.id)) {
      throw new Error(
        `Session ${session.id} already has a turn in progress; use steer, follow-up, or interrupt`
      );
    }

    let cfg = readConfig();
    let nodes = readNodes();
    if (nodes.length === 0) {
      throw new Error("No Hardware Nodes are configured. Add a Hardware Node in the Nodes tab.");
    }

    const allInitial = readAllSessionEvents(session.id);
    const requestedParentId =
      input.parentId !== undefined ? input.parentId : session.leafEventId;

    if (requestedParentId !== null && !allInitial.some((e) => e.id === requestedParentId)) {
      throw new Error(`Parent event not found in session: ${requestedParentId}`);
    }

    // Fail-closed recovery pass before accepting a new turn on any branch with unresolved tool_use rows
    const recoveredBeforeTurn = recoverDanglingToolCalls(
      session.id,
      "Tool execution cancelled/aborted during session recovery after unexpected termination.",
      requestedParentId
    );
    const parentId =
      recoveredBeforeTurn.length > 0
        ? recoveredBeforeTurn[recoveredBeforeTurn.length - 1].id
        : requestedParentId;
    const allBefore = recoveredBeforeTurn.length > 0 ? readAllSessionEvents(session.id) : allInitial;
    const priorLineage = getBranchLineage(allBefore, parentId).filter((e) => e.agentVisible);

    const activeTurn: ActiveTurnController = {
      sessionId: session.id,
      steerQueue: [],
      followUpQueue: [],
      pendingLoadoutAppends: [],
      lineageDirty: false,
      mcpToolsDirty: false,
      abortController: new AbortController(),
      startedToolCallIds: new Set<string>(),
      partialStreamedText: "",
      onUpdate: input.onUpdate
    };
    activeTurns.set(session.id, activeTurn);
    const turnSignal = activeTurn.abortController.signal;

    function finishPreTurnInterrupt(
      priorParentId: string | null,
      promptTextForInterrupt: string
    ): PromptSessionResult {
      clearActiveTurnQueues(activeTurn);
      const liveSess = getSessionById(session.id);
      const interruptedUserEv = appendEvent({
        sessionId: session.id,
        parentId: priorParentId,
        role: "user",
        kind: "message",
        text: promptTextForInterrupt
      });
      const interruptedAssistant = appendEvent({
        sessionId: session.id,
        parentId: interruptedUserEv.id,
        role: "assistant",
        kind: "message",
        text: "[Turn interrupted]",
        nodeId: liveSess.nodeId,
        modelId: liveSess.modelId
      });
      input.onUpdate?.({
        sessionUpdate: "turn_interrupted",
        status: "idle",
        assistantEvent: interruptedAssistant,
        recoveredToolCallIds: []
      });
      return {
        stopReason: "interrupted",
        session: getSessionById(session.id),
        userEvent: interruptedUserEv,
        assistantEvent: interruptedAssistant
      };
    }

    async function maybeEscalateSmallTask(
      followUpText: string,
      recentEvents: SessionEventRecord[]
    ): Promise<{ escalated: boolean; interrupted: boolean }> {
      if (
        session.seedMode !== "auto" ||
        input.seedMode === "manual" ||
        session.complexity !== "small"
      ) {
        return { escalated: false, interrupted: false };
      }
      const liveCfg = readConfig();
      const liveNodes = readNodes();
      const routerTarget = resolveConfiguredRouterNode(liveCfg, liveNodes);
      if (!routerTarget.configured) {
        return { escalated: false, interrupted: false };
      }

      const wsSummary = inspectWorkspace(session.workspaceId);
      const telemetry = telemetryMonitor.getSnapshot(liveNodes, {
        activeWorkspaceLocalOnly: wsSummary.localOnly
      });
      const recentSummary = recentEvents
        .slice(-2)
        .map((e) => `${e.role}: ${e.text.slice(0, 220)}`)
        .join(" | ");

      try {
        const esc = await jevRouter.checkSmallTaskEscalation({
          followUpPrompt: followUpText,
          priorTurnSummary: recentSummary,
          workspace: wsSummary,
          currentNodeId: session.nodeId,
          currentModelId: session.modelId,
          nodes: liveNodes,
          telemetry,
          config: liveCfg,
          signal: turnSignal,
          authorizeCloudRouter: (cloudNode, cloudModelId) =>
            failoverDispatcher.confirmCloudAccess({
              sessionId: session.id,
              workspace: wsSummary,
              config: liveCfg,
              node: cloudNode,
              modelId: cloudModelId,
              signal: turnSignal,
              onCloudConfirm: (confirmEv) => {
                input.onUpdate?.({
                  sessionUpdate: "cloud_confirmation_required",
                  status: "paused",
                  ...confirmEv
                });
              }
            })
        });

        if (turnSignal.aborted) {
          return { escalated: false, interrupted: true };
        }

        distillationStore.record({
          sessionId: session.id,
          eventType: "small_task_escalation",
          seedMode: session.seedMode,
          workspaceId: session.workspaceId,
          inputSummary: followUpText.slice(0, 280),
          routerNodeId: esc.routerNodeId,
          routerModelId: esc.routerModelId,
          decision: {
            escalate: esc.escalate,
            complexity: esc.complexity,
            nodeId: esc.nodeId ?? session.nodeId,
            modelId: esc.modelId ?? session.modelId,
            reason: esc.reason
          },
          latencyMs: esc.latencyMs
        });

        if (esc.escalate && esc.nodeId && esc.modelId) {
          const prevNodeId = session.nodeId;
          const prevModelId = session.modelId;
          db.prepare(
            `UPDATE sessions
             SET node_id = ?, model_id = ?, complexity = ?, updated_at = ?
             WHERE id = ?`
          ).run(esc.nodeId, esc.modelId, esc.complexity, clock.now(), session.id);

          sessionRow = getSessionRowById(session.id);
          session = mapSessionRow(sessionRow);

          input.onUpdate?.({
            sessionUpdate: "jev_escalated",
            previousNodeId: prevNodeId,
            previousModelId: prevModelId,
            nodeId: esc.nodeId,
            modelId: esc.modelId,
            complexity: esc.complexity,
            reason: esc.reason
          });
          return { escalated: true, interrupted: false };
        }
        return { escalated: false, interrupted: false };
      } catch (escErr) {
        if (turnSignal.aborted || escErr instanceof TurnInterruptedError) {
          return { escalated: false, interrupted: true };
        }
        distillationStore.record({
          sessionId: session.id,
          eventType: "auto_seed_error",
          seedMode: session.seedMode,
          workspaceId: session.workspaceId,
          inputSummary: followUpText.slice(0, 280),
          routerNodeId: routerTarget.node?.id ?? null,
          decision: {
            watcher: "small_task_escalation",
            error: escErr instanceof Error ? escErr.message : String(escErr)
          },
          latencyMs: 0
        });
        return { escalated: false, interrupted: false };
      }
    }

    try {
      let routedThisTurn = false;
      let escalatedThisTurn = false;
      const isUnroutedSessionStart =
        sessionRow.jev_routed === 0 &&
        (allBefore.length === 0 ||
          (sessionRow.system_prompt_snapshot === null &&
            allBefore.every((e) => e.role === "user" || e.text === "[Turn interrupted]")));

      // ==================== PHASE 1A: SESSION-START JEV ROUTER (AUTO-SEED / MANUAL-SEED) ====================
      if (isUnroutedSessionStart) {
        const effectiveSeedMode: SeedMode = input.seedMode ?? session.seedMode;
        const effectiveClientContext: ClientContextHint | undefined =
          input.clientContext ?? session.clientContext ?? undefined;
        const effectiveManualSeed: ManualSeedPins | undefined =
          input.manualSeed ?? session.manualSeed ?? undefined;

        if (effectiveSeedMode === "manual") {
          cfg = readConfig();
          nodes = readNodes();
          const applied = applyManualSeedToSession({
            sessionId: session.id,
            cfg,
            nodes,
            currentSession: session,
            pins: input.manualSeed,
            explicitNodeId: input.nodeId,
            explicitModelId: input.modelId
          });

          const workspaces = listWorkspaces();
          const targetWs =
            workspaces.find((w) => w.id === applied.workspaceId) ??
            inspectWorkspace(applied.workspaceId);
          const telemetry = telemetryMonitor.getSnapshot(nodes, {
            activeWorkspaceLocalOnly: targetWs.localOnly
          });
          const candidateCatalog = {
            liveNodes: buildLoadedOnlyPrimaryCandidates(
              nodes,
              telemetry,
              targetWs.localOnly
            ),
            catalog: jevRouter.buildCatalogSnapshot(
              workspaces,
              effectiveManualSeed?.workspaceId,
              applied.workspaceId
            )
          };

          distillationStore.record({
            sessionId: session.id,
            eventType: "manual_seed_bypass",
            seedMode: "manual",
            workspaceId: applied.workspaceId,
            clientContext: effectiveClientContext ?? null,
            manualPins: effectiveManualSeed ?? null,
            inputSummary: effectiveSummaryText.slice(0, 280),
            candidateCatalog,
            decision: {
              workspaceId: applied.workspaceId,
              operatingMode: applied.operatingMode,
              nodeId: applied.chosenNode.id,
              modelId: applied.modelId,
              complexity: applied.chosenNode.tier,
              activeSkills: applied.activeSkills,
              activeMemories: applied.activeMemories
            },
            latencyMs: 0
          });

          sessionRow = getSessionRowById(session.id);
          session = mapSessionRow(sessionRow);
          input.onUpdate?.({
            sessionUpdate: "session_loadout_updated",
            session
          });
        } else {
          const routerTarget = resolveConfiguredRouterNode(cfg, nodes);
          if (routerTarget.configured) {
            while (true) {
              if (turnSignal.aborted) {
                return finishPreTurnInterrupt(parentId, text);
              }
              cfg = readConfig();
              nodes = readNodes();
              const workspaces = listWorkspaces();
              const activeWs =
                workspaces.find((w) => w.id === session.workspaceId) ??
                inspectWorkspace(session.workspaceId);
              const telemetry = telemetryMonitor.getSnapshot(nodes, {
                activeWorkspaceLocalOnly: activeWs.localOnly
              });

              try {
                const routed = await jevRouter.routeSessionStart({
                  prompt: effectiveSummaryText,
                  currentWorkspaceId: session.workspaceId,
                  workspaces,
                  nodes,
                  telemetry,
                  config: cfg,
                  clientContext: effectiveClientContext,
                  manualSeed: effectiveManualSeed,
                  signal: turnSignal,
                  authorizeCloudRouter: (cloudNode, cloudModelId) =>
                    failoverDispatcher.confirmCloudAccess({
                      sessionId: session.id,
                      workspace: activeWs,
                      config: cfg,
                      node: cloudNode,
                      modelId: cloudModelId,
                      signal: turnSignal,
                      onCloudConfirm: (confirmEv) => {
                        input.onUpdate?.({
                          sessionUpdate: "cloud_confirmation_required",
                          status: "paused",
                          ...confirmEv
                        });
                      }
                    })
                });
                if (turnSignal.aborted) {
                  return finishPreTurnInterrupt(parentId, text);
                }
                const d = routed.decision;
                if (!workspaces.some((w) => w.id === d.workspaceId)) {
                  createWorkspace({ name: d.workspaceId });
                }

                db.prepare(
                  `UPDATE sessions
                   SET workspace_id = ?, operating_mode = ?, node_id = ?, model_id = ?,
                       seed_mode = 'auto', complexity = ?, active_skills_json = ?, active_memories_json = ?,
                       active_mcp_servers_json = ?, route_trace_json = ?, jev_routed = 1, updated_at = ?
                   WHERE id = ?`
                ).run(
                  d.workspaceId,
                  d.operatingMode,
                  d.nodeId,
                  d.modelId,
                  d.complexity,
                  JSON.stringify(d.activeSkills),
                  JSON.stringify(d.activeMemories),
                  JSON.stringify(d.activeMcpServers ?? []),
                  JSON.stringify(d),
                  clock.now(),
                  session.id
                );

                distillationStore.record({
                  sessionId: session.id,
                  eventType: "auto_seed_route",
                  seedMode: "auto",
                  workspaceId: d.workspaceId,
                  clientContext: effectiveClientContext ?? null,
                  manualPins: effectiveManualSeed ?? null,
                  inputSummary: effectiveSummaryText.slice(0, 280),
                  candidateCatalog: routed.candidateCatalog,
                  routerNodeId: d.routerNodeId,
                  routerModelId: d.routerModelId,
                  usedCloudFallback: d.usedCloudFallback,
                  decision: d as unknown as Record<string, unknown>,
                  latencyMs: d.latencyMs
                });

                sessionRow = getSessionRowById(session.id);
                session = mapSessionRow(sessionRow);
                routedThisTurn = true;

                input.onUpdate?.({
                  sessionUpdate: "jev_route_completed",
                  decision: d,
                  session
                });
                break;
              } catch (routerErr) {
                if (turnSignal.aborted || routerErr instanceof TurnInterruptedError) {
                  return finishPreTurnInterrupt(parentId, text);
                }

                const errObj =
                  routerErr instanceof JevRouterError
                    ? routerErr
                    : new JevRouterError({
                        message:
                          routerErr instanceof Error ? routerErr.message : String(routerErr),
                        isTimeout: false,
                        routerNodeId: routerTarget.node?.id ?? "router",
                        routerNodeName: routerTarget.node?.name ?? "JEV Router",
                        latencyMs: 0
                      });

                const safeReason = secretRedactor.redact(errObj.message);
                distillationStore.record({
                  sessionId: session.id,
                  eventType: "auto_seed_error",
                  seedMode: "auto",
                  workspaceId: session.workspaceId,
                  clientContext: effectiveClientContext ?? null,
                  manualPins: effectiveManualSeed ?? null,
                  inputSummary: text.slice(0, 280),
                  routerNodeId: errObj.routerNodeId,
                  routerModelId: routerTarget.modelId ?? null,
                  decision: {
                    error: safeReason,
                    isTimeout: errObj.isTimeout
                  },
                  latencyMs: errObj.latencyMs
                });

                const pauseId = `pause_${crypto.randomUUID()}`;
                input.onUpdate?.({
                  sessionUpdate: "jev_router_failed",
                  status: "paused",
                  pauseId,
                  reason: safeReason,
                  routerNodeId: errObj.routerNodeId,
                  routerNodeName: errObj.routerNodeName,
                  isTimeout: errObj.isTimeout
                });
                const resolution = await waitForRouterPauseResolution(pauseId, turnSignal);

                if (!resolution || turnSignal.aborted) {
                  return finishPreTurnInterrupt(parentId, text);
                }

                if (resolution.action === "retry_router" || resolution.action === "wait_retry") {
                  continue;
                }

                if (resolution.action === "manual_seed") {
                  cfg = readConfig();
                  nodes = readNodes();
                  const pins: ManualSeedPins = {
                    ...(effectiveManualSeed ?? {}),
                    ...(resolution.manualSeed ?? {}),
                    ...(resolution.alternativeNodeId
                      ? { nodeId: resolution.alternativeNodeId }
                      : {}),
                    ...(resolution.alternativeModelId
                      ? { modelId: resolution.alternativeModelId }
                      : {})
                  };
                  const applied = applyManualSeedToSession({
                    sessionId: session.id,
                    cfg,
                    nodes,
                    currentSession: session,
                    pins
                  });

                  distillationStore.record({
                    sessionId: session.id,
                    eventType: "manual_override",
                    seedMode: "manual",
                    workspaceId: applied.workspaceId,
                    manualPins: pins,
                    inputSummary: text.slice(0, 280),
                    decision: {
                      source: "router_failure_modal",
                      workspaceId: applied.workspaceId,
                      operatingMode: applied.operatingMode,
                      nodeId: applied.chosenNode.id,
                      modelId: applied.modelId,
                      complexity: applied.chosenNode.tier,
                      activeSkills: applied.activeSkills,
                      activeMemories: applied.activeMemories
                    },
                    latencyMs: 0
                  });

                  sessionRow = getSessionRowById(session.id);
                  session = mapSessionRow(sessionRow);
                  routedThisTurn = true;
                  input.onUpdate?.({
                    sessionUpdate: "session_loadout_updated",
                    session
                  });
                  break;
                }

                // Hold / cancel cleanly without running unrouted inference
                clearActiveTurnQueues(activeTurn);
                const syntheticHeldEvent: SessionEventRecord = {
                  id: `evt_held_${crypto.randomUUID()}`,
                  sessionId: session.id,
                  parentSessionId: null,
                  parentId,
                  role: "user",
                  kind: "message",
                  text: secretRedactor.redact(text),
                  userVisible: false,
                  agentVisible: false,
                  createdAt: clock.now()
                };
                input.onUpdate?.({
                  sessionUpdate: "turn_held",
                  status: "idle",
                  reason: "JEV Router failure held by user"
                });
                return {
                  stopReason: "held",
                  session: getSessionById(session.id),
                  userEvent: syntheticHeldEvent
                };
              }
            }
          } else {
            const unroutedPrimary = nodes.filter(
              (n) => n.capabilities.includes("llm") && n.selectableAsPrimary !== false
            );
            const fallbackNode =
              nodes.find((n) => n.id === (input.nodeId ?? session.nodeId)) ??
              unroutedPrimary.find((n) => n.id === cfg.defaultNodeId) ??
              unroutedPrimary[0] ??
              nodes[0];
            const fallbackComplexity: TaskComplexity =
              session.complexity ?? fallbackNode?.tier ?? "medium";
            db.prepare(
              `UPDATE sessions SET jev_routed = 1, complexity = COALESCE(complexity, ?) WHERE id = ?`
            ).run(fallbackComplexity, session.id);
            sessionRow = getSessionRowById(session.id);
            session = mapSessionRow(sessionRow);
          }
        }
      }

      // Honor mid-session switch into Manual-Seed before Phase 1B Small-Task Escalation Watcher
      if (!isUnroutedSessionStart && input.seedMode === "manual" && session.seedMode !== "manual") {
        db.prepare(`UPDATE sessions SET seed_mode = 'manual', updated_at = ? WHERE id = ?`).run(
          clock.now(),
          session.id
        );
        sessionRow = getSessionRowById(session.id);
        session = mapSessionRow(sessionRow);
      }

      // ==================== PHASE 1B: SMALL-TASK ESCALATION WATCHER (ONLY ON AUTO-SEED SMALL SESSIONS) ====================
      if (
        !routedThisTurn &&
        priorLineage.length > 0 &&
        session.seedMode === "auto" &&
        input.seedMode !== "manual" &&
        session.complexity === "small"
      ) {
        const escOutcome = await maybeEscalateSmallTask(text, priorLineage);
        if (escOutcome.interrupted || turnSignal.aborted) {
          return finishPreTurnInterrupt(parentId, text);
        }
        escalatedThisTurn = escOutcome.escalated;
      }

      if (turnSignal.aborted) {
        return finishPreTurnInterrupt(parentId, text);
      }

      cfg = readConfig();
      nodes = readNodes();
      const primaryLlmNodes = nodes.filter(
        (n) => n.capabilities.includes("llm") && n.selectableAsPrimary !== false
      );
      const explicitNodeOverride =
        !routedThisTurn && !escalatedThisTurn
          ? input.nodeId ?? (input.seedMode === "manual" ? input.manualSeed?.nodeId : undefined)
          : undefined;
      const requestedNodeId = explicitNodeOverride ?? session.nodeId;
      let node =
        (requestedNodeId
          ? primaryLlmNodes.find((n) => n.id === requestedNodeId) ??
            nodes.find((n) => n.id === requestedNodeId && n.selectableAsPrimary !== false)
          : undefined) ??
        primaryLlmNodes.find((n) => n.id === session.nodeId) ??
        primaryLlmNodes.find((n) => n.id === cfg.defaultNodeId) ??
        primaryLlmNodes.find((n) => !n.isCloud) ??
        primaryLlmNodes[0] ??
        nodes.find((n) => n.capabilities.includes("llm")) ??
        nodes[0];
      const targetNodeId = node.id;

      const explicitModelOverride =
        !routedThisTurn && !escalatedThisTurn
          ? input.modelId ?? (input.seedMode === "manual" ? input.manualSeed?.modelId : undefined)
          : undefined;
      let modelId = selectResidentModelForNode(
        node,
        nodes,
        explicitModelOverride,
        targetNodeId === session.nodeId ? session.modelId : undefined
      );

      // Record manual mid-session node/model switch in distillation log
      if (
        priorLineage.length > 0 &&
        !escalatedThisTurn &&
        (targetNodeId !== session.nodeId || modelId !== session.modelId)
      ) {
        distillationStore.record({
          sessionId: session.id,
          eventType: "manual_override",
          seedMode: session.seedMode,
          workspaceId: session.workspaceId,
          decision: {
            source: "mid_session_node_switch",
            previousNodeId: session.nodeId,
            previousModelId: session.modelId,
            nodeId: targetNodeId,
            modelId,
            kvReset: true
          },
          latencyMs: 0
        });
        db.prepare(`UPDATE sessions SET kv_reset_flagged = 1 WHERE id = ?`).run(session.id);
      }

      // Auto-title untitled first-turn sessions (redacted before SQLite persistence)
      const previousTitle = session.title;
      const didAutoTitle = session.title === "New Session" && allBefore.length === 0;
      if (didAutoTitle) {
        const redactedPrompt = secretRedactor.redact(effectiveSummaryText);
        const autoTitle =
          redactedPrompt.length > 44 ? `${redactedPrompt.slice(0, 41)}...` : redactedPrompt;
        db.prepare(`UPDATE sessions SET title = ? WHERE id = ?`).run(autoTitle, session.id);
      }

      if (targetNodeId !== session.nodeId || modelId !== session.modelId) {
        db.prepare(`UPDATE sessions SET node_id = ?, model_id = ?, updated_at = ? WHERE id = ?`).run(
          targetNodeId,
          modelId,
          clock.now(),
          session.id
        );
        sessionRow = getSessionRowById(session.id);
        session = mapSessionRow(sessionRow);
      }

      const userEvent = appendEvent({
        sessionId: session.id,
        parentId,
        role: "user",
        kind: "message",
        text,
        attachments: normalizedAttachments
      });

      // Ensure initial system prompt prefix is frozen for this session before Phase 2 Compaction Check
      getOrFreezeSystemPrompt(session.id);

      // ==================== PHASE 2: PRE-INFERENCE COMPACTION CHECK / INSTANT COMMIT ====================
      const preCompactCheck = await compactionCoordinator.checkBeforeInference({
        sessionId: session.id,
        leafEventId: userEvent.id,
        activeNode: node,
        activeModelId: modelId,
        signal: turnSignal
      });

      let piMessages: PiMessage[];
      if (preCompactCheck.committed) {
        sessionRow = getSessionRowById(session.id);
        session = mapSessionRow(sessionRow);
        const refreshedBeforeTurn = getBranchLineage(
          readAllSessionEvents(session.id),
          session.leafEventId ?? userEvent.id
        ).filter((e) => e.agentVisible);
        piMessages = mapEventsToPiMessages(refreshedBeforeTurn, node.id, modelId);
      } else {
        piMessages = mapEventsToPiMessages(priorLineage, node.id, modelId);
        piMessages.push({
          role: "user",
          content: buildUserPiMessageContent(userEvent.text, userEvent.attachments),
          timestamp: userEvent.createdAt
        });
      }

      const workspacePath = path.join(workspacesDir, session.workspaceId);
      let allowMemorySearch = isExplicitTranscriptSearchRequest(text);
      const catalogToolNames = new Set(["load_skill", "load_memory", "memory_search"]);
      const mcpDiscoveryToolNames = new Set(["search_mcp_tools", "activate_mcp"]);
      const initialActiveMcpPiTools = await mcpManager.getPiToolsForActiveServers(
        session.activeMcpServers,
        turnSignal
      );
      let appendedMcpPiTools = [...initialActiveMcpPiTools];
      const rebuildActivePiTools = () => [
        ...toolPipeline.getPiTools(),
        ...getCatalogToolDefinitions(allowMemorySearch),
        ...getMcpDiscoveryToolDefinitions(),
        subagentManager.getToolDefinition(),
        getSpeakToolDefinition(),
        ...appendedMcpPiTools
      ];
      let activePiTools = rebuildActivePiTools();

      async function syncActiveMcpPiToolsFromSession(signal?: AbortSignal): Promise<void> {
        const liveSessRow = getSessionRowById(session.id);
        const liveActiveMcpIds = JSON.parse(
          liveSessRow.active_mcp_servers_json || "[]"
        ) as string[];
        const currentTools = await mcpManager.getPiToolsForActiveServers(
          liveActiveMcpIds,
          signal
        );
        const allowedNames = new Set(currentTools.map((t) => t.name));
        const preserved = appendedMcpPiTools.filter((t) => allowedNames.has(t.name));
        const existingNames = new Set(preserved.map((t) => t.name));
        for (const nt of currentTools) {
          if (!existingNames.has(nt.name)) {
            preserved.push(nt);
            existingNames.add(nt.name);
          }
        }
        appendedMcpPiTools = preserved;
        activePiTools = rebuildActivePiTools();
      }

      interface TurnExecutionResult {
        text: string;
        lastTotalTokens?: number;
        audioClips?: AudioClipAttachment[];
      }

      let committedParentId: string | null = userEvent.id;
      let committedMessages: PiMessage[] = [...piMessages];

      function flushPendingLoadoutAppends(workingMsgs?: PiMessage[]): void {
        if (activeTurn.pendingLoadoutAppends.length === 0) return;
        const pending = activeTurn.pendingLoadoutAppends.splice(0);
        for (const item of pending) {
          const ev = appendEvent({
            sessionId: session.id,
            parentId: committedParentId,
            role: "user",
            kind: "message",
            loadoutAppend: item.loadoutAppend,
            text: item.text,
            userVisible: false,
            agentVisible: true
          });
          committedParentId = ev.id;
          const msg: PiMessage = {
            role: "user",
            content: ev.text,
            timestamp: ev.createdAt
          };
          committedMessages.push(msg);
          workingMsgs?.push(msg);
        }
      }

      function drainSteerQueue(
        workingMsgs: PiMessage[],
        priorAssistantEvent?: SessionEventRecord
      ): boolean {
        if (activeTurn.steerQueue.length === 0) return false;
        const steers = activeTurn.steerQueue.splice(0);
        for (let sIdx = 0; sIdx < steers.length; sIdx++) {
          const steerText = steers[sIdx];
          if (!allowMemorySearch && isExplicitTranscriptSearchRequest(steerText)) {
            allowMemorySearch = true;
            activePiTools = rebuildActivePiTools();
          }
          const steerEvent = appendEvent({
            sessionId: session.id,
            parentId: committedParentId,
            role: "user",
            kind: "message",
            text: steerText
          });
          committedParentId = steerEvent.id;
          const steerPiMsg: PiMessage = {
            role: "user",
            content: steerEvent.text,
            timestamp: steerEvent.createdAt
          };
          workingMsgs.push(steerPiMsg);
          committedMessages.push(steerPiMsg);
          input.onUpdate?.({
            sessionUpdate: "steer_injected",
            userEvent: steerEvent,
            ...(sIdx === 0 && priorAssistantEvent ? { priorAssistantEvent } : {})
          });
        }
        return true;
      }

      let turnIteration = 0;
      let currentTurnUserEvent = userEvent;
      let currentTurnPriorParentId: string | null = parentId;
      let toolsExecutedInTurn = 0;

      while (true) {
        const liveNodes = turnIteration === 0 ? nodes : readNodes();
        const liveWorkspace = inspectWorkspace(session.workspaceId);
        const liveTurnConfig = readConfig();
        const currentTargetNode =
          liveNodes.find((n) => n.id === node.id) ?? liveNodes[0] ?? node;

        let dispatchResult: Awaited<
          ReturnType<typeof failoverDispatcher.dispatch<TurnExecutionResult>>
        >;
        try {
          dispatchResult = await failoverDispatcher.dispatch<TurnExecutionResult>({
            sessionId: session.id,
            workspace: liveWorkspace,
            config: liveTurnConfig,
            nodes: liveNodes,
            targetNode: currentTargetNode,
            targetModelId: modelId,
            preferredFallback: input.preferredFallback
              ? {
                  ...input.preferredFallback,
                  canFailover: () => toolsExecutedInTurn === 0
                }
              : undefined,
            signal: turnSignal,
            onFailoverPause: (pauseEv) => {
              input.onUpdate?.({
                sessionUpdate: "failover_pause_required",
                status: "paused",
                ...pauseEv,
                reason: secretRedactor.redact(pauseEv.reason)
              });
            },
            onCloudConfirm: (confirmEv) => {
              input.onUpdate?.({
                sessionUpdate: "cloud_confirmation_required",
                status: "paused",
                ...confirmEv
              });
            },
            execute: async (execNode, execModelId) => {
              input.onUpdate?.({
                sessionUpdate: "turn_started",
                status: "working",
                nodeId: execNode.id,
                modelId: execModelId
              });

              const workingMessages: PiMessage[] = [...committedMessages];
              let fullAssistantText = "";
              const turnAudioClips: AudioClipAttachment[] = [];
              activeTurn.partialStreamedText = "";
              let ttftMs: number | null = null;
              let kvCacheHitPct: number | null = null;
              let totalInferenceMs = 0;
              let totalEffectiveTokens = 0;
              let lastTotalTokens: number | undefined;
              let maxSteps = MAX_TOOL_STEPS;

              // Inject any Steer messages submitted during Phase 1A/1B routing or slot/cloud confirmation waiting before Step 0 inference!
              if (activeTurn.steerQueue.length > 0) {
                flushPendingLoadoutAppends(workingMessages);
                drainSteerQueue(workingMessages);
              }

              for (let step = 0; step < maxSteps; step++) {
                if (activeTurn.lineageDirty || activeTurn.mcpToolsDirty) {
                  const hadLineageDirty = activeTurn.lineageDirty;
                  activeTurn.lineageDirty = false;
                  activeTurn.mcpToolsDirty = false;
                  await syncActiveMcpPiToolsFromSession(turnSignal);
                  if (hadLineageDirty) {
                    const refreshed = getBranchLineage(
                      readAllSessionEvents(session.id),
                      committedParentId
                    ).filter((e) => e.agentVisible);
                    const remapped = mapEventsToPiMessages(refreshed, execNode.id, execModelId);
                    committedMessages = [...remapped];
                    workingMessages.length = 0;
                    workingMessages.push(...remapped);
                  }
                }

                let stepText = "";
                const stepToolCalls: ToolCall[] = [];
                let doneMessage: AssistantMessage | null = null;
                const stepStartMs = clock.now();
                let stepFirstTokenMs: number | null = null;
                let stepChunkCount = 0;
                let stepCompletionTokens = 0;
                let stepKvCacheHitPct: number | null = null;
                let stepSawExplicitCacheUsage = false;

                const liveSystemPrompt = getOrFreezeSystemPrompt(session.id);
                const eventStream = createProviderStream({
                  execNode,
                  execModelId,
                  sessionId: session.id,
                  systemPrompt: liveSystemPrompt,
                  messages: workingMessages,
                  tools: activePiTools,
                  signal: turnSignal,
                  onExplicitCacheField: () => {
                    stepSawExplicitCacheUsage = true;
                  }
                });

                for await (const ev of eventStream) {
                  if (turnSignal.aborted) {
                    throw new TurnInterruptedError();
                  }
                  if (ev.type === "thinking_delta") {
                    if (stepFirstTokenMs === null) {
                      stepFirstTokenMs = clock.now();
                    }
                    stepChunkCount += 1;
                    const safeThinking = secretRedactor.redact(ev.delta);
                    if (safeThinking) {
                      input.onUpdate?.({
                        sessionUpdate: "agent_thinking_chunk",
                        text: safeThinking
                      });
                    }
                  } else if (ev.type === "text_delta") {
                    if (stepFirstTokenMs === null) {
                      stepFirstTokenMs = clock.now();
                    }
                    stepChunkCount += 1;
                    const safeDelta = secretRedactor.redact(ev.delta);
                    if (
                      stepText.length === 0 &&
                      fullAssistantText.length > 0 &&
                      safeDelta.length > 0 &&
                      !fullAssistantText.endsWith("\n\n") &&
                      !safeDelta.startsWith("\n")
                    ) {
                      const sep = fullAssistantText.endsWith("\n") ? "\n" : "\n\n";
                      fullAssistantText += sep;
                      activeTurn.partialStreamedText = fullAssistantText;
                      input.onUpdate?.({
                        sessionUpdate: "agent_message_chunk",
                        text: sep
                      });
                    }
                    stepText += safeDelta;
                    fullAssistantText += safeDelta;
                    activeTurn.partialStreamedText = fullAssistantText;
                    input.onUpdate?.({
                      sessionUpdate: "agent_message_chunk",
                      text: safeDelta
                    });
                  } else if (ev.type === "toolcall_end") {
                    if (stepFirstTokenMs === null) {
                      stepFirstTokenMs = clock.now();
                    }
                    stepToolCalls.push(ev.toolCall);
                  } else if (ev.type === "done") {
                    doneMessage = ev.message;
                    const usage = ev.message.usage;
                    if (usage) {
                      stepCompletionTokens = usage.output || stepChunkCount;
                      const totalPrompt = usage.input + usage.cacheRead + usage.cacheWrite;
                      if (usage.totalTokens > 0) {
                        lastTotalTokens = usage.totalTokens;
                      } else if (totalPrompt + stepCompletionTokens > 0) {
                        lastTotalTokens = totalPrompt + stepCompletionTokens;
                      }
                      if (
                        totalPrompt > 0 &&
                        (stepSawExplicitCacheUsage || usage.cacheRead > 0 || usage.cacheWrite > 0)
                      ) {
                        stepKvCacheHitPct = Math.round((usage.cacheRead / totalPrompt) * 100);
                      }
                    }
                  } else if (ev.type === "error") {
                    if (turnSignal.aborted || ev.reason === "aborted") {
                      throw new TurnInterruptedError();
                    }
                    const baseErrMsg =
                      ev.error.errorMessage || `Inference failed on ${execNode.name}`;
                    const hasAttachedImages = messagesContainImages(workingMessages);
                    const visionHint =
                      hasAttachedImages && !execNode.capabilities.includes("vision")
                        ? ` (Note: "${execNode.name}" does not declare the "vision" capability — ensure a vision-capable VLM is loaded or select a Vision Hardware Node.)`
                        : "";
                    throw new Error(`${baseErrMsg}${visionHint}`);
                  }
                }
                if (turnSignal.aborted) {
                  throw new TurnInterruptedError();
                }

                const stepEndMs = clock.now();
                totalInferenceMs += Math.max(1, stepEndMs - stepStartMs);
                totalEffectiveTokens +=
                  stepCompletionTokens > 0
                    ? stepCompletionTokens
                    : Math.max(1, stepChunkCount + stepToolCalls.length);
                if (ttftMs === null && stepFirstTokenMs !== null) {
                  ttftMs = Math.max(1, stepFirstTokenMs - stepStartMs);
                }
                if (stepKvCacheHitPct !== null) {
                  kvCacheHitPct = stepKvCacheHitPct;
                }

                const elapsedSec = Math.max(0.001, totalInferenceMs / 1000);
                const tokensPerSec = Math.round((totalEffectiveTokens / elapsedSec) * 10) / 10;
                telemetryMonitor.recordInferenceMetrics(
                  execNode.id,
                  { tokensPerSec, ttftMs, kvCacheHitPct },
                  readNodes()
                );

                // Also capture tool calls from doneMessage if any weren't emitted via toolcall_end
                const finalToolCalls =
                  stepToolCalls.length > 0
                    ? stepToolCalls
                    : (doneMessage?.content.filter((c): c is ToolCall => c.type === "toolCall") ??
                      []);

                if (finalToolCalls.length === 0) {
                  if (typeof lastTotalTokens === "number" && lastTotalTokens > 0) {
                    input.onUpdate?.({
                      sessionUpdate: "context_usage_updated",
                      totalTokens: lastTotalTokens,
                      contextBudget: compactionCoordinator.getContextBudget(
                        session.id,
                        undefined,
                        lastTotalTokens
                      )
                    });
                  }
                  if (activeTurn.steerQueue.length > 0) {
                    const preSteerAssistant = appendEvent({
                      sessionId: session.id,
                      parentId: committedParentId,
                      role: "assistant",
                      kind: "message",
                      text: fullAssistantText,
                      nodeId: execNode.id,
                      modelId: execModelId,
                      totalTokens: lastTotalTokens
                    });
                    committedParentId = preSteerAssistant.id;
                    const preSteerMsg: AssistantMessage =
                      doneMessage ?? {
                        role: "assistant",
                        content: [{ type: "text", text: fullAssistantText }],
                        api: "openai-completions",
                        provider: execNode.id,
                        model: execModelId,
                        usage: ZERO_USAGE,
                        stopReason: "stop",
                        timestamp: preSteerAssistant.createdAt
                      };
                    workingMessages.push(preSteerMsg);
                    committedMessages.push(preSteerMsg);
                    flushPendingLoadoutAppends(workingMessages);
                    drainSteerQueue(workingMessages, preSteerAssistant);
                    if (step >= maxSteps - 1 && maxSteps < MAX_STEER_STEP_CEILING) {
                      maxSteps += 1;
                    }
                    activeTurn.partialStreamedText = "";
                    fullAssistantText = "";
                    continue;
                  }
                  break;
                }

                const recordedCalls: RecordedToolCall[] = finalToolCalls.map((tc) => ({
                  id: tc.id,
                  name: tc.name,
                  arguments: (tc.arguments ?? {}) as Record<string, unknown>
                }));

                // Persist tool_call immediately to SQLite so mid-turn crashes leave exact recoverable rows
                const persistedToolCall = appendEvent({
                  sessionId: session.id,
                  parentId: committedParentId,
                  role: "assistant",
                  kind: "tool_call",
                  text: stepText,
                  nodeId: execNode.id,
                  modelId: execModelId,
                  toolCalls: recordedCalls,
                  totalTokens: lastTotalTokens,
                  userVisible: false,
                  agentVisible: true
                });
                committedParentId = persistedToolCall.id;

                const stepBudget = compactionCoordinator.getContextBudget(
                  session.id,
                  undefined,
                  lastTotalTokens
                );
                input.onUpdate?.({
                  sessionUpdate: "context_usage_updated",
                  totalTokens: lastTotalTokens ?? stepBudget.usedTokens,
                  contextBudget: stepBudget
                });

                // Append assistant tool-call message to workingMessages for the next step
                const assistantContent: AssistantMessage["content"] = [];
                if (stepText) {
                  assistantContent.push({ type: "text", text: stepText });
                }
                for (const tc of finalToolCalls) {
                  assistantContent.push(tc);
                }

                const assistantToolMsg: AssistantMessage =
                  doneMessage ?? {
                    role: "assistant",
                    content: assistantContent,
                    api: "openai-completions",
                    provider: execNode.id,
                    model: execModelId,
                    usage: ZERO_USAGE,
                    stopReason: "toolUse",
                    timestamp: clock.now()
                  };
                workingMessages.push(assistantToolMsg);
                committedMessages.push(assistantToolMsg);

                // Execute each requested tool: auto-run catalog tools cleanly or route through the fail-closed tool pipeline
                toolsExecutedInTurn += finalToolCalls.length;
                const liveConfig = readConfig();
                for (let tcIdx = 0; tcIdx < finalToolCalls.length; tcIdx++) {
                  if (turnSignal.aborted) {
                    throw new TurnInterruptedError();
                  }
                  const tc = finalToolCalls[tcIdx];
                  const rawArgs = (tc.arguments ?? {}) as Record<string, unknown>;
                  let outcomeText: string;
                  let outcomeIsError: boolean;

                  if (catalogToolNames.has(tc.name)) {
                    const rawArgsJson = secretRedactor.redact(JSON.stringify(rawArgs));
                    const argsPreview =
                      rawArgsJson.length > 260
                        ? `${rawArgsJson.slice(0, 257)}...`
                        : rawArgsJson;
                    activeTurn.startedToolCallIds.add(tc.id);
                    input.onUpdate?.({
                      sessionUpdate: "tool_call_started",
                      callId: tc.id,
                      toolName: tc.name,
                      argsPreview
                    });

                    let catalogRes: CatalogToolResult;
                    if (tc.name === "memory_search" && !allowMemorySearch) {
                      catalogRes = {
                        text: "memory_search is only permitted when the user explicitly asks to search or recall past sessions or transcripts.",
                        isError: true
                      };
                    } else {
                      catalogRes = executeCatalogTool(tc.name, rawArgs, {
                        homeDir,
                        workspacePath,
                        workspaceId: session.workspaceId,
                        searchTranscripts: (q) => {
                          const allWorkspaces = listWorkspaces();
                          const excludeWorkspaceIds = allWorkspaces
                            .filter((w) => {
                              if (!w.localOnly) return false;
                              // Never expose Local-Only transcripts to cloud nodes or to other workspaces
                              if (execNode.isCloud) return true;
                              return w.id !== session.workspaceId;
                            })
                            .map((w) => w.id);
                          return searchSessionTranscripts(db, {
                            ...q,
                            excludeWorkspaceIds
                          });
                        }
                      });
                    }

                    if (turnSignal.aborted) {
                      throw new TurnInterruptedError();
                    }

                    const redactedCatalog = secretRedactor.redact(catalogRes.text);
                    const spilledCatalog = spillToolOutputIfNeeded({
                      homeDir,
                      toolName: tc.name,
                      content: redactedCatalog,
                      limits: options.toolOutputLimits
                    });
                    outcomeText = spilledCatalog.text;
                    outcomeIsError = catalogRes.isError;

                    // Synchronize session active loadout & distillation log when agent invokes load_skill or load_memory
                    if (
                      !outcomeIsError &&
                      (tc.name === "load_skill" || tc.name === "load_memory") &&
                      typeof rawArgs.name === "string" &&
                      rawArgs.name.trim()
                    ) {
                      const liveRow = getSessionRowById(session.id);
                      const isSkill = tc.name === "load_skill";
                      const actSet = new Set(
                        JSON.parse(
                          (isSkill ? liveRow.active_skills_json : liveRow.active_memories_json) ||
                            "[]"
                        ) as string[]
                      );
                      const dropSet = new Set(
                        JSON.parse(
                          (isSkill
                            ? liveRow.dropping_skills_json
                            : liveRow.dropping_memories_json) || "[]"
                        ) as string[]
                      );
                      const requestedArgName = rawArgs.name.trim();
                      const canonicalLoadedName =
                        catalogRes.matchedItem?.name ?? requestedArgName;
                      actSet.delete(requestedArgName);
                      if (catalogRes.matchedItem?.slug) {
                        actSet.delete(catalogRes.matchedItem.slug);
                        dropSet.delete(catalogRes.matchedItem.slug);
                      }
                      actSet.add(canonicalLoadedName);
                      dropSet.delete(canonicalLoadedName);
                      dropSet.delete(requestedArgName);
                      const actSorted = Array.from(actSet).sort((a, b) => a.localeCompare(b));
                      const dropSorted = Array.from(dropSet).sort((a, b) => a.localeCompare(b));
                      if (isSkill) {
                        db.prepare(
                          `UPDATE sessions SET active_skills_json = ?, dropping_skills_json = ?, updated_at = ? WHERE id = ?`
                        ).run(
                          JSON.stringify(actSorted),
                          JSON.stringify(dropSorted),
                          clock.now(),
                          session.id
                        );
                      } else {
                        db.prepare(
                          `UPDATE sessions SET active_memories_json = ?, dropping_memories_json = ?, updated_at = ? WHERE id = ?`
                        ).run(
                          JSON.stringify(actSorted),
                          JSON.stringify(dropSorted),
                          clock.now(),
                          session.id
                        );
                      }
                      distillationStore.record({
                        sessionId: session.id,
                        eventType: "loadout_toggle",
                        seedMode: liveRow.seed_mode === "manual" ? "manual" : "auto",
                        workspaceId: liveRow.workspace_id,
                        decision: {
                          source: "agent_tool",
                          kind: isSkill ? "skill" : "memory",
                          name: canonicalLoadedName,
                          action: "enable",
                          status: "on",
                          kvReset: false
                        },
                        latencyMs: 0
                      });
                      input.onUpdate?.({
                        sessionUpdate: "session_loadout_updated",
                        session: getSessionById(session.id)
                      });
                    }

                    activeTurn.startedToolCallIds.delete(tc.id);
                    input.onUpdate?.({
                      sessionUpdate: "tool_call_completed",
                      callId: tc.id,
                      toolName: tc.name,
                      isError: outcomeIsError,
                      outputPreview:
                        outcomeText.length > 320
                          ? `${outcomeText.slice(0, 317)}...`
                          : outcomeText,
                      spilledPath: spilledCatalog.spilledPath
                    });
                  } else if (mcpDiscoveryToolNames.has(tc.name)) {
                    const rawArgsJson = secretRedactor.redact(JSON.stringify(rawArgs));
                    const argsPreview =
                      rawArgsJson.length > 260
                        ? `${rawArgsJson.slice(0, 257)}...`
                        : rawArgsJson;
                    activeTurn.startedToolCallIds.add(tc.id);
                    input.onUpdate?.({
                      sessionUpdate: "tool_call_started",
                      callId: tc.id,
                      toolName: tc.name,
                      argsPreview
                    });

                    let rawMcpDiscoveryText = "";
                    let discoveryIsError = false;

                    try {
                      if (tc.name === "search_mcp_tools") {
                        const queryStr = String(rawArgs.query ?? "").trim();
                        const serverFilter =
                          typeof rawArgs.serverId === "string" && rawArgs.serverId.trim()
                            ? rawArgs.serverId.trim()
                            : undefined;
                        const matches = await mcpManager.searchTools(
                          queryStr,
                          serverFilter,
                          turnSignal
                        );
                        if (matches.length === 0) {
                          rawMcpDiscoveryText = `No enabled MCP tools matched query "${queryStr}".`;
                        } else {
                          rawMcpDiscoveryText = [
                            `Found ${matches.length} matching MCP tool(s):`,
                            ...matches.map(
                              (m, i) =>
                                `${i + 1}. ${m.qualifiedName} (server: ${m.serverId} / ${m.serverName}, tool: ${m.toolName})\n   ${m.description}`
                            ),
                            `\nCall \`activate_mcp\` with the server ID to append its tool schemas.`
                          ].join("\n");
                        }
                      } else if (tc.name === "activate_mcp") {
                        const requestedServer = String(
                          rawArgs.server ?? rawArgs.serverId ?? rawArgs.name ?? ""
                        ).trim();
                        const foundServer = mcpManager.getServerByIdOrName(requestedServer);
                        if (!foundServer || !foundServer.enabled) {
                          const available =
                            mcpManager
                              .listEnabledServers()
                              .map((s) => `${s.name} (${s.id})`)
                              .join(", ") || "(none)";
                          rawMcpDiscoveryText = `Enabled MCP Server '${requestedServer}' not found. Available enabled servers: ${available}`;
                          discoveryIsError = true;
                        } else {
                          const discoveredTools = await mcpManager.discoverServerTools(
                            foundServer.id,
                            turnSignal
                          );
                          const liveRow = getSessionRowById(session.id);
                          const actSet = new Set(
                            JSON.parse(liveRow.active_mcp_servers_json || "[]") as string[]
                          );
                          const dropSet = new Set(
                            JSON.parse(liveRow.dropping_mcp_servers_json || "[]") as string[]
                          );
                          actSet.add(foundServer.id);
                          dropSet.delete(foundServer.id);
                          const actSorted = Array.from(actSet).sort((a, b) => a.localeCompare(b));
                          const dropSorted = Array.from(dropSet).sort((a, b) => a.localeCompare(b));
                          db.prepare(
                            `UPDATE sessions SET active_mcp_servers_json = ?, dropping_mcp_servers_json = ?, updated_at = ? WHERE id = ?`
                          ).run(
                            JSON.stringify(actSorted),
                            JSON.stringify(dropSorted),
                            clock.now(),
                            session.id
                          );
                          sessionRow = getSessionRowById(session.id);
                          session = mapSessionRow(sessionRow);

                          // Append newly discovered tool schemas strictly at the END of activePiTools!
                          const existingNames = new Set(appendedMcpPiTools.map((t) => t.name));
                          const newlyBuilt = await mcpManager.getPiToolsForActiveServers(
                            [foundServer.id],
                            turnSignal
                          );
                          for (const nt of newlyBuilt) {
                            if (!existingNames.has(nt.name)) {
                              appendedMcpPiTools.push(nt);
                              existingNames.add(nt.name);
                            }
                          }
                          activePiTools = rebuildActivePiTools();

                          distillationStore.record({
                            sessionId: session.id,
                            eventType: "loadout_toggle",
                            seedMode: liveRow.seed_mode === "manual" ? "manual" : "auto",
                            workspaceId: liveRow.workspace_id,
                            decision: {
                              source: "agent_tool",
                              kind: "mcp",
                              name: foundServer.id,
                              action: "enable",
                              status: "on",
                              kvReset: false
                            },
                            latencyMs: 0
                          });
                          input.onUpdate?.({
                            sessionUpdate: "session_loadout_updated",
                            session
                          });

                          rawMcpDiscoveryText = [
                            `# Activated MCP Server: ${foundServer.name} (${foundServer.id})`,
                            `Appended ${discoveredTools.length} tool schema(s) without mutating the cached system prompt:`,
                            ...discoveredTools.map(
                              (d) => `- ${d.qualifiedName}: ${d.description}`
                            )
                          ].join("\n");
                        }
                      }
                    } catch (discErr) {
                      if (turnSignal.aborted) {
                        throw new TurnInterruptedError();
                      }
                      discoveryIsError = true;
                      rawMcpDiscoveryText = `MCP discovery error (${tc.name}): ${
                        discErr instanceof Error ? discErr.message : String(discErr)
                      }`;
                    }

                    const redactedDisc = secretRedactor.redact(rawMcpDiscoveryText);
                    const spilledDisc = spillToolOutputIfNeeded({
                      homeDir,
                      toolName: tc.name,
                      content: redactedDisc,
                      limits: options.toolOutputLimits
                    });
                    outcomeText = spilledDisc.text;
                    outcomeIsError = discoveryIsError;
                    activeTurn.startedToolCallIds.delete(tc.id);
                    input.onUpdate?.({
                      sessionUpdate: "tool_call_completed",
                      callId: tc.id,
                      toolName: tc.name,
                      isError: outcomeIsError,
                      outputPreview:
                        outcomeText.length > 320
                          ? `${outcomeText.slice(0, 317)}...`
                          : outcomeText,
                      spilledPath: spilledDisc.spilledPath
                    });
                  } else if (isQualifiedMcpToolName(tc.name)) {
                    const rawArgsJson = secretRedactor.redact(JSON.stringify(rawArgs));
                    const argsPreview =
                      rawArgsJson.length > 260
                        ? `${rawArgsJson.slice(0, 257)}...`
                        : rawArgsJson;
                    activeTurn.startedToolCallIds.add(tc.id);
                    input.onUpdate?.({
                      sessionUpdate: "tool_call_started",
                      callId: tc.id,
                      toolName: tc.name,
                      argsPreview
                    });

                    const mcpRes = await evaluateAndExecuteMcpToolCall({
                      sessionId: session.id,
                      workspaceId: session.workspaceId,
                      toolName: tc.name,
                      rawArgs,
                      argsPreview,
                      config: liveConfig,
                      signal: turnSignal,
                      cronExecution: input.cronExecution,
                      onApprovalRequested: (approval) =>
                        input.onUpdate?.({
                          sessionUpdate: "tool_approval_requested",
                          approval
                        }),
                      onApprovalResolved: (info) =>
                        input.onUpdate?.({
                          sessionUpdate: "tool_approval_resolved",
                          ...info
                        })
                    });
                    outcomeText = mcpRes.text;
                    outcomeIsError = mcpRes.isError;
                    activeTurn.startedToolCallIds.delete(tc.id);
                    input.onUpdate?.({
                      sessionUpdate: "tool_call_completed",
                      callId: tc.id,
                      toolName: tc.name,
                      isError: outcomeIsError,
                      outputPreview:
                        outcomeText.length > 320
                          ? `${outcomeText.slice(0, 317)}...`
                          : outcomeText,
                      spilledPath: mcpRes.spilledPath
                    });
                  } else if (tc.name === "spawn_subagent") {
                    const rawArgsJson = secretRedactor.redact(JSON.stringify(rawArgs));
                    const argsPreview =
                      rawArgsJson.length > 260
                        ? `${rawArgsJson.slice(0, 257)}...`
                        : rawArgsJson;
                    activeTurn.startedToolCallIds.add(tc.id);
                    input.onUpdate?.({
                      sessionUpdate: "tool_call_started",
                      callId: tc.id,
                      toolName: tc.name,
                      argsPreview
                    });

                    const isAsyncSpawn = Boolean(rawArgs.async);
                    const runSpawn = () =>
                      subagentManager.executeSpawnTool({
                        parentSessionId: session.id,
                        rootSessionId: session.id,
                        parentDepth: session.subagentDepth ?? 0,
                        parentWorkspace: inspectWorkspace(session.workspaceId),
                        parentOperatingMode: session.operatingMode || "default",
                        parentNodeId: execNode.id,
                        parentModelId: execModelId,
                        toolCallId: tc.id,
                        rawArgs,
                        parentSignal: turnSignal,
                        cronExecution: input.cronExecution,
                        getForkableParentEvents: () =>
                          extractForkableLineage(
                            readAllSessionEvents(session.id),
                            committedParentId
                          ),
                        onSubagentUpdate: (subagent) => {
                          input.onUpdate?.({
                            sessionUpdate: "subagent_updated",
                            subagent
                          });
                        },
                        onApprovalRequested: (approval) =>
                          input.onUpdate?.({
                            sessionUpdate: "tool_approval_requested",
                            approval
                          }),
                        onApprovalResolved: (info) =>
                          input.onUpdate?.({
                            sessionUpdate: "tool_approval_resolved",
                            ...info
                          })
                      });

                    let spawnRes: Awaited<ReturnType<typeof runSpawn>>;
                    if (!isAsyncSpawn) {
                      // Yield parent inference slot while blocked awaiting synchronous Wait-for-Batch sub-agents
                      telemetryMonitor.recordSlotReleased(execNode.id, readNodes());
                      let reacquiredForOuter = false;
                      try {
                        spawnRes = await runSpawn();
                        if (!turnSignal.aborted) {
                          await subagentManager.acquireNodeSlot(execNode.id, turnSignal);
                          reacquiredForOuter = true;
                        }
                      } finally {
                        if (!reacquiredForOuter) {
                          // Balance outer failoverDispatcher's finally recordSlotReleased
                          telemetryMonitor.recordSlotAcquired(execNode.id, readNodes());
                        }
                      }
                    } else {
                      spawnRes = await runSpawn();
                    }

                    if (turnSignal.aborted) {
                      throw new TurnInterruptedError();
                    }

                    outcomeText = secretRedactor.redact(spawnRes.text);
                    outcomeIsError = spawnRes.isError;
                    activeTurn.startedToolCallIds.delete(tc.id);
                    input.onUpdate?.({
                      sessionUpdate: "tool_call_completed",
                      callId: tc.id,
                      toolName: tc.name,
                      isError: outcomeIsError,
                      outputPreview:
                        outcomeText.length > 320
                          ? `${outcomeText.slice(0, 317)}...`
                          : outcomeText
                    });
                  } else if (tc.name === "speak") {
                    const rawArgsJson = secretRedactor.redact(JSON.stringify(rawArgs));
                    const argsPreview =
                      rawArgsJson.length > 260
                        ? `${rawArgsJson.slice(0, 257)}...`
                        : rawArgsJson;
                    activeTurn.startedToolCallIds.add(tc.id);
                    input.onUpdate?.({
                      sessionUpdate: "tool_call_started",
                      callId: tc.id,
                      toolName: tc.name,
                      argsPreview
                    });

                    const ttsRes = await synthesizeSpeechWithNode(
                      {
                        text: typeof rawArgs.text === "string" ? rawArgs.text : "",
                        voice: typeof rawArgs.voice === "string" ? rawArgs.voice : undefined
                      },
                      {
                        homeDir,
                        config: liveConfig,
                        nodes: readNodes(),
                        isLocalOnly: liveWorkspace.localOnly,
                        fetchImpl: options.fetchImpl,
                        signal: turnSignal,
                        authorizeCloudTts: (cloudNode, cloudModelId) =>
                          failoverDispatcher.confirmCloudAccess({
                            sessionId: session.id,
                            workspace: liveWorkspace,
                            config: liveConfig,
                            node: cloudNode,
                            modelId: cloudModelId,
                            signal: turnSignal,
                            onCloudConfirm: (confirmEv) => {
                              input.onUpdate?.({
                                sessionUpdate: "cloud_confirmation_required",
                                status: "paused",
                                ...confirmEv
                              });
                            }
                          })
                      }
                    );

                    if (ttsRes.ok) {
                      turnAudioClips.push(ttsRes.clip);
                      outcomeText = `Synthesized speech clip (${ttsRes.clip.fileName}) via ${ttsRes.clip.nodeId} (${ttsRes.clip.modelId}).`;
                      outcomeIsError = false;
                    } else {
                      outcomeText = ttsRes.hint;
                      outcomeIsError = true;
                    }

                    activeTurn.startedToolCallIds.delete(tc.id);
                    input.onUpdate?.({
                      sessionUpdate: "tool_call_completed",
                      callId: tc.id,
                      toolName: tc.name,
                      isError: outcomeIsError,
                      outputPreview:
                        outcomeText.length > 320
                          ? `${outcomeText.slice(0, 317)}...`
                          : outcomeText
                    });
                  } else {
                    const outcome = await toolPipeline.executeToolCall(
                      {
                        sessionId: session.id,
                        workspaceId: session.workspaceId,
                        workspacePath,
                        config: liveConfig,
                        signal: turnSignal,
                        cronExecution: input.cronExecution,
                        onToolStarted: (info) => {
                          activeTurn.startedToolCallIds.add(info.callId);
                          input.onUpdate?.({
                            sessionUpdate: "tool_call_started",
                            ...info
                          });
                        },
                        onApprovalRequested: (approval) =>
                          input.onUpdate?.({
                            sessionUpdate: "tool_approval_requested",
                            approval
                          }),
                        onApprovalResolved: (info) =>
                          input.onUpdate?.({
                            sessionUpdate: "tool_approval_resolved",
                            ...info
                          }),
                        onToolCompleted: (info) => {
                          activeTurn.startedToolCallIds.delete(info.callId);
                          input.onUpdate?.({
                            sessionUpdate: "tool_call_completed",
                            ...info
                          });
                        }
                      },
                      {
                        id: tc.id,
                        name: tc.name,
                        arguments: rawArgs
                      }
                    );
                    if (turnSignal.aborted) {
                      throw new TurnInterruptedError();
                    }
                    outcomeText = outcome.text;
                    outcomeIsError = outcome.isError;
                  }

                  const persistedToolResult = appendEvent({
                    sessionId: session.id,
                    parentId: committedParentId,
                    role: "tool",
                    kind: "tool_result",
                    text: outcomeText,
                    toolCallId: tc.id,
                    toolName: tc.name,
                    isError: outcomeIsError,
                    userVisible: false,
                    agentVisible: true
                  });
                  committedParentId = persistedToolResult.id;

                  const toolResultMsg: PiMessage = {
                    role: "toolResult",
                    toolCallId: tc.id,
                    toolName: tc.name,
                    content: [{ type: "text", text: outcomeText }],
                    isError: outcomeIsError,
                    timestamp: clock.now()
                  };
                  workingMessages.push(toolResultMsg);
                  committedMessages.push(toolResultMsg);

                  // Check if a Steer message arrived while this single in-flight tool call was running
                  if (activeTurn.steerQueue.length > 0) {
                    // Skip remaining unstarted tool calls in this batch while closing their tool_use blocks cleanly
                    const skippedText =
                      "Tool execution cancelled/aborted (skipped before execution due to user steer).";
                    for (let remIdx = tcIdx + 1; remIdx < finalToolCalls.length; remIdx++) {
                      const skippedTc = finalToolCalls[remIdx];
                      const skippedEv = appendEvent({
                        sessionId: session.id,
                        parentId: committedParentId,
                        role: "tool",
                        kind: "tool_result",
                        text: skippedText,
                        toolCallId: skippedTc.id,
                        toolName: skippedTc.name,
                        isError: true,
                        userVisible: false,
                        agentVisible: true
                      });
                      committedParentId = skippedEv.id;
                      const skippedMsg: PiMessage = {
                        role: "toolResult",
                        toolCallId: skippedTc.id,
                        toolName: skippedTc.name,
                        content: [{ type: "text", text: skippedText }],
                        isError: true,
                        timestamp: clock.now()
                      };
                      workingMessages.push(skippedMsg);
                      committedMessages.push(skippedMsg);
                    }

                    flushPendingLoadoutAppends(workingMessages);
                    drainSteerQueue(workingMessages);
                    if (step >= maxSteps - 1 && maxSteps < MAX_STEER_STEP_CEILING) {
                      maxSteps += 1;
                    }
                    activeTurn.partialStreamedText = "";
                    fullAssistantText = "";
                    break;
                  }
                }

                // Safely flush any mid-turn Z-Bolt loadout appends now that all tool_result events for this batch are persisted
                flushPendingLoadoutAppends(workingMessages);
                const postToolsBudget = compactionCoordinator.getContextBudget(
                  session.id,
                  undefined,
                  lastTotalTokens
                );
                input.onUpdate?.({
                  sessionUpdate: "context_usage_updated",
                  totalTokens: postToolsBudget.usedTokens,
                  contextBudget: postToolsBudget
                });
              }

              return {
                text: fullAssistantText,
                lastTotalTokens,
                ...(turnAudioClips.length > 0 ? { audioClips: turnAudioClips } : {})
              };
            }
          });
        } catch (err) {
          clearActiveTurnQueues(activeTurn);
          activeTurns.delete(session.id);
          if (isEngineClosed) {
            throw err;
          }
          recoverDanglingToolCalls(
            session.id,
            "Tool execution cancelled/aborted after unexpected turn error."
          );
          const message = secretRedactor.redact(err instanceof Error ? err.message : String(err));
          input.onUpdate?.({
            sessionUpdate: "turn_error",
            status: "idle",
            message
          });
          throw err;
        }

        if (isEngineClosed) {
          return {
            stopReason: "held",
            session,
            userEvent
          };
        }

        if (dispatchResult.outcome === "interrupted" || turnSignal.aborted) {
          clearActiveTurnQueues(activeTurn);
          const recovered = recoverDanglingToolCalls(
            session.id,
            "Tool execution cancelled/aborted by user interrupt."
          );
          for (const rec of recovered) {
            if (rec.toolCallId && activeTurn.startedToolCallIds.has(rec.toolCallId)) {
              activeTurn.startedToolCallIds.delete(rec.toolCallId);
              input.onUpdate?.({
                sessionUpdate: "tool_call_completed",
                callId: rec.toolCallId,
                toolName: rec.toolName ?? "tool",
                isError: true,
                outputPreview: rec.text
              });
            }
          }
          if (recovered.length > 0) {
            committedParentId = recovered[recovered.length - 1].id;
          }
          const partial = activeTurn.partialStreamedText.trim();
          const interruptedText = partial
            ? `${partial}\n\n[Turn interrupted]`
            : "[Turn interrupted]";
          const usedIntNode = dispatchResult.node ?? currentTargetNode;
          const usedIntModel = dispatchResult.modelId ?? modelId;
          const interruptedAssistant = appendEvent({
            sessionId: session.id,
            parentId: committedParentId,
            role: "assistant",
            kind: "message",
            text: interruptedText,
            nodeId: usedIntNode.id,
            modelId: usedIntModel
          });
          input.onUpdate?.({
            sessionUpdate: "turn_interrupted",
            status: "idle",
            assistantEvent: interruptedAssistant,
            recoveredToolCallIds: recovered
              .map((r) => r.toolCallId)
              .filter((id): id is string => Boolean(id))
          });
          return {
            stopReason: "interrupted",
            session: getSessionById(session.id),
            userEvent,
            assistantEvent: interruptedAssistant
          };
        }

        if (dispatchResult.outcome === "held") {
          clearActiveTurnQueues(activeTurn);
          recoverDanglingToolCalls(
            session.id,
            "Tool execution cancelled/aborted when session was held."
          );
          if (
            turnIteration === 0 &&
            routedThisTurn &&
            allBefore.length === 0 &&
            committedParentId === currentTurnUserEvent.id
          ) {
            db.prepare(`DELETE FROM session_events_fts WHERE event_id = ?`).run(
              currentTurnUserEvent.id
            );
            db.prepare(`DELETE FROM session_events WHERE id = ?`).run(currentTurnUserEvent.id);
            db.prepare(
              `UPDATE sessions
               SET leaf_event_id = ?, jev_routed = 0, system_prompt_snapshot = NULL,
                   route_trace_json = NULL, complexity = NULL, updated_at = ?
               WHERE id = ?`
            ).run(currentTurnPriorParentId, clock.now(), session.id);
            if (didAutoTitle) {
              db.prepare(`UPDATE sessions SET title = ? WHERE id = ?`).run(
                previousTitle,
                session.id
              );
            }
          }
          input.onUpdate?.({
            sessionUpdate: "turn_held",
            status: "idle",
            reason: "Session held by user"
          });
          return {
            stopReason: "held",
            session: getSessionById(session.id),
            userEvent
          };
        }

        if (dispatchResult.outcome === "cancelled") {
          clearActiveTurnQueues(activeTurn);
          // Roll back orphan userEvent for the cancelled turn
          db.prepare(`DELETE FROM session_events_fts WHERE event_id = ?`).run(
            currentTurnUserEvent.id
          );
          db.prepare(`DELETE FROM session_events WHERE id = ?`).run(currentTurnUserEvent.id);
          db.prepare(`UPDATE sessions SET leaf_event_id = ?, updated_at = ? WHERE id = ?`).run(
            currentTurnPriorParentId,
            clock.now(),
            session.id
          );
          if (turnIteration === 0 && didAutoTitle) {
            db.prepare(`UPDATE sessions SET title = ? WHERE id = ?`).run(previousTitle, session.id);
          }
          if (turnIteration === 0 && routedThisTurn && allBefore.length === 0) {
            db.prepare(
              `UPDATE sessions
               SET jev_routed = 0, system_prompt_snapshot = NULL,
                   route_trace_json = NULL, complexity = NULL, updated_at = ?
               WHERE id = ?`
            ).run(clock.now(), session.id);
          }
          input.onUpdate?.({
            sessionUpdate: "turn_held",
            status: "idle",
            reason: "Cloud call cancelled by user"
          });
          return {
            stopReason: "cancelled",
            session: getSessionById(session.id),
            userEvent
          };
        }

        const usedNode = dispatchResult.node ?? currentTargetNode;
        const usedModelId = dispatchResult.modelId ?? modelId;
        if (usedNode.id !== session.nodeId || usedModelId !== session.modelId) {
          db.prepare(
            `UPDATE sessions SET node_id = ?, model_id = ?, updated_at = ? WHERE id = ?`
          ).run(usedNode.id, usedModelId, clock.now(), session.id);
          sessionRow = getSessionRowById(session.id);
          session = mapSessionRow(sessionRow);
        }
        const fullAssistantText = dispatchResult.value?.text ?? "";

        const assistantEvent = appendEvent({
          sessionId: session.id,
          parentId: committedParentId,
          role: "assistant",
          kind: "message",
          text: fullAssistantText,
          nodeId: usedNode.id,
          modelId: usedModelId,
          audioClips: dispatchResult.value?.audioClips,
          totalTokens: dispatchResult.value?.lastTotalTokens
        });
        committedParentId = assistantEvent.id;
        committedMessages.push({
          role: "assistant",
          content: [{ type: "text", text: assistantEvent.text }],
          api: "openai-completions",
          provider: usedNode.id,
          model: usedModelId,
          usage: ZERO_USAGE,
          stopReason: "stop",
          timestamp: assistantEvent.createdAt
        });
        flushPendingLoadoutAppends();

        // ==================== POST-TURN COMPACTION CHECK (65% ASYNC SPAWN / 80% INSTANT SNAP) ====================
        const postCompactCheck = await compactionCoordinator.checkAfterTurn({
          sessionId: session.id,
          leafEventId: committedParentId,
          activeNode: usedNode,
          activeModelId: usedModelId,
          signal: turnSignal
        });
        if (postCompactCheck.committed) {
          sessionRow = getSessionRowById(session.id);
          session = mapSessionRow(sessionRow);
          committedParentId = session.leafEventId ?? committedParentId;
          await syncActiveMcpPiToolsFromSession(turnSignal);
        }

        const triggerPostTurnWatcherForCompletedSlice = (
          sliceStartUserEventId: string,
          sliceAssistantEventId: string
        ): SessionSummary => {
          const snapSession = getSessionById(session.id);
          const turnLineage = getBranchLineage(
            readAllSessionEvents(session.id),
            sliceAssistantEventId
          );
          const startIdx = turnLineage.findIndex((e) => e.id === sliceStartUserEventId);
          const completedTurnEvents =
            startIdx >= 0 ? turnLineage.slice(startIdx) : turnLineage.slice(-8);
          evolveManager.runPostTurnWatcher({
            session: snapSession,
            turnEvents: completedTurnEvents,
            turnEventId: sliceAssistantEventId
          });
          return snapSession;
        };

        // Drain the entire queued follow-up batch together as ONE combined user message for a single coherent follow-up turn
        if (activeTurn.followUpQueue.length > 0) {
          // Evaluate Evolve watcher on THIS completed turn slice before draining Queue Follow-Up!
          triggerPostTurnWatcherForCompletedSlice(currentTurnUserEvent.id, assistantEvent.id);

          const batch = activeTurn.followUpQueue.splice(0);
          const combinedText = batch.join("\n\n");
          if (!allowMemorySearch && isExplicitTranscriptSearchRequest(combinedText)) {
            allowMemorySearch = true;
            activePiTools = rebuildActivePiTools();
          }
          input.onUpdate?.({
            sessionUpdate: "followup_queue_updated",
            queuedCount: 0,
            items: []
          });

          // Refresh live session state & run Small-Task Escalation Watcher if session is still 'small'
          sessionRow = getSessionRowById(session.id);
          session = mapSessionRow(sessionRow);
          if (session.complexity === "small") {
            const branchEvents = getBranchLineage(
              readAllSessionEvents(session.id),
              committedParentId
            ).filter((e) => e.agentVisible);
            const drainedEsc = await maybeEscalateSmallTask(combinedText, branchEvents);
            if (drainedEsc.interrupted || turnSignal.aborted) {
              const interruptedFollowUpUser = appendEvent({
                sessionId: session.id,
                parentId: committedParentId,
                role: "user",
                kind: "message",
                text: combinedText
              });
              input.onUpdate?.({
                sessionUpdate: "followup_drained",
                status: "working",
                batchedCount: batch.length,
                priorAssistantEvent: assistantEvent,
                userEvent: interruptedFollowUpUser
              });
              const interruptedFollowUpAssistant = appendEvent({
                sessionId: session.id,
                parentId: interruptedFollowUpUser.id,
                role: "assistant",
                kind: "message",
                text: "[Turn interrupted]",
                nodeId: session.nodeId,
                modelId: session.modelId
              });
              input.onUpdate?.({
                sessionUpdate: "turn_interrupted",
                status: "idle",
                assistantEvent: interruptedFollowUpAssistant,
                recoveredToolCallIds: []
              });
              return {
                stopReason: "interrupted",
                session: getSessionById(session.id),
                userEvent,
                assistantEvent: interruptedFollowUpAssistant
              };
            }
          }

          nodes = readNodes();
          sessionRow = getSessionRowById(session.id);
          session = mapSessionRow(sessionRow);
          node = nodes.find((n) => n.id === session.nodeId) ?? node;
          modelId = session.modelId || node.defaultModel || node.loadedModels[0] || modelId;

          currentTurnPriorParentId = committedParentId;
          const combinedUserEvent = appendEvent({
            sessionId: session.id,
            parentId: committedParentId,
            role: "user",
            kind: "message",
            text: combinedText
          });
          currentTurnUserEvent = combinedUserEvent;
          committedParentId = combinedUserEvent.id;

          await compactionCoordinator.checkBeforeInference({
            sessionId: session.id,
            leafEventId: committedParentId,
            activeNode: node,
            activeModelId: modelId,
            signal: turnSignal
          });
          sessionRow = getSessionRowById(session.id);
          session = mapSessionRow(sessionRow);
          committedParentId = session.leafEventId ?? committedParentId;

          // Re-sync committedMessages and activePiTools from SQLite lineage so any mid-turn MCP loadout or drop_force visibility changes are honored
          await syncActiveMcpPiToolsFromSession(turnSignal);
          const refreshedLineage = getBranchLineage(
            readAllSessionEvents(session.id),
            committedParentId
          ).filter((e) => e.agentVisible);
          committedMessages = mapEventsToPiMessages(refreshedLineage, node.id, modelId);

          input.onUpdate?.({
            sessionUpdate: "followup_drained",
            status: "working",
            batchedCount: batch.length,
            priorAssistantEvent: assistantEvent,
            userEvent: combinedUserEvent
          });
          turnIteration += 1;
          continue;
        }

        input.onUpdate?.({
          sessionUpdate: "turn_completed",
          status: "idle",
          assistantEvent
        });

        // Non-blocking async post-turn Evolve watcher over ONLY the current turn's slice (`currentTurnUserEvent.id` -> `assistantEvent.id`)
        const completedSession = triggerPostTurnWatcherForCompletedSlice(
          currentTurnUserEvent.id,
          assistantEvent.id
        );

        return {
          stopReason: "end_turn",
          session: completedSession,
          userEvent,
          assistantEvent
        };
      }
    } finally {
      activeTurns.delete(session.id);
    }
  }

  function getBootstrapState(): BootstrapState {
    const rawNodes = readNodes();
    const cfg = readConfig();
    const workspaces = listWorkspaces();
    const defaultWs = workspaces.find((w) => w.id === cfg.defaultWorkspaceId);
    const telemetry = telemetryMonitor.getSnapshot(rawNodes, {
      activeWorkspaceLocalOnly: defaultWs?.localOnly
    });
    return {
      homeDir,
      config: cfg,
      workspaces,
      sessions: listSessions(),
      nodes: readSanitizedNodes(),
      mcpServers: mcpManager.listServers(),
      telemetry,
      distillationLogCount: distillationStore.count(),
      sidecars: sidecarSupervisor.getStatuses(),
      onboarding: getOnboardingState(),
      agentHostHardware: buildAgentHostHardwareInfo(telemetry),
      evolve: evolveManager.getState()
    };
  }

  function getOnboardingState(): OnboardingState {
    const cfg = readConfig();
    return {
      completed: Boolean(cfg.onboardingCompleted),
      identity: readOnboardingIdentity(envPath),
      environmentMdPath: envPath
    };
  }

  function completeOnboarding(input: CompleteOnboardingInput): BootstrapState {
    const existingIdentity = readOnboardingIdentity(envPath);
    writeOnboardingIdentity(envPath, {
      ownerName: input.ownerName ?? existingIdentity.ownerName,
      organizationName: input.organizationName ?? existingIdentity.organizationName,
      timezone: input.timezone ?? existingIdentity.timezone
    });

    const cfg = readConfig();
    let nextCfg: AgentHostConfig = {
      ...cfg,
      onboardingCompleted: true
    };

    if (input.selectedLlmEndpoint?.trim()) {
      const llmEndpoint = input.selectedLlmEndpoint.trim().replace(/\/+$/, "");
      const llmModel = input.selectedLlmModel?.trim() || "local-llm";
      const existing = nodeRegistry
        .listNodes()
        .find((n) => n.endpoint.replace(/\/+$/, "") === llmEndpoint && n.capabilities.includes("llm"));
      const llmNode = existing
        ? nodeRegistry.upsertNode({
            ...existing,
            defaultModel: llmModel,
            loadedModels: Array.from(new Set([llmModel, ...existing.loadedModels]))
          })
        : nodeRegistry.upsertNode({
            id: "onboard-local-llm",
            name: input.selectedLlmName?.trim() || "Local LLM Server",
            shortName: input.selectedLlmName?.trim() || "Local LLM",
            endpoint: llmEndpoint,
            capabilities: ["llm"],
            defaultModel: llmModel,
            loadedModels: [llmModel],
            contextWindow: 65536,
            maxSlots: 2,
            tier: "medium",
            isCloud: false,
            selectableAsPrimary: true
          });
      telemetryMonitor.syncNodeConfig(llmNode);
      nextCfg.defaultNodeId = llmNode.id;
    }

    if (input.selectedJevEndpoint?.trim()) {
      const jevEndpoint = input.selectedJevEndpoint.trim().replace(/\/+$/, "");
      const jevModel = input.selectedJevModel?.trim() || "decision-router";
      const jevNode = nodeRegistry.upsertNode({
        id: "existing-jev-router",
        name: "Existing Decision Router",
        shortName: "Decision Router",
        endpoint: jevEndpoint,
        capabilities: ["llm"],
        defaultModel: jevModel,
        loadedModels: [jevModel],
        contextWindow: 16384,
        maxSlots: 4,
        tier: "small",
        isCloud: false,
        selectableAsPrimary: false
      });
      telemetryMonitor.syncNodeConfig(jevNode);
      nextCfg.jevRouterNodeId = jevNode.id;
    }

    if (input.selectedSttEndpoint?.trim()) {
      const sttEndpoint = input.selectedSttEndpoint.trim().replace(/\/+$/, "");
      const sttModel = input.selectedSttModel?.trim() || "whisper-1";
      const sttNode = nodeRegistry.upsertNode({
        id: "existing-stt-node",
        name: "Local Whisper STT",
        shortName: "Whisper STT",
        endpoint: sttEndpoint,
        capabilities: ["stt"],
        defaultModel: sttModel,
        loadedModels: [sttModel],
        contextWindow: 4096,
        maxSlots: 2,
        tier: "small",
        isCloud: false,
        selectableAsPrimary: false
      });
      telemetryMonitor.syncNodeConfig(sttNode);
      nextCfg.sttNodeId = sttNode.id;
    }

    writeConfig(nextCfg);

    // Provision Managed Sidecars only when requested AND not superseded by an explicitly chosen existing server
    const shouldAutoDownloadOnOnboarding = Boolean(
      options.sidecarInstallerAdapter || (!options.fetchImpl && !options.sidecarProcessAdapter)
    );
    const jevModelOverrides = input.jevSidecarModelId?.trim()
      ? { modelId: input.jevSidecarModelId.trim() }
      : undefined;
    if (input.selectedJevEndpoint?.trim()) {
      sidecarSupervisor.syncWithConfig();
    } else if (input.provisionJevSidecar) {
      const jevStatus = sidecarSupervisor.provisionSidecar("jev_router", jevModelOverrides);
      if (jevStatus.status === "not_provisioned" && shouldAutoDownloadOnOnboarding) {
        void sidecarSupervisor.installSidecar("jev_router", jevModelOverrides).catch(() => {
          // error state is captured on sidecarSupervisor.getStatuses()
        });
      }
    } else if (input.provisionJevSidecar === false) {
      sidecarSupervisor.disableSidecar("jev_router");
    }
    if (input.selectedSttEndpoint?.trim()) {
      sidecarSupervisor.syncWithConfig();
    } else if (input.provisionSttSidecar) {
      const sttStatus = sidecarSupervisor.provisionSidecar("stt");
      if (sttStatus.status === "not_provisioned" && shouldAutoDownloadOnOnboarding) {
        void sidecarSupervisor.installSidecar("stt").catch(() => {
          // error state is captured on sidecarSupervisor.getStatuses()
        });
      }
    } else if (input.provisionSttSidecar === false) {
      sidecarSupervisor.disableSidecar("stt");
    }

    telemetryMonitor.emitUpdate(nodeRegistry.listNodes());
    return getBootstrapState();
  }

  function updateToolPolicy(input: UpdateToolPolicyInput): BootstrapState {
    if (input.workspaceId) {
      approvalPolicy.setWorkspaceOverride(
        input.workspaceId,
        input.toolApprovalPolicy ?? null,
        input.unrestrictedYolo
      );
    } else {
      const cfg = readConfig();
      const next: AgentHostConfig = {
        ...cfg,
        toolApprovalPolicy:
          input.toolApprovalPolicy !== undefined && input.toolApprovalPolicy !== null
            ? input.toolApprovalPolicy
            : cfg.toolApprovalPolicy,
        unrestrictedYolo:
          input.unrestrictedYolo !== undefined && input.unrestrictedYolo !== null
            ? input.unrestrictedYolo
            : cfg.unrestrictedYolo
      };
      writeConfig(next);
    }
    return getBootstrapState();
  }

  // Migrate any persisted legacy default "Built-in JEV Sidecar" / "JEV Sidecar" name on managed-jev-router in nodes.json
  {
    const existingManagedJev = nodeRegistry.getNode("managed-jev-router");
    if (
      existingManagedJev &&
      (isLegacyDefaultJevSidecarName(existingManagedJev.name) ||
        isLegacyDefaultJevSidecarShortName(existingManagedJev.shortName))
    ) {
      const migrated = nodeRegistry.upsertNode({
        ...existingManagedJev,
        ...(isLegacyDefaultJevSidecarName(existingManagedJev.name)
          ? { name: DEFAULT_JEV_SIDECAR_CONFIG.name }
          : {}),
        ...(isLegacyDefaultJevSidecarShortName(existingManagedJev.shortName)
          ? { shortName: DEFAULT_JEV_SIDECAR_CONFIG.shortName }
          : {})
      });
      telemetryMonitor.syncNodeConfig(migrated);
    }
  }

  const sidecarSupervisor = createManagedSidecarSupervisor({
    homeDir,
    clock,
    readConfig,
    writeConfig,
    upsertSidecarNode: (nodeInput) => {
      const existing = nodeInput.id ? nodeRegistry.getNode(nodeInput.id) : undefined;
      const isBuiltInDefaultName = (rawName: string) =>
        isLegacyDefaultJevSidecarName(rawName) ||
        rawName === DEFAULT_JEV_SIDECAR_CONFIG.name ||
        rawName === "Built-in Whisper Sidecar · STT";
      const preserveCustomName =
        existing &&
        existing.name.trim().length > 0 &&
        !isBuiltInDefaultName(existing.name.trim());
      const saved = nodeRegistry.upsertNode({
        ...nodeInput,
        ...(preserveCustomName
          ? { name: existing!.name, shortName: existing!.shortName }
          : {}),
        ...(existing?.vramCapacityGb !== undefined && nodeInput.vramCapacityGb === undefined
          ? { vramCapacityGb: existing.vramCapacityGb }
          : {})
      });
      telemetryMonitor.syncNodeConfig(saved);
    },
    deleteSidecarNode: (nodeId) => {
      if (nodeRegistry.deleteNode(nodeId)) {
        telemetryMonitor.removeNodeState(nodeId);
      }
    },
    processAdapter: options.sidecarProcessAdapter,
    installerAdapter: options.sidecarInstallerAdapter,
    fetchImpl: options.fetchImpl
  });
  sidecarSupervisorRef = sidecarSupervisor;
  const sidecarSubscribers = new Set<
    (payload: {
      sidecars: ManagedSidecarRuntimeStatus[];
      nodes: HardwareNodeConfig[];
      telemetry: FleetTelemetrySnapshot;
    }) => void
  >();
  sidecarSupervisor.subscribe((sidecars) => {
    const currentNodes = nodeRegistry.listNodes();
    telemetryMonitor.emitUpdate(currentNodes);
    if (sidecarSubscribers.size === 0) return;
    const payload = {
      sidecars,
      nodes: readSanitizedNodes(),
      telemetry: telemetryMonitor.getSnapshot(currentNodes)
    };
    for (const listener of sidecarSubscribers) {
      try {
        listener(payload);
      } catch {
        // ignore subscriber errors
      }
    }
  });
  if (options.autoStartSidecars !== false) {
    sidecarSupervisor.startEnabledSidecars();
  }

  // Run startup fail-closed crash recovery pass across all persisted sessions
  for (const existingSession of listSessions()) {
    recoverDanglingToolCalls(existingSession.id);
  }

  async function executeCronJob(
    cron: CronJobRecord,
    trigger: "scheduled" | "manual_run_now" | "test_fire",
    onUpdate?: (sessionId: string, update: EngineStreamUpdate) => void
  ): Promise<{
    cron: CronJobRecord;
    run: CronRunRecord;
    session: SessionSummary;
    approvedFingerprints: CronApprovedFingerprint[];
  }> {
    const now = clock.now();
    const session = createSession({
      workspaceId: cron.workspaceId,
      title:
        trigger === "test_fire"
          ? `[Cron Test-Fire] ${cron.name}`
          : `[Cron] ${cron.name}`,
      seedMode: cron.loadoutMode === "auto_seed" ? "auto" : "manual",
      nodeId: cron.loadoutMode === "pinned" && cron.nodeId ? cron.nodeId : undefined,
      modelId: cron.loadoutMode === "pinned" && cron.modelId ? cron.modelId : undefined,
      operatingMode: cron.operatingMode,
      activeSkills: cron.orderedSkills,
      activeMemories: cron.activeMemories,
      activeMcpServers: cron.activeMcpServers,
      includeEnvironmentMd: cron.includeEnvironmentMd,
      preserveSkillOrder: true
    });

    const run = cronManager.createRun({
      cronId: cron.id,
      cronName: cron.name,
      sessionId: session.id,
      trigger
    });

    if (trigger === "scheduled") {
      // Advance nextRunAt immediately so overlapping ticks do not double-fire
      const nextAt = computeNextRunAt(cron.cronExpression, now);
      cronManager.markCronRunState(cron.id, {
        lastRunAt: now,
        nextRunAt: nextAt,
        lastRunStatus: "running",
        lastRunSessionId: session.id
      });
    } else {
      cronManager.markCronRunState(cron.id, {
        lastRunAt: now,
        lastRunStatus: "running",
        lastRunSessionId: session.id
      });
    }
    emitCronsUpdated();

    const approvedFingerprints: CronApprovedFingerprint[] = [];
    let resolveDriftPause: (() => void) | null = null;
    const driftPauseSignal = new Promise<void>((resolve) => {
      resolveDriftPause = resolve;
    });
    let driftFlagged = false;

    const turnPromise = promptSession({
      sessionId: session.id,
      text: cron.prompt,
      seedMode: cron.loadoutMode === "auto_seed" ? "auto" : "manual",
      nodeId: cron.loadoutMode === "pinned" && cron.nodeId ? cron.nodeId : undefined,
      modelId: cron.loadoutMode === "pinned" && cron.modelId ? cron.modelId : undefined,
      preferredFallback:
        cron.loadoutMode === "pinned" && cron.fallbackNodeId
          ? {
              nodeId: cron.fallbackNodeId,
              modelId: cron.fallbackModelId
            }
          : undefined,
      cronExecution: {
        cronId: cron.id,
        mode: trigger === "test_fire" ? "test_fire" : "scheduled",
        lockedAllowlist: cron.lockedAllowlist.map((fp) => ({
          toolName: fp.toolName,
          pattern: fp.pattern
        })),
        onTestFireActionApproved: (fp) => {
          approvedFingerprints.push({
            toolName: fp.toolName,
            pattern: fp.pattern,
            argsPreview: fp.argsPreview,
            approvedAt: clock.now()
          });
          cronManager.updateRun(run.id, { approvedFingerprints });
          emitCronsUpdated();
        },
        onDriftDetected: (drift) => {
          driftFlagged = true;
          cronManager.updateRun(run.id, {
            status: "flagged_drift",
            driftDetected: true,
            driftReason: drift.reason,
            pendingApprovalId: drift.approval.id,
            summary: drift.reason
          });
          cronManager.markCronRunState(cron.id, {
            state: "flagged_drift",
            nextRunAt: null,
            lastRunStatus: "flagged_drift",
            lastRunSessionId: session.id,
            lastDriftReason: drift.reason
          });
          emitCronsUpdated();
          resolveDriftPause?.();
        }
      },
      onUpdate: (update) => onUpdate?.(session.id, update)
    })
      .then((res) => {
        const finishedAt = clock.now();
        const summaryText = res.assistantEvent?.text
          ? res.assistantEvent.text.slice(0, 240)
          : `Stopped (${res.stopReason})`;
        const finalStatus =
          trigger === "test_fire"
            ? res.stopReason === "end_turn"
              ? "test_fire_pending_lock"
              : "cancelled"
            : res.stopReason === "end_turn"
              ? "completed"
              : "cancelled";

        cronManager.updateRun(run.id, {
          status: finalStatus,
          pendingApprovalId: null,
          approvedFingerprints: trigger === "test_fire" ? approvedFingerprints : undefined,
          completedAt: finishedAt,
          summary: summaryText
        });
        cronManager.markCronRunState(cron.id, {
          lastRunAt: finishedAt,
          lastRunStatus: finalStatus,
          lastRunSessionId: session.id
        });
        emitCronsUpdated();
      })
      .catch((err) => {
        const finishedAt = clock.now();
        const errMsg = err instanceof Error ? err.message : String(err);
        cronManager.updateRun(run.id, {
          status: "failed",
          pendingApprovalId: null,
          completedAt: finishedAt,
          summary: errMsg.slice(0, 240)
        });
        cronManager.markCronRunState(cron.id, {
          lastRunAt: finishedAt,
          lastRunStatus: "failed",
          lastRunSessionId: session.id
        });
        emitCronsUpdated();
      });

    if (trigger === "test_fire") {
      await turnPromise;
    } else {
      await Promise.race([turnPromise, driftPauseSignal]);
      if (driftFlagged) {
        // Keep turnPromise alive in the background until human resolves the drift approval
        void turnPromise;
      }
    }

    const updatedRun = cronManager.getRun(run.id);
    return {
      cron: cronManager.getCron(cron.id),
      run: updatedRun,
      session: getSessionById(session.id),
      approvedFingerprints: updatedRun.approvedFingerprints
    };
  }

  async function testFireCron(
    cronId: string,
    onUpdate?: (sessionId: string, update: EngineStreamUpdate) => void
  ): Promise<CronTestFireResult> {
    const cron = cronManager.getCron(cronId);
    return await executeCronJob(cron, "test_fire", onUpdate);
  }

  async function runCronNow(
    cronId: string,
    onUpdate?: (sessionId: string, update: EngineStreamUpdate) => void
  ): Promise<CronRunExecutionResult> {
    const cron = cronManager.getCron(cronId);
    if (cron.state === "pending_test_fire") {
      throw new Error(
        `Cron "${cron.name}" is pending Test-Fire & Lock verification and cannot run unattended yet.`
      );
    }
    const res = await executeCronJob(cron, "manual_run_now", onUpdate);
    return { cron: res.cron, run: res.run, session: res.session };
  }

  async function tickCrons(
    onUpdate?: (sessionId: string, update: EngineStreamUpdate) => void
  ): Promise<CronTickResult> {
    const effectiveUpdate =
      onUpdate ??
      ((sessionId: string, update: EngineStreamUpdate) => {
        for (const listener of backgroundSessionListeners) {
          listener(sessionId, update);
        }
      });
    const dueCrons = cronManager.findDueVerifiedCrons(clock.now());
    const triggeredRuns: CronRunRecord[] = [];
    for (const cron of dueCrons) {
      if (isEngineClosed) break;
      const res = await executeCronJob(cron, "scheduled", effectiveUpdate);
      triggeredRuns.push(res.run);
    }
    return {
      triggeredRuns,
      crons: cronManager.listCrons(),
      runs: cronManager.listRuns({ limit: 50 })
    };
  }

  let cronTimer: ReturnType<typeof setInterval> | null = null;
  let cronTickInFlight = false;
  const effectiveCronTickIntervalMs = options.cronTickIntervalMs ?? 15_000;
  if (effectiveCronTickIntervalMs > 0) {
    cronTimer = setInterval(() => {
      if (isEngineClosed || cronTickInFlight) return;
      cronTickInFlight = true;
      void tickCrons()
        .catch(() => {
          // ignore background cron tick errors
        })
        .finally(() => {
          cronTickInFlight = false;
        });
    }, effectiveCronTickIntervalMs);
    if (typeof (cronTimer as { unref?: () => void }).unref === "function") {
      (cronTimer as { unref: () => void }).unref();
    }
  }

  if (options.pollOnStartup !== false) {
    void telemetryMonitor.pollNodes(readNodes()).catch(() => {
      // Non-blocking startup reachability check
    });
  }
  if (typeof options.telemetryPollIntervalMs === "number" && options.telemetryPollIntervalMs > 0) {
    telemetryMonitor.startPolling(options.telemetryPollIntervalMs);
  }

  return {
    homeDir,
    getBootstrapState,
    createWorkspace,
    updateWorkspace,
    updateConfig,
    createSession,
    loadSession,
    branchSession,
    promptSession,
    steerSession(steerInput) {
      const trimmed = steerInput.text.trim();
      if (!trimmed) {
        throw new Error("Steer text must not be empty");
      }
      const active = activeTurns.get(steerInput.sessionId);
      if (!active) {
        return { accepted: false, pendingSteerCount: 0 };
      }
      const safeText = secretRedactor.redact(trimmed);
      active.steerQueue.push(safeText);
      active.onUpdate?.({
        sessionUpdate: "steer_queued",
        pendingSteerCount: active.steerQueue.length,
        text: safeText
      });
      return {
        accepted: true,
        pendingSteerCount: active.steerQueue.length
      };
    },
    queueFollowUp(followUpInput) {
      const trimmed = followUpInput.text.trim();
      if (!trimmed) {
        throw new Error("Follow-up text must not be empty");
      }
      const active = activeTurns.get(followUpInput.sessionId);
      if (!active) {
        return { accepted: false, queuedCount: 0, items: [] };
      }
      const safeText = secretRedactor.redact(trimmed);
      active.followUpQueue.push(safeText);
      const items = [...active.followUpQueue];
      active.onUpdate?.({
        sessionUpdate: "followup_queue_updated",
        queuedCount: items.length,
        items
      });
      return {
        accepted: true,
        queuedCount: items.length,
        items
      };
    },
    interruptSession(sessionId) {
      const active = activeTurns.get(sessionId);
      const hadBgSubagents = subagentManager.hasActiveBackgroundSubagents(sessionId);
      subagentManager.cancelForParent(sessionId);
      if (!active) {
        return { interrupted: hadBgSubagents };
      }
      clearActiveTurnQueues(active);
      active.abortController.abort("user_interrupt");
      return { interrupted: true };
    },
    compactSession,
    updateSessionLoadout,
    listRouterDistillationLogs(limit) {
      return {
        entries: distillationStore.list(limit),
        totalCount: distillationStore.count()
      };
    },
    exportRouterDistillationJsonl(exportOpts) {
      return distillationStore.exportJsonl(exportOpts);
    },
    resolveToolApproval(approvalId, decision) {
      return approvalPolicy.resolveApproval(approvalId, decision);
    },
    updateToolPolicy,
    listWorkspaceAllowlist(workspaceId) {
      return approvalPolicy.listWorkspaceAllowlist(workspaceId);
    },
    revokeWorkspaceAllowlistEntry(id) {
      approvalPolicy.revokeWorkspaceAllowlistEntry(id);
    },
    resolveTurnPause(resolution) {
      const routerPause = pendingRouterPauses.get(resolution.pauseId);
      if (routerPause) {
        pendingRouterPauses.delete(resolution.pauseId);
        routerPause.resolve(resolution);
        return true;
      }
      return failoverDispatcher.resolvePause(resolution);
    },
    listNodes() {
      return readSanitizedNodes();
    },
    upsertNode(nodeInput) {
      const saved = nodeRegistry.upsertNode(nodeInput);
      telemetryMonitor.syncNodeConfig(saved);
      const currentNodes = nodeRegistry.listNodes();
      const cfg = readConfig();
      if (!currentNodes.some((n) => n.id === cfg.defaultNodeId)) {
        writeConfig({ ...cfg, defaultNodeId: saved.id });
      }
      telemetryMonitor.emitUpdate(currentNodes);
      const { apiKey: _omitted, ...safeSaved } = saved;
      return safeSaved;
    },
    deleteNode(nodeId) {
      const removed = nodeRegistry.deleteNode(nodeId);
      if (removed) {
        telemetryMonitor.removeNodeState(nodeId);
        const remaining = nodeRegistry.listNodes();
        const cfg = readConfig();
        if (cfg.defaultNodeId === nodeId) {
          const nextDefault =
            remaining.find((n) => !n.isCloud && n.capabilities.includes("llm"))?.id ??
            remaining[0]?.id ??
            "";
          writeConfig({ ...cfg, defaultNodeId: nextDefault });
        }
        telemetryMonitor.emitUpdate(remaining);
      }
      return removed;
    },
    probePorts(probeInput) {
      return probeLocalAndLanPorts(probeInput, { fetchImpl: options.fetchImpl });
    },
    detectNodeEndpoint(endpoint, apiKey) {
      return detectEndpointModels(endpoint, { fetchImpl: options.fetchImpl, apiKey });
    },
    async runRigPreflight(preflightInput) {
      const currentNodes = nodeRegistry.listNodes();
      return await runRigPreflightDiagnostic(
        {
          nodes: currentNodes,
          telemetrySnapshot: telemetryMonitor.getSnapshot(currentNodes),
          sidecars: sidecarSupervisor.getStatuses(),
          fetchImpl: options.fetchImpl,
          clock
        },
        preflightInput
      );
    },
    async pollFleetModels() {
      const currentNodes = nodeRegistry.listNodes();
      const snap = await telemetryMonitor.pollNodes(currentNodes);
      let mutatedRegistry = false;
      for (const live of snap.nodes) {
        if (live.status === "offline") continue;
        const cfgNode = currentNodes.find((n) => n.id === live.nodeId);
        if (!cfgNode || cfgNode.isCloud) continue;
        if (live.loadedModels.length > 0) {
          const sameLoaded =
            cfgNode.loadedModels.length === live.loadedModels.length &&
            cfgNode.loadedModels.every((m, idx) => m === live.loadedModels[idx]);
          const nextDefault = live.loadedModels.includes(cfgNode.defaultModel)
            ? cfgNode.defaultModel
            : live.loadedModels[0];
          if (!sameLoaded || nextDefault !== cfgNode.defaultModel) {
            const updated = nodeRegistry.upsertNode({
              ...cfgNode,
              defaultModel: nextDefault,
              loadedModels: [...live.loadedModels]
            });
            telemetryMonitor.syncNodeConfig(updated);
            mutatedRegistry = true;
          }
        }
      }
      if (mutatedRegistry) {
        const refreshedNodes = nodeRegistry.listNodes();
        const syncedSnap = telemetryMonitor.getSnapshot(refreshedNodes);
        telemetryMonitor.emitUpdate(refreshedNodes);
        return syncedSnap;
      }
      return snap;
    },
    getTelemetrySnapshot(snapshotOpts) {
      return telemetryMonitor.getSnapshot(nodeRegistry.listNodes(), snapshotOpts);
    },
    ingestNodeTelemetry(payload) {
      return telemetryMonitor.ingestHostMetrics(payload, nodeRegistry.listNodes());
    },
    subscribeTelemetry(listener) {
      return telemetryMonitor.subscribe(listener);
    },
    subscribeSessionUpdates(listener) {
      backgroundSessionListeners.add(listener);
      return () => {
        backgroundSessionListeners.delete(listener);
      };
    },
    listSubagents(parentSessionId) {
      return subagentManager.listSubagentsForParent(parentSessionId);
    },
    getCatalog(workspaceId?: string): CatalogSnapshot {
      const wsId = workspaceId?.trim() || readConfig().defaultWorkspaceId;
      const wsPath = path.join(workspacesDir, wsId);
      return loadCatalog(homeDir, fs.existsSync(wsPath) ? wsPath : undefined, wsId);
    },
    saveCatalogItem(input: SaveCatalogItemInput): CatalogItem {
      const wsId =
        input.scope === "workspace"
          ? input.workspaceId?.trim() || readConfig().defaultWorkspaceId
          : input.workspaceId?.trim();
      const wsPath = wsId ? path.join(workspacesDir, wsId) : undefined;
      if (input.scope === "workspace" && wsPath) {
        fs.mkdirSync(wsPath, { recursive: true });
      }
      return saveCatalogItemOnDisk(
        homeDir,
        wsPath,
        { ...input, workspaceId: wsId },
        { configuredHostSecrets: secretRedactor.getConfiguredSecrets() }
      );
    },
    searchTranscripts(query: FtsSearchQuery): FtsSearchHit[] {
      return searchSessionTranscripts(db, query);
    },
    listMcpServers(): McpServerSummary[] {
      return mcpManager.listServers();
    },
    upsertMcpServer(input: UpsertMcpServerInput): McpServerSummary {
      return mcpManager.upsertServer(input);
    },
    toggleMcpTemplate(
      templateId: string,
      enabled: boolean,
      overrides?: Partial<UpsertMcpServerInput>
    ): McpServerSummary {
      return mcpManager.toggleTemplate(templateId, enabled, overrides);
    },
    deleteMcpServer(serverId: string): boolean {
      return mcpManager.deleteServer(serverId);
    },
    exchangeMcpOAuthToken(input: McpOAuthExchangeInput): Promise<McpOAuthExchangeResult> {
      return mcpManager.exchangeOAuthToken(input);
    },
    discoverMcpTools(serverId: string): Promise<McpToolDescriptor[]> {
      return mcpManager.discoverServerTools(serverId);
    },
    listCrons() {
      return cronManager.listCrons();
    },
    getCron(id: string) {
      return cronManager.getCron(id);
    },
    createCron(input: CreateCronJobInput) {
      const cfg = readConfig();
      const nodes = readNodes();
      const defaultNode =
        nodes.find((n) => n.id === cfg.defaultNodeId) ??
        nodes.find((n) => n.capabilities.includes("llm") && n.selectableAsPrimary !== false) ??
        null;
      const created = cronManager.createCron(input, {
        workspaceId: cfg.defaultWorkspaceId,
        nodeId: defaultNode?.id ?? null,
        modelId: defaultNode?.defaultModel ?? defaultNode?.loadedModels[0] ?? null
      });
      emitCronsUpdated();
      return created;
    },
    updateCron(input: UpdateCronJobInput) {
      const updated = cronManager.updateCron(input);
      emitCronsUpdated();
      return updated;
    },
    deleteCron(id: string) {
      const deleted = cronManager.deleteCron(id);
      if (deleted) emitCronsUpdated();
      return deleted;
    },
    pauseCron(id: string) {
      const paused = cronManager.pauseCron(id);
      emitCronsUpdated();
      return paused;
    },
    resumeCron(id: string) {
      const resumed = cronManager.resumeCron(id);
      emitCronsUpdated();
      return resumed;
    },
    testFireCron,
    lockCron(cronId: string, runId: string) {
      const locked = cronManager.lockCronFromRun(cronId, runId);
      emitCronsUpdated();
      return locked;
    },
    runCronNow,
    tickCrons,
    listCronRuns(runOpts) {
      return cronManager.listRuns(runOpts);
    },
    subscribeCrons(listener) {
      cronSubscribers.add(listener);
      return () => {
        cronSubscribers.delete(listener);
      };
    },
    getSidecars() {
      return sidecarSupervisor.getStatuses();
    },
    provisionSidecar(kind, overrides) {
      const status = sidecarSupervisor.provisionSidecar(kind, overrides);
      telemetryMonitor.emitUpdate(nodeRegistry.listNodes());
      return status;
    },
    async installSidecar(kind, overrides) {
      const status = await sidecarSupervisor.installSidecar(kind, overrides);
      telemetryMonitor.emitUpdate(nodeRegistry.listNodes());
      return status;
    },
    uninstallSidecar(kind) {
      const status = sidecarSupervisor.uninstallSidecar(kind);
      telemetryMonitor.removeNodeState(status.nodeId);
      telemetryMonitor.emitUpdate(nodeRegistry.listNodes());
      return status;
    },
    restartSidecar(kind) {
      const status = sidecarSupervisor.restartSidecar(kind);
      telemetryMonitor.emitUpdate(nodeRegistry.listNodes());
      return status;
    },
    stopSidecar(kind) {
      const status = sidecarSupervisor.stopSidecar(kind);
      telemetryMonitor.markReachability(status.nodeId, false);
      telemetryMonitor.emitUpdate(nodeRegistry.listNodes());
      return status;
    },
    subscribeSidecars(listener) {
      sidecarSubscribers.add(listener);
      return () => {
        sidecarSubscribers.delete(listener);
      };
    },
    getOnboardingState,
    completeOnboarding,
    getEvolveState() {
      return evolveManager.getState();
    },
    getEvolveDraft(draftId: string) {
      return evolveManager.getDraft(draftId);
    },
    listCatalogEvolutions(limit?: number) {
      return evolveManager.listEvolutions(limit);
    },
    startEvolveCapture(input: StartEvolveCaptureInput) {
      return evolveManager.startCaptureDraft(input);
    },
    previewEvolveDraft(input: PreviewEvolveDraftInput) {
      return evolveManager.previewDraftEdits(input);
    },
    saveEvolveDraft(input: SaveEvolveDraftInput) {
      return evolveManager.saveDraft(input);
    },
    cancelEvolveDraft(draftId: string) {
      return evolveManager.cancelDraft(draftId);
    },
    dismissEvolveSuggestion(suggestionId: string) {
      return evolveManager.dismissSuggestion(suggestionId);
    },
    subscribeEvolve(listener) {
      evolveSubscribers.add(listener);
      return () => {
        evolveSubscribers.delete(listener);
      };
    },
    transcribeAudio(input: TranscribeAudioInput, transcribeOpts) {
      const cfg = readConfig();
      const wsId = input.workspaceId?.trim() || cfg.defaultWorkspaceId;
      const ws =
        listWorkspaces().find((w) => w.id === wsId) ?? inspectWorkspace(wsId);
      const effectiveSessionId = input.sessionId?.trim() || "voice_stt";
      return transcribeAudioWithNode(input, {
        config: cfg,
        nodes: nodeRegistry.listNodes(),
        isLocalOnly: ws.localOnly,
        workspaceId: ws.id,
        fetchImpl: options.fetchImpl,
        authorizeCloudStt: async (cloudNode, cloudModelId) => {
          if (cfg.cloudConfirmationGate === "auto") {
            return "approved";
          }
          if (input.confirmCloud === true) {
            if (cfg.cloudConfirmationGate === "once_per_session" && input.sessionId?.trim()) {
              failoverDispatcher.markSessionCloudApproved(input.sessionId.trim());
            }
            return "approved";
          }
          if (
            cfg.cloudConfirmationGate === "once_per_session" &&
            input.sessionId?.trim() &&
            failoverDispatcher.isSessionCloudApproved(input.sessionId.trim())
          ) {
            return "approved";
          }
          if (transcribeOpts?.onCloudConfirm) {
            return await failoverDispatcher.confirmCloudAccess({
              sessionId: effectiveSessionId,
              workspace: ws,
              config: cfg,
              node: cloudNode,
              modelId: cloudModelId,
              onCloudConfirm: transcribeOpts.onCloudConfirm
            });
          }
          return "denied";
        }
      });
    },
    getAudioArtifactPath(filename: string) {
      return resolveAudioArtifactPath(homeDir, filename);
    },
    close() {
      isEngineClosed = true;
      if (cronTimer) {
        clearInterval(cronTimer);
        cronTimer = null;
      }
      compactionCoordinator.close();
      subagentManager.close();
      evolveManager.close();
      evolveSubscribers.clear();
      backgroundSessionListeners.clear();
      cronSubscribers.clear();
      sidecarSubscribers.clear();
      sidecarSupervisor.stopAll();
      telemetryMonitor.stopPolling();
      approvalPolicy.rejectAllPending();
      terminalTools.killAll();
      void mcpManager.close();
      db.close();
      for (const [, ctrl] of activeTurns) {
        ctrl.abortController.abort("engine_closed");
      }
      for (const [, entry] of pendingRouterPauses) {
        entry.resolve({ pauseId: "closed", action: "hold" });
      }
      pendingRouterPauses.clear();
    }
  };
}
