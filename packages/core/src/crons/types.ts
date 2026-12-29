export type CronVerificationState =
  | "pending_test_fire"
  | "verified_active"
  | "paused"
  | "flagged_drift";

export type CronScheduleMode = "hourly" | "daily" | "days_of_week" | "raw";

export type CronLoadoutMode = "pinned" | "auto_seed";

export type CronRunTrigger = "scheduled" | "manual_run_now" | "test_fire";

export type CronRunStatus =
  | "running"
  | "completed"
  | "failed"
  | "flagged_drift"
  | "test_fire_pending_lock"
  | "test_fire_completed"
  | "cancelled";

export interface CronApprovedFingerprint {
  toolName: string;
  pattern: string;
  argsPreview?: string;
  approvedAt: number;
}

export interface CronJobRecord {
  id: string;
  name: string;
  scheduleMode: CronScheduleMode;
  cronExpression: string;
  scheduleSummary: string;
  workspaceId: string;
  loadoutMode: CronLoadoutMode;
  nodeId: string | null;
  modelId: string | null;
  fallbackNodeId: string | null;
  fallbackModelId: string | null;
  operatingMode: string;
  orderedSkills: string[];
  activeMemories: string[];
  activeMcpServers: string[];
  includeEnvironmentMd: boolean;
  prompt: string;
  state: CronVerificationState;
  lockedAllowlist: CronApprovedFingerprint[];
  verifiedAt: number | null;
  lastRunAt: number | null;
  nextRunAt: number | null;
  lastRunStatus: CronRunStatus | null;
  lastRunSessionId: string | null;
  lastDriftReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CronRunRecord {
  id: string;
  cronId: string;
  cronName: string;
  sessionId: string;
  trigger: CronRunTrigger;
  status: CronRunStatus;
  driftDetected: boolean;
  driftReason: string | null;
  pendingApprovalId: string | null;
  approvedFingerprints: CronApprovedFingerprint[];
  startedAt: number;
  completedAt: number | null;
  summary: string | null;
}

export interface CreateCronJobInput {
  name: string;
  scheduleMode?: CronScheduleMode;
  cronExpression: string;
  workspaceId?: string;
  loadoutMode?: CronLoadoutMode;
  nodeId?: string | null;
  modelId?: string | null;
  fallbackNodeId?: string | null;
  fallbackModelId?: string | null;
  operatingMode?: string;
  orderedSkills?: string[];
  activeMemories?: string[];
  activeMcpServers?: string[];
  includeEnvironmentMd?: boolean;
  prompt: string;
}

export interface UpdateCronJobInput {
  id: string;
  name?: string;
  scheduleMode?: CronScheduleMode;
  cronExpression?: string;
  workspaceId?: string;
  loadoutMode?: CronLoadoutMode;
  nodeId?: string | null;
  modelId?: string | null;
  fallbackNodeId?: string | null;
  fallbackModelId?: string | null;
  operatingMode?: string;
  orderedSkills?: string[];
  activeMemories?: string[];
  activeMcpServers?: string[];
  includeEnvironmentMd?: boolean;
  prompt?: string;
}

export interface CronTestFireResult {
  cron: CronJobRecord;
  run: CronRunRecord;
  session: import("../types.js").SessionSummary;
  approvedFingerprints: CronApprovedFingerprint[];
}

export interface CronRunExecutionResult {
  cron: CronJobRecord;
  run: CronRunRecord;
  session: import("../types.js").SessionSummary;
}

export interface CronTickResult {
  triggeredRuns: CronRunRecord[];
  crons: CronJobRecord[];
  runs: CronRunRecord[];
}
