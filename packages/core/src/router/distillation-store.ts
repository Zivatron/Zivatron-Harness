import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ClockAdapter } from "../fleet/types.js";
import type {
  ClientContextHint,
  JevDistillationEventType,
  JevDistillationExportResult,
  JevDistillationLogEntry,
  ManualSeedPins,
  SeedMode
} from "./types.js";

export interface RecordDistillationInput {
  sessionId?: string | null;
  eventType: JevDistillationEventType;
  seedMode: SeedMode;
  workspaceId: string;
  clientContext?: ClientContextHint | null;
  manualPins?: ManualSeedPins | null;
  inputSummary?: string | null;
  candidateCatalog?: Record<string, unknown> | null;
  routerNodeId?: string | null;
  routerModelId?: string | null;
  usedCloudFallback?: boolean;
  decision: Record<string, unknown>;
  latencyMs?: number | null;
}

export interface DistillationStore {
  record(input: RecordDistillationInput): JevDistillationLogEntry;
  list(limit?: number): JevDistillationLogEntry[];
  count(): number;
  exportJsonl(options?: { filename?: string }): JevDistillationExportResult;
}

function redactJsonValue<T>(value: T, redact: (s: string) => string): T {
  if (value === null || value === undefined) return value;
  const serialized = JSON.stringify(value);
  return JSON.parse(redact(serialized)) as T;
}

export function createDistillationStore(options: {
  db: DatabaseSync;
  homeDir: string;
  clock: ClockAdapter;
  redact: (s: string) => string;
}): DistillationStore {
  const { db, homeDir, clock, redact } = options;

  db.exec(`
    CREATE TABLE IF NOT EXISTS jev_distillation_logs (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      event_type TEXT NOT NULL,
      seed_mode TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      client_context_json TEXT,
      manual_pins_json TEXT,
      input_summary TEXT,
      candidate_catalog_json TEXT,
      router_node_id TEXT,
      router_model_id TEXT,
      used_cloud_fallback INTEGER NOT NULL DEFAULT 0,
      decision_json TEXT NOT NULL,
      latency_ms INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_jev_distillation_created
      ON jev_distillation_logs(created_at ASC);
  `);

  const DISTILLATION_SELECT_COLS = `id, session_id, event_type, seed_mode, workspace_id,
    client_context_json, manual_pins_json, input_summary, candidate_catalog_json,
    router_node_id, router_model_id, used_cloud_fallback, decision_json, latency_ms, created_at`;

  interface DistillationDbRow {
    id: string;
    session_id: string | null;
    event_type: string;
    seed_mode: string;
    workspace_id: string;
    client_context_json: string | null;
    manual_pins_json: string | null;
    input_summary: string | null;
    candidate_catalog_json: string | null;
    router_node_id: string | null;
    router_model_id: string | null;
    used_cloud_fallback: number;
    decision_json: string;
    latency_ms: number | null;
    created_at: number;
  }

  function mapRow(row: DistillationDbRow): JevDistillationLogEntry {
    return {
      id: row.id,
      sessionId: row.session_id,
      eventType: row.event_type as JevDistillationEventType,
      seedMode: (row.seed_mode === "manual" ? "manual" : "auto") as SeedMode,
      workspaceId: row.workspace_id,
      clientContext: row.client_context_json
        ? (JSON.parse(row.client_context_json) as ClientContextHint)
        : null,
      manualPins: row.manual_pins_json
        ? (JSON.parse(row.manual_pins_json) as ManualSeedPins)
        : null,
      inputSummary: row.input_summary,
      candidateCatalog: row.candidate_catalog_json
        ? (JSON.parse(row.candidate_catalog_json) as Record<string, unknown>)
        : null,
      routerNodeId: row.router_node_id,
      routerModelId: row.router_model_id,
      usedCloudFallback: row.used_cloud_fallback === 1,
      decision: JSON.parse(row.decision_json) as Record<string, unknown>,
      latencyMs: row.latency_ms,
      createdAt: row.created_at
    };
  }

  return {
    record(input: RecordDistillationInput): JevDistillationLogEntry {
      const id = `jevlog_${crypto.randomUUID()}`;
      const createdAt = clock.now();
      const safeClientCtx =
        input.clientContext !== undefined && input.clientContext !== null
          ? redactJsonValue(input.clientContext, redact)
          : null;
      const safePins =
        input.manualPins !== undefined && input.manualPins !== null
          ? redactJsonValue(input.manualPins, redact)
          : null;
      const safeInputSummary =
        typeof input.inputSummary === "string" ? redact(input.inputSummary) : null;
      const safeCatalog =
        input.candidateCatalog !== undefined && input.candidateCatalog !== null
          ? redactJsonValue(input.candidateCatalog, redact)
          : null;
      const safeDecision = redactJsonValue(input.decision, redact);
      const latencyMs =
        typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs)
          ? Math.max(0, Math.round(input.latencyMs))
          : null;
      const usedCloudFallback = Boolean(input.usedCloudFallback);

      db.prepare(
        `INSERT INTO jev_distillation_logs (
          id, session_id, event_type, seed_mode, workspace_id,
          client_context_json, manual_pins_json, input_summary, candidate_catalog_json,
          router_node_id, router_model_id, used_cloud_fallback, decision_json, latency_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        input.sessionId ?? null,
        input.eventType,
        input.seedMode,
        input.workspaceId,
        safeClientCtx !== null ? JSON.stringify(safeClientCtx) : null,
        safePins !== null ? JSON.stringify(safePins) : null,
        safeInputSummary,
        safeCatalog !== null ? JSON.stringify(safeCatalog) : null,
        input.routerNodeId ?? null,
        input.routerModelId ?? null,
        usedCloudFallback ? 1 : 0,
        JSON.stringify(safeDecision),
        latencyMs,
        createdAt
      );

      return {
        id,
        sessionId: input.sessionId ?? null,
        eventType: input.eventType,
        seedMode: input.seedMode,
        workspaceId: input.workspaceId,
        clientContext: safeClientCtx,
        manualPins: safePins,
        inputSummary: safeInputSummary,
        candidateCatalog: safeCatalog,
        routerNodeId: input.routerNodeId ?? null,
        routerModelId: input.routerModelId ?? null,
        usedCloudFallback,
        decision: safeDecision,
        latencyMs,
        createdAt
      };
    },

    list(limit = 200): JevDistillationLogEntry[] {
      const clamped = Math.max(1, Math.min(5000, Math.floor(limit)));
      const rows = db
        .prepare(
          `SELECT ${DISTILLATION_SELECT_COLS}
           FROM jev_distillation_logs
           ORDER BY created_at ASC, rowid ASC
           LIMIT ?`
        )
        .all(clamped) as unknown as DistillationDbRow[];
      return rows.map(mapRow);
    },

    count(): number {
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM jev_distillation_logs`)
        .get() as { cnt: number };
      return Number(row?.cnt ?? 0);
    },

    exportJsonl(exportOpts?: { filename?: string }): JevDistillationExportResult {
      const rows = db
        .prepare(
          `SELECT ${DISTILLATION_SELECT_COLS}
           FROM jev_distillation_logs
           ORDER BY created_at ASC, rowid ASC`
        )
        .all() as unknown as DistillationDbRow[];

      const entries = rows.map(mapRow);
      const lines = entries.map((entry) => JSON.stringify(entry));
      const jsonl = lines.length > 0 ? `${lines.join("\n")}\n` : "";

      const exportsDir = path.join(homeDir, "exports");
      fs.mkdirSync(exportsDir, { recursive: true });

      const rawBase = exportOpts?.filename
        ? path.basename(exportOpts.filename).replace(/[^A-Za-z0-9._-]/g, "-")
        : `jev-distillation-${clock.now()}.jsonl`;
      const safeName = rawBase.endsWith(".jsonl") ? rawBase : `${rawBase}.jsonl`;
      const filePath = path.join(exportsDir, safeName);
      fs.writeFileSync(filePath, jsonl, "utf8");

      return {
        filePath,
        entryCount: entries.length,
        jsonl
      };
    }
  };
}
