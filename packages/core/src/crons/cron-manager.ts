import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ClockAdapter } from "../fleet/types.js";
import { computeNextRunAt, describeCronSchedule, parseCronExpression } from "./cron-schedule.js";
import type {
  CreateCronJobInput,
  CronApprovedFingerprint,
  CronJobRecord,
  CronLoadoutMode,
  CronRunRecord,
  CronRunStatus,
  CronRunTrigger,
  CronScheduleMode,
  CronVerificationState,
  UpdateCronJobInput
} from "./types.js";

interface RawCronJobRow {
  id: string;
  name: string;
  schedule_mode: string;
  cron_expression: string;
  workspace_id: string;
  loadout_mode: string;
  node_id: string | null;
  model_id: string | null;
  fallback_node_id?: string | null;
  fallback_model_id?: string | null;
  operating_mode: string;
  ordered_skills_json: string;
  active_memories_json: string;
  active_mcp_servers_json?: string;
  include_environment_md: number;
  prompt: string;
  state: string;
  locked_allowlist_json: string;
  verified_at: number | null;
  last_run_at: number | null;
  next_run_at: number | null;
  last_run_status: string | null;
  last_run_session_id: string | null;
  last_drift_reason: string | null;
  created_at: number;
  updated_at: number;
}

interface RawCronRunRow {
  id: string;
  cron_id: string;
  cron_name: string;
  session_id: string;
  trigger: string;
  status: string;
  drift_detected: number;
  drift_reason: string | null;
  pending_approval_id: string | null;
  approved_fingerprints_json: string;
  started_at: number;
  completed_at: number | null;
  summary: string | null;
}

function dedupeStringsPreserveOrder(items: string[] | undefined): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = String(raw).trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sameStringArrayExactOrder(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function dedupeFingerprints(
  items: CronApprovedFingerprint[]
): CronApprovedFingerprint[] {
  const seen = new Set<string>();
  const out: CronApprovedFingerprint[] = [];
  for (const fp of items) {
    const key = `${fp.toolName}::${fp.pattern}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(fp);
  }
  return out;
}

export interface CronManager {
  listCrons(): CronJobRecord[];
  getCron(id: string): CronJobRecord;
  createCron(input: CreateCronJobInput, defaults: { workspaceId: string; nodeId: string | null; modelId: string | null }): CronJobRecord;
  updateCron(input: UpdateCronJobInput): CronJobRecord;
  deleteCron(id: string): boolean;
  pauseCron(id: string): CronJobRecord;
  resumeCron(id: string): CronJobRecord;
  lockCronFromRun(cronId: string, runId: string): CronJobRecord;
  createRun(input: {
    cronId: string;
    cronName: string;
    sessionId: string;
    trigger: CronRunTrigger;
  }): CronRunRecord;
  updateRun(
    runId: string,
    patch: {
      status?: CronRunStatus;
      driftDetected?: boolean;
      driftReason?: string | null;
      pendingApprovalId?: string | null;
      approvedFingerprints?: CronApprovedFingerprint[];
      completedAt?: number | null;
      summary?: string | null;
    }
  ): CronRunRecord;
  getRun(runId: string): CronRunRecord;
  listRuns(options?: { cronId?: string; limit?: number }): CronRunRecord[];
  markCronRunState(
    cronId: string,
    patch: {
      state?: CronVerificationState;
      lastRunAt?: number;
      nextRunAt?: number | null;
      lastRunStatus?: CronRunStatus | null;
      lastRunSessionId?: string | null;
      lastDriftReason?: string | null;
    }
  ): CronJobRecord;
  findDueVerifiedCrons(nowMs: number): CronJobRecord[];
}

export function createCronManager(
  db: DatabaseSync,
  clock: Pick<ClockAdapter, "now">
): CronManager {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cron_jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      schedule_mode TEXT NOT NULL DEFAULT 'daily',
      cron_expression TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      loadout_mode TEXT NOT NULL DEFAULT 'pinned',
      node_id TEXT,
      model_id TEXT,
      fallback_node_id TEXT,
      fallback_model_id TEXT,
      operating_mode TEXT NOT NULL DEFAULT 'default',
      ordered_skills_json TEXT NOT NULL DEFAULT '[]',
      active_memories_json TEXT NOT NULL DEFAULT '[]',
      active_mcp_servers_json TEXT NOT NULL DEFAULT '[]',
      include_environment_md INTEGER NOT NULL DEFAULT 1,
      prompt TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending_test_fire',
      locked_allowlist_json TEXT NOT NULL DEFAULT '[]',
      verified_at INTEGER,
      last_run_at INTEGER,
      next_run_at INTEGER,
      last_run_status TEXT,
      last_run_session_id TEXT,
      last_drift_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cron_runs (
      id TEXT PRIMARY KEY,
      cron_id TEXT NOT NULL,
      cron_name TEXT NOT NULL,
      session_id TEXT NOT NULL,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      drift_detected INTEGER NOT NULL DEFAULT 0,
      drift_reason TEXT,
      pending_approval_id TEXT,
      approved_fingerprints_json TEXT NOT NULL DEFAULT '[]',
      started_at INTEGER NOT NULL,
      completed_at INTEGER,
      summary TEXT,
      FOREIGN KEY (cron_id) REFERENCES cron_jobs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_cron_runs_cron_started ON cron_runs(cron_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_cron_runs_started ON cron_runs(started_at DESC);
  `);

  const cronJobCols = new Set(
    (
      db.prepare(`PRAGMA table_info(cron_jobs)`).all() as Array<{ name: string }>
    ).map((c) => c.name)
  );
  if (!cronJobCols.has("active_mcp_servers_json")) {
    db.exec(`ALTER TABLE cron_jobs ADD COLUMN active_mcp_servers_json TEXT NOT NULL DEFAULT '[]';`);
  }
  if (!cronJobCols.has("fallback_node_id")) {
    db.exec(`ALTER TABLE cron_jobs ADD COLUMN fallback_node_id TEXT;`);
  }
  if (!cronJobCols.has("fallback_model_id")) {
    db.exec(`ALTER TABLE cron_jobs ADD COLUMN fallback_model_id TEXT;`);
  }

  function rowToCron(row: RawCronJobRow): CronJobRecord {
    const scheduleMode = (
      row.schedule_mode === "hourly" ||
      row.schedule_mode === "daily" ||
      row.schedule_mode === "days_of_week" ||
      row.schedule_mode === "raw"
        ? row.schedule_mode
        : "raw"
    ) as CronScheduleMode;
    const loadoutMode = (row.loadout_mode === "auto_seed" ? "auto_seed" : "pinned") as CronLoadoutMode;
    const state = (
      row.state === "verified_active" ||
      row.state === "paused" ||
      row.state === "flagged_drift" ||
      row.state === "pending_test_fire"
        ? row.state
        : "pending_test_fire"
    ) as CronVerificationState;

    return {
      id: row.id,
      name: row.name,
      scheduleMode,
      cronExpression: row.cron_expression,
      scheduleSummary: describeCronSchedule(row.cron_expression, scheduleMode),
      workspaceId: row.workspace_id,
      loadoutMode,
      nodeId: row.node_id,
      modelId: row.model_id,
      fallbackNodeId: row.fallback_node_id ?? null,
      fallbackModelId: row.fallback_model_id ?? null,
      operatingMode: row.operating_mode || "default",
      orderedSkills: JSON.parse(row.ordered_skills_json || "[]") as string[],
      activeMemories: JSON.parse(row.active_memories_json || "[]") as string[],
      activeMcpServers: JSON.parse(row.active_mcp_servers_json || "[]") as string[],
      includeEnvironmentMd: row.include_environment_md !== 0,
      prompt: row.prompt,
      state,
      lockedAllowlist: JSON.parse(row.locked_allowlist_json || "[]") as CronApprovedFingerprint[],
      verifiedAt: row.verified_at,
      lastRunAt: row.last_run_at,
      nextRunAt: row.next_run_at,
      lastRunStatus: row.last_run_status as CronRunStatus | null,
      lastRunSessionId: row.last_run_session_id,
      lastDriftReason: row.last_drift_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  function rowToRun(row: RawCronRunRow): CronRunRecord {
    return {
      id: row.id,
      cronId: row.cron_id,
      cronName: row.cron_name,
      sessionId: row.session_id,
      trigger: row.trigger as CronRunTrigger,
      status: row.status as CronRunStatus,
      driftDetected: row.drift_detected === 1,
      driftReason: row.drift_reason,
      pendingApprovalId: row.pending_approval_id,
      approvedFingerprints: JSON.parse(
        row.approved_fingerprints_json || "[]"
      ) as CronApprovedFingerprint[],
      startedAt: row.started_at,
      completedAt: row.completed_at,
      summary: row.summary
    };
  }

  function getCron(id: string): CronJobRecord {
    const row = db
      .prepare(`SELECT * FROM cron_jobs WHERE id = ?`)
      .get(id) as RawCronJobRow | undefined;
    if (!row) {
      throw new Error(`Cron job not found: ${id}`);
    }
    return rowToCron(row);
  }

  function listCrons(): CronJobRecord[] {
    const rows = db
      .prepare(`SELECT * FROM cron_jobs ORDER BY created_at DESC`)
      .all() as unknown as RawCronJobRow[];
    return rows.map(rowToCron);
  }

  function createCron(
    input: CreateCronJobInput,
    defaults: { workspaceId: string; nodeId: string | null; modelId: string | null }
  ): CronJobRecord {
    const name = input.name.trim();
    if (!name) {
      throw new Error("Cron name is required.");
    }
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error("Cron prompt is required.");
    }

    const parsedSchedule = parseCronExpression(input.cronExpression);
    const scheduleMode: CronScheduleMode = input.scheduleMode ?? "raw";
    const loadoutMode: CronLoadoutMode = input.loadoutMode === "auto_seed" ? "auto_seed" : "pinned";
    const workspaceId = input.workspaceId?.trim() || defaults.workspaceId;
    const nodeId =
      loadoutMode === "auto_seed"
        ? input.nodeId ?? null
        : input.nodeId !== undefined
          ? input.nodeId
          : defaults.nodeId;
    const modelId =
      loadoutMode === "auto_seed"
        ? input.modelId ?? null
        : input.modelId !== undefined
          ? input.modelId
          : defaults.modelId;
    const fallbackNodeId =
      input.fallbackNodeId && input.fallbackNodeId.trim() ? input.fallbackNodeId.trim() : null;
    const fallbackModelId =
      fallbackNodeId && input.fallbackModelId && input.fallbackModelId.trim()
        ? input.fallbackModelId.trim()
        : null;
    const operatingMode = input.operatingMode?.trim() || "default";
    const orderedSkills = dedupeStringsPreserveOrder(input.orderedSkills);
    const activeMemories = dedupeStringsPreserveOrder(input.activeMemories);
    const activeMcpServers = dedupeStringsPreserveOrder(input.activeMcpServers);
    const includeEnvironmentMd = input.includeEnvironmentMd !== false;

    const id = `cron_${crypto.randomUUID()}`;
    const now = clock.now();

    db.prepare(
      `INSERT INTO cron_jobs (
        id, name, schedule_mode, cron_expression, workspace_id,
        loadout_mode, node_id, model_id, fallback_node_id, fallback_model_id, operating_mode,
        ordered_skills_json, active_memories_json, active_mcp_servers_json, include_environment_md,
        prompt, state, locked_allowlist_json, verified_at,
        last_run_at, next_run_at, last_run_status, last_run_session_id,
        last_drift_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_test_fire', '[]', NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`
    ).run(
      id,
      name,
      scheduleMode,
      parsedSchedule.expression,
      workspaceId,
      loadoutMode,
      nodeId,
      modelId,
      fallbackNodeId,
      fallbackModelId,
      operatingMode,
      JSON.stringify(orderedSkills),
      JSON.stringify(activeMemories),
      JSON.stringify(activeMcpServers),
      includeEnvironmentMd ? 1 : 0,
      prompt,
      now,
      now
    );

    return getCron(id);
  }

  function updateCron(input: UpdateCronJobInput): CronJobRecord {
    const existing = getCron(input.id);

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    if (!nextName) {
      throw new Error("Cron name is required.");
    }
    const nextPrompt = input.prompt !== undefined ? input.prompt.trim() : existing.prompt;
    if (!nextPrompt) {
      throw new Error("Cron prompt is required.");
    }

    const nextScheduleMode = input.scheduleMode ?? existing.scheduleMode;
    const nextCronExpression =
      input.cronExpression !== undefined
        ? parseCronExpression(input.cronExpression).expression
        : existing.cronExpression;
    const nextWorkspaceId =
      input.workspaceId !== undefined
        ? input.workspaceId.trim() || existing.workspaceId
        : existing.workspaceId;
    const nextLoadoutMode: CronLoadoutMode =
      input.loadoutMode !== undefined
        ? input.loadoutMode === "auto_seed"
          ? "auto_seed"
          : "pinned"
        : existing.loadoutMode;
    const nextNodeId = input.nodeId !== undefined ? input.nodeId : existing.nodeId;
    const nextModelId = input.modelId !== undefined ? input.modelId : existing.modelId;
    const rawFallbackNodeId =
      input.fallbackNodeId !== undefined ? input.fallbackNodeId : existing.fallbackNodeId;
    const nextFallbackNodeId =
      rawFallbackNodeId && rawFallbackNodeId.trim() ? rawFallbackNodeId.trim() : null;
    const rawFallbackModelId =
      input.fallbackModelId !== undefined ? input.fallbackModelId : existing.fallbackModelId;
    const nextFallbackModelId =
      nextFallbackNodeId && rawFallbackModelId && rawFallbackModelId.trim()
        ? rawFallbackModelId.trim()
        : null;
    const nextOperatingMode =
      input.operatingMode !== undefined
        ? input.operatingMode.trim() || "default"
        : existing.operatingMode;
    const nextOrderedSkills =
      input.orderedSkills !== undefined
        ? dedupeStringsPreserveOrder(input.orderedSkills)
        : existing.orderedSkills;
    const nextActiveMemories =
      input.activeMemories !== undefined
        ? dedupeStringsPreserveOrder(input.activeMemories)
        : existing.activeMemories;
    const nextActiveMcpServers =
      input.activeMcpServers !== undefined
        ? dedupeStringsPreserveOrder(input.activeMcpServers)
        : existing.activeMcpServers;
    const nextIncludeEnv =
      input.includeEnvironmentMd !== undefined
        ? Boolean(input.includeEnvironmentMd)
        : existing.includeEnvironmentMd;

    const behaviorOrLoadoutChanged =
      nextPrompt !== existing.prompt ||
      nextWorkspaceId !== existing.workspaceId ||
      nextLoadoutMode !== existing.loadoutMode ||
      nextNodeId !== existing.nodeId ||
      nextModelId !== existing.modelId ||
      nextFallbackNodeId !== existing.fallbackNodeId ||
      nextFallbackModelId !== existing.fallbackModelId ||
      nextOperatingMode !== existing.operatingMode ||
      nextIncludeEnv !== existing.includeEnvironmentMd ||
      !sameStringArrayExactOrder(nextOrderedSkills, existing.orderedSkills) ||
      !sameStringArrayExactOrder(nextActiveMemories, existing.activeMemories) ||
      !sameStringArrayExactOrder(nextActiveMcpServers, existing.activeMcpServers);

    const now = clock.now();
    const nextState: CronVerificationState = behaviorOrLoadoutChanged
      ? "pending_test_fire"
      : existing.state;
    const nextLockedAllowlist = behaviorOrLoadoutChanged ? [] : existing.lockedAllowlist;
    const nextVerifiedAt = behaviorOrLoadoutChanged ? null : existing.verifiedAt;
    const nextDriftReason = behaviorOrLoadoutChanged ? null : existing.lastDriftReason;
    const nextRunAt =
      nextState === "verified_active"
        ? computeNextRunAt(nextCronExpression, now)
        : null;

    db.prepare(
      `UPDATE cron_jobs SET
        name = ?,
        schedule_mode = ?,
        cron_expression = ?,
        workspace_id = ?,
        loadout_mode = ?,
        node_id = ?,
        model_id = ?,
        fallback_node_id = ?,
        fallback_model_id = ?,
        operating_mode = ?,
        ordered_skills_json = ?,
        active_memories_json = ?,
        active_mcp_servers_json = ?,
        include_environment_md = ?,
        prompt = ?,
        state = ?,
        locked_allowlist_json = ?,
        verified_at = ?,
        next_run_at = ?,
        last_drift_reason = ?,
        updated_at = ?
       WHERE id = ?`
    ).run(
      nextName,
      nextScheduleMode,
      nextCronExpression,
      nextWorkspaceId,
      nextLoadoutMode,
      nextNodeId,
      nextModelId,
      nextFallbackNodeId,
      nextFallbackModelId,
      nextOperatingMode,
      JSON.stringify(nextOrderedSkills),
      JSON.stringify(nextActiveMemories),
      JSON.stringify(nextActiveMcpServers),
      nextIncludeEnv ? 1 : 0,
      nextPrompt,
      nextState,
      JSON.stringify(nextLockedAllowlist),
      nextVerifiedAt,
      nextRunAt,
      nextDriftReason,
      now,
      existing.id
    );

    return getCron(existing.id);
  }

  function deleteCron(id: string): boolean {
    const res = db.prepare(`DELETE FROM cron_jobs WHERE id = ?`).run(id);
    return Number(res.changes ?? 0) > 0;
  }

  function pauseCron(id: string): CronJobRecord {
    const existing = getCron(id);
    if (existing.state === "flagged_drift") {
      throw new Error(
        `Cron "${existing.name}" is flagged for permission drift; run Test-Fire & Lock to re-verify before pausing or resuming.`
      );
    }
    const now = clock.now();
    db.prepare(
      `UPDATE cron_jobs SET state = 'paused', next_run_at = NULL, updated_at = ? WHERE id = ?`
    ).run(now, existing.id);
    return getCron(existing.id);
  }

  function resumeCron(id: string): CronJobRecord {
    const existing = getCron(id);
    if (existing.state !== "paused") {
      throw new Error(
        `Cron "${existing.name}" cannot be resumed from state "${existing.state}" (must be "paused"). Run Test-Fire & Lock to verify and activate.`
      );
    }
    const now = clock.now();
    const isVerified = existing.verifiedAt !== null && existing.lastDriftReason === null;
    const nextState: CronVerificationState = isVerified
      ? "verified_active"
      : "pending_test_fire";
    const nextRunAt =
      nextState === "verified_active"
        ? computeNextRunAt(existing.cronExpression, now)
        : null;

    db.prepare(
      `UPDATE cron_jobs
       SET state = ?, next_run_at = ?, last_drift_reason = NULL, updated_at = ?
       WHERE id = ?`
    ).run(nextState, nextRunAt, now, existing.id);
    return getCron(existing.id);
  }

  function lockCronFromRun(cronId: string, runId: string): CronJobRecord {
    const existing = getCron(cronId);
    const run = getRun(runId);
    if (run.cronId !== existing.id) {
      throw new Error(`Cron run ${runId} does not belong to cron ${cronId}.`);
    }
    if (run.trigger !== "test_fire") {
      throw new Error(`Cron run ${runId} is not a Test-Fire run.`);
    }

    const now = clock.now();
    const allowlist = dedupeFingerprints(run.approvedFingerprints);
    const nextRunAt = computeNextRunAt(existing.cronExpression, now);

    db.prepare(
      `UPDATE cron_jobs
       SET state = 'verified_active',
           locked_allowlist_json = ?,
           verified_at = ?,
           next_run_at = ?,
           last_drift_reason = NULL,
           updated_at = ?
       WHERE id = ?`
    ).run(JSON.stringify(allowlist), now, nextRunAt, now, existing.id);

    db.prepare(
      `UPDATE cron_runs SET status = 'test_fire_completed' WHERE id = ?`
    ).run(run.id);

    return getCron(existing.id);
  }

  function createRun(input: {
    cronId: string;
    cronName: string;
    sessionId: string;
    trigger: CronRunTrigger;
  }): CronRunRecord {
    const id = `crun_${crypto.randomUUID()}`;
    const now = clock.now();
    db.prepare(
      `INSERT INTO cron_runs (
        id, cron_id, cron_name, session_id, trigger, status,
        drift_detected, drift_reason, pending_approval_id,
        approved_fingerprints_json, started_at, completed_at, summary
      ) VALUES (?, ?, ?, ?, ?, 'running', 0, NULL, NULL, '[]', ?, NULL, NULL)`
    ).run(id, input.cronId, input.cronName, input.sessionId, input.trigger, now);
    return getRun(id);
  }

  function getRun(runId: string): CronRunRecord {
    const row = db
      .prepare(`SELECT * FROM cron_runs WHERE id = ?`)
      .get(runId) as RawCronRunRow | undefined;
    if (!row) {
      throw new Error(`Cron run not found: ${runId}`);
    }
    return rowToRun(row);
  }

  function updateRun(
    runId: string,
    patch: {
      status?: CronRunStatus;
      driftDetected?: boolean;
      driftReason?: string | null;
      pendingApprovalId?: string | null;
      approvedFingerprints?: CronApprovedFingerprint[];
      completedAt?: number | null;
      summary?: string | null;
    }
  ): CronRunRecord {
    const existing = getRun(runId);
    const nextStatus = patch.status ?? existing.status;
    const nextDriftDetected =
      patch.driftDetected !== undefined ? patch.driftDetected : existing.driftDetected;
    const nextDriftReason =
      patch.driftReason !== undefined ? patch.driftReason : existing.driftReason;
    const nextPendingApprovalId =
      patch.pendingApprovalId !== undefined
        ? patch.pendingApprovalId
        : existing.pendingApprovalId;
    const nextFingerprints =
      patch.approvedFingerprints !== undefined
        ? dedupeFingerprints(patch.approvedFingerprints)
        : existing.approvedFingerprints;
    const nextCompletedAt =
      patch.completedAt !== undefined ? patch.completedAt : existing.completedAt;
    const nextSummary = patch.summary !== undefined ? patch.summary : existing.summary;

    db.prepare(
      `UPDATE cron_runs SET
        status = ?,
        drift_detected = ?,
        drift_reason = ?,
        pending_approval_id = ?,
        approved_fingerprints_json = ?,
        completed_at = ?,
        summary = ?
       WHERE id = ?`
    ).run(
      nextStatus,
      nextDriftDetected ? 1 : 0,
      nextDriftReason,
      nextPendingApprovalId,
      JSON.stringify(nextFingerprints),
      nextCompletedAt,
      nextSummary,
      existing.id
    );

    return getRun(existing.id);
  }

  function listRuns(options?: { cronId?: string; limit?: number }): CronRunRecord[] {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
    if (options?.cronId) {
      const rows = db
        .prepare(
          `SELECT * FROM cron_runs WHERE cron_id = ? ORDER BY started_at DESC LIMIT ?`
        )
        .all(options.cronId, limit) as unknown as RawCronRunRow[];
      return rows.map(rowToRun);
    }
    const rows = db
      .prepare(`SELECT * FROM cron_runs ORDER BY started_at DESC LIMIT ?`)
      .all(limit) as unknown as RawCronRunRow[];
    return rows.map(rowToRun);
  }

  function markCronRunState(
    cronId: string,
    patch: {
      state?: CronVerificationState;
      lastRunAt?: number;
      nextRunAt?: number | null;
      lastRunStatus?: CronRunStatus | null;
      lastRunSessionId?: string | null;
      lastDriftReason?: string | null;
    }
  ): CronJobRecord {
    const existing = getCron(cronId);
    const now = clock.now();
    db.prepare(
      `UPDATE cron_jobs SET
        state = ?,
        last_run_at = ?,
        next_run_at = ?,
        last_run_status = ?,
        last_run_session_id = ?,
        last_drift_reason = ?,
        updated_at = ?
       WHERE id = ?`
    ).run(
      patch.state ?? existing.state,
      patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt,
      patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
      patch.lastRunStatus !== undefined ? patch.lastRunStatus : existing.lastRunStatus,
      patch.lastRunSessionId !== undefined ? patch.lastRunSessionId : existing.lastRunSessionId,
      patch.lastDriftReason !== undefined ? patch.lastDriftReason : existing.lastDriftReason,
      now,
      existing.id
    );
    return getCron(existing.id);
  }

  function findDueVerifiedCrons(nowMs: number): CronJobRecord[] {
    const rows = db
      .prepare(
        `SELECT * FROM cron_jobs
         WHERE state = 'verified_active'
           AND next_run_at IS NOT NULL
           AND next_run_at <= ?
         ORDER BY next_run_at ASC`
      )
      .all(nowMs) as unknown as RawCronJobRow[];
    return rows.map(rowToCron);
  }

  return {
    listCrons,
    getCron,
    createCron,
    updateCron,
    deleteCron,
    pauseCron,
    resumeCron,
    lockCronFromRun,
    createRun,
    updateRun,
    getRun,
    listRuns,
    markCronRunState,
    findDueVerifiedCrons
  };
}
