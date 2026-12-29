import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";

export interface TerminalExecResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted?: boolean;
  stdout: string;
  stderr: string;
}

export interface BackgroundProcessInfo {
  processId: string;
  pid: number | undefined;
  command: string;
  cwd: string;
  status: "running" | "exited" | "killed";
  exitCode: number | null;
  startedAt: number;
}

export interface TerminalToolsRuntime {
  execCommand(params: {
    command: string;
    cwd: string;
    timeoutMs?: number;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }): Promise<TerminalExecResult>;
  startBackground(params: {
    command: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
  }): BackgroundProcessInfo;
  getBackgroundStatus(processId: string, tailLines?: number): {
    info: BackgroundProcessInfo;
    stdout: string;
    stderr: string;
  };
  killBackground(processId: string): BackgroundProcessInfo;
  killAll(): void;
}

function getNativeShell(command: string): { file: string; args: string[] } {
  if (process.platform === "win32") {
    return {
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", command]
    };
  }
  const envShell = process.env.SHELL;
  const shell =
    envShell && fs.existsSync(envShell)
      ? envShell
      : fs.existsSync("/bin/zsh")
        ? "/bin/zsh"
        : fs.existsSync("/bin/bash")
          ? "/bin/bash"
          : "/bin/sh";
  const flag = shell.endsWith("bash") || shell.endsWith("zsh") ? "-lc" : "-c";
  return {
    file: shell,
    args: [flag, command]
  };
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  } catch {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

interface BgEntry {
  info: BackgroundProcessInfo;
  child: ChildProcess;
  stdoutChunks: string[];
  stderrChunks: string[];
}

export function createTerminalToolsRuntime(): TerminalToolsRuntime {
  const bgProcesses = new Map<string, BgEntry>();
  const activeExecChildren = new Set<ChildProcess>();

  function execCommand(params: {
    command: string;
    cwd: string;
    timeoutMs?: number;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }): Promise<TerminalExecResult> {
    if (params.signal?.aborted) {
      return Promise.resolve({
        exitCode: null,
        timedOut: false,
        aborted: true,
        stdout: "",
        stderr: "Command cancelled/aborted."
      });
    }

    const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 30_000, 100), 300_000);
    const { file, args } = getNativeShell(params.command);

    return new Promise<TerminalExecResult>((resolve) => {
      const nonBlockingEnv: NodeJS.ProcessEnv = {
        ...params.env,
        GIT_TERMINAL_PROMPT: params.env.GIT_TERMINAL_PROMPT ?? "0"
      };
      const child = spawn(file, args, {
        cwd: params.cwd,
        env: nonBlockingEnv,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      activeExecChildren.add(child);

      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      let timedOut = false;
      let aborted = false;
      let settled = false;

      child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk.toString("utf8")));
      child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk.toString("utf8")));

      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onAbort);
        activeExecChildren.delete(child);
        resolve({
          exitCode,
          timedOut,
          aborted,
          stdout: stdoutChunks.join(""),
          stderr: stderrChunks.join("")
        });
      };

      const onAbort = () => {
        aborted = true;
        killProcessTree(child);
        finish(null);
      };

      params.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);

      child.on("error", (err) => {
        stderrChunks.push(err.message);
        finish(1);
      });

      child.on("close", (code) => {
        finish(code);
      });
    });
  }

  function startBackground(params: {
    command: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
  }): BackgroundProcessInfo {
    const { file, args } = getNativeShell(params.command);
    const processId = `bg_${crypto.randomBytes(6).toString("hex")}`;

    const child = spawn(file, args, {
      cwd: params.cwd,
      env: params.env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const entry: BgEntry = {
      info: {
        processId,
        pid: child.pid,
        command: params.command,
        cwd: params.cwd,
        status: "running",
        exitCode: null,
        startedAt: Date.now()
      },
      child,
      stdoutChunks: [],
      stderrChunks: []
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      entry.stdoutChunks.push(chunk.toString("utf8"));
      if (entry.stdoutChunks.length > 500) {
        entry.stdoutChunks.splice(0, entry.stdoutChunks.length - 500);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      entry.stderrChunks.push(chunk.toString("utf8"));
      if (entry.stderrChunks.length > 500) {
        entry.stderrChunks.splice(0, entry.stderrChunks.length - 500);
      }
    });
    child.on("close", (code) => {
      if (entry.info.status === "running") {
        entry.info.status = "exited";
      }
      entry.info.exitCode = code;
    });

    bgProcesses.set(processId, entry);
    return { ...entry.info };
  }

  function getBackgroundStatus(processId: string, tailLines = 80): {
    info: BackgroundProcessInfo;
    stdout: string;
    stderr: string;
  } {
    const entry = bgProcesses.get(processId);
    if (!entry) {
      throw new Error(`Background process not found: ${processId}`);
    }
    const tail = (text: string) => {
      const lines = text.split(/\r?\n/);
      return lines.slice(Math.max(0, lines.length - tailLines)).join("\n");
    };
    return {
      info: { ...entry.info },
      stdout: tail(entry.stdoutChunks.join("")),
      stderr: tail(entry.stderrChunks.join(""))
    };
  }

  function killBackground(processId: string): BackgroundProcessInfo {
    const entry = bgProcesses.get(processId);
    if (!entry) {
      throw new Error(`Background process not found: ${processId}`);
    }
    if (entry.info.status === "running") {
      entry.info.status = "killed";
      killProcessTree(entry.child);
    }
    return { ...entry.info };
  }

  function killAll(): void {
    for (const child of activeExecChildren) {
      killProcessTree(child);
    }
    activeExecChildren.clear();
    for (const entry of bgProcesses.values()) {
      if (entry.info.status === "running") {
        entry.info.status = "killed";
        killProcessTree(entry.child);
      }
    }
    bgProcesses.clear();
  }

  return {
    execCommand,
    startBackground,
    getBackgroundStatus,
    killBackground,
    killAll
  };
}
