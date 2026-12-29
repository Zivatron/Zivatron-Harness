import React, { useState } from "react";
import type {
  DiscoveredEndpointInfo,
  EndpointDetectInfo,
  FleetTelemetryInfo,
  HardwareNodeInfo,
  NodeCapability,
  NodeLiveTelemetryInfo
} from "../acp-client.ts";

const ALL_CAPABILITIES: readonly NodeCapability[] = [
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
] as const;

const CLOUD_PRESETS = [
  {
    id: "openai-cloud",
    name: "OpenAI Cloud",
    shortName: "OpenAI",
    endpoint: "https://api.openai.com/v1",
    defaultModel: "gpt-4o",
    capabilities: ["llm", "vision", "embeddings", "stt", "tts", "image"] as NodeCapability[],
    tier: "large" as const,
    contextWindow: 128000
  },
  {
    id: "anthropic-cloud",
    name: "Anthropic Cloud",
    shortName: "Anthropic",
    endpoint: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4",
    capabilities: ["llm", "vision"] as NodeCapability[],
    tier: "large" as const,
    contextWindow: 200000
  },
  {
    id: "gemini-cloud",
    name: "Gemini",
    shortName: "Gemini",
    endpoint: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-pro",
    capabilities: ["llm", "vision", "doc", "ocr", "image"] as NodeCapability[],
    tier: "large" as const,
    contextWindow: 1000000
  },
  {
    id: "elevenlabs-cloud",
    name: "ElevenLabs",
    shortName: "ElevenLabs",
    endpoint: "https://api.elevenlabs.io/v1",
    defaultModel: "eleven_multilingual_v2",
    capabilities: ["tts", "stt"] as NodeCapability[],
    tier: "medium" as const,
    contextWindow: 32768
  },
  {
    id: "openrouter-cloud",
    name: "OpenRouter",
    shortName: "OpenRouter",
    endpoint: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-3.5-sonnet",
    capabilities: ["llm", "vision"] as NodeCapability[],
    tier: "large" as const,
    contextWindow: 128000
  }
];

export interface NodesViewProps {
  nodes: HardwareNodeInfo[];
  telemetry?: FleetTelemetryInfo | null;
  onProbePorts: (input?: { hosts?: string[]; ports?: number[] }) => Promise<DiscoveredEndpointInfo[]>;
  onDetectEndpoint: (endpoint: string, apiKey?: string) => Promise<EndpointDetectInfo>;
  onUpsertNode: (node: Partial<HardwareNodeInfo>) => Promise<void>;
  onDeleteNode: (nodeId: string) => Promise<void>;
  onPollFleet: () => Promise<FleetTelemetryInfo | void>;
}

function slugifyId(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || `node-${Date.now()}`
  );
}

export function NodesView({
  nodes,
  telemetry,
  onProbePorts,
  onDetectEndpoint,
  onUpsertNode,
  onDeleteNode,
  onPollFleet
}: NodesViewProps) {
  const [probing, setProbing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [probeHosts, setProbeHosts] = useState("127.0.0.1");
  const [discovered, setDiscovered] = useState<DiscoveredEndpointInfo[]>([]);
  const [probeStatus, setProbeStatus] = useState<string | null>(null);
  const [refreshStatus, setRefreshStatus] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string>("");
  const [name, setName] = useState("");
  const [endpoint, setEndpoint] = useState("http://127.0.0.1:1234/v1");
  const [tier, setTier] = useState<"small" | "medium" | "large">("medium");
  const [contextWindow, setContextWindow] = useState<number | "">(65536);
  const [maxSlots, setMaxSlots] = useState<number | "">(2);
  const [capabilities, setCapabilities] = useState<NodeCapability[]>(["llm"]);
  const [loadedModels, setLoadedModels] = useState<string[]>([]);
  const [defaultModel, setDefaultModel] = useState("");
  const [isCloud, setIsCloud] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [detectStatus, setDetectStatus] = useState<string | null>(null);
  const [showCloudSection, setShowCloudSection] = useState(false);

  const localNodes = nodes.filter((n) => !n.isCloud);
  const cloudNodes = nodes.filter((n) => n.isCloud);
  const liveById = new Map<string, NodeLiveTelemetryInfo>(
    (telemetry?.nodes ?? []).map((t) => [t.nodeId, t])
  );

  function resetForm() {
    setEditingId("");
    setName("");
    setEndpoint("http://127.0.0.1:1234/v1");
    setTier("medium");
    setContextWindow(65536);
    setMaxSlots(2);
    setCapabilities(["llm"]);
    setLoadedModels([]);
    setDefaultModel("");
    setIsCloud(false);
    setApiKey("");
    setDetectStatus(null);
  }

  function loadNodeIntoForm(n: HardwareNodeInfo) {
    setEditingId(n.id);
    setName(n.name);
    setEndpoint(n.endpoint);
    setTier(n.tier);
    setContextWindow(n.contextWindow);
    setMaxSlots(n.maxSlots);
    setCapabilities([...n.capabilities]);
    setLoadedModels([...n.loadedModels]);
    setDefaultModel(n.defaultModel);
    setIsCloud(Boolean(n.isCloud));
    setApiKey("");
    setDetectStatus(null);
  }

  async function handleProbe(e?: React.FormEvent) {
    e?.preventDefault();
    setProbing(true);
    setProbeStatus("Probing targets…");
    try {
      const hosts = probeHosts
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean);
      const found = await onProbePorts({ hosts });
      setDiscovered(found);
      if (found.length === 0) {
        setProbeStatus(
          `No reachable AI endpoints detected on ${hosts.join(", ") || "127.0.0.1"} (accepts IPs, host:port, or full http://host:port/v1 URLs).`
        );
      } else {
        setProbeStatus(
          `Discovered ${found.length} active endpoint${found.length === 1 ? "" : "s"}. Click "Use Endpoint" below to populate the form.`
        );
      }
    } finally {
      setProbing(false);
    }
  }

  async function handleRefreshFleet() {
    setRefreshing(true);
    setRefreshStatus("Polling configured Hardware Nodes for resident VRAM models…");
    try {
      const snap = await onPollFleet();
      if (snap && snap.nodes) {
        const onlineLocal = snap.nodes.filter((t) => {
          const cfg = nodes.find((n) => n.id === t.nodeId);
          return cfg && !cfg.isCloud && t.status !== "offline";
        });
        const offlineLocal = snap.nodes.filter((t) => {
          const cfg = nodes.find((n) => n.id === t.nodeId);
          return cfg && !cfg.isCloud && t.status === "offline";
        });
        setRefreshStatus(
          `Refreshed ${localNodes.length} local node${localNodes.length === 1 ? "" : "s"}: ${onlineLocal.length} online${offlineLocal.length > 0 ? `, ${offlineLocal.length} offline` : ""}.`
        );
      } else {
        setRefreshStatus("Refreshed loaded models across configured Hardware Nodes.");
      }
    } finally {
      setRefreshing(false);
    }
  }

  async function handleDetect() {
    setDetectStatus("Probing /v1/models (loaded-only)…");
    const res = await onDetectEndpoint(endpoint, apiKey || undefined);
    if (!res.reachable) {
      setDetectStatus(`Unreachable: ${res.error ?? "connection failed"}`);
      return;
    }
    setEndpoint(res.endpoint);
    setLoadedModels(res.loadedModels);
    if (res.detectedCapabilities && res.detectedCapabilities.length > 0) {
      setCapabilities((prev) =>
        Array.from(new Set<NodeCapability>([...prev, ...res.detectedCapabilities!]))
      );
    }
    if (res.detectedContextWindow && res.detectedContextWindow > 0) {
      setContextWindow(res.detectedContextWindow);
    }
    if (res.loadedModels.length > 0) {
      setDefaultModel(res.loadedModels[0]);
      const extraMeta: string[] = [];
      if (res.detectedCapabilities?.includes("vision")) extraMeta.push("Vision VLM");
      if (res.detectedContextWindow) {
        extraMeta.push(`${Math.round(res.detectedContextWindow / 1024)}k ctx`);
      }
      setDetectStatus(
        `Detected ${res.loadedModels.length} loaded model${res.loadedModels.length === 1 ? "" : "s"}: ${res.loadedModels.join(", ")}${extraMeta.length > 0 ? ` (${extraMeta.join(" · ")})` : ""}`
      );
    } else {
      setDetectStatus("Server reachable, but 0 models are currently loaded in VRAM.");
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName || !endpoint.trim()) return;
    const id = editingId || slugifyId(trimmedName);
    const resolvedContextWindow =
      typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
        ? Math.round(contextWindow)
        : 65536;
    const resolvedMaxSlots =
      typeof maxSlots === "number" && Number.isFinite(maxSlots) && maxSlots >= 1
        ? Math.round(maxSlots)
        : 1;
    await onUpsertNode({
      id,
      name: trimmedName,
      shortName: trimmedName.split("·")[0].trim() || trimmedName,
      endpoint: endpoint.trim(),
      capabilities,
      tier,
      contextWindow: resolvedContextWindow,
      maxSlots: resolvedMaxSlots,
      defaultModel: defaultModel.trim() || loadedModels[0] || "",
      loadedModels:
        loadedModels.length > 0
          ? loadedModels
          : defaultModel.trim()
            ? [defaultModel.trim()]
            : [],
      isCloud,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {})
    });
    resetForm();
  }

  function toggleCapability(cap: NodeCapability) {
    setCapabilities((prev) =>
      prev.includes(cap) ? prev.filter((c) => c !== cap) : [...prev, cap]
    );
  }

  return (
    <div className="page-scroll">
      <div className="page-container">
        <div className="page-header">
          <div>
            <h2>Hardware Fleet &amp; Sidecars</h2>
            <p>
              Discover local LAN Hardware Nodes, inspect only currently loaded VRAM models, and
              manage concurrency slots.
            </p>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={refreshing}
              onClick={() => void handleRefreshFleet()}
            >
              {refreshing ? "Refreshing…" : "Refresh Loaded Models"}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={probing}
              onClick={() => void handleProbe()}
            >
              {probing ? "Probing…" : "↻ Probe Localhost & LAN"}
            </button>
          </div>
        </div>

        {refreshStatus && <div className="mono-meta">{refreshStatus}</div>}

        {/* On-Demand Port Probe Bar */}
        <form className="panel-card" onSubmit={(e) => void handleProbe(e)}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap"
            }}
          >
            <div>
              <strong style={{ fontSize: "13.5px" }}>On-Demand Localhost / LAN Port Probe</strong>
              <p className="mono-meta" style={{ marginTop: 2 }}>
                Enter comma-separated IPs, <code>host:port</code>, or full{" "}
                <code>http://host:port/v1</code> URLs and press Enter.
              </p>
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                aria-label="Probe hosts"
                className="ws-create-input"
                style={{ width: 280 }}
                value={probeHosts}
                onChange={(e) => setProbeHosts(e.target.value)}
                placeholder="127.0.0.1, 192.168.4.90:8888"
              />
              <button type="submit" className="btn btn-secondary" disabled={probing}>
                {probing ? "Probing…" : "Probe"}
              </button>
            </div>
          </div>

          {probeStatus && <div className="mono-meta">{probeStatus}</div>}

          {discovered.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {discovered.map((d) => (
                <div key={d.endpoint} className="rack-card">
                  <div className="rack-card-top">
                    <div>
                      <div className="rack-title">{d.suggestedName}</div>
                      <div className="rack-subtitle">
                        {d.endpoint} · Loaded: {d.loadedModels.join(", ") || "none"}
                        {d.capabilities.includes("vision") ? " · Vision" : ""}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setEditingId("");
                        setName(d.suggestedName);
                        setEndpoint(d.endpoint);
                        setLoadedModels(d.loadedModels);
                        setDefaultModel(d.loadedModels[0] ?? "");
                        setCapabilities(
                          d.capabilities && d.capabilities.length > 0
                            ? [...d.capabilities]
                            : ["llm"]
                        );
                        if (d.detectedContextWindow && d.detectedContextWindow > 0) {
                          setContextWindow(d.detectedContextWindow);
                        }
                        setIsCloud(false);
                      }}
                    >
                      Use Endpoint
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </form>

        {/* Add / Edit Hardware Node Form */}
        <form className="panel-card" onSubmit={(e) => void handleSave(e)}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong style={{ fontSize: "14px" }}>
              {editingId ? `Edit Hardware Node (${editingId})` : "Add Hardware Node"}
            </strong>
            {editingId && (
              <button type="button" className="btn btn-secondary" onClick={resetForm}>
                Cancel Edit
              </button>
            )}
          </div>

          <div className="node-form-grid">
            <label className="form-field">
              <span>Node Name</span>
              <input
                aria-label="Node Name"
                className="ws-create-input"
                placeholder="e.g. DGX Spark · TensorFold"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </label>

            <label className="form-field">
              <span>Endpoint URL</span>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  aria-label="Endpoint URL"
                  className="ws-create-input"
                  style={{ flex: 1 }}
                  placeholder="http://192.168.4.90:8888/v1"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  required
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleDetect()}
                >
                  Auto-Detect /v1/models
                </button>
              </div>
            </label>

            <label className="form-field">
              <span>Default Loaded Model</span>
              <input
                aria-label="Default Loaded Model"
                className="ws-create-input"
                placeholder="Qwen3.8-Flash-Next"
                value={defaultModel}
                onChange={(e) => setDefaultModel(e.target.value)}
              />
            </label>

            <label className="form-field">
              <span>Strength / Cost Tier</span>
              <select
                aria-label="Tier"
                className="loadout-select"
                value={tier}
                onChange={(e) => setTier(e.target.value as "small" | "medium" | "large")}
              >
                <option value="small">small (fast local 2B–8B)</option>
                <option value="medium">medium (mid-tier 14B–35B)</option>
                <option value="large">large (heavy orchestrator 70B+ / frontier)</option>
              </select>
            </label>

            <label className="form-field">
              <span>Context Window</span>
              <input
                aria-label="Context Window"
                type="number"
                className="ws-create-input"
                value={contextWindow}
                onChange={(e) =>
                  setContextWindow(e.target.value === "" ? "" : Number(e.target.value))
                }
              />
            </label>

            <label className="form-field">
              <span>Max Concurrency Slots</span>
              <input
                aria-label="Max Concurrency Slots"
                type="number"
                min={1}
                className="ws-create-input"
                value={maxSlots}
                onChange={(e) =>
                  setMaxSlots(e.target.value === "" ? "" : Math.max(1, Number(e.target.value) || 1))
                }
              />
            </label>
          </div>

          {detectStatus && <div className="mono-meta">{detectStatus}</div>}

          <div className="form-field">
            <span>Capabilities</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {ALL_CAPABILITIES.map((cap) => (
                <label
                  key={cap}
                  style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}
                >
                  <input
                    type="checkbox"
                    checked={capabilities.includes(cap)}
                    onChange={() => toggleCapability(cap)}
                  />
                  {cap}
                </label>
              ))}
            </div>
          </div>

          {isCloud && (
            <label className="form-field">
              <span>Cloud API Key (stored on Agent Host only)</span>
              <input
                aria-label="Cloud API Key"
                type="password"
                className="ws-create-input"
                placeholder="sk-..."
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </label>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="submit" className="btn btn-primary">
              Save Hardware Node
            </button>
          </div>
        </form>

        {/* Configured Local Hardware Nodes */}
        <div className="panel-card">
          <strong style={{ fontSize: "14px" }}>Local Hardware Nodes ({localNodes.length})</strong>
          {localNodes.map((n) => {
            const live = liveById.get(n.id);
            const activeModelLabel =
              (live && live.loadedModels.length > 0 ? live.loadedModels[0] : n.defaultModel) ||
              "No model";
            const isOffline = live?.status === "offline";
            return (
              <div className="rack-card" key={n.id}>
                <div className="rack-card-top">
                  <div>
                    <div className="rack-title">{n.name}</div>
                    <div className="rack-subtitle">
                      {n.endpoint} · {activeModelLabel} · Slots: {n.maxSlots} ·{" "}
                      {Math.round(n.contextWindow / 1024)}k ctx
                    </div>
                    <div className="mono-meta" style={{ marginTop: 4 }}>
                      Capabilities: {n.capabilities.join(", ")}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    {live && (
                      <span
                        className={`status-badge ${isOffline ? "badge-warn" : "badge-idle"}`}
                      >
                        {isOffline ? "Offline" : "Online"}
                      </span>
                    )}
                    <label
                      style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}
                    >
                      <span className="mono-meta">Tier</span>
                      <select
                        aria-label={`Tier for ${n.name}`}
                        className="loadout-select"
                        style={{ padding: "2px 6px", fontSize: 12 }}
                        value={n.tier}
                        onChange={(e) =>
                          void onUpsertNode({
                            ...n,
                            tier: e.target.value as "small" | "medium" | "large"
                          })
                        }
                      >
                        <option value="small">small</option>
                        <option value="medium">medium</option>
                        <option value="large">large</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => loadNodeIntoForm(n)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => void onDeleteNode(n.id)}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Low-Key Opt-In Cloud Connectors */}
        <div className="panel-card" style={{ opacity: 0.92 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <strong style={{ fontSize: "13.5px" }}>
                Opt-In Cloud API Connectors ({cloudNodes.length})
              </strong>
              <p className="mono-meta" style={{ marginTop: 2 }}>
                Optional specialty or last-resort connectors — hard-blocked in Local-Only
                Workspaces.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setShowCloudSection((v) => !v)}
            >
              {showCloudSection ? "Hide Cloud Options" : "+ Configure Cloud Connector"}
            </button>
          </div>

          {cloudNodes.map((n) => (
            <div className="rack-card standby-rack" key={n.id}>
              <div className="rack-card-top">
                <div>
                  <div className="rack-title">{n.name}</div>
                  <div className="rack-subtitle">
                    {n.endpoint} · {n.defaultModel} · Cloud Opt-In
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => loadNodeIntoForm(n)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void onDeleteNode(n.id)}
                  >
                    Remove
                  </button>
                </div>
              </div>
            </div>
          ))}

          {showCloudSection && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {CLOUD_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setEditingId(preset.id);
                    setName(preset.name);
                    setEndpoint(preset.endpoint);
                    setDefaultModel(preset.defaultModel);
                    setLoadedModels([preset.defaultModel]);
                    setCapabilities([...preset.capabilities]);
                    setTier(preset.tier);
                    setContextWindow(preset.contextWindow);
                    setMaxSlots(4);
                    setIsCloud(true);
                  }}
                >
                  + {preset.name}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
