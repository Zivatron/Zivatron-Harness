import type { NodeCapability } from "../types.js";
import { normalizeOpenAiOriginUrl } from "./http-completion.js";
import type {
  DiscoveredEndpoint,
  EndpointDetectionResult,
  FetchAdapter,
  ProbePortsInput
} from "./types.js";

export const DEFAULT_LOCAL_AI_PORTS = [8080, 8888, 1234, 11434, 8000, 8188, 9000, 5001];

interface RawModelEntry {
  id?: unknown;
  loaded?: unknown;
  state?: unknown;
  status?: unknown;
}

/**
 * Extracts ONLY currently resident/loaded models from an OpenAI-compatible `/v1/models` payload.
 * Never triggers model loads or VRAM swaps.
 */
export function extractLoadedModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];

  const loaded: string[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const entry = item as RawModelEntry;
    if (typeof entry.id !== "string" || !entry.id.trim()) continue;

    // Exclude explicitly unloaded / cold on-disk models (e.g. LM Studio `state: "not-loaded"`, `loaded: false`)
    if (entry.loaded === false) continue;
    if (typeof entry.state === "string") {
      const st = entry.state.toLowerCase();
      if (st === "not-loaded" || st === "unloaded" || st === "cold") continue;
    }
    if (typeof entry.status === "string") {
      const st = entry.status.toLowerCase();
      if (st === "not-loaded" || st === "unloaded" || st === "cold") continue;
    }

    loaded.push(entry.id.trim());
  }
  return loaded;
}

function normalizeModelsUrl(endpoint: string): { baseEndpoint: string; modelsUrl: string } {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/models")) {
    return {
      baseEndpoint: trimmed.slice(0, -"/models".length),
      modelsUrl: trimmed
    };
  }
  if (trimmed.endsWith("/v1")) {
    return {
      baseEndpoint: trimmed,
      modelsUrl: `${trimmed}/models`
    };
  }
  return {
    baseEndpoint: `${trimmed}/v1`,
    modelsUrl: `${trimmed}/v1/models`
  };
}

export function estimateModelFootprintGbFromMetadata(params: {
  modelId?: string;
  quantization?: string;
  sizeBytes?: number;
  contextTokens?: number;
}): number | undefined {
  const ctx = params.contextTokens && params.contextTokens > 0 ? params.contextTokens : 16384;
  // Approximate KV + compute workspace buffer (capped reasonably so 512k lazy-allocated contexts don't over-report)
  const effectiveCtxForBuffer = Math.min(ctx, 32768);
  const kvOverheadGb = Math.max(0.25, Math.round((effectiveCtxForBuffer / 16384) * 0.55 * 10) / 10);

  if (typeof params.sizeBytes === "number" && Number.isFinite(params.sizeBytes) && params.sizeBytes > 0) {
    const weightsGb = params.sizeBytes / 1024 ** 3;
    return Math.max(0.2, Math.round((weightsGb + kvOverheadGb) * 10) / 10);
  }

  const rawId = (params.modelId ?? "").trim();
  if (!rawId) return undefined;

  if (/\bwhisper[-_ ]?tiny\b/i.test(rawId)) return 0.2;
  if (/\bwhisper[-_ ]?base\b/i.test(rawId)) return 0.4;
  if (/\bwhisper[-_ ]?small\b/i.test(rawId)) return 0.8;
  if (/\bwhisper[-_ ]?medium\b/i.test(rawId)) return 1.8;
  if (/\bwhisper[-_ ]?large\b/i.test(rawId)) return 3.4;

  // Match explicit parameter counts like 72b, 35b, 4b, 0.8b, 421m (preferring total params before MoE -a3b suffix)
  const billionMatch = rawId.match(/(?:^|[-_/])(\d+(?:\.\d+)?)\s*b(?=$|[-_/])/i);
  const millionMatch = !billionMatch
    ? rawId.match(/(?:^|[-_/])(\d+(?:\.\d+)?)\s*m(?=$|[-_/])/i)
    : null;
  const paramsBillions = billionMatch
    ? Number(billionMatch[1])
    : millionMatch
      ? Number(millionMatch[1]) / 1000
      : null;

  if (!paramsBillions || !Number.isFinite(paramsBillions) || paramsBillions <= 0) {
    return undefined;
  }

  const quantHint = `${params.quantization ?? ""} ${rawId}`.toUpperCase();
  let bytesPerParam = 0.75; // reasonable Q4/Q5 default for local GGUF/quantized servers
  if (/FP4|NVFP4|Q3|IQ3|3BIT/.test(quantHint)) {
    bytesPerParam = 0.52;
  } else if (/Q4|IQ4|4BIT|AWQ|GPTQ/.test(quantHint)) {
    bytesPerParam = 0.62;
  } else if (/Q5|5BIT/.test(quantHint)) {
    bytesPerParam = 0.72;
  } else if (/Q6|6BIT/.test(quantHint)) {
    bytesPerParam = 0.82;
  } else if (/Q8|8BIT|FP8|INT8/.test(quantHint)) {
    bytesPerParam = 1.05;
  } else if (/BF16|FP16|F16|16BIT/.test(quantHint)) {
    bytesPerParam = 2.02;
  }

  const weightsGb = paramsBillions * bytesPerParam;
  return Math.max(0.3, Math.round((weightsGb + kvOverheadGb) * 10) / 10);
}

function extractOpenAiModelsFootprintGb(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length === 0) return undefined;

  let totalGb = 0;
  let foundAny = false;
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const obj = item as {
      id?: unknown;
      loaded?: unknown;
      state?: unknown;
      size?: unknown;
      meta?: { size?: unknown; n_ctx?: unknown };
    };
    if (obj.loaded === false) continue;
    if (typeof obj.state === "string" && ["not-loaded", "unloaded", "cold"].includes(obj.state.toLowerCase())) {
      continue;
    }
    const rawSize =
      typeof obj.meta?.size === "number"
        ? obj.meta.size
        : typeof obj.size === "number"
          ? obj.size
          : undefined;
    const nCtx = typeof obj.meta?.n_ctx === "number" ? obj.meta.n_ctx : undefined;
    const est = estimateModelFootprintGbFromMetadata({
      modelId: typeof obj.id === "string" ? obj.id : undefined,
      sizeBytes: rawSize,
      contextTokens: nCtx
    });
    if (est !== undefined) {
      totalGb += est;
      foundAny = true;
    }
  }
  return foundAny ? Math.round(totalGb * 10) / 10 : undefined;
}

function extractOllamaPsModels(payload: unknown): { models: string[]; footprintGb?: number } | null {
  if (!payload || typeof payload !== "object") return null;
  const models = (payload as { models?: unknown }).models;
  if (!Array.isArray(models)) return null;
  let totalVramBytes = 0;
  const names = models
    .map((m) => {
      if (!m || typeof m !== "object") return "";
      const obj = m as { name?: unknown; model?: unknown; size_vram?: unknown; size?: unknown };
      const bytes =
        typeof obj.size_vram === "number" && obj.size_vram > 0
          ? obj.size_vram
          : typeof obj.size === "number" && obj.size > 0
            ? obj.size
            : 0;
      totalVramBytes += bytes;
      return typeof obj.name === "string"
        ? obj.name.trim()
        : typeof obj.model === "string"
          ? obj.model.trim()
          : "";
    })
    .filter(Boolean);
  return {
    models: names,
    ...(totalVramBytes > 0
      ? { footprintGb: Math.max(0.2, Math.round((totalVramBytes / 1024 ** 3) * 10) / 10) }
      : {})
  };
}

interface LmStudioV0Detection {
  loadedModels: string[];
  detectedCapabilities?: NodeCapability[];
  detectedContextWindow?: number;
  detectedModelFootprintGb?: number;
}

function extractLmStudioV0LoadedModels(payload: unknown): LmStudioV0Detection | null {
  if (!payload || typeof payload !== "object") return null;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;

  // Distinguish genuine LM Studio `/api/v0/models` payloads (which carry explicit `state: "loaded" | "not-loaded"`)
  // from servers like TensorFold that alias `/api/v0/models` to standard OpenAI `/v1/models` without `state`.
  const hasExplicitResidencyState = data.some(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as { state?: unknown }).state === "string"
  );
  if (!hasExplicitResidencyState) {
    return null;
  }

  interface LmsModelEntry {
    id: string;
    state?: string;
    type?: string;
    quantization?: string;
    size_bytes?: number;
    loaded_context_length?: number;
    max_context_length?: number;
  }

  const loadedEntries = data.filter((item): item is LmsModelEntry => {
    if (!item || typeof item !== "object") return false;
    const obj = item as { id?: unknown; state?: unknown };
    if (typeof obj.id !== "string" || !obj.id.trim()) return false;
    return typeof obj.state === "string" && obj.state.toLowerCase() === "loaded";
  });

  const caps = new Set<NodeCapability>();
  let detectedContextWindow: number | undefined;
  let totalFootprintGb = 0;
  let hasFootprint = false;

  for (const entry of loadedEntries) {
    const modelType = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
    if (modelType === "vlm") {
      caps.add("llm");
      caps.add("vision");
    } else if (modelType === "embeddings") {
      caps.add("embeddings");
    } else {
      caps.add("llm");
    }

    const ctxLen =
      typeof entry.loaded_context_length === "number" && entry.loaded_context_length > 0
        ? entry.loaded_context_length
        : typeof entry.max_context_length === "number" && entry.max_context_length > 0
          ? entry.max_context_length
          : undefined;
    if (ctxLen && (!detectedContextWindow || ctxLen > detectedContextWindow)) {
      detectedContextWindow = ctxLen;
    }

    const est = estimateModelFootprintGbFromMetadata({
      modelId: entry.id,
      quantization: entry.quantization,
      sizeBytes: entry.size_bytes,
      contextTokens: ctxLen
    });
    if (est !== undefined) {
      totalFootprintGb += est;
      hasFootprint = true;
    }
  }

  // Prioritize LLM/VLM models ahead of pure embeddings models so index 0 is always chat-capable when both are resident
  const orderedLoadedEntries = [...loadedEntries].sort((a, b) => {
    const aIsEmbed = typeof a.type === "string" && a.type.toLowerCase() === "embeddings" ? 1 : 0;
    const bIsEmbed = typeof b.type === "string" && b.type.toLowerCase() === "embeddings" ? 1 : 0;
    return aIsEmbed - bIsEmbed;
  });

  return {
    loadedModels: orderedLoadedEntries.map((item) => item.id.trim()),
    ...(caps.size > 0 ? { detectedCapabilities: Array.from(caps) } : {}),
    ...(detectedContextWindow ? { detectedContextWindow } : {}),
    ...(hasFootprint ? { detectedModelFootprintGb: Math.round(totalFootprintGb * 10) / 10 } : {})
  };
}

export async function detectEndpointModels(
  endpoint: string,
  options: {
    fetchImpl?: FetchAdapter;
    apiKey?: string;
    timeoutMs?: number;
  } = {}
): Promise<EndpointDetectionResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 1500;
  const { baseEndpoint, modelsUrl } = normalizeModelsUrl(endpoint);
  const originRoot = normalizeOpenAiOriginUrl(baseEndpoint);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.apiKey) {
      headers.authorization = `Bearer ${options.apiKey}`;
    }

    // 1. Check LM Studio `/api/v0/models` (only authoritative when explicit `state` fields exist)
    try {
      const lmsRes = await fetchFn(`${originRoot}/api/v0/models`, {
        method: "GET",
        headers,
        signal: controller.signal
      });
      if (lmsRes.ok) {
        const lmsJson = await lmsRes.json();
        const lmsDetected = extractLmStudioV0LoadedModels(lmsJson);
        if (lmsDetected !== null) {
          return {
            endpoint: baseEndpoint,
            reachable: true,
            source: "lmstudio_v0",
            loadedModels: lmsDetected.loadedModels,
            ...(lmsDetected.detectedCapabilities
              ? { detectedCapabilities: lmsDetected.detectedCapabilities }
              : {}),
            ...(lmsDetected.detectedContextWindow
              ? { detectedContextWindow: lmsDetected.detectedContextWindow }
              : {}),
            ...(lmsDetected.detectedModelFootprintGb !== undefined
              ? { detectedModelFootprintGb: lmsDetected.detectedModelFootprintGb }
              : {})
          };
        }
      }
    } catch {
      // Ignore if server doesn't expose LM Studio v0 API
    }

    // 2. Check Ollama `/api/ps` (lists ONLY currently resident VRAM models, not cold on-disk models)
    try {
      const ollamaRes = await fetchFn(`${originRoot}/api/ps`, {
        method: "GET",
        headers,
        signal: controller.signal
      });
      if (ollamaRes.ok) {
        const ollamaJson = await ollamaRes.json();
        const ollamaLoaded = extractOllamaPsModels(ollamaJson);
        if (ollamaLoaded !== null) {
          return {
            endpoint: baseEndpoint,
            reachable: true,
            source: "ollama_ps",
            loadedModels: ollamaLoaded.models,
            detectedCapabilities: ["llm"],
            ...(ollamaLoaded.footprintGb !== undefined
              ? { detectedModelFootprintGb: ollamaLoaded.footprintGb }
              : {})
          };
        }
      }
    } catch {
      // Ignore if server doesn't expose Ollama /api/ps
    }

    // 3. Fallback: strictly GET /v1/models — never POST or trigger silent VRAM model loads
    const res = await fetchFn(modelsUrl, {
      method: "GET",
      headers,
      signal: controller.signal
    });

    if (!res.ok) {
      return {
        endpoint: baseEndpoint,
        reachable: false,
        loadedModels: [],
        error: `HTTP ${res.status}`
      };
    }

    const json = await res.json();
    const loadedModels = extractLoadedModelIds(json);
    const isSttModelId = (id: string) =>
      /\b(?:whisper|faster-whisper|speaches|stt|asr)\b/i.test(id);
    const isTtsModelId = (id: string) =>
      /\b(?:tts|kokoro|piper|bark|chatterbox|eleven)\b/i.test(id);
    const isEmbeddingModelId = (id: string) =>
      /\b(?:embed|embedding|bge-|nomic-embed|text-embedding)\b/i.test(id);
    const hasSttModel = loadedModels.some(isSttModelId);
    const hasTtsModel = loadedModels.some(isTtsModelId);
    const hasEmbeddingModel = loadedModels.some(isEmbeddingModelId);
    const hasLlmModel = loadedModels.some(
      (id) => !isSttModelId(id) && !isTtsModelId(id) && !isEmbeddingModelId(id)
    );
    const detectedCapabilities: NodeCapability[] = [];
    if (hasLlmModel || (loadedModels.length === 0 && !hasSttModel && !hasTtsModel)) {
      detectedCapabilities.push("llm");
    }
    if (hasEmbeddingModel) detectedCapabilities.push("embeddings");
    if (hasSttModel) detectedCapabilities.push("stt");
    if (hasTtsModel) detectedCapabilities.push("tts");
    if (detectedCapabilities.length === 0) detectedCapabilities.push("llm");
    const detectedModelFootprintGb = extractOpenAiModelsFootprintGb(json);
    return {
      endpoint: baseEndpoint,
      reachable: true,
      source: "openai_v1",
      loadedModels,
      detectedCapabilities,
      ...(detectedModelFootprintGb !== undefined ? { detectedModelFootprintGb } : {})
    };
  } catch (err) {
    return {
      endpoint: baseEndpoint,
      reachable: false,
      loadedModels: [],
      error: err instanceof Error ? err.message : String(err)
    };
  } finally {
    clearTimeout(timer);
  }
}

function suggestNameForPort(host: string, port: number): string {
  const hostLabel = host === "127.0.0.1" || host === "localhost" ? "Local" : host;
  switch (port) {
    case 1234:
      return `${hostLabel} · LM Studio (${port})`;
    case 11434:
      return `${hostLabel} · Ollama (${port})`;
    case 8080:
    case 8888:
      return `${hostLabel} · Local AI Server (${port})`;
    case 8000:
      return `${hostLabel} · vLLM (${port})`;
    case 8188:
      return `${hostLabel} · ComfyUI (${port})`;
    case 9000:
      return `${hostLabel} · Whisper STT (${port})`;
    default:
      return `${hostLabel} · OpenAI-Compat (${port})`;
  }
}

interface ParsedProbeTarget {
  host: string;
  port: number;
  explicitEndpoint?: string;
}

function parseProbeHostTargets(rawEntry: string, defaultPorts: number[]): ParsedProbeTarget[] {
  const trimmed = rawEntry.trim();
  if (!trimmed) return [];

  // Handle full URL entries like `http://192.168.4.90:8888/v1` or `http://192.168.4.90:8888`
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const port = parsed.port
        ? Number(parsed.port)
        : parsed.protocol === "https:"
          ? 443
          : 80;
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return [
          {
            host: parsed.hostname,
            port,
            explicitEndpoint: trimmed
          }
        ];
      }
    } catch {
      return [];
    }
  }

  // Handle `host:port` or `host:port/v1` without `http://` scheme
  const withoutPath = trimmed.split("/")[0] ?? trimmed;
  const colonIdx = withoutPath.lastIndexOf(":");
  if (colonIdx > 0 && !withoutPath.startsWith("[")) {
    const hostPart = withoutPath.slice(0, colonIdx).trim();
    const portNum = Number(withoutPath.slice(colonIdx + 1).trim());
    if (hostPart && Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
      return [
        {
          host: hostPart,
          port: portNum,
          explicitEndpoint: `http://${trimmed}`
        }
      ];
    }
  }

  // Bare hostname / IP: probe all configured ports
  return defaultPorts
    .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535)
    .map((port) => ({ host: withoutPath, port }));
}

export async function probeLocalAndLanPorts(
  input: ProbePortsInput = {},
  options: { fetchImpl?: FetchAdapter } = {}
): Promise<DiscoveredEndpoint[]> {
  const hosts = input.hosts && input.hosts.length > 0 ? input.hosts : ["127.0.0.1"];
  const ports = input.ports && input.ports.length > 0 ? input.ports : DEFAULT_LOCAL_AI_PORTS;
  const timeoutMs = input.timeoutMs ?? 1200;

  const seenEndpoints = new Set<string>();
  const targets: ParsedProbeTarget[] = [];
  for (const rawHost of hosts) {
    for (const t of parseProbeHostTargets(rawHost, ports)) {
      const key = t.explicitEndpoint
        ? normalizeModelsUrl(t.explicitEndpoint).baseEndpoint
        : `http://${t.host}:${t.port}/v1`;
      if (!seenEndpoints.has(key)) {
        seenEndpoints.add(key);
        targets.push(t);
      }
    }
  }

  const results = await Promise.all(
    targets.map(async ({ host, port, explicitEndpoint }): Promise<DiscoveredEndpoint | null> => {
      const endpoint = explicitEndpoint ?? `http://${host}:${port}/v1`;
      const detected = await detectEndpointModels(endpoint, {
        fetchImpl: options.fetchImpl,
        timeoutMs
      });
      if (!detected.reachable) return null;
      return {
        host,
        port,
        endpoint: detected.endpoint,
        loadedModels: detected.loadedModels,
        suggestedName: suggestNameForPort(host, port),
        capabilities: detected.detectedCapabilities ?? ["llm"],
        ...(detected.detectedContextWindow
          ? { detectedContextWindow: detected.detectedContextWindow }
          : {})
      };
    })
  );

  return results.filter((r): r is DiscoveredEndpoint => r !== null);
}
