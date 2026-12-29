import React from "react";
import type {
  ToolApprovalPolicyMode,
  WorkspaceInfo
} from "../acp-client.ts";

export interface ToolPolicySettingsProps {
  globalPolicy: ToolApprovalPolicyMode;
  globalUnrestrictedYolo: boolean;
  activeWorkspace?: WorkspaceInfo;
  onUpdateGlobalPolicy: (
    policy: ToolApprovalPolicyMode,
    unrestrictedYolo?: boolean
  ) => void;
  onUpdateWorkspaceOverride: (
    workspaceId: string,
    policy: ToolApprovalPolicyMode | null,
    unrestrictedYolo?: boolean | null
  ) => void;
}

export function ToolPolicySettings({
  globalPolicy,
  globalUnrestrictedYolo,
  activeWorkspace,
  onUpdateGlobalPolicy,
  onUpdateWorkspaceOverride
}: ToolPolicySettingsProps) {
  const effectivePolicy: ToolApprovalPolicyMode =
    activeWorkspace?.toolApprovalPolicy ?? globalPolicy;
  const effectiveUnrestricted =
    activeWorkspace?.unrestrictedYolo !== null &&
    activeWorkspace?.unrestrictedYolo !== undefined
      ? activeWorkspace.unrestrictedYolo
      : globalUnrestrictedYolo;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Global Tool Approval Policy */}
      <div className="panel-card">
        <div>
          <strong style={{ fontSize: "14px" }}>Global Tool Approval Policy</strong>
          <p style={{ fontSize: "12.5px", color: "var(--text-secondary)", marginTop: 2 }}>
            Applies to interactive chat tools across Workspaces unless overridden per Workspace.
          </p>
        </div>
        <div className="policy-cards">
          <button
            type="button"
            data-testid="policy-card-safe"
            className={`policy-opt ${globalPolicy === "safe" ? "selected" : ""}`}
            onClick={() => onUpdateGlobalPolicy("safe", false)}
          >
            <div style={{ fontWeight: 600, color: "var(--green)", marginBottom: 4 }}>Safe</div>
            <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
              Ask before every file write, command, or external web tool.
            </div>
          </button>

          <button
            type="button"
            data-testid="policy-card-balanced"
            className={`policy-opt ${globalPolicy === "balanced" ? "selected" : ""}`}
            onClick={() => onUpdateGlobalPolicy("balanced", false)}
          >
            <div style={{ fontWeight: 600, color: "var(--accent-light)", marginBottom: 4 }}>
              Balanced (Recommended)
            </div>
            <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
              Auto-allow Workspace reads &amp; web lookups; confirm writes, edits, and commands.
            </div>
          </button>

          <button
            type="button"
            data-testid="policy-card-yolo"
            className={`policy-opt ${globalPolicy === "yolo" ? "selected-yolo" : ""}`}
            onClick={() => onUpdateGlobalPolicy("yolo", globalUnrestrictedYolo)}
          >
            <div style={{ fontWeight: 600, color: "var(--amber)", marginBottom: 4 }}>YOLO</div>
            <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
              Execute tools automatically with a persistent warning banner. Catastrophic OS wipes
              stay blocked by default.
            </div>
          </button>
        </div>
      </div>

      {/* Per-Workspace Override */}
      {activeWorkspace && (
        <div className="setting-row">
          <div>
            <strong style={{ fontSize: "14px" }}>
              Workspace Override ({activeWorkspace.name})
            </strong>
            <p style={{ fontSize: "12.5px", color: "var(--text-secondary)", marginTop: 2 }}>
              Override the global Tool Approval Policy for this Workspace only. Effective policy:{" "}
              <strong style={{ color: "var(--accent-light)" }}>{effectivePolicy}</strong>.
            </p>
          </div>
          <select
            aria-label="Workspace Tool Policy Override"
            className="loadout-select"
            value={activeWorkspace.toolApprovalPolicy ?? "inherit"}
            onChange={(e) => {
              const val = e.target.value;
              onUpdateWorkspaceOverride(
                activeWorkspace.id,
                val === "inherit" ? null : (val as ToolApprovalPolicyMode),
                val === "yolo" ? activeWorkspace.unrestrictedYolo ?? false : null
              );
            }}
          >
            <option value="inherit">Inherit Global ({globalPolicy})</option>
            <option value="safe">Safe</option>
            <option value="balanced">Balanced</option>
            <option value="yolo">YOLO</option>
          </select>
        </div>
      )}

      {/* Unrestricted YOLO toggle (only relevant when effective policy is YOLO) */}
      {effectivePolicy === "yolo" && (
        <div className="setting-row">
          <div>
            <strong style={{ fontSize: "14px", color: "var(--amber)" }}>
              Unrestricted YOLO (Disable Catastrophic Command Guard)
            </strong>
            <p style={{ fontSize: "12.5px", color: "var(--text-secondary)", marginTop: 2 }}>
              Allows destructive OS/disk-wipe commands without blocking. Leave off unless you
              explicitly need unrestricted shell execution.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={effectiveUnrestricted}
            aria-label="Unrestricted YOLO"
            className={`switch ${effectiveUnrestricted ? "on" : ""}`}
            onClick={() => {
              if (activeWorkspace?.toolApprovalPolicy === "yolo") {
                onUpdateWorkspaceOverride(activeWorkspace.id, "yolo", !effectiveUnrestricted);
              } else {
                onUpdateGlobalPolicy("yolo", !globalUnrestrictedYolo);
              }
            }}
          >
            <span className="switch-knob" />
          </button>
        </div>
      )}
    </div>
  );
}
