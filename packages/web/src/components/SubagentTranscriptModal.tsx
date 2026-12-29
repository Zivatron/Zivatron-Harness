import React, { useEffect, useState } from "react";
import type {
  SessionEventInfo,
  SubagentSummaryInfo,
  ZivatronAcpClient
} from "../acp-client.ts";

export interface SubagentTranscriptModalProps {
  subagent: SubagentSummaryInfo;
  client: ZivatronAcpClient | null;
  onClose: () => void;
}

export function SubagentTranscriptModal({
  subagent,
  client,
  onClose
}: SubagentTranscriptModalProps) {
  const [childEvents, setChildEvents] = useState<SessionEventInfo[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!client || !subagent.childSessionId || subagent.childSessionId.startsWith("pending_")) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void client
      .loadSession(subagent.childSessionId)
      .then((res) => {
        if (cancelled) return;
        setChildEvents(res.allEvents);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, subagent.childSessionId, subagent.status, subagent.completedAt]);

  return (
    <div className="modal-backdrop open">
      <div
        className="modal-box modal-wide"
        role="dialog"
        aria-modal="true"
        aria-label={`Sub-Agent Transcript: ${subagent.role}`}
      >
        <div className="modal-head">
          <div>
            <div className="modal-head-title">Sub-Agent Transcript: {subagent.role}</div>
            <div className="mono-meta">
              {subagent.nodeName} · {subagent.modelId} ·{" "}
              {subagent.fork ? "Forked Context" : "Fresh Context"} · Status: {subagent.status} ·
              Child Session: {subagent.childSessionId}
            </div>
            {subagent.worktreePath && (
              <div className="mono-meta">
                Git Worktree: {subagent.worktreeBranch ?? "isolated"} ({subagent.worktreePath})
              </div>
            )}
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
          >
            Close Transcript
          </button>
        </div>

        <div className="modal-body subagent-transcript-scroll">
          {loading && <div className="mono-meta">Loading child session transcript…</div>}
          {loadError && (
            <div className="error-banner" role="alert">
              Failed to load child transcript: {loadError}
            </div>
          )}
          {!loading && !loadError && childEvents.length === 0 && (
            <div className="mono-meta">No persisted child events yet.</div>
          )}

          {childEvents.map((ev) => {
            if (ev.kind === "tool_call" && ev.toolCalls) {
              return (
                <div key={ev.id} className="subagent-event-row kind-tool-call">
                  <div className="mono-meta" style={{ color: "var(--accent-light)" }}>
                    Tool Call ({ev.toolCalls.map((t) => t.name).join(", ")})
                  </div>
                  {ev.text && <div className="subagent-event-text">{ev.text}</div>}
                  {ev.toolCalls.map((tc) => (
                    <pre key={tc.id} className="subagent-code-block">
                      {tc.name}({JSON.stringify(tc.arguments, null, 2)})
                    </pre>
                  ))}
                </div>
              );
            }

            if (ev.kind === "tool_result") {
              return (
                <div key={ev.id} className="subagent-event-row kind-tool-result">
                  <div
                    className="mono-meta"
                    style={{ color: ev.isError ? "var(--amber)" : "var(--green)" }}
                  >
                    {ev.isError ? "⚠ Tool Output / Recovery" : "✓ Tool Output"}:{" "}
                    {ev.toolName ?? "tool"}
                  </div>
                  <pre className="subagent-code-block">{ev.text}</pre>
                </div>
              );
            }

            const label =
              ev.role === "user"
                ? ev.userVisible
                  ? "Delegated Task"
                  : "Forked Parent Context"
                : `Sub-Agent Response (${subagent.nodeName || ev.nodeId || subagent.nodeId} · ${
                    ev.modelId ?? subagent.modelId
                  })`;

            return (
              <div key={ev.id} className={`subagent-event-row role-${ev.role}`}>
                <div className="mono-meta" style={{ fontWeight: 600 }}>
                  {label}
                </div>
                <div className="subagent-event-text">{ev.text}</div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
