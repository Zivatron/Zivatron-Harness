import React from "react";
import type { CloudConfirmUpdate } from "../acp-client.ts";

export interface CloudConfirmModalProps {
  confirm: CloudConfirmUpdate;
  onApprove: (pauseId: string) => void;
  onDeny: (pauseId: string) => void;
}

export function CloudConfirmModal({ confirm, onApprove, onDeny }: CloudConfirmModalProps) {
  return (
    <div className="modal-backdrop open">
      <div className="modal-box" role="dialog" aria-modal="true" aria-label="Cloud Confirmation">
        <div className="modal-head">
          <div>
            <div className="modal-head-title">Cloud Confirmation Gate</div>
            <div className="mono-meta">
              Workspace: {confirm.workspaceId} · Policy: {confirm.gateMode}
            </div>
          </div>
        </div>
        <div className="modal-body">
          <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            This turn will send context to cloud Hardware Node <strong>{confirm.nodeName}</strong> (
            <code>{confirm.modelId}</code>).
          </p>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onDeny(confirm.pauseId)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onApprove(confirm.pauseId)}
            >
              Approve Cloud Call
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
