export type SeedMode = "auto" | "manual";

export type TaskComplexity = "small" | "medium" | "large";

export type LoadoutItemStatus = "off" | "on" | "dropping";

export type JevRouterResidency = "always_warm" | "on_demand";

export type ClientContextHint =
  | string
  | {
      device?: "desktop" | "mobile" | string;
      formFactor?: string;
      locale?: string;
      [key: string]: unknown;
    };

export interface ManualSeedPins {
  workspaceId?: string;
  nodeId?: string;
  modelId?: string;
  operatingMode?: string;
  activeSkills?: string[];
  activeMemories?: string[];
  activeMcpServers?: string[];
}

export interface JevRouteDecision {
  workspaceId: string;
  operatingMode: string;
  nodeId: string;
  modelId: string;
  complexity: TaskComplexity;
  activeSkills: string[];
  activeMemories: string[];
  activeMcpServers: string[];
  reason?: string;
  routerNodeId: string;
  routerModelId: string;
  latencyMs: number;
  usedCloudFallback: boolean;
}

export interface JevEscalationDecision {
  escalate: boolean;
  complexity: TaskComplexity;
  nodeId?: string;
  modelId?: string;
  reason?: string;
  routerNodeId: string;
  routerModelId: string;
  latencyMs: number;
}

export interface JevEvolveOpportunityDecision {
  shouldEvolve: boolean;
  kind: "memory" | "skill";
  reason: string;
  routerNodeId: string;
  routerModelId: string;
  latencyMs: number;
}

export type JevDistillationEventType =
  | "auto_seed_route"
  | "auto_seed_error"
  | "manual_seed_bypass"
  | "manual_override"
  | "small_task_escalation"
  | "loadout_toggle";

export interface JevDistillationLogEntry {
  id: string;
  sessionId: string | null;
  eventType: JevDistillationEventType;
  seedMode: SeedMode;
  workspaceId: string;
  clientContext?: ClientContextHint | null;
  manualPins?: ManualSeedPins | null;
  inputSummary?: string | null;
  candidateCatalog?: Record<string, unknown> | null;
  routerNodeId?: string | null;
  routerModelId?: string | null;
  usedCloudFallback: boolean;
  decision: Record<string, unknown>;
  latencyMs: number | null;
  createdAt: number;
}

export interface JevDistillationExportResult {
  filePath: string;
  entryCount: number;
  jsonl: string;
}
