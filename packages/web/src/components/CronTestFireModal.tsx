import React, { useEffect, useRef, useState } from "react";
import type {
  AcpNotificationEnvelope,
  CronApprovedFingerprintInfo,
  CronJobInfo,
  CronRunInfo,
  PendingToolApprovalInfo,
  ToolApprovalDecision,
  ZivatronAcpClient
} from "../acp-client.ts";
import { ToolApprovalCard } from "./ToolApprovalCard.tsx";

export interface CronTestFireModalProps {
  cron: CronJobInfo;
  client: ZivatronAcpClient;
  onLocked: (updatedCron: CronJobInfo) => void;
  onClose: () => void;
}

interface LiveToolStep {
  callId: string;
  toolName: string;
  argsPreview: string;
  status: "running" | "done" | "error";
  outputPreview?: string;
}

export function CronTestFireModal({
  cron,
  client,
  onLocked,
  onClose
}: CronTestFireModalProps) {
  const [phase, setPhase] = useState<"running" | "ready_to_lock" | "locking" | "error">("running");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [streamText, setStreamText] = useState<string>("");
  const [toolSteps, setToolSteps] = useState<LiveToolStep[]>([]);
  const [approvals, setApprovals] = useState<PendingToolApprovalInfo[]>([]);
  const [resolvedMap, setResolvedMap] = useState<Record<string, ToolApprovalDecision>>({});
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [completedRun, setCompletedRun] = useState<CronRunInfo | null>(null);
  const [fingerprints, setFingerprints] = useState<CronApprovedFingerprintInfo[]>([]);

  const startedRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const testFireSessionIdRef = useRef<string | null>(null);
  const cancelRequestedRef = useRef<boolean>(false);
  const initialLastRunSessionIdRef = useRef<string | null>(cron.lastRunSessionId ?? null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;

    const bufferedBySession = new Map<string, AcpNotificationEnvelope[]>();

    function applySessionEnvelope(envelope: AcpNotificationEnvelope) {
      if (!mountedRef.current) return;
      const u = envelope.update;
      if (u.sessionUpdate === "agent_message_chunk") {
        setStreamText((prev) => prev + u.text);
      } else if (u.sessionUpdate === "tool_call_started") {
        setToolSteps((prev) => [
          ...prev,
          {
            callId: u.callId,
            toolName: u.toolName,
            argsPreview: u.argsPreview,
            status: "running"
          }
        ]);
      } else if (u.sessionUpdate === "tool_call_completed") {
        setToolSteps((prev) =>
          prev.map((s) =>
            s.callId === u.callId
              ? {
                  ...s,
                  status: u.isError ? "error" : "done",
                  outputPreview: u.outputPreview
                }
              : s
          )
        );
      } else if (u.sessionUpdate === "tool_approval_requested") {
        setApprovals((prev) =>
          prev.some((a) => a.id === u.approval.id) ? prev : [...prev, u.approval]
        );
      } else if (u.sessionUpdate === "tool_approval_resolved") {
        setResolvedMap((prev) => ({ ...prev, [u.approvalId]: u.decision }));
        setResolvingId((prev) => (prev === u.approvalId ? null : prev));
      } else if (u.sessionUpdate === "turn_completed" && u.assistantEvent?.text) {
        setStreamText(u.assistantEvent.text);
      }
    }

    function bindTestFireSessionId(sessionId: string) {
      if (testFireSessionIdRef.current === sessionId) return;
      testFireSessionIdRef.current = sessionId;
      if (cancelRequestedRef.current) {
        void client.cancelSession(sessionId).catch(() => {});
        return;
      }
      const queued = bufferedBySession.get(sessionId);
      bufferedBySession.clear();
      if (queued) {
        for (const env of queued) {
          applySessionEnvelope(env);
        }
      }
    }

    const unsubCrons = client.onCronsUpdate((payload) => {
      if (!testFireSessionIdRef.current) {
        const activeTestFireRun = payload.runs.find(
          (r) =>
            r.cronId === cron.id &&
            r.trigger === "test_fire" &&
            r.sessionId !== initialLastRunSessionIdRef.current
        );
        if (activeTestFireRun) {
          bindTestFireSessionId(activeTestFireRun.sessionId);
        } else {
          const updatedCron = payload.crons.find((c) => c.id === cron.id);
          if (
            updatedCron?.lastRunSessionId &&
            updatedCron.lastRunSessionId !== initialLastRunSessionIdRef.current
          ) {
            bindTestFireSessionId(updatedCron.lastRunSessionId);
          }
        }
      }

      if (mountedRef.current && testFireSessionIdRef.current) {
        const matchingRun = payload.runs.find(
          (r) => r.sessionId === testFireSessionIdRef.current
        );
        if (matchingRun) {
          setFingerprints(matchingRun.approvedFingerprints);
        }
      }
    });

    const unsubSession = client.onSessionUpdate((envelope) => {
      if (!testFireSessionIdRef.current) {
        const list = bufferedBySession.get(envelope.sessionId) ?? [];
        list.push(envelope);
        bufferedBySession.set(envelope.sessionId, list);
        return;
      }
      // Strictly filter by the active Test-Fire sessionId so concurrent sessions never bleed in!
      if (envelope.sessionId !== testFireSessionIdRef.current) {
        return;
      }
      applySessionEnvelope(envelope);
    });

    client
      .testFireCron(cron.id)
      .then((res) => {
        bindTestFireSessionId(res.session.id);
        if (!mountedRef.current || cancelRequestedRef.current) return;
        setCompletedRun(res.run);
        setFingerprints(res.approvedFingerprints);
        setPhase("ready_to_lock");
      })
      .catch((err) => {
        if (!mountedRef.current || cancelRequestedRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setPhase("error");
      });

    return () => {
      unsubCrons();
      unsubSession();
    };
  }, [client, cron.id]);

  function handleDismiss() {
    if (phase === "running") {
      cancelRequestedRef.current = true;
      if (testFireSessionIdRef.current) {
        void client.cancelSession(testFireSessionIdRef.current).catch(() => {});
      }
    }
    onClose();
  }

  async function handleApprovalDecision(approvalId: string, decision: ToolApprovalDecision) {
    setResolvingId(approvalId);
    try {
      await client.approveToolCall(approvalId, decision);
      if (mountedRef.current) {
        setResolvedMap((prev) => ({ ...prev, [approvalId]: decision }));
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setResolvingId(null);
      }
    }
  }

  async function handleLockAndActivate() {
    if (!completedRun) return;
    setPhase("locking");
    try {
      const res = await client.lockCron(cron.id, completedRun.id);
      onLocked(res.cron);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setPhase("error");
      }
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Test-Fire & Lock: ${cron.name}`}
      data-testid="cron-test-fire-modal"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(5, 8, 15, 0.78)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 90,
        padding: 20
      }}
    >
      <div
        className="panel-card"
        style={{
          width: "min(680px, 100%)",
          maxHeight: "88vh",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 14,
          border: "1px solid rgba(96, 165, 250, 0.35)"
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16 }}>Test-Fire &amp; Lock · {cron.name}</h3>
            <p className="mono-meta" style={{ margin: "4px 0 0" }}>
              Review and approve each live tool call. Clicking <strong>Lock &amp; Activate</strong>{" "}
              locks these exact action fingerprints for unattended scheduled runs.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleDismiss}
            disabled={phase === "locking"}
          >
            Close
          </button>
        </div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 8,
            fontSize: 12,
            color: "var(--text-secondary)"
          }}
        >
          <span className="pill-badge">Schedule: {cron.scheduleSummary}</span>
          <span className="pill-badge">Workspace: {cron.workspaceId}</span>
          <span className="pill-badge">
            ENVIRONMENT.md: {cron.includeEnvironmentMd ? "Included" : "Omitted"}
          </span>
          {cron.orderedSkills.length > 0 && (
            <span className="pill-badge">
              Skills: {cron.orderedSkills.join(" → ")}
            </span>
          )}
        </div>

        {errorMsg && (
          <div
            role="alert"
            style={{
              padding: "10px 12px",
              borderRadius: 8,
              background: "rgba(239, 68, 68, 0.14)",
              border: "1px solid rgba(239, 68, 68, 0.45)",
              color: "#FCA5A5",
              fontSize: 13
            }}
          >
            {errorMsg}
          </div>
        )}

        {approvals.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {approvals.map((approval) => (
              <ToolApprovalCard
                key={approval.id}
                approval={approval}
                resolvedDecision={resolvedMap[approval.id]}
                busy={resolvingId === approval.id}
                onDecide={(id, dec) => void handleApprovalDecision(id, dec)}
              />
            ))}
          </div>
        )}

        {toolSteps.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="mono-meta" style={{ fontWeight: 600 }}>
              Live Tool Calls ({toolSteps.length})
            </div>
            {toolSteps.map((step) => (
              <div
                key={step.callId}
                style={{
                  padding: "8px 10px",
                  borderRadius: 8,
                  background: "rgba(15, 23, 42, 0.72)",
                  border: "1px solid rgba(148, 163, 184, 0.18)",
                  fontSize: 12.5
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <strong>{step.toolName}</strong>
                  <span className="mono-meta">
                    {step.status === "running"
                      ? "Running..."
                      : step.status === "error"
                        ? "Error"
                        : "Completed"}
                  </span>
                </div>
                <div className="mono-meta" style={{ marginTop: 3, wordBreak: "break-all" }}>
                  {step.argsPreview}
                </div>
              </div>
            ))}
          </div>
        )}

        <div
          style={{
            padding: "10px 12px",
            borderRadius: 8,
            background: "rgba(15, 23, 42, 0.6)",
            border: "1px solid rgba(148, 163, 184, 0.16)",
            minHeight: 54
          }}
        >
          <div className="mono-meta" style={{ marginBottom: 4 }}>
            {phase === "running" ? "Running live Test-Fire turn..." : "Test-Fire Output"}
          </div>
          <div style={{ whiteSpace: "pre-wrap", fontSize: 13.5, lineHeight: 1.55 }}>
            {streamText || (phase === "running" ? "Waiting for model response..." : "Completed.")}
          </div>
        </div>

        <div
          style={{
            padding: "10px 12px",
            borderRadius: 8,
            background: "rgba(30, 58, 138, 0.16)",
            border: "1px solid rgba(96, 165, 250, 0.28)"
          }}
          data-testid="test-fire-fingerprints"
        >
          <div className="mono-meta" style={{ fontWeight: 600, marginBottom: 6 }}>
            Captured Action Fingerprints to Lock ({fingerprints.length})
          </div>
          {fingerprints.length === 0 ? (
            <div className="mono-meta">
              {phase === "running"
                ? "Approved tool calls will appear here as you review them..."
                : "No tool calls required — locking will activate this cron with an empty tool allowlist."}
            </div>
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.6 }}>
              {fingerprints.map((fp) => (
                <li key={`${fp.toolName}:${fp.pattern}`}>
                  <code>{fp.toolName}</code> · <code>{fp.pattern}</code>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleDismiss}
            disabled={phase === "locking"}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={phase !== "ready_to_lock" || !completedRun}
            onClick={() => void handleLockAndActivate()}
          >
            {phase === "locking" ? "Locking..." : "Lock & Activate"}
          </button>
        </div>
      </div>
    </div>
  );
}
