export type WordBudgetStatus = "ok" | "approaching" | "over_budget";

export const SOFT_WORD_BUDGET_WARN = 1500;
export const SOFT_WORD_BUDGET_MAX = 2000;

export interface ParsedFrontmatterDocument {
  name: string;
  description: string;
  disableModelInvocation?: boolean;
  tags: string[];
  body: string;
  raw: string;
  wordCount: number;
  tokenEstimate: number;
  wordBudgetStatus: WordBudgetStatus;
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function evaluateWordBudget(wordCount: number): WordBudgetStatus {
  if (wordCount > SOFT_WORD_BUDGET_MAX) return "over_budget";
  if (wordCount > SOFT_WORD_BUDGET_WARN) return "approaching";
  return "ok";
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((item) => unquoteYamlScalar(item))
    .filter((item) => item.length > 0);
}

export function parseFrontmatterDocument(
  rawContent: string,
  fallbackName: string
): ParsedFrontmatterDocument {
  const normalized = rawContent.replace(/\r\n/g, "\n");
  let name = fallbackName;
  let description = "";
  let disableModelInvocation = false;
  const tags: string[] = [];
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---", 4);
    if (endIdx !== -1) {
      const fmBlock = normalized.slice(4, endIdx);
      const afterClose = normalized.slice(endIdx + 4);
      body = afterClose.startsWith("\n") ? afterClose.slice(1) : afterClose;

      const lines = fmBlock.split("\n");
      let inTagsList = false;

      for (const line of lines) {
        if (inTagsList) {
          const listMatch = line.match(/^\s*-\s+(.+)$/);
          if (listMatch) {
            const val = unquoteYamlScalar(listMatch[1]);
            if (val) tags.push(val);
            continue;
          }
          if (line.trim() === "") {
            continue;
          }
          inTagsList = false;
        }

        const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
        if (!kvMatch) continue;
        const key = kvMatch[1].toLowerCase();
        const val = kvMatch[2].trim();

        if (key === "name" && val) {
          name = unquoteYamlScalar(val);
        } else if (key === "description") {
          description = unquoteYamlScalar(val);
        } else if (key === "disable-model-invocation") {
          disableModelInvocation = unquoteYamlScalar(val).toLowerCase() === "true";
        } else if (key === "tags") {
          if (val.startsWith("[") && val.endsWith("]")) {
            tags.push(...parseInlineArray(val));
          } else if (val === "") {
            inTagsList = true;
          } else {
            const single = unquoteYamlScalar(val);
            if (single) tags.push(single);
          }
        }
      }
    }
  }

  const trimmedBody = body.trim();
  const wordCount = countWords(trimmedBody);
  const tokenEstimate = estimateTokens(normalized);
  const wordBudgetStatus = evaluateWordBudget(wordCount);

  return {
    name,
    description,
    ...(disableModelInvocation ? { disableModelInvocation: true } : {}),
    tags,
    body: trimmedBody,
    raw: normalized,
    wordCount,
    tokenEstimate,
    wordBudgetStatus
  };
}

function escapeYamlScalar(value: string): string {
  const cleaned = value.replace(/\r?\n/g, " ").trim();
  if (/[:#[\]{}&*!|>'"%@`]|^\s|\s$/.test(cleaned)) {
    return JSON.stringify(cleaned);
  }
  return cleaned;
}

export function serializeFrontmatterDocument(input: {
  name: string;
  description: string;
  disableModelInvocation?: boolean;
  tags?: string[];
  body: string;
}): string {
  const lines: string[] = [
    "---",
    `name: ${escapeYamlScalar(input.name)}`,
    ...(input.disableModelInvocation ? ["disable-model-invocation: true"] : []),
    `description: ${escapeYamlScalar(input.description)}`
  ];

  const cleanTags = (input.tags ?? []).map((t) => t.trim()).filter((t) => t.length > 0);
  if (cleanTags.length > 0) {
    lines.push("tags:");
    for (const tag of cleanTags) {
      lines.push(`  - ${escapeYamlScalar(tag)}`);
    }
  }

  lines.push("---");
  const normalizedBody = input.body.replace(/\r\n/g, "\n").trim();
  return `${lines.join("\n")}\n${normalizedBody ? `${normalizedBody}\n` : ""}`;
}
