import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { GitWorktreeIsolator, WorktreeProvisionResult } from "./subagent-manager.js";

function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      { windowsHide: true, timeout: 20000 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message).trim();
          reject(new Error(detail || `git ${args.join(" ")} failed`));
          return;
        }
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      }
    );
  });
}

export function createGitWorktreeIsolator(options: { homeDir: string }): GitWorktreeIsolator {
  const worktreesRoot = path.join(options.homeDir, "worktrees");
  const repoLocks = new Map<string, Promise<void>>();

  async function withRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(repoPath).toLowerCase();
    const prev = repoLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const cur = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => cur);
    repoLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (repoLocks.get(key) === chained) {
        repoLocks.delete(key);
      }
    }
  }

  return {
    async createIsolatedWorktree(params: {
      workspaceId: string;
      workspacePath: string;
      subagentId: string;
    }): Promise<WorktreeProvisionResult> {
      return withRepoLock(params.workspacePath, async () => {
        if (!fs.existsSync(params.workspacePath)) {
          throw new Error(
            `Cannot isolate Git worktree: Workspace directory '${params.workspacePath}' does not exist.`
          );
        }

        // 1. Verify active Workspace is inside an initialized Git worktree with a valid HEAD commit
        try {
          const inside = await runGit(params.workspacePath, [
            "rev-parse",
            "--is-inside-work-tree"
          ]);
          if (inside.stdout.toLowerCase() !== "true") {
            throw new Error("not inside worktree");
          }
          await runGit(params.workspacePath, ["rev-parse", "--verify", "HEAD"]);
        } catch {
          throw new Error(
            `Cannot isolate Git worktree: Workspace '${params.workspaceId}' is not an initialized Git repository with a HEAD commit. Re-run without worktree: true to use shared Workspace per-file write locks.`
          );
        }

        const safeSubId = params.subagentId.replace(/[^a-zA-Z0-9_-]/g, "");
        const branchName = `zivatron/${safeSubId}`;
        const wsWorktreeDir = path.join(worktreesRoot, params.workspaceId);
        fs.mkdirSync(wsWorktreeDir, { recursive: true });
        const worktreePath = path.join(wsWorktreeDir, safeSubId);

        await runGit(params.workspacePath, [
          "worktree",
          "add",
          "-b",
          branchName,
          worktreePath,
          "HEAD"
        ]);

        // Copy optional .harness/workspace.json into the isolated worktree so Local-Only metadata is preserved
        const srcPolicyPath = path.join(params.workspacePath, ".harness", "workspace.json");
        if (fs.existsSync(srcPolicyPath)) {
          const destHarnessDir = path.join(worktreePath, ".harness");
          fs.mkdirSync(destHarnessDir, { recursive: true });
          fs.copyFileSync(srcPolicyPath, path.join(destHarnessDir, "workspace.json"));
        }

        return {
          worktreePath,
          branchName
        };
      });
    }
  };
}
