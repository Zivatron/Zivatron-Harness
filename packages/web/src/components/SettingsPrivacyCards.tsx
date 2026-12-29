import React from "react";
import type { WorkspaceInfo } from "../acp-client.ts";

export interface SettingsPrivacyCardsProps {
  activeWorkspace: WorkspaceInfo | undefined;
  cloudConfirmationGate: "once_per_session" | "every_turn" | "auto";
  toolApprovalPolicy: "safe" | "balanced" | "yolo";
  maxSubagentDepth?: number;
  onToggleWorkspaceLocalOnly: (workspaceId: string, nextLocalOnly: boolean) => Promise<void>;
  onChangeCloudGate: (nextGate: "once_per_session" | "every_turn" | "auto") => Promise<void>;
  onChangeMaxSubagentDepth?: (nextDepth: 1 | 2) => Promise<void>;
}

export function SettingsPrivacyCards({
  activeWorkspace,
  cloudConfirmationGate,
  toolApprovalPolicy,
  maxSubagentDepth = 1,
  onToggleWorkspaceLocalOnly,
  onChangeCloudGate,
  onChangeMaxSubagentDepth
}: SettingsPrivacyCardsProps) {
  const wsId = activeWorkspace?.id ?? "default";
  const isLocalOnly = Boolean(activeWorkspace?.localOnly);
  const activeDepth = maxSubagentDepth === 2 ? 2 : 1;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div className="panel-card">
        <h2>Policy &amp; Privacy Settings</h2>
        <p style={{ color: "var(--text-secondary)", lineHeight: 1.5, margin: 0 }}>
          Active Tool Approval Policy:{" "}
          <strong style={{ color: "var(--accent-light)" }}>{toolApprovalPolicy}</strong>
        </p>
      </div>

      {/* Workspace Local-Only Lock */}
      <div className="setting-row">
        <div>
          <strong style={{ fontSize: "14px" }}>🔒 Local-Only Lock ({wsId})</strong>
          <p style={{ fontSize: "12.5px", color: "var(--text-secondary)", margin: "4px 0 0" }}>
            Hard-blocks all cloud APIs and visually locks cloud Hardware Nodes in the Environment
            Monitor for this Workspace.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={isLocalOnly}
          aria-label={`Local-Only Lock for ${wsId}`}
          className={`switch ${isLocalOnly ? "on" : ""}`}
          onClick={() => void onToggleWorkspaceLocalOnly(wsId, !isLocalOnly)}
        >
          <span className="switch-knob" />
        </button>
      </div>

      {/* Cloud Escalation Confirmation Gate */}
      <div className="panel-card">
        <div>
          <strong style={{ fontSize: "14px" }}>Cloud Escalation Confirmation Gate</strong>
          <p style={{ fontSize: "12.5px", color: "var(--text-secondary)", margin: "4px 0 0" }}>
            In standard (non-Local-Only) Workspaces, choose when Zivatron asks for confirmation
            before calling a cloud Hardware Node.
          </p>
        </div>
        <div className="policy-cards">
          <button
            type="button"
            className={`policy-opt ${cloudConfirmationGate === "once_per_session" ? "selected" : ""}`}
            onClick={() => void onChangeCloudGate("once_per_session")}
          >
            <div style={{ fontWeight: 600, color: "var(--accent-light)", marginBottom: 4 }}>
              Once per session (Default)
            </div>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Ask once on the first cloud call in a session, then allow follow-ups in that session.
            </div>
          </button>

          <button
            type="button"
            className={`policy-opt ${cloudConfirmationGate === "every_turn" ? "selected" : ""}`}
            onClick={() => void onChangeCloudGate("every_turn")}
          >
            <div style={{ fontWeight: 600, color: "var(--amber)", marginBottom: 4 }}>
              Every turn
            </div>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Require an explicit click before every single prompt sent to a cloud model.
            </div>
          </button>

          <button
            type="button"
            className={`policy-opt ${cloudConfirmationGate === "auto" ? "selected" : ""}`}
            onClick={() => void onChangeCloudGate("auto")}
          >
            <div style={{ fontWeight: 600, color: "var(--green)", marginBottom: 4 }}>Auto</div>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Allow cloud nodes automatically in standard Workspaces (Local-Only still hard-blocks).
            </div>
          </button>
        </div>
      </div>

      {/* Multi-Hardware Sub-Agent Recursion Depth */}
      <div className="panel-card">
        <div>
          <strong style={{ fontSize: "14px" }}>Multi-Hardware Sub-Agent Recursion Depth</strong>
          <p style={{ fontSize: "12.5px", color: "var(--text-secondary)", margin: "4px 0 0" }}>
            Controls how deep <code>spawn_subagent</code> workers can delegate across your Hardware
            Node fleet. Deeper recursion beyond this limit is rejected cleanly.
          </p>
        </div>
        <div className="policy-cards">
          <button
            type="button"
            data-testid="subagent-depth-1-btn"
            className={`policy-opt ${activeDepth === 1 ? "selected" : ""}`}
            onClick={() => onChangeMaxSubagentDepth && void onChangeMaxSubagentDepth(1)}
          >
            <div style={{ fontWeight: 600, color: "var(--accent-light)", marginBottom: 4 }}>
              Depth 1 (Default)
            </div>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Main session spawns parallel worker sub-agents; sub-agents cannot spawn sub-agents.
            </div>
          </button>

          <button
            type="button"
            data-testid="subagent-depth-2-btn"
            className={`policy-opt ${activeDepth === 2 ? "selected" : ""}`}
            onClick={() => onChangeMaxSubagentDepth && void onChangeMaxSubagentDepth(2)}
          >
            <div style={{ fontWeight: 600, color: "var(--purple)", marginBottom: 4 }}>
              Depth 2 (Power-User Max)
            </div>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Allows depth-1 coordinator sub-agents to spawn depth-2 specialist workers (hard-capped
              at 2).
            </div>
          </button>
        </div>
      </div>
    </div>
  );
}
