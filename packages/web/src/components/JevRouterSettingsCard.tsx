import React, { useEffect, useRef, useState } from "react";
import type {
  AgentHostHardwareSummaryInfo,
  BootstrapStateInfo,
  FleetTelemetryInfo,
  HardwareNodeInfo,
  JevRouterResidency,
  ManagedSidecarRuntimeInfo
} from "../acp-client.ts";

export interface JevRouterSettingsCardProps {
  config: BootstrapStateInfo["config"] | undefined;
  nodes: HardwareNodeInfo[];
  sidecars?: ManagedSidecarRuntimeInfo[];
  telemetry?: FleetTelemetryInfo | null;
  agentHostHardware?: AgentHostHardwareSummaryInfo;
  distillationLogCount: number;
  onUpdateRouterConfig: (patch: {
    jevRouterNodeId?: string | null;
    jevRouterModelId?: string | null;
    jevRouterResidency?: JevRouterResidency;
    jevRouterTimeoutMs?: number;
    jevRouterCloudFallbackNodeId?: string | null;
    jevRouterCloudFallbackModelId?: string | null;
    evolveWatcherEnabled?: boolean;
  }) => Promise<void>;
  onInstallSidecar?: (
    kind: "jev_router" | "stt",
    overrides?: Record<string, unknown>
  ) => Promise<void>;
  onProvisionSidecar?: (
    kind: "jev_router" | "stt",
    overrides?: Record<string, unknown>
  ) => Promise<void>;
  onRestartSidecar?: (kind: "jev_router" | "stt") => Promise<void>;
  onStopSidecar?: (kind: "jev_router" | "stt") => Promise<void>;
  onUninstallSidecar?: (kind: "jev_router" | "stt") => Promise<void>;
  onExportJsonl: () => Promise<{ filePath: string; entryCount: number; jsonl: string }>;
}

function SidecarInstallProgressBar({
  progressPct = 0,
  progressLabel
}: {
  progressPct?: number;
  progressLabel?: string;
}) {
  const clamped = Math.max(2, Math.min(100, Math.round(progressPct)));
  return (
    <div
      data-testid="sidecar-install-progress"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 5,
        padding: "8px 10px",
        borderRadius: 8,
        background: "rgba(15, 23, 42, 0.72)",
        border: "1px solid rgba(96, 165, 250, 0.35)"
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
        <span style={{ color: "#DBEAFE", fontWeight: 500 }}>
          {progressLabel || "Downloading sidecar binary & model weights…"}
        </span>
        <span className="mono-meta">{Math.round(progressPct)}%</span>
      </div>
      <div className="gauge-track" style={{ height: 7 }}>
        <div className="gauge-fill" style={{ width: `${clamped}%` }} />
      </div>
    </div>
  );
}

export const JEV_DECISION_PRESET_OPTIONS = [
  {
    modelId: "h2o-lightning-4b-Q4_K_M",
    label: "H2O-Lightning-4B (2.7 GB · #1 Decision Bench)"
  },
  {
    modelId: "Kev-0.8B-Q8_0",
    label: "Jared Palmer Kev-0.8B (790 MB · Laptop/CPU)"
  },
  {
    modelId: "Clef-Flash-Q4_K_M",
    label: "Cloudflare Clef-Flash-9B (6.5 GB · 16GB+ GPU)"
  }
] as const;

export function resolveRecommendedDecisionModelId(params?: {
  agentHostHardware?: AgentHostHardwareSummaryInfo;
  telemetry?: FleetTelemetryInfo | null;
}): { modelId: string; hardwareSummary?: string } {
  if (params?.agentHostHardware) {
    const hw = params.agentHostHardware;
    const parts: string[] = [];
    if (hw.gpuName) parts.push(hw.gpuName);
    if (typeof hw.vramTotalGb === "number" && hw.vramTotalGb > 0) {
      parts.push(`${hw.vramTotalGb} GB VRAM`);
    } else if (hw.ramTotalGb > 0) {
      parts.push(`${hw.ramTotalGb} GB System RAM`);
    }
    return {
      modelId: hw.recommendedDecisionModelId || "h2o-lightning-4b-Q4_K_M",
      ...(parts.length > 0 ? { hardwareSummary: parts.join(" · ") } : {})
    };
  }

  let maxVram = 0;
  for (const n of params?.telemetry?.nodes ?? []) {
    const v = n.hostMetrics?.vramTotalGb;
    if (typeof v === "number" && v > maxVram) maxVram = v;
  }
  if (maxVram > 0 && maxVram < 6) {
    return { modelId: "Kev-0.8B-Q8_0", hardwareSummary: `${maxVram} GB VRAM` };
  }
  return {
    modelId: "h2o-lightning-4b-Q4_K_M",
    ...(maxVram > 0 ? { hardwareSummary: `${maxVram} GB VRAM` } : {})
  };
}

export function DecisionModelPresetDropdown({
  value,
  recommendedModelId,
  disabled,
  ariaLabel = "Decision Model Preset",
  onChange
}: {
  value: string;
  recommendedModelId: string;
  disabled?: boolean;
  ariaLabel?: string;
  onChange: (nextModelId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const activeOption =
    JEV_DECISION_PRESET_OPTIONS.find((p) => p.modelId === value) ??
    JEV_DECISION_PRESET_OPTIONS[0];

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      {/* Accessible synced native select for screen readers & selectOptions tests */}
      <select
        aria-label={ariaLabel}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        style={{
          position: "absolute",
          width: 1,
          height: 1,
          opacity: 0,
          pointerEvents: "none"
        }}
      >
        {JEV_DECISION_PRESET_OPTIONS.map((preset) => (
          <option key={preset.modelId} value={preset.modelId}>
            {preset.label}
            {preset.modelId === recommendedModelId ? " Recommended" : ""}
          </option>
        ))}
      </select>

      <button
        type="button"
        disabled={disabled}
        data-testid="decision-model-preset-trigger"
        className="loadout-select"
        onClick={() => setOpen((v) => !v)}
        style={{
          width: "100%",
          padding: "8px 11px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          textAlign: "left",
          fontSize: 12.5,
          cursor: disabled ? "not-allowed" : "pointer"
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ color: "var(--text-primary)" }}>{activeOption.label}</span>
          {activeOption.modelId === recommendedModelId && (
            <span
              data-testid="preset-recommended-halftone"
              style={{ color: "var(--text-muted)", fontWeight: 400 }}
            >
              Recommended
            </span>
          )}
        </span>
        <span style={{ color: "var(--text-muted)", fontSize: 11 }}>▾</span>
      </button>

      {open && (
        <div
          role="listbox"
          data-testid="decision-model-preset-menu"
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            right: 0,
            zIndex: 50,
            background: "var(--bg-2)",
            border: "1px solid var(--border-strong)",
            borderRadius: 9,
            boxShadow: "var(--shadow-popover)",
            padding: 4,
            display: "flex",
            flexDirection: "column",
            gap: 2
          }}
        >
          {JEV_DECISION_PRESET_OPTIONS.map((preset) => {
            const isSelected = preset.modelId === value;
            const isRec = preset.modelId === recommendedModelId;
            return (
              <button
                key={preset.modelId}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => {
                  onChange(preset.modelId);
                  setOpen(false);
                }}
                style={{
                  width: "100%",
                  padding: "7px 10px",
                  borderRadius: 7,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  textAlign: "left",
                  fontSize: 12.5,
                  background: isSelected ? "var(--bg-active)" : "transparent",
                  color: isSelected ? "var(--accent-light)" : "var(--text-primary)"
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span>{preset.label}</span>
                  {isRec && (
                    <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>
                      Recommended
                    </span>
                  )}
                </span>
                {isSelected && <span style={{ fontSize: 11 }}>✓</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function JevRouterSettingsCard({
  config,
  nodes,
  sidecars = [],
  telemetry,
  agentHostHardware,
  distillationLogCount,
  onUpdateRouterConfig,
  onInstallSidecar,
  onProvisionSidecar,
  onRestartSidecar,
  onStopSidecar,
  onUninstallSidecar,
  onExportJsonl
}: JevRouterSettingsCardProps) {
  const [exportStatus, setExportStatus] = useState<{
    filePath: string;
    entryCount: number;
  } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [sidecarBusy, setSidecarBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [routerModelDraft, setRouterModelDraft] = useState<string>(
    config?.jevRouterModelId ?? ""
  );
  const [cloudFallbackModelDraft, setCloudFallbackModelDraft] = useState<string>(
    config?.jevRouterCloudFallbackModelId ?? ""
  );
  const [timeoutDraft, setTimeoutDraft] = useState<string>(
    String(config?.jevRouterTimeoutMs ?? 0)
  );

  const routerModelInputRef = useRef<HTMLInputElement | null>(null);
  const cloudModelInputRef = useRef<HTMLInputElement | null>(null);
  const timeoutInputRef = useRef<HTMLInputElement | null>(null);

  const safeUpdateRouterConfig = (patch: Parameters<typeof onUpdateRouterConfig>[0]) => {
    void Promise.resolve(onUpdateRouterConfig(patch)).catch(() => {});
  };

  useEffect(() => {
    if (
      typeof document === "undefined" ||
      document.activeElement !== routerModelInputRef.current
    ) {
      setRouterModelDraft(config?.jevRouterModelId ?? "");
    }
  }, [config?.jevRouterModelId]);

  useEffect(() => {
    if (
      typeof document === "undefined" ||
      document.activeElement !== cloudModelInputRef.current
    ) {
      setCloudFallbackModelDraft(config?.jevRouterCloudFallbackModelId ?? "");
    }
  }, [config?.jevRouterCloudFallbackModelId]);

  useEffect(() => {
    if (
      typeof document === "undefined" ||
      document.activeElement !== timeoutInputRef.current
    ) {
      setTimeoutDraft(String(config?.jevRouterTimeoutMs ?? 0));
    }
  }, [config?.jevRouterTimeoutMs]);

  const localLlmNodes = nodes.filter((n) => !n.isCloud && n.capabilities.includes("llm"));
  const cloudLlmNodes = nodes.filter((n) => n.isCloud && n.capabilities.includes("llm"));
  const residency: JevRouterResidency =
    config?.jevRouterResidency === "on_demand" ? "on_demand" : "always_warm";

  const jevSidecar = sidecars.find((s) => s.kind === "jev_router");
  const sidecarModel =
    config?.jevRouterModelId?.trim() ||
    jevSidecar?.modelId ||
    "h2o-lightning-4b-Q4_K_M";
  const [selectedPreset, setSelectedPreset] = useState<string>(() =>
    JEV_DECISION_PRESET_OPTIONS.some((p) => p.modelId === (jevSidecar?.modelId ?? ""))
      ? (jevSidecar!.modelId as string)
      : "h2o-lightning-4b-Q4_K_M"
  );

  useEffect(() => {
    if (
      jevSidecar?.modelId &&
      JEV_DECISION_PRESET_OPTIONS.some((p) => p.modelId === jevSidecar.modelId)
    ) {
      setSelectedPreset(jevSidecar.modelId);
    }
  }, [jevSidecar?.modelId]);
  const sidecarPort = jevSidecar?.port ?? 11435;
  const isInstalling = jevSidecar?.status === "installing";
  const isRunning = jevSidecar?.status === "running";
  const isInstalledOrProvisioned =
    Boolean(jevSidecar?.installed) ||
    isRunning ||
    jevSidecar?.status === "stopped" ||
    jevSidecar?.status === "disabled";

  let statusHeadline = "Built-in Decision Model Sidecar · Not Installed";
  let statusBadgeClass = "badge-warn";
  if (isInstalling) {
    statusHeadline = "⬇ Built-in Decision Model Sidecar · Installing…";
    statusBadgeClass = "badge-warm";
  } else if (
    isRunning ||
    (residency === "on_demand" &&
      jevSidecar?.enabled &&
      jevSidecar.status === "stopped")
  ) {
    statusHeadline =
      residency === "on_demand"
        ? "⚡ Built-in Decision Model Sidecar · Online & On-Demand"
        : "⚡ Built-in Decision Model Sidecar · Online & Warm";
    statusBadgeClass = "badge-active";
  } else if (jevSidecar?.status === "overridden") {
    statusHeadline = `Custom Decision Router Endpoint Active (${jevSidecar.overriddenByNodeId ?? "Override"})`;
    statusBadgeClass = "badge-warm";
  } else if (jevSidecar?.status === "stopped" || jevSidecar?.status === "disabled") {
    statusHeadline = "Built-in Decision Model Sidecar · Stopped";
    statusBadgeClass = "badge-warn";
  } else if (jevSidecar?.status === "error") {
    statusHeadline = `Built-in Decision Model Sidecar · Error (${jevSidecar.lastError ?? "failed"})`;
    statusBadgeClass = "badge-warn";
  }

  async function runAction(fn?: () => Promise<void>) {
    if (!fn) return;
    setSidecarBusy(true);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSidecarBusy(false);
    }
  }

  async function handleExport() {
    setExporting(true);
    try {
      const res = await onExportJsonl();
      setExportStatus({ filePath: res.filePath, entryCount: res.entryCount });
      if (
        typeof window !== "undefined" &&
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function"
      ) {
        try {
          const blob = new Blob([res.jsonl], { type: "application/x-ndjson" });
          const objUrl = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = objUrl;
          a.download = "decision-router-distillation-log.jsonl";
          a.click();
          URL.revokeObjectURL(objUrl);
        } catch {
          // ignore download fallback in headless test environments
        }
      }
    } finally {
      setExporting(false);
    }
  }

  const installHandler = onInstallSidecar ?? onProvisionSidecar;

  return (
    <div className="panel-card" data-testid="jev-router-settings-card">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 10,
          flexWrap: "wrap"
        }}
      >
        <div>
          <strong style={{ fontSize: "14px" }}>
            Built-in Decision Model Sidecar Status (Auto-Seed Decision Router)
          </strong>
          <div style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className={`status-badge ${statusBadgeClass}`} data-testid="jev-sidecar-status">
              {statusHeadline}
            </span>
            <span className="mono-meta">
              Model: {sidecarModel} · Port: {sidecarPort} · Residency:{" "}
              {residency === "on_demand" ? "On-Demand" : "Always-Warm"}
            </span>
          </div>
        </div>

        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {(!isRunning || selectedPreset !== jevSidecar?.modelId) && installHandler && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={sidecarBusy || isInstalling}
              onClick={() =>
                void runAction(() =>
                  jevSidecar?.installed &&
                  selectedPreset === jevSidecar?.modelId &&
                  onRestartSidecar
                    ? onRestartSidecar("jev_router")
                    : installHandler("jev_router", { modelId: selectedPreset })
                )
              }
            >
              {isInstalling
                ? "Installing…"
                : isRunning && selectedPreset !== jevSidecar?.modelId
                  ? "Install & Switch Preset"
                  : jevSidecar?.installed && selectedPreset === jevSidecar?.modelId
                    ? "Start Sidecar"
                    : "Install & Start"}
            </button>
          )}
          {isRunning && onRestartSidecar && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={sidecarBusy || isInstalling}
              onClick={() => void runAction(() => onRestartSidecar("jev_router"))}
            >
              Restart Sidecar
            </button>
          )}
          {isRunning && onStopSidecar && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={sidecarBusy || isInstalling}
              onClick={() => void runAction(() => onStopSidecar("jev_router"))}
            >
              Stop
            </button>
          )}
          {isInstalledOrProvisioned && onUninstallSidecar && (
            <button
              type="button"
              className="btn btn-danger"
              disabled={sidecarBusy || isInstalling}
              onClick={() => void runAction(() => onUninstallSidecar("jev_router"))}
            >
              Uninstall Sidecar
            </button>
          )}
        </div>
      </div>

      {isInstalling && (
        <SidecarInstallProgressBar
          progressPct={jevSidecar?.progressPct}
          progressLabel={jevSidecar?.progressLabel}
        />
      )}

      {actionError && (
        <div className="error-banner" role="alert">
          {actionError}
        </div>
      )}

      <div className="form-field" style={{ gap: 5, fontSize: 12.5 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span>Decision Model Preset (Native System One /v1/systemone · Apache-2.0)</span>
          {(() => {
            const rec = resolveRecommendedDecisionModelId({ agentHostHardware, telemetry });
            return rec.hardwareSummary ? (
              <span className="mono-meta">Host hardware: {rec.hardwareSummary}</span>
            ) : null;
          })()}
        </div>
        <DecisionModelPresetDropdown
          value={selectedPreset}
          recommendedModelId={
            resolveRecommendedDecisionModelId({ agentHostHardware, telemetry }).modelId
          }
          disabled={sidecarBusy || isInstalling}
          onChange={(nextId) => setSelectedPreset(nextId)}
        />
      </div>

      <div className="policy-cards">
        <button
          type="button"
          className={`policy-opt ${residency === "always_warm" ? "selected" : ""}`}
          onClick={() => safeUpdateRouterConfig({ jevRouterResidency: "always_warm" })}
        >
          <div style={{ fontWeight: 600, color: "var(--accent-light)", marginBottom: 4 }}>
            Always-Warm (Recommended — keep 4B non-thinking Decision Router resident)
          </div>
          <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            Keeps the 4B non-thinking Decision Router resident in memory for sub-second Auto-Seed
            routing.
          </div>
        </button>

        <button
          type="button"
          className={`policy-opt ${residency === "on_demand" ? "selected" : ""}`}
          onClick={() => safeUpdateRouterConfig({ jevRouterResidency: "on_demand" })}
        >
          <div style={{ fontWeight: 600, color: "var(--green)", marginBottom: 4 }}>On-Demand</div>
          <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            Releases router residency immediately after session-start routing completes.
          </div>
        </button>
      </div>

      {/* Advanced: Custom Decision Router Endpoint & Cloud Fallback (Collapsed by Default) */}
      <details data-testid="jev-advanced-drawer">
        <summary
          style={{
            cursor: "pointer",
            fontSize: "12.5px",
            fontWeight: 600,
            color: "var(--text-secondary)",
            padding: "4px 0"
          }}
        >
          Advanced: Custom Decision Router Endpoint &amp; Cloud Fallback
        </summary>
        <div className="node-form-grid" style={{ marginTop: 10 }}>
          <label className="form-field">
            <span>Decision Router Hardware Node</span>
            <select
              aria-label="Decision Router Hardware Node"
              className="loadout-select"
              value={config?.jevRouterNodeId ?? ""}
              onChange={(e) =>
                safeUpdateRouterConfig({
                  jevRouterNodeId: e.target.value ? e.target.value : null
                })
              }
            >
              <option value="">Auto-detect Managed Sidecar</option>
              {localLlmNodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} ({n.defaultModel || n.loadedModels[0] || "model"})
                </option>
              ))}
            </select>
          </label>

          <label className="form-field">
            <span>Decision Router Model</span>
            <input
              ref={routerModelInputRef}
              aria-label="Decision Router Model"
              className="ws-create-input"
              placeholder="Default loaded router model"
              value={routerModelDraft}
              onChange={(e) => {
                const val = e.target.value;
                setRouterModelDraft(val);
                safeUpdateRouterConfig({
                  jevRouterModelId: val.trim() ? val.trim() : null
                });
              }}
            />
          </label>

          <label className="form-field">
            <span>Cloud Fallback Router (Standard Workspaces only)</span>
            <select
              aria-label="Decision Router Cloud Fallback Node"
              className="loadout-select"
              value={config?.jevRouterCloudFallbackNodeId ?? ""}
              onChange={(e) =>
                safeUpdateRouterConfig({
                  jevRouterCloudFallbackNodeId: e.target.value ? e.target.value : null
                })
              }
            >
              <option value="">Disabled (Local Only)</option>
              {cloudLlmNodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} ({n.defaultModel})
                </option>
              ))}
            </select>
          </label>

          <label className="form-field">
            <span>Decision Router Cloud Fallback Model</span>
            <input
              ref={cloudModelInputRef}
              aria-label="Decision Router Cloud Fallback Model"
              className="ws-create-input"
              placeholder="Default cloud router model"
              value={cloudFallbackModelDraft}
              onChange={(e) => {
                const val = e.target.value;
                setCloudFallbackModelDraft(val);
                safeUpdateRouterConfig({
                  jevRouterCloudFallbackModelId: val.trim() ? val.trim() : null
                });
              }}
            />
          </label>

          <div className="form-field">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
              <span>Decision Router Timeout (ms · 0 = None)</span>
              {timeoutDraft !== "0" && timeoutDraft.trim().toLowerCase() !== "none" && (
                <button
                  type="button"
                  className="answer-action-btn"
                  style={{ padding: "1px 6px", fontSize: 10.5 }}
                  onClick={() => {
                    setTimeoutDraft("0");
                    safeUpdateRouterConfig({ jevRouterTimeoutMs: 0 });
                  }}
                >
                  None (0)
                </button>
              )}
            </div>
            <input
              ref={timeoutInputRef}
              aria-label="Decision Router Timeout (ms)"
              type="text"
              inputMode="numeric"
              placeholder="0 (None — no hard timeout)"
              className="ws-create-input"
              value={timeoutDraft}
              onChange={(e) => {
                const val = e.target.value;
                setTimeoutDraft(val);
                const trimmed = val.trim().toLowerCase();
                if (trimmed === "none" || trimmed === "0") {
                  safeUpdateRouterConfig({
                    jevRouterTimeoutMs: 0
                  });
                  return;
                }
                if (trimmed !== "") {
                  const parsed = Number(trimmed);
                  if (Number.isFinite(parsed) && parsed >= 0) {
                    safeUpdateRouterConfig({
                      jevRouterTimeoutMs: Math.round(parsed)
                    });
                  }
                }
              }}
            />
          </div>
        </div>
      </details>

      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 12,
          paddingTop: 8,
          borderTop: "1px solid var(--border-subtle)"
        }}
      >
        <div>
          <div style={{ fontSize: 13, fontWeight: 600 }}>Post-Turn Evolve Watcher</div>
          <div className="mono-meta">
            Checks filtered completed turns (excluding raw &lt;think&gt; traces) on the always-warm local Decision Router to light up Evolve; falls back to zero-cost local heuristics when off or cold.
          </div>
        </div>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input
            type="checkbox"
            data-testid="evolve-watcher-toggle"
            aria-label="Post-Turn Evolve Watcher"
            checked={config?.evolveWatcherEnabled !== false}
            onChange={(e) =>
              safeUpdateRouterConfig({
                evolveWatcherEnabled: e.target.checked
              })
            }
          />
          <span className="mono-meta">
            {config?.evolveWatcherEnabled !== false ? "On" : "Off (Heuristics)"}
          </span>
        </label>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
          paddingTop: 8,
          borderTop: "1px solid var(--border-subtle)"
        }}
      >
        <div>
          <div style={{ fontSize: "12.5px", fontWeight: 600 }}>
            Decision Router Distillation Dataset ({distillationLogCount} events in SQLite)
          </div>
          <div className="mono-meta">
            Records Auto-Seed decisions, latency, Manual-Seed overrides, and Skill/Memory toggles.
          </div>
          {exportStatus && (
            <div
              className="mono-meta"
              data-testid="distillation-export-status"
              style={{ color: "#86EFAC", marginTop: 4 }}
            >
              Exported {exportStatus.entryCount} entries → {exportStatus.filePath}
            </div>
          )}
        </div>

        <button
          type="button"
          className="btn btn-primary"
          disabled={exporting}
          onClick={() => void handleExport()}
        >
          {exporting ? "Exporting…" : "Export Decision Router Distillation JSONL (.jsonl)"}
        </button>
      </div>
    </div>
  );
}

export interface WhisperSttSettingsCardProps {
  config: BootstrapStateInfo["config"] | undefined;
  nodes: HardwareNodeInfo[];
  sidecars?: ManagedSidecarRuntimeInfo[];
  onUpdateSttConfig: (patch: { sttNodeId?: string | null }) => Promise<void>;
  onInstallSidecar: (kind: "stt") => Promise<void>;
  onRestartSidecar: (kind: "stt") => Promise<void>;
  onStopSidecar: (kind: "stt") => Promise<void>;
  onUninstallSidecar: (kind: "stt") => Promise<void>;
}

export function WhisperSttSettingsCard({
  config,
  nodes,
  sidecars = [],
  onUpdateSttConfig,
  onInstallSidecar,
  onRestartSidecar,
  onStopSidecar,
  onUninstallSidecar
}: WhisperSttSettingsCardProps) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const sttSidecar = sidecars.find((s) => s.kind === "stt");
  const sttNodes = nodes.filter((n) => n.capabilities.includes("stt"));
  const isInstalling = sttSidecar?.status === "installing";
  const isRunning = sttSidecar?.status === "running";
  const isInstalledOrProvisioned =
    Boolean(sttSidecar?.installed) ||
    isRunning ||
    sttSidecar?.status === "stopped" ||
    sttSidecar?.status === "disabled";

  let statusHeadline = "Built-in Whisper Sidecar · Not Installed";
  let statusBadgeClass = "badge-warn";
  if (isInstalling) {
    statusHeadline = "⬇ Built-in Whisper Sidecar · Installing…";
    statusBadgeClass = "badge-warm";
  } else if (isRunning) {
    statusHeadline = "🎤 Built-in Whisper Sidecar · Online";
    statusBadgeClass = "badge-active";
  } else if (sttSidecar?.status === "overridden") {
    statusHeadline = `Custom STT Endpoint Active (${sttSidecar.overriddenByNodeId ?? "Override"})`;
    statusBadgeClass = "badge-warm";
  } else if (sttSidecar?.status === "stopped" || sttSidecar?.status === "disabled") {
    statusHeadline = "Built-in Whisper Sidecar · Stopped";
    statusBadgeClass = "badge-warn";
  } else if (sttSidecar?.status === "error") {
    statusHeadline = `Built-in Whisper Sidecar · Error (${sttSidecar.lastError ?? "failed"})`;
    statusBadgeClass = "badge-warn";
  }

  async function runAction(fn: () => Promise<void>) {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel-card" data-testid="whisper-stt-settings-card">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 10,
          flexWrap: "wrap"
        }}
      >
        <div>
          <strong style={{ fontSize: "14px" }}>
            Built-in Whisper STT Sidecar Status (Local Voice Dictation)
          </strong>
          <div style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className={`status-badge ${statusBadgeClass}`} data-testid="whisper-sidecar-status">
              {statusHeadline}
            </span>
            <span className="mono-meta">
              Model: {sttSidecar?.modelId ?? "whisper-base.en"} · Port: {sttSidecar?.port ?? 11436}
            </span>
          </div>
        </div>

        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {!isRunning && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || isInstalling}
              onClick={() =>
                void runAction(() =>
                  sttSidecar?.installed ? onRestartSidecar("stt") : onInstallSidecar("stt")
                )
              }
            >
              {isInstalling
                ? "Installing…"
                : sttSidecar?.installed
                  ? "Start Sidecar"
                  : "Install & Start"}
            </button>
          )}
          {isRunning && (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy || isInstalling}
                onClick={() => void runAction(() => onRestartSidecar("stt"))}
              >
                Restart Sidecar
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy || isInstalling}
                onClick={() => void runAction(() => onStopSidecar("stt"))}
              >
                Stop
              </button>
            </>
          )}
          {isInstalledOrProvisioned && (
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy || isInstalling}
              onClick={() => void runAction(() => onUninstallSidecar("stt"))}
            >
              Uninstall Sidecar
            </button>
          )}
        </div>
      </div>

      {isInstalling && (
        <SidecarInstallProgressBar
          progressPct={sttSidecar?.progressPct}
          progressLabel={sttSidecar?.progressLabel}
        />
      )}

      {actionError && (
        <div className="error-banner" role="alert">
          {actionError}
        </div>
      )}

      <details data-testid="whisper-advanced-drawer">
        <summary
          style={{
            cursor: "pointer",
            fontSize: "12.5px",
            fontWeight: 600,
            color: "var(--text-secondary)",
            padding: "4px 0"
          }}
        >
          Advanced: Custom STT Hardware Node
        </summary>
        <div className="node-form-grid" style={{ marginTop: 10 }}>
          <label className="form-field">
            <span>STT Hardware Node</span>
            <select
              aria-label="STT Hardware Node"
              className="loadout-select"
              value={config?.sttNodeId ?? ""}
              onChange={(e) =>
                void onUpdateSttConfig({
                  sttNodeId: e.target.value ? e.target.value : null
                })
              }
            >
              <option value="">Auto-detect Built-in Whisper Sidecar</option>
              {sttNodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} ({n.defaultModel || "whisper-1"})
                </option>
              ))}
            </select>
          </label>
        </div>
      </details>
    </div>
  );
}
