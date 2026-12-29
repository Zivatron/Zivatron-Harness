import React, { useState } from "react";
import type {
  FleetTelemetryInfo,
  HardwareNodeInfo,
  NodeLiveTelemetryInfo
} from "../acp-client.ts";

export interface EnvironmentMonitorRackProps {
  nodes: HardwareNodeInfo[];
  telemetry: FleetTelemetryInfo | null;
  activeNodeId?: string;
  activeWorkspaceLocalOnly: boolean;
  isStreaming: boolean;
  onUpdateNode?: (node: Partial<HardwareNodeInfo>) => Promise<void>;
}

function pct(used: number, total: number): number {
  if (!total || total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}

function deriveShortName(fullName: string): string {
  const first = fullName.split("·")[0]?.trim();
  return first || fullName.trim();
}

export function EnvironmentMonitorRack({
  nodes,
  telemetry,
  activeNodeId,
  activeWorkspaceLocalOnly,
  isStreaming,
  onUpdateNode
}: EnvironmentMonitorRackProps) {
  const [renamingNodeId, setRenamingNodeId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>("");
  const [savingNodeId, setSavingNodeId] = useState<string | null>(null);

  const [editingVramNodeId, setEditingVramNodeId] = useState<string | null>(null);
  const [vramCapacityDraft, setVramCapacityDraft] = useState<string>("");
  const [modelVramDraft, setModelVramDraft] = useState<string>("");

  const liveById = new Map<string, NodeLiveTelemetryInfo>(
    (telemetry?.nodes ?? []).map((t) => [t.nodeId, t])
  );
  const disk = telemetry?.agentHostDisk;

  function beginRename(node: HardwareNodeInfo) {
    setRenamingNodeId(node.id);
    setRenameDraft(node.name);
  }

  async function commitRename(node: HardwareNodeInfo) {
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === node.name || !onUpdateNode) {
      setRenamingNodeId(null);
      return;
    }
    setSavingNodeId(node.id);
    try {
      await onUpdateNode({
        id: node.id,
        name: trimmed,
        shortName: deriveShortName(trimmed)
      });
      setRenamingNodeId(null);
    } finally {
      setSavingNodeId(null);
    }
  }

  function beginEditVram(node: HardwareNodeInfo, live?: NodeLiveTelemetryInfo) {
    setEditingVramNodeId((prev) => (prev === node.id ? null : node.id));
    const cap = node.vramCapacityGb ?? live?.vramCapacityGb ?? "";
    const mod = node.modelVramGb ?? live?.modelVramGb ?? "";
    setVramCapacityDraft(cap !== "" && cap != null ? String(cap) : "");
    setModelVramDraft(mod !== "" && mod != null ? String(mod) : "");
  }

  async function commitVram(node: HardwareNodeInfo) {
    if (!onUpdateNode) {
      setEditingVramNodeId(null);
      return;
    }
    const parsedCap = Number(vramCapacityDraft);
    const parsedMod = Number(modelVramDraft);
    setSavingNodeId(node.id);
    try {
      await onUpdateNode({
        id: node.id,
        vramCapacityGb:
          vramCapacityDraft.trim() && Number.isFinite(parsedCap) && parsedCap > 0
            ? Math.round(parsedCap * 10) / 10
            : undefined,
        modelVramGb:
          modelVramDraft.trim() && Number.isFinite(parsedMod) && parsedMod > 0
            ? Math.round(parsedMod * 10) / 10
            : undefined
      });
      setEditingVramNodeId(null);
    } finally {
      setSavingNodeId(null);
    }
  }

  return (
    <div className="drawer-scroll" data-testid="environment-monitor-rack">
      {disk && (
        <div className={`rack-card ${disk.lowDiskWarning ? "disk-warning-card" : ""}`}>
          <div className="rack-card-top">
            <div>
              <div className="rack-title">Agent Host Storage</div>
              <div className="rack-subtitle">
                {disk.freeGb} / {disk.totalGb} GB free
              </div>
            </div>
            <span
              className={`status-badge ${disk.lowDiskWarning ? "badge-warn" : "badge-idle"}`}
            >
              {disk.lowDiskWarning ? "Low Disk" : `${disk.usedPct}% used`}
            </span>
          </div>
          <div className="gauge-track">
            <div
              className={`gauge-fill ${disk.lowDiskWarning ? "amber" : "seg"}`}
              style={{ width: `${disk.usedPct}%` }}
            />
          </div>
        </div>
      )}

      {nodes.map((node) => {
        const live = liveById.get(node.id);
        const isLocked = Boolean(node.isCloud && activeWorkspaceLocalOnly);
        const isNodeActive = node.id === activeNodeId;
        const activeSlots = live?.activeSlots ?? (isNodeActive && isStreaming ? 1 : 0);
        const maxSlots = live?.maxSlots ?? node.maxSlots;
        const loadedModels =
          live && (live.loadedModels.length > 0 || live.lastPolledAt !== null)
            ? live.loadedModels
            : node.loadedModels;
        const primaryModel =
          loadedModels[0] ||
          (live?.lastPolledAt !== null
            ? "No model loaded"
            : node.defaultModel || "No model loaded");

        let badgeText = "Ready";
        let badgeClass = "badge-idle";
        if (isLocked) {
          badgeText = "Locked (Local-Only)";
          badgeClass = "badge-locked";
        } else if (live?.status === "busy") {
          badgeText = "Busy";
          badgeClass = "badge-warn";
        } else if (live?.status === "streaming" || (isNodeActive && isStreaming)) {
          badgeText = "Streaming";
          badgeClass = "badge-active";
        } else if (live?.status === "offline") {
          badgeText = "Offline";
          badgeClass = "badge-warn";
        } else if (isNodeActive) {
          badgeText = "Active";
          badgeClass = "badge-warm";
        }

        const hm = live?.hostMetrics;
        const isOffline = live?.status === "offline";
        const modelVramGb = live?.modelVramGb ?? node.modelVramGb ?? null;
        const vramCapacityGb =
          live?.vramCapacityGb ?? node.vramCapacityGb ?? hm?.vramTotalGb ?? null;
        const modelVramPct =
          live?.modelVramPct ??
          (modelVramGb != null && vramCapacityGb != null && vramCapacityGb > 0
            ? Math.min(100, Math.max(1, Math.round((modelVramGb / vramCapacityGb) * 100)))
            : null);
        const modelVramSpillGb =
          live?.modelVramSpillGb ??
          (modelVramGb != null && vramCapacityGb != null && modelVramGb > vramCapacityGb
            ? Math.round((modelVramGb - vramCapacityGb) * 10) / 10
            : null);
        const displayedVramUsedGb =
          modelVramGb != null && vramCapacityGb != null
            ? Math.min(modelVramGb, vramCapacityGb)
            : modelVramGb;

        return (
          <div
            key={node.id}
            data-testid={`rack-node-card-${node.id}`}
            className={`rack-card ${isNodeActive && !isLocked ? "active-rack" : ""} ${isLocked ? "standby-rack" : ""}`}
          >
            <div className="rack-card-top">
              <div style={{ minWidth: 0, flex: 1 }}>
                {renamingNodeId === node.id ? (
                  <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <input
                      aria-label={`Edit name for ${node.name}`}
                      className="ws-create-input"
                      style={{ padding: "3px 7px", fontSize: 12, flex: 1 }}
                      value={renameDraft}
                      disabled={savingNodeId === node.id}
                      autoFocus
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void commitRename(node);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setRenamingNodeId(null);
                        }
                      }}
                    />
                    <button
                      type="button"
                      aria-label="Save node name"
                      className="btn btn-primary"
                      style={{ padding: "2px 7px", fontSize: 11 }}
                      disabled={savingNodeId === node.id}
                      onClick={() => void commitRename(node)}
                    >
                      ✓
                    </button>
                    <button
                      type="button"
                      aria-label="Cancel rename"
                      className="btn btn-secondary"
                      style={{ padding: "2px 7px", fontSize: 11 }}
                      onClick={() => setRenamingNodeId(null)}
                    >
                      ×
                    </button>
                  </div>
                ) : (
                  <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                    <div
                      className="rack-title"
                      style={{ overflow: "hidden", textOverflow: "ellipsis" }}
                    >
                      {node.name}
                    </div>
                    {onUpdateNode && (
                      <button
                        type="button"
                        aria-label={`Rename ${node.name}`}
                        title="Rename Hardware Node"
                        onClick={() => beginRename(node)}
                        style={{
                          color: "var(--text-muted)",
                          fontSize: 11.5,
                          lineHeight: 1,
                          padding: "2px 4px",
                          borderRadius: 4,
                          flexShrink: 0
                        }}
                      >
                        ✎
                      </button>
                    )}
                  </div>
                )}
                <div className="rack-subtitle">
                  {primaryModel} · {node.tier} · {Math.round(node.contextWindow / 1024)}k ctx
                </div>
              </div>

              {/* Right column: Status bubble on top, Model VRAM % slot directly underneath */}
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "flex-end",
                  gap: 4,
                  flexShrink: 0
                }}
              >
                <span className={`status-badge ${badgeClass}`}>{badgeText}</span>

                {!node.isCloud && !isOffline && modelVramPct !== null && (
                  <button
                    type="button"
                    data-testid={`rack-vram-slot-${node.id}`}
                    title={
                      modelVramSpillGb
                        ? `Model footprint ~${modelVramGb} GB on ${vramCapacityGb} GB VRAM (+${modelVramSpillGb} GB RAM offload). Click to adjust hardware VRAM specs.`
                        : `This model uses ~${displayedVramUsedGb} GB of ${vramCapacityGb} GB total VRAM (${modelVramPct}%). Click to adjust hardware VRAM specs.`
                    }
                    onClick={() => onUpdateNode && beginEditVram(node, live)}
                    style={{
                      fontFamily: "var(--font-mono)",
                      fontSize: 10,
                      color: "var(--text-secondary)",
                      background: "rgba(255, 255, 255, 0.04)",
                      border: "1px solid var(--border-subtle)",
                      borderRadius: 99,
                      padding: "1px 7px",
                      cursor: onUpdateNode ? "pointer" : "default"
                    }}
                  >
                    {modelVramPct}% VRAM
                  </button>
                )}

                {!node.isCloud &&
                  (isOffline || modelVramPct === null) &&
                  onUpdateNode && (
                    <button
                      type="button"
                      data-testid={`rack-set-vram-btn-${node.id}`}
                      title="Set or edit GPU/Unified VRAM capacity for this Hardware Node"
                      onClick={() => beginEditVram(node, live)}
                      style={{
                        fontFamily: "var(--font-mono)",
                        fontSize: 9.5,
                        color: "var(--text-muted)",
                        background: "rgba(255, 255, 255, 0.03)",
                        border: "1px dashed var(--border-subtle)",
                        borderRadius: 99,
                        padding: "1px 7px"
                      }}
                    >
                      {vramCapacityGb != null ? `${vramCapacityGb} GB VRAM · Edit` : "+ Set VRAM"}
                    </button>
                  )}
              </div>
            </div>

            {/* Inline quick VRAM calibration drawer (for remote LAN rigs like DGX Spark 128 GB or custom model sizes) */}
            {editingVramNodeId === node.id && onUpdateNode && (
              <div
                data-testid={`rack-vram-editor-${node.id}`}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  padding: "7px 8px",
                  borderRadius: 8,
                  background: "var(--bg-1)",
                  border: "1px solid var(--border-accent)"
                }}
              >
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 10.5, color: "var(--text-secondary)" }}>
                    <span>Model Footprint (GB)</span>
                    <input
                      aria-label="Model Footprint (GB)"
                      type="number"
                      step="0.1"
                      min="0.1"
                      placeholder="Auto"
                      className="ws-create-input"
                      value={modelVramDraft}
                      onChange={(e) => setModelVramDraft(e.target.value)}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 10.5, color: "var(--text-secondary)" }}>
                    <span>Card / Host VRAM (GB)</span>
                    <input
                      aria-label="Card / Host VRAM (GB)"
                      type="number"
                      step="1"
                      min="1"
                      placeholder="e.g. 16 or 128"
                      className="ws-create-input"
                      value={vramCapacityDraft}
                      onChange={(e) => setVramCapacityDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void commitVram(node);
                        } else if (e.key === "Escape") {
                          setEditingVramNodeId(null);
                        }
                      }}
                    />
                  </label>
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 5 }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ padding: "2px 8px", fontSize: 11 }}
                    onClick={() => setEditingVramNodeId(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ padding: "2px 8px", fontSize: 11 }}
                    disabled={savingNodeId === node.id}
                    onClick={() => void commitVram(node)}
                  >
                    Save VRAM
                  </button>
                </div>
              </div>
            )}

            {/* Agent-Host-Storage-style Per-Model VRAM Footprint Taskbar */}
            {!node.isCloud && !isOffline && modelVramPct !== null && vramCapacityGb !== null && (
              <div
                style={{ display: "flex", flexDirection: "column", gap: 4 }}
                data-testid={`rack-model-vram-bar-${node.id}`}
              >
                <div className="meter-lbl">
                  <span>Model VRAM</span>
                  <span>
                    {displayedVramUsedGb} / {vramCapacityGb} GB
                    {modelVramSpillGb ? ` (+${modelVramSpillGb} GB RAM)` : ""}
                  </span>
                </div>
                <div className="gauge-track">
                  <div
                    className="gauge-fill seg"
                    style={{ width: `${modelVramPct}%` }}
                  />
                </div>
              </div>
            )}

            <div className="rack-footer">
              <span>
                Slots: {activeSlots}/{maxSlots}
              </span>
              {live?.tokensPerSec != null && (
                <span>{live.tokensPerSec} tok/s</span>
              )}
              {live?.ttftMs != null && (
                <span>TTFT {live.ttftMs}ms</span>
              )}
              {live?.kvCacheHitPct != null && (
                <span
                  title={
                    live.kvCacheHitPct === 0
                      ? "Hardware Node reported 0 cached_tokens (prefix cache metrics not reported by this engine)"
                      : "Hardware Node reported prompt/KV cache hit rate"
                  }
                >
                  KV {live.kvCacheHitPct}%
                </span>
              )}
            </div>

            {hm && (
              <div className="meter-grid">
                {hm.gpuPct != null && (
                  <div className="meter-item">
                    <div className="meter-lbl">
                      <span>GPU</span>
                      <span>{hm.gpuPct}%</span>
                    </div>
                    <div className="gauge-track">
                      <div className="gauge-fill seg" style={{ width: `${hm.gpuPct}%` }} />
                    </div>
                  </div>
                )}

                {hm.vramUsedGb != null && hm.vramTotalGb != null && (
                  <div className="meter-item">
                    <div className="meter-lbl">
                      <span>Total Card VRAM</span>
                      <span>
                        {hm.vramUsedGb} / {hm.vramTotalGb} GB
                      </span>
                    </div>
                    <div className="gauge-track">
                      <div
                        className="gauge-fill purple"
                        style={{ width: `${pct(hm.vramUsedGb, hm.vramTotalGb)}%` }}
                      />
                    </div>
                  </div>
                )}

                {hm.ramUsedGb != null && hm.ramTotalGb != null && (
                  <div className="meter-item">
                    <div className="meter-lbl">
                      <span>RAM</span>
                      <span>
                        {hm.ramUsedGb} / {hm.ramTotalGb} GB
                      </span>
                    </div>
                    <div className="gauge-track">
                      <div
                        className="gauge-fill green"
                        style={{ width: `${pct(hm.ramUsedGb, hm.ramTotalGb)}%` }}
                      />
                    </div>
                  </div>
                )}

                {hm.diskFreeGb != null && hm.diskTotalGb != null && (
                  <div className="meter-item">
                    <div className="meter-lbl">
                      <span>Disk</span>
                      <span>
                        {hm.diskFreeGb} / {hm.diskTotalGb} GB
                      </span>
                    </div>
                    <div className="gauge-track">
                      <div
                        className="gauge-fill amber"
                        style={{
                          width: `${pct(hm.diskTotalGb - hm.diskFreeGb, hm.diskTotalGb)}%`
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            {hm && (hm.tempC != null || hm.powerWatts != null) && (
              <div className="rack-footer">
                {hm.tempC != null && <span>Temp {hm.tempC}°C</span>}
                {hm.powerWatts != null && <span>Power {hm.powerWatts}W</span>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
