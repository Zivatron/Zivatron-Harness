import { estimateTokens } from "../catalog/frontmatter.js";
import type { ClockAdapter, FetchAdapter, FleetTelemetrySnapshot } from "../fleet/types.js";
import type {
  AgentHostConfig,
  HardwareNodeConfig,
  SessionEventRecord,
  SessionSummary,
  WorkspaceSummary
} from "../types.js";
import {
  executeCompactionLadder,
  formatCommittedCompactionText
} from "./compaction-summarizer.js";
import { extractFileLedgersFromEvents } from "./file-ledger.js";
import {
  DEFAULT_PERSISTED_COMPACTION_STATE,
  PRE_COMPACT_THRESHOLD_PCT,
  SNAP_COMPACT_THRESHOLD_PCT,
  type CompactionCommitMetadata,
  type CompactionStatus,
  type CompactionStatusLabel,
  type CompactionSummaryDraft,
  type ContextBudgetSnapshot,
  type PersistedSessionCompactionState,
  type StagedPrecomputedCompaction
} from "./types.js";

function estimateSingleEventTokens(ev: SessionEventRecord): number {
  let chars = ev.text.length + 16;
  if (Array.isArray(ev.toolCalls)) {
    for (const tc of ev.toolCalls) {
      chars += tc.name.length + JSON.stringify(tc.arguments ?? {}).length + 20;
    }
  }
  if (Array.isArray(ev.attachments)) {
    for (const att of ev.attachments) {
      if (att.kind === "text" && att.textContent) {
        chars += att.textContent.length + 32;
      } else if (att.kind === "image") {
        chars += 1024;
      }
    }
  }
  return Math.max(4, Math.ceil(chars / 4));
}

export function computeEffectiveUsedTokens(params: {
  systemPrompt: string | null;
  agentVisibleLineage: SessionEventRecord[];
  lastCompactionEventId: string | null;
  lastCompactedLeafEventId?: string | null;
}): number {
  if (params.agentVisibleLineage.length === 0) {
    return 0;
  }

  const sysTokens = params.systemPrompt ? estimateTokens(params.systemPrompt) : 120;
  const deterministicTotal =
    sysTokens +
    params.agentVisibleLineage.reduce((sum, ev) => sum + estimateSingleEventTokens(ev), 0);

  // Locate the index strictly after the leaf that was active when the latest compaction committed,
  // because verbatim-tail events preserved across compaction carry pre-compaction totalTokens!
  let searchStartIdx = 0;
  if (params.lastCompactedLeafEventId) {
    const leafIdx = params.agentVisibleLineage.findIndex(
      (e) => e.id === params.lastCompactedLeafEventId
    );
    if (leafIdx >= 0) {
      searchStartIdx = leafIdx + 1;
    }
  }
  if (searchStartIdx === 0 && params.lastCompactionEventId) {
    const compIdx = params.agentVisibleLineage.findIndex(
      (e) => e.id === params.lastCompactionEventId
    );
    if (compIdx >= 0) {
      searchStartIdx = compIdx + 1;
    }
  }

  let latestReportedIdx = -1;
  let latestReportedTokens = 0;
  for (let i = params.agentVisibleLineage.length - 1; i >= searchStartIdx; i--) {
    const t = params.agentVisibleLineage[i].totalTokens;
    if (typeof t === "number" && Number.isFinite(t) && t > 0) {
      latestReportedIdx = i;
      latestReportedTokens = t;
      break;
    }
  }

  if (latestReportedIdx === -1) {
    return deterministicTotal;
  }

  let trailingDeltaTokens = 0;
  for (let j = latestReportedIdx + 1; j < params.agentVisibleLineage.length; j++) {
    trailingDeltaTokens += estimateSingleEventTokens(params.agentVisibleLineage[j]);
  }

  return Math.max(deterministicTotal, latestReportedTokens + trailingDeltaTokens);
}

/**
 * Groups agent-visible events into atomic turn units so we never split an assistant `tool_call`
 * from its following `tool_result` event(s), and keeps user -> tool* -> assistant turns coherent.
 */
function groupIntoSafeCompactionUnits(events: SessionEventRecord[]): SessionEventRecord[][] {
  const units: SessionEventRecord[][] = [];
  let current: SessionEventRecord[] = [];
  const openToolCalls = new Set<string>();

  for (const ev of events) {
    if (ev.kind === "compaction") {
      if (current.length > 0 && openToolCalls.size === 0) {
        units.push(current);
        current = [];
      }
      units.push([ev]);
      continue;
    }

    if (
      ev.role === "user" &&
      ev.kind === "message" &&
      ev.userVisible &&
      current.length > 0 &&
      openToolCalls.size === 0
    ) {
      units.push(current);
      current = [ev];
      continue;
    }

    current.push(ev);
    if (ev.kind === "tool_call" && Array.isArray(ev.toolCalls)) {
      for (const tc of ev.toolCalls) {
        openToolCalls.add(tc.id);
      }
    } else if (ev.kind === "tool_result" && ev.toolCallId) {
      openToolCalls.delete(ev.toolCallId);
    }
  }

  if (current.length > 0) {
    units.push(current);
  }
  return units;
}

/**
 * Chooses which prefix events to compact when running synchronous compaction (either >80% spike without
 * an existing 65% snapshot, or manual `/compact` below 65%).
 */
function selectSynchronousPrefixCutoff(
  agentVisibleLineage: SessionEventRecord[],
  mode: "spike" | "manual"
): { prefixEvents: SessionEventRecord[]; cutoffEventId: string } | null {
  const nonCompaction = agentVisibleLineage.filter((e) => e.kind !== "compaction");
  if (nonCompaction.length === 0) {
    return null;
  }

  const units = groupIntoSafeCompactionUnits(agentVisibleLineage);
  if (units.length === 0) return null;

  if (mode === "manual") {
    // Explicit manual `/compact` when <65% compacts all completed conversation history up to the current leaf
    const cutoff = agentVisibleLineage[agentVisibleLineage.length - 1];
    return {
      prefixEvents: agentVisibleLineage,
      cutoffEventId: cutoff.id
    };
  }

  // Spike mode (>80% without prior 65% snapshot):
  // If >= 2 turn units exist, preserve the most recent turn unit as verbatim tail and compact all older units!
  // If only 1 giant turn unit exists, compact that single unit (unless it is ONLY a single pending user prompt with 0 replies yet).
  if (units.length >= 2) {
    const prefixUnits = units.slice(0, units.length - 1);
    const prefixEvents = prefixUnits.flat();
    const cutoff = prefixEvents[prefixEvents.length - 1];
    return {
      prefixEvents,
      cutoffEventId: cutoff.id
    };
  }

  const singleUnit = units[0];
  const hasAssistantOrToolReply = singleUnit.some(
    (e) => e.role === "assistant" || e.role === "tool"
  );
  if (!hasAssistantOrToolReply) {
    // Brand-new first user message before Turn 1 inference — nothing prior to compact yet
    return null;
  }
  const cutoff = singleUnit[singleUnit.length - 1];
  return {
    prefixEvents: singleUnit,
    cutoffEventId: cutoff.id
  };
}

export interface SessionCompactionSnapshotRow {
  id: string;
  workspaceId: string;
  nodeId: string;
  modelId: string;
  operatingMode: string;
  activeSkills: string[];
  activeMemories: string[];
  activeMcpServers: string[];
  droppingSkills: string[];
  droppingMemories: string[];
  droppingMcpServers: string[];
  systemPromptSnapshot: string | null;
  leafEventId: string | null;
  persistedCompaction: PersistedSessionCompactionState;
}

export interface CommitCompactionDbInput {
  sessionId: string;
  cutoffEventId: string;
  prefixEventIds: string[];
  formattedText: string;
  metadata: CompactionCommitMetadata;
  keptSkills: string[];
  keptMemories: string[];
  keptMcpServers: string[];
  droppedNames: string[];
  nextCompactionState: PersistedSessionCompactionState;
}

export interface CompactionCoordinatorDeps {
  clock: ClockAdapter;
  fetchImpl?: FetchAdapter;
  redact: (text: string) => string;
  readConfig: () => AgentHostConfig;
  readNodes: () => HardwareNodeConfig[];
  getTelemetrySnapshot?: () => FleetTelemetrySnapshot;
  inspectWorkspace: (workspaceId: string) => WorkspaceSummary;
  getWorkspacePath: (workspaceId: string) => string;
  selectResidentModel: (node: HardwareNodeConfig, nodes: HardwareNodeConfig[]) => string;
  acquireNodeSlot: (nodeId: string, signal?: AbortSignal) => Promise<() => void>;
  confirmCloudAccess?: (params: {
    sessionId: string;
    workspace: WorkspaceSummary;
    config: AgentHostConfig;
    node: HardwareNodeConfig;
    modelId: string;
    signal?: AbortSignal;
  }) => Promise<"approved" | "denied" | "interrupted">;
  runInBandProviderCompaction?: (params: {
    sessionId: string;
    node: HardwareNodeConfig;
    modelId: string;
    systemPrompt: string;
    prefixEvents: SessionEventRecord[];
    compactionInstruction: string;
    signal?: AbortSignal;
  }) => Promise<string>;
  readSessionSnapshot: (sessionId: string) => SessionCompactionSnapshotRow;
  getSessionSummary: (sessionId: string) => SessionSummary;
  getOrFreezeSystemPrompt: (sessionId: string) => string;
  getActiveBranchLineage: (sessionId: string, leafEventId?: string | null) => SessionEventRecord[];
  savePersistedCompactionState: (
    sessionId: string,
    state: PersistedSessionCompactionState
  ) => void;
  recordCompactionChildSession: (params: {
    parentSessionId: string;
    workspaceId: string;
    nodeId: string;
    modelId: string;
    promptText: string;
    responseText: string;
  }) => string;
  commitCompactionInDb: (input: CommitCompactionDbInput) => SessionEventRecord;
  emitCompactionStatusUpdate: (
    sessionId: string,
    contextBudget: ContextBudgetSnapshot,
    session: SessionSummary
  ) => void;
  emitCompactionCommitted: (
    sessionId: string,
    compactionEvent: SessionEventRecord,
    contextBudget: ContextBudgetSnapshot,
    session: SessionSummary
  ) => void;
}

export function normalizeCompactionCatalogKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

export function partitionKeptAndDropped(params: {
  activeItems: string[];
  droppingItems: string[];
  explicitKeep?: string[];
  explicitDrop?: string[];
  cancelledDropOverrides?: string[];
}): { kept: string[]; dropped: string[] } {
  const currentlyDroppingKeys = new Set(
    params.droppingItems.map(normalizeCompactionCatalogKey)
  );
  const cancelledKeys = new Set(
    (params.cancelledDropOverrides ?? []).map(normalizeCompactionCatalogKey)
  );
  const explicitKeepKeys = new Set(
    (params.explicitKeep ?? []).map(normalizeCompactionCatalogKey)
  );
  const explicitDropKeys = new Set(
    (params.explicitDrop ?? []).map(normalizeCompactionCatalogKey)
  );

  const kept: string[] = [];
  const dropped: string[] = [];

  for (const item of params.activeItems) {
    const key = normalizeCompactionCatalogKey(item);
    if (currentlyDroppingKeys.has(key)) {
      dropped.push(item);
    } else if (cancelledKeys.has(key)) {
      kept.push(item);
    } else if (explicitKeepKeys.has(key)) {
      kept.push(item);
    } else if (explicitDropKeys.has(key)) {
      dropped.push(item);
    } else {
      kept.push(item);
    }
  }

  for (const ditem of params.droppingItems) {
    const dkey = normalizeCompactionCatalogKey(ditem);
    if (!dropped.some((x) => normalizeCompactionCatalogKey(x) === dkey)) {
      dropped.push(ditem);
    }
  }

  return { kept, dropped };
}

export interface CompactionCoordinator {
  getContextBudget(
    sessionId: string,
    overrideRow?: SessionCompactionSnapshotRow,
    liveReportedTokens?: number
  ): ContextBudgetSnapshot;
  checkBeforeInference(params: {
    sessionId: string;
    leafEventId: string | null;
    activeNode: HardwareNodeConfig;
    activeModelId: string;
    signal?: AbortSignal;
  }): Promise<{ committed: boolean; compactionEvent?: SessionEventRecord }>;
  checkAfterTurn(params: {
    sessionId: string;
    leafEventId: string | null;
    activeNode: HardwareNodeConfig;
    activeModelId: string;
    signal?: AbortSignal;
  }): Promise<{
    committed: boolean;
    spawnedPrecompaction: boolean;
    compactionEvent?: SessionEventRecord;
  }>;
  compactNow(params: {
    sessionId: string;
    customInstructions?: string;
    signal?: AbortSignal;
  }): Promise<{
    compactionEvent: SessionEventRecord;
    contextBudget: ContextBudgetSnapshot;
    session: SessionSummary;
  }>;
  invalidateForBranch(sessionId: string, newLeafEventId: string | null): void;
  recordLoadoutOverride(
    sessionId: string,
    kind: "skill" | "memory" | "mcp",
    canonicalName: string,
    action: "enable" | "drop_compact" | "drop_force" | "cancel_drop"
  ): void;
  close(): void;
}

interface InFlightPrecompactionJob {
  cutoffEventId: string;
  prefixEventIds: string[];
  abortController: AbortController;
  promise: Promise<StagedPrecomputedCompaction | null>;
}

export function createCompactionCoordinator(
  deps: CompactionCoordinatorDeps
): CompactionCoordinator {
  const inFlightJobs = new Map<string, InFlightPrecompactionJob>();
  let isClosed = false;

  function resolveStatusLabel(status: CompactionStatus): CompactionStatusLabel {
    if (status === "pre_compacting") return "Pre-compacting 0%→65%…";
    if (status === "compacted") return "Compacted";
    return "Warm";
  }

  function isStagedCutoffValid(
    agentVisibleLineage: SessionEventRecord[],
    cutoffEventId: string
  ): boolean {
    return agentVisibleLineage.some((e) => e.id === cutoffEventId);
  }

  function getContextBudget(
    sessionId: string,
    overrideRow?: SessionCompactionSnapshotRow,
    liveReportedTokens?: number
  ): ContextBudgetSnapshot {
    const snap = overrideRow ?? deps.readSessionSnapshot(sessionId);
    const nodes = deps.readNodes();
    const activeNode =
      nodes.find((n) => n.id === snap.nodeId) ??
      nodes.find((n) => n.capabilities.includes("llm")) ??
      nodes[0];
    const contextWindow = activeNode?.contextWindow || 131072;

    const lineage = deps.getActiveBranchLineage(sessionId, snap.leafEventId);
    const agentVisibleLineage = lineage.filter((e) => e.agentVisible);
    const persisted = snap.persistedCompaction ?? DEFAULT_PERSISTED_COMPACTION_STATE;

    const computedTokens = computeEffectiveUsedTokens({
      systemPrompt: snap.systemPromptSnapshot,
      agentVisibleLineage,
      lastCompactionEventId: persisted.lastCompactionEventId,
      lastCompactedLeafEventId: persisted.lastCompactedLeafEventId
    });
    const usedTokens =
      typeof liveReportedTokens === "number" &&
      Number.isFinite(liveReportedTokens) &&
      liveReportedTokens > 0
        ? Math.max(computedTokens, Math.round(liveReportedTokens))
        : computedTokens;
    const rawPct = contextWindow > 0 ? (usedTokens / contextWindow) * 100 : 0;
    const usagePct = Math.round(rawPct * 10) / 10;

    const inFlight = inFlightJobs.get(sessionId);
    const hasValidStaged = Boolean(
      persisted.stagedPrecomputation &&
        isStagedCutoffValid(
          agentVisibleLineage,
          persisted.stagedPrecomputation.cutoffEventId
        )
    );

    const status: CompactionStatus = inFlight
      ? "pre_compacting"
      : persisted.compactionCount > 0
        ? "compacted"
        : "warm";

    return {
      usedTokens,
      contextWindow,
      usagePct,
      preCompactThresholdPct: PRE_COMPACT_THRESHOLD_PCT,
      snapThresholdPct: SNAP_COMPACT_THRESHOLD_PCT,
      status,
      statusLabel: resolveStatusLabel(status),
      precomputedReady: !inFlight && hasValidStaged,
      compactionCount: persisted.compactionCount,
      lastStrategy: persisted.lastStrategy,
      lastCompactionNodeId: persisted.lastCompactionNodeId,
      lastCompactionModelId: persisted.lastCompactionModelId,
      lastCompactedAt: persisted.lastCompactedAt
    };
  }

  function resolvePrunedLoadoutDecisions(params: {
    snap: SessionCompactionSnapshotRow;
    draft: CompactionSummaryDraft;
    staged?: StagedPrecomputedCompaction | null;
  }): {
    keptSkills: string[];
    droppedSkills: string[];
    keptMemories: string[];
    droppedMemories: string[];
    keptMcpServers: string[];
    droppedMcpServers: string[];
    allDroppedNames: string[];
  } {
    const persisted = params.snap.persistedCompaction ?? DEFAULT_PERSISTED_COMPACTION_STATE;
    const currentDroppingSkillKeys = new Set(
      params.snap.droppingSkills.map(normalizeCompactionCatalogKey)
    );
    const currentDroppingMemoryKeys = new Set(
      params.snap.droppingMemories.map(normalizeCompactionCatalogKey)
    );
    const currentDroppingMcpKeys = new Set(
      params.snap.droppingMcpServers.map(normalizeCompactionCatalogKey)
    );

    const inferredCancelledSkills = (params.staged?.initialDroppingSkills ?? []).filter(
      (s) => !currentDroppingSkillKeys.has(normalizeCompactionCatalogKey(s))
    );
    const inferredCancelledMemories = (params.staged?.initialDroppingMemories ?? []).filter(
      (m) => !currentDroppingMemoryKeys.has(normalizeCompactionCatalogKey(m))
    );
    const inferredCancelledMcps = (params.staged?.initialDroppingMcpServers ?? []).filter(
      (m) => !currentDroppingMcpKeys.has(normalizeCompactionCatalogKey(m))
    );

    const skillsPart = partitionKeptAndDropped({
      activeItems: params.snap.activeSkills,
      droppingItems: params.snap.droppingSkills,
      explicitKeep: params.draft.explicitKeepSkills,
      explicitDrop: params.draft.explicitDropSkills,
      cancelledDropOverrides: [
        ...(persisted.cancelledDropSkills ?? []),
        ...inferredCancelledSkills
      ]
    });

    const memoriesPart = partitionKeptAndDropped({
      activeItems: params.snap.activeMemories,
      droppingItems: params.snap.droppingMemories,
      explicitKeep: params.draft.explicitKeepMemories,
      explicitDrop: params.draft.explicitDropMemories,
      cancelledDropOverrides: [
        ...(persisted.cancelledDropMemories ?? []),
        ...inferredCancelledMemories
      ]
    });

    const mcpsPart = partitionKeptAndDropped({
      activeItems: params.snap.activeMcpServers,
      droppingItems: params.snap.droppingMcpServers,
      cancelledDropOverrides: [
        ...(persisted.cancelledDropMcpServers ?? []),
        ...inferredCancelledMcps
      ]
    });

    return {
      keptSkills: skillsPart.kept,
      droppedSkills: skillsPart.dropped,
      keptMemories: memoriesPart.kept,
      droppedMemories: memoriesPart.dropped,
      keptMcpServers: mcpsPart.kept,
      droppedMcpServers: mcpsPart.dropped,
      allDroppedNames: [
        ...skillsPart.dropped,
        ...memoriesPart.dropped,
        ...mcpsPart.dropped
      ]
    };
  }

  function commitStagedOrDraftCompaction(params: {
    sessionId: string;
    leafEventId: string | null;
    cutoffEventId: string;
    draft: CompactionSummaryDraft;
    staged?: StagedPrecomputedCompaction | null;
  }): {
    compactionEvent: SessionEventRecord;
    contextBudget: ContextBudgetSnapshot;
    session: SessionSummary;
  } {
    const snap = deps.readSessionSnapshot(params.sessionId);
    const fullLineage = deps.getActiveBranchLineage(params.sessionId, params.leafEventId);
    const cutoffFullIdx = fullLineage.findIndex((e) => e.id === params.cutoffEventId);
    if (cutoffFullIdx === -1) {
      throw new Error(
        `Compaction cutoff event ${params.cutoffEventId} is not on the active branch of session ${params.sessionId}`
      );
    }

    const prefixFullEvents = fullLineage.slice(0, cutoffFullIdx + 1);
    const tailFullEvents = fullLineage.slice(cutoffFullIdx + 1);
    const tailAgentVisibleEvents = tailFullEvents.filter((e) => e.agentVisible);
    const prefixAgentVisibleEvents = prefixFullEvents.filter((e) => e.agentVisible);

    // Re-extract deterministic file ledgers across the exact committed prefix so nothing is missed
    const wsPath = deps.getWorkspacePath(snap.workspaceId);
    const exactLedgers = extractFileLedgersFromEvents(prefixAgentVisibleEvents, wsPath);
    const mergedReadFiles = Array.from(
      new Set([...params.draft.readFiles, ...exactLedgers.readFiles])
    ).sort((a, b) => a.localeCompare(b));
    const mergedModifiedFiles = Array.from(
      new Set([...params.draft.modifiedFiles, ...exactLedgers.modifiedFiles])
    ).sort((a, b) => a.localeCompare(b));

    const loadoutDecisions = resolvePrunedLoadoutDecisions({
      snap,
      draft: params.draft,
      staged: params.staged
    });

    const formattedText = deps.redact(
      formatCommittedCompactionText({
        strategy: params.draft.strategy,
        rawSummary: params.draft.rawSummary,
        readFiles: mergedReadFiles,
        modifiedFiles: mergedModifiedFiles,
        prunedNames: loadoutDecisions.allDroppedNames
      })
    );

    const resolvedWorkerNodeId =
      params.draft.workerNodeId ?? params.draft.compactionNodeId;
    const resolvedWorkerModelId =
      params.draft.workerModelId ?? params.draft.compactionModelId;
    const resolvedWorkerNodeName =
      params.draft.workerNodeName ??
      (resolvedWorkerNodeId
        ? deps.readNodes().find((n) => n.id === resolvedWorkerNodeId)?.name ??
          resolvedWorkerNodeId
        : undefined);

    const metadata: CompactionCommitMetadata = {
      strategy: params.draft.strategy,
      ...(params.draft.compactionNodeId
        ? { compactionNodeId: params.draft.compactionNodeId }
        : {}),
      ...(params.draft.compactionModelId
        ? { compactionModelId: params.draft.compactionModelId }
        : {}),
      ...(resolvedWorkerNodeId ? { workerNodeId: resolvedWorkerNodeId } : {}),
      ...(resolvedWorkerNodeName ? { workerNodeName: resolvedWorkerNodeName } : {}),
      ...(resolvedWorkerModelId ? { workerModelId: resolvedWorkerModelId } : {}),
      ...(params.draft.compactionChildSessionId
        ? { compactionChildSessionId: params.draft.compactionChildSessionId }
        : {}),
      compactedEventCount: prefixAgentVisibleEvents.length,
      preservedTailEventCount: tailAgentVisibleEvents.length,
      preservedTailEventIds: tailAgentVisibleEvents.map((e) => e.id),
      readFiles: mergedReadFiles,
      modifiedFiles: mergedModifiedFiles,
      keptSkills: loadoutDecisions.keptSkills,
      droppedSkills: loadoutDecisions.droppedSkills,
      prunedSkills: loadoutDecisions.droppedSkills,
      keptMemories: loadoutDecisions.keptMemories,
      droppedMemories: loadoutDecisions.droppedMemories,
      prunedMemories: loadoutDecisions.droppedMemories,
      keptMcpServers: loadoutDecisions.keptMcpServers,
      droppedMcpServers: loadoutDecisions.droppedMcpServers,
      prunedMcpServers: loadoutDecisions.droppedMcpServers,
      summary: params.draft.rawSummary
    };

    const now = deps.clock.now();
    const prelimNextState: PersistedSessionCompactionState = {
      compactionCount: (snap.persistedCompaction?.compactionCount ?? 0) + 1,
      lastCompactedAt: now,
      lastStrategy: params.draft.strategy,
      lastCompactionNodeId: params.draft.compactionNodeId ?? null,
      lastCompactionModelId: params.draft.compactionModelId ?? null,
      lastCompactionEventId: null,
      lastCompactedLeafEventId: null,
      stagedPrecomputation: null,
      cancelledDropSkills: [],
      cancelledDropMemories: [],
      cancelledDropMcpServers: []
    };

    const compactionEvent = deps.commitCompactionInDb({
      sessionId: params.sessionId,
      cutoffEventId: params.cutoffEventId,
      prefixEventIds: prefixFullEvents.map((e) => e.id),
      formattedText,
      metadata,
      keptSkills: loadoutDecisions.keptSkills,
      keptMemories: loadoutDecisions.keptMemories,
      keptMcpServers: loadoutDecisions.keptMcpServers,
      droppedNames: loadoutDecisions.allDroppedNames,
      nextCompactionState: prelimNextState
    });

    const updatedSession = deps.getSessionSummary(params.sessionId);
    const updatedBudget =
      updatedSession.contextBudget ?? getContextBudget(params.sessionId);

    deps.emitCompactionCommitted(
      params.sessionId,
      compactionEvent,
      updatedBudget,
      updatedSession
    );
    deps.emitCompactionStatusUpdate(params.sessionId, updatedBudget, updatedSession);

    return {
      compactionEvent,
      contextBudget: updatedBudget,
      session: updatedSession
    };
  }

  function spawnBackgroundPrecompaction(params: {
    sessionId: string;
    activeNode: HardwareNodeConfig;
    activeModelId: string;
    cutoffEventId: string;
    prefixEvents: SessionEventRecord[];
  }): void {
    if (isClosed || inFlightJobs.has(params.sessionId)) {
      return;
    }

    const abortController = new AbortController();
    const prefixEventIds = params.prefixEvents.map((e) => e.id);

    const jobPromise = (async (): Promise<StagedPrecomputedCompaction | null> => {
      try {
        const snap = deps.readSessionSnapshot(params.sessionId);
        const cfg = deps.readConfig();
        const nodes = deps.readNodes();
        const workspace = deps.inspectWorkspace(snap.workspaceId);
        const workspacePath = deps.getWorkspacePath(snap.workspaceId);
        const systemPrompt = deps.getOrFreezeSystemPrompt(params.sessionId);

        const draft = await executeCompactionLadder({
          parentSessionId: params.sessionId,
          workspace,
          workspacePath,
          config: cfg,
          nodes,
          telemetry: deps.getTelemetrySnapshot?.(),
          activeNode: params.activeNode,
          activeModelId: params.activeModelId,
          systemPrompt,
          prefixEvents: params.prefixEvents,
          activeSkills: snap.activeSkills,
          droppingSkills: snap.droppingSkills,
          activeMemories: snap.activeMemories,
          droppingMemories: snap.droppingMemories,
          signal: abortController.signal,
          fetchImpl: deps.fetchImpl,
          redact: deps.redact,
          selectResidentModel: deps.selectResidentModel,
          acquireNodeSlot: deps.acquireNodeSlot,
          confirmCloudAccess: deps.confirmCloudAccess,
          runInBandProviderCompaction: deps.runInBandProviderCompaction,
          recordCompactionChildSession: deps.recordCompactionChildSession
        });

        if (isClosed || abortController.signal.aborted) {
          return null;
        }

        const latestSnap = deps.readSessionSnapshot(params.sessionId);
        const latestAgentLineage = deps
          .getActiveBranchLineage(params.sessionId, latestSnap.leafEventId)
          .filter((e) => e.agentVisible);
        if (!isStagedCutoffValid(latestAgentLineage, params.cutoffEventId)) {
          return null;
        }

        const staged: StagedPrecomputedCompaction = {
          cutoffEventId: params.cutoffEventId,
          prefixEventIds,
          draft,
          initialDroppingSkills: [...snap.droppingSkills],
          initialDroppingMemories: [...snap.droppingMemories],
          initialDroppingMcpServers: [...snap.droppingMcpServers],
          createdAt: deps.clock.now()
        };

        deps.savePersistedCompactionState(params.sessionId, {
          ...(latestSnap.persistedCompaction ?? DEFAULT_PERSISTED_COMPACTION_STATE),
          stagedPrecomputation: staged
        });

        return staged;
      } catch {
        return null;
      } finally {
        if (inFlightJobs.get(params.sessionId)?.abortController === abortController) {
          inFlightJobs.delete(params.sessionId);
        }
        if (!isClosed && !abortController.signal.aborted) {
          try {
            const refreshedSession = deps.getSessionSummary(params.sessionId);
            const refreshedBudget =
              refreshedSession.contextBudget ?? getContextBudget(params.sessionId);
            deps.emitCompactionStatusUpdate(
              params.sessionId,
              refreshedBudget,
              refreshedSession
            );
          } catch {
            // ignore if session closed/deleted
          }
        }
      }
    })();

    inFlightJobs.set(params.sessionId, {
      cutoffEventId: params.cutoffEventId,
      prefixEventIds,
      abortController,
      promise: jobPromise
    });

    const liveSession = deps.getSessionSummary(params.sessionId);
    const liveBudget = liveSession.contextBudget ?? getContextBudget(params.sessionId);
    deps.emitCompactionStatusUpdate(params.sessionId, liveBudget, liveSession);
  }

  async function resolveAndCommitAtSnapThreshold(params: {
    sessionId: string;
    leafEventId: string | null;
    activeNode: HardwareNodeConfig;
    activeModelId: string;
    mode: "spike" | "manual";
    customInstructions?: string;
    signal?: AbortSignal;
  }): Promise<{
    committed: boolean;
    compactionEvent?: SessionEventRecord;
    contextBudget?: ContextBudgetSnapshot;
    session?: SessionSummary;
  }> {
    // 1. If a background pre-compaction job is currently in-flight, await it first!
    const existingJob = inFlightJobs.get(params.sessionId);
    if (existingJob) {
      await existingJob.promise;
    }

    const snap = deps.readSessionSnapshot(params.sessionId);
    const agentVisibleLineage = deps
      .getActiveBranchLineage(params.sessionId, params.leafEventId)
      .filter((e) => e.agentVisible);

    // 2. If a valid staged pre-computation is ready, commit it instantaneously!
    const staged = snap.persistedCompaction?.stagedPrecomputation;
    if (
      staged &&
      !params.customInstructions &&
      isStagedCutoffValid(agentVisibleLineage, staged.cutoffEventId)
    ) {
      const committed = commitStagedOrDraftCompaction({
        sessionId: params.sessionId,
        leafEventId: params.leafEventId,
        cutoffEventId: staged.cutoffEventId,
        draft: staged.draft,
        staged
      });
      return {
        committed: true,
        compactionEvent: committed.compactionEvent,
        contextBudget: committed.contextBudget,
        session: committed.session
      };
    }

    // 3. Otherwise, run compaction synchronously through the fallback ladder!
    const selected = selectSynchronousPrefixCutoff(agentVisibleLineage, params.mode);
    if (!selected) {
      return { committed: false };
    }

    const cfg = deps.readConfig();
    const nodes = deps.readNodes();
    const workspace = deps.inspectWorkspace(snap.workspaceId);
    const workspacePath = deps.getWorkspacePath(snap.workspaceId);
    const systemPrompt = deps.getOrFreezeSystemPrompt(params.sessionId);

    const draft = await executeCompactionLadder({
      parentSessionId: params.sessionId,
      workspace,
      workspacePath,
      config: cfg,
      nodes,
      telemetry: deps.getTelemetrySnapshot?.(),
      activeNode: params.activeNode,
      activeModelId: params.activeModelId,
      systemPrompt,
      prefixEvents: selected.prefixEvents,
      activeSkills: snap.activeSkills,
      droppingSkills: snap.droppingSkills,
      activeMemories: snap.activeMemories,
      droppingMemories: snap.droppingMemories,
      customInstructions: params.customInstructions,
      signal: params.signal,
      fetchImpl: deps.fetchImpl,
      redact: deps.redact,
      selectResidentModel: deps.selectResidentModel,
      acquireNodeSlot: deps.acquireNodeSlot,
      confirmCloudAccess: deps.confirmCloudAccess,
      runInBandProviderCompaction: deps.runInBandProviderCompaction,
      recordCompactionChildSession: deps.recordCompactionChildSession
    });

    const committed = commitStagedOrDraftCompaction({
      sessionId: params.sessionId,
      leafEventId: params.leafEventId,
      cutoffEventId: selected.cutoffEventId,
      draft
    });

    return {
      committed: true,
      compactionEvent: committed.compactionEvent,
      contextBudget: committed.contextBudget,
      session: committed.session
    };
  }

  return {
    getContextBudget,

    async checkBeforeInference(params) {
      const snap = deps.readSessionSnapshot(params.sessionId);
      const agentVisibleLineage = deps
        .getActiveBranchLineage(params.sessionId, params.leafEventId)
        .filter((e) => e.agentVisible);
      const contextWindow = params.activeNode.contextWindow || 131072;
      const usedTokens = computeEffectiveUsedTokens({
        systemPrompt: snap.systemPromptSnapshot,
        agentVisibleLineage,
        lastCompactionEventId: snap.persistedCompaction?.lastCompactionEventId ?? null,
        lastCompactedLeafEventId: snap.persistedCompaction?.lastCompactedLeafEventId ?? null
      });
      const usagePct = contextWindow > 0 ? (usedTokens / contextWindow) * 100 : 0;

      if (usagePct < SNAP_COMPACT_THRESHOLD_PCT) {
        return { committed: false };
      }

      const res = await resolveAndCommitAtSnapThreshold({
        sessionId: params.sessionId,
        leafEventId: params.leafEventId,
        activeNode: params.activeNode,
        activeModelId: params.activeModelId,
        mode: "spike",
        signal: params.signal
      });
      return {
        committed: res.committed,
        compactionEvent: res.compactionEvent
      };
    },

    async checkAfterTurn(params) {
      const snap = deps.readSessionSnapshot(params.sessionId);
      const agentVisibleLineage = deps
        .getActiveBranchLineage(params.sessionId, params.leafEventId)
        .filter((e) => e.agentVisible);
      const contextWindow = params.activeNode.contextWindow || 131072;
      const usedTokens = computeEffectiveUsedTokens({
        systemPrompt: snap.systemPromptSnapshot,
        agentVisibleLineage,
        lastCompactionEventId: snap.persistedCompaction?.lastCompactionEventId ?? null,
        lastCompactedLeafEventId: snap.persistedCompaction?.lastCompactedLeafEventId ?? null
      });
      const usagePct = contextWindow > 0 ? (usedTokens / contextWindow) * 100 : 0;

      // Case 1: Crossed >= 80% snap threshold
      if (usagePct >= SNAP_COMPACT_THRESHOLD_PCT) {
        const res = await resolveAndCommitAtSnapThreshold({
          sessionId: params.sessionId,
          leafEventId: params.leafEventId,
          activeNode: params.activeNode,
          activeModelId: params.activeModelId,
          mode: "spike",
          signal: params.signal
        });
        return {
          committed: res.committed,
          spawnedPrecompaction: false,
          compactionEvent: res.compactionEvent
        };
      }

      // Case 2: Crossed >= 65% pre-compaction threshold (and < 80%)
      const cfg = deps.readConfig();
      if (usagePct >= PRE_COMPACT_THRESHOLD_PCT && !cfg.preferInBandCompaction) {
        const existingInFlight = inFlightJobs.has(params.sessionId);
        const existingStaged = snap.persistedCompaction?.stagedPrecomputation;
        const hasValidStaged = Boolean(
          existingStaged &&
            isStagedCutoffValid(agentVisibleLineage, existingStaged.cutoffEventId)
        );

        const nonCompactionEvents = agentVisibleLineage.filter(
          (e) => e.kind !== "compaction"
        );

        if (!existingInFlight && !hasValidStaged && nonCompactionEvents.length > 0) {
          const cutoffEvent = agentVisibleLineage[agentVisibleLineage.length - 1];
          spawnBackgroundPrecompaction({
            sessionId: params.sessionId,
            activeNode: params.activeNode,
            activeModelId: params.activeModelId,
            cutoffEventId: cutoffEvent.id,
            prefixEvents: agentVisibleLineage
          });
          return {
            committed: false,
            spawnedPrecompaction: true
          };
        }
      }

      const refreshedSession = deps.getSessionSummary(params.sessionId);
      const refreshedBudget =
        refreshedSession.contextBudget ?? getContextBudget(params.sessionId);
      deps.emitCompactionStatusUpdate(params.sessionId, refreshedBudget, refreshedSession);
      return {
        committed: false,
        spawnedPrecompaction: false
      };
    },

    async compactNow(params) {
      const snap = deps.readSessionSnapshot(params.sessionId);
      const nodes = deps.readNodes();
      const activeNode =
        nodes.find((n) => n.id === snap.nodeId) ??
        nodes.find((n) => n.capabilities.includes("llm")) ??
        nodes[0];
      if (!activeNode) {
        throw new Error("No Hardware Node configured for session compaction");
      }
      const activeModelId =
        snap.modelId || deps.selectResidentModel(activeNode, nodes);

      const res = await resolveAndCommitAtSnapThreshold({
        sessionId: params.sessionId,
        leafEventId: snap.leafEventId,
        activeNode,
        activeModelId,
        mode: "manual",
        customInstructions: params.customInstructions,
        signal: params.signal
      });

      if (!res.committed || !res.compactionEvent || !res.contextBudget || !res.session) {
        throw new Error("Session has no conversation turns available to compact yet.");
      }

      return {
        compactionEvent: res.compactionEvent,
        contextBudget: res.contextBudget,
        session: res.session
      };
    },

    invalidateForBranch(sessionId, newLeafEventId) {
      const snap = deps.readSessionSnapshot(sessionId);
      const lineage = deps
        .getActiveBranchLineage(sessionId, newLeafEventId)
        .filter((e) => e.agentVisible);

      const running = inFlightJobs.get(sessionId);
      if (running && !isStagedCutoffValid(lineage, running.cutoffEventId)) {
        running.abortController.abort("session_branched");
        inFlightJobs.delete(sessionId);
      }

      const staged = snap.persistedCompaction?.stagedPrecomputation;
      if (staged && !isStagedCutoffValid(lineage, staged.cutoffEventId)) {
        deps.savePersistedCompactionState(sessionId, {
          ...(snap.persistedCompaction ?? DEFAULT_PERSISTED_COMPACTION_STATE),
          stagedPrecomputation: null
        });
      }
    },

    recordLoadoutOverride(sessionId, kind, canonicalName, action) {
      const snap = deps.readSessionSnapshot(sessionId);
      const persisted = snap.persistedCompaction ?? DEFAULT_PERSISTED_COMPACTION_STATE;
      const key = normalizeCompactionCatalogKey(canonicalName);
      const field =
        kind === "skill"
          ? "cancelledDropSkills"
          : kind === "memory"
            ? "cancelledDropMemories"
            : "cancelledDropMcpServers";
      const existingList = [...(persisted[field] ?? [])];

      if (action === "cancel_drop" || action === "enable") {
        if (!existingList.some((x) => normalizeCompactionCatalogKey(x) === key)) {
          existingList.push(canonicalName);
        }
      } else {
        // drop_compact / drop_force removes any prior keep/cancel_drop override
        const filtered = existingList.filter(
          (x) => normalizeCompactionCatalogKey(x) !== key
        );
        existingList.length = 0;
        existingList.push(...filtered);
      }

      deps.savePersistedCompactionState(sessionId, {
        ...persisted,
        [field]: existingList
      });
    },

    close() {
      isClosed = true;
      for (const [, job] of inFlightJobs) {
        job.abortController.abort("engine_closed");
      }
      inFlightJobs.clear();
    }
  };
}
