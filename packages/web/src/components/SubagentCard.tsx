import React, { useState } from "react";
import type { SubagentSummaryInfo } from "../acp-client.ts";

export interface SubagentCardProps {
  subagent: SubagentSummaryInfo;
  expanded?: boolean;
  onToggleExpand?: (childSessionId: string) => void;
  onInspectTranscript: (subagent: SubagentSummaryInfo) => void;
}

function formatStatusLabel(status: SubagentSummaryInfo["status"]): string {
  switch (status) {
    case "routing":
      return "Routing…";
    case "queued":
      return "Queued (Slot Wait)";
    case "running":
      return "Running…";
    case "completed":
      return "Completed";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return "Failed";
  }
}

export function SubagentCard({
  subagent,
  expanded: controlledExpanded,
  onToggleExpand,
  onInspectTranscript
}: SubagentCardProps) {
  const [localExpanded, setLocalExpanded] = useState<boolean>(false);
  const expanded = controlledExpanded ?? localExpanded;
  const handleToggle = () => {
    if (onToggleExpand) {
      onToggleExpand(subagent.childSessionId);
    } else {
      setLocalExpanded((v) => !v);
    }
  };

  return (
    <div
      className={`subagent-card status-${subagent.status} ${expanded ? "expanded" : ""}`}
      data-testid="subagent-card"
    >
      <button
        type="button"
        className="subagent-trigger"
        data-testid="subagent-card-toggle"
        aria-expanded={expanded}
        onClick={handleToggle}
      >
        <div className="subagent-left">
          <span className="subagent-pill">
            {subagent.depth > 1 ? `Sub-Agent · D${subagent.depth}` : "Sub-Agent"}
          </span>
          <strong className="subagent-role">{subagent.role}</strong>
          <span className="mono-meta subagent-target">
            {subagent.nodeName} · {subagent.modelId}
          </span>
          {subagent.fork && <span className="subagent-tag fork">Forked</span>}
          {subagent.async && <span className="subagent-tag async">Async</span>}
          {subagent.worktree && (
            <span className="subagent-tag worktree">
              {subagent.worktreeBranch ? `Worktree: ${subagent.worktreeBranch}` : "Git Worktree"}
            </span>
          )}
        </div>

        <div className="subagent-right">
          <span
            className={`subagent-status-pill ${subagent.status}`}
            data-testid="subagent-status-badge"
          >
            {formatStatusLabel(subagent.status)}
          </span>
          <span className="subagent-chevron" aria-hidden="true">
            ▾
          </span>
        </div>
      </button>

      {expanded && (
        <div className="subagent-body">
          <div className="transcript-line">
            <span className="t-role">Task:</span> {subagent.task}
          </div>
          <div className="transcript-line">
            <span className="t-role">Target:</span> {subagent.nodeName} ({subagent.modelId}) ·{" "}
            {subagent.fork ? "Forked parent context" : "Fresh context"} · Depth {subagent.depth}
          </div>
          {subagent.worktreePath && (
            <div className="transcript-line">
              <span className="t-role">Isolated Git Worktree:</span>{" "}
              {subagent.worktreeBranch ? `${subagent.worktreeBranch} · ` : ""}
              {subagent.worktreePath}
            </div>
          )}
          {subagent.summary && (
            <div className="transcript-line">
              <span className="t-ok">Concise Summary:</span> {subagent.summary}
            </div>
          )}
          {subagent.error && (
            <div className="transcript-line" style={{ color: "var(--amber)" }}>
              <span>Notice:</span> {subagent.error}
            </div>
          )}
          <div className="subagent-actions-row">
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              data-testid="subagent-inspect-transcript-btn"
              onClick={() => onInspectTranscript(subagent)}
            >
              Inspect Transcript
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
