import React, { useMemo, useState } from "react";
import type {
  CatalogItemInfo,
  FleetTelemetryInfo,
  HardwareNodeInfo,
  JevRouterFailedUpdate,
  ManualSeedPinsInfo,
  WorkspaceInfo
} from "../acp-client.ts";
import { getLoadedModelsForNode } from "../zbolt-utils.ts";

export interface JevRouterFailureModalProps {
  failure: JevRouterFailedUpdate;
  workspaces: WorkspaceInfo[];
  defaultWorkspaceId: string;
  primaryNodes: HardwareNodeInfo[];
  telemetry: FleetTelemetryInfo | null;
  operatingModes: string[];
  defaultNodeId: string;
  defaultModelId?: string;
  defaultOperatingMode: string;
  skills: CatalogItemInfo[];
  memories: CatalogItemInfo[];
  activeSkills: string[];
  activeMemories: string[];
  onRetry: (pauseId: string) => void;
  onEnterManualSeed: (pauseId: string, pins: ManualSeedPinsInfo) => void;
  onHold: (pauseId: string) => void;
}

export function JevRouterFailureModal({
  failure,
  workspaces,
  defaultWorkspaceId,
  primaryNodes,
  telemetry,
  operatingModes,
  defaultNodeId,
  defaultModelId,
  defaultOperatingMode,
  skills,
  memories,
  activeSkills,
  activeMemories,
  onRetry,
  onEnterManualSeed,
  onHold
}: JevRouterFailureModalProps) {
  const [chosenWorkspaceId, setChosenWorkspaceId] = useState<string>(
    workspaces.find((w) => w.id === defaultWorkspaceId)?.id ??
      workspaces[0]?.id ??
      defaultWorkspaceId
  );
  const [chosenNodeId, setChosenNodeId] = useState<string>(
    primaryNodes.find((n) => n.id === defaultNodeId)?.id ?? primaryNodes[0]?.id ?? ""
  );
  const [chosenModelId, setChosenModelId] = useState<string>(defaultModelId ?? "");
  const [chosenMode, setChosenMode] = useState<string>(defaultOperatingMode || "default");
  const [pinnedSkills, setPinnedSkills] = useState<string[]>(() => [...activeSkills]);
  const [pinnedMemories, setPinnedMemories] = useState<string[]>(() => [...activeMemories]);

  const chosenNode = primaryNodes.find((n) => n.id === chosenNodeId) ?? primaryNodes[0];
  const loadedModels = useMemo(
    () => getLoadedModelsForNode(chosenNode, telemetry),
    [chosenNode, telemetry]
  );
  const effectiveModelId =
    chosenModelId && loadedModels.includes(chosenModelId)
      ? chosenModelId
      : loadedModels[0] ?? "";

  function togglePinnedItem(kind: "skill" | "memory", name: string) {
    const setter = kind === "skill" ? setPinnedSkills : setPinnedMemories;
    setter((prev) =>
      prev.includes(name)
        ? prev.filter((x) => x !== name)
        : [...prev, name].sort((a, b) => a.localeCompare(b))
    );
  }

  return (
    <div className="modal-backdrop open">
      <div
        className="modal-box"
        role="dialog"
        aria-modal="true"
        aria-label="Decision Router Failure"
      >
        <div className="modal-head">
          <div>
            <div className="modal-head-title">
              {failure.isTimeout
                ? "Auto-Seed Decision Router Timed Out"
                : "Auto-Seed Decision Router Error"}
            </div>
            <div className="mono-meta">Router Node: {failure.routerNodeName}</div>
          </div>
        </div>
        <div className="modal-body">
          <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            {failure.reason}. Zivatron paused rather than failing open silently. Retry{" "}
            <strong>Auto-Seed</strong> or enter immediately via <strong>Manual-Seed</strong>.
          </p>

          <div className="node-form-grid">
            <label className="form-field">
              <span>Manual-Seed Workspace</span>
              <select
                aria-label="Modal Manual-Seed Workspace"
                className="loadout-select"
                value={chosenWorkspaceId}
                onChange={(e) => setChosenWorkspaceId(e.target.value)}
              >
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({w.localOnly ? "Local-Only" : "Standard"})
                  </option>
                ))}
              </select>
            </label>

            <label className="form-field">
              <span>Manual-Seed Hardware Node</span>
              <select
                aria-label="Modal Manual-Seed Hardware Node"
                className="loadout-select"
                value={chosenNodeId}
                onChange={(e) => setChosenNodeId(e.target.value)}
              >
                {primaryNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="form-field">
              <span>Manual-Seed Loaded Model</span>
              <select
                aria-label="Modal Manual-Seed Loaded Model"
                className="loadout-select"
                value={effectiveModelId}
                onChange={(e) => setChosenModelId(e.target.value)}
              >
                {loadedModels.length === 0 ? (
                  <option value="">No loaded models in VRAM</option>
                ) : (
                  loadedModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))
                )}
              </select>
            </label>

            <label className="form-field">
              <span>Manual-Seed Operating Mode</span>
              <select
                aria-label="Modal Manual-Seed Operating Mode"
                className="loadout-select"
                value={chosenMode}
                onChange={(e) => setChosenMode(e.target.value)}
              >
                {operatingModes.map((mode) => (
                  <option key={mode} value={mode}>
                    {mode}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {(skills.length > 0 || memories.length > 0) && (
            <div className="node-form-grid" style={{ marginTop: 4 }}>
              <div className="form-field">
                <span>Pin Skills ({pinnedSkills.length})</span>
                <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 110, overflowY: "auto" }}>
                  {skills.map((s) => (
                    <label
                      key={s.name}
                      style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}
                    >
                      <input
                        type="checkbox"
                        data-testid={`modal-pin-skill-${s.name}`}
                        checked={pinnedSkills.includes(s.name)}
                        onChange={() => togglePinnedItem("skill", s.name)}
                      />
                      <span>{s.name}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="form-field">
                <span>Pin Memory Modules ({pinnedMemories.length})</span>
                <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 110, overflowY: "auto" }}>
                  {memories.map((m) => (
                    <label
                      key={m.name}
                      style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}
                    >
                      <input
                        type="checkbox"
                        data-testid={`modal-pin-memory-${m.name}`}
                        checked={pinnedMemories.includes(m.name)}
                        onChange={() => togglePinnedItem("memory", m.name)}
                      />
                      <span>{m.name}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onHold(failure.pauseId)}
            >
              Hold Session
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() =>
                onEnterManualSeed(failure.pauseId, {
                  workspaceId: chosenWorkspaceId || undefined,
                  nodeId: chosenNode?.id,
                  modelId:
                    effectiveModelId ||
                    chosenNode?.defaultModel ||
                    chosenNode?.loadedModels[0],
                  operatingMode: chosenMode,
                  activeSkills: pinnedSkills,
                  activeMemories: pinnedMemories
                })
              }
            >
              Enter via Manual-Seed
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onRetry(failure.pauseId)}
            >
              Retry Auto-Seed
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
