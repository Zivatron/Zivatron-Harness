import React from "react";
import type { CompactionStatusInfo } from "../acp-client.ts";

export interface ContextBudgetCardProps {
  usedTokens: number;
  usedLabel: string;
  contextWindow: number;
  displayPct: number;
  barWidthPct: number;
  status: CompactionStatusInfo;
  statusLabel: string;
  precomputedReady?: boolean;
  canCompact?: boolean;
  compacting?: boolean;
  onCompactNow?: () => void;
}

export function ContextBudgetCard({
  usedLabel,
  contextWindow,
  displayPct,
  barWidthPct,
  status,
  statusLabel,
  precomputedReady,
  canCompact = false,
  compacting = false,
  onCompactNow
}: ContextBudgetCardProps) {
  const statusStyles: React.CSSProperties =
    status === "pre_compacting"
      ? {
          background: "rgba(245, 158, 11, 0.14)",
          color: "#FCD34D",
          border: "1px solid rgba(245, 158, 11, 0.36)"
        }
      : status === "compacted"
        ? {
            background: "rgba(59, 130, 246, 0.16)",
            color: "#93C5FD",
            border: "1px solid rgba(96, 165, 250, 0.38)"
          }
        : {
            background: "rgba(34, 197, 94, 0.14)",
            color: "#86EFAC",
            border: "1px solid rgba(34, 197, 94, 0.32)"
          };

  const windowK = Math.max(1, Math.round(contextWindow / 1024));
  const isCompactionWorking = compacting || status === "pre_compacting";

  return (
    <div
      className={`ctx-card ${isCompactionWorking ? "working-glitz" : ""}`}
      data-testid="context-budget-card"
    >
      <div className="ctx-top-row" style={{ gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <strong>Context Budget</strong>
          <span
            data-testid="context-budget-status"
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: "10px",
              fontWeight: 600,
              padding: "1px 7px",
              borderRadius: "999px",
              ...statusStyles
            }}
          >
            {statusLabel}
          </span>
          {precomputedReady && status !== "pre_compacting" && (
            <span
              className="mono-meta"
              data-testid="context-budget-staged-pill"
              style={{ fontSize: "9.5px", color: "var(--amber)" }}
              title="0%→65% frozen prefix summary is staged and ready to snap at 80%"
            >
              Staged
            </span>
          )}
        </div>

        <span className="mono-meta" data-testid="context-budget-label">
          {usedLabel} / {windowK}k tok ({displayPct}%)
        </span>
      </div>

      <div className="ctx-bar-wrap">
        <div
          className="ctx-bar-fill"
          data-testid="context-budget-fill"
          style={{ width: `${barWidthPct}%` }}
        />
        <div className="ctx-marker m-65">
          <span className="ctx-marker-lbl" style={{ color: "var(--amber)" }}>
            65% Pre-Compact
          </span>
        </div>
        <div className="ctx-marker m-80">
          <span className="ctx-marker-lbl" style={{ color: "var(--red)" }}>
            80% Snap
          </span>
        </div>
      </div>

      {onCompactNow && (
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginTop: 2
          }}
        >
          <span className="mono-meta" style={{ fontSize: "10px" }}>
            Frozen-prefix snap · KV safe
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="context-budget-compact-btn"
            aria-label="Compact context (/compact)"
            disabled={!canCompact || compacting}
            onClick={() => onCompactNow()}
            style={{ padding: "2px 8px", fontSize: "10.5px" }}
          >
            {compacting ? "Compacting…" : "/compact"}
          </button>
        </div>
      )}
    </div>
  );
}
