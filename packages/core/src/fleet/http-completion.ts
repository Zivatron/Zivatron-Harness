import { stripReasoningTraces } from "../evolve/turn-filter.js";
import type { HardwareNodeConfig } from "../types.js";
import type { FetchAdapter } from "./types.js";

/**
 * Resolves a Hardware Node's bearer API key from either `node.apiKey` or `process.env[node.apiKeyEnv]`.
 */
export function resolveNodeApiKey(node: HardwareNodeConfig): string | undefined {
  const direct = node.apiKey?.trim();
  if (direct) return direct;
  if (node.apiKeyEnv) {
    const fromEnv = process.env[node.apiKeyEnv]?.trim();
    if (fromEnv) return fromEnv;
  }
  return undefined;
}

/**
 * Builds standard JSON + optional Bearer authorization headers for a Hardware Node.
 */
export function resolveNodeAuthHeaders(node: HardwareNodeConfig): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json"
  };
  const token = resolveNodeApiKey(node);
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Normalizes an OpenAI-compatible endpoint to its origin/root URL (stripping trailing slashes, `/chat/completions`, and `/v1`).
 */
export function normalizeOpenAiOriginUrl(endpoint: string): string {
  return endpoint
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/i, "")
    .replace(/\/models$/i, "")
    .replace(/\/v\d+$/i, "");
}

/**
 * Normalizes an OpenAI-compatible endpoint to its `/v1` base URL (stripping trailing `/chat/completions` if present).
 */
export function normalizeOpenAiBaseUrl(endpoint: string): string {
  const clean = endpoint.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
  if (/\/v\d+$/i.test(clean)) {
    return clean;
  }
  return `${clean}/v1`;
}

/**
 * Normalizes an OpenAI-compatible endpoint to `<base>/v1/chat/completions`.
 */
export function buildChatCompletionsUrl(endpoint: string): string {
  const clean = endpoint.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(clean)) {
    return clean;
  }
  return `${normalizeOpenAiBaseUrl(clean)}/chat/completions`;
}

/**
 * Normalizes a System One decision endpoint to `<base>/v1/systemone`.
 */
export function buildSystemOneUrl(endpoint: string): string {
  const clean = endpoint.trim().replace(/\/+$/, "");
  if (/\/systemone$/i.test(clean)) {
    return clean;
  }
  return `${normalizeOpenAiBaseUrl(clean)}/systemone`;
}

/**
 * Parses an OpenAI-compatible completion payload supporting both JSON (`application/json`)
 * and streaming SSE (`text/event-stream` / `data:` frames).
 */
export function parseOpenAiCompletionBody(rawBody: string, contentType = ""): string {
  const trimmed = rawBody.trim();
  if (!trimmed) return "";
  if (contentType.includes("text/event-stream") || trimmed.startsWith("data:")) {
    let acc = "";
    for (const line of rawBody.split(/\r?\n/)) {
      const l = line.trim();
      if (!l.startsWith("data:")) continue;
      const dataStr = l.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") continue;
      try {
        const chunk = JSON.parse(dataStr) as {
          choices?: Array<{
            delta?: { content?: string };
            message?: { content?: string };
          }>;
        };
        const piece =
          chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content ?? "";
        if (piece) acc += piece;
      } catch {
        // ignore non-JSON SSE comments
      }
    }
    return acc;
  }

  try {
    const parsed = JSON.parse(trimmed) as {
      choices?: Array<{
        message?: { content?: string };
        delta?: { content?: string };
        text?: string;
      }>;
    };
    return (
      parsed.choices?.[0]?.message?.content ??
      parsed.choices?.[0]?.delta?.content ??
      parsed.choices?.[0]?.text ??
      ""
    );
  } catch {
    return trimmed;
  }
}

export interface CallOpenAiCompatibleCompletionParams {
  node: HardwareNodeConfig;
  modelId: string;
  messages: Array<Record<string, unknown>>;
  temperature?: number;
  maxTokens?: number;
  fetchImpl?: FetchAdapter;
  signal?: AbortSignal;
  stripReasoning?: boolean;
}

/**
 * Shared HTTP completion helper supporting `apiKey` + `apiKeyEnv`, `/v1/chat/completions` URL normalization,
 * JSON & SSE response parsing, and `stripReasoningTraces`.
 */
export async function callOpenAiCompatibleChatCompletion(
  params: CallOpenAiCompatibleCompletionParams
): Promise<string> {
  const fetchFn: FetchAdapter = params.fetchImpl ?? ((url, init) => fetch(url, init));
  const url = buildChatCompletionsUrl(params.node.endpoint);
  const headers = resolveNodeAuthHeaders(params.node);

  const res = await fetchFn(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: params.modelId,
      stream: false,
      temperature: params.temperature ?? 0.1,
      ...(typeof params.maxTokens === "number" ? { max_tokens: params.maxTokens } : {}),
      messages: params.messages
    }),
    signal: params.signal
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `Hardware Node ${params.node.name} returned HTTP ${res.status}: ${errBody.slice(0, 180)}`
    );
  }

  const rawBody = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  const text = parseOpenAiCompletionBody(rawBody, contentType);
  return params.stripReasoning === false ? text : stripReasoningTraces(text);
}
