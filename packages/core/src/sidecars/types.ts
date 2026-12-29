import type { JevRouterResidency } from "../router/types.js";
import type { NodeCapability } from "../types.js";

export type SidecarKind = "jev_router" | "stt";

export type SidecarStatus =
  | "running"
  | "stopped"
  | "installing"
  | "not_provisioned"
  | "error"
  | "overridden"
  | "disabled";

export interface ManagedSidecarConfig {
  kind: SidecarKind;
  enabled: boolean;
  nodeId: string;
  name: string;
  shortName: string;
  port: number;
  modelId: string;
  binaryPath?: string;
  modelPath?: string;
  modelDownloadUrl?: string;
  args?: string[];
  residency?: JevRouterResidency;
  capabilities: NodeCapability[];
  contextWindow?: number;
}

export interface ManagedSidecarRuntimeStatus {
  kind: SidecarKind;
  nodeId: string;
  name: string;
  enabled: boolean;
  installed?: boolean;
  status: SidecarStatus;
  endpoint: string;
  port: number;
  modelId: string;
  residency: JevRouterResidency;
  pid: number | null;
  sidecarDir: string;
  progressPct?: number;
  progressLabel?: string;
  lastError?: string;
  startedAt: number | null;
  overriddenByNodeId?: string | null;
}

export interface SidecarProcessHandle {
  pid: number | null;
  kill(): void;
  onExit(cb: (code: number | null) => void): void;
}

export interface SidecarSpawnInput {
  kind: SidecarKind;
  command: string;
  args: string[];
  cwd: string;
  port: number;
  modelId: string;
}

export interface SidecarProcessAdapter {
  spawn(input: SidecarSpawnInput): SidecarProcessHandle;
}

export interface SidecarInstallProgress {
  kind: SidecarKind;
  progressPct: number;
  progressLabel: string;
}

export interface SidecarInstallerResult {
  binaryPath: string;
  modelPath: string;
  modelId: string;
}

export interface SidecarInstallerInput {
  kind: SidecarKind;
  sidecarDir: string;
  modelId: string;
  modelDownloadUrl?: string;
  onProgress: (progress: SidecarInstallProgress) => void;
  signal?: AbortSignal;
}

export interface SidecarInstallerAdapter {
  install(input: SidecarInstallerInput): Promise<SidecarInstallerResult>;
}
