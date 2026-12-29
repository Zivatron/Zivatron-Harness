import type { DatabaseSync } from "node:sqlite";

export interface FtsSearchQuery {
  query: string;
  workspaceId?: string;
  excludeWorkspaceIds?: string[];
  limit?: number;
}

export interface FtsSearchHit {
  eventId: string;
  sessionId: string;
  sessionTitle: string;
  workspaceId: string;
  role: string;
  snippet: string;
  text: string;
  createdAt: number;
}

export function initFtsIndex(db: DatabaseSync): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS session_events_fts USING fts5(
      event_id UNINDEXED,
      session_id UNINDEXED,
      workspace_id UNINDEXED,
      role UNINDEXED,
      text
    );
  `);

  // Backfill any pre-existing user/assistant message events not yet in session_events_fts
  const missingRows = db
    .prepare(
      `SELECT e.id AS event_id, e.session_id, s.workspace_id, e.role, e.payload_json
       FROM session_events e
       JOIN sessions s ON s.id = e.session_id
       WHERE e.role IN ('user', 'assistant')
         AND e.kind = 'message'
         AND NOT EXISTS (
           SELECT 1 FROM session_events_fts f WHERE f.event_id = e.id
         )`
    )
    .all() as Array<{
    event_id: string;
    session_id: string;
    workspace_id: string;
    role: string;
    payload_json: string;
  }>;

  if (missingRows.length > 0) {
    const insertStmt = db.prepare(
      `INSERT INTO session_events_fts (event_id, session_id, workspace_id, role, text)
       VALUES (?, ?, ?, ?, ?)`
    );
    for (const row of missingRows) {
      let text = "";
      try {
        const parsed = JSON.parse(row.payload_json) as { text?: string };
        text = typeof parsed.text === "string" ? parsed.text : "";
      } catch {
        text = "";
      }
      if (text.trim()) {
        insertStmt.run(row.event_id, row.session_id, row.workspace_id, row.role, text);
      }
    }
  }
}

export function indexSessionEventFts(
  db: DatabaseSync,
  params: {
    eventId: string;
    sessionId: string;
    workspaceId: string;
    role: string;
    text: string;
  }
): void {
  if (params.role !== "user" && params.role !== "assistant") return;
  if (!params.text.trim()) return;
  db.prepare(
    `INSERT INTO session_events_fts (event_id, session_id, workspace_id, role, text)
     VALUES (?, ?, ?, ?, ?)`
  ).run(params.eventId, params.sessionId, params.workspaceId, params.role, params.text);
}

function buildSafeFtsMatchQuery(rawQuery: string): string {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["*]/g, "").trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" ");
}

export function searchSessionTranscripts(
  db: DatabaseSync,
  input: FtsSearchQuery
): FtsSearchHit[] {
  const matchExpr = buildSafeFtsMatchQuery(input.query);
  if (!matchExpr) return [];

  const limit =
    typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
      ? Math.min(50, Math.floor(input.limit))
      : 20;

  const whereClauses: string[] = ["session_events_fts MATCH ?"];
  const sqlParams: Array<string | number> = [matchExpr];

  if (input.workspaceId && input.workspaceId.trim()) {
    whereClauses.push("f.workspace_id = ?");
    sqlParams.push(input.workspaceId.trim());
  }

  const excluded = (input.excludeWorkspaceIds ?? [])
    .map((w) => w.trim())
    .filter((w) => w.length > 0);
  if (excluded.length > 0) {
    whereClauses.push(`f.workspace_id NOT IN (${excluded.map(() => "?").join(", ")})`);
    sqlParams.push(...excluded);
  }

  sqlParams.push(limit);

  const sql = `SELECT
       f.event_id,
       f.session_id,
       s.title AS session_title,
       f.workspace_id,
       f.role,
       snippet(session_events_fts, 4, '[', ']', '…', 18) AS snippet,
       f.text,
       e.created_at
     FROM session_events_fts f
     JOIN sessions s ON s.id = f.session_id
     JOIN session_events e ON e.id = f.event_id
     WHERE ${whereClauses.join(" AND ")}
     ORDER BY bm25(session_events_fts) ASC, e.created_at DESC
     LIMIT ?`;

  const rows = db.prepare(sql).all(...sqlParams) as Array<{
    event_id: string;
    session_id: string;
    session_title: string;
    workspace_id: string;
    role: string;
    snippet: string;
    text: string;
    created_at: number;
  }>;

  return rows.map((r) => ({
    eventId: r.event_id,
    sessionId: r.session_id,
    sessionTitle: r.session_title,
    workspaceId: r.workspace_id,
    role: r.role,
    snippet: r.snippet,
    text: r.text,
    createdAt: r.created_at
  }));
}
