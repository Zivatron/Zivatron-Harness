import type {
  CatalogItem,
  CatalogItemKind,
  CatalogScope,
  CatalogSnapshot
} from "../catalog/catalog-loader.js";
import type { WordBudgetStatus } from "../catalog/frontmatter.js";

export type EvolveCaptureKind = CatalogItemKind; // "memory" | "skill"
export type EvolveDraftStatus = "drafting" | "ready" | "error" | "saved" | "cancelled";
export type EvolveSkillName =
  | "ZivatronMemoryWriter"
  | "ZivatronSkillWriter"
  | "memory-writer"
  | "skill-polisher";
export type EvolveSuggestionSource = "jev_router" | "heuristic";
export type EvolveEvolutionAction = "create" | "update" | "split" | "prune";

export interface EvolveSplitModuleDraft {
  name: string;
  slug: string;
  description: string;
  tags: string[];
  body: string;
  wordCount: number;
}

export interface EvolveBudgetWarning {
  exceeded: boolean;
  wordCount: number;
  softWarnLimit: number;
  softMaxLimit: number;
  message: string;
  suggestedSplit: EvolveSplitModuleDraft[];
  suggestedPrunedBody: string;
}

export interface EvolveDraftItem {
  id: string;
  sessionId: string;
  workspaceId: string;
  childSessionId?: string | null;
  sourceEventId?: string | null;
  suggestionId?: string | null;
  kind: EvolveCaptureKind;
  skillUsed: EvolveSkillName;
  status: EvolveDraftStatus;
  nodeId: string;
  modelId: string;
  scope: CatalogScope;
  action: "create" | "update";
  name: string;
  slug: string;
  description: string;
  tags: string[];
  body: string;
  existingRaw: string | null;
  proposedRaw: string;
  unifiedDiff: string;
  wordCount: number;
  wordBudgetStatus: WordBudgetStatus;
  budgetWarning?: EvolveBudgetWarning | null;
  sanitizedSecretCount: number;
  sanitizedSecretNotes: string[];
  secretWarningMatches: string[];
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface EvolveSuggestion {
  id: string;
  sessionId: string;
  sessionTitle: string;
  workspaceId: string;
  turnEventId?: string | null;
  suggestedKind: EvolveCaptureKind;
  reason: string;
  source: EvolveSuggestionSource;
  dismissed: boolean;
  capturedAt?: number | null;
  createdAt: number;
}

export interface CatalogEvolutionRecord {
  id: string;
  sessionId: string | null;
  workspaceId: string | null;
  kind: CatalogItemKind;
  name: string;
  slug: string;
  scope: CatalogScope;
  action: EvolveEvolutionAction;
  filePath: string;
  wordCount: number;
  summary: string;
  createdAt: number;
}

export interface EvolveStateSnapshot {
  suggestions: EvolveSuggestion[];
  activeDrafts: EvolveDraftItem[];
  evolutions: CatalogEvolutionRecord[];
}

export interface StartEvolveCaptureInput {
  sessionId: string;
  kind: EvolveCaptureKind;
  scope?: CatalogScope;
  sourceEventId?: string;
  targetName?: string;
  suggestionId?: string;
  hint?: string;
}

export interface PreviewEvolveDraftInput {
  draftId: string;
  scope: CatalogScope;
  kind?: EvolveCaptureKind;
  name: string;
  description: string;
  tags?: string[];
  body: string;
}

export interface SaveEvolveDraftInput {
  draftId: string;
  scope: CatalogScope;
  kind?: EvolveCaptureKind;
  name: string;
  description: string;
  tags?: string[];
  body: string;
  confirmSecretWarning?: boolean;
  splitModules?: Array<{
    name: string;
    description: string;
    tags?: string[];
    body: string;
  }>;
  actionOverride?: EvolveEvolutionAction;
}

export interface SaveEvolveDraftResult {
  draft: EvolveDraftItem;
  savedItems: CatalogItem[];
  catalog: CatalogSnapshot;
  evolutions: CatalogEvolutionRecord[];
  suggestions: EvolveSuggestion[];
}
