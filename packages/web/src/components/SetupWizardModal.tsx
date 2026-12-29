import React, { useEffect, useRef, useState } from "react";
import type {
  AgentHostHardwareSummaryInfo,
  CompleteOnboardingPayload,
  DiscoveredEndpointInfo,
  EndpointDetectInfo,
  FleetTelemetryInfo,
  OnboardingIdentityInfo
} from "../acp-client.ts";
import {
  DecisionModelPresetDropdown,
  resolveRecommendedDecisionModelId
} from "./JevRouterSettingsCard.tsx";

export interface SetupWizardModalProps {
  initialIdentity?: OnboardingIdentityInfo;
  agentHostHardware?: AgentHostHardwareSummaryInfo;
  telemetry?: FleetTelemetryInfo | null;
  autoProbe?: boolean;
  canClose?: boolean;
  onProbePorts: (input?: { hosts?: string[]; ports?: number[] }) => Promise<DiscoveredEndpointInfo[]>;
  onDetectEndpoint?: (endpoint: string) => Promise<EndpointDetectInfo>;
  onComplete: (payload: CompleteOnboardingPayload) => Promise<void>;
  onClose: () => void;
}

function detectBrowserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const HALFTONE_CARD_STYLE: React.CSSProperties = {
  background: "rgba(15, 23, 42, 0.55)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 10,
  padding: "12px 14px",
  display: "flex",
  flexDirection: "column",
  gap: 8
};

export function SetupWizardModal({
  initialIdentity,
  agentHostHardware,
  telemetry,
  autoProbe = true,
  canClose = true,
  onProbePorts,
  onDetectEndpoint,
  onComplete,
  onClose
}: SetupWizardModalProps) {
  const [ownerName, setOwnerName] = useState(initialIdentity?.ownerName ?? "");
  const [organizationName, setOrganizationName] = useState(
    initialIdentity?.organizationName ?? ""
  );
  const [timezone, setTimezone] = useState(
    initialIdentity?.timezone || detectBrowserTimezone()
  );

  const [probeHosts, setProbeHosts] = useState("127.0.0.1");
  const [probing, setProbing] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredEndpointInfo[]>([]);
  const [probeMessage, setProbeMessage] = useState<string | null>(null);

  const [selectedLlm, setSelectedLlm] = useState<{
    endpoint: string;
    model: string;
    name: string;
  } | null>(null);

  const hwRecommendation = resolveRecommendedDecisionModelId({
    agentHostHardware,
    telemetry
  });

  // Built-in Decision Router Sidecar vs custom opt-in
  const [useCustomJev, setUseCustomJev] = useState(false);
  const [jevSidecarPreset, setJevSidecarPreset] = useState<string>(
    hwRecommendation.modelId
  );
  const userTouchedPresetRef = useRef(false);
  useEffect(() => {
    if (!userTouchedPresetRef.current) {
      setJevSidecarPreset(hwRecommendation.modelId);
    }
  }, [hwRecommendation.modelId]);
  const [customJevEndpoint, setCustomJevEndpoint] = useState("http://127.0.0.1:11434/v1");
  const [customJevModel, setCustomJevModel] = useState("");
  const [jevProbeNote, setJevProbeNote] = useState<string | null>(null);

  // Built-in Whisper STT Sidecar vs custom opt-in
  const [useCustomStt, setUseCustomStt] = useState(false);
  const [customSttEndpoint, setCustomSttEndpoint] = useState("http://127.0.0.1:9000/v1");
  const [customSttModel, setCustomSttModel] = useState("");
  const [sttProbeNote, setSttProbeNote] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(true);
  const autoProbedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function handleProbe(hostsOverride?: string) {
    if (!mountedRef.current) return;
    setProbing(true);
    setProbeMessage("Probing localhost & LAN for local LLM and Whisper STT endpoints…");
    try {
      const hosts = (hostsOverride ?? probeHosts)
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean);
      const found = await onProbePorts({ hosts });
      if (!mountedRef.current) return;
      setDiscovered(found);
      if (found.length === 0) {
        setProbeMessage(
          "No existing local AI servers detected on those hosts. Built-in Decision Router and Whisper STT sidecars will install automatically below."
        );
      } else {
        setProbeMessage(
          `Detected ${found.length} local endpoint${found.length === 1 ? "" : "s"}. Click "Use Existing LLM" or "Use Existing STT" below to adopt an active server.`
        );
      }
    } catch {
      if (mountedRef.current) {
        setProbeMessage(
          "Localhost probe finished with no reachable AI servers. You can rely on the built-in Managed Sidecars below."
        );
      }
    } finally {
      if (mountedRef.current) {
        setProbing(false);
      }
    }
  }

  useEffect(() => {
    if (!autoProbe || autoProbedRef.current) return;
    autoProbedRef.current = true;
    void handleProbe("127.0.0.1");
  }, [autoProbe]);

  async function handleDetectCustomJev() {
    if (!onDetectEndpoint || !customJevEndpoint.trim()) return;
    setJevProbeNote("Probing endpoint…");
    const res = await onDetectEndpoint(customJevEndpoint.trim());
    if (!mountedRef.current) return;
    if (!res.reachable) {
      setJevProbeNote(`Unreachable: ${res.error ?? "connection failed"}`);
      return;
    }
    setCustomJevEndpoint(res.endpoint);
    if (res.loadedModels.length > 0) {
      setCustomJevModel(res.loadedModels[0]);
      setJevProbeNote(`Detected loaded models: ${res.loadedModels.join(", ")}`);
    } else {
      setJevProbeNote("Endpoint reachable (enter model name below).");
    }
  }

  async function handleDetectCustomStt() {
    if (!onDetectEndpoint || !customSttEndpoint.trim()) return;
    setSttProbeNote("Probing endpoint…");
    const res = await onDetectEndpoint(customSttEndpoint.trim());
    if (!mountedRef.current) return;
    if (!res.reachable) {
      setSttProbeNote(`Unreachable: ${res.error ?? "connection failed"}`);
      return;
    }
    setCustomSttEndpoint(res.endpoint);
    if (res.loadedModels.length > 0) {
      setCustomSttModel(res.loadedModels[0]);
      setSttProbeNote(`Detected loaded models: ${res.loadedModels.join(", ")}`);
    } else {
      setSttProbeNote("Endpoint reachable (enter STT model name below).");
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const hasCustomJev = useCustomJev && Boolean(customJevEndpoint.trim());
      const hasCustomStt = useCustomStt && Boolean(customSttEndpoint.trim());
      await onComplete({
        ownerName: ownerName.trim(),
        organizationName: organizationName.trim(),
        timezone: timezone.trim(),
        selectedLlmEndpoint: selectedLlm?.endpoint ?? null,
        selectedLlmModel: selectedLlm?.model ?? null,
        selectedLlmName: selectedLlm?.name ?? null,
        selectedJevEndpoint: hasCustomJev ? customJevEndpoint.trim() : null,
        selectedJevModel: hasCustomJev ? customJevModel.trim() || "decision-router" : null,
        jevSidecarModelId: hasCustomJev ? null : jevSidecarPreset,
        selectedSttEndpoint: hasCustomStt ? customSttEndpoint.trim() : null,
        selectedSttModel: hasCustomStt ? customSttModel.trim() || "whisper-1" : null,
        provisionJevSidecar: !hasCustomJev,
        provisionSttSidecar: !hasCustomStt
      });
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }

  const discoveredLlmDaemons = discovered.filter((d) => d.capabilities.includes("llm"));
  const discoveredSttDaemons = discovered.filter((d) => d.capabilities.includes("stt"));

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Setup Wizard"
      data-testid="setup-wizard-modal"
    >
      <form
        className="modal-card"
        style={{ maxWidth: 660, width: "92vw", maxHeight: "90vh", overflowY: "auto" }}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16 }}>Zivatron Local-AI-First Setup Wizard</h3>
            <p className="mono-meta" style={{ marginTop: 4 }}>
              Configure your identity in ENVIRONMENT.md, probe local LLM &amp; STT endpoints, and
              verify your built-in Managed Sidecars.
            </p>
          </div>
          {canClose && (
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Close
            </button>
          )}
        </div>

        {/* Step 1: Identity in ENVIRONMENT.md */}
        <div className="panel-card" style={{ marginTop: 12 }}>
          <strong style={{ fontSize: 13.5 }}>1. Owner &amp; Organization (ENVIRONMENT.md)</strong>
          <div className="node-form-grid">
            <label className="form-field">
              <span>Your Name</span>
              <input
                aria-label="Your Name"
                className="ws-create-input"
                placeholder="e.g. Simon Carter"
                value={ownerName}
                onChange={(e) => setOwnerName(e.target.value)}
              />
            </label>
            <label className="form-field">
              <span>Business / Organization</span>
              <input
                aria-label="Business / Organization"
                className="ws-create-input"
                placeholder="e.g. Northwind Advisory"
                value={organizationName}
                onChange={(e) => setOrganizationName(e.target.value)}
              />
            </label>
            <label className="form-field">
              <span>Timezone</span>
              <input
                aria-label="Timezone"
                className="ws-create-input"
                placeholder="America/Chicago"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
              />
            </label>
          </div>
        </div>

        {/* Step 2: Localhost / LAN Probe for Primary LLM & STT */}
        <div className="panel-card" style={{ marginTop: 12 }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap"
            }}
          >
            <strong style={{ fontSize: 13.5 }}>
              2. Probe Local LLM &amp; Configure Decision Model and STT Endpoints
            </strong>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                aria-label="Setup wizard LAN addresses"
                className="ws-create-input"
                style={{ width: 190 }}
                value={probeHosts}
                onChange={(e) => setProbeHosts(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary"
                disabled={probing}
                onClick={() => void handleProbe()}
              >
                {probing ? "Probing…" : "Probe Localhost & LAN"}
              </button>
            </div>
          </div>

          {probeMessage && <div className="mono-meta">{probeMessage}</div>}

          {discovered.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {discovered.map((d) => {
                const isStt = d.capabilities.includes("stt");
                const isLlm = d.capabilities.includes("llm");
                const isSttSelected = useCustomStt && customSttEndpoint === d.endpoint;
                return (
                  <div key={d.endpoint} className="rack-card">
                    <div className="rack-card-top">
                      <div>
                        <div className="rack-title">{d.suggestedName}</div>
                        <div className="rack-subtitle">
                          {d.endpoint} · {d.capabilities.join(", ")} ·{" "}
                          {d.loadedModels.join(", ") || "no loaded model"}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {isLlm && (
                          <button
                            type="button"
                            className={`btn ${selectedLlm?.endpoint === d.endpoint ? "btn-primary" : "btn-secondary"}`}
                            onClick={() =>
                              setSelectedLlm((prev) =>
                                prev?.endpoint === d.endpoint
                                  ? null
                                  : {
                                      endpoint: d.endpoint,
                                      model: d.loadedModels[0] ?? "local-llm",
                                      name: d.suggestedName
                                    }
                              )
                            }
                          >
                            {selectedLlm?.endpoint === d.endpoint
                              ? "Selected LLM"
                              : "Use Existing LLM"}
                          </button>
                        )}
                        {isStt && (
                          <button
                            type="button"
                            className={`btn ${isSttSelected ? "btn-primary" : "btn-secondary"}`}
                            onClick={() => {
                              if (isSttSelected) {
                                setUseCustomStt(false);
                              } else {
                                setUseCustomStt(true);
                                setCustomSttEndpoint(d.endpoint);
                                setCustomSttModel(d.loadedModels[0] ?? "whisper-1");
                              }
                            }}
                          >
                            {isSttSelected ? "Selected STT" : "Use Existing STT"}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Step 3: Built-in Sidecars (Gray Halftone Cards with "I have my own already configured" opt-in) */}
        <div className="panel-card" style={{ marginTop: 12 }}>
          <strong style={{ fontSize: 13.5 }}>3. Built-in Managed Sidecars</strong>

          {/* Card A: Built-in Decision Router Sidecar */}
          <div style={HALFTONE_CARD_STYLE} data-testid="wizard-jev-sidecar-card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13 }}>Built-in Decision Router Sidecar</strong>
              <span className={`status-badge ${useCustomJev ? "badge-warm" : "badge-active"}`}>
                {useCustomJev ? "Using Your Custom Router" : "Built-in & Recommended"}
              </span>
            </div>
            <p style={{ fontSize: 12.5, color: "var(--text-secondary)", margin: 0, lineHeight: 1.5 }}>
              Comes built-in and recommended with Zivatron Harness (Apache-2.0 System One typed
              decision model via <code>/v1/systemone</code>) so Auto-Seed scores Hardware Nodes,
              Skills, and Memory Modules in a single zero-token forward pass — and boots
              automatically every time Zivatron starts.
            </p>
            {!useCustomJev && (
              <div className="form-field" style={{ gap: 5, marginTop: 2 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span>Built-in Decision Model</span>
                  {hwRecommendation.hardwareSummary && (
                    <span className="mono-meta">
                      Recommended for {hwRecommendation.hardwareSummary}
                    </span>
                  )}
                </div>
                <DecisionModelPresetDropdown
                  ariaLabel="Wizard Decision Model Preset"
                  value={jevSidecarPreset}
                  recommendedModelId={hwRecommendation.modelId}
                  disabled={saving}
                  onChange={(nextId) => {
                    userTouchedPresetRef.current = true;
                    setJevSidecarPreset(nextId);
                  }}
                />
              </div>
            )}
            <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={useCustomJev}
                onChange={(e) => setUseCustomJev(e.target.checked)}
              />
              <span>I have my own already configured</span>
            </label>

            {useCustomJev && (
              <div
                style={{
                  marginTop: 4,
                  paddingTop: 10,
                  borderTop: "1px solid var(--border-subtle)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8
                }}
              >
                {discoveredLlmDaemons.length > 0 && (
                  <label className="form-field">
                    <span>Quick-Pick Discovered Local Daemon</span>
                    <select
                      aria-label="Quick-Pick Decision Router Daemon"
                      className="loadout-select"
                      value=""
                      onChange={(e) => {
                        const found = discoveredLlmDaemons.find((d) => d.endpoint === e.target.value);
                        if (found) {
                          setCustomJevEndpoint(found.endpoint);
                          setCustomJevModel(found.loadedModels[0] ?? "decision-router");
                        }
                      }}
                    >
                      <option value="">Select a discovered local/LAN server…</option>
                      {discoveredLlmDaemons.map((d) => (
                        <option key={d.endpoint} value={d.endpoint}>
                          {d.suggestedName} — {d.endpoint} ({d.loadedModels[0] || "no loaded model"})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <div className="node-form-grid">
                  <label className="form-field">
                    <span>Decision Router Endpoint URL</span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        aria-label="Decision Router Endpoint URL"
                        className="ws-create-input"
                        placeholder="http://127.0.0.1:11434/v1"
                        value={customJevEndpoint}
                        onChange={(e) => setCustomJevEndpoint(e.target.value)}
                      />
                      {onDetectEndpoint && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void handleDetectCustomJev()}
                        >
                          Probe
                        </button>
                      )}
                    </div>
                  </label>

                  <label className="form-field">
                    <span>Decision Router Model Name</span>
                    <input
                      aria-label="Decision Router Model Name"
                      className="ws-create-input"
                      placeholder="e.g. Qwen3-4B-Instruct-2507"
                      value={customJevModel}
                      onChange={(e) => setCustomJevModel(e.target.value)}
                    />
                  </label>
                </div>
                {jevProbeNote && <div className="mono-meta">{jevProbeNote}</div>}
              </div>
            )}
          </div>

          {/* Card B: Built-in Whisper STT Sidecar */}
          <div style={HALFTONE_CARD_STYLE} data-testid="wizard-stt-sidecar-card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13 }}>Built-in Whisper STT Sidecar</strong>
              <span className={`status-badge ${useCustomStt ? "badge-warm" : "badge-active"}`}>
                {useCustomStt ? "Using Your Custom STT" : "Built-in & Recommended"}
              </span>
            </div>
            <p style={{ fontSize: 12.5, color: "var(--text-secondary)", margin: 0, lineHeight: 1.5 }}>
              Comes built-in and recommended with Zivatron Harness (local MIT <code>whisper.cpp</code>{" "}
              voice engine) so private microphone voice dictation works out of the box without cloud
              APIs.
            </p>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={useCustomStt}
                onChange={(e) => setUseCustomStt(e.target.checked)}
              />
              <span>I have my own already configured</span>
            </label>

            {useCustomStt && (
              <div
                style={{
                  marginTop: 4,
                  paddingTop: 10,
                  borderTop: "1px solid var(--border-subtle)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8
                }}
              >
                {discoveredSttDaemons.length > 0 && (
                  <label className="form-field">
                    <span>Quick-Pick Discovered Local STT Daemon</span>
                    <select
                      aria-label="Quick-Pick STT Daemon"
                      className="loadout-select"
                      value=""
                      onChange={(e) => {
                        const found = discoveredSttDaemons.find((d) => d.endpoint === e.target.value);
                        if (found) {
                          setCustomSttEndpoint(found.endpoint);
                          setCustomSttModel(found.loadedModels[0] ?? "whisper-1");
                        }
                      }}
                    >
                      <option value="">Select a discovered local/LAN STT server…</option>
                      {discoveredSttDaemons.map((d) => (
                        <option key={d.endpoint} value={d.endpoint}>
                          {d.suggestedName} — {d.endpoint} ({d.loadedModels[0] || "whisper-1"})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <div className="node-form-grid">
                  <label className="form-field">
                    <span>Whisper STT Endpoint URL</span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        aria-label="Whisper STT Endpoint URL"
                        className="ws-create-input"
                        placeholder="http://127.0.0.1:9000/v1"
                        value={customSttEndpoint}
                        onChange={(e) => setCustomSttEndpoint(e.target.value)}
                      />
                      {onDetectEndpoint && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void handleDetectCustomStt()}
                        >
                          Probe
                        </button>
                      )}
                    </div>
                  </label>

                  <label className="form-field">
                    <span>Whisper STT Model Name</span>
                    <input
                      aria-label="Whisper STT Model Name"
                      className="ws-create-input"
                      placeholder="e.g. faster-whisper-medium"
                      value={customSttModel}
                      onChange={(e) => setCustomSttModel(e.target.value)}
                    />
                  </label>
                </div>
                {sttProbeNote && <div className="mono-meta">{sttProbeNote}</div>}
              </div>
            )}
          </div>
        </div>

        {/* Optional Secondary Cloud Note */}
        <details style={{ marginTop: 10 }}>
          <summary className="mono-meta" style={{ cursor: "pointer" }}>
            Optional: Cloud API Connectors (Secondary — Local-AI-First)
          </summary>
          <p className="mono-meta" style={{ marginTop: 6 }}>
            Cloud providers (OpenAI, Anthropic, Gemini, ElevenLabs, OpenRouter) are strictly
            optional and can be configured anytime under Nodes → Opt-In Cloud API Connectors.
          </p>
        </details>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 14 }}>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? "Saving…" : "Complete Setup"}
          </button>
        </div>
      </form>
    </div>
  );
}
