import {
  detectCatalogSecretPatterns,
  type CatalogItemKind
} from "../catalog/catalog-loader.js";
import {
  countWords,
  evaluateWordBudget,
  SOFT_WORD_BUDGET_MAX,
  SOFT_WORD_BUDGET_WARN,
  type WordBudgetStatus
} from "../catalog/frontmatter.js";
import { sanitizeSlug } from "../tools/path-utils.js";
import type { EvolveBudgetWarning, EvolveSplitModuleDraft } from "./types.js";

/**
 * Generates a readable unified diff between `oldText` (null for new files)
 * and `newText` over Markdown + YAML frontmatter.
 */
export function computeUnifiedDiff(
  oldText: string | null,
  newText: string,
  fileLabel: string
): string {
  const normalizedNew = newText.replace(/\r\n/g, "\n");
  const newLines = normalizedNew.split("\n");
  if (newLines.length > 0 && newLines[newLines.length - 1] === "") {
    newLines.pop();
  }

  if (oldText === null) {
    const header = [
      "--- /dev/null",
      `+++ b/${fileLabel}`,
      `@@ -0,0 +1,${newLines.length} @@`
    ];
    return [...header, ...newLines.map((l) => `+${l}`)].join("\n");
  }

  const normalizedOld = oldText.replace(/\r\n/g, "\n");
  const oldLines = normalizedOld.split("\n");
  if (oldLines.length > 0 && oldLines[oldLines.length - 1] === "") {
    oldLines.pop();
  }

  // Compute LCS diff for crisp, accurate line-level unified output
  const m = oldLines.length;
  const n = newLines.length;

  // Guard against quadratic blowup on huge documents (>2000 lines)
  if (m * n > 4_000_000) {
    const header = [
      `--- a/${fileLabel}`,
      `+++ b/${fileLabel}`,
      `@@ -1,${m} +1,${n} @@`
    ];
    return [
      ...header,
      ...oldLines.map((l) => `-${l}`),
      ...newLines.map((l) => `+${l}`)
    ].join("\n");
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops: Array<{ type: "ctx" | "del" | "add"; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: "ctx", line: oldLines[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: "del", line: oldLines[i] });
      i++;
    } else {
      ops.push({ type: "add", line: newLines[j] });
      j++;
    }
  }
  while (i < m) {
    ops.push({ type: "del", line: oldLines[i++] });
  }
  while (j < n) {
    ops.push({ type: "add", line: newLines[j++] });
  }

  const header = [
    `--- a/${fileLabel}`,
    `+++ b/${fileLabel}`,
    `@@ -1,${m} +1,${n} @@`
  ];
  const body = ops.map((op) => {
    if (op.type === "del") return `-${op.line}`;
    if (op.type === "add") return `+${op.line}`;
    return ` ${op.line}`;
  });
  return [...header, ...body].join("\n");
}

interface SecretSanitizerRule {
  label: string;
  regex: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const DRAFT_SECRET_SANITIZER_RULES: SecretSanitizerRule[] = [
  {
    label: "Private key block",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => "keychain:PRIVATE_KEY"
  },
  {
    label: "API key (sk-...)",
    regex: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_\-]{12,}\b/g,
    replace: () => "${API_KEY}"
  },
  {
    label: "GitHub token",
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: () => "${GITHUB_TOKEN}"
  },
  {
    label: "AWS access key",
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: () => "${AWS_ACCESS_KEY_ID}"
  },
  {
    label: "Google API key",
    regex: /\bAIza[0-9A-Za-z\-_]{20,}\b/g,
    replace: () => "${GOOGLE_API_KEY}"
  },
  {
    label: "Slack token",
    regex: /\bxox[baprs]-[A-Za-z0-9\-]{10,}\b/g,
    replace: () => "${SLACK_TOKEN}"
  },
  {
    label: "Bearer token",
    regex: /\b(Bearer\s+)(?!\$\{|\$[A-Z]|env:|keychain:)[A-Za-z0-9._\-+/=]{12,}\b/gi,
    replace: (_m, prefix) => `${prefix}\${AUTH_TOKEN}`
  },
  {
    label: "Credential assignment",
    regex: /\b([A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|SECRET)[A-Z0-9_]*)\s*([=:])\s*(['"]?)(?!\$\{|\$[A-Z]|env:|keychain:|<|\[REDACTED\])([^\s'",;]{6,})\3/gi,
    replace: (_m, keyName, sep, quote) => {
      const envVar = String(keyName).toUpperCase().replace(/[^A-Z0-9_]/g, "_");
      return `${keyName}${sep}${quote}\${${envVar}}${quote}`;
    }
  }
];

const EXTRA_SAVE_SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: "Password or credential assignment",
    regex: /\b[A-Za-z0-9_]*(?:password|passwd|api_key|secret_key|access_token|auth_token|client_secret)\s*[:=]\s*['"]?(?!\$\{|\$[A-Z]|env:|keychain:|<|\[REDACTED\])[^\s'",;]{6,}/i
  }
];

/**
 * Replaces raw secrets in sub-agent drafted Markdown with `.env` / keychain variable references.
 */
export function sanitizeDraftSecrets(
  text: string,
  configuredHostSecrets: string[] = []
): { sanitized: string; count: number; notes: string[] } {
  let out = text;
  let count = 0;
  const notesSet = new Set<string>();

  for (const secret of configuredHostSecrets) {
    if (secret.length >= 6 && out.includes(secret)) {
      const occurrences = out.split(secret).length - 1;
      out = out.split(secret).join("${HOST_SECRET}");
      count += occurrences;
      notesSet.add("Replaced configured host secret with ${HOST_SECRET} (.env reference)");
    }
  }

  for (const rule of DRAFT_SECRET_SANITIZER_RULES) {
    rule.regex.lastIndex = 0;
    let matched = false;
    out = out.replace(rule.regex, (...args) => {
      matched = true;
      count += 1;
      const fullMatch = String(args[0]);
      const groups = args.slice(1, -2).map((g) => (typeof g === "string" ? g : ""));
      return rule.replace(fullMatch, ...groups);
    });
    if (matched) {
      notesSet.add(`Replaced ${rule.label} with .env/keychain reference`);
    }
  }

  return {
    sanitized: out,
    count,
    notes: Array.from(notesSet)
  };
}

/**
 * Deterministic save-time secret scanner over user-edited Markdown.
 */
export function detectDraftSecretWarnings(
  text: string,
  configuredHostSecrets: string[] = []
): string[] {
  const hits = new Set<string>(detectCatalogSecretPatterns(text));

  for (const extra of EXTRA_SAVE_SECRET_PATTERNS) {
    if (extra.regex.test(text)) {
      hits.add(extra.label);
    }
  }

  for (const secret of configuredHostSecrets) {
    if (secret.length >= 6 && text.includes(secret)) {
      hits.add("Configured host secret value");
    }
  }

  return Array.from(hits);
}

/**
 * Evaluates the ~1,500–2,000-word soft budget and builds concrete split & stale-pruning
 * proposals when a draft exceeds the soft warning threshold (never silently truncating).
 */
export function evaluateDraftBudgetAndSuggestions(params: {
  kind: CatalogItemKind;
  name: string;
  description: string;
  tags: string[];
  body: string;
}): {
  wordCount: number;
  wordBudgetStatus: WordBudgetStatus;
  budgetWarning: EvolveBudgetWarning | null;
} {
  const wordCount = countWords(params.body);
  const wordBudgetStatus = evaluateWordBudget(wordCount);

  if (wordBudgetStatus === "ok") {
    return { wordCount, wordBudgetStatus, budgetWarning: null };
  }

  const baseSlug = sanitizeSlug(params.name || "module", "module");
  const normalizedBody = params.body.replace(/\r\n/g, "\n").trim();

  // 1. Build focused sub-module split suggestions by ## headings (or paragraph halves if no headings)
  const sections: Array<{ title: string; content: string }> = [];
  const headingRegex = /^##\s+(.+)$/gm;
  const matches = Array.from(normalizedBody.matchAll(headingRegex));

  if (matches.length >= 2) {
    const preamble = normalizedBody.slice(0, matches[0].index ?? 0).trim();
    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index ?? 0;
      const end = i + 1 < matches.length ? (matches[i + 1].index ?? normalizedBody.length) : normalizedBody.length;
      const title = matches[i][1].trim();
      const rawSec = normalizedBody.slice(start, end).trim();
      sections.push({
        title,
        content: i === 0 && preamble ? `${preamble}\n\n${rawSec}` : rawSec
      });
    }
  } else {
    const paragraphs = normalizedBody.split(/\n{2,}/).filter((p) => p.trim().length > 0);
    const mid = Math.max(1, Math.ceil(paragraphs.length / 2));
    sections.push({
      title: "part-1",
      content: paragraphs.slice(0, mid).join("\n\n")
    });
    if (paragraphs.length > mid) {
      sections.push({
        title: "part-2",
        content: paragraphs.slice(mid).join("\n\n")
      });
    }
  }

  // Group sections into 2+ balanced sub-modules each <= SOFT_WORD_BUDGET_WARN where possible
  const grouped: Array<{ suffix: string; title: string; body: string }> = [];
  let currentParts: string[] = [];
  let currentWords = 0;
  let currentTitle = "";

  for (const sec of sections) {
    const secWords = countWords(sec.content);
    if (currentParts.length > 0 && currentWords + secWords > SOFT_WORD_BUDGET_WARN - 100) {
      grouped.push({
        suffix: sanitizeSlug(currentTitle || `part-${grouped.length + 1}`, `part-${grouped.length + 1}`),
        title: currentTitle || `Part ${grouped.length + 1}`,
        body: currentParts.join("\n\n")
      });
      currentParts = [sec.content];
      currentWords = secWords;
      currentTitle = sec.title;
    } else {
      if (!currentTitle) currentTitle = sec.title;
      currentParts.push(sec.content);
      currentWords += secWords;
    }
  }
  if (currentParts.length > 0) {
    grouped.push({
      suffix: sanitizeSlug(currentTitle || `part-${grouped.length + 1}`, `part-${grouped.length + 1}`),
      title: currentTitle || `Part ${grouped.length + 1}`,
      body: currentParts.join("\n\n")
    });
  }

  // Ensure at least 2 sub-modules if still 1
  if (grouped.length < 2) {
    const words = normalizedBody.split(/\s+/);
    const half = Math.ceil(words.length / 2);
    grouped.length = 0;
    grouped.push(
      {
        suffix: "core",
        title: "Core Rules",
        body: words.slice(0, half).join(" ")
      },
      {
        suffix: "details",
        title: "Extended Reference",
        body: words.slice(half).join(" ")
      }
    );
  }

  const usedSlugs = new Set<string>();
  const suggestedSplit: EvolveSplitModuleDraft[] = grouped.map((g, idx) => {
    let subName = `${baseSlug}-${g.suffix}`;
    if (usedSlugs.has(subName)) {
      subName = `${baseSlug}-part-${idx + 1}`;
    }
    usedSlugs.add(subName);
    return {
      name: subName,
      slug: sanitizeSlug(subName, `sub-${idx + 1}`),
      description: `${params.description || params.name} (${g.title})`,
      tags: Array.from(new Set([...params.tags, baseSlug])),
      body: g.body,
      wordCount: countWords(g.body)
    };
  });

  // 2. Build a stale-entry pruning proposal (deduplicates repeated bullets & keeps the most recent ~65% of lines)
  const lines = normalizedBody.split("\n");
  const seenBullets = new Set<string>();
  const dedupedReversed: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      const key = trimmed.toLowerCase();
      if (seenBullets.has(key)) continue;
      seenBullets.add(key);
    }
    dedupedReversed.push(line);
  }
  const deduped = dedupedReversed.reverse();
  const keptLines: string[] = [];
  let runningWords = 0;
  const targetPrunedWords = Math.floor(SOFT_WORD_BUDGET_WARN * 0.85);
  // Keep headings + newest lines from the bottom up to targetPrunedWords
  const keptFlags = new Array<boolean>(deduped.length).fill(false);
  for (let i = deduped.length - 1; i >= 0; i--) {
    const line = deduped[i];
    const isHeading = /^#{1,3}\s+/.test(line.trim());
    const w = countWords(line);
    if (isHeading || runningWords + w <= targetPrunedWords) {
      keptFlags[i] = true;
      runningWords += w;
    }
  }
  for (let i = 0; i < deduped.length; i++) {
    if (keptFlags[i]) keptLines.push(deduped[i]);
  }
  const suggestedPrunedBody = keptLines.join("\n").trim();

  const label = params.kind === "memory" ? "Memory Module" : "Skill";
  const statusDesc =
    wordBudgetStatus === "over_budget"
      ? `exceeds the ${SOFT_WORD_BUDGET_MAX}-word soft target`
      : `is approaching the ${SOFT_WORD_BUDGET_WARN}–${SOFT_WORD_BUDGET_MAX}-word soft target`;

  return {
    wordCount,
    wordBudgetStatus,
    budgetWarning: {
      exceeded: true,
      wordCount,
      softWarnLimit: SOFT_WORD_BUDGET_WARN,
      softMaxLimit: SOFT_WORD_BUDGET_MAX,
      message: `This ${label} draft is ${wordCount} words and ${statusDesc}. Split into ${suggestedSplit.length} focused sub-modules or prune stale entries instead of truncating.`,
      suggestedSplit,
      suggestedPrunedBody
    }
  };
}
