import crypto from "node:crypto";
import type { Tool as PiTool } from "@earendil-works/pi-ai";
import type { TelemetryMonitor } from "../fleet/telemetry-monitor.js";
import type { ClockAdapter } from "../fleet/types.js";
import { resolveConfiguredRouterNode, type JevRouter } from "../router/jev-router.js";
import type { DistillationStore } from "../router/distillation-store.js";
import type { TaskComplexity } from "../router/types.js";
import type { CronToolExecutionContext } from "../tools/tool-pipeline.js";
import {
  TurnInterruptedError,
  type AgentHostConfig,
  type HardwareNodeConfig,
  type PendingToolApproval,
  type SessionEventRecord,
  type ToolApprovalDecision,
  type WorkspaceSummary
} from "../types.js";
import {
  getSpawnSubagentToolDefinition,
  MAX_CONCISE_SUMMARY_CHARS,
  normalizeMaxSubagentDepth,
  type SpawnSubagentToolArgs,
  type SubagentSummary,
  type SubagentTaskSpec
} from "./types.js";

export interface WorktreeProvisionResult {
  worktreePath: string;
  branchName: string;
}

export interface GitWorktreeIsolator {
  createIsolatedWorktree(params: {
    workspaceId: string;
    workspacePath: string;
    subagentId: string;
  }): Promise<WorktreeProvisionResult>;
}

export interface CreateChildSessionParams {
  childSessionId: string;
  parentSessionId: string;
  rootSessionId: string;
  workspaceId: string;
  title: string;
  nodeId: string;
  modelId: string;
  operatingMode: string;
  complexity: TaskComplexity | null;
  activeSkills: string[];
  activeMemories: string[];
  activeMcpServers: string[];
  depth: number;
  meta: SubagentSummary;
  forkedEvents: SessionEventRecord[];
}

export interface RunChildInferenceInput {
  childSessionId: string;
  parentSessionId: string;
  rootSessionId: string;
  workspaceId: string;
  effectiveWorkspacePath: string;
  node: HardwareNodeConfig;
  modelId: string;
  depth: number;
  taskPrompt: string;
  signal: AbortSignal;
  cronExecution?: CronToolExecutionContext;
  yieldSlotDuringWait?: <T>(fn: () => Promise<T>) => Promise<T>;
  onApprovalRequested?: (approval: PendingToolApproval) => void;
  onApprovalResolved?: (info: {
    approvalId: string;
    decision: ToolApprovalDecision;
    toolName: string;
  }) => void;
  onSubagentUpdate?: (subagent: SubagentSummary) => void;
}

export interface ExecuteSpawnSubagentInput {
  parentSessionId: string;
  rootSessionId: string;
  parentDepth: number;
  parentWorkspace: WorkspaceSummary;
  parentOperatingMode: string;
  parentNodeId: string;
  parentModelId: string;
  toolCallId: string;
  rawArgs: Record<string, unknown>;
  parentSignal: AbortSignal;
  cronExecution?: CronToolExecutionContext;
  getForkableParentEvents: () => SessionEventRecord[];
  onSubagentUpdate?: (subagent: SubagentSummary) => void;
  onApprovalRequested?: (approval: PendingToolApproval) => void;
  onApprovalResolved?: (info: {
    approvalId: string;
    decision: ToolApprovalDecision;
    toolName: string;
  }) => void;
}

export interface SubagentManagerDeps {
  clock: ClockAdapter;
  telemetryMonitor: TelemetryMonitor;
  jevRouter: JevRouter;
  distillationStore: DistillationStore;
  redact: (text: string) => string;
  readConfig: () => AgentHostConfig;
  readNodes: () => HardwareNodeConfig[];
  listWorkspaces: () => WorkspaceSummary[];
  selectResidentModel: (
    node: HardwareNodeConfig,
    nodes: HardwareNodeConfig[],
    requestedModelId?: string
  ) => string;
  confirmCloudAccess: (params: {
    sessionId: string;
    workspace: WorkspaceSummary;
    config: AgentHostConfig;
    node: HardwareNodeConfig;
    modelId: string;
    signal?: AbortSignal;
  }) => Promise<"approved" | "denied" | "interrupted">;
  worktreeIsolator?: GitWorktreeIsolator;
  createChildSessionInDb: (params: CreateChildSessionParams) => void;
  updateChildSubagentMeta: (childSessionId: string, meta: SubagentSummary) => void;
  listPersistedSubagentsForParent: (parentSessionId: string) => SubagentSummary[];
  runChildSessionTurn: (input: RunChildInferenceInput) => Promise<{ finalText: string }>;
  recoverCancelledChildSession: (
    childSessionId: string,
    parentSessionId: string,
    nodeId: string,
    modelId: string,
    reason: string
  ) => void;
  emitBackgroundSessionUpdate?: (rootSessionId: string, subagent: SubagentSummary) => void;
}

export interface SubagentManager {
  getToolDefinition(): PiTool;
  acquireNodeSlot(
    nodeId: string,
    signal?: AbortSignal,
    onQueued?: () => void
  ): Promise<() => void>;
  executeSpawnTool(input: ExecuteSpawnSubagentInput): Promise<{
    text: string;
    isError: boolean;
    subagents: SubagentSummary[];
  }>;
  listSubagentsForParent(parentSessionId: string): SubagentSummary[];
  cancelForParent(parentSessionId: string, reason?: string): void;
  hasActiveBackgroundSubagents(parentSessionId: string): boolean;
  close(): void;
}

function summarizeConcise(rawText: string, childSessionId: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return `(Completed with empty text output; inspect child session ${childSessionId})`;
  }
  if (trimmed.length <= MAX_CONCISE_SUMMARY_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_CONCISE_SUMMARY_CHARS - 1).trimEnd()}… [Full transcript in ${childSessionId}]`;
}

function normalizeTaskSpecs(rawArgs: SpawnSubagentToolArgs): SubagentTaskSpec[] {
  if (Array.isArray(rawArgs.tasks) && rawArgs.tasks.length > 0) {
    return rawArgs.tasks
      .filter((item) => item && typeof item.task === "string" && item.task.trim().length > 0)
      .map((item, idx) => ({
        task: item.task.trim(),
        role:
          typeof item.role === "string" && item.role.trim()
            ? item.role.trim()
            : typeof rawArgs.role === "string" && rawArgs.role.trim() && rawArgs.tasks!.length === 1
              ? rawArgs.role.trim()
              : `Sub-Agent #${idx + 1}`,
        fork: Boolean(item.fork ?? rawArgs.fork),
        worktree: Boolean(
          item.worktree ?? item.isolateWorktree ?? rawArgs.worktree ?? rawArgs.isolateWorktree
        ),
        nodeId:
          typeof item.nodeId === "string" && item.nodeId.trim()
            ? item.nodeId.trim()
            : typeof rawArgs.nodeId === "string" && rawArgs.nodeId.trim()
              ? rawArgs.nodeId.trim()
              : undefined,
        modelId:
          typeof item.modelId === "string" && item.modelId.trim()
            ? item.modelId.trim()
            : typeof rawArgs.modelId === "string" && rawArgs.modelId.trim()
              ? rawArgs.modelId.trim()
              : undefined
      }));
  }

  if (typeof rawArgs.task === "string" && rawArgs.task.trim().length > 0) {
    return [
      {
        task: rawArgs.task.trim(),
        role:
          typeof rawArgs.role === "string" && rawArgs.role.trim()
            ? rawArgs.role.trim()
            : "Sub-Agent Worker",
        fork: Boolean(rawArgs.fork),
        worktree: Boolean(rawArgs.worktree ?? rawArgs.isolateWorktree),
        nodeId:
          typeof rawArgs.nodeId === "string" && rawArgs.nodeId.trim()
            ? rawArgs.nodeId.trim()
            : undefined,
        modelId:
          typeof rawArgs.modelId === "string" && rawArgs.modelId.trim()
            ? rawArgs.modelId.trim()
            : undefined
      }
    ];
  }

  return [];
}

const TIER_PREFERENCE: Record<HardwareNodeConfig["tier"], number> = {
  small: 1,
  medium: 2,
  large: 3
};

export function createSubagentManager(deps: SubagentManagerDeps): SubagentManager {
  // Per-node FIFO queue of waiting slot requests
  const slotWaitQueues = new Map<string, Array<() => void>>();

  // Active child execution controllers tracked by childSessionId, indexed by parentSessionId & rootSessionId
  interface ActiveSubagentEntry {
    summary: SubagentSummary;
    parentSessionId: string;
    rootSessionId: string;
    abortController: AbortController;
    promise: Promise<SubagentSummary>;
  }
  const activeSubagents = new Map<string, ActiveSubagentEntry>();

  function pumpNodeQueue(nodeId: string): void {
    const queue = slotWaitQueues.get(nodeId);
    if (!queue || queue.length === 0) return;

    const nodes = deps.readNodes();
    const node = nodes.find((n) => n.id === nodeId);
    const maxSlots = Math.max(1, node?.maxSlots ?? 1);

    while (queue.length > 0 && deps.telemetryMonitor.getActiveSlots(nodeId) < maxSlots) {
      const wakeNext = queue.shift()!;
      wakeNext();
    }
    if (queue.length === 0) {
      slotWaitQueues.delete(nodeId);
    }
  }

  // Subscribe to TelemetryMonitor so slot releases from main sessions (FailoverDispatcher) immediately wake queued sub-agents!
  const unsubscribeTelemetry = deps.telemetryMonitor.subscribe((snap) => {
    for (const nodeTelem of snap.nodes) {
      if (nodeTelem.activeSlots < nodeTelem.maxSlots && slotWaitQueues.has(nodeTelem.nodeId)) {
        pumpNodeQueue(nodeTelem.nodeId);
      }
    }
  });

  async function acquireNodeSlot(
    nodeId: string,
    signal?: AbortSignal,
    onQueued?: () => void
  ): Promise<() => void> {
    if (signal?.aborted) {
      throw new TurnInterruptedError();
    }

    const tryAcquireImmediately = (): (() => void) | null => {
      const nodes = deps.readNodes();
      const node = nodes.find((n) => n.id === nodeId);
      const maxSlots = Math.max(1, node?.maxSlots ?? 1);
      if (deps.telemetryMonitor.getActiveSlots(nodeId) < maxSlots) {
        deps.telemetryMonitor.recordSlotAcquired(nodeId, nodes);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          deps.telemetryMonitor.recordSlotReleased(nodeId, deps.readNodes());
          pumpNodeQueue(nodeId);
        };
      }
      return null;
    };

    const immediate = tryAcquireImmediately();
    if (immediate) {
      return immediate;
    }

    onQueued?.();

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;

      const attemptWake = () => {
        if (settled) return;
        if (signal?.aborted) {
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(new TurnInterruptedError());
          return;
        }
        const releaseFn = tryAcquireImmediately();
        if (releaseFn) {
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(releaseFn);
        } else {
          // Slot was taken synchronously before us; stay at head of queue
          const q = slotWaitQueues.get(nodeId) ?? [];
          q.unshift(attemptWake);
          slotWaitQueues.set(nodeId, q);
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        const q = slotWaitQueues.get(nodeId);
        if (q) {
          const idx = q.indexOf(attemptWake);
          if (idx >= 0) q.splice(idx, 1);
          if (q.length === 0) slotWaitQueues.delete(nodeId);
        }
        reject(new TurnInterruptedError());
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      const queue = slotWaitQueues.get(nodeId) ?? [];
      queue.push(attemptWake);
      slotWaitQueues.set(nodeId, queue);
    });
  }

  function selectFallbackWorkerNode(params: {
    nodes: HardwareNodeConfig[];
    workspace: WorkspaceSummary;
    requestedNodeId?: string;
    requestedModelId?: string;
    parentNodeId: string;
  }): { node: HardwareNodeConfig; modelId: string; complexity: TaskComplexity } {
    const eligible = params.nodes.filter(
      (n) =>
        n.capabilities.includes("llm") &&
        n.selectableAsPrimary !== false &&
        (!params.workspace.localOnly || !n.isCloud) &&
        !deps.telemetryMonitor.isKnownOffline(n.id)
    );

    if (params.requestedNodeId) {
      const explicit = params.nodes.find((n) => n.id === params.requestedNodeId);
      if (!explicit) {
        throw new Error(`Requested Hardware Node '${params.requestedNodeId}' was not found`);
      }
      if (params.workspace.localOnly && explicit.isCloud) {
        throw new Error(
          `Cloud Hardware Node "${explicit.name}" is blocked in Local-Only Workspace "${params.workspace.id}"`
        );
      }
      const modelId = deps.selectResidentModel(explicit, params.nodes, params.requestedModelId);
      return { node: explicit, modelId, complexity: explicit.tier };
    }

    // Prefer local nodes with available slots, favoring small/medium worker nodes first
    const localEligible = eligible.filter((n) => !n.isCloud);
    const pool = localEligible.length > 0 ? localEligible : eligible;
    if (pool.length === 0) {
      throw new Error(
        `No eligible Hardware Node available for sub-agent in Workspace "${params.workspace.id}"`
      );
    }

    const sorted = [...pool].sort((a, b) => {
      const aFree = deps.telemetryMonitor.getActiveSlots(a.id) < a.maxSlots ? 0 : 1;
      const bFree = deps.telemetryMonitor.getActiveSlots(b.id) < b.maxSlots ? 0 : 1;
      if (aFree !== bFree) return aFree - bFree;
      return TIER_PREFERENCE[a.tier] - TIER_PREFERENCE[b.tier];
    });

    const chosen = sorted[0];
    const modelId = deps.selectResidentModel(chosen, params.nodes, params.requestedModelId);
    return { node: chosen, modelId, complexity: chosen.tier };
  }

  async function routeSubagentPlacement(params: {
    spec: SubagentTaskSpec;
    parentWorkspace: WorkspaceSummary;
    parentOperatingMode: string;
    parentNodeId: string;
    rootSessionId: string;
    childSessionId: string;
    signal: AbortSignal;
  }): Promise<{
    node: HardwareNodeConfig;
    modelId: string;
    operatingMode: string;
    complexity: TaskComplexity;
    activeSkills: string[];
    activeMemories: string[];
    activeMcpServers: string[];
  }> {
    const cfg = deps.readConfig();
    const nodes = deps.readNodes();

    // Validate explicit nodeId pin up front so Local-Only Workspace hard-blocks never fall back silently
    if (params.spec.nodeId) {
      const explicitNode = nodes.find((n) => n.id === params.spec.nodeId);
      if (!explicitNode) {
        throw new Error(`Requested Hardware Node '${params.spec.nodeId}' was not found`);
      }
      if (params.parentWorkspace.localOnly && explicitNode.isCloud) {
        throw new Error(
          `Cloud Hardware Node "${explicitNode.name}" is blocked in Local-Only Workspace "${params.parentWorkspace.id}"`
        );
      }
    }

    // If both nodeId and modelId are explicitly pinned, honor directly (still enforcing Local-Only)
    if (params.spec.nodeId && params.spec.modelId) {
      const fb = selectFallbackWorkerNode({
        nodes,
        workspace: params.parentWorkspace,
        requestedNodeId: params.spec.nodeId,
        requestedModelId: params.spec.modelId,
        parentNodeId: params.parentNodeId
      });
      return {
        node: fb.node,
        modelId: fb.modelId,
        operatingMode: params.parentOperatingMode || "default",
        complexity: fb.complexity,
        activeSkills: [],
        activeMemories: [],
        activeMcpServers: []
      };
    }

    const routerTarget = resolveConfiguredRouterNode(cfg, nodes);
    if (routerTarget.configured) {
      const workspaces = deps.listWorkspaces();
      const telemetry = deps.telemetryMonitor.getSnapshot(nodes, {
        activeWorkspaceLocalOnly: params.parentWorkspace.localOnly
      });
      const manualPins = {
        workspaceId: params.parentWorkspace.id,
        ...(params.spec.nodeId ? { nodeId: params.spec.nodeId } : {}),
        ...(params.spec.modelId ? { modelId: params.spec.modelId } : {})
      };

      try {
        const routed = await deps.jevRouter.routeSessionStart({
          prompt: `[Sub-Agent Role: ${params.spec.role ?? "Worker"}]\n${params.spec.task}`,
          currentWorkspaceId: params.parentWorkspace.id,
          workspaces,
          nodes,
          telemetry,
          config: cfg,
          manualSeed: manualPins,
          signal: params.signal,
          authorizeCloudRouter: (cloudNode, cloudModelId) =>
            deps.confirmCloudAccess({
              sessionId: params.rootSessionId,
              workspace: params.parentWorkspace,
              config: cfg,
              node: cloudNode,
              modelId: cloudModelId,
              signal: params.signal
            })
        });

        const d = routed.decision;
        const chosenNode =
          nodes.find((n) => n.id === d.nodeId) ??
          selectFallbackWorkerNode({
            nodes,
            workspace: params.parentWorkspace,
            requestedNodeId: params.spec.nodeId,
            parentNodeId: params.parentNodeId
          }).node;

        if (params.parentWorkspace.localOnly && chosenNode.isCloud) {
          throw new Error(
            `Cloud Hardware Node "${chosenNode.name}" is blocked in Local-Only Workspace "${params.parentWorkspace.id}"`
          );
        }

        const modelId = deps.selectResidentModel(chosenNode, nodes, d.modelId);
        deps.distillationStore.record({
          sessionId: params.childSessionId,
          eventType: "auto_seed_route",
          seedMode: "auto",
          workspaceId: params.parentWorkspace.id,
          manualPins,
          inputSummary: `[Sub-Agent: ${params.spec.role ?? "Worker"}] ${params.spec.task}`.slice(
            0,
            280
          ),
          candidateCatalog: routed.candidateCatalog,
          routerNodeId: d.routerNodeId,
          routerModelId: d.routerModelId,
          usedCloudFallback: d.usedCloudFallback,
          decision: {
            ...d,
            subagent: true
          },
          latencyMs: d.latencyMs
        });

        return {
          node: chosenNode,
          modelId,
          operatingMode: d.operatingMode || params.parentOperatingMode || "default",
          complexity: d.complexity,
          activeSkills: d.activeSkills,
          activeMemories: d.activeMemories,
          activeMcpServers: d.activeMcpServers ?? []
        };
      } catch (err) {
        if (params.signal.aborted || err instanceof TurnInterruptedError) {
          throw new TurnInterruptedError();
        }
        if (
          err instanceof Error &&
          err.message.includes("blocked in Local-Only Workspace")
        ) {
          throw err;
        }
        // Fall back deterministically to fleet selection if JEV router fails for a worker
      }
    }

    const fb = selectFallbackWorkerNode({
      nodes,
      workspace: params.parentWorkspace,
      requestedNodeId: params.spec.nodeId,
      requestedModelId: params.spec.modelId,
      parentNodeId: params.parentNodeId
    });
    return {
      node: fb.node,
      modelId: fb.modelId,
      operatingMode: params.parentOperatingMode || "default",
      complexity: fb.complexity,
      activeSkills: [],
      activeMemories: [],
      activeMcpServers: []
    };
  }

  function emitProgress(
    entrySummary: SubagentSummary,
    isAsyncBackground: boolean,
    onSubagentUpdate?: (subagent: SubagentSummary) => void
  ): void {
    const snapshot: SubagentSummary = { ...entrySummary };
    deps.updateChildSubagentMeta(snapshot.childSessionId, snapshot);
    onSubagentUpdate?.(snapshot);
    if (isAsyncBackground) {
      deps.emitBackgroundSessionUpdate?.(snapshot.rootSessionId, snapshot);
    }
  }

  async function executeSingleWorker(params: {
    spec: SubagentTaskSpec;
    index: number;
    parentSessionId: string;
    rootSessionId: string;
    childDepth: number;
    parentWorkspace: WorkspaceSummary;
    parentOperatingMode: string;
    parentNodeId: string;
    toolCallId: string;
    isAsync: boolean;
    forkedEvents: SessionEventRecord[];
    childAbortController: AbortController;
    cronExecution?: CronToolExecutionContext;
    onSubagentUpdate?: (subagent: SubagentSummary) => void;
    onApprovalRequested?: (approval: PendingToolApproval) => void;
    onApprovalResolved?: (info: {
      approvalId: string;
      decision: ToolApprovalDecision;
      toolName: string;
    }) => void;
  }): Promise<SubagentSummary> {
    const subagentId = `sub_${crypto.randomUUID().slice(0, 12)}`;
    const childSessionId = `sess_sub_${crypto.randomUUID()}`;
    const role = deps.redact(params.spec.role || `Sub-Agent #${params.index + 1}`);
    const safeTask = deps.redact(params.spec.task);
    const signal = params.childAbortController.signal;
    const startedAt = deps.clock.now();

    const summaryState: SubagentSummary = {
      subagentId,
      childSessionId,
      parentSessionId: params.parentSessionId,
      rootSessionId: params.rootSessionId,
      parentToolCallId: params.toolCallId,
      role,
      task: safeTask,
      depth: params.childDepth,
      fork: Boolean(params.spec.fork),
      async: params.isAsync,
      worktree: Boolean(params.spec.worktree),
      nodeId: params.spec.nodeId ?? params.parentNodeId,
      nodeName: params.spec.nodeId ?? "Routing…",
      modelId: params.spec.modelId ?? "routing",
      complexity: null,
      status: "routing",
      startedAt
    };

    let dbCreated = false;
    let releaseSlot: (() => void) | null = null;

    try {
      const placement = await routeSubagentPlacement({
        spec: params.spec,
        parentWorkspace: params.parentWorkspace,
        parentOperatingMode: params.parentOperatingMode,
        parentNodeId: params.parentNodeId,
        rootSessionId: params.rootSessionId,
        childSessionId,
        signal
      });

      if (signal.aborted) {
        throw new TurnInterruptedError();
      }

      // Check cloud confirmation gate if worker landed on a cloud node in a standard workspace
      if (placement.node.isCloud) {
        if (params.parentWorkspace.localOnly) {
          throw new Error(
            `Cloud Hardware Node "${placement.node.name}" is blocked in Local-Only Workspace "${params.parentWorkspace.id}"`
          );
        }
        const gate = await deps.confirmCloudAccess({
          sessionId: params.rootSessionId,
          workspace: params.parentWorkspace,
          config: deps.readConfig(),
          node: placement.node,
          modelId: placement.modelId,
          signal
        });
        if (gate === "interrupted" || signal.aborted) {
          throw new TurnInterruptedError();
        }
        if (gate === "denied") {
          throw new Error(`Cloud Hardware Node "${placement.node.name}" was declined by user`);
        }
      }

      summaryState.nodeId = placement.node.id;
      summaryState.nodeName = placement.node.name;
      summaryState.modelId = placement.modelId;
      summaryState.complexity = placement.complexity;

      // Provision isolated Git worktree if requested
      let effectiveWorkspacePath = params.parentWorkspace.path;
      if (params.spec.worktree) {
        if (!deps.worktreeIsolator) {
          throw new Error("Git worktree isolator is not available on this Agent Host");
        }
        const wt = await deps.worktreeIsolator.createIsolatedWorktree({
          workspaceId: params.parentWorkspace.id,
          workspacePath: params.parentWorkspace.path,
          subagentId
        });
        effectiveWorkspacePath = wt.worktreePath;
        summaryState.worktreePath = wt.worktreePath;
        summaryState.worktreeBranch = wt.branchName;
      }

      // Create persisted child session row in SQLite WAL (with forked parent context if fork: true)
      deps.createChildSessionInDb({
        childSessionId,
        parentSessionId: params.parentSessionId,
        rootSessionId: params.rootSessionId,
        workspaceId: params.parentWorkspace.id,
        title: `[Sub-Agent] ${role}`,
        nodeId: placement.node.id,
        modelId: placement.modelId,
        operatingMode: placement.operatingMode,
        complexity: placement.complexity,
        activeSkills: placement.activeSkills,
        activeMemories: placement.activeMemories,
        activeMcpServers: placement.activeMcpServers,
        depth: params.childDepth,
        meta: { ...summaryState },
        forkedEvents: params.spec.fork ? params.forkedEvents : []
      });
      dbCreated = true;

      // Acquire slot respecting nodes.json maxSlots (queuing cleanly if all slots are currently busy!)
      releaseSlot = await acquireNodeSlot(placement.node.id, signal, () => {
        summaryState.status = "queued";
        emitProgress(summaryState, params.isAsync, params.onSubagentUpdate);
      });

      if (signal.aborted) {
        throw new TurnInterruptedError();
      }

      summaryState.status = "running";
      emitProgress(summaryState, params.isAsync, params.onSubagentUpdate);

      const formattedTaskPrompt =
        `[Delegated Sub-Agent Task — Role: ${role}]\n` +
        `${params.spec.task}\n\n` +
        `Complete this subtask and conclude with a concise, actionable final summary for the parent session.`;

      const result = await deps.runChildSessionTurn({
        childSessionId,
        parentSessionId: params.parentSessionId,
        rootSessionId: params.rootSessionId,
        workspaceId: params.parentWorkspace.id,
        effectiveWorkspacePath,
        node: placement.node,
        modelId: placement.modelId,
        depth: params.childDepth,
        taskPrompt: formattedTaskPrompt,
        signal,
        cronExecution: params.cronExecution,
        yieldSlotDuringWait: async <T>(fn: () => Promise<T>): Promise<T> => {
          if (releaseSlot) {
            releaseSlot();
            releaseSlot = null;
          }
          try {
            return await fn();
          } finally {
            if (!signal.aborted) {
              releaseSlot = await acquireNodeSlot(placement.node.id, signal);
            }
          }
        },
        onApprovalRequested: params.onApprovalRequested,
        onApprovalResolved: params.onApprovalResolved,
        onSubagentUpdate: params.onSubagentUpdate
      });

      if (signal.aborted) {
        throw new TurnInterruptedError();
      }

      summaryState.status = "completed";
      summaryState.summary = deps.redact(summarizeConcise(result.finalText, childSessionId));
      summaryState.completedAt = deps.clock.now();
      emitProgress(summaryState, params.isAsync, params.onSubagentUpdate);
      return { ...summaryState };
    } catch (err) {
      const wasCancelled = signal.aborted || err instanceof TurnInterruptedError;
      if (wasCancelled) {
        summaryState.status = "cancelled";
        summaryState.error = "Sub-agent cancelled/aborted by parent session interrupt.";
        summaryState.completedAt = deps.clock.now();
        if (dbCreated) {
          deps.recoverCancelledChildSession(
            childSessionId,
            params.parentSessionId,
            summaryState.nodeId,
            summaryState.modelId,
            "Tool execution cancelled/aborted by parent session interrupt."
          );
          emitProgress(summaryState, params.isAsync, params.onSubagentUpdate);
        } else {
          params.onSubagentUpdate?.({ ...summaryState });
          if (params.isAsync) {
            deps.emitBackgroundSessionUpdate?.(summaryState.rootSessionId, { ...summaryState });
          }
        }
        return { ...summaryState };
      }

      const safeErr = deps.redact(err instanceof Error ? err.message : String(err));
      summaryState.status = "failed";
      summaryState.error = safeErr;
      summaryState.completedAt = deps.clock.now();
      if (dbCreated) {
        deps.recoverCancelledChildSession(
          childSessionId,
          params.parentSessionId,
          summaryState.nodeId,
          summaryState.modelId,
          `Tool execution cancelled/aborted after sub-agent failure: ${safeErr}`
        );
        emitProgress(summaryState, params.isAsync, params.onSubagentUpdate);
      } else {
        params.onSubagentUpdate?.({ ...summaryState });
        if (params.isAsync) {
          deps.emitBackgroundSessionUpdate?.(summaryState.rootSessionId, { ...summaryState });
        }
      }
      return { ...summaryState };
    } finally {
      if (releaseSlot) {
        releaseSlot();
      }
      activeSubagents.delete(childSessionId);
    }
  }

  function formatBatchToolResult(results: SubagentSummary[]): {
    text: string;
    isError: boolean;
  } {
    const completedCount = results.filter((r) => r.status === "completed").length;
    const header =
      results.length === 1
        ? `Sub-Agent Completed (${results[0].status}):`
        : `Sub-Agent Batch Completed (${completedCount}/${results.length} succeeded):`;

    const blocks = results.map((r, idx) => {
      const modeLabel = r.fork ? "forked" : "fresh";
      const wtLabel = r.worktreeBranch
        ? ` · worktree: ${r.worktreeBranch} (${r.worktreePath})`
        : "";
      const bodyLine =
        r.status === "completed"
          ? `Summary: ${r.summary ?? ""}`
          : `Error: ${r.error ?? r.status}`;
      return (
        `${idx + 1}. [${r.role}] (${r.nodeName} / ${r.modelId} · ${modeLabel}${wtLabel} · session: ${r.childSessionId})\n` +
        `Status: ${r.status}\n` +
        bodyLine
      );
    });

    const allFailed = results.length > 0 && results.every((r) => r.status !== "completed");
    return {
      text: `${header}\n\n${blocks.join("\n\n")}`,
      isError: allFailed
    };
  }

  function cancelDescendants(targetParentId: string): void {
    for (const [childId, entry] of activeSubagents.entries()) {
      if (
        entry.parentSessionId === targetParentId ||
        entry.rootSessionId === targetParentId
      ) {
        entry.abortController.abort("parent_interrupt");
        // Also cancel any depth-2 grandchildren of this child!
        if (childId !== targetParentId) {
          cancelDescendants(childId);
        }
      }
    }
  }

  return {
    getToolDefinition: getSpawnSubagentToolDefinition,

    acquireNodeSlot,

    async executeSpawnTool(input: ExecuteSpawnSubagentInput) {
      const args = (input.rawArgs ?? {}) as SpawnSubagentToolArgs;
      const cfg = deps.readConfig();
      const maxDepth = normalizeMaxSubagentDepth(cfg.maxSubagentDepth);
      const nextDepth = input.parentDepth + 1;

      if (nextDepth > maxDepth) {
        return {
          text: `Sub-agent recursion rejected: current session is at depth ${input.parentDepth}, which has reached maxSubagentDepth (${maxDepth}). Maximum configurable sub-agent depth is 2.`,
          isError: true,
          subagents: []
        };
      }

      const specs = normalizeTaskSpecs(args);
      if (specs.length === 0) {
        return {
          text: "spawn_subagent requires either a non-empty `task` string or a non-empty `tasks` array.",
          isError: true,
          subagents: []
        };
      }

      const isAsync = Boolean(args.async);
      const needsFork = specs.some((s) => s.fork);
      const forkedEvents = needsFork ? input.getForkableParentEvents() : [];

      const workerPromises: Array<{
        entry: ActiveSubagentEntry;
        promise: Promise<SubagentSummary>;
      }> = [];

      for (let i = 0; i < specs.length; i++) {
        const spec = specs[i];
        const childAbort = new AbortController();

        // For synchronous Wait-for-Batch workers, link parent turn signal directly!
        // For async: true background workers, only explicit cancelForParent (e.g. Interrupt Now) or engine close aborts them.
        const onParentAbort = () => {
          childAbort.abort("parent_interrupt");
        };
        if (!isAsync) {
          if (input.parentSignal.aborted) {
            childAbort.abort("parent_interrupt");
          } else {
            input.parentSignal.addEventListener("abort", onParentAbort, { once: true });
          }
        }

        const placeholderSummary: SubagentSummary = {
          subagentId: `pending_${i}`,
          childSessionId: `pending_${i}`,
          parentSessionId: input.parentSessionId,
          rootSessionId: input.rootSessionId,
          parentToolCallId: input.toolCallId,
          role: spec.role || `Sub-Agent #${i + 1}`,
          task: spec.task,
          depth: nextDepth,
          fork: Boolean(spec.fork),
          async: isAsync,
          worktree: Boolean(spec.worktree),
          nodeId: spec.nodeId ?? input.parentNodeId,
          nodeName: "Routing…",
          modelId: spec.modelId ?? input.parentModelId,
          status: "routing",
          startedAt: deps.clock.now()
        };

        let trackedChildId = "";
        const workerPromise = executeSingleWorker({
          spec,
          index: i,
          parentSessionId: input.parentSessionId,
          rootSessionId: input.rootSessionId,
          childDepth: nextDepth,
          parentWorkspace: input.parentWorkspace,
          parentOperatingMode: input.parentOperatingMode,
          parentNodeId: input.parentNodeId,
          toolCallId: input.toolCallId,
          isAsync,
          forkedEvents,
          childAbortController: childAbort,
          cronExecution: input.cronExecution,
          onSubagentUpdate: (updated) => {
            if (!trackedChildId && updated.childSessionId) {
              trackedChildId = updated.childSessionId;
              activeSubagents.set(trackedChildId, {
                summary: updated,
                parentSessionId: input.parentSessionId,
                rootSessionId: input.rootSessionId,
                abortController: childAbort,
                promise: workerPromise
              });
            } else if (trackedChildId && activeSubagents.has(trackedChildId)) {
              activeSubagents.get(trackedChildId)!.summary = updated;
            }
            if (!isAsync) {
              input.onSubagentUpdate?.(updated);
            }
          },
          onApprovalRequested: input.onApprovalRequested,
          onApprovalResolved: input.onApprovalResolved
        }).finally(() => {
          if (!isAsync) {
            input.parentSignal.removeEventListener("abort", onParentAbort);
          }
          if (trackedChildId) {
            activeSubagents.delete(trackedChildId);
          }
        });

        // Also register under a temporary handle until childSessionId is assigned so immediate cancelForParent never misses an in-flight routing worker
        const tempHandle = `temp_${crypto.randomUUID()}`;
        const entry: ActiveSubagentEntry = {
          summary: placeholderSummary,
          parentSessionId: input.parentSessionId,
          rootSessionId: input.rootSessionId,
          abortController: childAbort,
          promise: workerPromise
        };
        activeSubagents.set(tempHandle, entry);
        void workerPromise.finally(() => {
          activeSubagents.delete(tempHandle);
        });

        workerPromises.push({ entry, promise: workerPromise });
      }

      if (isAsync) {
        // Yield a microtask so synchronous setup / initial routing state registers cleanly, without awaiting completion
        const launchList = specs
          .map((s, idx) => `${idx + 1}. [${s.role ?? `Sub-Agent #${idx + 1}`}]: ${s.task}`)
          .join("\n");
        return {
          text:
            `Launched ${specs.length} background sub-agent(s) (async: true). ` +
            `They are running across the Hardware Node fleet in the background and streaming live status cards:\n${launchList}`,
          isError: false,
          subagents: workerPromises.map((w) => w.entry.summary)
        };
      }

      const settled = await Promise.all(workerPromises.map((w) => w.promise));
      if (input.parentSignal.aborted) {
        throw new TurnInterruptedError();
      }

      const formatted = formatBatchToolResult(settled);
      return {
        text: formatted.text,
        isError: formatted.isError,
        subagents: settled
      };
    },

    listSubagentsForParent(parentSessionId: string): SubagentSummary[] {
      const persisted = deps.listPersistedSubagentsForParent(parentSessionId);
      const byChildId = new Map<string, SubagentSummary>();
      for (const item of persisted) {
        byChildId.set(item.childSessionId, item);
      }
      for (const [key, active] of activeSubagents.entries()) {
        if (key.startsWith("temp_")) continue;
        if (
          active.parentSessionId === parentSessionId ||
          active.rootSessionId === parentSessionId
        ) {
          byChildId.set(active.summary.childSessionId, { ...active.summary });
        }
      }
      return Array.from(byChildId.values()).sort((a, b) => a.startedAt - b.startedAt);
    },

    cancelForParent(parentSessionId: string): void {
      cancelDescendants(parentSessionId);
    },

    hasActiveBackgroundSubagents(parentSessionId: string): boolean {
      for (const [, entry] of activeSubagents) {
        if (
          entry.parentSessionId === parentSessionId ||
          entry.rootSessionId === parentSessionId
        ) {
          return true;
        }
      }
      return false;
    },

    close() {
      unsubscribeTelemetry();
      for (const [, entry] of activeSubagents) {
        entry.abortController.abort("engine_closed");
      }
      activeSubagents.clear();
      slotWaitQueues.clear();
    }
  };
}
