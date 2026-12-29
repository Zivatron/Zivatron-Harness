export const PRE_COMPACT_THRESHOLD_PCT = 65;
export const SNAP_COMPACT_THRESHOLD_PCT = 80;

export type CompactionStatus = "warm" | "pre_compacting" | "compacted";

export type CompactionStatusLabel =
  | "Warm"
  | "Pre-compacting 0%→65%…"
  | "Compacted";

export type CompactionStrategy =
  | "compaction_subagent"
  | "active_model_in_band"
  | "deterministic_static";

export interface ContextBudgetSnapshot {
  usedTokens: number;
  contextWindow: number;
  usagePct: number;
  preCompactThresholdPct: number;
  snapThresholdPct: number;
  status: CompactionStatus;
  statusLabel: CompactionStatusLabel;
  precomputedReady: boolean;
  compactionCount: number;
  lastStrategy: CompactionStrategy | null;
  lastCompactionNodeId: string | null;
  lastCompactionModelId: string | null;
  lastCompactedAt: number | null;
}

export interface CompactionCommitMetadata {
  strategy: CompactionStrategy;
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
  droppedMcpServers: string[];
  prunedMcpServers?: string[];
  summary: string;
}

export interface CompactionSummaryDraft {
  strategy: CompactionStrategy;
  compactionNodeId?: string;
  compactionModelId?: string;
  workerNodeId?: string;
  workerNodeName?: string;
  workerModelId?: string;
  compactionChildSessionId?: string;
  rawSummary: string;
  readFiles: string[];
  modifiedFiles: string[];
  explicitDropSkills: string[];
  explicitKeepSkills: string[];
  explicitDropMemories: string[];
  explicitKeepMemories: string[];
}

export interface StagedPrecomputedCompaction {
  cutoffEventId: string;
  prefixEventIds: string[];
  draft: CompactionSummaryDraft;
  initialDroppingSkills?: string[];
  initialDroppingMemories?: string[];
  initialDroppingMcpServers?: string[];
  createdAt: number;
}

export interface PersistedSessionCompactionState {
  compactionCount: number;
  lastCompactedAt: number | null;
  lastStrategy: CompactionStrategy | null;
  lastCompactionNodeId: string | null;
  lastCompactionModelId: string | null;
  lastCompactionEventId: string | null;
  lastCompactedLeafEventId: string | null;
  stagedPrecomputation: StagedPrecomputedCompaction | null;
  cancelledDropSkills?: string[];
  cancelledDropMemories?: string[];
  cancelledDropMcpServers?: string[];
}

export const DEFAULT_PERSISTED_COMPACTION_STATE: PersistedSessionCompactionState = {
  compactionCount: 0,
  lastCompactedAt: null,
  lastStrategy: null,
  lastCompactionNodeId: null,
  lastCompactionModelId: null,
  lastCompactionEventId: null,
  lastCompactedLeafEventId: null,
  stagedPrecomputation: null
};
