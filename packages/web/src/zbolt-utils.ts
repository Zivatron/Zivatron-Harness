import type {
  FleetTelemetryInfo,
  HardwareNodeInfo,
  SessionEventInfo
} from "./acp-client.ts";

export const ZBOLT_PATH =
  "M3 3.6L18.2 6.8L13.2 11.4H16.2L11.8 15.6L21 20.4L5.8 17.2L10.8 12.6H7.8L12.2 8.4L3 3.6Z";

export const ZBOLT_SEND_ARROW_PATH =
  "M21.3 17.5L10.4 16.6L13.9 14L10.7 11.8L10.6 14.7L2.6 6.7L8.8 10.2L8.9 7.4L14.2 11.5L14.2 7L21.3 17.5Z";

export function getLoadedModelsForNode(
  node: HardwareNodeInfo | undefined,
  telemetry: FleetTelemetryInfo | null
): string[] {
  if (!node) return [];
  const live = telemetry?.nodes.find((t) => t.nodeId === node.id);
  if (live && live.lastPolledAt !== null && !node.isCloud) {
    return live.loadedModels;
  }
  if (live && live.loadedModels.length > 0) return live.loadedModels;
  if (node.loadedModels.length > 0) return node.loadedModels;
  return node.defaultModel ? [node.defaultModel] : [];
}

export interface HiddenToolStep {
  id: string;
  toolName: string;
  argsPreview: string;
  outputPreview: string;
  isError: boolean;
}

export function collectHiddenToolSteps(
  byId: Map<string, SessionEventInfo>,
  startCursor: string | null | undefined,
  options?: { stopAtAnyVisible?: boolean }
): HiddenToolStep[] {
  if (!startCursor) return [];
  const stopAtAnyVisible = Boolean(options?.stopAtAnyVisible);
  const hiddenChain: SessionEventInfo[] = [];
  let cursor: string | null | undefined = startCursor;
  const seen = new Set<string>();

  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = byId.get(cursor);
    if (!node) break;
    if (
      stopAtAnyVisible
        ? node.userVisible
        : node.userVisible && (node.role === "assistant" || node.kind === "compaction")
    ) {
      break;
    }
    if (!node.userVisible) {
      hiddenChain.push(node);
    }
    cursor = node.parentId;
  }

  if (hiddenChain.length === 0) return [];
  hiddenChain.reverse();

  const argsById = new Map<string, string>();
  for (const h of hiddenChain) {
    if (h.kind === "tool_call" && h.toolCalls) {
      for (const tc of h.toolCalls) {
        const raw = JSON.stringify(tc.arguments ?? {});
        argsById.set(tc.id, raw.length > 180 ? `${raw.slice(0, 177)}...` : raw);
      }
    }
  }

  const steps: HiddenToolStep[] = [];
  for (const h of hiddenChain) {
    if (h.kind === "tool_result") {
      const callId = h.toolCallId ?? h.id;
      const out = h.text.length > 220 ? `${h.text.slice(0, 217)}...` : h.text;
      steps.push({
        id: callId,
        toolName: h.toolName ?? "tool",
        argsPreview: argsById.get(callId) ?? "",
        outputPreview: out,
        isError: Boolean(h.isError)
      });
    }
  }
  return steps;
}
