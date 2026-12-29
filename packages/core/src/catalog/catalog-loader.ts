import fs from "node:fs";
import path from "node:path";
import { sanitizeSlug } from "../tools/path-utils.js";
import {
  parseFrontmatterDocument,
  serializeFrontmatterDocument,
  type WordBudgetStatus
} from "./frontmatter.js";

export type CatalogItemKind = "skill" | "memory";
export type CatalogScope = "global" | "workspace";

export interface CatalogItem {
  kind: CatalogItemKind;
  name: string;
  slug: string;
  description: string;
  disableModelInvocation?: boolean;
  tags: string[];
  body: string;
  raw: string;
  scope: CatalogScope;
  workspaceId?: string;
  filePath: string;
  wordCount: number;
  tokenEstimate: number;
  wordBudgetStatus: WordBudgetStatus;
  overridesGlobal: boolean;
  overriddenByWorkspace: boolean;
  scripts?: string[];
  references?: string[];
}

export interface CatalogSnapshot {
  skills: CatalogItem[];
  memories: CatalogItem[];
  allSkills: CatalogItem[];
  allMemories: CatalogItem[];
  operatingModes: string[];
}

export interface SaveCatalogItemInput {
  kind: CatalogItemKind;
  scope: CatalogScope;
  workspaceId?: string;
  slug?: string;
  name: string;
  description: string;
  tags?: string[];
  body: string;
  layout?: "file" | "folder";
  confirmSecretWarning?: boolean;
}

const CATALOG_SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "API key (sk-...)", regex: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_\-]{12,}\b/ },
  { label: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Google API key", regex: /\bAIza[0-9A-Za-z\-_]{20,}\b/ },
  { label: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9\-]{10,}\b/ },
  { label: "Bearer token", regex: /\bBearer\s+[A-Za-z0-9._\-+/=]{12,}\b/i },
  { label: "Private key block", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ }
];

export class CatalogSecretWarningError extends Error {
  readonly code = -32010;
  readonly data: { secretWarning: true; matches: string[] };

  constructor(matches: string[]) {
    super(
      `Secret pattern detected (${matches.join(", ")}). Remove credentials or confirm saving anyway.`
    );
    this.name = "CatalogSecretWarningError";
    this.data = { secretWarning: true, matches };
  }
}

export function detectCatalogSecretPatterns(text: string): string[] {
  const hits: string[] = [];
  for (const p of CATALOG_SECRET_PATTERNS) {
    if (p.regex.test(text)) {
      hits.push(p.label);
    }
  }
  return hits;
}

function listFilesInSubdir(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

function scanMemoryDir(
  memoriesDir: string,
  scope: CatalogScope,
  workspaceId?: string
): CatalogItem[] {
  if (!fs.existsSync(memoriesDir)) return [];
  const items: CatalogItem[] = [];
  const entries = fs.readdirSync(memoriesDir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      const slug = entry.name.slice(0, -3);
      const filePath = path.join(memoriesDir, entry.name);
      const parsed = parseFrontmatterDocument(fs.readFileSync(filePath, "utf8"), slug);
      items.push({
        kind: "memory",
        name: parsed.name,
        slug,
        description: parsed.description,
        tags: parsed.tags,
        body: parsed.body,
        raw: parsed.raw,
        scope,
        workspaceId,
        filePath,
        wordCount: parsed.wordCount,
        tokenEstimate: parsed.tokenEstimate,
        wordBudgetStatus: parsed.wordBudgetStatus,
        overridesGlobal: false,
        overriddenByWorkspace: false
      });
    } else if (entry.isDirectory()) {
      const folderMemoryPath = path.join(memoriesDir, entry.name, "MEMORY.md");
      if (fs.existsSync(folderMemoryPath) && fs.statSync(folderMemoryPath).isFile()) {
        const slug = entry.name;
        const parsed = parseFrontmatterDocument(fs.readFileSync(folderMemoryPath, "utf8"), slug);
        items.push({
          kind: "memory",
          name: parsed.name,
          slug,
          description: parsed.description,
          tags: parsed.tags,
          body: parsed.body,
          raw: parsed.raw,
          scope,
          workspaceId,
          filePath: folderMemoryPath,
          wordCount: parsed.wordCount,
          tokenEstimate: parsed.tokenEstimate,
          wordBudgetStatus: parsed.wordBudgetStatus,
          overridesGlobal: false,
          overriddenByWorkspace: false
        });
      }
    }
  }

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

function scanSkillsDir(
  skillsDir: string,
  scope: CatalogScope,
  workspaceId?: string
): CatalogItem[] {
  if (!fs.existsSync(skillsDir)) return [];
  const items: CatalogItem[] = [];
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(skillsDir, entry.name);
    const skillMdPath = path.join(skillDir, "SKILL.md");
    if (!fs.existsSync(skillMdPath) || !fs.statSync(skillMdPath).isFile()) continue;

    const slug = entry.name;
    const parsed = parseFrontmatterDocument(fs.readFileSync(skillMdPath, "utf8"), slug);
    const scripts = listFilesInSubdir(path.join(skillDir, "scripts"));
    const references = listFilesInSubdir(path.join(skillDir, "references"));

    items.push({
      kind: "skill",
      name: parsed.name,
      slug,
      description: parsed.description,
      ...(parsed.disableModelInvocation ? { disableModelInvocation: true } : {}),
      tags: parsed.tags,
      body: parsed.body,
      raw: parsed.raw,
      scope,
      workspaceId,
      filePath: skillMdPath,
      wordCount: parsed.wordCount,
      tokenEstimate: parsed.tokenEstimate,
      wordBudgetStatus: parsed.wordBudgetStatus,
      overridesGlobal: false,
      overriddenByWorkspace: false,
      scripts,
      references
    });
  }

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

function mergeScopedItems(
  globalItems: CatalogItem[],
  workspaceItems: CatalogItem[]
): { effective: CatalogItem[]; all: CatalogItem[] } {
  const globalByName = new Map(globalItems.map((i) => [i.name, i]));
  const workspaceByName = new Map(workspaceItems.map((i) => [i.name, i]));

  const annotatedGlobal = globalItems.map((item) => ({
    ...item,
    overriddenByWorkspace: workspaceByName.has(item.name)
  }));

  const annotatedWorkspace = workspaceItems.map((item) => ({
    ...item,
    overridesGlobal: globalByName.has(item.name)
  }));

  const effectiveMap = new Map<string, CatalogItem>();
  for (const item of annotatedGlobal) {
    effectiveMap.set(item.name, item);
  }
  for (const item of annotatedWorkspace) {
    effectiveMap.set(item.name, item);
  }

  const effective = Array.from(effectiveMap.values()).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const all = [...annotatedWorkspace, ...annotatedGlobal].sort((a, b) => {
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) return nameCmp;
    return a.scope === "workspace" ? -1 : 1;
  });

  return { effective, all };
}

export function listOperatingModes(homeDir: string, workspacePath?: string): string[] {
  const modes = new Set<string>(["default"]);
  const dirs = [
    path.join(homeDir, "modes"),
    ...(workspacePath ? [path.join(workspacePath, ".harness", "modes")] : [])
  ];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        modes.add(entry.name.slice(0, -3));
      } else if (
        entry.isDirectory() &&
        fs.existsSync(path.join(dir, entry.name, "AGENTS.md"))
      ) {
        modes.add(entry.name);
      }
    }
  }

  return Array.from(modes).sort((a, b) => a.localeCompare(b));
}

export function loadOperatingModeContent(
  homeDir: string,
  workspacePath: string | undefined,
  modeName: string | undefined
): string | null {
  const mode = (modeName ?? "default").trim();
  if (!mode) return null;

  const candidates: string[] = [];
  if (workspacePath) {
    candidates.push(
      path.join(workspacePath, ".harness", "modes", `${mode}.md`),
      path.join(workspacePath, ".harness", "modes", mode, "AGENTS.md")
    );
  }
  candidates.push(
    path.join(homeDir, "modes", `${mode}.md`),
    path.join(homeDir, "modes", mode, "AGENTS.md")
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const content = fs.readFileSync(candidate, "utf8").trim();
      if (content) return content;
    }
  }
  return null;
}

export function loadCatalog(
  homeDir: string,
  workspacePath?: string,
  workspaceId?: string
): CatalogSnapshot {
  const globalMemories = scanMemoryDir(path.join(homeDir, "memories"), "global");
  const globalSkills = scanSkillsDir(path.join(homeDir, "skills"), "global");

  const wsMemories = workspacePath
    ? scanMemoryDir(path.join(workspacePath, ".harness", "memories"), "workspace", workspaceId)
    : [];
  const wsSkills = workspacePath
    ? scanSkillsDir(path.join(workspacePath, ".harness", "skills"), "workspace", workspaceId)
    : [];

  const mergedMemories = mergeScopedItems(globalMemories, wsMemories);
  const mergedSkills = mergeScopedItems(globalSkills, wsSkills);

  return {
    skills: mergedSkills.effective,
    memories: mergedMemories.effective,
    allSkills: mergedSkills.all,
    allMemories: mergedMemories.all,
    operatingModes: listOperatingModes(homeDir, workspacePath)
  };
}

export function saveCatalogItem(
  homeDir: string,
  workspacePath: string | undefined,
  input: SaveCatalogItemInput,
  options: { configuredHostSecrets?: string[] } = {}
): CatalogItem {
  const name = input.name.trim();
  if (!name) {
    throw new Error("Catalog item name is required");
  }
  if (input.scope === "workspace" && !workspacePath) {
    throw new Error("Workspace path is required when saving a workspace-scoped catalog item");
  }

  const combinedText = `${name}\n${input.description ?? ""}\n${input.body ?? ""}`;
  for (const secret of options.configuredHostSecrets ?? []) {
    if (secret.length >= 6 && combinedText.includes(secret)) {
      throw new Error(
        "Save refused: content contains a configured host secret value. Remove the secret before saving."
      );
    }
  }

  const patternMatches = detectCatalogSecretPatterns(combinedText);
  if (patternMatches.length > 0 && !input.confirmSecretWarning) {
    throw new CatalogSecretWarningError(patternMatches);
  }

  const rawSlugCandidate = input.slug?.trim() || name;
  const preserveExactFolder =
    input.kind === "skill" &&
    /^[A-Za-z0-9._-]+$/.test(rawSlugCandidate) &&
    fs.existsSync(
      path.join(
        input.scope === "workspace" ? path.join(workspacePath!, ".harness") : homeDir,
        "skills",
        rawSlugCandidate,
        "SKILL.md"
      )
    );
  const slug = preserveExactFolder
    ? rawSlugCandidate
    : sanitizeSlug(rawSlugCandidate, "Catalog item name");
  const baseRoot = input.scope === "workspace" ? path.join(workspacePath!, ".harness") : homeDir;
  let preserveDisableModelInvocation = false;
  if (input.kind === "skill") {
    const existingSkillPath = path.join(baseRoot, "skills", slug, "SKILL.md");
    if (fs.existsSync(existingSkillPath)) {
      const existingParsed = parseFrontmatterDocument(
        fs.readFileSync(existingSkillPath, "utf8"),
        slug
      );
      preserveDisableModelInvocation = Boolean(existingParsed.disableModelInvocation);
    }
  }
  const serialized = serializeFrontmatterDocument({
    name,
    description: input.description ?? "",
    ...(preserveDisableModelInvocation ? { disableModelInvocation: true } : {}),
    tags: input.tags,
    body: input.body ?? ""
  });

  let targetPath: string;
  if (input.kind === "skill") {
    targetPath = path.join(baseRoot, "skills", slug, "SKILL.md");
  } else if (input.layout === "folder") {
    targetPath = path.join(baseRoot, "memories", slug, "MEMORY.md");
  } else {
    const existingFolderPath = path.join(baseRoot, "memories", slug, "MEMORY.md");
    targetPath = fs.existsSync(existingFolderPath)
      ? existingFolderPath
      : path.join(baseRoot, "memories", `${slug}.md`);
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, serialized, "utf8");

  const snapshot = loadCatalog(homeDir, workspacePath, input.workspaceId);
  const pool = input.kind === "skill" ? snapshot.allSkills : snapshot.allMemories;
  const saved = pool.find((i) => i.name === name && i.scope === input.scope);
  if (!saved) {
    throw new Error(`Failed to reload saved ${input.kind}: ${name}`);
  }
  return saved;
}
