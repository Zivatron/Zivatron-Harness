import type {
  CompactionCommitMetadata,
  CompactionStatus,
  CompactionStatusLabel,
  CompactionStrategy,
  ContextBudgetSnapshot
} from "./compaction/types.js";
import type {
  ClientContextHint,
  JevDistillationExportResult,
  JevDistillationLogEntry,
  JevRouteDecision,
  JevRouterResidency,
  ManualSeedPins,
  SeedMode,
  TaskComplexity
} from "./router/types.js";
import type {
  ManagedSidecarConfig,
  ManagedSidecarRuntimeStatus,
  SidecarKind
} from "./sidecars/types.js";
import type { OnboardingState } from "./sidecars/onboarding.js";

export class TurnInterruptedError extends Error {
  constructor(message = "Turn interrupted") {
    super(message);
    this.name = "TurnInterruptedError";
  }
}

export type TurnPauseAction =
  | "wait_retry"
  | "approve_alternative"
  | "hold"
  | "approve_cloud"
  | "deny_cloud"
  | "retry_router"
  | "manual_seed";

export interface TurnPauseResolution {
  pauseId: string;
  action: TurnPauseAction;
  alternativeNodeId?: string;
  alternativeModelId?: string;
  manualSeed?: ManualSeedPins;
}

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

export type ToolApprovalPolicyMode = "safe" | "balanced" | "yolo";

export type ToolApprovalDecision =
  | "allow_once"
  | "allow_session"
  | "allow_workspace"
  | "deny";

export interface PendingToolApproval {
  id: string;
  sessionId: string;
  workspaceId: string;
  toolName: string;
  argsPreview: string;
  reason: string;
  policy: ToolApprovalPolicyMode;
  createdAt: number;
}

export interface WorkspaceToolAllowlistEntry {
  id: string;
  workspaceId: string;
  toolName: string;
  pattern: string;
  createdAt: number;
}

export interface HardwareNodeConfig {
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
  apiKeyEnv?: string;
}

export interface AgentHostConfig {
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
  managedSidecars?: Partial<Record<SidecarKind, ManagedSidecarConfig>>;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  path: string;
  localOnly: boolean;
  hasAgentsMd: boolean;
  toolApprovalPolicy?: ToolApprovalPolicyMode | null;
  unrestrictedYolo?: boolean | null;
}

export interface SessionSummary {
  id: string;
  workspaceId: string;
  title: string;
  nodeId: string;
  modelId: string;
  operatingMode: string;
  seedMode: SeedMode;
  complexity: TaskComplexity | null;
  activeSkills: string[];
  activeMemories: string[];
  activeMcpServers: string[];
  droppingSkills: string[];
  droppingMemories: string[];
  droppingMcpServers: string[];
  kvResetFlagged: boolean;
  hasFrozenPrefix?: boolean;
  routeTrace?: JevRouteDecision | null;
  manualSeed?: ManualSeedPins | null;
  clientContext?: ClientContextHint | null;
  parentSessionId?: string | null;
  subagentDepth?: number;
  contextBudget?: ContextBudgetSnapshot;
  leafEventId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RecordedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AudioClipAttachment {
  id: string;
  clipId: string;
  filename: string;
  fileName: string;
  url?: string;
  mimeType: string;
  text: string;
  nodeId: string;
  modelId: string;
  voice?: string;
}

export interface PromptAttachment {
  id: string;
  name: string;
  mimeType: string;
  kind: "image" | "text";
  sizeBytes?: number;
  dataBase64?: string;
  textContent?: string;
}

export interface SessionEventRecord {
  id: string;
  sessionId: string;
  parentSessionId: string | null;
  parentId: string | null;
  role: "user" | "assistant" | "system" | "tool";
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
  userVisible: boolean;
  agentVisible: boolean;
  createdAt: number;
}

export interface AgentHostHardwareInfo {
  ramTotalGb: number;
  vramTotalGb?: number;
  gpuName?: string;
  recommendedDecisionModelId: string;
}

export interface BootstrapState {
  homeDir: string;
  config: AgentHostConfig;
  workspaces: WorkspaceSummary[];
  sessions: SessionSummary[];
  nodes: HardwareNodeConfig[];
  mcpServers?: import("./mcp/types.js").McpServerSummary[];
  telemetry?: import("./fleet/types.js").FleetTelemetrySnapshot;
  distillationLogCount?: number;
  sidecars?: ManagedSidecarRuntimeStatus[];
  onboarding?: OnboardingState;
  agentHostHardware?: AgentHostHardwareInfo;
  evolve?: import("./evolve/types.js").EvolveStateSnapshot;
}

export type {
  ClientContextHint,
  CompactionCommitMetadata,
  CompactionStatus,
  CompactionStatusLabel,
  CompactionStrategy,
  ContextBudgetSnapshot,
  JevDistillationExportResult,
  JevDistillationLogEntry,
  JevRouteDecision,
  JevRouterResidency,
  ManualSeedPins,
  SeedMode,
  TaskComplexity
};
