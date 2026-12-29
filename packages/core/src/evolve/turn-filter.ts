import type { SessionEventRecord } from "../types.js";
import type { EvolveCaptureKind } from "./types.js";

/**
 * Mechanically strips raw `<think>`, `<thinking>`, `<reasoning>`, and `<thought>`
 * reasoning traces so they never reach the post-turn Evolve watcher or Evolve drafts.
 */
export function stripReasoningTraces(text: string): string {
  if (!text) return "";
  let cleaned = text.replace(
    /<(think|thinking|reasoning|thought)\b[^>]*>[\s\S]*?<\/\1>/gi,
    ""
  );
  // Also strip unclosed trailing <think> blocks if a model stopped mid-thought
  cleaned = cleaned.replace(/<(think|thinking|reasoning|thought)\b[^>]*>[\s\S]*$/gi, "");
  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}

export interface ToolTransitionSummary {
  toolName: string;
  hadError: boolean;
  recovered: boolean;
  errorPreview?: string;
  recoveryPreview?: string;
}

export interface FilteredTurnSummary {
  userInputs: string[];
  toolTransitions: ToolTransitionSummary[];
  finalAssistantOutput: string;
  steerCount: number;
  errorRecoveryCount: number;
  compactPromptText: string;
}

function truncateLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, maxChars - 1)}…`;
}

/**
 * Non-blocking mechanical filter over a completed turn's events.
 * Extracts only user inputs/steers, tool calls with error->recovery transitions,
 * and the final assistant output with raw reasoning traces stripped.
 */
export function extractFilteredTurnSummary(
  turnEvents: SessionEventRecord[]
): FilteredTurnSummary {
  const userInputs: string[] = [];
  const toolHistory = new Map<
    string,
    { hadError: boolean; recovered: boolean; errorPreview?: string; recoveryPreview?: string }
  >();
  let finalAssistantOutput = "";

  for (const ev of turnEvents) {
    if (ev.kind === "compaction" || Boolean(ev.loadoutAppend)) {
      continue;
    }
    if (ev.role === "user" && !ev.userVisible) {
      continue;
    }
    if (ev.role === "user" && ev.kind === "message") {
      const cleaned = stripReasoningTraces(ev.text);
      if (cleaned) userInputs.push(cleaned);
    } else if (ev.role === "tool" && ev.kind === "tool_result") {
      const toolName = ev.toolName || "tool";
      const prev = toolHistory.get(toolName) ?? { hadError: false, recovered: false };
      const preview = truncateLine(stripReasoningTraces(ev.text), 180);
      if (ev.isError) {
        prev.hadError = true;
        prev.errorPreview = preview;
      } else if (prev.hadError) {
        prev.recovered = true;
        prev.recoveryPreview = preview;
      }
      toolHistory.set(toolName, prev);
    } else if (ev.role === "assistant" && ev.kind === "message") {
      const cleaned = stripReasoningTraces(ev.text);
      if (cleaned) {
        finalAssistantOutput = cleaned;
      }
    }
  }

  const toolTransitions: ToolTransitionSummary[] = [];
  let errorRecoveryCount = 0;
  for (const [toolName, info] of toolHistory.entries()) {
    if (info.hadError && info.recovered) {
      errorRecoveryCount += 1;
    }
    toolTransitions.push({
      toolName,
      hadError: info.hadError,
      recovered: info.recovered,
      ...(info.errorPreview ? { errorPreview: info.errorPreview } : {}),
      ...(info.recoveryPreview ? { recoveryPreview: info.recoveryPreview } : {})
    });
  }

  const steerCount = Math.max(0, userInputs.length - 1);

  const parts: string[] = [];
  if (userInputs.length > 0) {
    parts.push(
      `User inputs/steers (${userInputs.length}):\n${userInputs
        .map((u, idx) => `${idx + 1}. ${truncateLine(u, 320)}`)
        .join("\n")}`
    );
  }
  if (toolTransitions.length > 0) {
    parts.push(
      `Tool outcomes:\n${toolTransitions
        .map((t) => {
          if (t.hadError && t.recovered) {
            return `- ${t.toolName}: ERROR -> RECOVERED (err: "${t.errorPreview ?? ""}", fix: "${t.recoveryPreview ?? ""}")`;
          }
          if (t.hadError) {
            return `- ${t.toolName}: ERROR ("${t.errorPreview ?? ""}")`;
          }
          return `- ${t.toolName}: ok`;
        })
        .join("\n")}`
    );
  }
  if (finalAssistantOutput) {
    parts.push(`Final assistant output:\n${truncateLine(finalAssistantOutput, 600)}`);
  }

  return {
    userInputs,
    toolTransitions,
    finalAssistantOutput,
    steerCount,
    errorRecoveryCount,
    compactPromptText: parts.join("\n\n")
  };
}

const EXPLICIT_LESSON_REGEX =
  /\b(always remember|from now on|our rule is|never forget|next time always|standard operating procedure|sop\b|business rule)\b/i;

/**
 * Zero-cost local session heuristic fallback when the JEV Router is cold (`on_demand`),
 * cloud-only, offline, or when the post-turn LLM watcher is disabled in Settings.
 */
export function evaluateColdRouterHeuristic(
  summary: FilteredTurnSummary
): { shouldEvolve: boolean; kind: EvolveCaptureKind; reason: string } | null {
  const recovered = summary.toolTransitions.find((t) => t.hadError && t.recovered);
  if (recovered) {
    return {
      shouldEvolve: true,
      kind: "skill",
      reason: `Recovered from ${recovered.toolName} error — save the verified fix as a Skill or Memory.`
    };
  }

  if (summary.steerCount >= 1) {
    return {
      shouldEvolve: true,
      kind: "memory",
      reason: `User steered this turn (${summary.steerCount} course-correction${summary.steerCount === 1 ? "" : "s"}) — save as a durable Memory rule.`
    };
  }

  const combinedUser = summary.userInputs.join(" ");
  if (EXPLICIT_LESSON_REGEX.test(combinedUser)) {
    return {
      shouldEvolve: true,
      kind: "memory",
      reason: "Explicit durable rule or preference mentioned — save to Memory."
    };
  }

  return null;
}
