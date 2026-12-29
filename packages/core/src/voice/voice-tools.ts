import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Tool } from "@earendil-works/pi-ai";
import {
  normalizeOpenAiBaseUrl,
  normalizeOpenAiOriginUrl,
  resolveNodeApiKey
} from "../fleet/http-completion.js";
import type { FetchAdapter } from "../fleet/types.js";
import {
  TurnInterruptedError,
  type AgentHostConfig,
  type AudioClipAttachment,
  type HardwareNodeConfig
} from "../types.js";

export interface TranscribeAudioInput {
  audioBase64: string;
  mimeType?: string;
  filename?: string;
  language?: string;
  nodeId?: string;
  workspaceId?: string;
  sessionId?: string;
  confirmCloud?: boolean;
}

export interface TranscribeAudioResult {
  text: string;
  nodeId: string;
  modelId: string;
}

export interface SynthesizeSpeechInput {
  text: string;
  voice?: string;
  format?: "mp3" | "wav" | "ogg";
  nodeId?: string;
}

export type SynthesizeSpeechResult =
  | { ok: true; clip: AudioClipAttachment }
  | { ok: false; hint: string };

export function getSpeakToolDefinition(): Tool {
  return {
    name: "speak",
    description:
      "Synthesize spoken audio (TTS) via the configured TTS Hardware Node and attach an inline playable audio clip to the assistant's reply.",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "The text to speak aloud."
        },
        voice: {
          type: "string",
          description:
            "Optional voice name supported by the configured TTS server (e.g., alloy, nova)."
        }
      },
      required: ["text"]
    } as unknown as Tool["parameters"]
  };
}

function normalizeEndpointPath(endpoint: string, suffix: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (trimmed.endsWith(suffix)) return trimmed;
  return `${normalizeOpenAiBaseUrl(trimmed)}${suffix}`;
}

export function resolveSttNode(
  config: AgentHostConfig,
  nodes: HardwareNodeConfig[],
  explicitNodeId?: string,
  options: { isLocalOnly?: boolean; workspaceId?: string } = {}
): HardwareNodeConfig | undefined {
  const allStt = nodes.filter((n) => n.capabilities.includes("stt"));
  const explicitId = explicitNodeId?.trim();
  if (explicitId) {
    const exact = allStt.find((n) => n.id === explicitId);
    if (exact) {
      if (options.isLocalOnly && exact.isCloud) {
        throw new Error(
          `Cloud STT Hardware Node "${exact.name}" is blocked in Local-Only Workspace "${options.workspaceId ?? "local"}".`
        );
      }
      return exact;
    }
  }

  const configuredId = config.sttNodeId?.trim();
  if (configuredId) {
    const configured = allStt.find((n) => n.id === configuredId);
    if (configured) {
      if (options.isLocalOnly && configured.isCloud) {
        const localFallback = allStt.find((n) => !n.isCloud);
        if (localFallback) return localFallback;
        throw new Error(
          `Cloud STT Hardware Node "${configured.name}" is blocked in Local-Only Workspace "${options.workspaceId ?? "local"}". Configure a local Whisper STT node or Managed Sidecar.`
        );
      }
      return configured;
    }
  }

  const localStt = allStt.find((n) => !n.isCloud);
  if (localStt) return localStt;

  const cloudStt = allStt.find((n) => Boolean(n.isCloud));
  if (cloudStt && options.isLocalOnly) {
    throw new Error(
      `Cloud STT Hardware Node "${cloudStt.name}" is blocked in Local-Only Workspace "${options.workspaceId ?? "local"}". Enable the Built-in Whisper Sidecar or register a local STT node.`
    );
  }
  return cloudStt;
}

export function resolveTtsNode(
  config: AgentHostConfig,
  nodes: HardwareNodeConfig[],
  options: { isLocalOnly?: boolean; explicitNodeId?: string } = {}
): HardwareNodeConfig | undefined {
  const eligible = nodes.filter(
    (n) => n.capabilities.includes("tts") && (!options.isLocalOnly || !n.isCloud)
  );
  const targetId = options.explicitNodeId?.trim() || config.ttsNodeId?.trim();
  if (targetId) {
    const exact = eligible.find((n) => n.id === targetId);
    if (exact) return exact;
  }
  return eligible.find((n) => !n.isCloud) ?? eligible[0];
}

export async function transcribeAudioWithNode(
  input: TranscribeAudioInput,
  deps: {
    config: AgentHostConfig;
    nodes: HardwareNodeConfig[];
    isLocalOnly?: boolean;
    workspaceId?: string;
    fetchImpl?: FetchAdapter;
    authorizeCloudStt?: (
      node: HardwareNodeConfig,
      modelId: string
    ) => Promise<"approved" | "denied" | "interrupted">;
  }
): Promise<TranscribeAudioResult> {
  const node = resolveSttNode(deps.config, deps.nodes, input.nodeId, {
    isLocalOnly: deps.isLocalOnly,
    workspaceId: deps.workspaceId ?? input.workspaceId
  });
  if (!node) {
    throw new Error(
      deps.isLocalOnly
        ? `No local STT Hardware Node is configured for Local-Only Workspace "${deps.workspaceId ?? input.workspaceId ?? "local"}". Enable the Built-in Whisper Sidecar in Setup Wizard or add a local STT Hardware Node.`
        : "No STT Hardware Node is configured yet. Enable the Built-in Whisper Sidecar in Setup Wizard or add an STT Hardware Node in Nodes."
    );
  }

  if (deps.isLocalOnly && node.isCloud) {
    throw new Error(
      `Cloud STT Hardware Node "${node.name}" is blocked in Local-Only Workspace "${deps.workspaceId ?? input.workspaceId ?? "local"}".`
    );
  }

  const audioBase64 = (input.audioBase64 ?? "").trim();
  if (!audioBase64) {
    throw new Error("Audio payload is empty.");
  }

  const modelId = node.defaultModel || node.loadedModels[0] || "whisper-1";

  if (node.isCloud && deps.authorizeCloudStt) {
    const decision = await deps.authorizeCloudStt(node, modelId);
    if (decision !== "approved") {
      throw new Error(
        `Cloud STT transcription on "${node.name}" was declined or cancelled under the Cloud Confirmation Gate.`
      );
    }
  }

  const rawBytes = Buffer.from(audioBase64, "base64");
  const mimeType = input.mimeType?.trim() || "audio/webm";
  const filename = input.filename?.trim() || "dictation.webm";
  const url = normalizeEndpointPath(node.endpoint, "/audio/transcriptions");

  function buildForm(includeResponseFormatJson: boolean): FormData {
    const f = new FormData();
    f.append("file", new Blob([rawBytes], { type: mimeType }), filename);
    f.append("model", modelId);
    if (includeResponseFormatJson) {
      f.append("response_format", "json");
    }
    if (input.language?.trim()) {
      f.append("language", input.language.trim());
    }
    return f;
  }

  const headers: Record<string, string> = {};
  const resolvedSttKey = resolveNodeApiKey(node);
  if (resolvedSttKey) {
    headers.authorization = `Bearer ${resolvedSttKey}`;
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  let res = await fetchFn(url, {
    method: "POST",
    headers,
    body: buildForm(false)
  });

  // Seamless whisper.cpp fallback: default `whisper-server` serves `/inference` unless `--inference-path /v1/audio/transcriptions` was set
  if (!res.ok && !node.isCloud && (res.status === 404 || res.status === 405 || res.status === 501)) {
    const inferenceUrl = `${normalizeOpenAiOriginUrl(node.endpoint)}/inference`;
    if (inferenceUrl !== url) {
      const fallbackRes = await fetchFn(inferenceUrl, {
        method: "POST",
        headers,
        body: buildForm(true)
      });
      if (fallbackRes.ok) {
        res = fallbackRes;
      }
    }
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `STT transcription failed on ${node.name} (HTTP ${res.status}): ${errText.slice(0, 180)}`
    );
  }

  const contentType = res.headers.get("content-type") ?? "";
  let transcribed = "";
  if (contentType.includes("application/json")) {
    const parsed = (await res.json()) as { text?: unknown };
    transcribed = typeof parsed.text === "string" ? parsed.text.trim() : "";
  } else {
    transcribed = (await res.text()).trim();
  }

  return {
    text: transcribed,
    nodeId: node.id,
    modelId
  };
}

function extensionForMime(mimeType: string, fallback: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("wav")) return ".wav";
  if (lower.includes("ogg")) return ".ogg";
  if (lower.includes("mpeg") || lower.includes("mp3")) return ".mp3";
  return fallback.startsWith(".") ? fallback : `.${fallback}`;
}

export async function synthesizeSpeechWithNode(
  input: SynthesizeSpeechInput,
  deps: {
    homeDir: string;
    config: AgentHostConfig;
    nodes: HardwareNodeConfig[];
    isLocalOnly?: boolean;
    fetchImpl?: FetchAdapter;
    signal?: AbortSignal;
    authorizeCloudTts?: (
      node: HardwareNodeConfig,
      modelId: string
    ) => Promise<"approved" | "denied" | "interrupted">;
  }
): Promise<SynthesizeSpeechResult> {
  const text = (input.text ?? "").trim();
  if (!text) {
    return { ok: false, hint: "speak requires non-empty text to synthesize." };
  }

  if (deps.isLocalOnly && input.nodeId?.trim()) {
    const explicit = deps.nodes.find(
      (n) => n.id === input.nodeId!.trim() && n.capabilities.includes("tts")
    );
    if (explicit?.isCloud) {
      return {
        ok: false,
        hint: `Cloud TTS Hardware Node "${explicit.name}" is blocked in this Local-Only Workspace.`
      };
    }
  }

  const node = resolveTtsNode(deps.config, deps.nodes, {
    isLocalOnly: deps.isLocalOnly,
    explicitNodeId: input.nodeId
  });
  if (!node) {
    return {
      ok: false,
      hint: deps.isLocalOnly
        ? "No local TTS Hardware Node is configured for this Local-Only Workspace. Register a local Hardware Node with the 'tts' capability (/v1/audio/speech) in the Nodes view to enable spoken audio playback."
        : "No TTS Hardware Node is configured yet. Add a Hardware Node with the 'tts' capability (pointing to an OpenAI-compatible /v1/audio/speech endpoint such as Kokoro, Piper, or ElevenLabs) in the Nodes view to enable spoken audio playback."
    };
  }

  const modelId = node.defaultModel || node.loadedModels[0] || "tts-1";

  if (node.isCloud && deps.authorizeCloudTts) {
    const gate = await deps.authorizeCloudTts(node, modelId);
    if (gate === "interrupted" || deps.signal?.aborted) {
      throw new TurnInterruptedError();
    }
    if (gate === "denied") {
      return {
        ok: false,
        hint: `Cloud TTS synthesis on "${node.name}" was declined by the user.`
      };
    }
  }

  const voice = input.voice?.trim() || "alloy";
  const format = input.format ?? "mp3";
  const url = normalizeEndpointPath(node.endpoint, "/audio/speech");

  const headers: Record<string, string> = {
    "content-type": "application/json"
  };
  const resolvedTtsKey = resolveNodeApiKey(node);
  if (resolvedTtsKey) {
    headers.authorization = `Bearer ${resolvedTtsKey}`;
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  const res = await fetchFn(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: modelId,
      input: text,
      voice,
      response_format: format
    }),
    signal: deps.signal
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      hint: `TTS synthesis failed on ${node.name} (HTTP ${res.status}): ${errText.slice(0, 180)}`
    };
  }

  const mimeType =
    res.headers.get("content-type")?.split(";")[0]?.trim() ||
    (format === "wav" ? "audio/wav" : format === "ogg" ? "audio/ogg" : "audio/mpeg");
  const audioBytes = Buffer.from(await res.arrayBuffer());
  const clipId = `tts_${crypto.randomUUID()}`;
  const ext = extensionForMime(mimeType, format);
  const fileName = `${clipId}${ext}`;
  const audioDir = path.join(deps.homeDir, "artifacts", "audio");
  fs.mkdirSync(audioDir, { recursive: true });
  fs.writeFileSync(path.join(audioDir, fileName), audioBytes);

  return {
    ok: true,
    clip: {
      id: clipId,
      clipId,
      filename: fileName,
      fileName,
      mimeType,
      text,
      nodeId: node.id,
      modelId,
      voice
    }
  };
}

export function resolveAudioArtifactPath(homeDir: string, filename: string): string | null {
  const safeName = path.basename(filename);
  if (!safeName || safeName !== filename || safeName.includes("..")) {
    return null;
  }
  const audioDir = path.resolve(homeDir, "artifacts", "audio");
  const fullPath = path.resolve(audioDir, safeName);
  if (!fullPath.startsWith(audioDir)) return null;
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null;
  return fullPath;
}
