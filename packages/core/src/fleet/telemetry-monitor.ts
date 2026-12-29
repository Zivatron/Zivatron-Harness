import fs from "node:fs";
import type { HardwareNodeConfig } from "../types.js";
import { normalizeOpenAiOriginUrl, resolveNodeApiKey } from "./http-completion.js";
import {
  detectEndpointModels,
  estimateModelFootprintGbFromMetadata
} from "./port-prober.js";
import type {
  AgentHostDiskTelemetry,
  ClockAdapter,
  DiskStats,
  DiskStatsAdapter,
  FetchAdapter,
  FleetTelemetrySnapshot,
  NodeHostMetrics,
  NodeLiveTelemetry,
  NodeRuntimeStatus,
  NodeTelemetryIngestPayload
} from "./types.js";

const DEFAULT_LOW_DISK_THRESHOLD_GB = 20;

interface MutableNodeTelemetryState {
  reachable: boolean | null;
  loadedModels: string[];
  activeSlots: number;
  tokensPerSec: number | null;
  ttftMs: number | null;
  kvCacheHitPct: number | null;
  lastPolledAt: number | null;
  detectedModelFootprintGb?: number;
  hostMetrics?: NodeHostMetrics;
}

export interface TelemetryMonitorOptions {
  homeDir: string;
  clock?: ClockAdapter;
  fetchImpl?: FetchAdapter;
  getDiskStats?: DiskStatsAdapter;
  getLocalHostVramGb?: () => number | undefined;
  lowDiskThresholdGb?: number;
  listNodes?: () => HardwareNodeConfig[];
  isActiveWorkspaceLocalOnly?: () => boolean;
}

export interface TelemetryMonitor {
  getSnapshot(
    nodes: HardwareNodeConfig[],
    options?: { activeWorkspaceLocalOnly?: boolean }
  ): FleetTelemetrySnapshot;
  pollNodes(nodes: HardwareNodeConfig[]): Promise<FleetTelemetrySnapshot>;
  startPolling(intervalMs?: number): void;
  stopPolling(): void;
  syncNodeConfig(node: HardwareNodeConfig): void;
  removeNodeState(nodeId: string): void;
  markReachability(nodeId: string, reachable: boolean, loadedModels?: string[]): void;
  recordSlotAcquired(nodeId: string, nodes: HardwareNodeConfig[]): void;
  recordSlotReleased(nodeId: string, nodes: HardwareNodeConfig[]): void;
  recordInferenceMetrics(
    nodeId: string,
    metrics: {
      tokensPerSec?: number | null;
      ttftMs?: number | null;
      kvCacheHitPct?: number | null;
    },
    nodes: HardwareNodeConfig[]
  ): void;
  ingestHostMetrics(
    payload: NodeTelemetryIngestPayload,
    nodes: HardwareNodeConfig[]
  ): FleetTelemetrySnapshot;
  getActiveSlots(nodeId: string): number;
  isKnownOffline(nodeId: string): boolean;
  subscribe(listener: (snapshot: FleetTelemetrySnapshot) => void): () => void;
  emitUpdate(nodes: HardwareNodeConfig[], options?: { activeWorkspaceLocalOnly?: boolean }): void;
}

function defaultDiskStats(homeDir: string): DiskStats {
  try {
    const stats = fs.statfsSync(homeDir);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const gb = 1024 ** 3;
    return {
      freeGb: Math.round((freeBytes / gb) * 10) / 10,
      totalGb: Math.round((totalBytes / gb) * 10) / 10
    };
  } catch {
    return { freeGb: 100, totalGb: 256 };
  }
}

const PROMETHEUS_SAMPLE_LINE_REGEX =
  /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)(?:\s+\d+)?$/;

export function parsePrometheusMetrics(text: string): {
  kvCacheHitPct?: number;
  tokensPerSec?: number;
  matchedMetricNames: string[];
} {
  const result: {
    kvCacheHitPct?: number;
    tokensPerSec?: number;
    matchedMetricNames: string[];
  } = {
    matchedMetricNames: []
  };
  const seenNames = new Set<string>();
  const recordMatch = (name: string) => {
    if (!seenNames.has(name)) {
      seenNames.add(name);
      result.matchedMetricNames.push(name);
    }
  };

  let explicitHitRatePct: number | undefined;
  let poolOccupancyPct: number | undefined;
  let prefixHitsTotal: number | undefined;
  let prefixQueriesTotal: number | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(PROMETHEUS_SAMPLE_LINE_REGEX);
    if (!match) continue;
    const metricName = match[1];
    const value = Number(match[2]);
    if (!Number.isFinite(value)) continue;

    if (
      metricName === "trtllm_kv_cache_hit_rate" ||
      metricName === "trtllm:kv_cache_hit_rate" ||
      metricName === "nv_trt_llm_kv_cache_hit_rate" ||
      metricName === "vllm:prefix_cache_hit_rate" ||
      metricName === "vllm_prefix_cache_hit_rate"
    ) {
      explicitHitRatePct = value <= 1 ? Math.round(value * 100) : Math.round(value);
      recordMatch(metricName);
    } else if (
      metricName === "vllm:prefix_cache_hits_total" ||
      metricName === "vllm_prefix_cache_hits_total"
    ) {
      prefixHitsTotal = (prefixHitsTotal ?? 0) + value;
      recordMatch(metricName);
    } else if (
      metricName === "vllm:prefix_cache_queries_total" ||
      metricName === "vllm_prefix_cache_queries_total"
    ) {
      prefixQueriesTotal = (prefixQueriesTotal ?? 0) + value;
      recordMatch(metricName);
    } else if (
      metricName === "vllm:kv_cache_usage_perc" ||
      metricName === "vllm_kv_cache_usage_perc" ||
      metricName === "vllm:gpu_cache_usage_perc" ||
      metricName === "vllm_gpu_cache_usage_perc" ||
      metricName === "trtllm_gpu_cache_usage_perc" ||
      metricName === "trtllm:gpu_cache_usage_perc" ||
      metricName === "llamacpp:kv_cache_usage_ratio"
    ) {
      poolOccupancyPct = value <= 1 ? Math.round(value * 100) : Math.round(value);
      recordMatch(metricName);
    } else if (
      metricName === "llamacpp:predicted_tokens_seconds" ||
      metricName === "vllm:generation_tokens_per_second" ||
      metricName === "vllm_generation_tokens_per_second" ||
      metricName === "trtllm_generation_tokens_per_second" ||
      metricName === "trtllm:generation_tokens_per_second"
    ) {
      result.tokensPerSec = Math.round(value * 10) / 10;
      recordMatch(metricName);
    }
  }

  if (explicitHitRatePct !== undefined) {
    result.kvCacheHitPct = explicitHitRatePct;
  } else if (
    prefixHitsTotal !== undefined &&
    prefixQueriesTotal !== undefined &&
    prefixQueriesTotal > 0
  ) {
    result.kvCacheHitPct = Math.min(
      100,
      Math.max(0, Math.round((prefixHitsTotal / prefixQueriesTotal) * 100))
    );
  } else if (poolOccupancyPct !== undefined) {
    result.kvCacheHitPct = poolOccupancyPct;
  }

  return result;
}

function isLocalhostNodeEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    const h = u.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(endpoint.trim());
  }
}

export function createTelemetryMonitor(options: TelemetryMonitorOptions): TelemetryMonitor {
  const clock: ClockAdapter = options.clock ?? {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  };
  const lowDiskThresholdGb = options.lowDiskThresholdGb ?? DEFAULT_LOW_DISK_THRESHOLD_GB;
  const nodeStates = new Map<string, MutableNodeTelemetryState>();
  const listeners = new Set<(snapshot: FleetTelemetrySnapshot) => void>();
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  function getOrCreateState(node: HardwareNodeConfig): MutableNodeTelemetryState {
    let st = nodeStates.get(node.id);
    if (!st) {
      st = {
        reachable: null,
        loadedModels: [...node.loadedModels],
        activeSlots: 0,
        tokensPerSec: null,
        ttftMs: null,
        kvCacheHitPct: null,
        lastPolledAt: null
      };
      nodeStates.set(node.id, st);
    }
    return st;
  }

  function computeDiskTelemetry(): AgentHostDiskTelemetry {
    const raw = options.getDiskStats ? options.getDiskStats() : defaultDiskStats(options.homeDir);
    const freeGb = Math.max(0, Math.round(raw.freeGb * 10) / 10);
    const totalGb = Math.max(freeGb, Math.round(raw.totalGb * 10) / 10);
    const usedPct = totalGb > 0 ? Math.min(100, Math.round(((totalGb - freeGb) / totalGb) * 100)) : 0;
    return {
      freeGb,
      totalGb,
      usedPct,
      lowDiskWarning: freeGb < lowDiskThresholdGb,
      warningThresholdGb: lowDiskThresholdGb
    };
  }

  function computeFleetStatusLabel(
    nodes: HardwareNodeConfig[],
    nodeTelemetry: NodeLiveTelemetry[]
  ): string {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const streaming = nodeTelemetry.find((t) => t.status === "streaming");
    if (streaming) {
      const cfg = byId.get(streaming.nodeId);
      return `${cfg?.shortName ?? streaming.nodeId} · Streaming…`;
    }

    const onlinePrimaryLocalLlms = nodeTelemetry.filter((t) => {
      const cfg = byId.get(t.nodeId);
      if (!cfg || cfg.isCloud) return false;
      if (!cfg.capabilities.includes("llm")) return false;
      if (cfg.selectableAsPrimary === false) return false;
      return t.status === "online" || t.status === "busy" || t.status === "streaming";
    });

    if (onlinePrimaryLocalLlms.length === 0) {
      return "No Local LLM Online";
    }
    if (onlinePrimaryLocalLlms.length === 1) {
      const cfg = byId.get(onlinePrimaryLocalLlms[0].nodeId);
      return `Ready · ${cfg?.shortName ?? "Local Node"} Warm`;
    }
    return `Ready · ${onlinePrimaryLocalLlms.length} Local Nodes Online`;
  }

  function buildSnapshot(
    nodes: HardwareNodeConfig[],
    snapshotOpts?: { activeWorkspaceLocalOnly?: boolean }
  ): FleetTelemetrySnapshot {
    const localOnly =
      snapshotOpts?.activeWorkspaceLocalOnly !== undefined
        ? Boolean(snapshotOpts.activeWorkspaceLocalOnly)
        : Boolean(options.isActiveWorkspaceLocalOnly?.());
    const liveNodes: NodeLiveTelemetry[] = nodes.map((node) => {
      const st = getOrCreateState(node);
      let status: NodeRuntimeStatus;
      if (node.isCloud && localOnly) {
        status = "locked";
      } else if (st.activeSlots > 0) {
        status = st.activeSlots >= node.maxSlots ? "busy" : "streaming";
      } else if (st.reachable === false) {
        status = "offline";
      } else {
        status = "online";
      }

      const effectiveLoadedModels =
        st.loadedModels.length > 0 || st.lastPolledAt !== null
          ? [...st.loadedModels]
          : [...node.loadedModels];

      let vramCapacityGb: number | null = null;
      let modelVramGb: number | null = null;
      let modelVramPct: number | null = null;
      let modelVramSpillGb: number | null = null;

      if (!node.isCloud) {
        const isManagedHostSidecar =
          node.selectableAsPrimary === false || node.id.startsWith("managed-");
        const localHostVram =
          isManagedHostSidecar && isLocalhostNodeEndpoint(node.endpoint)
            ? options.getLocalHostVramGb?.()
            : undefined;
        const resolvedCap =
          node.vramCapacityGb ??
          st.hostMetrics?.vramTotalGb ??
          localHostVram;
        if (typeof resolvedCap === "number" && Number.isFinite(resolvedCap) && resolvedCap > 0) {
          vramCapacityGb = Math.round(resolvedCap * 10) / 10;
        }

        if (status !== "offline") {
          const primaryModelId = effectiveLoadedModels[0] || node.defaultModel;
          const resolvedModelGb =
            node.modelVramGb ??
            st.detectedModelFootprintGb ??
            estimateModelFootprintGbFromMetadata({
              modelId: primaryModelId,
              contextTokens: node.contextWindow
            });
          if (
            typeof resolvedModelGb === "number" &&
            Number.isFinite(resolvedModelGb) &&
            resolvedModelGb > 0
          ) {
            modelVramGb = Math.round(resolvedModelGb * 10) / 10;
          }
        }

        if (modelVramGb !== null && vramCapacityGb !== null && vramCapacityGb > 0) {
          const rawPct = Math.round((modelVramGb / vramCapacityGb) * 100);
          modelVramPct = Math.min(100, Math.max(1, rawPct));
          if (modelVramGb > vramCapacityGb) {
            modelVramSpillGb = Math.round((modelVramGb - vramCapacityGb) * 10) / 10;
          }
        }
      }

      return {
        nodeId: node.id,
        status,
        loadedModels: effectiveLoadedModels,
        activeSlots: st.activeSlots,
        maxSlots: node.maxSlots,
        tokensPerSec: st.tokensPerSec,
        ttftMs: st.ttftMs,
        kvCacheHitPct: st.kvCacheHitPct,
        lastPolledAt: st.lastPolledAt,
        modelVramGb,
        vramCapacityGb,
        modelVramPct,
        modelVramSpillGb,
        ...(st.hostMetrics ? { hostMetrics: { ...st.hostMetrics } } : {})
      };
    });

    return {
      timestamp: clock.now(),
      fleetStatusLabel: computeFleetStatusLabel(nodes, liveNodes),
      agentHostDisk: computeDiskTelemetry(),
      nodes: liveNodes
    };
  }

  function notify(snapshot: FleetTelemetrySnapshot): void {
    for (const listener of listeners) {
      listener(snapshot);
    }
  }

  return {
    getSnapshot(nodes, snapshotOpts) {
      return buildSnapshot(nodes, snapshotOpts);
    },

    async pollNodes(nodes) {
      await Promise.all(
        nodes.map(async (node) => {
          const st = getOrCreateState(node);
          if (node.isCloud) {
            st.reachable = true;
            st.lastPolledAt = clock.now();
            return;
          }
          if (!node.capabilities.includes("llm")) {
            const detectedNonLlm = await detectEndpointModels(node.endpoint, {
              fetchImpl: options.fetchImpl,
              apiKey: resolveNodeApiKey(node),
              timeoutMs: 3500
            });
            if (detectedNonLlm.reachable) {
              st.reachable = true;
              if (detectedNonLlm.loadedModels.length > 0) {
                st.loadedModels = detectedNonLlm.loadedModels;
              }
              if (detectedNonLlm.detectedModelFootprintGb !== undefined) {
                st.detectedModelFootprintGb = detectedNonLlm.detectedModelFootprintGb;
              }
            } else {
              // Fallback health probe for Whisper/Kokoro servers that expose /health without /v1/models
              let healthOk = false;
              try {
                const fetchFn = options.fetchImpl ?? fetch;
                const originRoot = normalizeOpenAiOriginUrl(node.endpoint);
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 800);
                try {
                  const healthRes = await fetchFn(`${originRoot}/health`, {
                    method: "GET",
                    signal: controller.signal
                  });
                  healthOk = healthRes.ok;
                } finally {
                  clearTimeout(timer);
                }
              } catch {
                healthOk = false;
              }
              st.reachable = healthOk;
            }
            st.lastPolledAt = clock.now();
            return;
          }
          const detected = await detectEndpointModels(node.endpoint, {
            fetchImpl: options.fetchImpl,
            apiKey: resolveNodeApiKey(node),
            timeoutMs: 3500
          });
          st.reachable = detected.reachable;
          st.lastPolledAt = clock.now();
          if (detected.reachable) {
            st.loadedModels = detected.loadedModels;
            if (detected.detectedModelFootprintGb !== undefined) {
              st.detectedModelFootprintGb = detected.detectedModelFootprintGb;
            }
            // Optional Layer-1 Prometheus `/metrics` scrape (vLLM / llama.cpp / TensorRT-LLM)
            try {
              const fetchFn = options.fetchImpl ?? fetch;
              const originRoot = normalizeOpenAiOriginUrl(node.endpoint);
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), 800);
              try {
                const metricsRes = await fetchFn(`${originRoot}/metrics`, {
                  method: "GET",
                  signal: controller.signal
                });
                if (metricsRes.ok) {
                  const prom = parsePrometheusMetrics(await metricsRes.text());
                  if (prom.kvCacheHitPct !== undefined) st.kvCacheHitPct = prom.kvCacheHitPct;
                  if (prom.tokensPerSec !== undefined) st.tokensPerSec = prom.tokensPerSec;
                }
              } finally {
                clearTimeout(timer);
              }
            } catch {
              // Optional Prometheus metrics endpoint not available
            }
          }
        })
      );
      const snapshot = buildSnapshot(nodes);
      notify(snapshot);
      return snapshot;
    },

    startPolling(intervalMs = 1000) {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (!options.listNodes || intervalMs <= 0) return;
      let inFlight = false;
      pollTimer = setInterval(() => {
        if (inFlight || !options.listNodes) return;
        inFlight = true;
        void this.pollNodes(options.listNodes()).finally(() => {
          inFlight = false;
        });
      }, intervalMs);
      if (typeof (pollTimer as { unref?: () => void }).unref === "function") {
        (pollTimer as { unref: () => void }).unref();
      }
    },

    stopPolling() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    },

    syncNodeConfig(node) {
      const existing = nodeStates.get(node.id);
      if (existing) {
        existing.loadedModels = [...node.loadedModels];
        if (node.isCloud) {
          existing.reachable = true;
        }
      } else {
        getOrCreateState(node);
      }
    },

    removeNodeState(nodeId) {
      nodeStates.delete(nodeId);
    },

    markReachability(nodeId, reachable, loadedModels) {
      const existing = nodeStates.get(nodeId) ?? {
        reachable,
        loadedModels: loadedModels ?? [],
        activeSlots: 0,
        tokensPerSec: null,
        ttftMs: null,
        kvCacheHitPct: null,
        lastPolledAt: clock.now()
      };
      existing.reachable = reachable;
      if (loadedModels) existing.loadedModels = [...loadedModels];
      existing.lastPolledAt = clock.now();
      nodeStates.set(nodeId, existing);
    },

    recordSlotAcquired(nodeId, nodes) {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const st = getOrCreateState(node);
      st.activeSlots += 1;
      st.reachable = true;
      notify(buildSnapshot(nodes));
    },

    recordSlotReleased(nodeId, nodes) {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const st = getOrCreateState(node);
      st.activeSlots = Math.max(0, st.activeSlots - 1);
      notify(buildSnapshot(nodes));
    },

    recordInferenceMetrics(nodeId, metrics, nodes) {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const st = getOrCreateState(node);
      if (metrics.tokensPerSec !== undefined) st.tokensPerSec = metrics.tokensPerSec;
      if (metrics.ttftMs !== undefined) st.ttftMs = metrics.ttftMs;
      if (typeof metrics.kvCacheHitPct === "number") st.kvCacheHitPct = metrics.kvCacheHitPct;
      notify(buildSnapshot(nodes));
    },

    ingestHostMetrics(payload, nodes) {
      const node = nodes.find((n) => n.id === payload.nodeId);
      const st = node
        ? getOrCreateState(node)
        : nodeStates.get(payload.nodeId) ?? {
            reachable: true,
            loadedModels: [],
            activeSlots: 0,
            tokensPerSec: null,
            ttftMs: null,
            kvCacheHitPct: null,
            lastPolledAt: null
          };
      st.hostMetrics = {
        gpuPct: payload.gpuPct,
        vramUsedGb: payload.vramUsedGb,
        vramTotalGb: payload.vramTotalGb,
        ramUsedGb: payload.ramUsedGb,
        ramTotalGb: payload.ramTotalGb,
        diskFreeGb: payload.diskFreeGb,
        diskTotalGb: payload.diskTotalGb,
        tempC: payload.tempC,
        powerWatts: payload.powerWatts,
        updatedAt: clock.now()
      };
      nodeStates.set(payload.nodeId, st);
      const snapshot = buildSnapshot(nodes);
      notify(snapshot);
      return snapshot;
    },

    getActiveSlots(nodeId) {
      return nodeStates.get(nodeId)?.activeSlots ?? 0;
    },

    isKnownOffline(nodeId) {
      return nodeStates.get(nodeId)?.reachable === false;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    emitUpdate(nodes, snapshotOpts) {
      notify(buildSnapshot(nodes, snapshotOpts));
    }
  };
}
