import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { FetchAdapter } from "../fleet/types.js";
import type {
  SidecarInstallerAdapter,
  SidecarInstallerInput,
  SidecarInstallerResult,
  SidecarKind
} from "./types.js";

const execFileAsync = promisify(execFile);

export interface JevDecisionModelPreset {
  modelId: string;
  label: string;
  fileName: string;
  url: string;
}

/**
 * Verified Apache-2.0 native `llama-server` `POST /v1/systemone` Decision Model GGUF presets.
 */
export const JEV_DECISION_MODEL_PRESETS: readonly JevDecisionModelPreset[] = [
  {
    modelId: "h2o-lightning-4b-Q4_K_M",
    label: "H2O-Lightning-4B (2.7 GB · #1 Decision Bench)",
    fileName: "h2o-lightning-4b-Q4_K_M.gguf",
    url: "https://huggingface.co/h2oai/h2o-lightning-4b-gguf/resolve/main/h2o-lightning-4b-Q4_K_M.gguf"
  },
  {
    modelId: "Kev-0.8B-Q8_0",
    label: "Jared Palmer Kev-0.8B (790 MB · Laptop/CPU)",
    fileName: "Kev-0.8B-Q8_0.gguf",
    url: "https://huggingface.co/ggml-org/Kev-0.8B-GGUF/resolve/main/Kev-0.8B-Q8_0.gguf"
  },
  {
    modelId: "Clef-Flash-Q4_K_M",
    label: "Cloudflare Clef-Flash-9B (6.5 GB · 16GB+ GPU)",
    fileName: "Clef-Flash-Q4_K_M.gguf",
    url: "https://huggingface.co/ggml-org/Clef-Flash-GGUF/resolve/main/Clef-Flash-Q4_K_M.gguf"
  }
] as const;

export function resolveJevDecisionModelPreset(modelId?: string): JevDecisionModelPreset {
  const needle = modelId?.trim().toLowerCase();
  if (needle) {
    const exact = JEV_DECISION_MODEL_PRESETS.find(
      (p) => p.modelId.toLowerCase() === needle
    );
    if (exact) return exact;
  }
  return JEV_DECISION_MODEL_PRESETS[0];
}

/**
 * #1 Overall Built-in JEV Decision Router model download descriptor (`h2oai/h2o-lightning-4b-gguf`, Apache-2.0).
 */
export const DEFAULT_JEV_MODEL_DOWNLOAD = JEV_DECISION_MODEL_PRESETS[0];

/**
 * Official MIT Whisper model weights (`ggml-base.en.bin`) for `whisper.cpp`.
 */
export const DEFAULT_STT_MODEL_DOWNLOAD = {
  modelId: "whisper-base.en",
  fileName: "ggml-base.en.bin",
  url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin"
} as const;

export const WHISPER_CPP_LATEST_RELEASE_API =
  "https://api.github.com/repos/ggml-org/whisper.cpp/releases/latest";
export const LLAMA_CPP_LATEST_RELEASE_API =
  "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest";

const FALLBACK_WHISPER_RELEASE_URLS: Record<string, string> = {
  "win32-x64":
    "https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-bin-x64.zip",
  "win32-ia32":
    "https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-bin-Win32.zip",
  "darwin-arm64":
    "https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-v1.7.6-bin-macos-arm64.zip",
  "darwin-x64":
    "https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-v1.7.6-bin-macos-x64.zip",
  "linux-x64":
    "https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-v1.7.6-bin-ubuntu-x64.zip"
};

const FALLBACK_LLAMA_VULKAN_RELEASE_URLS: Record<string, string> = {
  "win32-x64":
    "https://github.com/ggml-org/llama.cpp/releases/download/b11773/llama-b11773-bin-win-vulkan-x64.zip",
  "win32-arm64":
    "https://github.com/ggml-org/llama.cpp/releases/download/b11773/llama-b11773-bin-win-vulkan-arm64.zip"
};

const FALLBACK_LLAMA_RELEASE_URLS: Record<string, string> = {
  "win32-x64":
    "https://github.com/ggml-org/llama.cpp/releases/download/b11773/llama-b11773-bin-win-cpu-x64.zip",
  "win32-arm64":
    "https://github.com/ggml-org/llama.cpp/releases/download/b11773/llama-b11773-bin-win-cpu-arm64.zip",
  "darwin-arm64":
    "https://github.com/ggml-org/llama.cpp/releases/download/b11773/llama-b11773-bin-macos-arm64.zip",
  "darwin-x64":
    "https://github.com/ggml-org/llama.cpp/releases/download/b11773/llama-b11773-bin-macos-x64.zip",
  "linux-x64":
    "https://github.com/ggml-org/llama.cpp/releases/download/b11773/llama-b11773-bin-ubuntu-x64.zip"
};

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
}

interface GitHubReleasePayload {
  tag_name?: string;
  assets?: GitHubReleaseAsset[];
}

export interface ExtractArchiveInput {
  archivePath: string;
  destDir: string;
  kind: SidecarKind;
}

export interface DefaultSidecarInstallerOptions {
  fetchImpl?: FetchAdapter;
  platform?: NodeJS.Platform;
  arch?: string;
  hasVulkanRuntime?: boolean | (() => boolean);
  extractArchive?: (input: ExtractArchiveInput) => Promise<void>;
}

export function detectWin32VulkanRuntime(): boolean {
  try {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    return fs.existsSync(path.join(systemRoot, "System32", "vulkan-1.dll"));
  } catch {
    return false;
  }
}

function getExpectedBinaryNames(kind: SidecarKind, platform: NodeJS.Platform): string[] {
  if (kind === "jev_router") {
    return platform === "win32" ? ["llama-server.exe"] : ["llama-server"];
  }
  return platform === "win32"
    ? ["whisper-server.exe", "server.exe"]
    : ["whisper-server", "server"];
}

function pickReleaseAssetUrl(
  kind: SidecarKind,
  assets: GitHubReleaseAsset[],
  platform: NodeJS.Platform,
  arch: string,
  preferVulkan = false
): string | null {
  const valid = assets.filter(
    (a): a is { name: string; browser_download_url: string } =>
      typeof a.name === "string" &&
      typeof a.browser_download_url === "string" &&
      (a.name.endsWith(".zip") || a.name.endsWith(".tar.gz") || a.name.endsWith(".tgz"))
  );
  if (valid.length === 0) return null;

  const isArm = arch === "arm64" || arch === "aarch64";

  if (kind === "jev_router") {
    if (platform === "win32") {
      const vulkanMatch = valid.find(
        (a) =>
          /win/i.test(a.name) &&
          /vulkan/i.test(a.name) &&
          (isArm ? /arm64/i.test(a.name) : /x64/i.test(a.name))
      );
      const cpuMatch = valid.find(
        (a) =>
          /win/i.test(a.name) &&
          /cpu/i.test(a.name) &&
          (isArm ? /arm64/i.test(a.name) : /x64/i.test(a.name))
      );
      if (preferVulkan) {
        if (vulkanMatch) return vulkanMatch.browser_download_url;
        if (cpuMatch) return cpuMatch.browser_download_url;
      } else {
        if (cpuMatch) return cpuMatch.browser_download_url;
        if (vulkanMatch) return vulkanMatch.browser_download_url;
      }
    } else if (platform === "darwin") {
      const macMatch = valid.find(
        (a) =>
          /macos|darwin/i.test(a.name) &&
          (isArm ? /arm64/i.test(a.name) : /x64/i.test(a.name))
      );
      if (macMatch) return macMatch.browser_download_url;
    } else {
      const linuxMatch = valid.find(
        (a) =>
          /ubuntu|linux/i.test(a.name) &&
          !/vulkan|rocm|sycl/i.test(a.name) &&
          (isArm ? /arm64/i.test(a.name) : /x64/i.test(a.name))
      );
      if (linuxMatch) return linuxMatch.browser_download_url;
    }
  } else {
    // whisper.cpp
    if (platform === "win32") {
      const blasOrBin =
        valid.find((a) => /whisper-bin-x64\.zip$/i.test(a.name)) ??
        valid.find((a) => /bin.*x64\.zip$/i.test(a.name) && !/cublas/i.test(a.name)) ??
        valid.find((a) => /win.*x64/i.test(a.name));
      if (blasOrBin) return blasOrBin.browser_download_url;
    } else if (platform === "darwin") {
      const macMatch = valid.find(
        (a) =>
          /macos|darwin/i.test(a.name) &&
          (isArm ? /arm64/i.test(a.name) : /x64/i.test(a.name))
      );
      if (macMatch) return macMatch.browser_download_url;
    } else {
      const linuxMatch = valid.find(
        (a) =>
          /ubuntu|linux/i.test(a.name) &&
          (isArm ? /arm64/i.test(a.name) : /x64/i.test(a.name))
      );
      if (linuxMatch) return linuxMatch.browser_download_url;
    }
  }

  return null;
}

async function resolveBinaryDownloadUrl(params: {
  kind: SidecarKind;
  fetchFn: FetchAdapter;
  platform: NodeJS.Platform;
  arch: string;
  preferVulkan?: boolean;
  signal?: AbortSignal;
}): Promise<{ url: string; archiveFileName: string }> {
  const api =
    params.kind === "jev_router"
      ? LLAMA_CPP_LATEST_RELEASE_API
      : WHISPER_CPP_LATEST_RELEASE_API;

  try {
    const res = await params.fetchFn(api, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "zivatron-harness/0.1"
      },
      signal: params.signal
    });
    if (res.ok) {
      const payload = (await res.json()) as GitHubReleasePayload;
      const picked = pickReleaseAssetUrl(
        params.kind,
        payload.assets ?? [],
        params.platform,
        params.arch,
        Boolean(params.preferVulkan)
      );
      if (picked) {
        const archiveFileName = path.basename(new URL(picked).pathname) || "sidecar-bin.zip";
        return { url: picked, archiveFileName };
      }
    }
  } catch {
    // fall back to pinned release URL below
  }

  const key = `${params.platform}-${params.arch}`;
  const useVulkanFallback =
    params.kind === "jev_router" &&
    params.platform === "win32" &&
    Boolean(params.preferVulkan);
  const fallbackTable = useVulkanFallback
    ? FALLBACK_LLAMA_VULKAN_RELEASE_URLS
    : params.kind === "jev_router"
      ? FALLBACK_LLAMA_RELEASE_URLS
      : FALLBACK_WHISPER_RELEASE_URLS;
  const fallbackUrl =
    fallbackTable[key] ??
    fallbackTable[`${params.platform}-x64`] ??
    fallbackTable["win32-x64"];
  const archiveFileName = path.basename(new URL(fallbackUrl).pathname) || "sidecar-bin.zip";
  return { url: fallbackUrl, archiveFileName };
}

async function defaultExtractArchive(input: ExtractArchiveInput): Promise<void> {
  const lower = input.archivePath.toLowerCase();
  fs.mkdirSync(input.destDir, { recursive: true });

  if (process.platform === "win32" && lower.endsWith(".zip")) {
    try {
      await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${input.archivePath.replace(/'/g, "''")}' -DestinationPath '${input.destDir.replace(/'/g, "''")}' -Force`
        ],
        { windowsHide: true }
      );
      return;
    } catch {
      await execFileAsync("tar", ["-xf", input.archivePath, "-C", input.destDir], {
        windowsHide: true
      });
      return;
    }
  }

  if (lower.endsWith(".zip")) {
    try {
      await execFileAsync("unzip", ["-o", input.archivePath, "-d", input.destDir]);
      return;
    } catch {
      await execFileAsync("tar", ["-xf", input.archivePath, "-C", input.destDir]);
      return;
    }
  }

  await execFileAsync("tar", ["-xf", input.archivePath, "-C", input.destDir]);
}

function findFileRecursive(rootDir: string, candidateNames: string[]): string | null {
  if (!fs.existsSync(rootDir)) return null;
  const lowerMap = new Map(candidateNames.map((n) => [n.toLowerCase(), n]));
  const queue = [rootDir];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isFile() && lowerMap.has(entry.name.toLowerCase())) {
        return fullPath;
      }
      if (entry.isDirectory()) {
        queue.push(fullPath);
      }
    }
  }
  return null;
}

async function downloadFileWithProgress(params: {
  url: string;
  destPath: string;
  fetchFn: FetchAdapter;
  signal?: AbortSignal;
  startPct: number;
  endPct: number;
  labelPrefix: string;
  onProgress: (pct: number, label: string) => void;
}): Promise<void> {
  const partPath = `${params.destPath}.part`;
  fs.mkdirSync(path.dirname(params.destPath), { recursive: true });

  const res = await params.fetchFn(params.url, {
    headers: { "user-agent": "zivatron-harness/0.1" },
    signal: params.signal
  });
  if (!res.ok) {
    throw new Error(
      `Download failed from ${params.url} (HTTP ${res.status})`
    );
  }

  const totalBytes = Number(res.headers.get("content-length") ?? 0);
  let receivedBytes = 0;
  let lastReportedPct = -1;

  if (res.body && typeof res.body.getReader === "function") {
    const fd = fs.openSync(partPath, "w");
    const reader = res.body.getReader();
    try {
      while (true) {
        if (params.signal?.aborted) {
          throw new Error("Sidecar download cancelled");
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          fs.writeSync(fd, value);
          receivedBytes += value.byteLength;
          const ratio =
            totalBytes > 0
              ? Math.min(1, receivedBytes / totalBytes)
              : Math.min(0.95, receivedBytes / (50 * 1024 * 1024));
          const pct = Math.round(
            params.startPct + ratio * (params.endPct - params.startPct)
          );
          if (pct !== lastReportedPct) {
            lastReportedPct = pct;
            const mbDone = (receivedBytes / (1024 * 1024)).toFixed(1);
            const sizeSuffix =
              totalBytes > 0
                ? `${mbDone} / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB`
                : `${mbDone} MB`;
            params.onProgress(pct, `${params.labelPrefix} (${sizeSuffix})…`);
          }
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(partPath, buf);
  }

  if (fs.existsSync(params.destPath)) {
    fs.rmSync(params.destPath, { force: true });
  }
  fs.renameSync(partPath, params.destPath);
}

/**
 * Real production Sidecar Installer that downloads prebuilt MIT `llama.cpp` / `whisper.cpp`
 * binaries from official GitHub releases + open model weights from Hugging Face,
 * extracts them into `<homeDir>/sidecars/<kind>/`, and verifies both binary & weights exist.
 */
export function createDefaultSidecarInstaller(
  options: DefaultSidecarInstallerOptions = {}
): SidecarInstallerAdapter {
  const fetchFn = options.fetchImpl ?? fetch;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const extractFn = options.extractArchive ?? defaultExtractArchive;
  const checkVulkan = (): boolean => {
    if (platform !== "win32") return false;
    if (typeof options.hasVulkanRuntime === "boolean") {
      return options.hasVulkanRuntime;
    }
    if (typeof options.hasVulkanRuntime === "function") {
      return options.hasVulkanRuntime();
    }
    return detectWin32VulkanRuntime();
  };

  return {
    async install(input: SidecarInstallerInput): Promise<SidecarInstallerResult> {
      fs.mkdirSync(input.sidecarDir, { recursive: true });
      const expectedBins = getExpectedBinaryNames(input.kind, platform);

      input.onProgress({
        kind: input.kind,
        progressPct: 2,
        progressLabel:
          input.kind === "jev_router"
            ? "Resolving prebuilt llama.cpp release…"
            : "Resolving prebuilt whisper.cpp release…"
      });

      let binaryPath = findFileRecursive(input.sidecarDir, expectedBins);
      if (!binaryPath) {
        const preferVulkan = input.kind === "jev_router" && checkVulkan();
        const { url: archiveUrl, archiveFileName } = await resolveBinaryDownloadUrl({
          kind: input.kind,
          fetchFn,
          platform,
          arch,
          preferVulkan,
          signal: input.signal
        });
        const archivePath = path.join(input.sidecarDir, archiveFileName);
        await downloadFileWithProgress({
          url: archiveUrl,
          destPath: archivePath,
          fetchFn,
          signal: input.signal,
          startPct: 5,
          endPct: 42,
          labelPrefix:
            input.kind === "jev_router"
              ? "Downloading llama-server binary"
              : "Downloading whisper-server binary",
          onProgress: (progressPct, progressLabel) =>
            input.onProgress({ kind: input.kind, progressPct, progressLabel })
        });

        input.onProgress({
          kind: input.kind,
          progressPct: 45,
          progressLabel: "Extracting sidecar runtime archive…"
        });

        await extractFn({
          archivePath,
          destDir: input.sidecarDir,
          kind: input.kind
        });
        try {
          fs.rmSync(archivePath, { force: true });
        } catch {
          // ignore archive cleanup errors
        }

        binaryPath = findFileRecursive(input.sidecarDir, expectedBins);
        if (!binaryPath) {
          throw new Error(
            `Extracted sidecar archive in ${input.sidecarDir}, but could not locate ${expectedBins.join(" or ")}.`
          );
        }
        if (platform !== "win32") {
          try {
            fs.chmodSync(binaryPath, 0o755);
          } catch {
            // ignore chmod on filesystems that don't support POSIX modes
          }
        }
      }

      const defaultModelDescriptor =
        input.kind === "jev_router"
          ? resolveJevDecisionModelPreset(input.modelId)
          : DEFAULT_STT_MODEL_DOWNLOAD;
      const modelUrl = input.modelDownloadUrl?.trim() || defaultModelDescriptor.url;
      const modelFileName =
        path.basename(new URL(modelUrl).pathname) || defaultModelDescriptor.fileName;
      const modelPath = path.join(input.sidecarDir, modelFileName);

      if (!fs.existsSync(modelPath) || fs.statSync(modelPath).size === 0) {
        await downloadFileWithProgress({
          url: modelUrl,
          destPath: modelPath,
          fetchFn,
          signal: input.signal,
          startPct: 50,
          endPct: 98,
          labelPrefix:
            input.kind === "jev_router"
              ? `Downloading Decision Router weights (${modelFileName})`
              : `Downloading Whisper STT weights (${modelFileName})`,
          onProgress: (progressPct, progressLabel) =>
            input.onProgress({ kind: input.kind, progressPct, progressLabel })
        });
      }

      if (!fs.existsSync(binaryPath) || !fs.existsSync(modelPath)) {
        throw new Error(
          `Sidecar verification failed: missing binary (${binaryPath}) or model weights (${modelPath}).`
        );
      }

      input.onProgress({
        kind: input.kind,
        progressPct: 100,
        progressLabel: "Installation verified — starting sidecar…"
      });

      return {
        binaryPath,
        modelPath,
        modelId: input.modelId || defaultModelDescriptor.modelId
      };
    }
  };
}

/**
 * Offline deterministic installer used automatically when a fake `SidecarProcessAdapter`
 * is injected in unit/UI tests without an explicit `SidecarInstallerAdapter`.
 */
export function createSimulatedSidecarInstaller(): SidecarInstallerAdapter {
  return {
    async install(input: SidecarInstallerInput): Promise<SidecarInstallerResult> {
      fs.mkdirSync(input.sidecarDir, { recursive: true });
      input.onProgress({
        kind: input.kind,
        progressPct: 35,
        progressLabel: `Installing ${input.kind} binary…`
      });
      const binName =
        input.kind === "jev_router"
          ? process.platform === "win32"
            ? "llama-server.exe"
            : "llama-server"
          : process.platform === "win32"
            ? "whisper-server.exe"
            : "whisper-server";
      const modelFile =
        input.kind === "jev_router"
          ? resolveJevDecisionModelPreset(input.modelId).fileName
          : DEFAULT_STT_MODEL_DOWNLOAD.fileName;
      const binaryPath = path.join(input.sidecarDir, binName);
      const modelPath = path.join(input.sidecarDir, modelFile);
      fs.writeFileSync(binaryPath, "SIMULATED-SIDECAR-BIN", "utf8");
      input.onProgress({
        kind: input.kind,
        progressPct: 80,
        progressLabel: `Downloading ${modelFile}…`
      });
      fs.writeFileSync(modelPath, "SIMULATED-SIDECAR-WEIGHTS", "utf8");
      input.onProgress({
        kind: input.kind,
        progressPct: 100,
        progressLabel: "Ready"
      });
      return {
        binaryPath,
        modelPath,
        modelId: input.modelId
      };
    }
  };
}
