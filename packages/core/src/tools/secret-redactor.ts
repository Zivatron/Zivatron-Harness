import fs from "node:fs";
import path from "node:path";
import { isInsideDirectory, normalizePathKey, resolveCanonicalPath } from "./path-utils.js";

export interface SecretRedactorOptions {
  homeDir: string;
  explicitSecrets?: Record<string, string> | string[];
  getAdditionalSecrets?: () => string[];
}

export interface SecretRedactor {
  redact(text: string): string;
  getConfiguredSecrets(): string[];
  isHostSecretPath(
    candidatePath: string,
    activeWorkspacePath: string,
    accessMode?: "read" | "write"
  ): boolean;
  getSanitizedEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
}

const SENSITIVE_ENV_KEY_PATTERN =
  /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY|CREDENTIAL|AUTH)/i;

function isSensitiveEnvKey(key: string): boolean {
  if (key === "XAUTHORITY") return false;
  if (key === "ZIVATRON_TOKEN") return true;
  return SENSITIVE_ENV_KEY_PATTERN.test(key);
}

const HIGH_CONFIDENCE_PATTERNS: Array<{ regex: RegExp; replace: string | ((m: string, ...g: string[]) => string) }> = [
  // Authorization Bearer tokens
  {
    regex: /\b(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}\b/gi,
    replace: "$1[REDACTED]"
  },
  // OpenAI / Anthropic / similar sk- keys
  {
    regex: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_\-]{12,}\b/g,
    replace: "[REDACTED]"
  },
  // GitHub tokens
  {
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replace: "[REDACTED]"
  },
  {
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: "[REDACTED]"
  },
  // AWS Access Key IDs
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: "[REDACTED]"
  },
  // Google API keys
  {
    regex: /\bAIza[0-9A-Za-z\-_]{20,}\b/g,
    replace: "[REDACTED]"
  },
  // Slack tokens
  {
    regex: /\bxox[baprs]-[A-Za-z0-9\-]{10,}\b/g,
    replace: "[REDACTED]"
  },
  // Sensitive KEY=VALUE assignments
  {
    regex: /\b([A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|SECRET)[A-Z0-9_]*)\s*([=:])\s*(['"]?)([^\s'",;]{4,})\3/gi,
    replace: "$1$2$3[REDACTED]$3"
  }
];

function parseDotEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const result: Record<string, string> = {};
  try {
    const content = fs.readFileSync(filePath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key && val) {
        result[key] = val;
      }
    }
  } catch {
    // ignore unreadable .env
  }
  return result;
}

export function createSecretRedactor(options: SecretRedactorOptions): SecretRedactor {
  const homeDir = path.resolve(options.homeDir);
  const hostEnvPath = path.join(homeDir, ".env");

  function collectSecretValues(includeProcessEnv = true): string[] {
    const values = new Set<string>();

    // 1. Explicit secrets passed to engine/server
    if (Array.isArray(options.explicitSecrets)) {
      for (const s of options.explicitSecrets) {
        if (typeof s === "string" && s.length >= 4) values.add(s);
      }
    } else if (options.explicitSecrets) {
      for (const s of Object.values(options.explicitSecrets)) {
        if (typeof s === "string" && s.length >= 4) values.add(s);
      }
    }

    // 2. Host-only .env file outside workspaces
    const dotEnvMap = parseDotEnvFile(hostEnvPath);
    for (const s of Object.values(dotEnvMap)) {
      if (s.length >= 4) values.add(s);
    }

    // 3. Dynamic additional secrets (e.g. nodes.json apiKeys, accessToken)
    if (options.getAdditionalSecrets) {
      for (const s of options.getAdditionalSecrets()) {
        if (typeof s === "string" && s.length >= 4) values.add(s);
      }
    }

    // 4. Stripped sensitive host process.env values (length >= 6 to avoid false positives)
    if (includeProcessEnv) {
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === "string" && v.length >= 6 && isSensitiveEnvKey(k)) {
          values.add(v);
        }
      }
    }

    // Sort longest first so partial overlaps redact cleanly
    return Array.from(values).sort((a, b) => b.length - a.length);
  }

  function redact(text: string): string {
    if (!text) return text;
    let out = text;

    // 1. Exact configured secret values
    for (const secret of collectSecretValues()) {
      if (out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
    }

    // 2. High-confidence token/key patterns
    for (const pattern of HIGH_CONFIDENCE_PATTERNS) {
      out = out.replace(pattern.regex, pattern.replace as string);
    }

    return out;
  }

  function resolveWorkspaceOwnerSlug(realWorkspacePath: string, realHomePath: string): string | null {
    const workspacesRoot = resolveCanonicalPath(path.join(realHomePath, "workspaces"));
    if (isInsideDirectory(realWorkspacePath, workspacesRoot)) {
      const rel = path.relative(workspacesRoot, realWorkspacePath);
      const seg = rel.split(/[\\/]/)[0]?.trim();
      if (seg && seg !== "." && seg !== "..") return seg;
    }
    const worktreesRoot = resolveCanonicalPath(path.join(realHomePath, "worktrees"));
    if (isInsideDirectory(realWorkspacePath, worktreesRoot)) {
      const rel = path.relative(worktreesRoot, realWorkspacePath);
      const seg = rel.split(/[\\/]/)[0]?.trim();
      if (seg && seg !== "." && seg !== "..") return seg;
    }
    return null;
  }

  function isHostSecretPath(
    candidatePath: string,
    activeWorkspacePath: string,
    accessMode: "read" | "write" = "read"
  ): boolean {
    const realTarget = resolveCanonicalPath(candidatePath);
    const realWorkspace = resolveCanonicalPath(activeWorkspacePath);
    const realHome = resolveCanonicalPath(homeDir);

    // Protect <workspace>/.harness/workspace.json (including inside child worktrees) so agent tools cannot disable Local-Only locks
    const workspacePolicyFile = resolveCanonicalPath(
      path.join(realWorkspace, ".harness", "workspace.json")
    );
    const normTarget = normalizePathKey(realTarget);
    if (
      normTarget === normalizePathKey(workspacePolicyFile) ||
      normTarget.endsWith("/.harness/workspace.json") ||
      normTarget.endsWith("\\.harness\\workspace.json")
    ) {
      return true;
    }

    if (isInsideDirectory(realTarget, realWorkspace)) {
      return false;
    }

    // Permit parent/sibling access to isolated Git worktrees belonging to the SAME Workspace (<homeDir>/worktrees/<workspaceId>/...)
    const ownerWsId = resolveWorkspaceOwnerSlug(realWorkspace, realHome);
    if (ownerWsId) {
      const sameWsWorktrees = resolveCanonicalPath(path.join(realHome, "worktrees", ownerWsId));
      const sameWsRoot = resolveCanonicalPath(path.join(realHome, "workspaces", ownerWsId));
      if (
        isInsideDirectory(realTarget, sameWsWorktrees) ||
        isInsideDirectory(realTarget, sameWsRoot)
      ) {
        return false;
      }
    }

    // Check host homeDir sensitive files/areas: .env, nodes.json, config.json, sessions.db*, or any file directly in homeDir outside workspaces/
    if (isInsideDirectory(realTarget, realHome)) {
      const base = path.basename(realTarget).toLowerCase();
      if (
        base === ".env" ||
        base.startsWith(".env.") ||
        base === "nodes.json" ||
        base === "config.json" ||
        base === "mcp-secrets.json" ||
        base === "mcp-servers.json" ||
        base.startsWith("sessions.db")
      ) {
        return true;
      }
      // Also block reading/writing host scratch/secrets outside workspaces
      const workspacesRoot = path.join(realHome, "workspaces");
      if (!isInsideDirectory(realTarget, workspacesRoot)) {
        // Allow read-only access to spilled tool outputs, global skills/, and global memories/
        if (accessMode === "read") {
          const spillDir = path.join(realHome, "scratch", "tool-outputs");
          const skillsDir = path.join(realHome, "skills");
          const memoriesDir = path.join(realHome, "memories");
          if (
            isInsideDirectory(realTarget, spillDir) ||
            isInsideDirectory(realTarget, skillsDir) ||
            isInsideDirectory(realTarget, memoriesDir)
          ) {
            return false;
          }
        }
        return true;
      }
    }

    return false;
  }

  function getSanitizedEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const cleaned: NodeJS.ProcessEnv = {};
    const dotEnvKeys = new Set(Object.keys(parseDotEnvFile(hostEnvPath)));
    const explicitKeys =
      options.explicitSecrets && !Array.isArray(options.explicitSecrets)
        ? new Set(Object.keys(options.explicitSecrets))
        : new Set<string>();

    for (const [k, v] of Object.entries(baseEnv)) {
      if (v === undefined) continue;
      if (dotEnvKeys.has(k) || explicitKeys.has(k) || isSensitiveEnvKey(k)) {
        continue;
      }
      cleaned[k] = v;
    }
    return cleaned;
  }

  return {
    redact,
    getConfiguredSecrets: () => collectSecretValues(false),
    isHostSecretPath,
    getSanitizedEnv
  };
}
