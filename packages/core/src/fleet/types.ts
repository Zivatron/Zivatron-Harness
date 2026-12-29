import type { NodeCapability } from "../types.js";

export interface ClockAdapter {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface DiskStats {
  freeGb: number;
  totalGb: number;
}

export type DiskStatsAdapter = () => DiskStats;

export type FetchAdapter = typeof fetch;

export interface NodeHostMetrics {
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

export interface NodeTelemetryIngestPayload {
  nodeId: string;
  gpuPct?: number;
  vramUsedGb?: number;
  vramTotalGb?: number;
  ramUsedGb?: number;
  ramTotalGb?: number;
  diskFreeGb?: number;
  diskTotalGb?: number;
  tempC?: number;
  powerWatts?: number;
}

export type NodeRuntimeStatus = "online" | "streaming" | "busy" | "offline" | "locked";

export interface NodeLiveTelemetry {
  nodeId: string;
  status: NodeRuntimeStatus;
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
  hostMetrics?: NodeHostMetrics;
}

export interface AgentHostDiskTelemetry {
  freeGb: number;
  totalGb: number;
  usedPct: number;
  lowDiskWarning: boolean;
  warningThresholdGb: number;
}

export interface FleetTelemetrySnapshot {
  timestamp: number;
  fleetStatusLabel: string;
  agentHostDisk: AgentHostDiskTelemetry;
  nodes: NodeLiveTelemetry[];
}

export interface DiscoveredEndpoint {
  host: string;
  port: number;
  endpoint: string;
  loadedModels: string[];
  suggestedName: string;
  capabilities: NodeCapability[];
  detectedContextWindow?: number;
}

export interface EndpointDetectionResult {
  endpoint: string;
  reachable: boolean;
  loadedModels: string[];
  source?: "lmstudio_v0" | "ollama_ps" | "openai_v1";
  detectedCapabilities?: NodeCapability[];
  detectedContextWindow?: number;
  detectedModelFootprintGb?: number;
  error?: string;
}

export interface ProbePortsInput {
  hosts?: string[];
  ports?: number[];
  timeoutMs?: number;
}

export interface FailoverAlternative {
  nodeId: string;
  name: string;
  shortName: string;
  modelId: string;
  tier: "small" | "medium" | "large";
  isCloud: boolean;
  activeSlots: number;
  maxSlots: number;
}

export type FleetPauseAction =
  | "wait_retry"
  | "approve_alternative"
  | "hold"
  | "approve_cloud"
  | "deny_cloud";

export interface FleetPauseResolution {
  pauseId: string;
  action: FleetPauseAction | string;
  alternativeNodeId?: string;
  alternativeModelId?: string;
}
