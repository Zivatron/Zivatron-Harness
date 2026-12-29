import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isInsideDirectory, normalizePathKey, resolveCanonicalPath } from "./path-utils.js";

interface FileSnapshot {
  mtimeMs: number;
  hash: string;
}

export interface FileToolsRuntime {
  resolvePath(workspacePath: string, targetPath: string): {
    resolvedPath: string;
    outsideWorkspace: boolean;
  };
  readFile(params: {
    sessionId: string;
    resolvedPath: string;
    startLine?: number;
    endLine?: number;
  }): Promise<string>;
  writeFile(params: {
    sessionId: string;
    resolvedPath: string;
    content: string;
  }): Promise<string>;
  editFile(params: {
    sessionId: string;
    resolvedPath: string;
    oldText: string;
    newText: string;
  }): Promise<string>;
  findFiles(params: {
    rootPath: string;
    query: string;
    mode?: "glob" | "grep";
    maxResults?: number;
  }): Promise<string>;
}

function compileGlobRegex(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, "/");
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        // Handle `**/` so it matches zero or more directories
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re, "i");
}

function computeFileSnapshot(filePath: string): FileSnapshot {
  const stat = fs.statSync(filePath);
  const buf = fs.readFileSync(filePath);
  const hash = crypto.createHash("sha256").update(buf).digest("hex");
  return {
    mtimeMs: stat.mtimeMs,
    hash
  };
}

class PerFileLockManager {
  private readonly queues = new Map<string, Promise<void>>();

  async withLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const key = normalizePathKey(filePath);
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.queues.set(key, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(key) === chained) {
        this.queues.delete(key);
      }
    }
  }
}

export function createFileToolsRuntime(): FileToolsRuntime {
  const lockManager = new PerFileLockManager();
  // Map<sessionId, Map<normalizedPath, FileSnapshot>>
  const readSnapshots = new Map<string, Map<string, FileSnapshot>>();

  function getSessionSnapshots(sessionId: string): Map<string, FileSnapshot> {
    let map = readSnapshots.get(sessionId);
    if (!map) {
      map = new Map<string, FileSnapshot>();
      readSnapshots.set(sessionId, map);
    }
    return map;
  }

  function resolvePath(workspacePath: string, targetPath: string): {
    resolvedPath: string;
    outsideWorkspace: boolean;
  } {
    const wsAbs = path.resolve(workspacePath);
    const resolvedPath = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(wsAbs, targetPath);

    const effectiveTarget = resolveCanonicalPath(resolvedPath);
    const effectiveWs = resolveCanonicalPath(wsAbs);

    return {
      resolvedPath,
      outsideWorkspace: !isInsideDirectory(effectiveTarget, effectiveWs)
    };
  }

  async function readFile(params: {
    sessionId: string;
    resolvedPath: string;
    startLine?: number;
    endLine?: number;
  }): Promise<string> {
    if (!fs.existsSync(params.resolvedPath)) {
      throw new Error(`File not found: ${params.resolvedPath}`);
    }
    const stat = fs.statSync(params.resolvedPath);
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(params.resolvedPath).sort();
      return `Directory listing for ${params.resolvedPath}:\n${entries.join("\n")}`;
    }

    const content = fs.readFileSync(params.resolvedPath, "utf8");
    const snapshot = computeFileSnapshot(params.resolvedPath);
    getSessionSnapshots(params.sessionId).set(normalizePathKey(params.resolvedPath), snapshot);

    if (params.startLine !== undefined || params.endLine !== undefined) {
      const lines = content.split(/\r?\n/);
      const start = Math.max(1, params.startLine ?? 1);
      const end = Math.min(lines.length, params.endLine ?? lines.length);
      return lines.slice(start - 1, end).join("\n");
    }

    return content;
  }

  async function writeFile(params: {
    sessionId: string;
    resolvedPath: string;
    content: string;
  }): Promise<string> {
    return lockManager.withLock(params.resolvedPath, async () => {
      const key = normalizePathKey(params.resolvedPath);
      const sessionMap = getSessionSnapshots(params.sessionId);

      if (fs.existsSync(params.resolvedPath)) {
        const prev = sessionMap.get(key);
        if (prev) {
          const current = computeFileSnapshot(params.resolvedPath);
          if (current.hash !== prev.hash || current.mtimeMs !== prev.mtimeMs) {
            throw new Error(
              `Stale file error: ${params.resolvedPath} was modified since it was last read. Re-read the file before writing.`
            );
          }
        }
      }

      fs.mkdirSync(path.dirname(params.resolvedPath), { recursive: true });
      fs.writeFileSync(params.resolvedPath, params.content, "utf8");
      const nextSnap = computeFileSnapshot(params.resolvedPath);
      sessionMap.set(key, nextSnap);
      return `Wrote ${Buffer.byteLength(params.content, "utf8")} bytes to ${params.resolvedPath}`;
    });
  }

  async function editFile(params: {
    sessionId: string;
    resolvedPath: string;
    oldText: string;
    newText: string;
  }): Promise<string> {
    return lockManager.withLock(params.resolvedPath, async () => {
      if (!fs.existsSync(params.resolvedPath)) {
        throw new Error(`File not found for edit: ${params.resolvedPath}`);
      }
      const key = normalizePathKey(params.resolvedPath);
      const sessionMap = getSessionSnapshots(params.sessionId);
      const prev = sessionMap.get(key);

      if (prev) {
        const current = computeFileSnapshot(params.resolvedPath);
        if (current.hash !== prev.hash || current.mtimeMs !== prev.mtimeMs) {
          throw new Error(
            `Stale file error: ${params.resolvedPath} was modified since it was last read. Re-read the file before editing.`
          );
        }
      }

      const content = fs.readFileSync(params.resolvedPath, "utf8");
      const idx = content.indexOf(params.oldText);
      if (idx === -1) {
        throw new Error(`Target text not found in ${params.resolvedPath}`);
      }

      const updated =
        content.slice(0, idx) + params.newText + content.slice(idx + params.oldText.length);
      fs.writeFileSync(params.resolvedPath, updated, "utf8");
      const nextSnap = computeFileSnapshot(params.resolvedPath);
      sessionMap.set(key, nextSnap);
      return `Edited ${params.resolvedPath} successfully.`;
    });
  }

  async function findFiles(params: {
    rootPath: string;
    query: string;
    mode?: "glob" | "grep";
    maxResults?: number;
  }): Promise<string> {
    if (!fs.existsSync(params.rootPath)) {
      throw new Error(`Search root not found: ${params.rootPath}`);
    }
    const mode = params.mode ?? "glob";
    const maxResults = params.maxResults ?? 100;
    const queryLower = params.query.toLowerCase();
    const hasGlobWildcard = /[*?]/.test(params.query);
    const globRegex = hasGlobWildcard ? compileGlobRegex(params.query) : null;
    const matches: string[] = [];

    const walk = (dir: string) => {
      if (matches.length >= maxResults) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (matches.length >= maxResults) return;
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const full = path.join(dir, entry.name);
        const rel = path.relative(params.rootPath, full).replace(/\\/g, "/");

        if (entry.isDirectory()) {
          walk(full);
          continue;
        }

        if (mode === "glob") {
          const matched = globRegex
            ? globRegex.test(rel) || (!params.query.includes("/") && globRegex.test(entry.name))
            : rel.toLowerCase().includes(queryLower) || entry.name.toLowerCase().includes(queryLower);
          if (matched) {
            matches.push(rel);
          }
        } else {
          try {
            const stat = fs.statSync(full);
            if (stat.size > 1024 * 1024) continue;
            const text = fs.readFileSync(full, "utf8");
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(queryLower)) {
                matches.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
                if (matches.length >= maxResults) break;
              }
            }
          } catch {
            // ignore binary/unreadable files
          }
        }
      }
    };

    walk(params.rootPath);
    if (matches.length === 0) {
      return `No matches found for "${params.query}".`;
    }
    return matches.join("\n");
  }

  return {
    resolvePath,
    readFile,
    writeFile,
    editFile,
    findFiles
  };
}
