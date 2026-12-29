import React from "react";
import type { FailoverPauseUpdate } from "../acp-client.ts";

export interface FailoverPauseModalProps {
  pause: FailoverPauseUpdate;
  onWaitRetry: (pauseId: string) => void;
  onApproveAlternative: (pauseId: string, nodeId: string, modelId: string) => void;
  onHoldSession: (pauseId: string) => void;
}

export function FailoverPauseModal({
  pause,
  onWaitRetry,
  onApproveAlternative,
  onHoldSession
}: FailoverPauseModalProps) {
  return (
    <div className="modal-backdrop open">
      <div className="modal-box" role="dialog" aria-modal="true" aria-label="Quality-Preserving Failover">
        <div className="modal-head">
          <div>
            <div className="modal-head-title">Quality-Preserving Failover Pause</div>
            <div className="mono-meta">
              Target: {pause.targetNodeName} (Tier: {pause.targetTier})
            </div>
          </div>
        </div>
        <div className="modal-body">
          <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            {pause.reason}. Zivatron paused rather than silently downgrading model quality.
          </p>

          {pause.alternatives.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="mono-meta">Approve an alternative Hardware Node:</div>
              {pause.alternatives.map((alt) => (
                <div key={alt.nodeId} className="rack-card">
                  <div className="rack-card-top">
                    <div>
                      <div className="rack-title">{alt.name}</div>
                      <div className="rack-subtitle">
                        {alt.modelId} · Tier: {alt.tier} · {alt.isCloud ? "Cloud Opt-In" : "Local"}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() =>
                        onApproveAlternative(pause.pauseId, alt.nodeId, alt.modelId)
                      }
                    >
                      Approve {alt.shortName}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onHoldSession(pause.pauseId)}
            >
              Hold Session
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onWaitRetry(pause.pauseId)}
            >
              Wait / Retry
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
