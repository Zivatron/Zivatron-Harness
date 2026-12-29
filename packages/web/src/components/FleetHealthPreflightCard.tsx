import React, { useState } from "react";
import type {
  PreflightCheckStatusInfo,
  RigPreflightNodeReportInfo,
  RigPreflightReportInfo
} from "../acp-client.ts";

export interface FleetHealthPreflightCardProps {
  nodeCount: number;
  onRunPreflight: () => Promise<{ report: RigPreflightReportInfo }>;
}

function statusPillStyle(status: PreflightCheckStatusInfo): React.CSSProperties {
  switch (status) {
    case "pass":
      return {
        background: "rgba(34, 197, 94, 0.14)",
        color: "#4ADE80",
        border: "1px solid rgba(34, 197, 94, 0.35)"
      };
    case "fallback":
      return {
        background: "rgba(59, 130, 246, 0.15)",
        color: "#93C5FD",
        border: "1px solid rgba(59, 130, 246, 0.35)"
      };
    case "warn":
      return {
        background: "rgba(245, 158, 11, 0.15)",
        color: "#FCD34D",
        border: "1px solid rgba(245, 158, 11, 0.38)"
      };
    case "fail":
      return {
        background: "rgba(239, 68, 68, 0.16)",
        color: "#FCA5A5",
        border: "1px solid rgba(239, 68, 68, 0.42)"
      };
    case "skipped":
      return {
        background: "rgba(148, 163, 184, 0.12)",
        color: "#94A3B8",
        border: "1px solid rgba(148, 163, 184, 0.25)"
      };
  }
}

function statusLabel(status: PreflightCheckStatusInfo): string {
  switch (status) {
    case "pass":
      return "PASS";
    case "fallback":
      return "FALLBACK";
    case "warn":
      return "WARN";
    case "fail":
      return "FAIL";
    case "skipped":
      return "SKIP";
  }
}

function CheckRow({
  label,
  status,
  detail,
  fallbackDetail
}: {
  label: string;
  status: PreflightCheckStatusInfo;
  detail: string;
  fallbackDetail?: string;
}) {
  if (status === "skipped") return null;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 3,
        padding: "6px 8px",
        borderRadius: 6,
        background: "rgba(15, 23, 42, 0.55)",
        border: "1px solid rgba(148, 163, 184, 0.14)"
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap"
        }}
      >
        <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-primary)" }}>
          {label}
        </span>
        <span
          style={{
            ...statusPillStyle(status),
            padding: "1px 7px",
            borderRadius: 999,
            fontSize: 10.5,
            fontWeight: 700,
            letterSpacing: "0.04em"
          }}
        >
          {statusLabel(status)}
        </span>
      </div>
      <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.4 }}>{detail}</div>
      {fallbackDetail && (
        <div className="mono-meta" style={{ fontSize: 11.2, lineHeight: 1.4 }}>
          Fallback: {fallbackDetail}
        </div>
      )}
    </div>
  );
}

function NodePreflightCard({ node }: { node: RigPreflightNodeReportInfo }) {
  const roleLabel = node.isCloud
    ? "Cloud Connector"
    : node.isManagedSidecar
      ? "Managed Sidecar"
      : `Local ${node.tier.toUpperCase()} Node`;

  return (
    <div
      data-testid={`preflight-node-${node.nodeId}`}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: "10px 12px",
        borderRadius: 8,
        background: "rgba(9, 14, 26, 0.65)",
        border: "1px solid rgba(148, 163, 184, 0.18)"
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap"
        }}
      >
        <div>
          <strong style={{ fontSize: 13 }}>{node.nodeName}</strong>
          <span className="mono-meta" style={{ marginLeft: 8 }}>
            {node.endpoint}
          </span>
        </div>
        <span className="mono-meta">{roleLabel}</span>
      </div>

      <CheckRow
        label="/v1/models Loaded-Model Residency"
        status={node.modelsCheck.status}
        detail={node.modelsCheck.detail}
        fallbackDetail={node.modelsCheck.fallbackDetail}
      />
      <CheckRow
        label="Streaming usage & KV Prompt-Cache Fields"
        status={node.streamingUsageCheck.status}
        detail={node.streamingUsageCheck.detail}
        fallbackDetail={node.streamingUsageCheck.fallbackDetail}
      />
      <CheckRow
        label="Prometheus /metrics Scrape"
        status={node.prometheusCheck.status}
        detail={node.prometheusCheck.detail}
        fallbackDetail={node.prometheusCheck.fallbackDetail}
      />
      <CheckRow
        label="STT /v1/audio/transcriptions"
        status={node.sttCheck.status}
        detail={node.sttCheck.detail}
        fallbackDetail={node.sttCheck.fallbackDetail}
      />
      <CheckRow
        label="Node Telemetry Agent (Layer-2 Host Gauges)"
        status={node.telemetryAgentCheck.status}
        detail={node.telemetryAgentCheck.detail}
        fallbackDetail={node.telemetryAgentCheck.fallbackDetail}
      />
    </div>
  );
}

export function FleetHealthPreflightCard({
  nodeCount,
  onRunPreflight
}: FleetHealthPreflightCardProps) {
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<RigPreflightReportInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleRun() {
    setRunning(true);
    setError(null);
    try {
      const res = await onRunPreflight();
      setReport(res.report);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  }

  const overallBadgeText =
    report?.overallStatus === "pass"
      ? "All Checks Passed"
      : report?.overallStatus === "ready_with_fallbacks"
        ? "Ready with Fallbacks"
        : "Action Needed";

  const overallBadgeStatus: PreflightCheckStatusInfo =
    report?.overallStatus === "pass"
      ? "pass"
      : report?.overallStatus === "ready_with_fallbacks"
        ? "fallback"
        : "fail";

  return (
    <div className="panel-card" data-testid="fleet-health-preflight-card">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 12,
          flexWrap: "wrap"
        }}
      >
        <div>
          <strong style={{ fontSize: "14px" }}>Fleet Health · Rig Preflight Diagnostic</strong>
          <p className="mono-meta" style={{ marginTop: 4 }}>
            Non-destructively probes {nodeCount} configured Hardware Node(s) for loaded-only{" "}
            <code>/v1/models</code> residency, streaming <code>usage</code> KV cache fields,
            Prometheus <code>/metrics</code>, Whisper STT transcription, and Node Telemetry Agent
            connectivity (or run <code>npm run preflight</code> from CLI).
          </p>
        </div>

        <button
          type="button"
          className="btn btn-primary"
          disabled={running}
          onClick={() => void handleRun()}
        >
          {running ? "Probing Rig…" : "Run Rig Preflight"}
        </button>
      </div>

      {error && (
        <div
          role="alert"
          style={{
            marginTop: 10,
            padding: "8px 10px",
            borderRadius: 8,
            background: "rgba(239, 68, 68, 0.14)",
            border: "1px solid rgba(239, 68, 68, 0.35)",
            color: "#FCA5A5",
            fontSize: 12.5
          }}
        >
          Preflight failed: {error}
        </div>
      )}

      {report && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 12 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              flexWrap: "wrap",
              padding: "8px 10px",
              borderRadius: 8,
              background: "rgba(15, 23, 42, 0.75)",
              border: "1px solid rgba(96, 165, 250, 0.25)"
            }}
          >
            <span style={{ fontSize: 12.5, color: "var(--text-primary)" }}>{report.summary}</span>
            <span
              data-testid="preflight-overall-badge"
              style={{
                ...statusPillStyle(overallBadgeStatus),
                padding: "2px 10px",
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: 700
              }}
            >
              {overallBadgeText}
            </span>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {report.nodes.map((node) => (
              <NodePreflightCard key={node.nodeId} node={node} />
            ))}
          </div>

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 4,
              padding: "8px 10px",
              borderRadius: 8,
              background: "rgba(15, 23, 42, 0.5)",
              border: "1px solid rgba(148, 163, 184, 0.16)"
            }}
          >
            <div className="mono-meta">
              <strong>Fleet STT:</strong> {report.sttSummary.detail}
            </div>
            <div className="mono-meta">
              <strong>Node Telemetry Agent:</strong> {report.telemetryAgentSummary.detail}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
