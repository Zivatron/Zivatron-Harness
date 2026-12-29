import fs from "node:fs";
import path from "node:path";
import type { HardwareNodeConfig, NodeCapability } from "../types.js";

const VALID_CAPABILITIES = new Set<NodeCapability>([
  "llm",
  "vision",
  "embeddings",
  "stt",
  "tts",
  "image",
  "video",
  "doc",
  "ocr",
  "custom"
]);

const VALID_TIERS = new Set<HardwareNodeConfig["tier"]>(["small", "medium", "large"]);

function nodeApiKeyEnvName(nodeId: string): string {
  const safe = nodeId
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `ZIVATRON_NODE_API_KEY_${safe || "NODE"}`;
}

function readDotEnvMap(envPath: string): Record<string, string> {
  if (!fs.existsSync(envPath)) return {};
  const map: Record<string, string> = {};
  try {
    const content = fs.readFileSync(envPath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (k) map[k] = v;
    }
  } catch {
    // ignore unreadable .env
  }
  return map;
}

function upsertDotEnvEntry(envPath: string, key: string, value: string): void {
  const lines = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, "utf8").split(/\r?\n/)
    : [];
  const escaped = /[\s#"']/.test(value) ? JSON.stringify(value) : value;
  const entry = `${key}=${escaped}`;
  let replaced = false;
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith(`${key}=`)) {
      replaced = true;
      return entry;
    }
    return line;
  });
  if (!replaced) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
      nextLines.splice(nextLines.length - 1, 0, entry);
    } else {
      nextLines.push(entry);
    }
  }
  const output = nextLines.filter((l, i, arr) => !(i === arr.length - 1 && l === "")).join("\n") + "\n";
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, output, "utf8");
}

export function sanitizeNodeConfig(input: Partial<HardwareNodeConfig>): HardwareNodeConfig {
  const id = (input.id ?? "").trim();
  if (!id) {
    throw new Error("Hardware Node id is required");
  }
  const name = (input.name ?? id).trim();
  const shortName = (input.shortName ?? name).trim();
  const endpoint = (input.endpoint ?? "").trim().replace(/\/+$/, "");
  if (!endpoint) {
    throw new Error("Hardware Node endpoint URL is required");
  }

  const rawCaps = Array.isArray(input.capabilities) ? input.capabilities : ["llm"];
  const capabilities = rawCaps.filter((c): c is NodeCapability =>
    VALID_CAPABILITIES.has(c as NodeCapability)
  );
  if (capabilities.length === 0) {
    capabilities.push("llm");
  }

  const tier = VALID_TIERS.has(input.tier as HardwareNodeConfig["tier"])
    ? (input.tier as HardwareNodeConfig["tier"])
    : "medium";

  const loadedModels = Array.isArray(input.loadedModels)
    ? input.loadedModels.map((m) => String(m).trim()).filter(Boolean)
    : [];
  const defaultModel = (input.defaultModel ?? loadedModels[0] ?? "").trim();
  if (defaultModel && !loadedModels.includes(defaultModel)) {
    loadedModels.unshift(defaultModel);
  }

  const contextWindow =
    typeof input.contextWindow === "number" && Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? Math.floor(input.contextWindow)
      : 32768;

  const maxSlots =
    typeof input.maxSlots === "number" && Number.isFinite(input.maxSlots) && input.maxSlots >= 1
      ? Math.floor(input.maxSlots)
      : 1;

  const vramCapacityGb =
    typeof input.vramCapacityGb === "number" &&
    Number.isFinite(input.vramCapacityGb) &&
    input.vramCapacityGb > 0
      ? Math.round(input.vramCapacityGb * 10) / 10
      : undefined;

  const modelVramGb =
    typeof input.modelVramGb === "number" &&
    Number.isFinite(input.modelVramGb) &&
    input.modelVramGb > 0
      ? Math.round(input.modelVramGb * 10) / 10
      : undefined;

  return {
    id,
    name,
    shortName,
    endpoint,
    capabilities,
    defaultModel,
    loadedModels,
    contextWindow,
    maxSlots,
    tier,
    ...(vramCapacityGb !== undefined ? { vramCapacityGb } : {}),
    ...(modelVramGb !== undefined ? { modelVramGb } : {}),
    isCloud: Boolean(input.isCloud),
    selectableAsPrimary: input.selectableAsPrimary ?? true,
    ...(input.apiKeyEnv ? { apiKeyEnv: input.apiKeyEnv } : {}),
    ...(input.apiKey ? { apiKey: input.apiKey } : {})
  };
}

export interface NodeRegistry {
  listNodes(): HardwareNodeConfig[];
  getNode(id: string): HardwareNodeConfig | undefined;
  upsertNode(node: Partial<HardwareNodeConfig>): HardwareNodeConfig;
  deleteNode(id: string): boolean;
}

export function createNodeRegistry(nodesPath: string): NodeRegistry {
  const hostEnvPath = path.join(path.dirname(nodesPath), ".env");

  function readRawAll(): HardwareNodeConfig[] {
    if (!fs.existsSync(nodesPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(nodesPath, "utf8")) as
      | HardwareNodeConfig[]
      | { nodes: HardwareNodeConfig[] };
    const list = Array.isArray(parsed) ? parsed : parsed.nodes;
    return Array.isArray(list) ? list : [];
  }

  function hydrateApiKeys(nodes: HardwareNodeConfig[]): HardwareNodeConfig[] {
    const envMap = readDotEnvMap(hostEnvPath);
    return nodes.map((node) => {
      if (node.apiKeyEnv) {
        const resolved = envMap[node.apiKeyEnv] ?? process.env[node.apiKeyEnv];
        if (resolved) {
          return { ...node, apiKey: resolved };
        }
      }
      return node;
    });
  }

  function writeAll(nodes: HardwareNodeConfig[]): void {
    // Strip plaintext apiKey before persisting nodes.json when apiKeyEnv is set
    const persisted = nodes.map((n) => {
      if (n.apiKeyEnv) {
        const { apiKey: _omitted, ...rest } = n;
        return rest;
      }
      return n;
    });
    fs.writeFileSync(nodesPath, JSON.stringify({ nodes: persisted }, null, 2) + "\n", "utf8");
  }

  return {
    listNodes() {
      return hydrateApiKeys(readRawAll());
    },
    getNode(id: string) {
      return hydrateApiKeys(readRawAll()).find((n) => n.id === id);
    },
    upsertNode(input: Partial<HardwareNodeConfig>) {
      const nodes = readRawAll();
      const existingIdx = nodes.findIndex((n) => n.id === input.id);
      const existing = existingIdx >= 0 ? nodes[existingIdx] : undefined;

      let apiKeyEnv = input.apiKeyEnv ?? existing?.apiKeyEnv;
      const incomingApiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
      if (incomingApiKey && input.id) {
        apiKeyEnv = apiKeyEnv || nodeApiKeyEnvName(input.id);
        upsertDotEnvEntry(hostEnvPath, apiKeyEnv, incomingApiKey);
      }

      const mergedInput: Partial<HardwareNodeConfig> = existing
        ? {
            ...existing,
            ...input,
            apiKeyEnv,
            apiKey: incomingApiKey ? undefined : existing.apiKey
          }
        : {
            ...input,
            apiKeyEnv,
            apiKey: incomingApiKey ? undefined : input.apiKey
          };

      const sanitized = sanitizeNodeConfig(mergedInput);
      if (apiKeyEnv) {
        delete sanitized.apiKey;
      }

      if (existingIdx >= 0) {
        nodes[existingIdx] = sanitized;
      } else {
        nodes.push(sanitized);
      }
      writeAll(nodes);

      return incomingApiKey ? { ...sanitized, apiKey: incomingApiKey } : hydrateApiKeys([sanitized])[0];
    },
    deleteNode(id: string) {
      const nodes = readRawAll();
      const next = nodes.filter((n) => n.id !== id);
      if (next.length === nodes.length) return false;
      writeAll(next);
      return true;
    }
  };
}
