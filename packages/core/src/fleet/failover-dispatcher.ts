import crypto from "node:crypto";
import type { AgentHostConfig, HardwareNodeConfig, WorkspaceSummary } from "../types.js";
import type { TelemetryMonitor } from "./telemetry-monitor.js";
import type {
  ClockAdapter,
  FailoverAlternative,
  FleetPauseResolution
} from "./types.js";

const TIER_RANK: Record<HardwareNodeConfig["tier"], number> = {
  small: 1,
  medium: 2,
  large: 3
};

export interface FailoverPauseEvent {
  pauseId: string;
  reason: string;
  targetNodeId: string;
  targetNodeName: string;
  targetTier: "small" | "medium" | "large";
  alternatives: FailoverAlternative[];
}

export interface CloudConfirmEvent {
  pauseId: string;
  nodeId: string;
  nodeName: string;
  modelId: string;
  workspaceId: string;
  gateMode: AgentHostConfig["cloudConfirmationGate"];
}

export interface DispatchAttemptResult<T> {
  outcome: "completed" | "held" | "cancelled" | "interrupted";
  node?: HardwareNodeConfig;
  modelId?: string;
  value?: T;
}

export interface FailoverDispatcherOptions {
  clock: ClockAdapter;
  telemetryMonitor: TelemetryMonitor;
  slotWaitTimeoutMs?: number;
}

export interface FailoverDispatcher {
  resolvePause(resolution: FleetPauseResolution): boolean;
  isSessionCloudApproved(sessionId: string): boolean;
  markSessionCloudApproved(sessionId: string): void;
  confirmCloudAccess(params: {
    sessionId: string;
    workspace: WorkspaceSummary;
    config: AgentHostConfig;
    node: HardwareNodeConfig;
    modelId: string;
    signal?: AbortSignal;
    onCloudConfirm?: (event: CloudConfirmEvent) => void;
  }): Promise<"approved" | "denied" | "interrupted">;
  dispatch<T>(params: {
    sessionId: string;
    workspace: WorkspaceSummary;
    config: AgentHostConfig;
    nodes: HardwareNodeConfig[];
    targetNode: HardwareNodeConfig;
    targetModelId: string;
    preferredFallback?: {
      nodeId: string;
      modelId?: string | null;
      canFailover?: () => boolean;
    };
    signal?: AbortSignal;
    onFailoverPause?: (event: FailoverPauseEvent) => void;
    onCloudConfirm?: (event: CloudConfirmEvent) => void;
    execute: (node: HardwareNodeConfig, modelId: string) => Promise<T>;
  }): Promise<DispatchAttemptResult<T>>;
}

export function createFailoverDispatcher(
  options: FailoverDispatcherOptions
): FailoverDispatcher {
  const { clock, telemetryMonitor } = options;
  const slotWaitTimeoutMs = options.slotWaitTimeoutMs ?? 3000;

  const pendingPauses = new Map<string, (resolution: FleetPauseResolution) => void>();
  const cloudApprovedSessions = new Set<string>();

  function waitForPauseResolution(
    pauseId: string,
    signal?: AbortSignal
  ): Promise<FleetPauseResolution | null> {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise<FleetPauseResolution | null>((resolve) => {
      const onAbort = () => {
        if (pendingPauses.delete(pauseId)) {
          resolve(null);
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      pendingPauses.set(pauseId, (resolution) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(resolution);
      });
    });
  }

  async function waitForSlot(node: HardwareNodeConfig, signal?: AbortSignal): Promise<boolean> {
    if (telemetryMonitor.getActiveSlots(node.id) < node.maxSlots) {
      return true;
    }
    const deadline = clock.now() + slotWaitTimeoutMs;
    const stepMs = Math.min(100, Math.max(20, Math.floor(slotWaitTimeoutMs / 5)));

    while (clock.now() < deadline) {
      if (signal?.aborted) return false;
      await clock.sleep(stepMs);
      if (signal?.aborted) return false;
      if (telemetryMonitor.getActiveSlots(node.id) < node.maxSlots) {
        return true;
      }
    }
    return telemetryMonitor.getActiveSlots(node.id) < node.maxSlots;
  }

  function findAutoRerouteNode(
    nodes: HardwareNodeConfig[],
    targetNode: HardwareNodeConfig,
    triedIds: Set<string>
  ): HardwareNodeConfig | undefined {
    const targetRank = TIER_RANK[targetNode.tier];
    const eligibleLocal = nodes.filter(
      (n) =>
        !n.isCloud &&
        n.id !== targetNode.id &&
        !triedIds.has(n.id) &&
        n.capabilities.includes("llm") &&
        n.selectableAsPrimary !== false &&
        !telemetryMonitor.isKnownOffline(n.id) &&
        telemetryMonitor.getActiveSlots(n.id) < n.maxSlots
    );

    // 1. Same-tier local hardware reroute
    const sameTier = eligibleLocal.find((n) => TIER_RANK[n.tier] === targetRank);
    if (sameTier) return sameTier;

    // 2. Quality-preserving upward local spillover permitted whenever an idle stronger local node exists (small -> medium/large, medium -> large)
    const stronger = eligibleLocal
      .filter((n) => TIER_RANK[n.tier] > targetRank)
      .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]);
    if (stronger.length > 0) return stronger[0];

    return undefined;
  }

  async function requestFailoverDecision(params: {
    nodes: HardwareNodeConfig[];
    currentNode: HardwareNodeConfig;
    currentModelId: string;
    reason: string;
    alternatives: FailoverAlternative[];
    signal?: AbortSignal;
    onFailoverPause?: (event: FailoverPauseEvent) => void;
  }): Promise<
    | { kind: "interrupted" }
    | { kind: "held" }
    | { kind: "retry" }
    | { kind: "switch"; node: HardwareNodeConfig; modelId: string }
  > {
    const pauseId = `pause_${crypto.randomUUID()}`;
    params.onFailoverPause?.({
      pauseId,
      reason: params.reason,
      targetNodeId: params.currentNode.id,
      targetNodeName: params.currentNode.name,
      targetTier: params.currentNode.tier,
      alternatives: params.alternatives
    });

    const resolution = await waitForPauseResolution(pauseId, params.signal);
    if (!resolution || params.signal?.aborted) {
      return { kind: "interrupted" };
    }
    if (resolution.action === "hold") {
      return { kind: "held" };
    }
    if (resolution.action === "approve_alternative" && resolution.alternativeNodeId) {
      const altNode = params.nodes.find((n) => n.id === resolution.alternativeNodeId);
      if (!altNode) {
        throw new Error(`Approved alternative node not found: ${resolution.alternativeNodeId}`);
      }
      return {
        kind: "switch",
        node: altNode,
        modelId:
          resolution.alternativeModelId ||
          altNode.defaultModel ||
          altNode.loadedModels[0] ||
          params.currentModelId
      };
    }
    return { kind: "retry" };
  }

  function buildAlternatives(
    nodes: HardwareNodeConfig[],
    targetNode: HardwareNodeConfig,
    workspace: WorkspaceSummary
  ): FailoverAlternative[] {
    return nodes
      .filter((n) => {
        if (n.id === targetNode.id) return false;
        if (!n.capabilities.includes("llm")) return false;
        if (n.selectableAsPrimary === false) return false;
        if (workspace.localOnly && n.isCloud) return false;
        return true;
      })
      .map((n) => ({
        nodeId: n.id,
        name: n.name,
        shortName: n.shortName,
        modelId: n.defaultModel || n.loadedModels[0] || "",
        tier: n.tier,
        isCloud: Boolean(n.isCloud),
        activeSlots: telemetryMonitor.getActiveSlots(n.id),
        maxSlots: n.maxSlots
      }));
  }

  async function confirmCloudAccess(params: {
    sessionId: string;
    workspace: WorkspaceSummary;
    config: AgentHostConfig;
    node: HardwareNodeConfig;
    modelId: string;
    signal?: AbortSignal;
    onCloudConfirm?: (event: CloudConfirmEvent) => void;
  }): Promise<"approved" | "denied" | "interrupted"> {
    if (!params.node.isCloud) {
      return "approved";
    }
    const gateMode = params.config.cloudConfirmationGate;
    const needsConfirm =
      gateMode === "every_turn" ||
      (gateMode === "once_per_session" && !cloudApprovedSessions.has(params.sessionId));

    if (!needsConfirm) {
      return "approved";
    }

    const pauseId = `cloud_${crypto.randomUUID()}`;
    params.onCloudConfirm?.({
      pauseId,
      nodeId: params.node.id,
      nodeName: params.node.name,
      modelId: params.modelId,
      workspaceId: params.workspace.id,
      gateMode
    });
    const resolution = await waitForPauseResolution(pauseId, params.signal);
    if (!resolution || params.signal?.aborted) {
      return "interrupted";
    }
    if (resolution.action === "approve_cloud") {
      if (gateMode === "once_per_session") {
        cloudApprovedSessions.add(params.sessionId);
      }
      return "approved";
    }
    return "denied";
  }

  return {
    resolvePause(resolution: FleetPauseResolution): boolean {
      const resolver = pendingPauses.get(resolution.pauseId);
      if (!resolver) return false;
      pendingPauses.delete(resolution.pauseId);
      resolver(resolution);
      return true;
    },

    isSessionCloudApproved(sessionId: string): boolean {
      return cloudApprovedSessions.has(sessionId);
    },

    markSessionCloudApproved(sessionId: string): void {
      if (sessionId) {
        cloudApprovedSessions.add(sessionId);
      }
    },

    confirmCloudAccess,

    async dispatch<T>(params: {
      sessionId: string;
      workspace: WorkspaceSummary;
      config: AgentHostConfig;
      nodes: HardwareNodeConfig[];
      targetNode: HardwareNodeConfig;
      targetModelId: string;
      preferredFallback?: {
        nodeId: string;
        modelId?: string | null;
        canFailover?: () => boolean;
      };
      signal?: AbortSignal;
      onFailoverPause?: (event: FailoverPauseEvent) => void;
      onCloudConfirm?: (event: CloudConfirmEvent) => void;
      execute: (node: HardwareNodeConfig, modelId: string) => Promise<T>;
    }): Promise<DispatchAttemptResult<T>> {
      const { sessionId, workspace, config, nodes, signal } = params;
      let currentNode = params.targetNode;
      let currentModelId = params.targetModelId;
      const triedOffline = new Set<string>();

      while (true) {
        if (signal?.aborted) {
          return { outcome: "interrupted", node: currentNode, modelId: currentModelId };
        }

        // 0. Pre-flight telemetry offline failover when an explicit preferredFallback (e.g. Cron Fallback Node) is configured
        if (
          params.preferredFallback &&
          currentNode.id === params.targetNode.id &&
          !triedOffline.has(currentNode.id) &&
          telemetryMonitor.isKnownOffline(currentNode.id)
        ) {
          const fbNode = nodes.find((n) => n.id === params.preferredFallback!.nodeId);
          if (fbNode && fbNode.id !== currentNode.id) {
            if (workspace.localOnly && fbNode.isCloud) {
              throw new Error(
                `Cloud fallback Hardware Node "${fbNode.name}" is blocked in Local-Only Workspace "${workspace.id}"`
              );
            }
            triedOffline.add(currentNode.id);
            currentNode = fbNode;
            currentModelId =
              params.preferredFallback.modelId?.trim() ||
              fbNode.defaultModel ||
              fbNode.loadedModels[0] ||
              currentModelId;
          }
        }

        // 1. Hard Local-Only Workspace Lock
        if (workspace.localOnly && currentNode.isCloud) {
          throw new Error(
            `Cloud Hardware Node "${currentNode.name}" is blocked in Local-Only Workspace "${workspace.id}"`
          );
        }

        // 2. Cloud Confirmation Gate (standard non-Local-Only workspaces)
        if (currentNode.isCloud) {
          const cloudDecision = await confirmCloudAccess({
            sessionId,
            workspace,
            config,
            node: currentNode,
            modelId: currentModelId,
            signal,
            onCloudConfirm: params.onCloudConfirm
          });
          if (cloudDecision === "interrupted") {
            return { outcome: "interrupted", node: currentNode, modelId: currentModelId };
          }
          if (cloudDecision === "denied") {
            return { outcome: "cancelled" };
          }
        }

        // 3. Slot contention check & brief wait
        const slotReady = await waitForSlot(currentNode, signal);
        if (signal?.aborted) {
          return { outcome: "interrupted", node: currentNode, modelId: currentModelId };
        }
        if (!slotReady) {
          // Try automatic same-tier or upward local reroute
          const autoAlt = findAutoRerouteNode(nodes, currentNode, triedOffline);
          if (autoAlt) {
            currentNode = autoAlt;
            currentModelId = autoAlt.defaultModel || autoAlt.loadedModels[0] || currentModelId;
            continue;
          }

          // No equivalent/higher idle local node: NEVER silently downgrade -> pause with modal
          const alternatives = buildAlternatives(nodes, currentNode, workspace);
          const decision = await requestFailoverDecision({
            nodes,
            currentNode,
            currentModelId,
            reason: `${currentNode.name} concurrency slots are full (${currentNode.maxSlots}/${currentNode.maxSlots})`,
            alternatives,
            signal,
            onFailoverPause: params.onFailoverPause
          });
          if (decision.kind === "interrupted") {
            return { outcome: "interrupted", node: currentNode, modelId: currentModelId };
          }
          if (decision.kind === "held") {
            return { outcome: "held" };
          }
          if (decision.kind === "switch") {
            currentNode = decision.node;
            currentModelId = decision.modelId;
          }
          continue;
        }

        // 4. Execute inference on the selected node
        telemetryMonitor.recordSlotAcquired(currentNode.id, nodes);
        try {
          const value = await params.execute(currentNode, currentModelId);
          if (signal?.aborted) {
            return { outcome: "interrupted", node: currentNode, modelId: currentModelId };
          }
          return {
            outcome: "completed",
            node: currentNode,
            modelId: currentModelId,
            value
          };
        } catch (err) {
          if (signal?.aborted) {
            return { outcome: "interrupted", node: currentNode, modelId: currentModelId };
          }

          triedOffline.add(currentNode.id);
          telemetryMonitor.markReachability(currentNode.id, false);
          telemetryMonitor.emitUpdate(nodes, { activeWorkspaceLocalOnly: workspace.localOnly });

          // Explicit preferred fallback (e.g. Cron Fallback Hardware Node & Model across any tier) before tool execution
          if (
            params.preferredFallback &&
            (params.preferredFallback.canFailover ? params.preferredFallback.canFailover() : true)
          ) {
            const fbNode = nodes.find((n) => n.id === params.preferredFallback!.nodeId);
            if (fbNode && fbNode.id !== currentNode.id && !triedOffline.has(fbNode.id)) {
              if (workspace.localOnly && fbNode.isCloud) {
                throw new Error(
                  `Cloud fallback Hardware Node "${fbNode.name}" is blocked in Local-Only Workspace "${workspace.id}"`
                );
              }
              currentNode = fbNode;
              currentModelId =
                params.preferredFallback.modelId?.trim() ||
                fbNode.defaultModel ||
                fbNode.loadedModels[0] ||
                currentModelId;
              continue;
            }
          }

          // Try automatic same-tier or upward local reroute before failing/pausing
          const autoAlt = findAutoRerouteNode(nodes, currentNode, triedOffline);
          if (autoAlt) {
            currentNode = autoAlt;
            currentModelId = autoAlt.defaultModel || autoAlt.loadedModels[0] || currentModelId;
            continue;
          }

          const alternatives = buildAlternatives(nodes, currentNode, workspace).filter(
            (a) => !triedOffline.has(a.nodeId)
          );

          // For small-tier nodes with 0 alternatives, fail fast; for medium/large nodes, emit Failover Pause even when 0 alternatives exist
          if (alternatives.length === 0 && currentNode.tier === "small") {
            throw err;
          }

          const decision = await requestFailoverDecision({
            nodes,
            currentNode,
            currentModelId,
            reason: `${currentNode.name} is unreachable (${err instanceof Error ? err.message : String(err)})`,
            alternatives,
            signal,
            onFailoverPause: params.onFailoverPause
          });
          if (decision.kind === "interrupted") {
            return { outcome: "interrupted", node: currentNode, modelId: currentModelId };
          }
          if (decision.kind === "held") {
            return { outcome: "held" };
          }
          if (decision.kind === "switch") {
            currentNode = decision.node;
            currentModelId = decision.modelId;
            continue;
          }
          // wait_retry: clear tried flag for currentNode and retry
          triedOffline.delete(currentNode.id);
          continue;
        } finally {
          telemetryMonitor.recordSlotReleased(currentNode.id, nodes);
        }
      }
    }
  };
}
