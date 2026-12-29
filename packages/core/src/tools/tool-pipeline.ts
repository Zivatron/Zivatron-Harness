import path from "node:path";
import type { Tool as PiTool } from "@earendil-works/pi-ai";
import type {
  AgentHostConfig,
  PendingToolApproval,
  ToolApprovalDecision
} from "../types.js";
import { isChainedShellCommand, type ApprovalPolicyManager } from "./approval-policy.js";
import type { FileToolsRuntime } from "./file-tools.js";
import { spillToolOutputIfNeeded, type ToolOutputLimits } from "./output-spiller.js";
import { isInsideDirectory, resolveCanonicalPath } from "./path-utils.js";
import type { SecretRedactor } from "./secret-redactor.js";
import type { TerminalToolsRuntime } from "./terminal-tools.js";
import type { WebToolAdapter } from "./web-tools.js";

export interface CronToolExecutionContext {
  cronId: string;
  mode: "test_fire" | "scheduled";
  lockedAllowlist: Array<{ toolName: string; pattern: string }>;
  onTestFireActionApproved?: (fingerprint: {
    toolName: string;
    pattern: string;
    argsPreview: string;
  }) => void;
  onDriftDetected?: (info: {
    toolName: string;
    pattern: string;
    argsPreview: string;
    reason: string;
    approval: PendingToolApproval;
  }) => void;
}

export interface ToolExecutionContext {
  sessionId: string;
  approvalSessionId?: string;
  workspaceId: string;
  workspacePath: string;
  config: AgentHostConfig;
  signal?: AbortSignal;
  cronExecution?: CronToolExecutionContext;
  onToolStarted?: (info: { callId: string; toolName: string; argsPreview: string }) => void;
  onApprovalRequested?: (approval: PendingToolApproval) => void;
  onApprovalResolved?: (info: {
    approvalId: string;
    decision: ToolApprovalDecision;
    toolName: string;
  }) => void;
  onToolCompleted?: (info: {
    callId: string;
    toolName: string;
    isError: boolean;
    outputPreview: string;
    spilledPath?: string;
  }) => void;
}

export interface ToolExecutionOutcome {
  text: string;
  isError: boolean;
  spilledPath?: string;
}

export interface ToolPipeline {
  getPiTools(): PiTool[];
  executeToolCall(
    ctx: ToolExecutionContext,
    call: { id: string; name: string; arguments: Record<string, unknown> }
  ): Promise<ToolExecutionOutcome>;
}

const BUILTIN_PI_TOOLS: PiTool[] = [
  {
    name: "file_read",
    description: "Read a file or directory listing inside the active Workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute path to read." },
        startLine: { type: "number", description: "Optional 1-based start line." },
        endLine: { type: "number", description: "Optional 1-based end line." }
      },
      required: ["path"],
      additionalProperties: false
    }
  },
  {
    name: "file_write",
    description: "Write full content to a file inside the active Workspace (with lock and staleness check).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute file path." },
        content: { type: "string", description: "Full file content to write." }
      },
      required: ["path", "content"],
      additionalProperties: false
    }
  },
  {
    name: "file_edit",
    description: "Replace an exact text snippet inside an existing Workspace file (with lock and staleness check).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute file path." },
        oldText: { type: "string", description: "Exact existing text to replace." },
        newText: { type: "string", description: "Replacement text." }
      },
      required: ["path", "oldText", "newText"],
      additionalProperties: false
    }
  },
  {
    name: "file_find",
    description: "Find files by name or search text content inside the active Workspace.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Filename substring or text search query." },
        path: { type: "string", description: "Optional subdirectory inside Workspace." },
        mode: {
          type: "string",
          enum: ["glob", "grep"],
          description: "Use 'glob' for filename match (default) or 'grep' for content search."
        },
        maxResults: { type: "number", description: "Maximum number of results." }
      },
      required: ["query"],
      additionalProperties: false
    }
  },
  {
    name: "terminal_exec",
    description:
      process.platform === "win32"
        ? "Execute a stateless Windows PowerShell command rooted at the active Workspace with a timeout (host OS is Windows: use PowerShell syntax or node; avoid POSIX /dev/null or bash &&)."
        : "Execute a stateless native POSIX shell command (bash/zsh) rooted at the active Workspace with a timeout.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run." },
        cwd: { type: "string", description: "Optional working directory inside Workspace." },
        timeoutMs: { type: "number", description: "Optional timeout in milliseconds (default 30000)." }
      },
      required: ["command"],
      additionalProperties: false
    }
  },
  {
    name: "terminal_bg_start",
    description:
      process.platform === "win32"
        ? "Start a long-running background process in Windows PowerShell (e.g., dev server or build) and return its processId."
        : "Start a long-running background process (e.g., dev server or build) and return its processId.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run in the background." },
        cwd: { type: "string", description: "Optional working directory inside Workspace." }
      },
      required: ["command"],
      additionalProperties: false
    }
  },
  {
    name: "terminal_bg_status",
    description: "Inspect status and recent stdout/stderr logs of a background process by processId.",
    parameters: {
      type: "object",
      properties: {
        processId: { type: "string", description: "Background process handle ID." },
        tailLines: { type: "number", description: "Number of recent log lines to return." }
      },
      required: ["processId"],
      additionalProperties: false
    }
  },
  {
    name: "terminal_bg_kill",
    description: "Terminate a running background process by processId.",
    parameters: {
      type: "object",
      properties: {
        processId: { type: "string", description: "Background process handle ID." }
      },
      required: ["processId"],
      additionalProperties: false
    }
  },
  {
    name: "web_search",
    description: "Search the web for external information.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        maxResults: { type: "number", description: "Optional maximum number of results." }
      },
      required: ["query"],
      additionalProperties: false
    }
  },
  {
    name: "web_fetch",
    description: "Fetch and extract readable content from an HTTP/HTTPS URL.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "HTTP or HTTPS URL to fetch." }
      },
      required: ["url"],
      additionalProperties: false
    }
  }
];

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error("Tool execution cancelled/aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Tool execution cancelled/aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function summarizeArgs(args: Record<string, unknown>, redact: (s: string) => string): string {
  const raw = JSON.stringify(args);
  const redacted = redact(raw);
  return redacted.length > 260 ? `${redacted.slice(0, 257)}...` : redacted;
}

export function createToolPipeline(deps: {
  homeDir: string;
  fileTools: FileToolsRuntime;
  terminalTools: TerminalToolsRuntime;
  webAdapter: WebToolAdapter;
  approvalPolicy: ApprovalPolicyManager;
  secretRedactor: SecretRedactor;
  outputLimits?: ToolOutputLimits;
}): ToolPipeline {
  function finalizeOutput(
    toolName: string,
    rawText: string,
    isError: boolean
  ): ToolExecutionOutcome {
    const redacted = deps.secretRedactor.redact(rawText);
    const spilled = spillToolOutputIfNeeded({
      homeDir: deps.homeDir,
      toolName,
      content: redacted,
      limits: deps.outputLimits
    });
    return {
      text: spilled.text,
      isError,
      spilledPath: spilled.spilledPath
    };
  }

  function isInsideActiveWorkspaceWorktree(
    targetPath: string,
    ctx: ToolExecutionContext
  ): boolean {
    const wsWorktreesDir = resolveCanonicalPath(
      path.join(deps.homeDir, "worktrees", ctx.workspaceId)
    );
    const canonicalTarget = resolveCanonicalPath(targetPath);
    return isInsideDirectory(canonicalTarget, wsWorktreesDir);
  }

  async function executeToolCall(
    ctx: ToolExecutionContext,
    call: { id: string; name: string; arguments: Record<string, unknown> }
  ): Promise<ToolExecutionOutcome> {
    if (ctx.signal?.aborted) {
      return {
        text: "Tool execution cancelled/aborted.",
        isError: true
      };
    }

    const args = call.arguments ?? {};
    const argsPreview = summarizeArgs(args, deps.secretRedactor.redact);

    ctx.onToolStarted?.({
      callId: call.id,
      toolName: call.name,
      argsPreview
    });

    const emitDone = (outcome: ToolExecutionOutcome): ToolExecutionOutcome => {
      if (!ctx.signal?.aborted) {
        ctx.onToolCompleted?.({
          callId: call.id,
          toolName: call.name,
          isError: outcome.isError,
          outputPreview:
            outcome.text.length > 320 ? `${outcome.text.slice(0, 317)}...` : outcome.text,
          spilledPath: outcome.spilledPath
        });
      }
      return outcome;
    };

    try {
      // Determine tool metadata, workspace boundary, and host-secret hard blocks
      let category: "read" | "write" | "terminal" | "web" = "read";
      let outsideWorkspace = false;
      let commandForPolicy: string | undefined;
      let allowlistPattern = "*";
      let resolvedPath: string | undefined;

      switch (call.name) {
        case "file_read": {
          category = "read";
          const target = String(args.path ?? "");
          const r = deps.fileTools.resolvePath(ctx.workspacePath, target);
          resolvedPath = r.resolvedPath;
          const inChildWorktree = isInsideActiveWorkspaceWorktree(r.resolvedPath, ctx);
          outsideWorkspace = inChildWorktree ? false : r.outsideWorkspace;
          allowlistPattern = r.outsideWorkspace
            ? r.resolvedPath
            : path.relative(ctx.workspacePath, r.resolvedPath).replace(/\\/g, "/") || ".";
          if (deps.secretRedactor.isHostSecretPath(r.resolvedPath, ctx.workspacePath, "read")) {
            return emitDone(
              finalizeOutput(
                call.name,
                `Access denied: "${target}" points to a protected Agent Host secret/system file and is unreachable via Workspace file tools.`,
                true
              )
            );
          }
          break;
        }
        case "file_write":
        case "file_edit": {
          category = "write";
          const target = String(args.path ?? "");
          const r = deps.fileTools.resolvePath(ctx.workspacePath, target);
          resolvedPath = r.resolvedPath;
          outsideWorkspace = r.outsideWorkspace;
          allowlistPattern = outsideWorkspace
            ? r.resolvedPath
            : path.relative(ctx.workspacePath, r.resolvedPath).replace(/\\/g, "/") || ".";
          if (deps.secretRedactor.isHostSecretPath(r.resolvedPath, ctx.workspacePath, "write")) {
            return emitDone(
              finalizeOutput(
                call.name,
                `Access denied: "${target}" points to a protected Agent Host secret/system file and cannot be modified.`,
                true
              )
            );
          }
          break;
        }
        case "file_find": {
          category = "read";
          const target = typeof args.path === "string" && args.path.trim() ? args.path : ".";
          const r = deps.fileTools.resolvePath(ctx.workspacePath, target);
          resolvedPath = r.resolvedPath;
          const inChildWorktree = isInsideActiveWorkspaceWorktree(r.resolvedPath, ctx);
          outsideWorkspace = inChildWorktree ? false : r.outsideWorkspace;
          allowlistPattern = r.outsideWorkspace
            ? r.resolvedPath
            : path.relative(ctx.workspacePath, r.resolvedPath).replace(/\\/g, "/") || ".";
          if (deps.secretRedactor.isHostSecretPath(r.resolvedPath, ctx.workspacePath, "read")) {
            return emitDone(
              finalizeOutput(
                call.name,
                `Access denied: "${target}" points to a protected Agent Host directory.`,
                true
              )
            );
          }
          break;
        }
        case "terminal_exec":
        case "terminal_bg_start": {
          category = "terminal";
          commandForPolicy = String(args.command ?? "");
          const cwdArg = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : ".";
          const r = deps.fileTools.resolvePath(ctx.workspacePath, cwdArg);
          resolvedPath = r.resolvedPath;
          outsideWorkspace = r.outsideWorkspace;
          if (deps.secretRedactor.isHostSecretPath(r.resolvedPath, ctx.workspacePath, "write")) {
            return emitDone(
              finalizeOutput(
                call.name,
                `Access denied: working directory "${cwdArg}" points to a protected Agent Host secret/system directory.`,
                true
              )
            );
          }
          const normalizedCmd = commandForPolicy.trim().replace(/\s+/g, " ");
          allowlistPattern =
            normalizedCmd && !isChainedShellCommand(normalizedCmd)
              ? normalizedCmd
              : `unchained-only:${call.id}`;
          break;
        }
        case "terminal_bg_status": {
          category = "read";
          allowlistPattern = "*";
          break;
        }
        case "terminal_bg_kill": {
          category = "terminal";
          allowlistPattern = "*";
          break;
        }
        case "web_search":
        case "web_fetch": {
          category = "web";
          allowlistPattern = "*";
          break;
        }
        default: {
          return emitDone(finalizeOutput(call.name, `Unknown tool: ${call.name}`, true));
        }
      }

      // Evaluate Tool Approval Policy (fail-closed) — with Scheduled Cron Test-Fire & Lock + Drift Handling
      const effectiveApprovalSessionId = ctx.approvalSessionId ?? ctx.sessionId;
      const evalResult = deps.approvalPolicy.evaluate({
        sessionId: effectiveApprovalSessionId,
        workspaceId: ctx.workspaceId,
        toolName: call.name,
        category,
        outsideWorkspace,
        command: commandForPolicy,
        globalPolicy: ctx.config.toolApprovalPolicy,
        globalUnrestrictedYolo: Boolean(ctx.config.unrestrictedYolo),
        argsPreview,
        allowlistPattern
      });

      if (evalResult.action === "block") {
        return emitDone(finalizeOutput(call.name, evalResult.reason, true));
      }

      if (ctx.cronExecution?.mode === "test_fire") {
        const mustPromptInTestFire =
          evalResult.action === "prompt" || category !== "read" || outsideWorkspace;

        if (mustPromptInTestFire) {
          const { approval, promise } = deps.approvalPolicy.requestApproval({
            sessionId: effectiveApprovalSessionId,
            workspaceId: ctx.workspaceId,
            toolName: call.name,
            argsPreview,
            reason: `Test-Fire & Lock review required for ${call.name}`,
            policy: evalResult.effectivePolicy,
            allowlistPattern,
            signal: ctx.signal
          });

          ctx.onApprovalRequested?.(approval);
          const decision = await promise;
          if (ctx.signal?.aborted) {
            return {
              text: "Tool execution cancelled/aborted.",
              isError: true
            };
          }
          ctx.onApprovalResolved?.({
            approvalId: approval.id,
            decision,
            toolName: call.name
          });

          if (decision === "deny") {
            return emitDone(
              finalizeOutput(
                call.name,
                `Tool call "${call.name}" was denied during Test-Fire.`,
                true
              )
            );
          }

          ctx.cronExecution.onTestFireActionApproved?.({
            toolName: call.name,
            pattern: allowlistPattern,
            argsPreview
          });
        } else {
          // Auto-allowed read-only workspace inspection during Test-Fire: still record fingerprint
          ctx.cronExecution.onTestFireActionApproved?.({
            toolName: call.name,
            pattern: allowlistPattern,
            argsPreview
          });
        }
      } else if (ctx.cronExecution?.mode === "scheduled") {
        const canMatchLockedAllowlist = !(commandForPolicy && isChainedShellCommand(commandForPolicy));
        const matchesLocked =
          canMatchLockedAllowlist &&
          ctx.cronExecution.lockedAllowlist.some(
            (entry) =>
              entry.toolName === call.name &&
              (entry.pattern === allowlistPattern || entry.pattern === "*")
          );

        if (!matchesLocked) {
          // Permission drift: delegate to active Tool Approval Policy
          if (evalResult.effectivePolicy === "yolo") {
            // YOLO proceeds automatically (catastrophic guard already enforced above)
          } else {
            // Safe or Balanced: pause execution, flag cron as flagged_drift, and await human approval
            const driftReason = `Permission drift: unattended cron attempted unapproved action ${call.name} (${allowlistPattern}) outside its locked allowlist.`;
            const { approval, promise } = deps.approvalPolicy.requestApproval({
              sessionId: effectiveApprovalSessionId,
              workspaceId: ctx.workspaceId,
              toolName: call.name,
              argsPreview,
              reason: driftReason,
              policy: evalResult.effectivePolicy,
              allowlistPattern,
              signal: ctx.signal
            });

            ctx.onApprovalRequested?.(approval);
            ctx.cronExecution.onDriftDetected?.({
              toolName: call.name,
              pattern: allowlistPattern,
              argsPreview,
              reason: driftReason,
              approval
            });

            const decision = await promise;
            if (ctx.signal?.aborted) {
              return {
                text: "Tool execution cancelled/aborted.",
                isError: true
              };
            }
            ctx.onApprovalResolved?.({
              approvalId: approval.id,
              decision,
              toolName: call.name
            });

            if (decision === "deny") {
              return emitDone(
                finalizeOutput(
                  call.name,
                  `Tool call "${call.name}" was denied after permission drift review.`,
                  true
                )
              );
            }
          }
        }
      } else if (evalResult.action === "prompt") {
        const { approval, promise } = deps.approvalPolicy.requestApproval({
          sessionId: effectiveApprovalSessionId,
          workspaceId: ctx.workspaceId,
          toolName: call.name,
          argsPreview,
          reason: evalResult.reason,
          policy: evalResult.effectivePolicy,
          allowlistPattern,
          signal: ctx.signal
        });

        ctx.onApprovalRequested?.(approval);
        const decision = await promise;
        if (ctx.signal?.aborted) {
          return {
            text: "Tool execution cancelled/aborted.",
            isError: true
          };
        }
        ctx.onApprovalResolved?.({
          approvalId: approval.id,
          decision,
          toolName: call.name
        });

        if (decision === "deny") {
          return emitDone(
            finalizeOutput(
              call.name,
              `Tool call "${call.name}" was denied by the user.`,
              true
            )
          );
        }
      }

      // Execute approved tool
      let rawResult: string;
      switch (call.name) {
        case "file_read": {
          rawResult = await deps.fileTools.readFile({
            sessionId: ctx.sessionId,
            resolvedPath: resolvedPath!,
            startLine: typeof args.startLine === "number" ? args.startLine : undefined,
            endLine: typeof args.endLine === "number" ? args.endLine : undefined
          });
          break;
        }
        case "file_write": {
          rawResult = await deps.fileTools.writeFile({
            sessionId: ctx.sessionId,
            resolvedPath: resolvedPath!,
            content: String(args.content ?? "")
          });
          break;
        }
        case "file_edit": {
          rawResult = await deps.fileTools.editFile({
            sessionId: ctx.sessionId,
            resolvedPath: resolvedPath!,
            oldText: String(args.oldText ?? ""),
            newText: String(args.newText ?? "")
          });
          break;
        }
        case "file_find": {
          rawResult = await deps.fileTools.findFiles({
            rootPath: resolvedPath!,
            query: String(args.query ?? ""),
            mode: args.mode === "grep" ? "grep" : "glob",
            maxResults: typeof args.maxResults === "number" ? args.maxResults : undefined
          });
          break;
        }
        case "terminal_exec": {
          const res = await deps.terminalTools.execCommand({
            command: String(args.command ?? ""),
            cwd: resolvedPath!,
            timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
            env: deps.secretRedactor.getSanitizedEnv(),
            signal: ctx.signal
          });
          if (res.aborted || ctx.signal?.aborted) {
            return {
              text: "Tool execution cancelled/aborted.",
              isError: true
            };
          }
          const parts = [
            `exitCode: ${res.exitCode ?? "null"}${res.timedOut ? " (TIMED OUT)" : ""}`,
            res.stdout ? `stdout:\n${res.stdout}` : "",
            res.stderr ? `stderr:\n${res.stderr}` : ""
          ].filter(Boolean);
          rawResult = parts.join("\n");
          break;
        }
        case "terminal_bg_start": {
          const info = deps.terminalTools.startBackground({
            command: String(args.command ?? ""),
            cwd: resolvedPath!,
            env: deps.secretRedactor.getSanitizedEnv()
          });
          rawResult = JSON.stringify(info, null, 2);
          break;
        }
        case "terminal_bg_status": {
          const status = deps.terminalTools.getBackgroundStatus(
            String(args.processId ?? ""),
            typeof args.tailLines === "number" ? args.tailLines : undefined
          );
          rawResult = JSON.stringify(status, null, 2);
          break;
        }
        case "terminal_bg_kill": {
          const info = deps.terminalTools.killBackground(String(args.processId ?? ""));
          rawResult = JSON.stringify(info, null, 2);
          break;
        }
        case "web_search": {
          const items = await raceWithAbort(
            deps.webAdapter.search(
              String(args.query ?? ""),
              typeof args.maxResults === "number" ? args.maxResults : undefined,
              ctx.signal
            ),
            ctx.signal
          );
          rawResult = JSON.stringify(items, null, 2);
          break;
        }
        case "web_fetch": {
          const fetched = await raceWithAbort(
            deps.webAdapter.fetch(String(args.url ?? ""), ctx.signal),
            ctx.signal
          );
          rawResult = `URL: ${fetched.url}\nStatus: ${fetched.status}\nContent-Type: ${fetched.contentType}\n\n${fetched.body}`;
          break;
        }
        default:
          throw new Error(`Unhandled tool: ${call.name}`);
      }

      return emitDone(finalizeOutput(call.name, rawResult, false));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return emitDone(finalizeOutput(call.name, `Tool execution error (${call.name}): ${msg}`, true));
    }
  }

  return {
    getPiTools: () => BUILTIN_PI_TOOLS,
    executeToolCall
  };
}
