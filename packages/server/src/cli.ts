#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createHarnessEngine,
  formatRigPreflightCliReport,
  resolveDefaultHomeDir,
  type FetchAdapter,
  type RigPreflightReport
} from "@zivatron/core";
import { AGENT_HOST_RUNTIME_FILENAME, startAgentHostServer } from "./index.js";

export interface ServerCliIo {
  log?: (line: string) => void;
  fetchImpl?: FetchAdapter;
}

function getFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return undefined;
}

function isPreflightCliArgs(argv: string[]): boolean {
  return (
    argv[0] === "preflight" ||
    argv.includes("--preflight") ||
    argv.includes("rig-preflight")
  );
}

interface AgentHostRuntimeInfo {
  httpUrl?: string;
  advertisedUrl?: string;
  accessToken?: string;
}

async function tryRunLiveServerPreflight(params: {
  effectiveHomeDir: string;
  explicitServerUrl?: string;
  explicitToken?: string;
  timeoutMs?: number;
  fetchFn: FetchAdapter;
}): Promise<RigPreflightReport | null> {
  let serverUrl = params.explicitServerUrl?.trim();
  let token = params.explicitToken?.trim();

  if (!serverUrl || !token) {
    const runtimePath = path.join(params.effectiveHomeDir, AGENT_HOST_RUNTIME_FILENAME);
    if (fs.existsSync(runtimePath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(runtimePath, "utf8")
        ) as AgentHostRuntimeInfo;
        if (!serverUrl && typeof parsed.httpUrl === "string" && parsed.httpUrl.trim()) {
          serverUrl = parsed.httpUrl.trim();
        }
        if (!token && typeof parsed.accessToken === "string" && parsed.accessToken.trim()) {
          token = parsed.accessToken.trim();
        }
      } catch {
        // ignore stale runtime file
      }
    }
  }

  if (!serverUrl || !token) {
    return null;
  }

  const acpUrl = `${serverUrl.replace(/\/+$/, "")}/acp`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(4000, (params.timeoutMs ?? 3000) * 3));
  try {
    const res = await params.fetchFn(acpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "cli-preflight-1",
        method: "_zivatron/preflight/run",
        params: {
          ...(typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
            ? { timeoutMs: params.timeoutMs }
            : {})
        }
      }),
      signal: controller.signal
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      result?: { report?: RigPreflightReport };
    };
    return payload.result?.report ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function runServerCli(
  argv: string[] = process.argv.slice(2),
  io: ServerCliIo = {}
): Promise<{ exitCode: number }> {
  const log = io.log ?? ((line: string) => console.log(line));
  const homeDir = getFlagValue(argv, "--home") ?? process.env.ZIVATRON_HOME;
  const host = getFlagValue(argv, "--host") ?? process.env.ZIVATRON_HOST ?? "127.0.0.1";
  const port = Number(getFlagValue(argv, "--port") ?? process.env.ZIVATRON_PORT ?? "4310");
  const explicitToken = getFlagValue(argv, "--token") ?? process.env.ZIVATRON_TOKEN;

  if (isPreflightCliArgs(argv)) {
    const rawTimeout = getFlagValue(argv, "--timeout");
    const timeoutMs = rawTimeout ? Number(rawTimeout) : undefined;
    const jsonOutput = argv.includes("--json");
    const explicitServerUrl =
      getFlagValue(argv, "--server") ?? process.env.ZIVATRON_SERVER_URL;
    const effectiveHomeDir = path.resolve(homeDir ?? resolveDefaultHomeDir());
    const fetchFn: FetchAdapter = io.fetchImpl ?? ((url, init) => fetch(url, init));

    // 1. Prefer querying the already-running Agent Host so live Layer-2 Node Telemetry Agent
    //    metrics are visible and zero duplicate sidecar processes are spawned.
    let report = await tryRunLiveServerPreflight({
      effectiveHomeDir,
      explicitServerUrl,
      explicitToken,
      timeoutMs,
      fetchFn
    });

    // 2. Offline fallback: inspect configured nodes without spawning background Managed Sidecars.
    if (!report) {
      const engine = createHarnessEngine({
        homeDir: effectiveHomeDir,
        autoStartSidecars: false,
        pollOnStartup: false,
        telemetryPollIntervalMs: 0,
        cronTickIntervalMs: 0,
        fetchImpl: io.fetchImpl
      });
      try {
        const displayHost =
          host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
        report = await engine.runRigPreflight({
          ...(typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
          serverUrlHint: `http://${displayHost}:${port}`
        });
      } finally {
        engine.close();
      }
    }

    if (jsonOutput) {
      log(JSON.stringify(report, null, 2));
    } else {
      log(formatRigPreflightCliReport(report));
    }
    return {
      exitCode: report.overallStatus === "action_needed" ? 1 : 0
    };
  }

  const telemetryPollIntervalMs = Number(process.env.ZIVATRON_TELEMETRY_INTERVAL_MS ?? "5000");

  const server = await startAgentHostServer({
    host,
    port,
    ...(explicitToken ? { accessToken: explicitToken } : {}),
    homeDir,
    telemetryPollIntervalMs
  });

  const previewUrl = `${server.httpUrl}/?token=${encodeURIComponent(server.accessToken)}`;
  log(`\n⚡ Zivatron Harness Agent Host (ACP v1) online`);
  log(`   Home Directory : ${server.engine.homeDir}`);
  log(`   ACP Endpoint   : ${server.wsUrl}/acp`);
  log(`   Access Token   : ${server.accessToken}`);
  log(`   Workbench URL  : ${previewUrl}\n`);

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  return { exitCode: 0 };
}

function isDirectCliInvocation(): boolean {
  if (typeof process === "undefined" || !process.argv[1]) return false;
  try {
    const invokedReal = fs.realpathSync(path.resolve(process.argv[1]));
    const selfReal = fs.realpathSync(path.resolve(fileURLToPath(import.meta.url)));
    if (invokedReal === selfReal) return true;
  } catch {
    // fall through to basename check
  }
  const base = path.basename(process.argv[1]).toLowerCase();
  return (
    base === "cli.ts" ||
    base === "cli.js" ||
    base === "zivatron-server" ||
    base === "zivatron-server.cmd" ||
    base === "zivatron-server.ps1"
  );
}

if (isDirectCliInvocation()) {
  const argv = process.argv.slice(2);
  const isOneShotPreflight = isPreflightCliArgs(argv);

  runServerCli(argv)
    .then(({ exitCode }) => {
      if (isOneShotPreflight) {
        process.exit(exitCode);
      }
    })
    .catch((err) => {
      console.error("Failed to start Zivatron Agent Host:", err);
      process.exit(1);
    });
}
