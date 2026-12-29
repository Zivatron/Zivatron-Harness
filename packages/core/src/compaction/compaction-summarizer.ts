import { stripReasoningTraces } from "../evolve/turn-filter.js";
import { callOpenAiCompatibleChatCompletion } from "../fleet/http-completion.js";
import type { FetchAdapter, FleetTelemetrySnapshot } from "../fleet/types.js";
import {
  TurnInterruptedError,
  type AgentHostConfig,
  type HardwareNodeConfig,
  type SessionEventRecord,
  type WorkspaceSummary
} from "../types.js";
import { extractFileLedgersFromEvents, formatFileLedgersXml } from "./file-ledger.js";
import type { CompactionStrategy, CompactionSummaryDraft } from "./types.js";

const TIER_RANK: Record<HardwareNodeConfig["tier"], number> = {
  small: 0,
  medium: 1,
  large: 2
};

function toStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => x.trim());
}

export interface ParsedModelCompactionOutput {
  summary: string;
  keepSkills: string[];
  dropSkills: string[];
  keepMemories: string[];
  dropMemories: string[];
}

export function parseModelCompactionOutput(rawText: string): ParsedModelCompactionOutput | null {
  const cleaned = stripReasoningTraces(rawText);
  if (!cleaned) return null;

  // Try structured JSON (either direct or fenced)
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const jsonCandidate = (fenced ? fenced[1] : cleaned).trim();
  const firstBrace = jsonCandidate.indexOf("{");
  const lastBrace = jsonCandidate.lastIndexOf("}");

  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const obj = JSON.parse(
        jsonCandidate.slice(firstBrace, lastBrace + 1)
      ) as Record<string, unknown>;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const summaryField =
          typeof obj.summary === "string" && obj.summary.trim()
            ? obj.summary.trim()
            : typeof obj.compactionSummary === "string" && obj.compactionSummary.trim()
              ? obj.compactionSummary.trim()
              : null;

        if (summaryField) {
          const skillsObj =
            obj.skills && typeof obj.skills === "object" && !Array.isArray(obj.skills)
              ? (obj.skills as Record<string, unknown>)
              : null;
          const memoriesObj =
            obj.memories && typeof obj.memories === "object" && !Array.isArray(obj.memories)
              ? (obj.memories as Record<string, unknown>)
              : null;

          const flatKeep = toStringArray(obj.keep);
          const flatDrop = toStringArray(obj.drop);

          return {
            summary: summaryField,
            keepSkills: [
              ...toStringArray(skillsObj?.keep),
              ...toStringArray(obj.keepSkills),
              ...flatKeep
            ],
            dropSkills: [
              ...toStringArray(skillsObj?.drop),
              ...toStringArray(obj.dropSkills),
              ...flatDrop
            ],
            keepMemories: [
              ...toStringArray(memoriesObj?.keep),
              ...toStringArray(obj.keepMemories),
              ...flatKeep
            ],
            dropMemories: [
              ...toStringArray(memoriesObj?.drop),
              ...toStringArray(obj.dropMemories),
              ...flatDrop
            ]
          };
        }
      }
    } catch {
      // Fall through to prose summary acceptance
    }
  }

  return {
    summary: cleaned,
    keepSkills: [],
    dropSkills: [],
    keepMemories: [],
    dropMemories: []
  };
}

export function buildDeterministicStaticSummary(params: {
  prefixEvents: SessionEventRecord[];
}): string {
  const userGoals: string[] = [];
  const assistantMilestones: string[] = [];
  const toolActions: string[] = [];

  for (const ev of params.prefixEvents) {
    if (ev.kind === "compaction" && ev.compaction?.summary) {
      assistantMilestones.push(`Prior summary: ${ev.compaction.summary.slice(0, 320)}`);
      continue;
    }
    if (ev.role === "user" && ev.kind === "message" && ev.userVisible && ev.text.trim()) {
      const snippet = ev.text.trim().replace(/\s+/g, " ").slice(0, 220);
      userGoals.push(`- ${snippet}`);
    } else if (
      ev.role === "assistant" &&
      ev.kind === "message" &&
      ev.userVisible &&
      ev.text.trim()
    ) {
      const snippet = ev.text.trim().replace(/\s+/g, " ").slice(0, 240);
      assistantMilestones.push(`- ${snippet}`);
    } else if (ev.kind === "tool_call" && Array.isArray(ev.toolCalls)) {
      for (const tc of ev.toolCalls) {
        const argHint =
          typeof tc.arguments?.path === "string"
            ? ` (${tc.arguments.path})`
            : typeof tc.arguments?.command === "string"
              ? ` (${tc.arguments.command.slice(0, 80)})`
              : "";
        toolActions.push(`- ${tc.name}${argHint}`);
      }
    }
  }

  const lines: string[] = [
    "## Deterministic Static Summary (Frozen Prefix)",
    "### User Goals & Requests",
    ...(userGoals.length > 0 ? userGoals.slice(-8) : ["- (no user prompts in compacted slice)"]),
    "",
    "### Key Progress & Assistant Outcomes",
    ...(assistantMilestones.length > 0
      ? assistantMilestones.slice(-8)
      : ["- (no assistant responses in compacted slice)"])
  ];

  if (toolActions.length > 0) {
    lines.push("", "### Executed Tool Actions", ...toolActions.slice(-12));
  }

  return lines.join("\n");
}

function isLocalNodeEligibleWithLoadedModel(
  node: HardwareNodeConfig,
  telemetry?: FleetTelemetrySnapshot
): boolean {
  if (node.isCloud || !node.capabilities.includes("llm")) return false;
  const live = telemetry?.nodes.find((t) => t.nodeId === node.id);
  if (live && (live.status === "offline" || live.status === "locked")) {
    return false;
  }
  if (live && live.lastPolledAt !== null) {
    // Strictly trust live polled VRAM residency for local nodes (never fall back to unloaded defaultModel!)
    return live.loadedModels.length > 0;
  }
  const models = live && live.loadedModels.length > 0 ? live.loadedModels : node.loadedModels;
  return Boolean(models.length > 0 || node.defaultModel);
}

export function selectSmallerLocalCompactionNode(params: {
  nodes: HardwareNodeConfig[];
  activeNode: HardwareNodeConfig;
  config: AgentHostConfig;
  telemetry?: FleetTelemetrySnapshot;
}): HardwareNodeConfig | null {
  const localLlmNodes = params.nodes.filter((n) =>
    isLocalNodeEligibleWithLoadedModel(n, params.telemetry)
  );
  if (localLlmNodes.length === 0) return null;

  const activeRank = params.activeNode.isCloud
    ? 3
    : TIER_RANK[params.activeNode.tier];

  // Prefer selectable primary local worker nodes strictly smaller than active node (lightest first: small -> medium)
  const smallerPrimary = localLlmNodes
    .filter(
      (n) =>
        n.selectableAsPrimary !== false &&
        n.id !== params.activeNode.id &&
        TIER_RANK[n.tier] < activeRank
    )
    .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]);

  if (smallerPrimary.length > 0) {
    return smallerPrimary[0];
  }

  // Next: another local selectable primary node of equal/small tier (distinct from active node)
  const distinctPrimary = localLlmNodes
    .filter(
      (n) =>
        n.selectableAsPrimary !== false &&
        n.id !== params.activeNode.id &&
        TIER_RANK[n.tier] <= activeRank
    )
    .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]);

  if (distinctPrimary.length > 0) {
    return distinctPrimary[0];
  }

  // Next: non-router local small sidecar if distinct from jevRouterNodeId
  const auxSmall = localLlmNodes
    .filter(
      (n) =>
        n.id !== params.activeNode.id &&
        n.id !== params.config.jevRouterNodeId &&
        TIER_RANK[n.tier] < activeRank
    )
    .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]);

  return auxSmall[0] ?? null;
}

function formatTranscriptForCompactionSubagent(events: SessionEventRecord[]): string {
  const lines: string[] = [];
  for (const ev of events) {
    if (ev.kind === "compaction") {
      lines.push(`[PRIOR COMPACTION SUMMARY]\n${ev.text}`);
      continue;
    }
    if (ev.kind === "tool_call" && Array.isArray(ev.toolCalls)) {
      const calls = ev.toolCalls
        .map((tc) => `${tc.name}(${JSON.stringify(tc.arguments ?? {}).slice(0, 220)})`)
        .join(", ");
      lines.push(`[ASSISTANT TOOL CALL] ${calls}`);
      continue;
    }
    if (ev.kind === "tool_result") {
      const status = ev.isError ? "ERROR" : "OK";
      lines.push(
        `[TOOL RESULT ${ev.toolName ?? "tool"} · ${status}] ${ev.text.slice(0, 500)}`
      );
      continue;
    }
    lines.push(`[${ev.role.toUpperCase()}] ${ev.text}`);
  }
  return lines.join("\n\n");
}

function buildOpenAiMessagesFromPrefix(
  systemPrompt: string,
  prefixEvents: SessionEventRecord[],
  compactionInstruction: string
): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (systemPrompt.trim()) {
    messages.push({ role: "system", content: systemPrompt });
  }
  for (const ev of prefixEvents) {
    if (ev.role === "assistant" && ev.kind === "tool_call" && Array.isArray(ev.toolCalls)) {
      messages.push({
        role: "assistant",
        content: ev.text || "",
        tool_calls: ev.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments ?? {})
          }
        }))
      });
    } else if (ev.role === "tool" && ev.kind === "tool_result") {
      messages.push({
        role: "tool",
        tool_call_id: ev.toolCallId ?? ev.id,
        content: ev.text
      });
    } else if (ev.role === "assistant") {
      messages.push({
        role: "assistant",
        content: ev.text
      });
    } else {
      messages.push({
        role: "user",
        content: ev.text
      });
    }
  }
  messages.push({
    role: "user",
    content: compactionInstruction
  });
  return messages;
}

function buildCompactionPromptInstructions(params: {
  activeSkills: string[];
  droppingSkills: string[];
  activeMemories: string[];
  droppingMemories: string[];
  customInstructions?: string;
}): string {
  const lines = [
    "Summarize the conversation prefix above into a concise, high-signal structured checkpoint so work can continue seamlessly.",
    params.customInstructions
      ? `Additional user focus: ${params.customInstructions}`
      : "",
    `Currently loaded Skills: ${params.activeSkills.join(", ") || "(none)"} (queued dropping: ${params.droppingSkills.join(", ") || "(none)"})`,
    `Currently loaded Memory Modules: ${params.activeMemories.join(", ") || "(none)"} (queued dropping: ${params.droppingMemories.join(", ") || "(none)"})`,
    "Respond with JSON:",
    '{ "summary": "## Goal\\n...\\n## Progress & Decisions\\n...\\n## Next Steps\\n...", "skills": { "keep": [...], "drop": [...] }, "memories": { "keep": [...], "drop": [...] } }'
  ].filter(Boolean);
  return lines.join("\n");
}

function redactEventForOutbound(
  ev: SessionEventRecord,
  redact: (text: string) => string
): SessionEventRecord {
  return {
    ...ev,
    text: redact(ev.text),
    ...(Array.isArray(ev.toolCalls)
      ? {
          toolCalls: ev.toolCalls.map((tc) => ({
            ...tc,
            arguments: JSON.parse(redact(JSON.stringify(tc.arguments ?? {}))) as Record<
              string,
              unknown
            >
          }))
        }
      : {})
  };
}

export interface ExecuteCompactionLadderInput {
  parentSessionId: string;
  workspace: WorkspaceSummary;
  workspacePath: string;
  config: AgentHostConfig;
  nodes: HardwareNodeConfig[];
  telemetry?: FleetTelemetrySnapshot;
  activeNode: HardwareNodeConfig;
  activeModelId: string;
  systemPrompt: string;
  prefixEvents: SessionEventRecord[];
  activeSkills: string[];
  droppingSkills: string[];
  activeMemories: string[];
  droppingMemories: string[];
  customInstructions?: string;
  signal?: AbortSignal;
  fetchImpl?: FetchAdapter;
  redact: (text: string) => string;
  selectResidentModel: (node: HardwareNodeConfig, nodes: HardwareNodeConfig[]) => string;
  acquireNodeSlot: (nodeId: string, signal?: AbortSignal) => Promise<() => void>;
  confirmCloudAccess?: (params: {
    sessionId: string;
    workspace: WorkspaceSummary;
    config: AgentHostConfig;
    node: HardwareNodeConfig;
    modelId: string;
    signal?: AbortSignal;
  }) => Promise<"approved" | "denied" | "interrupted">;
  runInBandProviderCompaction?: (params: {
    sessionId: string;
    node: HardwareNodeConfig;
    modelId: string;
    systemPrompt: string;
    prefixEvents: SessionEventRecord[];
    compactionInstruction: string;
    signal?: AbortSignal;
  }) => Promise<string>;
  recordCompactionChildSession?: (params: {
    parentSessionId: string;
    workspaceId: string;
    nodeId: string;
    modelId: string;
    promptText: string;
    responseText: string;
  }) => string;
}

export async function executeCompactionLadder(
  input: ExecuteCompactionLadderInput
): Promise<CompactionSummaryDraft> {
  const fetchFn: FetchAdapter = input.fetchImpl ?? ((url, init) => fetch(url, init));
  const ledgers = extractFileLedgersFromEvents(input.prefixEvents, input.workspacePath);
  const safePrefixEvents = input.prefixEvents.map((ev) =>
    redactEventForOutbound(ev, input.redact)
  );
  const safeInstructions = input.redact(
    buildCompactionPromptInstructions({
      activeSkills: input.activeSkills,
      droppingSkills: input.droppingSkills,
      activeMemories: input.activeMemories,
      droppingMemories: input.droppingMemories,
      customInstructions: input.customInstructions
        ? input.redact(input.customInstructions)
        : undefined
    })
  );
  const safeSystemPrompt = input.redact(input.systemPrompt);

  // Step 1: Compaction Sub-Agent on smaller local Hardware Node (unless preferInBandCompaction is enabled)
  if (!input.config.preferInBandCompaction) {
    const smallerLocalNode = selectSmallerLocalCompactionNode({
      nodes: input.nodes,
      activeNode: input.activeNode,
      config: input.config,
      telemetry: input.telemetry
    });

    if (smallerLocalNode && !smallerLocalNode.isCloud) {
      const subModelId = input.selectResidentModel(smallerLocalNode, input.nodes);
      if (subModelId) {
        let releaseSlot: (() => void) | null = null;
        try {
          releaseSlot = await input.acquireNodeSlot(smallerLocalNode.id, input.signal);
          const transcript = formatTranscriptForCompactionSubagent(safePrefixEvents);
          const subPrompt = input.redact(`${transcript}\n\n---\n\n${safeInstructions}`);
          const subSystemContent = input.redact(
            "You are Zivatron's Compaction Sub-Agent. Summarize the frozen conversation prefix accurately and decide which loaded Skills and Memory Modules to keep or drop."
          );
          const rawResponse = await callOpenAiCompatibleChatCompletion({
            node: smallerLocalNode,
            modelId: subModelId,
            messages: [
              {
                role: "system",
                content: subSystemContent
              },
              {
                role: "user",
                content: subPrompt
              }
            ],
            temperature: 0.1,
            fetchImpl: fetchFn,
            signal: input.signal
          });
          const parsed = parseModelCompactionOutput(rawResponse);
          if (parsed && parsed.summary.trim().length > 0) {
            const childSessionId = input.recordCompactionChildSession?.({
              parentSessionId: input.parentSessionId,
              workspaceId: input.workspace.id,
              nodeId: smallerLocalNode.id,
              modelId: subModelId,
              promptText: subPrompt,
              responseText: input.redact(rawResponse)
            });
            return {
              strategy: "compaction_subagent",
              compactionNodeId: smallerLocalNode.id,
              compactionModelId: subModelId,
              workerNodeId: smallerLocalNode.id,
              workerNodeName: smallerLocalNode.name,
              workerModelId: subModelId,
              ...(childSessionId ? { compactionChildSessionId: childSessionId } : {}),
              rawSummary: input.redact(parsed.summary),
              readFiles: ledgers.readFiles,
              modifiedFiles: ledgers.modifiedFiles,
              explicitKeepSkills: parsed.keepSkills,
              explicitDropSkills: parsed.dropSkills,
              explicitKeepMemories: parsed.keepMemories,
              explicitDropMemories: parsed.dropMemories
            };
          }
        } catch (err) {
          if (input.signal?.aborted) {
            throw err;
          }
          // Fall through to Step 2: Active Model (in-band)
        } finally {
          releaseSlot?.();
        }
      }
    }
  }

  // Step 2: Active Model (in-band warm-cache compaction)
  // Hard-block cloud active model if workspace is Local-Only, and enforce confirmCloudAccess on cloud activeNode!
  const activeLive = input.telemetry?.nodes.find((t) => t.nodeId === input.activeNode.id);
  const activeIsOfflineOrUnloaded = Boolean(
    activeLive &&
      (activeLive.status === "offline" ||
        activeLive.status === "locked" ||
        (!input.activeNode.isCloud &&
          activeLive.lastPolledAt !== null &&
          activeLive.loadedModels.length === 0))
  );
  const canUseActiveModelInBand =
    !(input.workspace.localOnly && input.activeNode.isCloud) && !activeIsOfflineOrUnloaded;

  if (canUseActiveModelInBand && input.activeModelId) {
    let cloudApproved = true;
    if (input.activeNode.isCloud && input.confirmCloudAccess) {
      const gate = await input.confirmCloudAccess({
        sessionId: input.parentSessionId,
        workspace: input.workspace,
        config: input.config,
        node: input.activeNode,
        modelId: input.activeModelId,
        signal: input.signal
      });
      if (gate === "interrupted" && input.signal?.aborted) {
        throw new TurnInterruptedError();
      }
      cloudApproved = gate === "approved";
    }

    if (cloudApproved) {
      let releaseActiveSlot: (() => void) | null = null;
      try {
        releaseActiveSlot = await input.acquireNodeSlot(input.activeNode.id, input.signal);
        const rawInBand = input.runInBandProviderCompaction
          ? await input.runInBandProviderCompaction({
              sessionId: input.parentSessionId,
              node: input.activeNode,
              modelId: input.activeModelId,
              systemPrompt: safeSystemPrompt,
              prefixEvents: safePrefixEvents,
              compactionInstruction: safeInstructions,
              signal: input.signal
            })
          : await callOpenAiCompatibleChatCompletion({
              node: input.activeNode,
              modelId: input.activeModelId,
              messages: buildOpenAiMessagesFromPrefix(
                safeSystemPrompt,
                safePrefixEvents,
                safeInstructions
              ),
              temperature: 0.1,
              fetchImpl: fetchFn,
              signal: input.signal
            });
        const parsedInBand = parseModelCompactionOutput(rawInBand);
        if (parsedInBand && parsedInBand.summary.trim().length > 0) {
          return {
            strategy: "active_model_in_band",
            compactionNodeId: input.activeNode.id,
            compactionModelId: input.activeModelId,
            workerNodeId: input.activeNode.id,
            workerNodeName: input.activeNode.name,
            workerModelId: input.activeModelId,
            rawSummary: input.redact(parsedInBand.summary),
            readFiles: ledgers.readFiles,
            modifiedFiles: ledgers.modifiedFiles,
            explicitKeepSkills: parsedInBand.keepSkills,
            explicitDropSkills: parsedInBand.dropSkills,
            explicitKeepMemories: parsedInBand.keepMemories,
            explicitDropMemories: parsedInBand.dropMemories
          };
        }
      } catch (err) {
        if (input.signal?.aborted) {
          throw err;
        }
        // Fall through to Step 3: Deterministic Static Summary
      } finally {
        releaseActiveSlot?.();
      }
    }
  }

  // Step 3: Deterministic Static Summary (guaranteed zero-network host fallback)
  const staticSummary = buildDeterministicStaticSummary({
    prefixEvents: safePrefixEvents
  });
  return {
    strategy: "deterministic_static",
    rawSummary: input.redact(staticSummary),
    readFiles: ledgers.readFiles,
    modifiedFiles: ledgers.modifiedFiles,
    explicitKeepSkills: [],
    explicitDropSkills: [],
    explicitKeepMemories: [],
    explicitDropMemories: []
  };
}

export function formatCommittedCompactionText(params: {
  strategy: CompactionStrategy;
  rawSummary: string;
  readFiles: string[];
  modifiedFiles: string[];
  prunedNames: string[];
}): string {
  const strategyTitle =
    params.strategy === "compaction_subagent"
      ? "Pre-Computed Frozen-Prefix Summary (0%→65%)"
      : params.strategy === "active_model_in_band"
        ? "In-Band Warm-Cache Compaction Summary"
        : "Deterministic Static Compaction Summary";

  const sections: string[] = [
    `# [Context Compaction Checkpoint — ${strategyTitle}]`,
    params.rawSummary.trim(),
    formatFileLedgersXml({
      readFiles: params.readFiles,
      modifiedFiles: params.modifiedFiles
    })
  ];

  if (params.prunedNames.length > 0) {
    sections.push(
      params.prunedNames
        .map((name) => `[PRUNED: ${name} — reload if needed]`)
        .join("\n")
    );
  }

  return sections.join("\n\n");
}
