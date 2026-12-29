import React from "react";
import type { SessionEventInfo } from "../acp-client.ts";

export interface CompactionDividerProps {
  event: SessionEventInfo;
  onInspectTranscript?: (childSessionId: string) => void;
}

export function CompactionDivider({ event, onInspectTranscript }: CompactionDividerProps) {
  const meta = event.compaction;
  const strategyLabel =
    meta?.strategy === "compaction_subagent"
      ? "Frozen-Prefix Sub-Agent (0%→65%)"
      : meta?.strategy === "active_model_in_band"
        ? "In-Band Warm Cache"
        : meta?.strategy === "deterministic_static"
          ? "Deterministic Static Fallback"
          : "Frozen-Prefix Checkpoint";

  const droppedItems = [
    ...(meta?.prunedSkills ?? meta?.droppedSkills ?? []),
    ...(meta?.prunedMemories ?? meta?.droppedMemories ?? []),
    ...(meta?.prunedMcpServers ?? meta?.droppedMcpServers ?? [])
  ];

  const workerNodeLabel =
    meta?.workerNodeName || meta?.workerNodeId || meta?.compactionNodeId || "";
  const workerModelLabel =
    meta?.workerModelId || meta?.compactionModelId || "";
  const workerBadgePrefix =
    meta?.strategy === "compaction_subagent" ? "Sub-Agent" : "Node";

  return (
    <div
      data-testid="compaction-divider"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        margin: "10px 0",
        padding: "8px 12px",
        borderRadius: "10px",
        background: "rgba(15, 23, 42, 0.48)",
        border: "1px dashed rgba(96, 165, 250, 0.34)"
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap"
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: "10.5px",
              fontWeight: 600,
              color: "var(--accent-light)"
            }}
          >
            ⚡ Context Compacted · {strategyLabel}
          </span>
          {workerNodeLabel && (
            <span
              data-testid="compaction-worker-badge"
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: "10px",
                fontWeight: 600,
                padding: "1px 7px",
                borderRadius: "999px",
                color: "#DBEAFE",
                background: "rgba(37, 99, 235, 0.2)",
                border: "1px solid rgba(96, 165, 250, 0.42)"
              }}
            >
              {workerBadgePrefix}: {workerNodeLabel}
              {workerModelLabel ? ` · ${workerModelLabel}` : ""}
            </span>
          )}
          {meta && (
            <span className="mono-meta" style={{ fontSize: "10.5px" }}>
              ({meta.compactedEventCount} events summarized · {meta.preservedTailEventCount} tail
              events preserved · earlier turns kept visible above)
            </span>
          )}
        </div>

        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {droppedItems.length > 0 && (
            <span
              className="mono-meta"
              data-testid="compaction-divider-pruned"
              style={{ fontSize: "10.5px", color: "var(--amber)" }}
            >
              Pruned: {droppedItems.join(", ")}
            </span>
          )}
          {meta?.compactionChildSessionId && onInspectTranscript && (
            <button
              type="button"
              className="answer-action-btn"
              data-testid="compaction-inspect-transcript-btn"
              onClick={() => onInspectTranscript(meta.compactionChildSessionId!)}
              style={{ fontSize: "10.5px", padding: "2px 8px" }}
            >
              Inspect Sub-Agent Transcript
            </button>
          )}
        </div>
      </div>

      <details style={{ fontSize: "11.5px", color: "var(--text-secondary)" }}>
        <summary
          style={{
            cursor: "pointer",
            fontFamily: "var(--font-mono)",
            fontSize: "10.5px",
            color: "var(--text-muted)"
          }}
        >
          Inspect compaction summary &amp; file ledgers
        </summary>
        <pre
          className="mono-meta"
          style={{
            marginTop: 6,
            padding: "8px 10px",
            borderRadius: "8px",
            background: "rgba(6, 10, 19, 0.72)",
            border: "1px solid var(--border-subtle)",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere"
          }}
        >
          {event.text}
        </pre>
      </details>
    </div>
  );
}
