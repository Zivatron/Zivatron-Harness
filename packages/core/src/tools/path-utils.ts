import fs from "node:fs";
import path from "node:path";

export function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Resolves a path to its canonical realpath by walking up to the nearest existing
 * ancestor directory when the leaf path does not yet exist. This prevents symlink
 * bypasses on new-file writes and normalizes macOS `/tmp` -> `/private/tmp`.
 */
export function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    if (fs.existsSync(abs)) {
      return fs.realpathSync(abs);
    }
  } catch {
    // Fall through to nearest-ancestor resolution
  }

  const trailingSegments: string[] = [];
  let cursor = abs;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    trailingSegments.unshift(path.basename(cursor));
    cursor = parent;
    try {
      if (fs.existsSync(cursor)) {
        const realAncestor = fs.realpathSync(cursor);
        return path.join(realAncestor, ...trailingSegments);
      }
    } catch {
      // Keep walking up
    }
  }
}

export function isInsideDirectory(targetPath: string, dirPath: string): boolean {
  const normTarget = normalizePathKey(targetPath);
  const normDir = normalizePathKey(dirPath);
  if (normTarget === normDir) return true;
  const prefix = normDir.endsWith(path.sep) ? normDir : normDir + path.sep;
  return normTarget.startsWith(prefix);
}

export function sanitizeSlug(raw: string, label = "Name"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) {
    throw new Error(`${label} must contain at least one alphanumeric character`);
  }
  return cleaned;
}
