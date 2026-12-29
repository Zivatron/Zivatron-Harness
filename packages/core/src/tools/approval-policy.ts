import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ClockAdapter } from "../fleet/types.js";
import type {
  PendingToolApproval,
  ToolApprovalDecision,
  ToolApprovalPolicyMode,
  WorkspaceToolAllowlistEntry
} from "../types.js";

const SHELL_CHAIN_OR_REDIRECT_PATTERN = /[;&|><`\r\n]|\$\(/;

export function isChainedShellCommand(command: string): boolean {
  return SHELL_CHAIN_OR_REDIRECT_PATTERN.test(command);
}

const SAFE_READ_ONLY_SHELL_PATTERNS: RegExp[] = [
  /^pwd$/i,
  /^ls(?:\s+-[a-zA-Z0-9]+|\s+[^\s;&|><`]+)*$/i,
  /^dir(?:\s+[^\s;&|><`]+)*$/i,
  /^git\s+(?:status|diff|log|branch)(?:\s+[^\s;&|><`]+)*$/i,
  /^Get-Location(?:\s+[^\s;&|><`]+)*$/i,
  /^Get-ChildItem(?:\s+[^\s;&|><`]+)*$/i
];

export function isSafeReadOnlyInspectionCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || isChainedShellCommand(trimmed)) {
    return false;
  }
  return SAFE_READ_ONLY_SHELL_PATTERNS.some((re) => re.test(trimmed));
}

export interface WorkspacePolicyOverride {
  workspaceId: string;
  toolApprovalPolicy: ToolApprovalPolicyMode | null;
  unrestrictedYolo: boolean | null;
  updatedAt: number;
}

export interface ApprovalEvaluationInput {
  sessionId: string;
  workspaceId: string;
  toolName: string;
  category: "read" | "write" | "terminal" | "web" | "mcp";
  outsideWorkspace?: boolean;
  command?: string;
  globalPolicy: ToolApprovalPolicyMode;
  globalUnrestrictedYolo: boolean;
  argsPreview: string;
  allowlistPattern: string;
}

export type ApprovalEvaluationResult =
  | { action: "allow"; effectivePolicy: ToolApprovalPolicyMode; reason: string }
  | { action: "block"; effectivePolicy: ToolApprovalPolicyMode; reason: string }
  | { action: "prompt"; effectivePolicy: ToolApprovalPolicyMode; reason: string };

const CATASTROPHIC_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  // Unix root/home recursive wipe
  {
    regex: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|--recursive\s+--force|--force\s+--recursive)\s+(?:--no-preserve-root\s+)?(?:\/(?:\*|\s|$)|~(?:\/|\s|$)|\$HOME(?:\/|\s|$))/i,
    label: "Recursive root or home directory deletion (rm -rf /)"
  },
  {
    regex: /\brm\b.*--no-preserve-root/i,
    label: "rm --no-preserve-root disk wipe"
  },
  // Disk formatting / raw device overwrite
  {
    regex: /\bmkfs(?:\.[a-z0-9]+)?\b/i,
    label: "Filesystem format command (mkfs)"
  },
  {
    regex: /\bdd\b[^\n]*\bof=\/dev\/(?:sd|nvme|hd|vd|disk)/i,
    label: "Raw disk overwrite via dd"
  },
  // Fork bomb
  {
    regex: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    label: "Shell fork bomb"
  },
  // Windows PowerShell / CMD catastrophic commands
  {
    regex: /\b(?:Remove-Item|ri|del|erase)\b[^\n]*(?:-Recurse|-r)[^\n]*(?:[A-Z]:\\(?:\*|\s|$|"|')|\\(?:\*|\s|$|"|'))/i,
    label: "Windows recursive drive root deletion (Remove-Item)"
  },
  {
    regex: /\b(?:rd|rmdir)\b[^\n]*\/s[^\n]*\/q[^\n]*(?:[A-Z]:\\(?:\s|$|"|')|\\(?:\s|$|"|'))/i,
    label: "Windows recursive drive root deletion (rd /s /q)"
  },
  {
    regex: /\bformat(?:\.com)?\s+[A-Z]:/i,
    label: "Windows drive format command"
  },
  {
    regex: /\bClear-Disk\b/i,
    label: "Windows Clear-Disk destructive command"
  },
  {
    regex: /\bdiskpart\b/i,
    label: "Windows diskpart partition manipulation"
  }
];

export function detectCatastrophicCommand(command: string): string | null {
  for (const rule of CATASTROPHIC_PATTERNS) {
    if (rule.regex.test(command)) {
      return rule.label;
    }
  }
  return null;
}

export interface ApprovalPolicyManager {
  getWorkspaceOverride(workspaceId: string): WorkspacePolicyOverride | null;
  setWorkspaceOverride(
    workspaceId: string,
    toolApprovalPolicy: ToolApprovalPolicyMode | null,
    unrestrictedYolo?: boolean | null
  ): WorkspacePolicyOverride | null;
  getEffectivePolicy(
    workspaceId: string,
    globalPolicy: ToolApprovalPolicyMode,
    globalUnrestrictedYolo: boolean
  ): { policy: ToolApprovalPolicyMode; unrestrictedYolo: boolean };
  evaluate(input: ApprovalEvaluationInput): ApprovalEvaluationResult;
  listWorkspaceAllowlist(workspaceId: string): WorkspaceToolAllowlistEntry[];
  revokeWorkspaceAllowlistEntry(id: string): void;
  requestApproval(params: {
    sessionId: string;
    workspaceId: string;
    toolName: string;
    argsPreview: string;
    reason: string;
    policy: ToolApprovalPolicyMode;
    allowlistPattern: string;
    signal?: AbortSignal;
  }): { approval: PendingToolApproval; promise: Promise<ToolApprovalDecision> };
  resolveApproval(approvalId: string, decision: ToolApprovalDecision): PendingToolApproval;
  rejectAllPending(): void;
}

export function createApprovalPolicyManager(
  db: DatabaseSync,
  clock?: Pick<ClockAdapter, "now">
): ApprovalPolicyManager {
  const nowMs = () => (clock ? clock.now() : Date.now());
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_tool_policies (
      workspace_id TEXT PRIMARY KEY,
      policy TEXT,
      unrestricted_yolo INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tool_approval_allowlist (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      pattern TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(workspace_id, tool_name, pattern)
    );
  `);

  const sessionAllowlists = new Map<string, Set<string>>();
  const pendingApprovals = new Map<
    string,
    {
      approval: PendingToolApproval;
      allowlistPattern: string;
      resolve: (decision: ToolApprovalDecision) => void;
    }
  >();

  function getWorkspaceOverride(workspaceId: string): WorkspacePolicyOverride | null {
    const row = db
      .prepare(
        `SELECT workspace_id, policy, unrestricted_yolo, updated_at
         FROM workspace_tool_policies WHERE workspace_id = ?`
      )
      .get(workspaceId) as
      | {
          workspace_id: string;
          policy: ToolApprovalPolicyMode | null;
          unrestricted_yolo: number | null;
          updated_at: number;
        }
      | undefined;

    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      toolApprovalPolicy: row.policy,
      unrestrictedYolo: row.unrestricted_yolo === null ? null : row.unrestricted_yolo === 1,
      updatedAt: row.updated_at
    };
  }

  function setWorkspaceOverride(
    workspaceId: string,
    toolApprovalPolicy: ToolApprovalPolicyMode | null,
    unrestrictedYolo?: boolean | null
  ): WorkspacePolicyOverride | null {
    const now = nowMs();
    const existing = getWorkspaceOverride(workspaceId);
    const nextUnrestricted =
      unrestrictedYolo !== undefined ? unrestrictedYolo : (existing?.unrestrictedYolo ?? null);

    if (toolApprovalPolicy === null && nextUnrestricted === null) {
      db.prepare(`DELETE FROM workspace_tool_policies WHERE workspace_id = ?`).run(workspaceId);
      return null;
    }

    db.prepare(
      `INSERT INTO workspace_tool_policies (workspace_id, policy, unrestricted_yolo, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         policy = excluded.policy,
         unrestricted_yolo = excluded.unrestricted_yolo,
         updated_at = excluded.updated_at`
    ).run(
      workspaceId,
      toolApprovalPolicy,
      nextUnrestricted === null ? null : nextUnrestricted ? 1 : 0,
      now
    );

    return getWorkspaceOverride(workspaceId);
  }

  function getEffectivePolicy(
    workspaceId: string,
    globalPolicy: ToolApprovalPolicyMode,
    globalUnrestrictedYolo: boolean
  ): { policy: ToolApprovalPolicyMode; unrestrictedYolo: boolean } {
    const override = getWorkspaceOverride(workspaceId);
    const policy = override?.toolApprovalPolicy ?? globalPolicy;
    const unrestrictedYolo =
      override?.unrestrictedYolo !== null && override?.unrestrictedYolo !== undefined
        ? override.unrestrictedYolo
        : globalUnrestrictedYolo;
    return { policy, unrestrictedYolo };
  }

  function isSessionAllowed(sessionId: string, toolName: string, pattern: string): boolean {
    const set = sessionAllowlists.get(sessionId);
    if (!set) return false;
    return set.has(`${toolName}:${pattern}`) || set.has(`${toolName}:*`);
  }

  function isWorkspaceAllowed(workspaceId: string, toolName: string, pattern: string): boolean {
    const row = db
      .prepare(
        `SELECT id FROM tool_approval_allowlist
         WHERE workspace_id = ? AND tool_name = ? AND (pattern = ? OR pattern = '*')
         LIMIT 1`
      )
      .get(workspaceId, toolName, pattern) as { id: string } | undefined;
    return Boolean(row);
  }

  function addWorkspaceAllowlist(workspaceId: string, toolName: string, pattern: string): void {
    const id = `allow_${crypto.randomUUID()}`;
    db.prepare(
      `INSERT OR IGNORE INTO tool_approval_allowlist (id, workspace_id, tool_name, pattern, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(id, workspaceId, toolName, pattern, nowMs());
  }

  function evaluate(input: ApprovalEvaluationInput): ApprovalEvaluationResult {
    const { policy, unrestrictedYolo } = getEffectivePolicy(
      input.workspaceId,
      input.globalPolicy,
      input.globalUnrestrictedYolo
    );

    // 1. Catastrophic command guard applies in ALL modes (including YOLO) unless Unrestricted YOLO is enabled
    if (input.command) {
      const catastrophic = detectCatastrophicCommand(input.command);
      if (catastrophic && !(policy === "yolo" && unrestrictedYolo)) {
        return {
          action: "block",
          effectivePolicy: policy,
          reason: `Blocked catastrophic command (${catastrophic}). Enable Unrestricted YOLO in Settings to override.`
        };
      }
    }

    // 2. Out-of-workspace file access always prompts unless in YOLO or explicitly allowlisted
    if (input.outsideWorkspace) {
      if (policy === "yolo") {
        return { action: "allow", effectivePolicy: policy, reason: "YOLO policy" };
      }
      if (
        isSessionAllowed(input.sessionId, input.toolName, input.allowlistPattern) ||
        isWorkspaceAllowed(input.workspaceId, input.toolName, input.allowlistPattern)
      ) {
        return { action: "allow", effectivePolicy: policy, reason: "Allowlisted" };
      }
      return {
        action: "prompt",
        effectivePolicy: policy,
        reason: "Path escapes active Workspace boundary"
      };
    }

    // 3. YOLO auto-allows all non-catastrophic tools
    if (policy === "yolo") {
      return { action: "allow", effectivePolicy: policy, reason: "YOLO policy" };
    }

    // 4. Read-only in-workspace file operations & bg status are auto-allowed in Balanced and Safe
    if (input.category === "read") {
      return { action: "allow", effectivePolicy: policy, reason: "Read-only Workspace operation" };
    }

    // 5. Web read tools are auto-allowed in Balanced, prompted in Safe
    if (input.category === "web" && policy === "balanced") {
      return { action: "allow", effectivePolicy: policy, reason: "Balanced policy auto-allows web reads" };
    }

    // 5b. Strictly unchained safe read-only workspace inspection commands are auto-allowed in Balanced
    if (
      input.category === "terminal" &&
      policy === "balanced" &&
      input.command &&
      isSafeReadOnlyInspectionCommand(input.command)
    ) {
      return {
        action: "allow",
        effectivePolicy: policy,
        reason: "Balanced policy auto-allows safe read-only Workspace inspection command"
      };
    }

    // 6. Check session & persistent workspace allowlists (never match chained shell commands against single-command allowlists)
    const canMatchAllowlist = !(input.command && isChainedShellCommand(input.command));
    if (
      canMatchAllowlist &&
      (isSessionAllowed(input.sessionId, input.toolName, input.allowlistPattern) ||
        isWorkspaceAllowed(input.workspaceId, input.toolName, input.allowlistPattern))
    ) {
      return { action: "allow", effectivePolicy: policy, reason: "Allowlisted" };
    }

    // 7. Otherwise prompt for confirmation
    const reason =
      policy === "safe"
        ? `Safe policy requires confirmation for ${input.toolName}`
        : `Balanced policy requires confirmation for ${input.toolName}`;

    return {
      action: "prompt",
      effectivePolicy: policy,
      reason
    };
  }

  function listWorkspaceAllowlist(workspaceId: string): WorkspaceToolAllowlistEntry[] {
    const rows = db
      .prepare(
        `SELECT id, workspace_id, tool_name, pattern, created_at
         FROM tool_approval_allowlist
         WHERE workspace_id = ?
         ORDER BY created_at DESC`
      )
      .all(workspaceId) as Array<{
      id: string;
      workspace_id: string;
      tool_name: string;
      pattern: string;
      created_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      toolName: r.tool_name,
      pattern: r.pattern,
      createdAt: r.created_at
    }));
  }

  function revokeWorkspaceAllowlistEntry(id: string): void {
    db.prepare(`DELETE FROM tool_approval_allowlist WHERE id = ?`).run(id);
  }

  function requestApproval(params: {
    sessionId: string;
    workspaceId: string;
    toolName: string;
    argsPreview: string;
    reason: string;
    policy: ToolApprovalPolicyMode;
    allowlistPattern: string;
    signal?: AbortSignal;
  }): { approval: PendingToolApproval; promise: Promise<ToolApprovalDecision> } {
    const id = `appr_${crypto.randomUUID()}`;
    const approval: PendingToolApproval = {
      id,
      sessionId: params.sessionId,
      workspaceId: params.workspaceId,
      toolName: params.toolName,
      argsPreview: params.argsPreview,
      reason: params.reason,
      policy: params.policy,
      createdAt: nowMs()
    };

    const promise = new Promise<ToolApprovalDecision>((resolve) => {
      if (params.signal?.aborted) {
        resolve("deny");
        return;
      }
      const onAbort = () => {
        if (pendingApprovals.delete(id)) {
          resolve("deny");
        }
      };
      params.signal?.addEventListener("abort", onAbort, { once: true });
      pendingApprovals.set(id, {
        approval,
        allowlistPattern: params.allowlistPattern,
        resolve: (decision) => {
          params.signal?.removeEventListener("abort", onAbort);
          resolve(decision);
        }
      });
    });

    return { approval, promise };
  }

  function resolveApproval(approvalId: string, decision: ToolApprovalDecision): PendingToolApproval {
    const entry = pendingApprovals.get(approvalId);
    if (!entry) {
      throw new Error(`Pending tool approval not found: ${approvalId}`);
    }
    pendingApprovals.delete(approvalId);

    if (decision === "allow_session") {
      let set = sessionAllowlists.get(entry.approval.sessionId);
      if (!set) {
        set = new Set<string>();
        sessionAllowlists.set(entry.approval.sessionId, set);
      }
      set.add(`${entry.approval.toolName}:${entry.allowlistPattern}`);
    } else if (decision === "allow_workspace") {
      addWorkspaceAllowlist(
        entry.approval.workspaceId,
        entry.approval.toolName,
        entry.allowlistPattern
      );
    }

    entry.resolve(decision);
    return entry.approval;
  }

  function rejectAllPending(): void {
    for (const [id, entry] of pendingApprovals) {
      pendingApprovals.delete(id);
      entry.resolve("deny");
    }
  }

  return {
    getWorkspaceOverride,
    setWorkspaceOverride,
    getEffectivePolicy,
    evaluate,
    listWorkspaceAllowlist,
    revokeWorkspaceAllowlistEntry,
    requestApproval,
    resolveApproval,
    rejectAllPending
  };
}
