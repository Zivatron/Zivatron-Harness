import fs from "node:fs";

export interface OnboardingIdentity {
  ownerName: string;
  organizationName: string;
  timezone: string;
}

export interface OnboardingState {
  completed: boolean;
  identity: OnboardingIdentity;
  environmentMdPath: string;
}

export interface CompleteOnboardingInput {
  ownerName?: string;
  organizationName?: string;
  timezone?: string;
  selectedLlmEndpoint?: string | null;
  selectedLlmModel?: string | null;
  selectedLlmName?: string | null;
  selectedJevEndpoint?: string | null;
  selectedJevModel?: string | null;
  jevSidecarModelId?: string | null;
  selectedSttEndpoint?: string | null;
  selectedSttModel?: string | null;
  provisionJevSidecar?: boolean;
  provisionSttSidecar?: boolean;
}

function extractField(markdown: string, label: string): string {
  const re = new RegExp(`^\\s*-\\s*${label}:\\s*(.+)$`, "im");
  const match = markdown.match(re);
  return match ? match[1].trim() : "";
}

export function readOnboardingIdentity(envPath: string): OnboardingIdentity {
  if (!fs.existsSync(envPath)) {
    return { ownerName: "", organizationName: "", timezone: "" };
  }
  try {
    const content = fs.readFileSync(envPath, "utf8");
    return {
      ownerName: extractField(content, "Owner"),
      organizationName: extractField(content, "Organization"),
      timezone: extractField(content, "Timezone")
    };
  } catch {
    return { ownerName: "", organizationName: "", timezone: "" };
  }
}

export function writeOnboardingIdentity(
  envPath: string,
  identity: OnboardingIdentity
): OnboardingIdentity {
  const clean: OnboardingIdentity = {
    ownerName: identity.ownerName.trim(),
    organizationName: identity.organizationName.trim(),
    timezone: identity.timezone.trim()
  };

  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";

  const identityLines: string[] = [];
  if (clean.ownerName) identityLines.push(`- Owner: ${clean.ownerName}`);
  if (clean.organizationName) identityLines.push(`- Organization: ${clean.organizationName}`);
  if (clean.timezone) identityLines.push(`- Timezone: ${clean.timezone}`);
  identityLines.push("- Workbench: Zivatron Harness (Local-AI-First Multi-Hardware Workbench)");
  identityLines.push("- Execution Isolation: Dedicated Agent Host speaking ACP over WebSocket/HTTP");

  const sectionBody = `## Owner & Organization\n${identityLines.join("\n")}\n`;

  let nextContent: string;
  if (/^## Owner & Organization\r?\n[\s\S]*?(?=\r?\n## |\s*$)/m.test(existing)) {
    nextContent = existing.replace(
      /^## Owner & Organization\r?\n[\s\S]*?(?=\r?\n## |\s*$)/m,
      sectionBody.trimEnd()
    );
  } else if (existing.trim().length > 0) {
    nextContent = `${existing.trimEnd()}\n\n${sectionBody}`;
  } else {
    nextContent = `# Environment Manifest (ENVIRONMENT.md)\n\n${sectionBody}\n## Hardware Fleet & Multi-Hardware Sub-Agent Delegation Guidance\n- Keep active session context lean and focused so tasks finish cleanly within a single context window while preserving warm KV caches.\n- Prefer local Hardware Nodes first; respect Workspace Local-Only privacy boundaries at all times.\n- Across any Operating Mode, invoke \`spawn_subagent\` (single worker via \`task\`/\`role\` or parallel batch via \`tasks: [...]\`) to offload independent research, verification, drafting, or parallel file subtasks across the Hardware Node fleet.\n- Sub-agents default to **fresh-context** sessions placed onto suitable Hardware Nodes by the **JEV Router** (\`Auto-Seed\`) and return only concise summaries to keep parent context lean; pass \`fork: true\` only when full parent conversation context is explicitly required.\n- Sub-agent batches coordinate via **Wait-for-Batch** by default (or \`async: true\` for non-blocking background workers) within per-node concurrency slots and configured depth limits.\n- Concurrent sub-agents read Workspace files in parallel and serialize direct edits via per-file write locks; pass \`worktree: true\` when parallel sub-agents mutate files concurrently inside a Git Workspace.\n`;
  }

  fs.writeFileSync(envPath, nextContent.endsWith("\n") ? nextContent : `${nextContent}\n`, "utf8");
  return clean;
}
