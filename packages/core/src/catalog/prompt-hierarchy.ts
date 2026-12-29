import fs from "node:fs";
import path from "node:path";
import {
  loadCatalog,
  loadOperatingModeContent,
  type CatalogItem
} from "./catalog-loader.js";
import { isBuiltinEvolveSkill } from "../evolve/builtin-skills.js";

export interface AssemblePromptHierarchyInput {
  homeDir: string;
  workspacePath: string;
  workspaceId: string;
  operatingMode?: string;
  activeSkills?: string[];
  activeMemories?: string[];
  inactiveMcpServerNames?: string[];
  includeEnvironmentMd?: boolean;
  preserveSkillOrder?: boolean;
}

export interface AssembledPromptHierarchy {
  systemPrompt: string;
  activeSkillNames: string[];
  activeMemoryNames: string[];
  unloadedSkillNames: string[];
  unloadedMemoryNames: string[];
  inactiveMcpServerNames: string[];
}

function formatActiveSection(heading: string, items: CatalogItem[]): string {
  const blocks = items.map((item) => {
    const meta: string[] = [];
    if (item.kind === "skill" && ((item.scripts && item.scripts.length > 0) || (item.references && item.references.length > 0))) {
      meta.push(`Directory: ${path.dirname(item.filePath)}`);
      if (item.scripts && item.scripts.length > 0) {
        meta.push(`Scripts: ${item.scripts.join(", ")}`);
      }
      if (item.references && item.references.length > 0) {
        meta.push(`References: ${item.references.join(", ")}`);
      }
    }
    const metaBlock = meta.length > 0 ? `${meta.join("\n")}\n\n` : "";
    return `### ${item.name}\n\n${metaBlock}${item.body}`;
  });
  return `## ${heading}\n\n${blocks.join("\n\n")}`;
}

export function assemblePromptHierarchy(
  input: AssemblePromptHierarchyInput
): AssembledPromptHierarchy {
  const sections: string[] = [];

  // Tier 1: ENVIRONMENT.md (universal identity + host/fleet manifest; no separate core.md)
  // Optional toggle (default true) allows narrow single-purpose crons to omit ENVIRONMENT.md.
  if (input.includeEnvironmentMd !== false) {
    const envPath = path.join(input.homeDir, "ENVIRONMENT.md");
    if (fs.existsSync(envPath)) {
      const envContent = fs.readFileSync(envPath, "utf8").trim();
      if (envContent) sections.push(envContent);
    }
  }

  // Tier 2: Selected Operating Mode (AGENTS.md variant) and Workspace AGENTS.md
  const modeContent = loadOperatingModeContent(
    input.homeDir,
    input.workspacePath,
    input.operatingMode
  );
  if (modeContent) {
    sections.push(modeContent);
  }

  const rootAgentsPath = path.join(input.workspacePath, "AGENTS.md");
  const harnessAgentsPath = path.join(input.workspacePath, ".harness", "AGENTS.md");
  if (fs.existsSync(rootAgentsPath)) {
    const content = fs.readFileSync(rootAgentsPath, "utf8").trim();
    if (content) sections.push(content);
  }
  if (fs.existsSync(harnessAgentsPath)) {
    const content = fs.readFileSync(harnessAgentsPath, "utf8").trim();
    if (content) sections.push(content);
  }

  // Tier 3: Full Markdown bodies of active Skills and Memory Modules
  const catalog = loadCatalog(input.homeDir, input.workspacePath, input.workspaceId);
  const requestedSkills = input.activeSkills ?? [];
  const activeSkillSet = new Set(requestedSkills);
  const activeMemorySet = new Set(input.activeMemories ?? []);

  let activeSkills: CatalogItem[];
  if (input.preserveSkillOrder && requestedSkills.length > 0) {
    const byName = new Map(catalog.skills.map((s) => [s.name, s]));
    const ordered: CatalogItem[] = [];
    const seen = new Set<string>();
    for (const skillName of requestedSkills) {
      const found = byName.get(skillName);
      if (found && !seen.has(found.name)) {
        seen.add(found.name);
        ordered.push(found);
      }
    }
    activeSkills = ordered;
  } else {
    activeSkills = catalog.skills
      .filter((s) => activeSkillSet.has(s.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  const activeMemories = catalog.memories
    .filter((m) => activeMemorySet.has(m.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (activeSkills.length > 0) {
    sections.push(formatActiveSection("Active Skills", activeSkills));
  }
  if (activeMemories.length > 0) {
    sections.push(formatActiveSection("Active Memory Modules", activeMemories));
  }

  // Tier 4: Compact names-only index of unloaded Skills and Memory Modules (omit 1-line descriptions!)
  // Exclude Evolve-internal sub-agent skills (`ZivatronMemoryWriter`, `ZivatronSkillWriter`) and user-invoked (`disable-model-invocation: true`) skills from main-session Available Catalog Index.
  const unloadedSkills = catalog.skills
    .filter(
      (s) =>
        !activeSkillSet.has(s.name) &&
        !s.disableModelInvocation &&
        !isBuiltinEvolveSkill(s.name) &&
        !isBuiltinEvolveSkill(s.slug)
    )
    .map((s) => s.name)
    .sort((a, b) => a.localeCompare(b));
  const unloadedMemories = catalog.memories
    .filter((m) => !activeMemorySet.has(m.name))
    .map((m) => m.name)
    .sort((a, b) => a.localeCompare(b));
  const inactiveMcpServers = Array.from(
    new Set((input.inactiveMcpServerNames ?? []).map((n) => n.trim()).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));

  if (unloadedSkills.length > 0 || unloadedMemories.length > 0 || inactiveMcpServers.length > 0) {
    const indexLines: string[] = [
      "## Available Catalog Index (Names Only)",
      "Use `load_skill`, `load_memory`, or `search_mcp_tools` / `activate_mcp` by exact name to append any item mid-session."
    ];
    if (unloadedSkills.length > 0) {
      indexLines.push(`- Skills: ${unloadedSkills.join(", ")}`);
    }
    if (unloadedMemories.length > 0) {
      indexLines.push(`- Memory Modules: ${unloadedMemories.join(", ")}`);
    }
    if (inactiveMcpServers.length > 0) {
      indexLines.push(`- MCP Servers: ${inactiveMcpServers.join(", ")}`);
    }
    sections.push(indexLines.join("\n"));
  }

  return {
    systemPrompt: sections.join("\n\n"),
    activeSkillNames: activeSkills.map((s) => s.name),
    activeMemoryNames: activeMemories.map((m) => m.name),
    unloadedSkillNames: unloadedSkills,
    unloadedMemoryNames: unloadedMemories,
    inactiveMcpServerNames: inactiveMcpServers
  };
}
