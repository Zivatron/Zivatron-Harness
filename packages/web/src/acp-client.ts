export type NodeCapability =
  | "llm"
  | "vision"
  | "embeddings"
  | "stt"
  | "tts"
  | "image"
  | "video"
  | "doc"
  | "ocr"
  | "custom";

export interface HardwareNodeInfo {
  id: string;
  name: string;
  shortName: string;
  endpoint: string;
  capabilities: NodeCapability[];
  defaultModel: string;
  loadedModels: string[];
  contextWindow: number;
  maxSlots: number;
  tier: "small" | "medium" | "large";
  vramCapacityGb?: number;
  modelVramGb?: number;
  isCloud?: boolean;
  selectableAsPrimary?: boolean;
  apiKey?: string;
}

export interface NodeHostMetricsInfo {
  gpuPct?: number;
  vramUsedGb?: number;
  vramTotalGb?: number;
  ramUsedGb?: number;
  ramTotalGb?: number;
  diskFreeGb?: number;
  diskTotalGb?: number;
  tempC?: number;
  powerWatts?: number;
  updatedAt: number;
}

export interface NodeLiveTelemetryInfo {
  nodeId: string;
  status: "online" | "streaming" | "busy" | "offline" | "locked";
  loadedModels: string[];
  activeSlots: number;
  maxSlots: number;
  tokensPerSec: number | null;
  ttftMs: number | null;
  kvCacheHitPct: number | null;
  lastPolledAt: number | null;
  modelVramGb?: number | null;
  vramCapacityGb?: number | null;
  modelVramPct?: number | null;
  modelVramSpillGb?: number | null;
  hostMetrics?: NodeHostMetricsInfo;
}

export interface AgentHostDiskInfo {
  freeGb: number;
  totalGb: number;
  usedPct: number;
  lowDiskWarning: boolean;
  warningThresholdGb: number;
}

export interface FleetTelemetryInfo {
  timestamp: number;
  fleetStatusLabel: string;
  agentHostDisk: AgentHostDiskInfo;
  nodes: NodeLiveTelemetryInfo[];
}

export interface DiscoveredEndpointInfo {
  host: string;
  port: number;
  endpoint: string;
  loadedModels: string[];
  suggestedName: string;
  capabilities: NodeCapability[];
  detectedContextWindow?: number;
}

export interface EndpointDetectInfo {
  endpoint: string;
  reachable: boolean;
  loadedModels: string[];
  source?: "lmstudio_v0" | "ollama_ps" | "openai_v1";
  detectedCapabilities?: NodeCapability[];
  detectedContextWindow?: number;
  error?: string;
}

export type PreflightCheckStatusInfo = "pass" | "fallback" | "warn" | "fail" | "skipped";

export interface RigPreflightNodeReportInfo {
  nodeId: string;
  nodeName: string;
  shortName: string;
  endpoint: string;
  tier: "small" | "medium" | "large";
  capabilities: NodeCapability[];
  isCloud: boolean;
  isManagedSidecar: boolean;
  selectableAsPrimary: boolean;
  modelsCheck: {
    status: PreflightCheckStatusInfo;
    source:
      | "lmstudio_v0"
      | "ollama_ps"
      | "openai_v1"
      | "health_only"
      | "on_demand_sleeping"
      | "cloud_skipped"
      | "unreachable";
    loadedModels: string[];
    detail: string;
    fallbackDetail?: string;
  };
  streamingUsageCheck: {
    status: PreflightCheckStatusInfo;
    probedModelId?: string;
    streamOptionsAccepted?: boolean;
    usageReported?: boolean;
    detectedCacheFields: string[];
    ttftMs?: number;
    detail: string;
    fallbackDetail?: string;
  };
  prometheusCheck: {
    status: PreflightCheckStatusInfo;
    metricsUrl?: string;
    detectedMetrics: string[];
    kvCacheHitPct?: number;
    tokensPerSec?: number;
    detail: string;
    fallbackDetail?: string;
  };
  sttCheck: {
    status: PreflightCheckStatusInfo;
    probedModelId?: string;
    detail: string;
    fallbackDetail?: string;
  };
  telemetryAgentCheck: {
    status: PreflightCheckStatusInfo;
    hasHostMetrics: boolean;
    detail: string;
    fallbackDetail?: string;
    launchCommand?: string;
  };
}

export interface RigPreflightReportInfo {
  timestamp: number;
  overallStatus: "pass" | "ready_with_fallbacks" | "action_needed";
  summary: string;
  sttSummary: {
    status: PreflightCheckStatusInfo;
    detail: string;
    fallbackDetail?: string;
  };
  telemetryAgentSummary: {
    status: PreflightCheckStatusInfo;
    connectedNodeIds: string[];
    detail: string;
    launchCommandExample: string;
  };
  nodes: RigPreflightNodeReportInfo[];
}

export interface FailoverAlternativeInfo {
  nodeId: string;
  name: string;
  shortName: string;
  modelId: string;
  tier: "small" | "medium" | "large";
  isCloud: boolean;
  activeSlots: number;
  maxSlots: number;
}

export type ToolApprovalPolicyMode = "safe" | "balanced" | "yolo";

export type ToolApprovalDecision =
  | "allow_once"
  | "allow_session"
  | "allow_workspace"
  | "deny";

export interface PendingToolApprovalInfo {
  id: string;
  sessionId: string;
  workspaceId: string;
  toolName: string;
  argsPreview: string;
  reason: string;
  policy: ToolApprovalPolicyMode;
  createdAt: number;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  path: string;
  localOnly: boolean;
  hasAgentsMd: boolean;
  toolApprovalPolicy?: ToolApprovalPolicyMode | null;
  unrestrictedYolo?: boolean | null;
}

export type SeedMode = "auto" | "manual";
export type TaskComplexity = "small" | "medium" | "large";
export type LoadoutItemStatus = "off" | "on" | "dropping";
export type JevRouterResidency = "always_warm" | "on_demand";

export interface McpServerSummaryInfo {
  id: string;
  name: string;
  description: string;
  transport: "stdio" | "streamable-http" | "sse";
  enabled: boolean;
  isBuiltInTemplate: boolean;
  templateId?: "playwright-mcp" | "chrome-devtools-mcp";
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  headerNames?: string[];
  hasCustomHeaders?: boolean;
  authType: "none" | "bearer" | "oauth";
  oauthClientId?: string;
  oauthTokenUrl?: string;
  oauthRedirectUri?: string;
  envKeys: string[];
  hasSecretEnv: boolean;
  hasAuthToken: boolean;
  hasRefreshToken?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertMcpServerPayload {
  id?: string;
  name: string;
  description?: string;
  transport: "stdio" | "streamable-http" | "sse";
  enabled?: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  auth?: {
    type: "none" | "bearer" | "oauth";
    token?: string;
    tokenEnv?: string;
    clientId?: string;
    clientSecret?: string;
    tokenUrl?: string;
    redirectUri?: string;
    scopes?: string[];
    accessToken?: string;
    refreshToken?: string;
  };
}

export interface ManualSeedPinsInfo {
  workspaceId?: string;
  nodeId?: string;
  modelId?: string;
  operatingMode?: string;
  activeSkills?: string[];
  activeMemories?: string[];
  activeMcpServers?: string[];
}

export interface JevRouteDecisionInfo {
  workspaceId: string;
  operatingMode: string;
  nodeId: string;
  modelId: string;
  complexity: TaskComplexity;
  activeSkills: string[];
  activeMemories: string[];
  activeMcpServers?: string[];
  reason?: string;
  routerNodeId: string;
  routerModelId: string;
  latencyMs: number;
  usedCloudFallback: boolean;
}

export type SubagentStatusInfo =
  | "routing"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type CompactionStatusInfo = "warm" | "pre_compacting" | "compacted";

export type CompactionStrategyInfo =
  | "compaction_subagent"
  | "active_model_in_band"
  | "deterministic_static";

export interface ContextBudgetInfo {
  usedTokens: number;
  contextWindow: number;
  usagePct: number;
  preCompactThresholdPct: number;
  snapThresholdPct: number;
  status: CompactionStatusInfo;
  statusLabel: string;
  precomputedReady: boolean;
  compactionCount: number;
  lastStrategy?: CompactionStrategyInfo | null;
  lastCompactionNodeId?: string | null;
  lastCompactionModelId?: string | null;
  lastCompactedAt?: number | null;
}

export interface CompactionCommitMetadataInfo {
  strategy: CompactionStrategyInfo;
  compactionNodeId?: string;
  compactionModelId?: string;
  workerNodeId?: string;
  workerNodeName?: string;
  workerModelId?: string;
  compactionChildSessionId?: string;
  compactedEventCount: number;
  preservedTailEventCount: number;
  preservedTailEventIds?: string[];
  readFiles: string[];
  modifiedFiles: string[];
  keptSkills: string[];
  droppedSkills: string[];
  prunedSkills?: string[];
  keptMemories: string[];
  droppedMemories: string[];
  prunedMemories?: string[];
  keptMcpServers?: string[];
  droppedMcpServers?: string[];
  prunedMcpServers?: string[];
  summary: string;
}

export interface SubagentSummaryInfo {
  subagentId: string;
  childSessionId: string;
  parentSessionId: string;
  rootSessionId: string;
  parentToolCallId: string;
  role: string;
  task: string;
  depth: number;
  fork: boolean;
  async: boolean;
  worktree: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  nodeId: string;
  nodeName: string;
  modelId: string;
  complexity?: TaskComplexity | null;
  status: SubagentStatusInfo;
  summary?: string;
  error?: string;
  startedAt: number;
  completedAt?: number;
}

export interface SessionInfo {
  id: string;
  workspaceId: string;
  title: string;
  nodeId: string;
  modelId: string;
  operatingMode?: string;
  seedMode?: SeedMode;
  complexity?: TaskComplexity | null;
  activeSkills?: string[];
  activeMemories?: string[];
  activeMcpServers?: string[];
  droppingSkills?: string[];
  droppingMemories?: string[];
  droppingMcpServers?: string[];
  kvResetFlagged?: boolean;
  hasFrozenPrefix?: boolean;
  routeTrace?: JevRouteDecisionInfo | null;
  manualSeed?: ManualSeedPinsInfo | null;
  parentSessionId?: string | null;
  subagentDepth?: number;
  contextBudget?: ContextBudgetInfo;
  leafEventId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AudioClipAttachmentInfo {
  id: string;
  clipId?: string;
  filename: string;
  fileName?: string;
  url?: string;
  mimeType: string;
  text: string;
  nodeId: string;
  modelId: string;
  voice?: string;
}

export interface PromptAttachmentInfo {
  id: string;
  name: string;
  mimeType: string;
  kind: "image" | "text";
  sizeBytes?: number;
  dataBase64?: string;
  textContent?: string;
}

export interface ManagedSidecarRuntimeInfo {
  kind: "jev_router" | "stt";
  nodeId: string;
  name: string;
  enabled: boolean;
  installed?: boolean;
  status:
    | "running"
    | "stopped"
    | "installing"
    | "not_provisioned"
    | "error"
    | "overridden"
    | "disabled";
  endpoint: string;
  port: number;
  modelId: string;
  residency: JevRouterResidency;
  pid: number | null;
  sidecarDir: string;
  progressPct?: number;
  progressLabel?: string;
  lastError?: string;
  startedAt: number | null;
  overriddenByNodeId?: string | null;
}

export interface OnboardingIdentityInfo {
  ownerName: string;
  organizationName: string;
  timezone: string;
}

export interface OnboardingStateInfo {
  completed: boolean;
  identity: OnboardingIdentityInfo;
  environmentMdPath: string;
}

export interface CompleteOnboardingPayload {
  ownerName?: string;
  organizationName?: string;
  timezone?: string;
  selectedLlmEndpoint?: string | null;
  selectedLlmModel?: string | null;
  selectedLlmName?: string | null;
  selectedJevEndpoint?: string | null;
  selectedJevModel?: string | null;
  jevSidecarModelId?: string | null;
  selectedSttEndpoint?: string | null;
  selectedSttModel?: string | null;
  provisionJevSidecar?: boolean;
  provisionSttSidecar?: boolean;
}

export interface SessionEventInfo {
  id: string;
  sessionId: string;
  parentSessionId: string | null;
  parentId: string | null;
  role: "user" | "assistant" | "system" | "tool";
  kind: "message" | "error" | "tool_call" | "tool_result" | "compaction";
  text: string;
  nodeId?: string;
  modelId?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  toolCallId?: string;
  toolName?: string;
  compaction?: CompactionCommitMetadataInfo;
  audioClips?: AudioClipAttachmentInfo[];
  attachments?: PromptAttachmentInfo[];
  isError?: boolean;
  totalTokens?: number;
  userVisible: boolean;
  agentVisible: boolean;
  createdAt: number;
}

export interface AgentHostHardwareSummaryInfo {
  ramTotalGb: number;
  vramTotalGb?: number;
  gpuName?: string;
  recommendedDecisionModelId: string;
}

export interface BootstrapStateInfo {
  homeDir: string;
  config: {
    hostName: string;
    toolApprovalPolicy: ToolApprovalPolicyMode;
    unrestrictedYolo?: boolean;
    cloudConfirmationGate: "once_per_session" | "every_turn" | "auto";
    defaultNodeId: string;
    defaultWorkspaceId: string;
    jevRouterNodeId?: string | null;
    jevRouterModelId?: string | null;
    jevRouterResidency?: JevRouterResidency;
    jevRouterTimeoutMs?: number;
    jevRouterCloudFallbackNodeId?: string | null;
    jevRouterCloudFallbackModelId?: string | null;
    evolveWatcherEnabled?: boolean;
    maxSubagentDepth?: number;
    onboardingCompleted?: boolean;
    sttNodeId?: string | null;
    ttsNodeId?: string | null;
    autoPlayAudio?: boolean;
    preferInBandCompaction?: boolean;
  };
  workspaces: WorkspaceInfo[];
  sessions: SessionInfo[];
  nodes: HardwareNodeInfo[];
  mcpServers?: McpServerSummaryInfo[];
  telemetry?: FleetTelemetryInfo;
  distillationLogCount?: number;
  sidecars?: ManagedSidecarRuntimeInfo[];
  onboarding?: OnboardingStateInfo;
  agentHostHardware?: AgentHostHardwareSummaryInfo;
  evolve?: EvolveStateInfo;
}

export interface JevRouterFailedUpdate {
  sessionUpdate: "jev_router_failed";
  status: "paused";
  pauseId: string;
  reason: string;
  routerNodeId: string;
  routerNodeName: string;
  isTimeout: boolean;
}

export interface FailoverPauseUpdate {
  sessionUpdate: "failover_pause_required";
  status: "paused";
  pauseId: string;
  reason: string;
  targetNodeId: string;
  targetNodeName: string;
  targetTier: "small" | "medium" | "large";
  alternatives: FailoverAlternativeInfo[];
}

export interface CloudConfirmUpdate {
  sessionUpdate: "cloud_confirmation_required";
  status: "paused";
  pauseId: string;
  nodeId: string;
  nodeName: string;
  modelId: string;
  workspaceId: string;
  gateMode: "once_per_session" | "every_turn" | "auto";
}

export type AcpSessionUpdate =
  | { sessionUpdate: "turn_started"; status: "working"; nodeId: string; modelId: string }
  | { sessionUpdate: "agent_thinking_chunk"; text: string }
  | { sessionUpdate: "agent_message_chunk"; text: string }
  | { sessionUpdate: "tool_call_started"; callId: string; toolName: string; argsPreview: string }
  | { sessionUpdate: "tool_approval_requested"; approval: PendingToolApprovalInfo }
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
  | FailoverPauseUpdate
  | CloudConfirmUpdate
  | JevRouterFailedUpdate
  | {
      sessionUpdate: "jev_route_completed";
      decision: JevRouteDecisionInfo;
      session: SessionInfo;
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
      session: SessionInfo;
    }
  | {
      sessionUpdate: "subagent_updated";
      subagent: SubagentSummaryInfo;
    }
  | {
      sessionUpdate: "compaction_status_updated";
      contextBudget: ContextBudgetInfo;
      session: SessionInfo;
    }
  | {
      sessionUpdate: "context_usage_updated";
      totalTokens: number;
      contextBudget: ContextBudgetInfo;
    }
  | {
      sessionUpdate: "compaction_committed";
      compactionEvent: SessionEventInfo;
      contextBudget: ContextBudgetInfo;
      session: SessionInfo;
    }
  | { sessionUpdate: "steer_queued"; pendingSteerCount: number; text: string }
  | {
      sessionUpdate: "steer_injected";
      userEvent: SessionEventInfo;
      priorAssistantEvent?: SessionEventInfo;
    }
  | { sessionUpdate: "followup_queue_updated"; queuedCount: number; items: string[] }
  | {
      sessionUpdate: "followup_drained";
      status: "working";
      batchedCount: number;
      priorAssistantEvent: SessionEventInfo;
      userEvent: SessionEventInfo;
    }
  | {
      sessionUpdate: "turn_interrupted";
      status: "idle";
      assistantEvent?: SessionEventInfo;
      recoveredToolCallIds: string[];
    }
  | { sessionUpdate: "turn_held"; status: "idle"; reason: string }
  | { sessionUpdate: "turn_completed"; status: "idle"; assistantEvent: SessionEventInfo }
  | { sessionUpdate: "turn_error"; status: "idle"; message: string }
  | { sessionUpdate: "evolve_draft_updated"; draft: EvolveDraftInfo }
  | { sessionUpdate: "evolve_suggestion"; suggestion: EvolveSuggestionInfo };

export type EvolveCaptureKind = "memory" | "skill";

export interface EvolveSplitModuleDraftInfo {
  name: string;
  slug: string;
  description: string;
  tags: string[];
  body: string;
  wordCount: number;
}

export interface EvolveBudgetWarningInfo {
  exceeded: boolean;
  wordCount: number;
  softWarnLimit: number;
  softMaxLimit: number;
  message: string;
  suggestedSplit: EvolveSplitModuleDraftInfo[];
  suggestedPrunedBody: string;
}

export interface EvolveDraftInfo {
  id: string;
  sessionId: string;
  workspaceId: string;
  childSessionId?: string | null;
  sourceEventId?: string | null;
  suggestionId?: string | null;
  kind: EvolveCaptureKind;
  skillUsed:
    | "ZivatronMemoryWriter"
    | "ZivatronSkillWriter"
    | "memory-writer"
    | "skill-polisher";
  status: "drafting" | "ready" | "error" | "saved" | "cancelled";
  nodeId: string;
  modelId: string;
  scope: "global" | "workspace";
  action: "create" | "update";
  name: string;
  slug: string;
  description: string;
  tags: string[];
  body: string;
  existingRaw: string | null;
  proposedRaw: string;
  unifiedDiff: string;
  wordCount: number;
  wordBudgetStatus: "ok" | "approaching" | "over_budget";
  budgetWarning?: EvolveBudgetWarningInfo | null;
  sanitizedSecretCount: number;
  sanitizedSecretNotes: string[];
  secretWarningMatches: string[];
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface EvolveSuggestionInfo {
  id: string;
  sessionId: string;
  sessionTitle: string;
  workspaceId: string;
  turnEventId?: string | null;
  suggestedKind: EvolveCaptureKind;
  reason: string;
  source: "jev_router" | "heuristic";
  dismissed: boolean;
  capturedAt?: number | null;
  createdAt: number;
}

export interface CatalogEvolutionRecordInfo {
  id: string;
  sessionId: string | null;
  workspaceId: string | null;
  kind: "memory" | "skill";
  name: string;
  slug: string;
  scope: "global" | "workspace";
  action: "create" | "update" | "split" | "prune";
  filePath: string;
  wordCount: number;
  summary: string;
  createdAt: number;
}

export interface EvolveStateInfo {
  suggestions: EvolveSuggestionInfo[];
  activeDrafts: EvolveDraftInfo[];
  evolutions: CatalogEvolutionRecordInfo[];
}

export interface SaveEvolveDraftPayload {
  draftId: string;
  scope: "global" | "workspace";
  kind?: EvolveCaptureKind;
  name: string;
  description: string;
  tags?: string[];
  body: string;
  confirmSecretWarning?: boolean;
  splitModules?: Array<{
    name: string;
    description: string;
    tags?: string[];
    body: string;
  }>;
  actionOverride?: "create" | "update" | "split" | "prune";
}

export interface AcpNotificationEnvelope {
  sessionId: string;
  update: AcpSessionUpdate;
}

export interface CatalogItemInfo {
  kind: "skill" | "memory";
  name: string;
  slug: string;
  description: string;
  tags: string[];
  body: string;
  raw: string;
  scope: "global" | "workspace";
  workspaceId?: string;
  filePath: string;
  wordCount: number;
  tokenEstimate: number;
  wordBudgetStatus: "ok" | "approaching" | "over_budget";
  overridesGlobal: boolean;
  overriddenByWorkspace: boolean;
  scripts?: string[];
  references?: string[];
}

export interface CatalogSnapshotInfo {
  skills: CatalogItemInfo[];
  memories: CatalogItemInfo[];
  allSkills: CatalogItemInfo[];
  allMemories: CatalogItemInfo[];
  operatingModes: string[];
}

export interface SaveCatalogItemPayload {
  kind: "skill" | "memory";
  scope: "global" | "workspace";
  workspaceId?: string;
  slug?: string;
  name: string;
  description: string;
  tags?: string[];
  body: string;
  layout?: "file" | "folder";
  confirmSecretWarning?: boolean;
}

export interface FtsSearchHitInfo {
  eventId: string;
  sessionId: string;
  sessionTitle: string;
  workspaceId: string;
  role: string;
  snippet: string;
  text: string;
  createdAt: number;
}

export type CronVerificationState =
  | "pending_test_fire"
  | "verified_active"
  | "paused"
  | "flagged_drift";

export type CronScheduleMode = "hourly" | "daily" | "days_of_week" | "raw";
export type CronLoadoutMode = "pinned" | "auto_seed";
export type CronRunTrigger = "scheduled" | "manual_run_now" | "test_fire";
export type CronRunStatus =
  | "running"
  | "completed"
  | "failed"
  | "flagged_drift"
  | "test_fire_pending_lock"
  | "test_fire_completed"
  | "cancelled";

export interface CronApprovedFingerprintInfo {
  toolName: string;
  pattern: string;
  argsPreview?: string;
  approvedAt: number;
}

export interface CronJobInfo {
  id: string;
  name: string;
  scheduleMode: CronScheduleMode;
  cronExpression: string;
  scheduleSummary: string;
  workspaceId: string;
  loadoutMode: CronLoadoutMode;
  nodeId: string | null;
  modelId: string | null;
  fallbackNodeId: string | null;
  fallbackModelId: string | null;
  operatingMode: string;
  orderedSkills: string[];
  activeMemories: string[];
  activeMcpServers: string[];
  includeEnvironmentMd: boolean;
  prompt: string;
  state: CronVerificationState;
  lockedAllowlist: CronApprovedFingerprintInfo[];
  verifiedAt: number | null;
  lastRunAt: number | null;
  nextRunAt: number | null;
  lastRunStatus: CronRunStatus | null;
  lastRunSessionId: string | null;
  lastDriftReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CronRunInfo {
  id: string;
  cronId: string;
  cronName: string;
  sessionId: string;
  trigger: CronRunTrigger;
  status: CronRunStatus;
  driftDetected: boolean;
  driftReason: string | null;
  pendingApprovalId: string | null;
  approvedFingerprints: CronApprovedFingerprintInfo[];
  startedAt: number;
  completedAt: number | null;
  summary: string | null;
}

export interface CreateCronPayload {
  name: string;
  scheduleMode?: CronScheduleMode;
  cronExpression: string;
  workspaceId?: string;
  loadoutMode?: CronLoadoutMode;
  nodeId?: string | null;
  modelId?: string | null;
  fallbackNodeId?: string | null;
  fallbackModelId?: string | null;
  operatingMode?: string;
  orderedSkills?: string[];
  activeMemories?: string[];
  activeMcpServers?: string[];
  includeEnvironmentMd?: boolean;
  prompt: string;
}

export interface UpdateCronPayload extends Partial<CreateCronPayload> {
  id: string;
}

export interface ZivatronAcpClient {
  initialize(): Promise<{
    protocolVersion: number;
    agentInfo: { name: string; version: string };
    state: BootstrapStateInfo;
  }>;
  createWorkspace(name: string, localOnly?: boolean): Promise<{
    workspace: WorkspaceInfo;
    workspaces: WorkspaceInfo[];
  }>;
  updateWorkspace(input: { id: string; localOnly?: boolean }): Promise<{
    workspace: WorkspaceInfo;
    workspaces: WorkspaceInfo[];
    telemetry: FleetTelemetryInfo;
  }>;
  updateConfig(patch: {
    cloudConfirmationGate?: "once_per_session" | "every_turn" | "auto";
    toolApprovalPolicy?: "safe" | "balanced" | "yolo";
    defaultNodeId?: string;
    defaultWorkspaceId?: string;
    jevRouterNodeId?: string | null;
    jevRouterModelId?: string | null;
    jevRouterResidency?: JevRouterResidency;
    jevRouterTimeoutMs?: number;
    jevRouterCloudFallbackNodeId?: string | null;
    jevRouterCloudFallbackModelId?: string | null;
    evolveWatcherEnabled?: boolean;
    maxSubagentDepth?: number;
    onboardingCompleted?: boolean;
    sttNodeId?: string | null;
    ttsNodeId?: string | null;
    autoPlayAudio?: boolean;
    preferInBandCompaction?: boolean;
  }): Promise<{
    config: BootstrapStateInfo["config"];
    sidecars?: ManagedSidecarRuntimeInfo[];
    nodes?: HardwareNodeInfo[];
    telemetry?: FleetTelemetryInfo;
  }>;
  completeOnboarding(input: CompleteOnboardingPayload): Promise<{
    onboarding: OnboardingStateInfo;
    state: BootstrapStateInfo;
    nodes: HardwareNodeInfo[];
    sidecars: ManagedSidecarRuntimeInfo[];
    config: BootstrapStateInfo["config"];
    telemetry: FleetTelemetryInfo;
  }>;
  listSidecars(): Promise<{
    sidecars: ManagedSidecarRuntimeInfo[];
    nodes: HardwareNodeInfo[];
    telemetry: FleetTelemetryInfo;
  }>;
  provisionSidecar(
    kind: "jev_router" | "stt",
    config?: Record<string, unknown>
  ): Promise<{
    sidecar: ManagedSidecarRuntimeInfo;
    sidecars: ManagedSidecarRuntimeInfo[];
    nodes: HardwareNodeInfo[];
    telemetry: FleetTelemetryInfo;
    config: BootstrapStateInfo["config"];
  }>;
  installSidecar(
    kind: "jev_router" | "stt",
    config?: Record<string, unknown>
  ): Promise<{
    sidecar: ManagedSidecarRuntimeInfo;
    sidecars: ManagedSidecarRuntimeInfo[];
    nodes: HardwareNodeInfo[];
    telemetry: FleetTelemetryInfo;
    config: BootstrapStateInfo["config"];
  }>;
  uninstallSidecar(kind: "jev_router" | "stt"): Promise<{
    sidecar: ManagedSidecarRuntimeInfo;
    sidecars: ManagedSidecarRuntimeInfo[];
    nodes: HardwareNodeInfo[];
    telemetry: FleetTelemetryInfo;
    config: BootstrapStateInfo["config"];
  }>;
  restartSidecar(kind: "jev_router" | "stt"): Promise<{
    sidecar: ManagedSidecarRuntimeInfo;
    sidecars: ManagedSidecarRuntimeInfo[];
    nodes: HardwareNodeInfo[];
    telemetry: FleetTelemetryInfo;
  }>;
  stopSidecar(kind: "jev_router" | "stt"): Promise<{
    sidecar: ManagedSidecarRuntimeInfo;
    sidecars: ManagedSidecarRuntimeInfo[];
    nodes: HardwareNodeInfo[];
    telemetry: FleetTelemetryInfo;
  }>;
  transcribeAudio(input: {
    audioBase64: string;
    mimeType?: string;
    filename?: string;
    language?: string;
    nodeId?: string;
    workspaceId?: string;
    sessionId?: string;
    confirmCloud?: boolean;
  }): Promise<{ text: string; nodeId: string; modelId: string }>;
  upsertNode(node: Partial<HardwareNodeInfo>): Promise<{
    node: HardwareNodeInfo;
    nodes: HardwareNodeInfo[];
    telemetry: FleetTelemetryInfo;
  }>;
  deleteNode(nodeId: string): Promise<{
    deleted: boolean;
    nodes: HardwareNodeInfo[];
    telemetry: FleetTelemetryInfo;
  }>;
  probePorts(input?: {
    hosts?: string[];
    ports?: number[];
    timeoutMs?: number;
  }): Promise<{ discovered: DiscoveredEndpointInfo[] }>;
  detectNodeEndpoint(endpoint: string, apiKey?: string): Promise<EndpointDetectInfo>;
  runRigPreflight(input?: {
    nodeIds?: string[];
    timeoutMs?: number;
  }): Promise<{ report: RigPreflightReportInfo }>;
  pollFleetModels(): Promise<{
    telemetry: FleetTelemetryInfo;
    nodes: HardwareNodeInfo[];
  }>;
  resolveTurnPause(input: {
    pauseId: string;
    action:
      | "wait_retry"
      | "approve_alternative"
      | "hold"
      | "approve_cloud"
      | "deny_cloud"
      | "retry_router"
      | "manual_seed";
    alternativeNodeId?: string;
    alternativeModelId?: string;
    manualSeed?: ManualSeedPinsInfo;
  }): Promise<{ resolved: boolean }>;
  createSession(input: {
    workspaceId?: string;
    title?: string;
    nodeId?: string;
    modelId?: string;
    operatingMode?: string;
    activeSkills?: string[];
    activeMemories?: string[];
    activeMcpServers?: string[];
    seedMode?: SeedMode;
    manualSeed?: ManualSeedPinsInfo;
    clientContext?: Record<string, unknown> | string;
  }): Promise<{ sessionId: string; session: SessionInfo }>;
  loadSession(sessionId: string): Promise<{
    session: SessionInfo;
    events: SessionEventInfo[];
    allEvents: SessionEventInfo[];
    subagents?: SubagentSummaryInfo[];
  }>;
  listSubagents(parentSessionId: string): Promise<{
    subagents: SubagentSummaryInfo[];
  }>;
  branchSession(
    sessionId: string,
    targetEventId: string | null
  ): Promise<{
    session: SessionInfo;
    events: SessionEventInfo[];
    allEvents: SessionEventInfo[];
    subagents?: SubagentSummaryInfo[];
  }>;
  promptSession(input: {
    sessionId: string;
    text: string;
    attachments?: PromptAttachmentInfo[];
    parentId?: string | null;
    nodeId?: string;
    modelId?: string;
    seedMode?: SeedMode;
    manualSeed?: ManualSeedPinsInfo;
    clientContext?: Record<string, unknown> | string;
  }): Promise<{
    stopReason: string;
    session: SessionInfo;
    userEvent: SessionEventInfo;
    assistantEvent?: SessionEventInfo;
  }>;
  steerSession(input: {
    sessionId: string;
    text: string;
  }): Promise<{
    accepted: boolean;
    pendingSteerCount: number;
  }>;
  queueFollowUp(input: {
    sessionId: string;
    text: string;
  }): Promise<{
    accepted: boolean;
    queuedCount: number;
    items: string[];
  }>;
  interruptSession(sessionId: string): Promise<{ interrupted: boolean }>;
  cancelSession(sessionId: string): Promise<{ interrupted: boolean }>;
  compactSession(
    sessionId: string,
    instructions?: string
  ): Promise<{
    compactionEvent: SessionEventInfo;
    contextBudget: ContextBudgetInfo;
    session: SessionInfo;
  }>;
  updateSessionLoadout(input: {
    sessionId: string;
    kind: "skill" | "memory" | "mcp";
    name: string;
    action: "enable" | "drop_compact" | "drop_force" | "cancel_drop";
  }): Promise<{ session: SessionInfo }>;
  listMcpServers(): Promise<{ servers: McpServerSummaryInfo[] }>;
  upsertMcpServer(server: UpsertMcpServerPayload): Promise<{
    server: McpServerSummaryInfo;
    servers: McpServerSummaryInfo[];
  }>;
  toggleMcpTemplate(templateId: string, enabled: boolean): Promise<{
    server: McpServerSummaryInfo;
    servers: McpServerSummaryInfo[];
  }>;
  deleteMcpServer(serverId: string): Promise<{
    deleted: boolean;
    servers: McpServerSummaryInfo[];
  }>;
  exchangeMcpOAuth(input: {
    serverId: string;
    grantType?: "authorization_code" | "client_credentials" | "refresh_token";
    code?: string;
    redirectUri?: string;
    clientId?: string;
    clientSecret?: string;
    tokenUrl?: string;
    scopes?: string[];
  }): Promise<{
    server: McpServerSummaryInfo;
    servers: McpServerSummaryInfo[];
    expiresAt?: number;
  }>;
  listRouterDistillationLogs(limit?: number): Promise<{
    totalCount: number;
    entries: Array<{
      id: string;
      sessionId: string | null;
      eventType: string;
      seedMode: SeedMode;
      workspaceId: string;
      latencyMs: number | null;
      createdAt: number;
      decision: Record<string, unknown>;
    }>;
  }>;
  exportRouterDistillationJsonl(filename?: string): Promise<{
    filePath: string;
    entryCount: number;
    jsonl: string;
  }>;
  approveToolCall(
    approvalId: string,
    decision: ToolApprovalDecision
  ): Promise<{ approval: PendingToolApprovalInfo; decision: ToolApprovalDecision }>;
  updateToolPolicy(input: {
    toolApprovalPolicy?: ToolApprovalPolicyMode | null;
    unrestrictedYolo?: boolean | null;
    workspaceId?: string;
  }): Promise<{ state: BootstrapStateInfo }>;
  listCatalog(workspaceId?: string): Promise<CatalogSnapshotInfo>;
  saveCatalogItem(input: SaveCatalogItemPayload): Promise<{
    item: CatalogItemInfo;
    catalog: CatalogSnapshotInfo;
  }>;
  searchFts(input: {
    query: string;
    workspaceId?: string;
    limit?: number;
  }): Promise<{ results: FtsSearchHitInfo[] }>;
  listCrons(): Promise<{ crons: CronJobInfo[]; runs: CronRunInfo[] }>;
  createCron(input: CreateCronPayload): Promise<{ cron: CronJobInfo; crons: CronJobInfo[] }>;
  updateCron(input: UpdateCronPayload): Promise<{ cron: CronJobInfo; crons: CronJobInfo[] }>;
  deleteCron(cronId: string): Promise<{ deleted: boolean; crons: CronJobInfo[]; runs: CronRunInfo[] }>;
  pauseCron(cronId: string): Promise<{ cron: CronJobInfo; crons: CronJobInfo[] }>;
  resumeCron(cronId: string): Promise<{ cron: CronJobInfo; crons: CronJobInfo[] }>;
  testFireCron(cronId: string): Promise<{
    cron: CronJobInfo;
    run: CronRunInfo;
    session: SessionInfo;
    approvedFingerprints: CronApprovedFingerprintInfo[];
  }>;
  lockCron(cronId: string, runId: string): Promise<{
    cron: CronJobInfo;
    crons: CronJobInfo[];
    runs: CronRunInfo[];
  }>;
  runCronNow(cronId: string): Promise<{
    cron: CronJobInfo;
    run: CronRunInfo;
    session: SessionInfo;
  }>;
  getEvolveState(): Promise<EvolveStateInfo>;
  startEvolveCapture(input: {
    sessionId: string;
    kind: EvolveCaptureKind;
    scope?: "global" | "workspace";
    sourceEventId?: string;
    targetName?: string;
    suggestionId?: string;
    hint?: string;
  }): Promise<{ draft: EvolveDraftInfo }>;
  getEvolveDraft(draftId: string): Promise<{ draft: EvolveDraftInfo }>;
  previewEvolveDraft(input: {
    draftId: string;
    scope: "global" | "workspace";
    kind?: EvolveCaptureKind;
    name: string;
    description: string;
    tags?: string[];
    body: string;
  }): Promise<{ draft: EvolveDraftInfo }>;
  saveEvolveDraft(input: SaveEvolveDraftPayload): Promise<{
    draft: EvolveDraftInfo;
    savedItems: CatalogItemInfo[];
    catalog: CatalogSnapshotInfo;
    evolutions: CatalogEvolutionRecordInfo[];
    suggestions: EvolveSuggestionInfo[];
  }>;
  cancelEvolveDraft(draftId: string): Promise<{ cancelled: boolean; draftId: string }>;
  dismissEvolveSuggestion(suggestionId: string): Promise<{ suggestions: EvolveSuggestionInfo[] }>;
  listCatalogEvolutions(limit?: number): Promise<{ evolutions: CatalogEvolutionRecordInfo[] }>;
  onEvolveUpdate(listener: (evolve: EvolveStateInfo) => void): () => void;
  onSessionUpdate(listener: (notification: AcpNotificationEnvelope) => void): () => void;
  onTelemetryUpdate(listener: (telemetry: FleetTelemetryInfo) => void): () => void;
  onCronsUpdate(listener: (payload: { crons: CronJobInfo[]; runs: CronRunInfo[] }) => void): () => void;
  onSidecarsUpdate(
    listener: (payload: {
      sidecars: ManagedSidecarRuntimeInfo[];
      nodes: HardwareNodeInfo[];
      telemetry: FleetTelemetryInfo;
    }) => void
  ): () => void;
  close(): void;
}

export function resolveDefaultAcpWsUrl(): string {
  if (typeof window === "undefined") return "ws://127.0.0.1:4310/acp";
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/acp`;
}

export function createWebSocketAcpClient(options: {
  wsUrl: string;
  token: string;
}): ZivatronAcpClient {
  const separator = options.wsUrl.includes("?") ? "&" : "?";
  const authenticatedUrl = `${options.wsUrl}${separator}token=${encodeURIComponent(options.token)}`;

  let ws: WebSocket | null = null;
  let connectPromise: Promise<WebSocket> | null = null;
  let reqSeq = 0;

  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (reason: Error) => void }
  >();
  const updateListeners = new Set<(notification: AcpNotificationEnvelope) => void>();
  const telemetryListeners = new Set<(telemetry: FleetTelemetryInfo) => void>();
  const cronsListeners = new Set<(payload: { crons: CronJobInfo[]; runs: CronRunInfo[] }) => void>();
  const sidecarsListeners = new Set<
    (payload: {
      sidecars: ManagedSidecarRuntimeInfo[];
      nodes: HardwareNodeInfo[];
      telemetry: FleetTelemetryInfo;
    }) => void
  >();
  const evolveListeners = new Set<(evolve: EvolveStateInfo) => void>();

  function ensureConnected(): Promise<WebSocket> {
    if (ws && ws.readyState === 1) {
      return Promise.resolve(ws);
    }
    if (connectPromise) return connectPromise;

    connectPromise = new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(authenticatedUrl);
      let opened = false;

      const handleOpen = () => {
        opened = true;
        ws = socket;
        resolve(socket);
      };

      const handleMessage = (ev: MessageEvent | { data: unknown }) => {
        const rawText =
          typeof ev.data === "string"
            ? ev.data
            : ev.data instanceof ArrayBuffer
              ? new TextDecoder().decode(ev.data)
              : String(ev.data);
        let parsed: {
          id?: string;
          result?: unknown;
          error?: { code?: number; message?: string; data?: unknown };
          method?: string;
          params?: Record<string, unknown>;
        };
        try {
          parsed = JSON.parse(rawText);
        } catch {
          return;
        }

        if (parsed.method === "session/update" && parsed.params) {
          for (const listener of updateListeners) {
            listener(parsed.params as unknown as AcpNotificationEnvelope);
          }
          return;
        }

        if (parsed.method === "_zivatron/telemetry" && parsed.params?.telemetry) {
          for (const listener of telemetryListeners) {
            listener(parsed.params.telemetry as FleetTelemetryInfo);
          }
          return;
        }

        if (parsed.method === "_zivatron/crons/updated" && parsed.params) {
          for (const listener of cronsListeners) {
            listener(parsed.params as unknown as { crons: CronJobInfo[]; runs: CronRunInfo[] });
          }
          return;
        }

        if (parsed.method === "_zivatron/sidecars/updated" && parsed.params) {
          for (const listener of sidecarsListeners) {
            listener(
              parsed.params as unknown as {
                sidecars: ManagedSidecarRuntimeInfo[];
                nodes: HardwareNodeInfo[];
                telemetry: FleetTelemetryInfo;
              }
            );
          }
          return;
        }

        if (parsed.method === "_zivatron/evolve/updated" && parsed.params?.evolve) {
          for (const listener of evolveListeners) {
            listener(parsed.params.evolve as EvolveStateInfo);
          }
          return;
        }

        if (parsed.id && pending.has(parsed.id)) {
          const entry = pending.get(parsed.id)!;
          pending.delete(parsed.id);
          if (parsed.error) {
            const err = Object.assign(new Error(parsed.error.message ?? "ACP RPC error"), {
              code: parsed.error.code,
              data: parsed.error.data
            });
            entry.reject(err);
          } else {
            entry.resolve(parsed.result);
          }
        }
      };

      const handleCloseOrError = () => {
        connectPromise = null;
        ws = null;
        if (!opened) {
          reject(new Error("Failed to authenticate or connect to Agent Host ACP WebSocket"));
          return;
        }
        for (const [, entry] of pending) {
          entry.reject(new Error("ACP WebSocket connection closed"));
        }
        pending.clear();
      };

      socket.addEventListener("open", handleOpen);
      socket.addEventListener("message", handleMessage as EventListener);
      socket.addEventListener("error", handleCloseOrError);
      socket.addEventListener("close", handleCloseOrError);
    });

    return connectPromise;
  }

  async function callRpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const socket = await ensureConnected();
    reqSeq += 1;
    const id = `rpc-${reqSeq}`;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject
      });
      socket.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params
        })
      );
    });
  }

  return {
    initialize() {
      return callRpc("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "zivatron-web", version: "0.1.0" }
      });
    },
    createWorkspace(name, localOnly) {
      return callRpc("_zivatron/workspace/create", { name, localOnly });
    },
    updateWorkspace(input) {
      return callRpc("_zivatron/workspace/update", input);
    },
    updateConfig(patch) {
      return callRpc("_zivatron/config/update", patch);
    },
    completeOnboarding(input) {
      return callRpc("_zivatron/onboarding/complete", input as unknown as Record<string, unknown>);
    },
    listSidecars() {
      return callRpc("_zivatron/sidecars/list", {});
    },
    provisionSidecar(kind, config) {
      return callRpc("_zivatron/sidecars/provision", { kind, ...(config ? { config } : {}) });
    },
    installSidecar(kind, config) {
      return callRpc("_zivatron/sidecars/install", { kind, ...(config ? { config } : {}) });
    },
    uninstallSidecar(kind) {
      return callRpc("_zivatron/sidecars/uninstall", { kind });
    },
    restartSidecar(kind) {
      return callRpc("_zivatron/sidecars/restart", { kind });
    },
    stopSidecar(kind) {
      return callRpc("_zivatron/sidecars/stop", { kind });
    },
    transcribeAudio(input) {
      return callRpc("_zivatron/voice/transcribe", input as unknown as Record<string, unknown>);
    },
    upsertNode(node) {
      return callRpc("_zivatron/nodes/upsert", { node });
    },
    deleteNode(nodeId) {
      return callRpc("_zivatron/nodes/delete", { nodeId });
    },
    probePorts(input) {
      return callRpc("_zivatron/nodes/probe", input ?? {});
    },
    detectNodeEndpoint(endpoint, apiKey) {
      return callRpc("_zivatron/nodes/detect", { endpoint, apiKey });
    },
    runRigPreflight(input) {
      return callRpc("_zivatron/preflight/run", input ?? {});
    },
    pollFleetModels() {
      return callRpc("_zivatron/nodes/poll", {});
    },
    resolveTurnPause(input) {
      return callRpc("_zivatron/turn/resolve", input);
    },
    createSession(input) {
      return callRpc("session/new", input);
    },
    loadSession(sessionId) {
      return callRpc("session/load", { sessionId });
    },
    listSubagents(parentSessionId) {
      return callRpc("_zivatron/subagents/list", { parentSessionId });
    },
    branchSession(sessionId, targetEventId) {
      return callRpc("_zivatron/session/branch", { sessionId, targetEventId });
    },
    promptSession(input) {
      return callRpc("session/prompt", input);
    },
    steerSession(input) {
      return callRpc("_zivatron/turn/steer", input);
    },
    queueFollowUp(input) {
      return callRpc("_zivatron/turn/followup", input);
    },
    interruptSession(sessionId) {
      return callRpc("_zivatron/turn/interrupt", { sessionId });
    },
    cancelSession(sessionId) {
      return callRpc("session/cancel", { sessionId });
    },
    compactSession(sessionId, instructions) {
      return callRpc("_zivatron/session/compact", {
        sessionId,
        ...(instructions ? { instructions } : {})
      });
    },
    updateSessionLoadout(input) {
      return callRpc("_zivatron/session/loadout", input);
    },
    listMcpServers() {
      return callRpc("_zivatron/mcp/list", {});
    },
    upsertMcpServer(server) {
      return callRpc("_zivatron/mcp/upsert", { server });
    },
    toggleMcpTemplate(templateId, enabled) {
      return callRpc("_zivatron/mcp/template/toggle", { templateId, enabled });
    },
    deleteMcpServer(serverId) {
      return callRpc("_zivatron/mcp/delete", { serverId });
    },
    exchangeMcpOAuth(input) {
      return callRpc("_zivatron/mcp/oauth/exchange", input as unknown as Record<string, unknown>);
    },
    listRouterDistillationLogs(limit) {
      return callRpc("_zivatron/router/logs", limit !== undefined ? { limit } : {});
    },
    exportRouterDistillationJsonl(filename) {
      return callRpc("_zivatron/router/export", filename ? { filename } : {});
    },
    approveToolCall(approvalId, decision) {
      return callRpc("_zivatron/tool/approve", { approvalId, decision });
    },
    updateToolPolicy(input) {
      return callRpc("_zivatron/policy/update", input);
    },
    listCatalog(workspaceId) {
      return callRpc("_zivatron/catalog/list", workspaceId ? { workspaceId } : {});
    },
    saveCatalogItem(input) {
      return callRpc("_zivatron/catalog/save", input as unknown as Record<string, unknown>);
    },
    searchFts(input) {
      return callRpc("_zivatron/search/fts", input as unknown as Record<string, unknown>);
    },
    listCrons() {
      return callRpc("_zivatron/crons/list", {});
    },
    createCron(input) {
      return callRpc("_zivatron/crons/create", input as unknown as Record<string, unknown>);
    },
    updateCron(input) {
      return callRpc("_zivatron/crons/update", input as unknown as Record<string, unknown>);
    },
    deleteCron(cronId) {
      return callRpc("_zivatron/crons/delete", { cronId });
    },
    pauseCron(cronId) {
      return callRpc("_zivatron/crons/pause", { cronId });
    },
    resumeCron(cronId) {
      return callRpc("_zivatron/crons/resume", { cronId });
    },
    testFireCron(cronId) {
      return callRpc("_zivatron/crons/test_fire", { cronId });
    },
    lockCron(cronId, runId) {
      return callRpc("_zivatron/crons/lock", { cronId, runId });
    },
    runCronNow(cronId) {
      return callRpc("_zivatron/crons/run_now", { cronId });
    },
    getEvolveState() {
      return callRpc("_zivatron/evolve/state", {});
    },
    startEvolveCapture(input) {
      return callRpc("_zivatron/evolve/capture", input as unknown as Record<string, unknown>);
    },
    getEvolveDraft(draftId) {
      return callRpc("_zivatron/evolve/draft/get", { draftId });
    },
    previewEvolveDraft(input) {
      return callRpc("_zivatron/evolve/draft/preview", input as unknown as Record<string, unknown>);
    },
    saveEvolveDraft(input) {
      return callRpc("_zivatron/evolve/draft/save", input as unknown as Record<string, unknown>);
    },
    cancelEvolveDraft(draftId) {
      return callRpc("_zivatron/evolve/draft/cancel", { draftId });
    },
    dismissEvolveSuggestion(suggestionId) {
      return callRpc("_zivatron/evolve/suggestion/dismiss", { suggestionId });
    },
    listCatalogEvolutions(limit) {
      return callRpc("_zivatron/evolve/evolutions", limit !== undefined ? { limit } : {});
    },
    onEvolveUpdate(listener) {
      evolveListeners.add(listener);
      return () => {
        evolveListeners.delete(listener);
      };
    },
    onSessionUpdate(listener) {
      updateListeners.add(listener);
      return () => {
        updateListeners.delete(listener);
      };
    },
    onTelemetryUpdate(listener) {
      telemetryListeners.add(listener);
      return () => {
        telemetryListeners.delete(listener);
      };
    },
    onCronsUpdate(listener) {
      cronsListeners.add(listener);
      return () => {
        cronsListeners.delete(listener);
      };
    },
    onSidecarsUpdate(listener) {
      sidecarsListeners.add(listener);
      return () => {
        sidecarsListeners.delete(listener);
      };
    },
    close() {
      updateListeners.clear();
      telemetryListeners.clear();
      cronsListeners.clear();
      sidecarsListeners.clear();
      evolveListeners.clear();
      if (ws) {
        ws.close();
        ws = null;
      }
      connectPromise = null;
    }
  };
}
