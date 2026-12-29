import type { ManagedSidecarRuntimeStatus } from "../sidecars/types.js";
import type { HardwareNodeConfig, NodeCapability } from "../types.js";
import {
  buildChatCompletionsUrl,
  normalizeOpenAiBaseUrl,
  normalizeOpenAiOriginUrl,
  resolveNodeApiKey,
  resolveNodeAuthHeaders
} from "./http-completion.js";
import { detectEndpointModels } from "./port-prober.js";
import { parsePrometheusMetrics } from "./telemetry-monitor.js";
import type { ClockAdapter, FetchAdapter, FleetTelemetrySnapshot } from "./types.js";

export type PreflightCheckStatus = "pass" | "fallback" | "warn" | "fail" | "skipped";

export type PreflightOverallStatus = "pass" | "ready_with_fallbacks" | "action_needed";

export interface RigPreflightModelsCheck {
  status: PreflightCheckStatus;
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
}

export interface RigPreflightStreamingUsageCheck {
  status: PreflightCheckStatus;
  probedModelId?: string;
  streamOptionsAccepted?: boolean;
  usageReported?: boolean;
  detectedCacheFields: string[];
  ttftMs?: number;
  detail: string;
  fallbackDetail?: string;
}

export interface RigPreflightPrometheusCheck {
  status: PreflightCheckStatus;
  metricsUrl?: string;
  detectedMetrics: string[];
  kvCacheHitPct?: number;
  tokensPerSec?: number;
  detail: string;
  fallbackDetail?: string;
}

export interface RigPreflightSttCheck {
  status: PreflightCheckStatus;
  probedModelId?: string;
  detail: string;
  fallbackDetail?: string;
}

export interface RigPreflightTelemetryAgentCheck {
  status: PreflightCheckStatus;
  hasHostMetrics: boolean;
  detail: string;
  fallbackDetail?: string;
  launchCommand?: string;
}

export interface RigPreflightNodeReport {
  nodeId: string;
  nodeName: string;
  shortName: string;
  endpoint: string;
  tier: "small" | "medium" | "large";
  capabilities: NodeCapability[];
  isCloud: boolean;
  isManagedSidecar: boolean;
  selectableAsPrimary: boolean;
  modelsCheck: RigPreflightModelsCheck;
  streamingUsageCheck: RigPreflightStreamingUsageCheck;
  prometheusCheck: RigPreflightPrometheusCheck;
  sttCheck: RigPreflightSttCheck;
  telemetryAgentCheck: RigPreflightTelemetryAgentCheck;
}

export interface RigPreflightReport {
  timestamp: number;
  overallStatus: PreflightOverallStatus;
  summary: string;
  sttSummary: {
    status: PreflightCheckStatus;
    detail: string;
    fallbackDetail?: string;
  };
  telemetryAgentSummary: {
    status: PreflightCheckStatus;
    connectedNodeIds: string[];
    detail: string;
    launchCommandExample: string;
  };
  nodes: RigPreflightNodeReport[];
}

export interface RunRigPreflightInput {
  nodeIds?: string[];
  timeoutMs?: number;
  serverUrlHint?: string;
}

export interface RigPreflightRunnerDeps {
  nodes: HardwareNodeConfig[];
  telemetrySnapshot: FleetTelemetrySnapshot;
  sidecars?: ManagedSidecarRuntimeStatus[];
  fetchImpl?: FetchAdapter;
  clock?: ClockAdapter;
  serverUrlHint?: string;
}

function isNonChatModelId(modelId: string): boolean {
  return /\b(?:embed|embedding|bge-|nomic-embed|text-embedding|whisper|faster-whisper|speaches|stt|asr|tts|kokoro|piper|bark|chatterbox)\b/i.test(
    modelId
  );
}

function selectChatProbeModelId(node: HardwareNodeConfig, loadedModels: string[]): string | undefined {
  if (loadedModels.length === 0) return undefined;
  const preferred = node.defaultModel?.trim();
  if (preferred && loadedModels.includes(preferred) && !isNonChatModelId(preferred)) {
    return preferred;
  }
  return loadedModels.find((id) => !isNonChatModelId(id)) ?? loadedModels[0];
}

/**
 * Generates a minimal valid 16 kHz 16-bit mono PCM silent WAV file (0.05s = 1644 bytes)
 * for non-destructive Whisper / OpenAI-compatible `/v1/audio/transcriptions` preflight verification.
 */
export function buildSilentWavProbeBytes(): Uint8Array {
  const sampleRate = 16000;
  const numSamples = 800; // 50 ms
  const bytesPerSample = 2;
  const dataSize = numSamples * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize, 0);

  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format = 1
  buffer.writeUInt16LE(1, 22); // Mono = 1 channel
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * bytesPerSample, 28); // byte rate
  buffer.writeUInt16LE(bytesPerSample, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);
  // Remaining `dataSize` bytes are already zero-filled silence
  return new Uint8Array(buffer);
}

interface ParsedStreamingProbe {
  ok: boolean;
  httpStatus: number;
  errorText?: string;
  usageReported: boolean;
  detectedCacheFields: string[];
}

function inspectChunkForUsageAndCacheFields(
  obj: Record<string, unknown>,
  detectedFields: Set<string>
): boolean {
  let sawUsage = false;
  const usage = obj.usage;
  if (usage && typeof usage === "object") {
    const u = usage as Record<string, unknown>;
    if (
      typeof u.prompt_tokens === "number" ||
      typeof u.completion_tokens === "number" ||
      typeof u.total_tokens === "number" ||
      typeof u.input_tokens === "number"
    ) {
      sawUsage = true;
    }
    const details = u.prompt_tokens_details;
    if (
      details &&
      typeof details === "object" &&
      typeof (details as Record<string, unknown>).cached_tokens === "number"
    ) {
      sawUsage = true;
      detectedFields.add("usage.prompt_tokens_details.cached_tokens");
    }
    if (typeof u.cache_read_input_tokens === "number") {
      sawUsage = true;
      detectedFields.add("usage.cache_read_input_tokens");
    }
    if (typeof u.prompt_cache_hit_tokens === "number") {
      sawUsage = true;
      detectedFields.add("usage.prompt_cache_hit_tokens");
    }
    if (typeof u.cached_tokens === "number") {
      sawUsage = true;
      detectedFields.add("usage.cached_tokens");
    }
  }

  const timings = obj.timings;
  if (
    timings &&
    typeof timings === "object" &&
    typeof (timings as Record<string, unknown>).cache_n === "number"
  ) {
    sawUsage = true;
    detectedFields.add("timings.cache_n");
  }

  return sawUsage;
}

async function sendStreamingCompletionProbe(params: {
  node: HardwareNodeConfig;
  modelId: string;
  includeStreamOptions: boolean;
  timeoutMs: number;
  fetchFn: FetchAdapter;
}): Promise<ParsedStreamingProbe> {
  const url = buildChatCompletionsUrl(params.node.endpoint);
  const headers = resolveNodeAuthHeaders(params.node);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const res = await params.fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: params.modelId,
        stream: true,
        ...(params.includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
        max_tokens: 1,
        temperature: 0,
        messages: [{ role: "user", content: "ping" }]
      }),
      signal: controller.signal
    });

    const rawBody = await res.text().catch(() => "");
    if (!res.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        errorText: rawBody.slice(0, 180) || `HTTP ${res.status}`,
        usageReported: false,
        detectedCacheFields: []
      };
    }

    const detectedFields = new Set<string>();
    let usageReported = false;
    const trimmed = rawBody.trim();
    const contentType = res.headers.get("content-type") ?? "";

    if (contentType.includes("text/event-stream") || trimmed.startsWith("data:")) {
      for (const line of rawBody.split(/\r?\n/)) {
        const clean = line.trim();
        if (!clean.startsWith("data:")) continue;
        const payload = clean.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>;
          if (inspectChunkForUsageAndCacheFields(parsed, detectedFields)) {
            usageReported = true;
          }
        } catch {
          // ignore non-JSON SSE keepalives
        }
      }
    } else if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (inspectChunkForUsageAndCacheFields(parsed, detectedFields)) {
          usageReported = true;
        }
      } catch {
        // ignore malformed body
      }
    }

    return {
      ok: true,
      httpStatus: res.status,
      usageReported,
      detectedCacheFields: Array.from(detectedFields)
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: 0,
      errorText: err instanceof Error ? err.message : String(err),
      usageReported: false,
      detectedCacheFields: []
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probeNodeStreamingUsage(params: {
  node: HardwareNodeConfig;
  modelId: string;
  timeoutMs: number;
  fetchFn: FetchAdapter;
  clock: ClockAdapter;
}): Promise<RigPreflightStreamingUsageCheck> {
  const startMs = params.clock.now();
  const first = await sendStreamingCompletionProbe({
    node: params.node,
    modelId: params.modelId,
    includeStreamOptions: true,
    timeoutMs: params.timeoutMs,
    fetchFn: params.fetchFn
  });

  if (first.ok) {
    const ttftMs = Math.max(1, params.clock.now() - startMs);
    if (first.detectedCacheFields.length > 0) {
      return {
        status: "pass",
        probedModelId: params.modelId,
        streamOptionsAccepted: true,
        usageReported: true,
        detectedCacheFields: first.detectedCacheFields,
        ttftMs,
        detail: `Streaming SSE usage + KV prompt-cache fields verified (${first.detectedCacheFields.join(", ")}) on ${params.modelId}.`
      };
    }
    if (first.usageReported) {
      return {
        status: "fallback",
        probedModelId: params.modelId,
        streamOptionsAccepted: true,
        usageReported: true,
        detectedCacheFields: [],
        ttftMs,
        detail: `Streaming SSE token usage verified on ${params.modelId}, without explicit prompt-cache subfields.`,
        fallbackDetail:
          "Context Budget (65%/80% compaction) and tok/s work natively; KV cache hit % gracefully falls back to Prometheus /metrics or displays '—' in the Environment Monitor while keeping system prompts byte-stable."
      };
    }
    return {
      status: "fallback",
      probedModelId: params.modelId,
      streamOptionsAccepted: true,
      usageReported: false,
      detectedCacheFields: [],
      ttftMs,
      detail: `Streaming SSE completion succeeded on ${params.modelId}, without a trailing usage chunk.`,
      fallbackDetail:
        "Environment Monitor computes live tok/s & TTFT directly from stream chunks and estimates context window tokens safely."
    };
  }

  // Automatic fallback retry without `stream_options` for strict OpenAI-compat builds (e.g. older TensorRT-LLM)
  if (first.httpStatus === 400 || first.httpStatus === 422) {
    const retryStartMs = params.clock.now();
    const retry = await sendStreamingCompletionProbe({
      node: params.node,
      modelId: params.modelId,
      includeStreamOptions: false,
      timeoutMs: params.timeoutMs,
      fetchFn: params.fetchFn
    });
    if (retry.ok) {
      const ttftMs = Math.max(1, params.clock.now() - retryStartMs);
      return {
        status: "fallback",
        probedModelId: params.modelId,
        streamOptionsAccepted: false,
        usageReported: retry.usageReported,
        detectedCacheFields: retry.detectedCacheFields,
        ttftMs,
        detail: `Server rejected stream_options.include_usage (HTTP ${first.httpStatus}) but streamed cleanly without stream_options.`,
        fallbackDetail:
          "Environment Monitor computes live tok/s & TTFT from stream chunks and falls back to Prometheus /metrics (if exposed) for KV cache utilization."
      };
    }
  }

  return {
    status: "fail",
    probedModelId: params.modelId,
    streamOptionsAccepted: false,
    usageReported: false,
    detectedCacheFields: [],
    detail: `Streaming /v1/chat/completions probe failed on ${params.modelId}: ${first.errorText ?? "unreachable"}.`
  };
}

async function probeNodePrometheus(params: {
  node: HardwareNodeConfig;
  timeoutMs: number;
  fetchFn: FetchAdapter;
}): Promise<RigPreflightPrometheusCheck> {
  const originRoot = normalizeOpenAiOriginUrl(params.node.endpoint);
  const metricsUrl = `${originRoot}/metrics`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(params.timeoutMs, 1500));

  try {
    const res = await params.fetchFn(metricsUrl, {
      method: "GET",
      signal: controller.signal
    });
    if (!res.ok) {
      return {
        status: "fallback",
        metricsUrl,
        detectedMetrics: [],
        detail: `Prometheus /metrics returned HTTP ${res.status} (optional endpoint not exposed).`,
        fallbackDetail:
          "Layer-1 Environment Monitor gracefully uses streaming usage chunks, TTFT, and dispatcher concurrency slot tracking (standard for LM Studio)."
      };
    }
    const text = await res.text();
    const parsed = parsePrometheusMetrics(text);
    if (parsed.matchedMetricNames.length > 0) {
      return {
        status: "pass",
        metricsUrl,
        detectedMetrics: parsed.matchedMetricNames,
        ...(parsed.kvCacheHitPct !== undefined ? { kvCacheHitPct: parsed.kvCacheHitPct } : {}),
        ...(parsed.tokensPerSec !== undefined ? { tokensPerSec: parsed.tokensPerSec } : {}),
        detail: `Prometheus /metrics active (${parsed.matchedMetricNames.join(", ")}).`
      };
    }
    return {
      status: "fallback",
      metricsUrl,
      detectedMetrics: [],
      detail: "Prometheus /metrics endpoint responded, without recognized TensorRT-LLM / vLLM / llama.cpp KV gauge names.",
      fallbackDetail:
        "Layer-1 Environment Monitor falls back cleanly to streaming usage chunks and dispatcher slot tracking."
    };
  } catch {
    return {
      status: "fallback",
      metricsUrl,
      detectedMetrics: [],
      detail: "Prometheus /metrics not exposed on this server.",
      fallbackDetail:
        "Layer-1 Environment Monitor falls back cleanly to streaming usage chunks and dispatcher slot tracking."
    };
  } finally {
    clearTimeout(timer);
  }
}

function buildMultipartWavFormBody(params: {
  wavBytes: Uint8Array;
  modelId: string;
  includeResponseFormatJson?: boolean;
}): { body: Buffer; contentType: string } {
  const boundary = "----ZivatronRigPreflightBoundary7MA4YWxkTrZu0gW";
  const crlf = "\r\n";
  const chunks: Buffer[] = [];

  chunks.push(
    Buffer.from(
      `--${boundary}${crlf}` +
        `Content-Disposition: form-data; name="file"; filename="preflight-silence.wav"${crlf}` +
        `Content-Type: audio/wav${crlf}${crlf}`,
      "utf8"
    )
  );
  chunks.push(Buffer.from(params.wavBytes));
  chunks.push(Buffer.from(crlf, "utf8"));

  chunks.push(
    Buffer.from(
      `--${boundary}${crlf}` +
        `Content-Disposition: form-data; name="model"${crlf}${crlf}` +
        `${params.modelId || "whisper-1"}${crlf}`,
      "utf8"
    )
  );

  if (params.includeResponseFormatJson) {
    chunks.push(
      Buffer.from(
        `--${boundary}${crlf}` +
          `Content-Disposition: form-data; name="response_format"${crlf}${crlf}` +
          `json${crlf}`,
        "utf8"
      )
    );
  }

  chunks.push(Buffer.from(`--${boundary}--${crlf}`, "utf8"));
  const merged = Buffer.concat(chunks);
  return {
    body: merged,
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

async function probeNodeStt(params: {
  node: HardwareNodeConfig;
  modelId: string;
  timeoutMs: number;
  fetchFn: FetchAdapter;
}): Promise<RigPreflightSttCheck> {
  const baseUrl = normalizeOpenAiBaseUrl(params.node.endpoint);
  const transcriptionsUrl = `${baseUrl}/audio/transcriptions`;
  const originRoot = normalizeOpenAiOriginUrl(params.node.endpoint);
  const wavBytes = buildSilentWavProbeBytes();
  const primaryPayload = buildMultipartWavFormBody({
    wavBytes,
    modelId: params.modelId || "whisper-1"
  });

  const apiKey = resolveNodeApiKey(params.node);
  const buildHeaders = (contentType: string): Record<string, string> => ({
    "content-type": contentType,
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);
  try {
    let res = await params.fetchFn(transcriptionsUrl, {
      method: "POST",
      headers: buildHeaders(primaryPayload.contentType),
      body: primaryPayload.body,
      signal: controller.signal
    });
    let usedWhisperCppInferenceFallback = false;

    if (!res.ok && (res.status === 404 || res.status === 405 || res.status === 501)) {
      const inferenceUrl = `${originRoot}/inference`;
      if (inferenceUrl !== transcriptionsUrl) {
        const fallbackPayload = buildMultipartWavFormBody({
          wavBytes,
          modelId: params.modelId || "whisper-1",
          includeResponseFormatJson: true
        });
        const fallbackRes = await params.fetchFn(inferenceUrl, {
          method: "POST",
          headers: buildHeaders(fallbackPayload.contentType),
          body: fallbackPayload.body,
          signal: controller.signal
        });
        if (fallbackRes.ok) {
          res = fallbackRes;
          usedWhisperCppInferenceFallback = true;
        }
      }
    }

    if (res.ok) {
      return usedWhisperCppInferenceFallback
        ? {
            status: "pass",
            probedModelId: params.modelId,
            detail: `STT whisper.cpp /inference endpoint verified with silent WAV probe (${params.modelId}).`,
            fallbackDetail:
              "Voice dictation automatically falls back from /v1/audio/transcriptions to /inference for default whisper-server builds."
          }
        : {
            status: "pass",
            probedModelId: params.modelId,
            detail: `STT /v1/audio/transcriptions verified with silent WAV probe (${params.modelId}).`
          };
    }
    const errText = (await res.text().catch(() => "")).slice(0, 140);
    return {
      status: "warn",
      probedModelId: params.modelId,
      detail: `STT endpoint reachable, but /v1/audio/transcriptions returned HTTP ${res.status}${errText ? `: ${errText}` : ""}.`,
      fallbackDetail:
        "Verify the loaded Whisper / STT model ID in Nodes or provision the Built-in Whisper STT Managed Sidecar in Settings."
    };
  } catch (err) {
    return {
      status: "fail",
      probedModelId: params.modelId,
      detail: `STT /v1/audio/transcriptions probe failed: ${err instanceof Error ? err.message : String(err)}.`
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runRigPreflightDiagnostic(
  deps: RigPreflightRunnerDeps,
  input: RunRigPreflightInput = {}
): Promise<RigPreflightReport> {
  const fetchFn: FetchAdapter = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const clock: ClockAdapter = deps.clock ?? {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  };
  const timeoutMs = input.timeoutMs && input.timeoutMs > 0 ? input.timeoutMs : 3000;
  const serverUrl = (input.serverUrlHint ?? deps.serverUrlHint ?? "http://127.0.0.1:4310").replace(
    /\/+$/,
    ""
  );

  const filterIds =
    Array.isArray(input.nodeIds) && input.nodeIds.length > 0 ? new Set(input.nodeIds) : null;
  const targetNodes = filterIds
    ? deps.nodes.filter((n) => filterIds.has(n.id))
    : [...deps.nodes];

  const liveByNodeId = new Map(deps.telemetrySnapshot.nodes.map((n) => [n.nodeId, n]));
  const sidecarByNodeId = new Map((deps.sidecars ?? []).map((s) => [s.nodeId, s]));

  const nodeReports = await Promise.all(
    targetNodes.map(async (node): Promise<RigPreflightNodeReport> => {
      const isCloud = Boolean(node.isCloud);
      const matchingSidecar = sidecarByNodeId.get(node.id);
      const isManagedSidecar =
        Boolean(matchingSidecar) ||
        (node.selectableAsPrimary === false && node.id.startsWith("managed-"));
      const selectableAsPrimary = node.selectableAsPrimary !== false;
      const isLlm = node.capabilities.includes("llm");
      const isStt = node.capabilities.includes("stt");

      if (isCloud) {
        return {
          nodeId: node.id,
          nodeName: node.name,
          shortName: node.shortName,
          endpoint: node.endpoint,
          tier: node.tier,
          capabilities: [...node.capabilities],
          isCloud: true,
          isManagedSidecar: false,
          selectableAsPrimary,
          modelsCheck: {
            status: "skipped",
            source: "cloud_skipped",
            loadedModels: [...node.loadedModels],
            detail: "Opt-in cloud connector skipped during local Rig Preflight (zero paid API calls made)."
          },
          streamingUsageCheck: {
            status: "skipped",
            detectedCacheFields: [],
            detail: "Skipped for cloud connector."
          },
          prometheusCheck: {
            status: "skipped",
            detectedMetrics: [],
            detail: "Skipped for cloud connector."
          },
          sttCheck: {
            status: "skipped",
            detail: "Skipped for cloud connector."
          },
          telemetryAgentCheck: {
            status: "skipped",
            hasHostMetrics: false,
            detail: "Not applicable to cloud connectors."
          }
        };
      }

      // 1. /v1/models (and LM Studio /api/v0/models + Ollama /api/ps) loaded-only detection
      const apiKey = resolveNodeApiKey(node);
      const detected = await detectEndpointModels(node.endpoint, {
        fetchImpl: fetchFn,
        apiKey,
        timeoutMs
      });

      let reachable = detected.reachable;
      let modelsCheck: RigPreflightModelsCheck;

      if (detected.reachable) {
        const source = detected.source ?? "openai_v1";
        const sourceLabel =
          source === "lmstudio_v0"
            ? "LM Studio /api/v0/models (explicit loaded/not-loaded state filter)"
            : source === "ollama_ps"
              ? "Ollama /api/ps (VRAM-resident models only)"
              : "OpenAI-compatible /v1/models";
        if (isLlm && detected.loadedModels.length === 0) {
          modelsCheck = {
            status: "warn",
            source,
            loadedModels: [],
            detail: `${sourceLabel} is reachable, but 0 models are currently loaded in VRAM.`,
            fallbackDetail:
              "Zivatron never triggers silent VRAM swaps; load a model in your Hardware Node first so Auto-Seed and UI selectors can route to it."
          };
        } else {
          modelsCheck = {
            status: "pass",
            source,
            loadedModels: detected.loadedModels,
            detail: `${sourceLabel} reported ${detected.loadedModels.length} resident model(s): ${
              detected.loadedModels.join(", ") || node.defaultModel
            }.`,
            ...(source === "openai_v1"
              ? {
                  fallbackDetail:
                    "Standard OpenAI /v1/models treats advertised served models as resident without issuing load/unload requests."
                }
              : {})
          };
        }
      } else if (
        matchingSidecar &&
        matchingSidecar.enabled &&
        matchingSidecar.installed &&
        matchingSidecar.residency === "on_demand" &&
        matchingSidecar.status === "stopped"
      ) {
        reachable = false;
        modelsCheck = {
          status: "fallback",
          source: "on_demand_sleeping",
          loadedModels: [...node.loadedModels],
          detail: `Managed Sidecar (${matchingSidecar.modelId}) is installed and sleeping in On-Demand mode to conserve VRAM.`,
          fallbackDetail:
            "On-Demand Managed Sidecars boot automatically whenever routing or transcription runs and unload afterward."
        };
      } else if (!isLlm) {
        // Fallback /health check for standalone Whisper / TTS Hardware Nodes that omit /v1/models
        let healthOk = false;
        const originRoot = normalizeOpenAiOriginUrl(node.endpoint);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 1200));
        try {
          const hRes = await fetchFn(`${originRoot}/health`, {
            method: "GET",
            signal: controller.signal
          });
          healthOk = hRes.ok;
        } catch {
          healthOk = false;
        } finally {
          clearTimeout(timer);
        }
        reachable = healthOk;
        modelsCheck = healthOk
          ? {
              status: "fallback",
              source: "health_only",
              loadedModels: [...node.loadedModels],
              detail: "Hardware Node reachable via /health (no /v1/models catalog exposed).",
              fallbackDetail: `Using configured model ID '${node.defaultModel}'.`
            }
          : {
              status: "fail",
              source: "unreachable",
              loadedModels: [],
              detail: `Endpoint ${node.endpoint} is unreachable (${detected.error ?? "connection failed"}).`
            };
      } else {
        modelsCheck = {
          status: "fail",
          source: "unreachable",
          loadedModels: [],
          detail: `Endpoint ${node.endpoint} is unreachable (${detected.error ?? "connection failed"}).`
        };
      }

      // 2. Streaming usage & KV/prompt-cache hit fields + 3. Prometheus /metrics
      let streamingUsageCheck: RigPreflightStreamingUsageCheck;
      let prometheusCheck: RigPreflightPrometheusCheck;

      if (!isLlm) {
        streamingUsageCheck = {
          status: "skipped",
          detectedCacheFields: [],
          detail: "Not an LLM node."
        };
        prometheusCheck = {
          status: "skipped",
          detectedMetrics: [],
          detail: "Not an LLM node."
        };
      } else if (!reachable) {
        streamingUsageCheck = {
          status: "skipped",
          detectedCacheFields: [],
          detail:
            modelsCheck.source === "on_demand_sleeping"
              ? "Skipped while On-Demand Managed Sidecar is sleeping."
              : "Skipped because endpoint is unreachable."
        };
        prometheusCheck = {
          status: "skipped",
          detectedMetrics: [],
          detail:
            modelsCheck.source === "on_demand_sleeping"
              ? "Skipped while On-Demand Managed Sidecar is sleeping."
              : "Skipped because endpoint is unreachable."
        };
      } else {
        const probeModelId = selectChatProbeModelId(node, detected.loadedModels);
        const [streamRes, promRes] = await Promise.all([
          probeModelId
            ? probeNodeStreamingUsage({
                node,
                modelId: probeModelId,
                timeoutMs,
                fetchFn,
                clock
              })
            : Promise.resolve<RigPreflightStreamingUsageCheck>({
                status: "skipped",
                detectedCacheFields: [],
                detail: "Skipped streaming probe because 0 models are currently loaded in VRAM."
              }),
          probeNodePrometheus({
            node,
            timeoutMs,
            fetchFn
          })
        ]);
        streamingUsageCheck = streamRes;
        prometheusCheck = promRes;
      }

      // 4. STT transcription check (also runs even if /v1/models and /health returned 404, e.g. whisper.cpp /inference!)
      let sttCheck: RigPreflightSttCheck;
      if (!isStt) {
        sttCheck = {
          status: "skipped",
          detail: "Node does not declare STT capability."
        };
      } else if (modelsCheck.source === "on_demand_sleeping") {
        sttCheck = {
          status: "fallback",
          probedModelId: node.defaultModel,
          detail: "Whisper STT Managed Sidecar is installed and sleeping in On-Demand mode.",
          fallbackDetail: "Wakes automatically on microphone dictation."
        };
      } else {
        const sttModel = detected.loadedModels[0] || node.defaultModel || "whisper-1";
        sttCheck = await probeNodeStt({
          node,
          modelId: sttModel,
          timeoutMs,
          fetchFn
        });
        if (sttCheck.status === "pass" && !reachable) {
          reachable = true;
          modelsCheck = {
            status: "fallback",
            source: "health_only",
            loadedModels: [...node.loadedModels],
            detail: "STT transcription endpoint responded directly (no /v1/models catalog exposed).",
            fallbackDetail: `Verified transcription with configured model '${sttModel}'.`
          };
        } else if (!reachable && sttCheck.status === "fail") {
          sttCheck = {
            status: "fail",
            detail: `STT node ${node.name} is unreachable at ${node.endpoint}.`
          };
        }
      }

      // 5. Layer-2 Node Telemetry Agent connectivity
      const liveNode = liveByNodeId.get(node.id);
      const hm = liveNode?.hostMetrics;
      const launchCommand = `npx zivatron-telemetry-agent --server ${serverUrl} --node ${node.id} --token <YOUR_TOKEN>`;
      let telemetryAgentCheck: RigPreflightTelemetryAgentCheck;
      if (hm) {
        const parts: string[] = [];
        if (typeof hm.gpuPct === "number") parts.push(`GPU ${hm.gpuPct}%`);
        if (typeof hm.vramUsedGb === "number" && typeof hm.vramTotalGb === "number") {
          parts.push(`VRAM ${hm.vramUsedGb}/${hm.vramTotalGb} GB`);
        }
        if (typeof hm.ramUsedGb === "number" && typeof hm.ramTotalGb === "number") {
          parts.push(`RAM ${hm.ramUsedGb}/${hm.ramTotalGb} GB`);
        }
        if (typeof hm.tempC === "number") parts.push(`${hm.tempC}°C`);
        if (typeof hm.powerWatts === "number") parts.push(`${hm.powerWatts}W`);
        telemetryAgentCheck = {
          status: "pass",
          hasHostMetrics: true,
          detail: `Node Telemetry Agent connected (${parts.join(" · ") || "live host gauges streaming"}).`
        };
      } else {
        telemetryAgentCheck = {
          status: "fallback",
          hasHostMetrics: false,
          launchCommand,
          detail: "Optional Layer-2 Node Telemetry Agent not connected for this node.",
          fallbackDetail: `Layer-1 zero-install telemetry (loaded models, active slots, live tok/s, TTFT, and estimated model VRAM) works automatically. Run \`${launchCommand}\` on that machine for physical GPU/VRAM/Wattage gauges.`
        };
      }

      return {
        nodeId: node.id,
        nodeName: node.name,
        shortName: node.shortName,
        endpoint: node.endpoint,
        tier: node.tier,
        capabilities: [...node.capabilities],
        isCloud: false,
        isManagedSidecar,
        selectableAsPrimary,
        modelsCheck,
        streamingUsageCheck,
        prometheusCheck,
        sttCheck,
        telemetryAgentCheck
      };
    })
  );

  // Fleet-wide STT summary
  const sttNodes = nodeReports.filter((n) => !n.isCloud && n.capabilities.includes("stt"));
  let sttSummary: RigPreflightReport["sttSummary"];
  if (sttNodes.some((n) => n.sttCheck.status === "pass")) {
    const passing = sttNodes.filter((n) => n.sttCheck.status === "pass").map((n) => n.nodeName);
    sttSummary = {
      status: "pass",
      detail: `Voice dictation ready via ${passing.join(", ")}.`
    };
  } else if (sttNodes.length === 0) {
    sttSummary = {
      status: "fallback",
      detail: "No local STT Hardware Node or Whisper Managed Sidecar is currently active.",
      fallbackDetail:
        "Text chat works normally; install the one-click Built-in Whisper STT Sidecar in Settings or register a Whisper endpoint (:9000) anytime to enable microphone dictation."
    };
  } else {
    sttSummary = {
      status: "warn",
      detail: `Configured STT node(s) (${sttNodes.map((n) => n.nodeName).join(", ")}) did not pass transcription preflight.`,
      fallbackDetail:
        "Start your Whisper server or switch to the Built-in Whisper STT Sidecar in Settings."
    };
  }

  // Fleet-wide Node Telemetry Agent summary
  const localNodes = nodeReports.filter((n) => !n.isCloud);
  const connectedTelemetryNodes = localNodes
    .filter((n) => n.telemetryAgentCheck.hasHostMetrics)
    .map((n) => n.nodeId);
  const exampleNodeId = localNodes[0]?.nodeId ?? "local-primary";
  const launchCommandExample = `npx zivatron-telemetry-agent --server ${serverUrl} --node ${exampleNodeId} --token <YOUR_TOKEN>`;

  const telemetryAgentSummary: RigPreflightReport["telemetryAgentSummary"] =
    connectedTelemetryNodes.length > 0
      ? {
          status:
            connectedTelemetryNodes.length === localNodes.length ? "pass" : "fallback",
          connectedNodeIds: connectedTelemetryNodes,
          detail: `Node Telemetry Agent active on ${connectedTelemetryNodes.length}/${localNodes.length} local node(s) (${connectedTelemetryNodes.join(", ")}).`,
          launchCommandExample
        }
      : {
          status: "fallback",
          connectedNodeIds: [],
          detail:
            "Zero-install Layer-1 telemetry active across all nodes (optional Layer-2 Node Telemetry Agent not running).",
          launchCommandExample
        };

  // Overall verdict
  const primaryLocalLlms = localNodes.filter(
    (n) => n.selectableAsPrimary && n.capabilities.includes("llm")
  );
  const readyPrimaryLocalLlms = primaryLocalLlms.filter(
    (n) =>
      n.modelsCheck.status === "pass" &&
      n.modelsCheck.loadedModels.length > 0 &&
      n.streamingUsageCheck.status !== "fail"
  );
  const anyLocalFailure = localNodes.some(
    (n) =>
      n.modelsCheck.status === "fail" ||
      n.streamingUsageCheck.status === "fail" ||
      n.sttCheck.status === "fail"
  );
  const anyWarnOrFallback =
    sttSummary.status !== "pass" ||
    telemetryAgentSummary.status !== "pass" ||
    localNodes.some((n) =>
      [
        n.modelsCheck.status,
        n.streamingUsageCheck.status,
        n.prometheusCheck.status,
        n.sttCheck.status,
        n.telemetryAgentCheck.status
      ].some((s) => s === "fallback" || s === "warn")
    );

  let overallStatus: PreflightOverallStatus;
  let summary: string;

  if (readyPrimaryLocalLlms.length === 0 || anyLocalFailure) {
    overallStatus = "action_needed";
    summary =
      readyPrimaryLocalLlms.length === 0
        ? "Action needed: no primary local LLM Hardware Node is currently reachable with a loaded model."
        : `Action needed: ${readyPrimaryLocalLlms.length}/${primaryLocalLlms.length} primary local LLM node(s) ready, but one or more configured local endpoints failed preflight.`;
  } else if (anyWarnOrFallback) {
    overallStatus = "ready_with_fallbacks";
    summary = `Fleet ready with graceful fallbacks (${readyPrimaryLocalLlms.length}/${primaryLocalLlms.length} primary local LLM node(s) verified).`;
  } else {
    overallStatus = "pass";
    summary = `All ${readyPrimaryLocalLlms.length} primary local LLM node(s), STT transcription, and live telemetry checks passed.`;
  }

  return {
    timestamp: clock.now(),
    overallStatus,
    summary,
    sttSummary,
    telemetryAgentSummary,
    nodes: nodeReports
  };
}

function badgeForStatus(status: PreflightCheckStatus): string {
  switch (status) {
    case "pass":
      return "[PASS]";
    case "fallback":
      return "[FALLBACK]";
    case "warn":
      return "[WARN]";
    case "fail":
      return "[FAIL]";
    case "skipped":
      return "[SKIP]";
  }
}

export function formatRigPreflightCliReport(report: RigPreflightReport): string {
  const lines: string[] = [];
  const overallBadge =
    report.overallStatus === "pass"
      ? "PASS"
      : report.overallStatus === "ready_with_fallbacks"
        ? "READY (WITH GRACEFUL FALLBACKS)"
        : "ACTION NEEDED";

  lines.push("================================================================");
  lines.push(`⚡ Zivatron Harness — Rig Preflight Diagnostic`);
  lines.push(`   Overall Verdict : ${overallBadge}`);
  lines.push(`   Summary         : ${report.summary}`);
  lines.push("================================================================");

  for (const node of report.nodes) {
    const roleTag = node.isCloud
      ? "Cloud Connector"
      : node.isManagedSidecar
        ? "Managed Sidecar"
        : `Local ${node.tier.toUpperCase()} Node`;
    lines.push("");
    lines.push(`• ${node.nodeName} (${node.nodeId}) [${roleTag}] — ${node.endpoint}`);
    lines.push(
      `    /v1/models Residency : ${badgeForStatus(node.modelsCheck.status)} ${node.modelsCheck.detail}`
    );
    if (node.modelsCheck.fallbackDetail) {
      lines.push(`                           ↳ Fallback: ${node.modelsCheck.fallbackDetail}`);
    }
    if (node.streamingUsageCheck.status !== "skipped") {
      lines.push(
        `    Streaming Usage / KV : ${badgeForStatus(node.streamingUsageCheck.status)} ${node.streamingUsageCheck.detail}`
      );
      if (node.streamingUsageCheck.fallbackDetail) {
        lines.push(
          `                           ↳ Fallback: ${node.streamingUsageCheck.fallbackDetail}`
        );
      }
    }
    if (node.prometheusCheck.status !== "skipped") {
      lines.push(
        `    Prometheus /metrics  : ${badgeForStatus(node.prometheusCheck.status)} ${node.prometheusCheck.detail}`
      );
      if (node.prometheusCheck.fallbackDetail) {
        lines.push(
          `                           ↳ Fallback: ${node.prometheusCheck.fallbackDetail}`
        );
      }
    }
    if (node.sttCheck.status !== "skipped") {
      lines.push(
        `    STT Transcription    : ${badgeForStatus(node.sttCheck.status)} ${node.sttCheck.detail}`
      );
      if (node.sttCheck.fallbackDetail) {
        lines.push(`                           ↳ Fallback: ${node.sttCheck.fallbackDetail}`);
      }
    }
    if (node.telemetryAgentCheck.status !== "skipped") {
      lines.push(
        `    Node Telemetry Agent : ${badgeForStatus(node.telemetryAgentCheck.status)} ${node.telemetryAgentCheck.detail}`
      );
      if (node.telemetryAgentCheck.fallbackDetail) {
        lines.push(
          `                           ↳ Fallback: ${node.telemetryAgentCheck.fallbackDetail}`
        );
      }
    }
  }

  lines.push("");
  lines.push("Fleet Capability Summary:");
  lines.push(
    `  • STT Transcription    : ${badgeForStatus(report.sttSummary.status)} ${report.sttSummary.detail}`
  );
  if (report.sttSummary.fallbackDetail) {
    lines.push(`                           ↳ ${report.sttSummary.fallbackDetail}`);
  }
  lines.push(
    `  • Node Telemetry Agent : ${badgeForStatus(report.telemetryAgentSummary.status)} ${report.telemetryAgentSummary.detail}`
  );
  lines.push(`                           ↳ Example: ${report.telemetryAgentSummary.launchCommandExample}`);
  lines.push("");

  return lines.join("\n");
}
