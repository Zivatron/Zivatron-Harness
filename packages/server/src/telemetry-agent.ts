#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NodeTelemetryIngestPayload } from "@zivatron/core";

export interface TelemetryAgentConfig {
  serverUrl: string;
  token: string;
  nodeId: string;
  intervalMs?: number;
  diskPath?: string;
}

function queryNvidiaSmi(): {
  gpuPct?: number;
  vramUsedGb?: number;
  vramTotalGb?: number;
  tempC?: number;
  powerWatts?: number;
} {
  try {
    const res = spawnSync(
      "nvidia-smi",
      [
        "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
        "--format=csv,noheader,nounits"
      ],
      { encoding: "utf8", timeout: 1500, windowsHide: true }
    );
    if (res.status !== 0 || !res.stdout) return {};
    const firstLine = res.stdout.trim().split(/\r?\n/)[0];
    if (!firstLine) return {};
    const parts = firstLine.split(",").map((s) => Number(s.trim()));
    const [gpuPct, memUsedMb, memTotalMb, tempC, powerWatts] = parts;
    return {
      ...(Number.isFinite(gpuPct) ? { gpuPct: Math.round(gpuPct) } : {}),
      ...(Number.isFinite(memUsedMb)
        ? { vramUsedGb: Math.round((memUsedMb / 1024) * 10) / 10 }
        : {}),
      ...(Number.isFinite(memTotalMb)
        ? { vramTotalGb: Math.round((memTotalMb / 1024) * 10) / 10 }
        : {}),
      ...(Number.isFinite(tempC) ? { tempC: Math.round(tempC) } : {}),
      ...(Number.isFinite(powerWatts) ? { powerWatts: Math.round(powerWatts) } : {})
    };
  } catch {
    return {};
  }
}

export function collectHostTelemetryMetrics(
  nodeId: string,
  diskPath: string = process.cwd()
): NodeTelemetryIngestPayload {
  const gb = 1024 ** 3;
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const ramTotalGb = Math.round((totalMem / gb) * 10) / 10;
  const ramUsedGb = Math.round(((totalMem - freeMem) / gb) * 10) / 10;

  let diskFreeGb: number | undefined;
  let diskTotalGb: number | undefined;
  try {
    const st = fs.statfsSync(diskPath);
    diskTotalGb = Math.round(((Number(st.blocks) * Number(st.bsize)) / gb) * 10) / 10;
    diskFreeGb = Math.round(((Number(st.bavail) * Number(st.bsize)) / gb) * 10) / 10;
  } catch {
    // ignore unsupported statfs
  }

  const gpu = queryNvidiaSmi();

  return {
    nodeId,
    ramUsedGb,
    ramTotalGb,
    ...(diskFreeGb !== undefined ? { diskFreeGb } : {}),
    ...(diskTotalGb !== undefined ? { diskTotalGb } : {}),
    ...gpu
  };
}

export async function sendTelemetryOnce(
  config: TelemetryAgentConfig,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; status: number }> {
  const payload = collectHostTelemetryMetrics(config.nodeId, config.diskPath);
  const url = `${config.serverUrl.replace(/\/+$/, "")}/telemetry`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.token}`
    },
    body: JSON.stringify(payload)
  });
  return { ok: res.ok, status: res.status };
}

function parseCliArgs(argv: string[]): TelemetryAgentConfig & { once: boolean } {
  const getFlag = (name: string): string | undefined => {
    const idx = argv.indexOf(name);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
  };
  return {
    serverUrl: getFlag("--server") ?? process.env.ZIVATRON_SERVER_URL ?? "http://127.0.0.1:4310",
    token: getFlag("--token") ?? process.env.ZIVATRON_TOKEN ?? "",
    nodeId: getFlag("--node") ?? process.env.ZIVATRON_NODE_ID ?? os.hostname(),
    intervalMs: Number(getFlag("--interval") ?? process.env.ZIVATRON_TELEMETRY_INTERVAL_MS ?? 1000),
    diskPath: getFlag("--disk-path") ?? process.cwd(),
    once: argv.includes("--once")
  };
}

function isDirectTelemetryAgentInvocation(): boolean {
  if (typeof process === "undefined") return false;
  // Support `curl ... | node - --server ...` (when argv[1] is undefined or "-")
  if (!process.argv[1] || process.argv[1] === "-") {
    return process.argv.some((a) => a === "--server" || a === "--token" || a === "--node");
  }
  try {
    const invokedReal = fs.realpathSync(path.resolve(process.argv[1]));
    const selfReal = fs.realpathSync(path.resolve(fileURLToPath(import.meta.url)));
    if (invokedReal === selfReal) return true;
  } catch {
    // fall through to basename check
  }
  const base = path.basename(process.argv[1]).toLowerCase();
  return (
    base === "telemetry-agent.js" ||
    base === "telemetry-agent.ts" ||
    base === "telemetry-agent.mjs" ||
    base === "zivatron-telemetry-agent" ||
    base === "zivatron-telemetry-agent.cmd" ||
    base === "zivatron-telemetry-agent.ps1"
  );
}

if (isDirectTelemetryAgentInvocation()) {
  const cfg = parseCliArgs(process.argv.slice(2));
  if (!cfg.token) {
    console.error("Missing --token or ZIVATRON_TOKEN for Node Telemetry Agent.");
    process.exit(1);
  }
  const tick = async () => {
    try {
      const res = await sendTelemetryOnce(cfg);
      if (!res.ok) {
        console.error(`[telemetry-agent] POST /telemetry failed with HTTP ${res.status}`);
      }
    } catch (err) {
      console.error(`[telemetry-agent] error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (cfg.once) {
    void tick().then(() => process.exit(0));
  } else {
    void tick();
    const interval = Math.max(250, cfg.intervalMs || 1000);
    setInterval(() => {
      void tick();
    }, interval);
  }
}
