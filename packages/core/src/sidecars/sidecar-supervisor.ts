import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ClockAdapter, FetchAdapter } from "../fleet/types.js";
import type { JevRouterResidency } from "../router/types.js";
import type { AgentHostConfig, HardwareNodeConfig } from "../types.js";
import {
  createDefaultSidecarInstaller,
  createSimulatedSidecarInstaller,
  DEFAULT_JEV_MODEL_DOWNLOAD,
  DEFAULT_STT_MODEL_DOWNLOAD,
  resolveJevDecisionModelPreset
} from "./sidecar-installer.js";
import type {
  ManagedSidecarConfig,
  ManagedSidecarRuntimeStatus,
  SidecarInstallProgress,
  SidecarInstallerAdapter,
  SidecarKind,
  SidecarProcessAdapter,
  SidecarProcessHandle,
  SidecarSpawnInput
} from "./types.js";

export const DEFAULT_JEV_SIDECAR_CONFIG: ManagedSidecarConfig = {
  kind: "jev_router",
  enabled: true,
  nodeId: "managed-jev-router",
  name: "Built-in Decision Model Sidecar",
  shortName: "Decision Sidecar",
  port: 11435,
  modelId: DEFAULT_JEV_MODEL_DOWNLOAD.modelId,
  residency: "always_warm",
  capabilities: ["llm"],
  contextWindow: 8192
};

export function isLegacyDefaultJevSidecarName(raw?: string | null): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  return (
    /^Built-in JEV Sidecar(?:\s*·.*)?$/i.test(trimmed) ||
    /^JEV Sidecar(?:\s*·.*)?$/i.test(trimmed)
  );
}

export function isLegacyDefaultJevSidecarShortName(raw?: string | null): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  return /^JEV(?:\s+Sidecar)?(?:\s*·.*)?$/i.test(trimmed);
}

export const DEFAULT_STT_SIDECAR_CONFIG: ManagedSidecarConfig = {
  kind: "stt",
  enabled: false,
  nodeId: "managed-stt-whisper",
  name: "Built-in Whisper Sidecar · STT",
  shortName: "Whisper STT",
  port: 11436,
  modelId: DEFAULT_STT_MODEL_DOWNLOAD.modelId,
  capabilities: ["stt"],
  contextWindow: 4096
};

function findExecutableOnPath(binName: string): string | null {
  const rawPath = process.env.PATH ?? "";
  if (!rawPath) return null;
  for (const dir of rawPath.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.join(trimmed, binName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore unreadable PATH entries
    }
  }
  return null;
}

export function createDefaultSidecarProcessAdapter(): SidecarProcessAdapter {
  return {
    spawn(input: SidecarSpawnInput): SidecarProcessHandle {
      const child = spawn(input.command, input.args, {
        cwd: input.cwd,
        stdio: "ignore",
        windowsHide: true
      });
      return {
        pid: child.pid ?? null,
        kill() {
          try {
            if (!child.killed) {
              child.kill("SIGTERM");
            }
          } catch {
            // ignore already-exited child
          }
        },
        onExit(cb) {
          child.once("exit", (code) => cb(code));
          child.once("error", () => cb(-1));
        }
      };
    }
  };
}

export interface ManagedSidecarSupervisorOptions {
  homeDir: string;
  clock: Pick<ClockAdapter, "now">;
  readConfig: () => AgentHostConfig;
  writeConfig: (next: AgentHostConfig) => void;
  upsertSidecarNode: (node: Partial<HardwareNodeConfig>) => void;
  deleteSidecarNode?: (nodeId: string) => void;
  processAdapter?: SidecarProcessAdapter;
  installerAdapter?: SidecarInstallerAdapter;
  fetchImpl?: FetchAdapter;
}

export interface ManagedSidecarSupervisor {
  startEnabledSidecars(): ManagedSidecarRuntimeStatus[];
  syncWithConfig(): ManagedSidecarRuntimeStatus[];
  provisionSidecar(
    kind: SidecarKind,
    overrides?: Partial<ManagedSidecarConfig>
  ): ManagedSidecarRuntimeStatus;
  installSidecar(
    kind: SidecarKind,
    overrides?: Partial<ManagedSidecarConfig>
  ): Promise<ManagedSidecarRuntimeStatus>;
  uninstallSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus;
  restartSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus;
  stopSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus;
  disableSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus;
  withOnDemandSidecar<T>(
    kind: SidecarKind,
    targetNodeId: string,
    fn: () => Promise<T>
  ): Promise<T>;
  getStatuses(): ManagedSidecarRuntimeStatus[];
  subscribe(listener: (statuses: ManagedSidecarRuntimeStatus[]) => void): () => void;
  stopAll(): void;
}

interface ActiveSidecarProcess {
  handle: SidecarProcessHandle;
  startedAt: number;
  port: number;
  modelId: string;
  command: string;
  lastError?: string;
}

interface SidecarManifestData {
  binaryPath?: string;
  modelPath?: string;
  modelId?: string;
}

export function createManagedSidecarSupervisor(
  options: ManagedSidecarSupervisorOptions
): ManagedSidecarSupervisor {
  const { homeDir, clock, readConfig, writeConfig, upsertSidecarNode, deleteSidecarNode } = options;
  const sidecarsRoot = path.join(homeDir, "sidecars");
  const hasCustomAdapter = Boolean(options.processAdapter);
  const processAdapter = options.processAdapter ?? createDefaultSidecarProcessAdapter();
  const installerAdapter: SidecarInstallerAdapter =
    options.installerAdapter ??
    (hasCustomAdapter
      ? createSimulatedSidecarInstaller()
      : createDefaultSidecarInstaller({ fetchImpl: options.fetchImpl }));

  const runningProcesses = new Map<SidecarKind, ActiveSidecarProcess>();
  const installingStates = new Map<SidecarKind, SidecarInstallProgress>();
  const inFlightInstalls = new Map<SidecarKind, Promise<ManagedSidecarRuntimeStatus>>();
  const installAborts = new Map<SidecarKind, AbortController>();
  const lastErrors = new Map<SidecarKind, string>();
  const activeOnDemandRefs = new Map<SidecarKind, number>();
  const statusListeners = new Set<(statuses: ManagedSidecarRuntimeStatus[]) => void>();

  function emitStatuses(): void {
    if (statusListeners.size === 0) return;
    const snap = getStatuses();
    for (const listener of statusListeners) {
      try {
        listener(snap);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  function readManifest(sidecarDir: string): SidecarManifestData | null {
    const manifestPath = path.join(sidecarDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(manifestPath, "utf8")) as SidecarManifestData;
    } catch {
      return null;
    }
  }

  function getSidecarConfig(kind: SidecarKind): ManagedSidecarConfig {
    const cfg = readConfig();
    const base = kind === "jev_router" ? DEFAULT_JEV_SIDECAR_CONFIG : DEFAULT_STT_SIDECAR_CONFIG;
    const configured = cfg.managedSidecars?.[kind];
    const merged: ManagedSidecarConfig = {
      ...base,
      ...(configured ?? {}),
      kind,
      capabilities:
        configured?.capabilities && configured.capabilities.length > 0
          ? [...configured.capabilities]
          : [...base.capabilities]
    };
    if (kind === "jev_router") {
      if (isLegacyDefaultJevSidecarName(merged.name)) {
        merged.name = DEFAULT_JEV_SIDECAR_CONFIG.name;
      }
      if (isLegacyDefaultJevSidecarShortName(merged.shortName)) {
        merged.shortName = DEFAULT_JEV_SIDECAR_CONFIG.shortName;
      }
      merged.residency =
        cfg.jevRouterResidency === "on_demand"
          ? "on_demand"
          : configured?.residency === "on_demand"
            ? "on_demand"
            : "always_warm";
    }
    return merged;
  }

  function migrateLegacyJevSidecarConfigIfNeeded(): void {
    const cfg = readConfig();
    const configuredJev = cfg.managedSidecars?.jev_router;
    if (!configuredJev) return;
    const migrateName = isLegacyDefaultJevSidecarName(configuredJev.name);
    const migrateShort = isLegacyDefaultJevSidecarShortName(configuredJev.shortName);
    if (!migrateName && !migrateShort) return;
    writeConfig({
      ...cfg,
      managedSidecars: {
        ...(cfg.managedSidecars ?? {}),
        jev_router: {
          ...configuredJev,
          ...(migrateName ? { name: DEFAULT_JEV_SIDECAR_CONFIG.name } : {}),
          ...(migrateShort ? { shortName: DEFAULT_JEV_SIDECAR_CONFIG.shortName } : {})
        }
      }
    });
  }

  function getOverrideNodeId(kind: SidecarKind, sidecarCfg: ManagedSidecarConfig): string | null {
    const cfg = readConfig();
    if (kind === "jev_router") {
      const explicit = cfg.jevRouterNodeId?.trim();
      if (explicit && explicit !== sidecarCfg.nodeId) {
        return explicit;
      }
    }
    if (kind === "stt") {
      const explicit = cfg.sttNodeId?.trim();
      if (explicit && explicit !== sidecarCfg.nodeId) {
        return explicit;
      }
    }
    return null;
  }

  function resolveBinaryAndArgs(sidecarCfg: ManagedSidecarConfig): {
    sidecarDir: string;
    command: string;
    modelPath: string;
    args: string[];
    binaryExists: boolean;
    modelExists: boolean;
  } {
    const sidecarDir = path.join(sidecarsRoot, sidecarCfg.kind);
    const manifest = readManifest(sidecarDir);
    const defaultBinName =
      sidecarCfg.kind === "jev_router"
        ? process.platform === "win32"
          ? "llama-server.exe"
          : "llama-server"
        : process.platform === "win32"
          ? "whisper-server.exe"
          : "whisper-server";

    const envBin =
      sidecarCfg.kind === "jev_router"
        ? process.env.ZIVATRON_JEV_SIDECAR_BIN?.trim()
        : process.env.ZIVATRON_STT_SIDECAR_BIN?.trim();

    const localSidecarBin = path.join(sidecarDir, defaultBinName);
    let command = localSidecarBin;
    let binaryExists = false;

    if (sidecarCfg.binaryPath?.trim()) {
      command = sidecarCfg.binaryPath.trim();
      binaryExists = fs.existsSync(command);
    } else if (manifest?.binaryPath?.trim() && fs.existsSync(manifest.binaryPath.trim())) {
      command = manifest.binaryPath.trim();
      binaryExists = true;
    } else if (envBin) {
      command = envBin;
      binaryExists = fs.existsSync(command);
    } else if (fs.existsSync(localSidecarBin)) {
      command = localSidecarBin;
      binaryExists = true;
    } else {
      const pathBin = findExecutableOnPath(defaultBinName);
      if (pathBin) {
        command = pathBin;
        binaryExists = true;
      }
    }

    const defaultModelFileName =
      sidecarCfg.kind === "jev_router"
        ? resolveJevDecisionModelPreset(sidecarCfg.modelId).fileName
        : DEFAULT_STT_MODEL_DOWNLOAD.fileName;
    const manifestModelPathMatches =
      manifest?.modelPath?.trim() &&
      (!manifest.modelId || manifest.modelId === sidecarCfg.modelId)
        ? manifest.modelPath.trim()
        : undefined;
    const candidateModelPaths = [
      sidecarCfg.modelPath?.trim(),
      manifestModelPathMatches,
      path.join(sidecarDir, defaultModelFileName),
      sidecarCfg.kind === "jev_router"
        ? path.join(sidecarDir, `${sidecarCfg.modelId}.gguf`)
        : path.join(sidecarDir, `${sidecarCfg.modelId}.bin`)
    ].filter((p): p is string => Boolean(p));

    const existingModelPath = candidateModelPaths.find((p) => fs.existsSync(p));
    const modelPath = existingModelPath ?? candidateModelPaths[0];
    const modelExists = Boolean(existingModelPath);

    const args =
      sidecarCfg.args && sidecarCfg.args.length > 0
        ? [...sidecarCfg.args]
        : sidecarCfg.kind === "jev_router"
          ? [
              "--host",
              "127.0.0.1",
              "--port",
              String(sidecarCfg.port),
              "-m",
              modelPath,
              "--alias",
              sidecarCfg.modelId,
              "-c",
              String(sidecarCfg.contextWindow ?? 8192),
              "-b",
              "2048",
              "-ub",
              "2048",
              "-np",
              "1",
              "-fa",
              "on",
              "-ngl",
              "99"
            ]
          : [
              "--host",
              "127.0.0.1",
              "--port",
              String(sidecarCfg.port),
              "-m",
              modelPath,
              "--inference-path",
              "/v1/audio/transcriptions",
              "--convert"
            ];

    return {
      sidecarDir,
      command,
      modelPath,
      args,
      binaryExists,
      modelExists
    };
  }

  function registerSidecarInFleet(sidecarCfg: ManagedSidecarConfig): void {
    const endpoint = `http://127.0.0.1:${sidecarCfg.port}/v1`;
    const { modelPath, modelExists } = resolveBinaryAndArgs(sidecarCfg);
    let modelVramGb: number | undefined;
    if (modelExists) {
      try {
        const sizeBytes = fs.statSync(modelPath).size;
        if (sizeBytes > 0) {
          const weightsGb = sizeBytes / 1024 ** 3;
          const overheadGb = sidecarCfg.kind === "jev_router" ? 0.55 : 0.25;
          modelVramGb = Math.max(0.3, Math.round((weightsGb + overheadGb) * 10) / 10);
        }
      } catch {
        // ignore stat error
      }
    }
    upsertSidecarNode({
      id: sidecarCfg.nodeId,
      name: sidecarCfg.name,
      shortName: sidecarCfg.shortName,
      endpoint,
      capabilities: [...sidecarCfg.capabilities],
      defaultModel: sidecarCfg.modelId,
      loadedModels: [sidecarCfg.modelId],
      contextWindow:
        sidecarCfg.contextWindow ?? (sidecarCfg.kind === "jev_router" ? 16384 : 4096),
      maxSlots: sidecarCfg.kind === "jev_router" ? 4 : 2,
      tier: "small",
      ...(modelVramGb !== undefined ? { modelVramGb } : {}),
      isCloud: false,
      selectableAsPrimary: false
    });
  }

  function unregisterSidecarFromFleet(sidecarCfg: ManagedSidecarConfig): void {
    deleteSidecarNode?.(sidecarCfg.nodeId);
    const cfg = readConfig();
    if (sidecarCfg.kind === "jev_router" && cfg.jevRouterNodeId === sidecarCfg.nodeId) {
      writeConfig({ ...cfg, jevRouterNodeId: null });
    }
    if (sidecarCfg.kind === "stt" && cfg.sttNodeId === sidecarCfg.nodeId) {
      writeConfig({ ...cfg, sttNodeId: null });
    }
  }

  function stopProcessOnly(kind: SidecarKind): void {
    const active = runningProcesses.get(kind);
    if (active) {
      runningProcesses.delete(kind);
      try {
        active.handle.kill();
      } catch {
        // ignore kill error
      }
    }
  }

  function buildStatus(kind: SidecarKind): ManagedSidecarRuntimeStatus {
    const sidecarCfg = getSidecarConfig(kind);
    const { sidecarDir, binaryExists, modelExists } = resolveBinaryAndArgs(sidecarCfg);
    const installed = binaryExists && modelExists;
    const readyToSpawn = hasCustomAdapter || installed;
    const endpoint = `http://127.0.0.1:${sidecarCfg.port}/v1`;
    const residency: JevRouterResidency =
      sidecarCfg.residency === "on_demand" ? "on_demand" : "always_warm";
    const overrideNodeId = getOverrideNodeId(kind, sidecarCfg);
    const installing = installingStates.get(kind);
    const active = runningProcesses.get(kind);
    const err = lastErrors.get(kind);

    if (installing) {
      return {
        kind,
        nodeId: sidecarCfg.nodeId,
        name: sidecarCfg.name,
        enabled: sidecarCfg.enabled,
        installed,
        status: "installing",
        endpoint,
        port: sidecarCfg.port,
        modelId: sidecarCfg.modelId,
        residency,
        pid: null,
        sidecarDir,
        progressPct: installing.progressPct,
        progressLabel: installing.progressLabel,
        startedAt: null,
        overriddenByNodeId: null
      };
    }

    if (overrideNodeId) {
      return {
        kind,
        nodeId: sidecarCfg.nodeId,
        name: sidecarCfg.name,
        enabled: sidecarCfg.enabled,
        installed,
        status: "overridden",
        endpoint,
        port: sidecarCfg.port,
        modelId: sidecarCfg.modelId,
        residency,
        pid: null,
        sidecarDir,
        startedAt: null,
        overriddenByNodeId: overrideNodeId
      };
    }

    if (active) {
      return {
        kind,
        nodeId: sidecarCfg.nodeId,
        name: sidecarCfg.name,
        enabled: sidecarCfg.enabled,
        installed: true,
        status: "running",
        endpoint,
        port: sidecarCfg.port,
        modelId: sidecarCfg.modelId,
        residency,
        pid: active.handle.pid,
        sidecarDir,
        startedAt: active.startedAt,
        overriddenByNodeId: null
      };
    }

    if (!sidecarCfg.enabled) {
      return {
        kind,
        nodeId: sidecarCfg.nodeId,
        name: sidecarCfg.name,
        enabled: false,
        installed,
        status: installed ? "disabled" : "not_provisioned",
        endpoint,
        port: sidecarCfg.port,
        modelId: sidecarCfg.modelId,
        residency,
        pid: null,
        sidecarDir,
        ...(err ? { lastError: err } : {}),
        startedAt: null,
        overriddenByNodeId: null
      };
    }

    if (err) {
      return {
        kind,
        nodeId: sidecarCfg.nodeId,
        name: sidecarCfg.name,
        enabled: true,
        installed,
        status: "error",
        endpoint,
        port: sidecarCfg.port,
        modelId: sidecarCfg.modelId,
        residency,
        pid: null,
        sidecarDir,
        lastError: err,
        startedAt: null,
        overriddenByNodeId: null
      };
    }

    return {
      kind,
      nodeId: sidecarCfg.nodeId,
      name: sidecarCfg.name,
      enabled: true,
      installed,
      status: readyToSpawn ? "stopped" : "not_provisioned",
      endpoint,
      port: sidecarCfg.port,
      modelId: sidecarCfg.modelId,
      residency,
      pid: null,
      sidecarDir,
      startedAt: null,
      overriddenByNodeId: null
    };
  }

  function startOne(
    kind: SidecarKind,
    opts?: { allowOnDemandSpawn?: boolean }
  ): ManagedSidecarRuntimeStatus {
    const sidecarCfg = getSidecarConfig(kind);
    if (!sidecarCfg.enabled) {
      stopProcessOnly(kind);
      unregisterSidecarFromFleet(sidecarCfg);
      return buildStatus(kind);
    }
    if (getOverrideNodeId(kind, sidecarCfg)) {
      stopProcessOnly(kind);
      deleteSidecarNode?.(sidecarCfg.nodeId);
      return buildStatus(kind);
    }

    const { sidecarDir, command, args, binaryExists, modelExists } = resolveBinaryAndArgs(sidecarCfg);
    fs.mkdirSync(sidecarDir, { recursive: true });

    if (!hasCustomAdapter && (!binaryExists || !modelExists)) {
      stopProcessOnly(kind);
      lastErrors.delete(kind);
      unregisterSidecarFromFleet(sidecarCfg);
      return buildStatus(kind);
    }

    // In On-Demand residency, register the valid sidecar target in nodes.json without keeping it warm in VRAM at rest
    if (
      kind === "jev_router" &&
      sidecarCfg.residency === "on_demand" &&
      !opts?.allowOnDemandSpawn
    ) {
      if ((activeOnDemandRefs.get(kind) ?? 0) === 0) {
        stopProcessOnly(kind);
      }
      lastErrors.delete(kind);
      registerSidecarInFleet(sidecarCfg);
      return buildStatus(kind);
    }

    if (runningProcesses.has(kind)) {
      registerSidecarInFleet(sidecarCfg);
      return buildStatus(kind);
    }

    try {
      const spawnCwd = fs.existsSync(path.dirname(command)) ? path.dirname(command) : sidecarDir;
      const handle = processAdapter.spawn({
        kind,
        command,
        args,
        cwd: spawnCwd,
        port: sidecarCfg.port,
        modelId: sidecarCfg.modelId
      });
      const entry: ActiveSidecarProcess = {
        handle,
        startedAt: clock.now(),
        port: sidecarCfg.port,
        modelId: sidecarCfg.modelId,
        command
      };
      runningProcesses.set(kind, entry);
      lastErrors.delete(kind);
      handle.onExit((code) => {
        if (runningProcesses.get(kind) === entry) {
          runningProcesses.delete(kind);
          if (code !== null && code !== 0) {
            lastErrors.set(kind, `Sidecar exited with code ${code}`);
            deleteSidecarNode?.(sidecarCfg.nodeId);
          }
          emitStatuses();
        }
      });
      registerSidecarInFleet(sidecarCfg);
    } catch (err) {
      lastErrors.set(kind, err instanceof Error ? err.message : String(err));
      unregisterSidecarFromFleet(sidecarCfg);
    }

    return buildStatus(kind);
  }

  function stopSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus {
    const sidecarCfg = getSidecarConfig(kind);
    stopProcessOnly(kind);
    if (!(kind === "jev_router" && sidecarCfg.residency === "on_demand")) {
      deleteSidecarNode?.(sidecarCfg.nodeId);
    }
    const status = buildStatus(kind);
    emitStatuses();
    return status;
  }

  function disableSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus {
    const currentCfg = readConfig();
    const prevSidecar = getSidecarConfig(kind);
    const nextSidecar: ManagedSidecarConfig = {
      ...prevSidecar,
      enabled: false
    };
    writeConfig({
      ...currentCfg,
      managedSidecars: {
        ...(currentCfg.managedSidecars ?? {}),
        [kind]: nextSidecar
      }
    });
    stopProcessOnly(kind);
    unregisterSidecarFromFleet(nextSidecar);
    const status = buildStatus(kind);
    emitStatuses();
    return status;
  }

  function writeManifestAndEnableConfig(
    kind: SidecarKind,
    overrides: Partial<ManagedSidecarConfig> = {}
  ): ManagedSidecarConfig {
    const currentCfg = readConfig();
    const prevSidecar = getSidecarConfig(kind);
    const nextSidecar: ManagedSidecarConfig = {
      ...prevSidecar,
      ...overrides,
      kind,
      enabled: true
    };
    const sidecarDir = path.join(sidecarsRoot, kind);
    fs.mkdirSync(sidecarDir, { recursive: true });
    const prevManifest = readManifest(sidecarDir);
    fs.writeFileSync(
      path.join(sidecarDir, "manifest.json"),
      JSON.stringify(
        {
          kind,
          nodeId: nextSidecar.nodeId,
          modelId: nextSidecar.modelId,
          port: nextSidecar.port,
          residency: nextSidecar.residency ?? "always_warm",
          binaryPath: nextSidecar.binaryPath ?? prevManifest?.binaryPath,
          modelPath: nextSidecar.modelPath ?? prevManifest?.modelPath,
          provisionedAt: clock.now()
        },
        null,
        2
      ) + "\n",
      "utf8"
    );

    const nextConfig: AgentHostConfig = {
      ...currentCfg,
      ...(kind === "jev_router" &&
      currentCfg.jevRouterNodeId &&
      currentCfg.jevRouterNodeId !== nextSidecar.nodeId
        ? { jevRouterNodeId: null }
        : {}),
      ...(kind === "stt" && currentCfg.sttNodeId && currentCfg.sttNodeId !== nextSidecar.nodeId
        ? { sttNodeId: null }
        : {}),
      managedSidecars: {
        ...(currentCfg.managedSidecars ?? {}),
        [kind]: nextSidecar
      }
    };
    writeConfig(nextConfig);
    return nextSidecar;
  }

  function provisionSidecar(
    kind: SidecarKind,
    overrides: Partial<ManagedSidecarConfig> = {}
  ): ManagedSidecarRuntimeStatus {
    const nextSidecar = writeManifestAndEnableConfig(kind, overrides);
    const { command, binaryExists, modelExists } = resolveBinaryAndArgs(nextSidecar);
    if (!hasCustomAdapter && (!binaryExists || !modelExists)) {
      stopProcessOnly(kind);
      lastErrors.delete(kind);
      unregisterSidecarFromFleet(nextSidecar);
      const status = buildStatus(kind);
      emitStatuses();
      return status;
    }

    const effectiveSidecar = getSidecarConfig(kind);
    const existingProc = runningProcesses.get(kind);
    if (
      existingProc &&
      effectiveSidecar.residency !== "on_demand" &&
      existingProc.port === effectiveSidecar.port &&
      existingProc.modelId === effectiveSidecar.modelId &&
      existingProc.command === command
    ) {
      registerSidecarInFleet(effectiveSidecar);
      const status = buildStatus(kind);
      emitStatuses();
      return status;
    }

    stopProcessOnly(kind);
    const status = startOne(kind);
    emitStatuses();
    return status;
  }

  async function installSidecar(
    kind: SidecarKind,
    overrides: Partial<ManagedSidecarConfig> = {}
  ): Promise<ManagedSidecarRuntimeStatus> {
    const existingFlight = inFlightInstalls.get(kind);
    if (existingFlight) return existingFlight;

    const runPromise = (async (): Promise<ManagedSidecarRuntimeStatus> => {
      stopProcessOnly(kind);
      lastErrors.delete(kind);
      const baseCfg = getSidecarConfig(kind);
      const mergedCfg: ManagedSidecarConfig = {
        ...baseCfg,
        ...overrides,
        kind,
        enabled: true
      };
      const sidecarDir = path.join(sidecarsRoot, kind);
      const abortCtrl = new AbortController();
      installAborts.set(kind, abortCtrl);

      installingStates.set(kind, {
        kind,
        progressPct: 0,
        progressLabel: "Starting sidecar installation…"
      });
      emitStatuses();

      try {
        const installed = await installerAdapter.install({
          kind,
          sidecarDir,
          modelId: mergedCfg.modelId,
          modelDownloadUrl: mergedCfg.modelDownloadUrl,
          signal: abortCtrl.signal,
          onProgress: (prog) => {
            installingStates.set(kind, prog);
            emitStatuses();
          }
        });

        installingStates.delete(kind);
        installAborts.delete(kind);

        writeManifestAndEnableConfig(kind, {
          ...overrides,
          modelId: installed.modelId || mergedCfg.modelId,
          binaryPath: installed.binaryPath,
          modelPath: installed.modelPath
        });

        const started = startOne(kind);
        emitStatuses();
        return started;
      } catch (err) {
        installingStates.delete(kind);
        installAborts.delete(kind);
        const msg = err instanceof Error ? err.message : String(err);
        lastErrors.set(kind, msg);
        emitStatuses();
        throw err;
      } finally {
        inFlightInstalls.delete(kind);
      }
    })();

    inFlightInstalls.set(kind, runPromise);
    return runPromise;
  }

  function uninstallSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus {
    const activeAbort = installAborts.get(kind);
    if (activeAbort) {
      installAborts.delete(kind);
      activeAbort.abort();
    }
    installingStates.delete(kind);
    lastErrors.delete(kind);
    stopProcessOnly(kind);

    const prevSidecar = getSidecarConfig(kind);
    const sidecarDir = path.join(sidecarsRoot, kind);
    try {
      if (fs.existsSync(sidecarDir)) {
        fs.rmSync(sidecarDir, { recursive: true, force: true });
      }
    } catch {
      // ignore transient Windows file lock on immediate delete
    }

    const currentCfg = readConfig();
    const cleanedSidecar: ManagedSidecarConfig = {
      ...prevSidecar,
      enabled: false,
      binaryPath: undefined,
      modelPath: undefined
    };
    writeConfig({
      ...currentCfg,
      ...(kind === "jev_router" && currentCfg.jevRouterNodeId === prevSidecar.nodeId
        ? { jevRouterNodeId: null }
        : {}),
      ...(kind === "stt" && currentCfg.sttNodeId === prevSidecar.nodeId
        ? { sttNodeId: null }
        : {}),
      managedSidecars: {
        ...(currentCfg.managedSidecars ?? {}),
        [kind]: cleanedSidecar
      }
    });

    unregisterSidecarFromFleet(cleanedSidecar);
    const status = buildStatus(kind);
    emitStatuses();
    return status;
  }

  function restartSidecar(kind: SidecarKind): ManagedSidecarRuntimeStatus {
    stopProcessOnly(kind);
    const sidecarCfg = getSidecarConfig(kind);
    if (!sidecarCfg.enabled) {
      return provisionSidecar(kind);
    }
    const status = startOne(kind);
    emitStatuses();
    return status;
  }

  function syncWithConfig(): ManagedSidecarRuntimeStatus[] {
    migrateLegacyJevSidecarConfigIfNeeded();
    const kinds: SidecarKind[] = ["jev_router", "stt"];
    const statuses = kinds.map((k) => startOne(k));
    emitStatuses();
    return statuses;
  }

  async function withOnDemandSidecar<T>(
    kind: SidecarKind,
    targetNodeId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const sidecarCfg = getSidecarConfig(kind);
    if (
      targetNodeId !== sidecarCfg.nodeId ||
      !sidecarCfg.enabled ||
      sidecarCfg.residency !== "on_demand" ||
      getOverrideNodeId(kind, sidecarCfg)
    ) {
      return await fn();
    }

    const prevRefs = activeOnDemandRefs.get(kind) ?? 0;
    activeOnDemandRefs.set(kind, prevRefs + 1);
    const status = startOne(kind, { allowOnDemandSpawn: true });
    if (status.status !== "running") {
      const nextRefs = Math.max(0, (activeOnDemandRefs.get(kind) ?? 1) - 1);
      if (nextRefs === 0) activeOnDemandRefs.delete(kind);
      else activeOnDemandRefs.set(kind, nextRefs);
      throw new Error(
        status.lastError ??
          `Managed sidecar '${sidecarCfg.name}' could not be started on demand (${status.status}).`
      );
    }

    try {
      return await fn();
    } finally {
      const remaining = Math.max(0, (activeOnDemandRefs.get(kind) ?? 1) - 1);
      if (remaining === 0) {
        activeOnDemandRefs.delete(kind);
        if (getSidecarConfig(kind).residency === "on_demand") {
          stopProcessOnly(kind);
        }
      } else {
        activeOnDemandRefs.set(kind, remaining);
      }
    }
  }

  function startEnabledSidecars(): ManagedSidecarRuntimeStatus[] {
    return syncWithConfig();
  }

  function getStatuses(): ManagedSidecarRuntimeStatus[] {
    return [buildStatus("jev_router"), buildStatus("stt")];
  }

  function subscribe(listener: (statuses: ManagedSidecarRuntimeStatus[]) => void): () => void {
    statusListeners.add(listener);
    return () => {
      statusListeners.delete(listener);
    };
  }

  function stopAll(): void {
    activeOnDemandRefs.clear();
    for (const ctrl of installAborts.values()) {
      ctrl.abort();
    }
    installAborts.clear();
    installingStates.clear();
    for (const kind of Array.from(runningProcesses.keys())) {
      stopProcessOnly(kind);
    }
  }

  return {
    startEnabledSidecars,
    syncWithConfig,
    provisionSidecar,
    installSidecar,
    uninstallSidecar,
    restartSidecar,
    stopSidecar,
    disableSidecar,
    withOnDemandSidecar,
    getStatuses,
    subscribe,
    stopAll
  };
}
