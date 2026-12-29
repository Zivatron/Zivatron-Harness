import path from "node:path";
import type { Tool } from "@earendil-works/pi-ai";
import { loadCatalog, type CatalogItem } from "./catalog-loader.js";

const EXPLICIT_TRANSCRIPT_SEARCH_PATTERN =
  /\b(?:search|find|recall|look\s*up|check|remember|retrieve|dig\s*up)\b[^\n]{0,60}\b(?:past|previous|earlier|old|prior|history|transcript|transcripts|session|sessions|chat|chats|conversation|conversations|discussion|discussions)\b|\b(?:past|previous|earlier|old|prior)\s+(?:session|sessions|chat|chats|conversation|conversations|transcript|transcripts|discussion|discussions|history)\b|\bmemory_search\b/i;

export function isExplicitTranscriptSearchRequest(promptText: string): boolean {
  return EXPLICIT_TRANSCRIPT_SEARCH_PATTERN.test(promptText);
}

export interface CatalogToolResult {
  text: string;
  isError: boolean;
  matchedItem?: CatalogItem;
}

export function findCatalogItemByNameOrSlug(
  pool: CatalogItem[],
  requested: string
): CatalogItem | undefined {
  const needle = requested.trim();
  if (!needle) return undefined;
  return (
    pool.find((item) => item.name === needle || item.slug === needle) ??
    pool.find(
      (item) =>
        item.name.toLowerCase() === needle.toLowerCase() ||
        item.slug.toLowerCase() === needle.toLowerCase()
    )
  );
}

export interface CatalogToolContext {
  homeDir: string;
  workspacePath: string;
  workspaceId: string;
  searchTranscripts?: (params: {
    query: string;
    workspaceId?: string;
    limit?: number;
  }) => Array<{
    sessionId: string;
    sessionTitle: string;
    workspaceId: string;
    role: string;
    snippet: string;
    createdAt: number;
  }>;
}

export function getCatalogToolDefinitions(includeMemorySearch = false): Tool[] {
  const tools: Tool[] = [
    {
      name: "load_skill",
      description:
        "Load the full instructions of a Skill by exact name from the Available Catalog Index. Appends the Skill body via tool result without modifying the cached system prompt.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Exact name of the Skill to load"
          }
        },
        required: ["name"],
        additionalProperties: false
      } as Tool["parameters"]
    },
    {
      name: "load_memory",
      description:
        "Load the full content of a Memory Module by exact name from the Available Catalog Index. Appends the Memory Module body via tool result without modifying the cached system prompt.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Exact name of the Memory Module to load"
          }
        },
        required: ["name"],
        additionalProperties: false
      } as Tool["parameters"]
    }
  ];

  if (includeMemorySearch) {
    tools.push({
      name: "memory_search",
      description:
        "Search past session transcripts using local SQLite FTS5. ONLY invoke this tool when the user explicitly asks to search, recall, or look up a past conversation or transcript. NEVER call this automatically as a fallback on normal prompts.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search keywords or phrase for FTS5 transcript search"
          },
          workspaceId: {
            type: "string",
            description: "Optional Workspace ID to restrict search results"
          },
          limit: {
            type: "number",
            description: "Maximum number of matching snippets to return (default 10)"
          }
        },
        required: ["query"],
        additionalProperties: false
      } as Tool["parameters"]
    });
  }

  return tools;
}

function formatLoadedItem(item: CatalogItem): string {
  const headerLines = [
    `# Loaded ${item.kind === "skill" ? "Skill" : "Memory Module"}: ${item.name}`,
    `Scope: ${item.scope}${item.overridesGlobal ? " (overrides global)" : ""}`
  ];
  if (item.kind === "skill") {
    headerLines.push(`Directory: ${path.dirname(item.filePath)}`);
  }
  if (item.description) {
    headerLines.push(`Description: ${item.description}`);
  }
  if (item.tags.length > 0) {
    headerLines.push(`Tags: ${item.tags.join(", ")}`);
  }
  if (item.scripts && item.scripts.length > 0) {
    headerLines.push(`Scripts: ${item.scripts.join(", ")}`);
  }
  if (item.references && item.references.length > 0) {
    headerLines.push(`References: ${item.references.join(", ")}`);
  }
  return `${headerLines.join("\n")}\n\n${item.body}`;
}

export function executeCatalogTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: CatalogToolContext
): CatalogToolResult {
  if (toolName === "load_skill" || toolName === "load_memory") {
    const requestedName = String(args.name ?? "").trim();
    if (!requestedName) {
      return {
        text: `Error: ${toolName} requires a non-empty 'name' argument.`,
        isError: true
      };
    }

    const catalog = loadCatalog(ctx.homeDir, ctx.workspacePath, ctx.workspaceId);
    const pool = toolName === "load_skill" ? catalog.skills : catalog.memories;
    const match = findCatalogItemByNameOrSlug(pool, requestedName);
    if (!match) {
      const available = pool.map((i) => i.name).join(", ") || "(none)";
      return {
        text: `${toolName === "load_skill" ? "Skill" : "Memory Module"} '${requestedName}' not found. Available: ${available}`,
        isError: true
      };
    }
    return {
      text: formatLoadedItem(match),
      isError: false,
      matchedItem: match
    };
  }

  if (toolName === "memory_search") {
    const query = String(args.query ?? "").trim();
    if (!query) {
      return {
        text: "Error: memory_search requires a non-empty 'query' argument.",
        isError: true
      };
    }
    if (!ctx.searchTranscripts) {
      return {
        text: "Error: FTS5 transcript search is not initialized.",
        isError: true
      };
    }
    const workspaceId =
      typeof args.workspaceId === "string" && args.workspaceId.trim()
        ? args.workspaceId.trim()
        : undefined;
    const limit =
      typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
        ? Math.min(50, Math.floor(args.limit))
        : 10;

    const hits = ctx.searchTranscripts({ query, workspaceId, limit });
    if (hits.length === 0) {
      return {
        text: `No past session transcripts matched query: "${query}".`,
        isError: false
      };
    }

    const formatted = hits
      .map(
        (h, i) =>
          `${i + 1}. [${h.sessionTitle}] (session: ${h.sessionId}, workspace: ${h.workspaceId}, role: ${h.role})\n   ${h.snippet}`
      )
      .join("\n\n");
    return {
      text: `Found ${hits.length} matching past transcript snippet(s):\n\n${formatted}`,
      isError: false
    };
  }

  return {
    text: `Unknown tool: ${toolName}`,
    isError: true
  };
}
