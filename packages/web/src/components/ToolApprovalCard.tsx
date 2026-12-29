import React from "react";
import type {
  PendingToolApprovalInfo,
  ToolApprovalDecision
} from "../acp-client.ts";

export interface ToolApprovalCardProps {
  approval: PendingToolApprovalInfo;
  resolvedDecision?: ToolApprovalDecision;
  busy?: boolean;
  onDecide: (approvalId: string, decision: ToolApprovalDecision) => void;
}

export function ToolApprovalCard({
  approval,
  resolvedDecision,
  busy = false,
  onDecide
}: ToolApprovalCardProps) {
  const statusClass =
    resolvedDecision === "deny"
      ? "denied"
      : resolvedDecision
        ? "approved"
        : "";

  return (
    <div
      className={`approval-card ${statusClass}`}
      data-testid="tool-approval-card"
    >
      <div className="approval-top">
        <div className="approval-title">
          <span>Tool Approval Required</span>
          <span className="code-inline">{approval.toolName}</span>
        </div>
        <span className="policy-tag">
          Policy: {approval.policy} · {approval.workspaceId}
        </span>
      </div>

      <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
        {approval.reason}
      </div>

      <pre className="approval-preview">{approval.argsPreview}</pre>

      {resolvedDecision ? (
        <div className="approval-status-line">
          <span
            style={{
              color: resolvedDecision === "deny" ? "#FCA5A5" : "#86EFAC"
            }}
          >
            {resolvedDecision === "deny"
              ? "Denied — returned clean denial to model"
              : resolvedDecision === "allow_workspace"
                ? "Approved — Always Allow (this Workspace)"
                : resolvedDecision === "allow_session"
                  ? "Approved — Allow for Session"
                  : "Approved — Allow Once"}
          </span>
        </div>
      ) : (
        <div className="approval-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => onDecide(approval.id, "allow_once")}
          >
            Allow Once
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => onDecide(approval.id, "allow_session")}
          >
            Allow for Session
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => onDecide(approval.id, "allow_workspace")}
          >
            Always Allow (this Workspace)
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => onDecide(approval.id, "deny")}
          >
            Deny
          </button>
        </div>
      )}
    </div>
  );
}
