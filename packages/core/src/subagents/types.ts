import type { Tool as PiTool } from "@earendil-works/pi-ai";
import type { TaskComplexity } from "../router/types.js";

export type SubagentStatus =
  | "routing"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface SubagentTaskSpec {
  task: string;
  role?: string;
  fork?: boolean;
  worktree?: boolean;
  isolateWorktree?: boolean;
  nodeId?: string;
  modelId?: string;
}

export interface SpawnSubagentToolArgs {
  task?: string;
  role?: string;
  fork?: boolean;
  worktree?: boolean;
  isolateWorktree?: boolean;
  nodeId?: string;
  modelId?: string;
  tasks?: SubagentTaskSpec[];
  async?: boolean;
}

export interface SubagentSummary {
  subagentId: string;
  childSessionId: string;
  parentSessionId: string;
  rootSessionId: string;
  parentToolCallId: string;
  role: string;
  task: string;
  depth: number;
  fork: boolean;
  async: boolean;
  worktree: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  nodeId: string;
  nodeName: string;
  modelId: string;
  complexity?: TaskComplexity | null;
  status: SubagentStatus;
  summary?: string;
  error?: string;
  startedAt: number;
  completedAt?: number;
}

export const DEFAULT_MAX_SUBAGENT_DEPTH = 1;
export const HARD_CAP_MAX_SUBAGENT_DEPTH = 2;
export const MAX_CONCISE_SUMMARY_CHARS = 1000;

export function normalizeMaxSubagentDepth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAX_SUBAGENT_DEPTH;
  }
  const rounded = Math.round(value);
  if (rounded < 1) return 1;
  if (rounded > HARD_CAP_MAX_SUBAGENT_DEPTH) return HARD_CAP_MAX_SUBAGENT_DEPTH;
  return rounded;
}

export function getSpawnSubagentToolDefinition(): PiTool {
  return {
    name: "spawn_subagent",
    description:
      "Delegate an independent subtask or a parallel batch of subtasks across the Hardware Node fleet. Defaults to fresh-context sessions routed by the JEV Router with Wait-for-Batch coordination, returning only concise summaries to keep your context window lean.",
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Clear task instructions for a single sub-agent worker."
        },
        role: {
          type: "string",
          description: "Short role title for the sub-agent (e.g., 'Log Summarizer', 'Test Verifier')."
        },
        fork: {
          type: "boolean",
          description:
            "Optional (default false). Set true only when the sub-agent requires full parent conversation context."
        },
        worktree: {
          type: "boolean",
          description:
            "Optional (default false). Set true inside a Git Workspace to isolate parallel file mutations in a dedicated Git worktree."
        },
        nodeId: {
          type: "string",
          description: "Optional Hardware Node ID pin; omit to let the JEV Router place the worker."
        },
        modelId: {
          type: "string",
          description: "Optional loaded model ID pin on the target Hardware Node."
        },
        tasks: {
          type: "array",
          description: "Optional list of parallel subtasks to execute concurrently as a slot-bounded batch.",
          items: {
            type: "object",
            properties: {
              task: { type: "string", description: "Subtask instructions." },
              role: { type: "string", description: "Short worker role title." },
              fork: { type: "boolean", description: "Copy parent visible conversation history." },
              worktree: { type: "boolean", description: "Run inside an isolated Git worktree." },
              nodeId: { type: "string", description: "Optional target Hardware Node ID." },
              modelId: { type: "string", description: "Optional target loaded model ID." }
            },
            required: ["task"],
            additionalProperties: false
          }
        },
        async: {
          type: "boolean",
          description:
            "Optional (default false = Wait-for-Batch). Set true to run in the background without blocking the active turn."
        }
      },
      additionalProperties: false
    }
  };
}
