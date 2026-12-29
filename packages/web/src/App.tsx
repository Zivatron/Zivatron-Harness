import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  createWebSocketAcpClient,
  resolveDefaultAcpWsUrl,
  type BootstrapStateInfo,
  type CatalogSnapshotInfo,
  type CloudConfirmUpdate,
  type CronJobInfo,
  type CronRunInfo,
  type EvolveCaptureKind,
  type EvolveDraftInfo,
  type EvolveStateInfo,
  type FailoverPauseUpdate,
  type FleetTelemetryInfo,
  type JevRouterFailedUpdate,
  type LoadoutItemStatus,
  type ManualSeedPinsInfo,
  type PendingToolApprovalInfo,
  type PromptAttachmentInfo,
  type SeedMode,
  type SessionEventInfo,
  type SessionInfo,
  type SubagentSummaryInfo,
  type ToolApprovalDecision,
  type ToolApprovalPolicyMode,
  type ZivatronAcpClient
} from "./acp-client.ts";
import "@fontsource-variable/tektur";
import {
  DEFAULT_STORM_APPEARANCE,
  StormBackdrop,
  StormSettingsCard,
  type StormAppearanceState
} from "./storm/StormBackdrop.tsx";
import { ToolApprovalCard } from "./components/ToolApprovalCard.tsx";
import { ToolPolicySettings } from "./components/ToolPolicySettings.tsx";
import { YoloWarningBanner } from "./components/YoloWarningBanner.tsx";
import { EnvironmentMonitorRack } from "./components/EnvironmentMonitorRack.tsx";
import { SettingsPrivacyCards } from "./components/SettingsPrivacyCards.tsx";
import { FailoverPauseModal } from "./components/FailoverPauseModal.tsx";
import { CloudConfirmModal } from "./components/CloudConfirmModal.tsx";
import { JevRouterFailureModal } from "./components/JevRouterFailureModal.tsx";
import {
  JevRouterSettingsCard,
  WhisperSttSettingsCard
} from "./components/JevRouterSettingsCard.tsx";
import { SetupWizardModal } from "./components/SetupWizardModal.tsx";
import { VoiceDictationButton } from "./components/VoiceDictationButton.tsx";
import { InlineTtsAudioPlayer } from "./components/InlineTtsAudioPlayer.tsx";
import {
  ZBoltLoadoutCheckboxList,
  type LoadoutToggleAction
} from "./components/ZBoltLoadoutCheckboxList.tsx";
import { SidebarFtsSearch } from "./components/SidebarFtsSearch.tsx";
import { SubagentCard } from "./components/SubagentCard.tsx";
import { SubagentTranscriptModal } from "./components/SubagentTranscriptModal.tsx";
import { ContextBudgetCard } from "./components/ContextBudgetCard.tsx";
import { CompactionDivider } from "./components/CompactionDivider.tsx";
import { CompactionSettingsCard } from "./components/CompactionSettingsCard.tsx";
import { FleetHealthPreflightCard } from "./components/FleetHealthPreflightCard.tsx";
import { EvolveDiffPreviewModal } from "./components/EvolveDiffPreviewModal.tsx";
import { EvolveDigestModal } from "./components/EvolveDigestModal.tsx";
import { NodesView } from "./views/NodesView.tsx";
import { SkillsMemoryView } from "./views/SkillsMemoryView.tsx";
import { McpServersPanel } from "./views/McpServersPanel.tsx";
import { CronsView } from "./views/CronsView.tsx";
import {
  ZBOLT_PATH,
  ZBOLT_SEND_ARROW_PATH,
  collectHiddenToolSteps,
  getLoadedModelsForNode,
  type HiddenToolStep
} from "./zbolt-utils.ts";
import "./styles.css";

const DEFAULT_CLIENT_CONTEXT = {
  device: "desktop",
  formFactor: "3-zone-workbench"
} as const;

function ZBoltIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d={ZBOLT_PATH} />
    </svg>
  );
}

function ZBoltSendIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="#FFFFFF"
      aria-hidden="true"
      data-testid="zbolt-send-icon"
    >
      <path d={ZBOLT_SEND_ARROW_PATH} />
    </svg>
  );
}

function ThundercloudBoltIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M5.8 14.3A4.8 4.8 0 0 1 7.1 4.9a5.8 5.8 0 0 1 10.8 2.0 3.7 3.7 0 0 1 .4 7.3"
        stroke="#93C5FD"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <g transform="translate(5.5, 8.2) scale(0.57)">
        <path
          d={ZBOLT_PATH}
          fill="#FFFFFF"
          data-testid="evolve-cloud-zbolt"
          style={{ filter: "drop-shadow(0 0 2.5px rgba(96, 165, 250, 0.75))" }}
        />
      </g>
    </svg>
  );
}

function readInitialTokenFromBrowser(explicitToken?: string): string {
  if (explicitToken !== undefined) return explicitToken;
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("token");
    if (fromQuery) {
      localStorage.setItem("zivatron_acp_token", fromQuery);
      return fromQuery;
    }
    const stored = localStorage.getItem("zivatron_acp_token");
    if (stored) return stored;
  }
  return "";
}

export interface WorkbenchAppProps {
  acpWsUrl?: string;
  initialToken?: string;
}

type ActiveView = "chat" | "nodes" | "skills" | "mcp" | "crons" | "settings";

function appendUniqueEvents(
  prev: SessionEventInfo[],
  additions: Array<SessionEventInfo | undefined>
): SessionEventInfo[] {
  const valid = additions.filter((e): e is SessionEventInfo => Boolean(e));
  if (valid.length === 0) return prev;
  const seen = new Set(prev.map((e) => e.id));
  const next = [...prev];
  for (const ev of valid) {
    if (!seen.has(ev.id)) {
      seen.add(ev.id);
      next.push(ev);
    }
  }
  return next;
}

const IMAGE_FILE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

function formatAttachmentBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function readFileAsBase64(file: Blob): Promise<string> {
  if (typeof file.arrayBuffer === "function") {
    const buf = await file.arrayBuffer();
    return arrayBufferToBase64(buf);
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = res.indexOf(",");
      resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image attachment"));
    reader.readAsDataURL(file);
  });
}

async function readFileAsText(file: Blob): Promise<string> {
  if (typeof file.text === "function") {
    return await file.text();
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      resolve(typeof reader.result === "string" ? reader.result : "");
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read text attachment"));
    reader.readAsText(file);
  });
}

async function readBrowserFileAsAttachment(file: File): Promise<PromptAttachmentInfo> {
  const isImage =
    file.type.startsWith("image/") || IMAGE_FILE_EXTENSIONS.test(file.name);
  const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const name = file.name || (isImage ? "pasted-image.png" : "attachment.txt");
  const mimeType =
    file.type || (isImage ? "image/png" : "text/plain");
  if (isImage) {
    const dataBase64 = await readFileAsBase64(file);
    return {
      id,
      name,
      mimeType,
      kind: "image",
      sizeBytes: file.size,
      dataBase64
    };
  }
  const textContent = await readFileAsText(file);
  return {
    id,
    name,
    mimeType,
    kind: "text",
    sizeBytes: file.size,
    textContent
  };
}

export function WorkbenchApp({ acpWsUrl, initialToken }: WorkbenchAppProps) {
  const wsEndpoint = acpWsUrl ?? resolveDefaultAcpWsUrl();
  const [token, setToken] = useState<string>(() => readInitialTokenFromBrowser(initialToken));
  const [tokenDraft, setTokenDraft] = useState<string>(token);

  const [bootstrap, setBootstrap] = useState<BootstrapStateInfo | null>(null);
  const [telemetry, setTelemetry] = useState<FleetTelemetryInfo | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<ActiveView>("chat");
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(true);

  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>("default");
  const [selectedNodeId, setSelectedNodeId] = useState<string>("");
  const [activeSession, setActiveSession] = useState<SessionInfo | null>(null);
  const [events, setEvents] = useState<SessionEventInfo[]>([]);
  const [allEvents, setAllEvents] = useState<SessionEventInfo[]>([]);
  const [subagents, setSubagents] = useState<SubagentSummaryInfo[]>([]);
  const [expandedSubagentIds, setExpandedSubagentIds] = useState<Record<string, boolean>>({});
  const [inspectingSubagentId, setInspectingSubagentId] = useState<string | null>(null);
  const [evolveState, setEvolveState] = useState<EvolveStateInfo>({
    suggestions: [],
    activeDrafts: [],
    evolutions: []
  });
  const [activeEvolveDraft, setActiveEvolveDraft] = useState<EvolveDraftInfo | null>(null);
  const [inFlightEvolveDraft, setInFlightEvolveDraft] = useState<EvolveDraftInfo | null>(null);
  const [showEvolveDigest, setShowEvolveDigest] = useState<boolean>(false);

  function toggleSubagentExpanded(childSessionId: string) {
    setExpandedSubagentIds((prev) => ({
      ...prev,
      [childSessionId]: !prev[childSessionId]
    }));
  }

  const [isStreaming, setIsStreaming] = useState<boolean>(false);
  const [streamingText, setStreamingText] = useState<string>("");
  const [streamingThinking, setStreamingThinking] = useState<string>("");
  const [streamingThinkingOpen, setStreamingThinkingOpen] = useState<boolean>(true);
  const userToggledThinkingRef = useRef<boolean>(false);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const bottomApprovalAnchorRef = useRef<HTMLDivElement | null>(null);
  const [liveToolSteps, setLiveToolSteps] = useState<
    Array<{
      callId: string;
      toolName: string;
      argsPreview: string;
      status: "running" | "done" | "error";
      outputPreview?: string;
    }>
  >([]);
  const [turnError, setTurnError] = useState<string | null>(null);
  const [stormAppearance, setStormAppearance] =
    useState<StormAppearanceState>(DEFAULT_STORM_APPEARANCE);
  const [promptDraft, setPromptDraft] = useState<string>("");
  const [attachments, setAttachments] = useState<PromptAttachmentInfo[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [queuedFollowUps, setQueuedFollowUps] = useState<string[]>([]);
  const [pendingSteerNote, setPendingSteerNote] = useState<string | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<PendingToolApprovalInfo[]>([]);
  const [resolvedApprovals, setResolvedApprovals] = useState<Record<string, ToolApprovalDecision>>({});
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [pendingFailoverPause, setPendingFailoverPause] = useState<FailoverPauseUpdate | null>(null);
  const [pendingCloudConfirm, setPendingCloudConfirm] = useState<CloudConfirmUpdate | null>(null);
  const [pendingRouterFailure, setPendingRouterFailure] =
    useState<JevRouterFailedUpdate | null>(null);

  const [catalog, setCatalog] = useState<CatalogSnapshotInfo>({
    skills: [],
    memories: [],
    allSkills: [],
    allMemories: [],
    operatingModes: ["default"]
  });
  const [seedMode, setSeedMode] = useState<SeedMode>("auto");
  const [selectedOperatingMode, setSelectedOperatingMode] = useState<string>("default");
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const [userPinnedNodeId, setUserPinnedNodeId] = useState<string | null>(null);
  const [userPinnedModelId, setUserPinnedModelId] = useState<string | null>(null);
  const [userPinnedWorkspaceId, setUserPinnedWorkspaceId] = useState<string | null>(null);
  const [userPinnedOperatingMode, setUserPinnedOperatingMode] = useState<string | null>(null);

  const [draftActiveSkills, setDraftActiveSkills] = useState<string[]>([]);
  const [draftActiveMemories, setDraftActiveMemories] = useState<string[]>([]);
  const [draftActiveMcpServers, setDraftActiveMcpServers] = useState<string[]>([]);
  const [draftDroppingSkills, setDraftDroppingSkills] = useState<string[]>([]);
  const [draftDroppingMemories, setDraftDroppingMemories] = useState<string[]>([]);
  const [draftDroppingMcpServers, setDraftDroppingMcpServers] = useState<string[]>([]);
  const [draftKvReset, setDraftKvReset] = useState<boolean>(false);
  const [openDropdown, setOpenDropdown] = useState<
    | "top-skills"
    | "top-memory"
    | "top-mcp"
    | "composer-skills"
    | "composer-memory"
    | "composer-mcp"
    | "composer-evolve"
    | null
  >(null);

  const [creatingWs, setCreatingWs] = useState<boolean>(false);
  const [newWsName, setNewWsName] = useState<string>("");
  const [newWsLocalOnly, setNewWsLocalOnly] = useState<boolean>(true);
  const [crons, setCrons] = useState<CronJobInfo[]>([]);
  const [cronRuns, setCronRuns] = useState<CronRunInfo[]>([]);
  const [showSetupWizard, setShowSetupWizard] = useState<boolean>(false);
  const [isManualCompacting, setIsManualCompacting] = useState<boolean>(false);
  const [evolveUpdateMemoryKey, setEvolveUpdateMemoryKey] = useState<string>("");
  const [evolveUpdateSkillKey, setEvolveUpdateSkillKey] = useState<string>("");

  const clientRef = useRef<ZivatronAcpClient | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const expectingEvolveDraftRef = useRef<boolean>(false);
  activeSessionIdRef.current = activeSession?.id ?? null;

  function resetActiveTurnUiState(clearApprovals = false) {
    setIsStreaming(false);
    setStreamingText("");
    setStreamingThinking("");
    setStreamingThinkingOpen(true);
    userToggledThinkingRef.current = false;
    setQueuedFollowUps([]);
    setPendingSteerNote(null);
    if (clearApprovals) {
      setPendingApprovals([]);
    }
    setPendingFailoverPause(null);
    setPendingCloudConfirm(null);
    setPendingRouterFailure(null);
  }

  useEffect(() => {
    if (!openDropdown) return;
    const handleMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Element | null;
      if (
        target &&
        (target.closest(".dd-wrap") ||
          target.closest('[data-testid="inspector-loadout-matrix"]'))
      ) {
        return;
      }
      setOpenDropdown(null);
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setOpenDropdown(null);
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [openDropdown]);

  useEffect(() => {
    let cancelled = false;
    setConnectionError(null);

    const client = createWebSocketAcpClient({
      wsUrl: wsEndpoint,
      token
    });
    clientRef.current = client;

    const unsubscribe = client.onSessionUpdate(({ sessionId, update }) => {
      if (cancelled) return;
      if (activeSessionIdRef.current && sessionId !== activeSessionIdRef.current) return;

      if (update.sessionUpdate === "turn_started") {
        setIsStreaming(true);
        setStreamingText("");
        setStreamingThinking("");
        setStreamingThinkingOpen(true);
        userToggledThinkingRef.current = false;
        setLiveToolSteps([]);
        setTurnError(null);
        setPendingApprovals([]);
        setResolvedApprovals({});
        setPendingFailoverPause(null);
        setPendingCloudConfirm(null);
        setPendingRouterFailure(null);
      } else if (update.sessionUpdate === "agent_thinking_chunk") {
        setIsStreaming(true);
        setStreamingThinking((prev) => prev + update.text);
      } else if (update.sessionUpdate === "agent_message_chunk") {
        setIsStreaming(true);
        setStreamingText((prev) => prev + update.text);
        if (!userToggledThinkingRef.current) {
          setStreamingThinkingOpen(false);
        }
      } else if (update.sessionUpdate === "tool_call_started") {
        setLiveToolSteps((prev) => [
          ...prev,
          {
            callId: update.callId,
            toolName: update.toolName,
            argsPreview: update.argsPreview,
            status: "running"
          }
        ]);
      } else if (update.sessionUpdate === "tool_call_completed") {
        setLiveToolSteps((prev) =>
          prev.map((s) =>
            s.callId === update.callId
              ? {
                  ...s,
                  status: update.isError ? "error" : "done",
                  outputPreview: update.outputPreview
                }
              : s
          )
        );
      } else if (update.sessionUpdate === "tool_approval_requested") {
        setPendingApprovals((prev) => [...prev, update.approval]);
      } else if (update.sessionUpdate === "tool_approval_resolved") {
        setResolvedApprovals((prev) => ({ ...prev, [update.approvalId]: update.decision }));
      } else if (update.sessionUpdate === "failover_pause_required") {
        setPendingFailoverPause(update);
      } else if (update.sessionUpdate === "cloud_confirmation_required") {
        setPendingCloudConfirm(update);
      } else if (update.sessionUpdate === "jev_router_failed") {
        setPendingRouterFailure(update);
      } else if (update.sessionUpdate === "jev_route_completed") {
        setPendingRouterFailure(null);
        setActiveSession(update.session);
        setActiveWorkspaceId(update.session.workspaceId);
        setSelectedNodeId(update.session.nodeId);
        setSelectedModelId(update.session.modelId);
        if (update.session.operatingMode) {
          setSelectedOperatingMode(update.session.operatingMode);
        }
      } else if (update.sessionUpdate === "jev_escalated") {
        setSelectedNodeId(update.nodeId);
        setSelectedModelId(update.modelId);
        setActiveSession((prev) =>
          prev
            ? {
                ...prev,
                nodeId: update.nodeId,
                modelId: update.modelId,
                complexity: update.complexity
              }
            : prev
        );
      } else if (update.sessionUpdate === "session_loadout_updated") {
        setActiveSession(update.session);
        setActiveWorkspaceId(update.session.workspaceId);
        setSelectedNodeId(update.session.nodeId);
        setSelectedModelId(update.session.modelId);
        if (update.session.operatingMode) {
          setSelectedOperatingMode(update.session.operatingMode);
        }
      } else if (update.sessionUpdate === "subagent_updated") {
        setSubagents((prev) => {
          const idx = prev.findIndex((s) => s.childSessionId === update.subagent.childSessionId);
          if (idx === -1) {
            return [...prev, update.subagent];
          }
          const copy = [...prev];
          copy[idx] = update.subagent;
          return copy;
        });
      } else if (update.sessionUpdate === "compaction_status_updated") {
        setActiveSession((prev) =>
          prev && prev.id === sessionId
            ? {
                ...update.session,
                contextBudget: update.contextBudget
              }
            : prev
        );
      } else if (update.sessionUpdate === "context_usage_updated") {
        setActiveSession((prev) =>
          prev && prev.id === sessionId
            ? {
                ...prev,
                contextBudget: update.contextBudget
              }
            : prev
        );
      } else if (update.sessionUpdate === "compaction_committed") {
        setActiveSession((prev) =>
          prev && prev.id === sessionId
            ? {
                ...update.session,
                contextBudget: update.contextBudget
              }
            : prev
        );
        if (activeSessionIdRef.current === sessionId) {
          setAllEvents((prev) => appendUniqueEvents(prev, [update.compactionEvent]));
        }
      } else if (update.sessionUpdate === "steer_queued") {
        setPendingSteerNote(update.text);
      } else if (update.sessionUpdate === "steer_injected") {
        setPendingSteerNote(null);
        setStreamingText("");
        setEvents((prev) =>
          appendUniqueEvents(prev, [update.priorAssistantEvent, update.userEvent])
        );
      } else if (update.sessionUpdate === "followup_queue_updated") {
        setQueuedFollowUps(update.items);
      } else if (update.sessionUpdate === "followup_drained") {
        setQueuedFollowUps([]);
        setPendingSteerNote(null);
        setStreamingText("");
        setStreamingThinking("");
        setStreamingThinkingOpen(true);
        userToggledThinkingRef.current = false;
        setLiveToolSteps([]);
        setEvents((prev) =>
          appendUniqueEvents(prev, [update.priorAssistantEvent, update.userEvent])
        );
      } else if (update.sessionUpdate === "turn_interrupted") {
        resetActiveTurnUiState(true);
      } else if (update.sessionUpdate === "turn_held") {
        resetActiveTurnUiState(true);
      } else if (update.sessionUpdate === "turn_completed") {
        resetActiveTurnUiState(false);
      } else if (update.sessionUpdate === "turn_error") {
        resetActiveTurnUiState(false);
        setTurnError(update.message);
      } else if (update.sessionUpdate === "evolve_draft_updated") {
        if (update.draft.status === "drafting") {
          setInFlightEvolveDraft(update.draft);
        } else {
          setInFlightEvolveDraft((curr) => (curr?.id === update.draft.id ? null : curr));
        }
        setActiveEvolveDraft((prev) => {
          const matchesExisting = prev && prev.id === update.draft.id;
          const matchesPendingRequest =
            expectingEvolveDraftRef.current &&
            update.draft.sessionId === activeSessionIdRef.current &&
            update.draft.status !== "cancelled" &&
            update.draft.status !== "saved";
          if (!matchesExisting && !matchesPendingRequest) {
            return prev;
          }
          if (update.draft.status === "cancelled" || update.draft.status === "saved") {
            expectingEvolveDraftRef.current = false;
            return null;
          }
          if (update.draft.status === "drafting" && !matchesExisting) {
            return prev;
          }
          if (
            prev &&
            prev.id === update.draft.id &&
            prev.status !== "drafting" &&
            update.draft.status === "drafting"
          ) {
            return prev;
          }
          if (update.draft.status === "ready" || update.draft.status === "error") {
            expectingEvolveDraftRef.current = false;
          }
          return update.draft;
        });
      } else if (update.sessionUpdate === "evolve_suggestion") {
        setEvolveState((prev) => {
          const exists = prev.suggestions.some((s) => s.id === update.suggestion.id);
          if (exists) return prev;
          return {
            ...prev,
            suggestions: [update.suggestion, ...prev.suggestions]
          };
        });
      }
    });

    const unsubscribeTelemetry = client.onTelemetryUpdate((nextTelemetry) => {
      if (cancelled) return;
      setTelemetry(nextTelemetry);
    });

    const unsubscribeCrons = client.onCronsUpdate((payload) => {
      if (cancelled) return;
      setCrons(payload.crons);
      setCronRuns(payload.runs);
    });

    const unsubscribeSidecars = client.onSidecarsUpdate((payload) => {
      if (cancelled) return;
      setBootstrap((prev) =>
        prev
          ? {
              ...prev,
              sidecars: payload.sidecars,
              nodes: payload.nodes
            }
          : prev
      );
      if (payload.telemetry) {
        setTelemetry(payload.telemetry);
      }
    });

    const unsubscribeEvolve = client.onEvolveUpdate((nextEvolve) => {
      if (cancelled) return;
      setEvolveState(nextEvolve);
      const draftingNow =
        nextEvolve.activeDrafts.find(
          (d) =>
            d.status === "drafting" &&
            (!activeSessionIdRef.current || d.sessionId === activeSessionIdRef.current)
        ) ?? null;
      setInFlightEvolveDraft(draftingNow);
      setActiveEvolveDraft((prev) => {
        if (!prev) return prev;
        const match = nextEvolve.activeDrafts.find((d) => d.id === prev.id);
        return match ?? prev;
      });
    });

    void client
      .initialize()
      .then((res) => {
        if (cancelled) return;
        setBootstrap(res.state);
        if (res.state.evolve) {
          setEvolveState(res.state.evolve);
        }
        if (res.state.telemetry) {
          setTelemetry(res.state.telemetry);
        }
        if (res.state.onboarding && res.state.onboarding.completed === false) {
          setShowSetupWizard(true);
        }
        const defaultWs =
          res.state.workspaces.find((w) => w.id === res.state.config.defaultWorkspaceId)?.id ??
          res.state.workspaces[0]?.id ??
          "default";
        setActiveWorkspaceId(defaultWs);
        const primaryNodes = res.state.nodes.filter((n) => n.selectableAsPrimary !== false);
        const defaultNode =
          primaryNodes.find((n) => n.id === res.state.config.defaultNodeId)?.id ??
          primaryNodes[0]?.id ??
          res.state.nodes[0]?.id ??
          "";
        setSelectedNodeId(defaultNode);

        void client
          .listCatalog(defaultWs)
          .then((cat) => {
            if (!cancelled) setCatalog(cat);
          })
          .catch(() => {
            // ignore unmount/close during initial catalog load
          });

        void client
          .listCrons()
          .then((cronRes) => {
            if (!cancelled) {
              setCrons(cronRes.crons);
              setCronRuns(cronRes.runs);
            }
          })
          .catch(() => {
            // ignore unmount/close during initial crons load
          });

        const lastSessionId =
          typeof window !== "undefined" ? localStorage.getItem("zivatron_last_session_id") : null;
        if (lastSessionId && res.state.sessions.some((s) => s.id === lastSessionId)) {
          void client
            .loadSession(lastSessionId)
            .then((loaded) => {
              if (cancelled) return;
              setActiveWorkspaceId(loaded.session.workspaceId);
              setSelectedNodeId(loaded.session.nodeId);
              setSelectedModelId(loaded.session.modelId);
              setActiveSession(loaded.session);
              setEvents(loaded.events);
              setAllEvents(loaded.allEvents);
              setSubagents(loaded.subagents ?? []);
            })
            .catch(() => {
              // ignore unmount/close during initial session restore
            });
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setConnectionError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      unsubscribe();
      unsubscribeTelemetry();
      unsubscribeCrons();
      unsubscribeSidecars();
      unsubscribeEvolve();
      client.close();
      clientRef.current = null;
    };
  }, [wsEndpoint, token]);

  async function handleStartEvolveCapture(params: {
    sessionId?: string;
    kind: EvolveCaptureKind;
    scope?: "global" | "workspace";
    targetName?: string;
    sourceEventId?: string | null;
    suggestionId?: string;
    hint?: string;
    openModalImmediately?: boolean;
  }) {
    const client = clientRef.current;
    const targetSessionId = params.sessionId ?? activeSession?.id;
    if (!client || !targetSessionId) return;
    setOpenDropdown(null);
    expectingEvolveDraftRef.current = true;
    try {
      const res = await client.startEvolveCapture({
        sessionId: targetSessionId,
        kind: params.kind,
        scope: params.scope ?? "workspace",
        ...(params.targetName ? { targetName: params.targetName } : {}),
        ...(params.sourceEventId ? { sourceEventId: params.sourceEventId } : {}),
        ...(params.suggestionId ? { suggestionId: params.suggestionId } : {}),
        ...(params.hint ? { hint: params.hint } : {})
      });
      if (res.draft.status === "drafting") {
        setInFlightEvolveDraft(res.draft);
      }
      setActiveEvolveDraft((curr) => {
        if (curr && curr.id === res.draft.id && curr.status !== "drafting") {
          return curr;
        }
        if (res.draft.status === "ready" || res.draft.status === "error") {
          return res.draft;
        }
        if (params.openModalImmediately || curr !== null) {
          return res.draft;
        }
        return curr;
      });
    } catch (err) {
      expectingEvolveDraftRef.current = false;
      setTurnError(err instanceof Error ? err.message : "Failed to start Evolve capture");
    }
  }

  const activeSessionSuggestion = useMemo(() => {
    if (!activeSession) return null;
    return (
      evolveState.suggestions.find(
        (s) => s.sessionId === activeSession.id && !s.dismissed && !s.capturedAt
      ) ?? null
    );
  }, [evolveState.suggestions, activeSession]);

  const userUpdatableMemories = useMemo(() => catalog.allMemories, [catalog.allMemories]);
  const userUpdatableSkills = useMemo(() => {
    const hidden = new Set([
      "zivatronmemorywriter",
      "zivatronskillwriter",
      "zivatron-memory-writer",
      "zivatron-skill-writer",
      "memory-writer",
      "skill-polisher"
    ]);
    return catalog.allSkills.filter((item) => !hidden.has(item.name.toLowerCase()));
  }, [catalog.allSkills]);

  useEffect(() => {
    if (
      userUpdatableMemories.length > 0 &&
      !userUpdatableMemories.some((m) => `${m.scope}::${m.name}` === evolveUpdateMemoryKey)
    ) {
      setEvolveUpdateMemoryKey(
        `${userUpdatableMemories[0].scope}::${userUpdatableMemories[0].name}`
      );
    }
  }, [userUpdatableMemories, evolveUpdateMemoryKey]);

  useEffect(() => {
    if (
      userUpdatableSkills.length > 0 &&
      !userUpdatableSkills.some((s) => `${s.scope}::${s.name}` === evolveUpdateSkillKey)
    ) {
      setEvolveUpdateSkillKey(
        `${userUpdatableSkills[0].scope}::${userUpdatableSkills[0].name}`
      );
    }
  }, [userUpdatableSkills, evolveUpdateSkillKey]);

  const activeDraftingEvolveItem = useMemo(() => {
    if (inFlightEvolveDraft && inFlightEvolveDraft.status === "drafting") {
      return inFlightEvolveDraft;
    }
    if (activeEvolveDraft && activeEvolveDraft.status === "drafting") {
      return activeEvolveDraft;
    }
    return (
      evolveState.activeDrafts.find(
        (d) =>
          d.status === "drafting" &&
          (!activeSession || d.sessionId === activeSession.id)
      ) ?? null
    );
  }, [activeEvolveDraft, activeSession, evolveState.activeDrafts, inFlightEvolveDraft]);

  const autoPlayAudio = Boolean(bootstrap?.config.autoPlayAudio);
  const preferInBandCompaction = Boolean(bootstrap?.config.preferInBandCompaction);
  const httpBaseUrl = useMemo(() => {
    try {
      const parsed = new URL(wsEndpoint);
      const proto = parsed.protocol === "wss:" ? "https:" : "http:";
      return `${proto}//${parsed.host}`;
    } catch {
      return "http://127.0.0.1:4310";
    }
  }, [wsEndpoint]);

  async function handleToggleAutoPlayAudio() {
    const client = clientRef.current;
    if (!client) return;
    const nextVal = !autoPlayAudio;
    const res = await client.updateConfig({ autoPlayAudio: nextVal });
    setBootstrap((prev) => (prev ? { ...prev, config: res.config } : prev));
  }

  async function handleTogglePreferInBandCompaction(nextVal: boolean) {
    const client = clientRef.current;
    if (!client) return;
    const res = await client.updateConfig({ preferInBandCompaction: nextVal });
    setBootstrap((prev) => (prev ? { ...prev, config: res.config } : prev));
  }

  async function handleCompactNow(instructions?: string) {
    const client = clientRef.current;
    const sessionId = activeSessionIdRef.current ?? activeSession?.id;
    if (!client || !sessionId || isStreaming || isManualCompacting) return;
    setIsManualCompacting(true);
    setTurnError(null);
    try {
      await client.compactSession(sessionId, instructions);
      const loaded = await client.loadSession(sessionId);
      if (activeSessionIdRef.current === sessionId) {
        setActiveSession(loaded.session);
        setEvents(loaded.events);
        setAllEvents(loaded.allEvents);
        setSubagents(loaded.subagents ?? []);
      }
      await refreshBootstrapState();
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsManualCompacting(false);
    }
  }

  const primaryNodes = useMemo(() => {
    const all = bootstrap?.nodes ?? [];
    const filtered = all.filter((n) => n.selectableAsPrimary !== false);
    return filtered.length > 0 ? filtered : all;
  }, [bootstrap?.nodes]);

  const hasConfiguredRouter = useMemo(() => {
    if (!bootstrap) return false;
    if (bootstrap.config.jevRouterNodeId) return true;
    if (bootstrap.config.jevRouterCloudFallbackNodeId) return true;
    return bootstrap.nodes.some(
      (n) => !n.isCloud && n.capabilities.includes("llm") && n.selectableAsPrimary === false
    );
  }, [bootstrap]);

  // Refresh workspace catalog whenever workspace or view changes
  useEffect(() => {
    const client = clientRef.current;
    if (!client || !bootstrap) return;
    let cancelled = false;
    void client
      .listCatalog(activeWorkspaceId)
      .then((cat) => {
        if (!cancelled) setCatalog(cat);
      })
      .catch(() => {
        // ignore transient catalog fetch errors
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspaceId, activeView, bootstrap?.homeDir]);

  // Keep selectedNodeId synced whenever nodes are added/deleted so deleted node IDs never linger
  useEffect(() => {
    const nodes = primaryNodes;
    if (nodes.length === 0) {
      if (selectedNodeId !== "") setSelectedNodeId("");
      return;
    }
    if (!selectedNodeId || !(bootstrap?.nodes ?? []).some((n) => n.id === selectedNodeId)) {
      const fallback =
        nodes.find((n) => n.id === bootstrap?.config.defaultNodeId)?.id ?? nodes[0].id;
      setSelectedNodeId(fallback);
    }
  }, [primaryNodes, bootstrap?.nodes, bootstrap?.config.defaultNodeId, selectedNodeId]);

  const activeNode = useMemo(
    () =>
      primaryNodes.find((n) => n.id === selectedNodeId) ??
      bootstrap?.nodes.find((n) => n.id === selectedNodeId) ??
      primaryNodes[0] ??
      bootstrap?.nodes[0],
    [primaryNodes, bootstrap, selectedNodeId]
  );

  const loadedModelsForActiveNode = useMemo(
    () => getLoadedModelsForNode(activeNode, telemetry),
    [activeNode, telemetry]
  );

  const hasActiveKvPrefix = Boolean(
    activeSession && (activeSession.hasFrozenPrefix ?? events.length > 0)
  );

  const enabledMcpServers = useMemo(
    () => (bootstrap?.mcpServers ?? []).filter((s) => s.enabled),
    [bootstrap?.mcpServers]
  );

  const effectiveActiveSkills = activeSession
    ? activeSession.activeSkills ?? []
    : draftActiveSkills;
  const effectiveActiveMemories = activeSession
    ? activeSession.activeMemories ?? []
    : draftActiveMemories;
  const effectiveActiveMcpServers = activeSession
    ? activeSession.activeMcpServers ?? []
    : draftActiveMcpServers;
  const effectiveDroppingSkills = activeSession
    ? activeSession.droppingSkills ?? []
    : draftDroppingSkills;
  const effectiveDroppingMemories = activeSession
    ? activeSession.droppingMemories ?? []
    : draftDroppingMemories;
  const effectiveDroppingMcpServers = activeSession
    ? activeSession.droppingMcpServers ?? []
    : draftDroppingMcpServers;
  const effectiveKvReset = activeSession
    ? Boolean(activeSession.kvResetFlagged)
    : draftKvReset;

  function getLoadoutStatus(kind: "skill" | "memory" | "mcp", name: string): LoadoutItemStatus {
    const dropping =
      kind === "skill"
        ? effectiveDroppingSkills
        : kind === "memory"
          ? effectiveDroppingMemories
          : effectiveDroppingMcpServers;
    const active =
      kind === "skill"
        ? effectiveActiveSkills
        : kind === "memory"
          ? effectiveActiveMemories
          : effectiveActiveMcpServers;
    if (dropping.includes(name)) return "dropping";
    if (active.includes(name)) return "on";
    return "off";
  }

  async function handleLoadoutAction(
    kind: "skill" | "memory" | "mcp",
    name: string,
    action: LoadoutToggleAction
  ) {
    const client = clientRef.current;
    if (activeSession && client) {
      try {
        const res = await client.updateSessionLoadout({
          sessionId: activeSession.id,
          kind,
          name,
          action
        });
        setActiveSession(res.session);
        setBootstrap((prev) =>
          prev
            ? {
                ...prev,
                distillationLogCount: (prev.distillationLogCount ?? 0) + 1,
                sessions: prev.sessions.map((s) => (s.id === res.session.id ? res.session : s))
              }
            : prev
        );
      } catch (err) {
        setTurnError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // Draft / pre-flight state machine (before first turn)
    const setAct =
      kind === "skill"
        ? setDraftActiveSkills
        : kind === "memory"
          ? setDraftActiveMemories
          : setDraftActiveMcpServers;
    const setDrop =
      kind === "skill"
        ? setDraftDroppingSkills
        : kind === "memory"
          ? setDraftDroppingMemories
          : setDraftDroppingMcpServers;

    if (action === "enable") {
      setAct((prev) => Array.from(new Set([...prev, name])).sort((a, b) => a.localeCompare(b)));
      setDrop((prev) => prev.filter((x) => x !== name));
    } else if (action === "drop_compact") {
      setAct((prev) => Array.from(new Set([...prev, name])).sort((a, b) => a.localeCompare(b)));
      setDrop((prev) => Array.from(new Set([...prev, name])).sort((a, b) => a.localeCompare(b)));
    } else if (action === "cancel_drop") {
      setAct((prev) => Array.from(new Set([...prev, name])).sort((a, b) => a.localeCompare(b)));
      setDrop((prev) => prev.filter((x) => x !== name));
    } else if (action === "drop_force") {
      setAct((prev) => prev.filter((x) => x !== name));
      setDrop((prev) => prev.filter((x) => x !== name));
    }
  }

  function resetDraftForNewChat() {
    activeSessionIdRef.current = null;
    setActiveSession(null);
    setEvents([]);
    setAllEvents([]);
    setSubagents([]);
    setInspectingSubagentId(null);
    setTurnError(null);
    setAttachments([]);
    setQueuedFollowUps([]);
    setPendingSteerNote(null);
    setDraftActiveSkills([]);
    setDraftActiveMemories([]);
    setDraftActiveMcpServers([]);
    setDraftDroppingSkills([]);
    setDraftDroppingMemories([]);
    setDraftDroppingMcpServers([]);
    setDraftKvReset(false);
    setUserPinnedNodeId(null);
    setUserPinnedModelId(null);
    setUserPinnedWorkspaceId(null);
    setUserPinnedOperatingMode(null);
    setSelectedOperatingMode("default");
    setOpenDropdown(null);
  }

  function handleSwitchToAutoSeed() {
    setSeedMode("auto");
    if (activeSession) {
      setUserPinnedNodeId(null);
      setUserPinnedModelId(null);
      setUserPinnedWorkspaceId(null);
      setUserPinnedOperatingMode(null);
    }
  }

  const liveModelByNodeId = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of bootstrap?.nodes ?? []) {
      const models = getLoadedModelsForNode(node, telemetry);
      map.set(node.id, models[0] ?? "");
    }
    return map;
  }, [bootstrap?.nodes, telemetry]);

  const activeWorkspace = useMemo(
    () =>
      bootstrap?.workspaces.find((w) => w.id === activeWorkspaceId) ?? bootstrap?.workspaces[0],
    [bootstrap, activeWorkspaceId]
  );

  const effectivePolicy: ToolApprovalPolicyMode =
    activeWorkspace?.toolApprovalPolicy ?? bootstrap?.config.toolApprovalPolicy ?? "balanced";
  const effectiveUnrestrictedYolo: boolean =
    activeWorkspace?.unrestrictedYolo !== null && activeWorkspace?.unrestrictedYolo !== undefined
      ? activeWorkspace.unrestrictedYolo
      : Boolean(bootstrap?.config.unrestrictedYolo);

  async function handleUpdateGlobalPolicy(
    policy: ToolApprovalPolicyMode,
    unrestrictedYolo?: boolean
  ) {
    const client = clientRef.current;
    if (!client) return;
    try {
      const res = await client.updateToolPolicy({
        toolApprovalPolicy: policy,
        unrestrictedYolo
      });
      setBootstrap(res.state);
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleUpdateWorkspaceOverride(
    workspaceId: string,
    policy: ToolApprovalPolicyMode | null,
    unrestrictedYolo?: boolean | null
  ) {
    const client = clientRef.current;
    if (!client) return;
    try {
      const res = await client.updateToolPolicy({
        workspaceId,
        toolApprovalPolicy: policy,
        unrestrictedYolo
      });
      setBootstrap(res.state);
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToolApprovalDecision(
    approvalId: string,
    decision: ToolApprovalDecision
  ) {
    const client = clientRef.current;
    if (!client) return;
    setResolvingApprovalId(approvalId);
    try {
      await client.approveToolCall(approvalId, decision);
      setResolvedApprovals((prev) => ({ ...prev, [approvalId]: decision }));
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    } finally {
      setResolvingApprovalId(null);
    }
  }

  const toolTraceByAssistantId = useMemo(() => {
    const byId = new Map(allEvents.map((e) => [e.id, e]));
    const result = new Map<string, HiddenToolStep[]>();
    for (const ev of events) {
      if (ev.role !== "assistant") continue;
      const steps = collectHiddenToolSteps(byId, ev.parentId, { stopAtAnyVisible: false });
      if (steps.length > 0) {
        result.set(ev.id, steps);
      }
    }
    return result;
  }, [allEvents, events]);

  const subagentsPlacement = useMemo(() => {
    const byAssistantId = new Map<string, SubagentSummaryInfo[]>();
    if (subagents.length === 0) {
      return { byAssistantId, unattached: [] as SubagentSummaryInfo[] };
    }

    const byChildId = new Map(subagents.map((s) => [s.childSessionId, s]));
    const resolveRootToolCallId = (sub: SubagentSummaryInfo): string => {
      let cur: SubagentSummaryInfo | undefined = sub;
      const seen = new Set<string>();
      while (cur && !seen.has(cur.childSessionId)) {
        seen.add(cur.childSessionId);
        if (!activeSession || cur.parentSessionId === activeSession.id) {
          return cur.parentToolCallId;
        }
        const parentSub = byChildId.get(cur.parentSessionId);
        if (!parentSub) break;
        cur = parentSub;
      }
      return sub.parentToolCallId;
    };

    const callIdToAssistantId = new Map<string, string>();
    for (const [assistantId, steps] of toolTraceByAssistantId.entries()) {
      for (const st of steps) {
        callIdToAssistantId.set(st.id, assistantId);
      }
    }

    const unattached: SubagentSummaryInfo[] = [];
    for (const sub of subagents) {
      if (sub.parentToolCallId?.startsWith("system:")) {
        continue;
      }
      const rootCallId = resolveRootToolCallId(sub);
      const targetAssistantId = callIdToAssistantId.get(rootCallId);
      if (targetAssistantId) {
        const list = byAssistantId.get(targetAssistantId) ?? [];
        list.push(sub);
        byAssistantId.set(targetAssistantId, list);
      } else {
        unattached.push(sub);
      }
    }

    return { byAssistantId, unattached };
  }, [activeSession, subagents, toolTraceByAssistantId]);

  const inspectingSubagent = useMemo((): SubagentSummaryInfo | null => {
    if (!inspectingSubagentId) return null;
    const direct = subagents.find((s) => s.childSessionId === inspectingSubagentId);
    if (direct) return direct;

    // Fallback summary for live Compaction or Evolve child sessions before next session/load
    const compEv = allEvents.find(
      (e) =>
        e.kind === "compaction" &&
        e.compaction?.compactionChildSessionId === inspectingSubagentId
    );
    if (compEv?.compaction) {
      const cMeta = compEv.compaction;
      const cNodeId = cMeta.workerNodeId ?? cMeta.compactionNodeId ?? "local";
      const cNodeName =
        cMeta.workerNodeName ??
        bootstrap?.nodes.find((n) => n.id === cNodeId)?.name ??
        cNodeId;
      const cModelId = cMeta.workerModelId ?? cMeta.compactionModelId ?? "model";
      return {
        subagentId: compEv.id,
        childSessionId: inspectingSubagentId,
        parentSessionId: compEv.sessionId,
        rootSessionId: compEv.sessionId,
        parentToolCallId: "system:compaction",
        role: "Compaction Sub-Agent (0%→65%)",
        task: "Summarize frozen conversation prefix (0%→65%)",
        depth: 1,
        fork: false,
        async: true,
        worktree: false,
        nodeId: cNodeId,
        nodeName: cNodeName,
        modelId: cModelId,
        status: "completed",
        startedAt: compEv.createdAt,
        completedAt: compEv.createdAt
      };
    }

    if (activeEvolveDraft?.childSessionId === inspectingSubagentId) {
      const evoNodeName =
        bootstrap?.nodes.find((n) => n.id === activeEvolveDraft.nodeId)?.name ??
        activeEvolveDraft.nodeId;
      return {
        subagentId: activeEvolveDraft.id,
        childSessionId: inspectingSubagentId,
        parentSessionId: activeEvolveDraft.sessionId,
        rootSessionId: activeEvolveDraft.sessionId,
        parentToolCallId: "system:evolve",
        role: `Evolve Sub-Agent (${activeEvolveDraft.skillUsed})`,
        task: `Draft ${activeEvolveDraft.kind} via ${activeEvolveDraft.skillUsed}`,
        depth: 1,
        fork: false,
        async: true,
        worktree: false,
        nodeId: activeEvolveDraft.nodeId,
        nodeName: evoNodeName,
        modelId: activeEvolveDraft.modelId,
        status: activeEvolveDraft.status === "error" ? "failed" : "completed",
        startedAt: activeEvolveDraft.createdAt,
        completedAt: activeEvolveDraft.updatedAt
      };
    }

    return null;
  }, [activeEvolveDraft, allEvents, bootstrap?.nodes, inspectingSubagentId, subagents]);

  const hasActiveAsyncSubagents = useMemo(
    () =>
      Boolean(
        activeSession &&
          subagents.some(
            (s) =>
              s.rootSessionId === activeSession.id &&
              (s.status === "routing" || s.status === "queued" || s.status === "running")
          )
      ),
    [activeSession, subagents]
  );

  const recoveredTrailingToolSteps = useMemo(() => {
    if (isStreaming || !activeSession?.leafEventId) return [];
    const byId = new Map(allEvents.map((e) => [e.id, e]));
    const leafNode = byId.get(activeSession.leafEventId);
    if (!leafNode || leafNode.userVisible) return [];
    return collectHiddenToolSteps(byId, activeSession.leafEventId, { stopAtAnyVisible: true });
  }, [activeSession?.leafEventId, allEvents, isStreaming]);

  const contextBudget = useMemo(() => {
    const backendBudget = activeSession?.contextBudget;
    const contextWindow =
      backendBudget?.contextWindow || activeNode?.contextWindow || 131072;
    let usedTokens = backendBudget?.usedTokens ?? 0;
    if (!backendBudget) {
      for (let i = events.length - 1; i >= 0; i--) {
        const t = events[i].totalTokens;
        if (typeof t === "number" && t > 0) {
          usedTokens = t;
          break;
        }
      }
      if (usedTokens === 0 && events.length > 0) {
        const totalChars = events.reduce((acc, ev) => acc + ev.text.length, 0);
        usedTokens = 380 + Math.ceil(totalChars / 4);
      }
    }
    const rawPct =
      backendBudget?.usagePct !== undefined
        ? backendBudget.usagePct
        : contextWindow > 0
          ? (usedTokens / contextWindow) * 100
          : 0;
    const displayPct = Math.round(rawPct * 10) / 10;
    const barWidthPct = usedTokens === 0 ? 0.8 : Math.min(100, Math.max(1.2, rawPct));
    const usedLabel =
      usedTokens >= 1000
        ? `${(usedTokens / 1000).toFixed(1)}k`
        : `${usedTokens}`;
    const status = backendBudget?.status ?? "warm";
    const statusLabel = backendBudget?.statusLabel ?? "Warm";
    const precomputedReady = Boolean(backendBudget?.precomputedReady);
    return {
      contextWindow,
      usedTokens,
      usedLabel,
      displayPct,
      barWidthPct,
      status,
      statusLabel,
      precomputedReady
    };
  }, [activeNode?.contextWindow, activeSession?.contextBudget, events]);

  const childrenByParent = useMemo(() => {
    const map = new Map<string | null, SessionEventInfo[]>();
    for (const ev of allEvents) {
      if (!ev.userVisible) continue;
      const key = ev.parentId ?? null;
      const list = map.get(key) ?? [];
      list.push(ev);
      map.set(key, list);
    }
    return map;
  }, [allEvents]);

  function findLatestLeafFrom(startEventId: string): string {
    let cursor = startEventId;
    const visited = new Set<string>();
    while (!visited.has(cursor)) {
      visited.add(cursor);
      const kids = childrenByParent.get(cursor);
      if (!kids || kids.length === 0) break;
      cursor = kids[kids.length - 1].id;
    }
    return cursor;
  }

  async function handleBranchFrom(targetEventId: string) {
    const client = clientRef.current;
    if (!client || !activeSession || isStreaming) return;
    try {
      const res = await client.branchSession(activeSession.id, targetEventId);
      setActiveSession(res.session);
      setEvents(res.events);
      setAllEvents(res.allEvents);
      setSubagents(res.subagents ?? []);
      await refreshBootstrapState();
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCycleSiblingBranch(ev: SessionEventInfo) {
    const siblings = childrenByParent.get(ev.parentId ?? null) ?? [];
    if (siblings.length <= 1) return;
    const idx = siblings.findIndex((s) => s.id === ev.id);
    const nextSibling = siblings[(idx + 1) % siblings.length];
    const targetLeaf = findLatestLeafFrom(nextSibling.id);
    await handleBranchFrom(targetLeaf);
  }

  async function handleOpenSession(sessionId: string) {
    const client = clientRef.current;
    if (!client) return;
    const loaded = await client.loadSession(sessionId);
    localStorage.setItem("zivatron_last_session_id", loaded.session.id);
    setActiveWorkspaceId(loaded.session.workspaceId);
    setSelectedNodeId(loaded.session.nodeId);
    setSelectedModelId(loaded.session.modelId);
    if (loaded.session.seedMode) {
      setSeedMode(loaded.session.seedMode);
    }
    if (loaded.session.operatingMode) {
      setSelectedOperatingMode(loaded.session.operatingMode);
    }
    setActiveSession(loaded.session);
    setEvents(loaded.events);
    setAllEvents(loaded.allEvents);
    setSubagents(loaded.subagents ?? []);
    setActiveView("chat");
  }

  async function refreshBootstrapState() {
    const client = clientRef.current;
    if (!client) return;
    const res = await client.initialize();
    setBootstrap(res.state);
    if (res.state.telemetry) {
      setTelemetry(res.state.telemetry);
    }
  }

  async function handleCreateWorkspace(e: React.FormEvent) {
    e.preventDefault();
    const client = clientRef.current;
    if (!client || !newWsName.trim()) return;
    try {
      const res = await client.createWorkspace(newWsName.trim(), newWsLocalOnly);
      setBootstrap((prev) => (prev ? { ...prev, workspaces: res.workspaces } : prev));
      setActiveWorkspaceId(res.workspace.id);
      setUserPinnedWorkspaceId(null);
      setActiveSession(null);
      setEvents([]);
      setAllEvents([]);
      setSubagents([]);
      setNewWsName("");
      setCreatingWs(false);
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleAttachFiles(files: File[]) {
    if (files.length === 0) return;
    try {
      const read = await Promise.all(files.map((f) => readBrowserFileAsAttachment(f)));
      setAttachments((prev) => [...prev, ...read]);
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleComposerPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const clipboard = e.clipboardData;
    if (!clipboard) return;
    const imageFiles: File[] = [];
    if (clipboard.items && clipboard.items.length > 0) {
      for (let i = 0; i < clipboard.items.length; i += 1) {
        const item = clipboard.items[i];
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
    }
    if (imageFiles.length === 0 && clipboard.files && clipboard.files.length > 0) {
      for (let i = 0; i < clipboard.files.length; i += 1) {
        const f = clipboard.files[i];
        if (f.type.startsWith("image/") || IMAGE_FILE_EXTENSIONS.test(f.name)) {
          imageFiles.push(f);
        }
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void handleAttachFiles(imageFiles);
    }
  }

  async function handleSendPrompt(overrideText?: string) {
    const client = clientRef.current;
    const text = (overrideText ?? promptDraft).trim();
    const pendingAttachments = overrideText === undefined ? [...attachments] : [];
    if (!client || (!text && pendingAttachments.length === 0) || isStreaming) return;

    const slashCompactMatch =
      pendingAttachments.length === 0 ? text.match(/^\/compact(?:\s+([\s\S]*))?$/i) : null;
    if (slashCompactMatch) {
      if (overrideText === undefined) {
        setPromptDraft("");
      }
      if (!activeSession || events.length === 0) {
        setTurnError("Start a conversation before running /compact.");
        return;
      }
      await handleCompactNow(slashCompactMatch[1]?.trim() || undefined);
      return;
    }

    if (overrideText === undefined) {
      setPromptDraft("");
      setAttachments([]);
    }
    setTurnError(null);

    let sessionToUse = activeSession;
    try {
      const manualPins: ManualSeedPinsInfo = {};
      if (seedMode === "manual") {
        manualPins.workspaceId = activeWorkspaceId;
        if (activeNode?.id) manualPins.nodeId = activeNode.id;
        const chosenModel =
          selectedModelId && loadedModelsForActiveNode.includes(selectedModelId)
            ? selectedModelId
            : loadedModelsForActiveNode[0] || activeNode?.defaultModel;
        if (chosenModel) manualPins.modelId = chosenModel;
        manualPins.operatingMode = selectedOperatingMode || "default";
        manualPins.activeSkills = draftActiveSkills;
        manualPins.activeMemories = draftActiveMemories;
        manualPins.activeMcpServers = draftActiveMcpServers;
      } else {
        if (userPinnedWorkspaceId) manualPins.workspaceId = userPinnedWorkspaceId;
        if (userPinnedNodeId) manualPins.nodeId = userPinnedNodeId;
        if (userPinnedModelId) manualPins.modelId = userPinnedModelId;
        if (userPinnedOperatingMode) manualPins.operatingMode = userPinnedOperatingMode;
        if (draftActiveSkills.length > 0) manualPins.activeSkills = draftActiveSkills;
        if (draftActiveMemories.length > 0) manualPins.activeMemories = draftActiveMemories;
        if (draftActiveMcpServers.length > 0) {
          manualPins.activeMcpServers = draftActiveMcpServers;
        }
      }
      const hasPins = Object.keys(manualPins).length > 0;

      if (!sessionToUse || sessionToUse.workspaceId !== activeWorkspaceId) {
        const fallbackNodeId =
          seedMode === "manual"
            ? activeNode?.id
            : userPinnedNodeId ?? (!hasConfiguredRouter ? selectedNodeId || undefined : undefined);

        const created = await client.createSession({
          workspaceId: activeWorkspaceId,
          nodeId: fallbackNodeId,
          modelId:
            seedMode === "manual"
              ? manualPins.modelId
              : userPinnedModelId ?? undefined,
          operatingMode:
            seedMode === "manual"
              ? manualPins.operatingMode
              : userPinnedOperatingMode ?? undefined,
          activeSkills: draftActiveSkills.length > 0 ? draftActiveSkills : undefined,
          activeMemories: draftActiveMemories.length > 0 ? draftActiveMemories : undefined,
          activeMcpServers: draftActiveMcpServers.length > 0 ? draftActiveMcpServers : undefined,
          seedMode,
          manualSeed: hasPins ? manualPins : undefined,
          clientContext: DEFAULT_CLIENT_CONTEXT
        });
        sessionToUse = created.session;
        activeSessionIdRef.current = sessionToUse.id;
        localStorage.setItem("zivatron_last_session_id", sessionToUse.id);
        setActiveSession(sessionToUse);
        setBootstrap((prev) =>
          prev ? { ...prev, sessions: [sessionToUse!, ...prev.sessions] } : prev
        );
        setEvents([]);
        setAllEvents([]);
        setSubagents([]);
      }

      // Optimistic user bubble during live streaming
      const optimisticUserId = `optimistic-${Date.now()}`;
      setEvents((prev) => [
        ...prev,
        {
          id: optimisticUserId,
          sessionId: sessionToUse!.id,
          parentSessionId: null,
          parentId: sessionToUse!.leafEventId,
          role: "user",
          kind: "message",
          text,
          ...(pendingAttachments.length > 0 ? { attachments: pendingAttachments } : {}),
          userVisible: true,
          agentVisible: true,
          createdAt: Date.now()
        }
      ]);
      setIsStreaming(true);
      setStreamingText("");
      setStreamingThinking("");
      setStreamingThinkingOpen(true);
      userToggledThinkingRef.current = false;

      const promptNodeOverride =
        seedMode === "manual"
          ? activeNode?.id || undefined
          : userPinnedNodeId ?? (!hasConfiguredRouter ? activeNode?.id || undefined : undefined);
      const promptModelOverride =
        seedMode === "manual"
          ? manualPins.modelId
          : userPinnedModelId ?? undefined;

      const promptRes = await client.promptSession({
        sessionId: sessionToUse.id,
        text,
        ...(pendingAttachments.length > 0 ? { attachments: pendingAttachments } : {}),
        nodeId: promptNodeOverride,
        modelId: promptModelOverride,
        seedMode,
        manualSeed: hasPins ? manualPins : undefined,
        clientContext: DEFAULT_CLIENT_CONTEXT
      });
      if (promptRes.stopReason === "held" || promptRes.stopReason === "cancelled") {
        setPromptDraft((prev) => (prev.trim().length === 0 ? text : prev));
        if (pendingAttachments.length > 0) {
          setAttachments((prev) => (prev.length === 0 ? pendingAttachments : prev));
        }
      }
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsStreaming(false);
      setStreamingText("");
      setStreamingThinking("");
      if (sessionToUse && activeSessionIdRef.current === sessionToUse.id) {
        try {
          const loaded = await client.loadSession(sessionToUse.id);
          if (activeSessionIdRef.current === sessionToUse.id) {
            setActiveSession((prev) => {
              if (
                prev &&
                prev.id === loaded.session.id &&
                prev.contextBudget &&
                loaded.session.contextBudget
              ) {
                const prevBudget = prev.contextBudget;
                const nextBudget = loaded.session.contextBudget;
                const regressedCompaction =
                  prevBudget.compactionCount > nextBudget.compactionCount ||
                  (prevBudget.precomputedReady && nextBudget.status === "pre_compacting");
                if (regressedCompaction) {
                  return {
                    ...loaded.session,
                    contextBudget: prevBudget
                  };
                }
              }
              return loaded.session;
            });
            setActiveWorkspaceId(loaded.session.workspaceId);
            setSelectedNodeId(loaded.session.nodeId);
            setSelectedModelId(loaded.session.modelId);
            setEvents(loaded.events);
            setAllEvents(loaded.allEvents);
            setSubagents(loaded.subagents ?? []);
          }
        } catch {
          // ignore secondary load error if socket closed
        }
      }
      try {
        await refreshBootstrapState();
      } catch {
        // ignore secondary bootstrap error if socket closed
      }
    }
  }

  async function handleSteer() {
    const client = clientRef.current;
    const sessionId = activeSessionIdRef.current ?? activeSession?.id;
    const text = promptDraft.trim();
    if (!text) {
      composerTextareaRef.current?.focus();
      return;
    }
    if (!client) return;
    if (!isStreaming || !sessionId) {
      await handleSendPrompt();
      return;
    }

    setPromptDraft("");
    setTurnError(null);
    try {
      const res = await client.steerSession({ sessionId, text });
      if (!res.accepted) {
        await handleSendPrompt(text);
      }
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleQueueFollowUp() {
    const client = clientRef.current;
    const sessionId = activeSessionIdRef.current ?? activeSession?.id;
    const text = promptDraft.trim();
    if (!text) {
      composerTextareaRef.current?.focus();
      return;
    }
    if (!client) return;
    if (!isStreaming || !sessionId) {
      await handleSendPrompt();
      return;
    }

    setPromptDraft("");
    setTurnError(null);
    try {
      const res = await client.queueFollowUp({ sessionId, text });
      if (res.accepted) {
        setQueuedFollowUps(res.items);
      } else {
        await handleSendPrompt(text);
      }
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleInterruptNow() {
    const client = clientRef.current;
    const sessionId = activeSessionIdRef.current ?? activeSession?.id;
    if (!client || !sessionId || (!isStreaming && !hasActiveAsyncSubagents)) return;
    try {
      await client.interruptSession(sessionId);
    } catch (err) {
      setTurnError(err instanceof Error ? err.message : String(err));
    }
  }

  const unresolvedApprovals = useMemo(
    () => pendingApprovals.filter((a) => !resolvedApprovals[a.id]),
    [pendingApprovals, resolvedApprovals]
  );
  const hasPendingApproval = unresolvedApprovals.length > 0;
  const isFreshUnstartedSession = events.length === 0 && !isStreaming;

  useEffect(() => {
    if (unresolvedApprovals.length === 0) return;
    const el = bottomApprovalAnchorRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [unresolvedApprovals.length]);

  return (
    <div className="app-shell">
      <YoloWarningBanner
        visible={effectivePolicy === "yolo"}
        unrestrictedYolo={effectiveUnrestrictedYolo}
        workspaceName={activeWorkspace?.name ?? activeWorkspaceId}
        onSwitchToBalanced={() => {
          if (activeWorkspace?.toolApprovalPolicy === "yolo") {
            void handleUpdateWorkspaceOverride(activeWorkspace.id, "balanced", false);
          } else {
            void handleUpdateGlobalPolicy("balanced", false);
          }
        }}
      />
      <div className="workbench">
        {/* ==================== ZONE 1: LEFT SIDEBAR ==================== */}
        <aside className="sidebar">
          <div className="brand-wrap">
            <div className="brand-left">
              <div
                className={`brand-mark ${isStreaming ? "zbolt-working" : ""}`}
                data-testid="brand-zbolt-mark"
                title="Zivatron Harness — Z-Bolt Emblem"
              >
                <ZBoltIcon size={17} />
              </div>
              <div className="brand-name-col">
                <span className="brand-name">Zivatron Harness</span>
                <span
                  className={`brand-state-sub ${isStreaming ? "active" : ""}`}
                  data-testid="brand-fleet-status"
                >
                  {isStreaming
                    ? `${activeNode?.shortName ?? "Node"} · Streaming…`
                    : connectionError
                      ? "Auth / Offline"
                      : telemetry?.fleetStatusLabel ?? "Connecting…"}
                </span>
              </div>
            </div>
            <span className={`brand-ver ${isStreaming ? "working" : ""}`}>v0.1</span>
          </div>

          <SidebarFtsSearch
            client={clientRef.current}
            onSelectSession={handleOpenSession}
          />

          <nav className="nav-group" aria-label="Primary">
            <button
              type="button"
              className={`nav-item ${activeView === "chat" ? "active" : ""}`}
              onClick={() => setActiveView("chat")}
            >
              <span>Chat</span>
              <span className="nav-badge">Live</span>
            </button>
            <button
              type="button"
              className={`nav-item ${activeView === "nodes" ? "active" : ""}`}
              onClick={() => setActiveView("nodes")}
            >
              <span>Nodes</span>
              <span className="nav-badge">{bootstrap?.nodes.length ?? 0}</span>
            </button>
            <button
              type="button"
              className={`nav-item ${activeView === "skills" ? "active" : ""}`}
              onClick={() => setActiveView("skills")}
            >
              <span>Skills &amp; Memory</span>
            </button>
            <button
              type="button"
              className={`nav-item ${activeView === "mcp" ? "active" : ""}`}
              onClick={() => setActiveView("mcp")}
            >
              <span>MCP Servers</span>
              <span className="nav-badge">{enabledMcpServers.length}</span>
            </button>
            <button
              type="button"
              className={`nav-item ${activeView === "crons" ? "active" : ""}`}
              onClick={() => setActiveView("crons")}
            >
              <span>Crons</span>
            </button>
            <button
              type="button"
              className={`nav-item ${activeView === "settings" ? "active" : ""}`}
              onClick={() => setActiveView("settings")}
            >
              <span>Settings</span>
            </button>
          </nav>

          <div className="sidebar-divider" />

          <div className="sessions-scroll">
            <div>
              <div className="sidebar-section-label">
                <span>Workspaces</span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: "2px 7px", fontSize: "10.5px" }}
                  onClick={() => setCreatingWs((v) => !v)}
                >
                  + Workspace
                </button>
              </div>

              {creatingWs && (
                <form className="ws-create-form" onSubmit={handleCreateWorkspace}>
                  <input
                    className="ws-create-input"
                    placeholder="workspace-name"
                    value={newWsName}
                    onChange={(e) => setNewWsName(e.target.value)}
                    autoFocus
                  />
                  <label style={{ fontSize: "11px", display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={newWsLocalOnly}
                      onChange={(e) => setNewWsLocalOnly(e.target.checked)}
                    />
                    Local-Only privacy lock
                  </label>
                  <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setCreatingWs(false)}
                    >
                      Cancel
                    </button>
                    <button type="submit" className="btn btn-primary">
                      Create
                    </button>
                  </div>
                </form>
              )}

              {(bootstrap?.workspaces ?? []).map((ws) => {
                const isActiveWs = ws.id === activeWorkspaceId;
                const wsSessions = (bootstrap?.sessions ?? []).filter(
                  (s) => s.workspaceId === ws.id && !s.parentSessionId
                );
                return (
                  <div className="ws-block" key={ws.id}>
                    <div className="ws-header">
                      <button
                        type="button"
                        className="ws-header-btn"
                        onClick={() => {
                          setActiveWorkspaceId(ws.id);
                          setUserPinnedWorkspaceId(null);
                          setActiveSession(null);
                          setEvents([]);
                          setAllEvents([]);
                          setSubagents([]);
                          setActiveView("chat");
                        }}
                      >
                        <span className={`ws-dot ${isActiveWs ? "" : "muted"}`} />
                        <span>{ws.name}</span>
                      </button>
                      <span className={`local-pill ${ws.localOnly ? "" : "unlocked"}`}>
                        {ws.localOnly ? "Local-Only" : "Standard"}
                      </span>
                    </div>

                    {wsSessions.map((sess) => (
                      <button
                        type="button"
                        key={sess.id}
                        className={`session-item ${activeSession?.id === sess.id ? "active" : ""}`}
                        onClick={() => void handleOpenSession(sess.id)}
                      >
                        <span className="session-title">{sess.title}</span>
                        <span className="session-sub">{sess.modelId}</span>
                      </button>
                    ))}
                  </div>
                );
              })}
            </div>
          </div>

          <button
            type="button"
            className="capture-pill"
            data-testid="sidebar-evolve-pill"
            onClick={() => setShowEvolveDigest(true)}
            title="Evolve your agent with Skill Polishing and Modular Memory"
            style={
              evolveState.suggestions.length > 0
                ? {
                    borderColor: "rgba(96, 165, 250, 0.72)",
                    boxShadow: "0 0 14px rgba(59, 130, 246, 0.25)"
                  }
                : undefined
            }
          >
            <span className="capture-pill-left">
              <ThundercloudBoltIcon size={18} />
              <span>Evolve</span>
            </span>
            <span className="nav-badge">{evolveState.suggestions.length}</span>
          </button>
        </aside>

        {/* ==================== ZONE 2: CENTER STAGE ==================== */}
        <main className="center-stage">
          <StormBackdrop isStreaming={isStreaming} appearance={stormAppearance} />
          <header className="top-bar" data-testid="top-loadout-bar">
            <div className="loadout-bar-cluster">
              <div className="segmented" aria-label="Top Seed Mode">
                <button
                  type="button"
                  data-testid="top-seed-auto"
                  className={`seg-btn ${seedMode === "auto" ? "active" : ""}`}
                  onClick={() => handleSwitchToAutoSeed()}
                >
                  Auto-Seed
                </button>
                <button
                  type="button"
                  data-testid="top-seed-manual"
                  className={`seg-btn ${seedMode === "manual" ? "active" : ""}`}
                  onClick={() => setSeedMode("manual")}
                >
                  Manual-Seed
                </button>
              </div>

              <select
                aria-label="Target Hardware Node"
                className="loadout-select"
                value={activeNode?.id ?? ""}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setSelectedNodeId(nextId);
                  if (seedMode === "manual") {
                    setUserPinnedNodeId(nextId);
                  }
                }}
              >
                {primaryNodes.map((n) => {
                  const displayModel = liveModelByNodeId.has(n.id)
                    ? liveModelByNodeId.get(n.id)
                    : n.defaultModel;
                  return (
                    <option key={n.id} value={n.id}>
                      Node · {n.shortName} ({displayModel || "No model"})
                    </option>
                  );
                })}
              </select>

              {seedMode === "manual" && !isFreshUnstartedSession && (
                <select
                  aria-label="Manual-Seed Model"
                  className="loadout-select"
                  value={
                    selectedModelId && loadedModelsForActiveNode.includes(selectedModelId)
                      ? selectedModelId
                      : loadedModelsForActiveNode[0] ?? ""
                  }
                  onChange={(e) => {
                    setSelectedModelId(e.target.value);
                    setUserPinnedModelId(e.target.value);
                  }}
                >
                  {loadedModelsForActiveNode.length === 0 ? (
                    <option value="">No loaded models</option>
                  ) : (
                    loadedModelsForActiveNode.map((m) => (
                      <option key={m} value={m}>
                        Model: {m}
                      </option>
                    ))
                  )}
                </select>
              )}

              <select
                aria-label="Active Workspace"
                className="loadout-select"
                value={activeWorkspaceId}
                onChange={(e) => {
                  setActiveWorkspaceId(e.target.value);
                  setUserPinnedWorkspaceId(null);
                  setActiveSession(null);
                  setEvents([]);
                  setAllEvents([]);
                  setSubagents([]);
                }}
              >
                {(bootstrap?.workspaces ?? []).map((w) => (
                  <option key={w.id} value={w.id}>
                    Workspace: {w.name}
                  </option>
                ))}
              </select>

              {/* Surface 1: Top Session Loadout Bar Z-Bolt Checkbox Dropdowns */}
              <div className="dd-wrap">
                <button
                  type="button"
                  data-testid="top-skills-trigger"
                  className={`loadout-trigger ${openDropdown === "top-skills" ? "open" : ""}`}
                  onClick={() =>
                    setOpenDropdown((prev) => (prev === "top-skills" ? null : "top-skills"))
                  }
                >
                  <span>Skills</span>
                  <span className="loadout-count" data-testid="top-skills-count">
                    {effectiveActiveSkills.length}
                  </span>
                </button>
                {openDropdown === "top-skills" && (
                  <div className="checkbox-dropdown" data-testid="top-skills-menu">
                    <div className="dd-head">
                      <span className="dd-title">Skills</span>
                      <span className="dd-sub">Cache-aware Z-Bolt toggle</span>
                    </div>
                    <div className="dd-body">
                      <ZBoltLoadoutCheckboxList
                        surface="top"
                        kind="skill"
                        items={catalog.skills}
                        getStatus={getLoadoutStatus}
                        hasActiveKvPrefix={hasActiveKvPrefix}
                        onAction={(k, n, act) => void handleLoadoutAction(k, n, act)}
                      />
                    </div>
                    <div className="dd-foot">
                      <span>Tick ON appends safely · Untick offers KV choice</span>
                    </div>
                  </div>
                )}
              </div>

              <div className="dd-wrap">
                <button
                  type="button"
                  data-testid="top-memory-trigger"
                  className={`loadout-trigger ${openDropdown === "top-memory" ? "open" : ""}`}
                  onClick={() =>
                    setOpenDropdown((prev) => (prev === "top-memory" ? null : "top-memory"))
                  }
                >
                  <span>Memory</span>
                  <span className="loadout-count" data-testid="top-memory-count">
                    {effectiveActiveMemories.length}
                  </span>
                </button>
                {openDropdown === "top-memory" && (
                  <div className="checkbox-dropdown" data-testid="top-memory-menu">
                    <div className="dd-head">
                      <span className="dd-title">Memory Modules</span>
                      <span className="dd-sub">Cache-aware Z-Bolt toggle</span>
                    </div>
                    <div className="dd-body">
                      <ZBoltLoadoutCheckboxList
                        surface="top"
                        kind="memory"
                        items={catalog.memories}
                        getStatus={getLoadoutStatus}
                        hasActiveKvPrefix={hasActiveKvPrefix}
                        onAction={(k, n, act) => void handleLoadoutAction(k, n, act)}
                      />
                    </div>
                    <div className="dd-foot">
                      <span>Synced live with Composer &amp; Inspector Matrix</span>
                    </div>
                  </div>
                )}
              </div>

              <div className="dd-wrap">
                <button
                  type="button"
                  data-testid="top-mcp-trigger"
                  className={`loadout-trigger ${openDropdown === "top-mcp" ? "open" : ""}`}
                  onClick={() =>
                    setOpenDropdown((prev) => (prev === "top-mcp" ? null : "top-mcp"))
                  }
                >
                  <span>MCP</span>
                  <span className="loadout-count" data-testid="top-mcp-count">
                    {effectiveActiveMcpServers.length}
                  </span>
                </button>
                {openDropdown === "top-mcp" && (
                  <div className="checkbox-dropdown" data-testid="top-mcp-menu">
                    <div className="dd-head">
                      <span className="dd-title">MCP Servers</span>
                      <span className="dd-sub">Append-only Z-Bolt toggle</span>
                    </div>
                    <div className="dd-body">
                      <ZBoltLoadoutCheckboxList
                        surface="top"
                        kind="mcp"
                        items={enabledMcpServers}
                        getStatus={getLoadoutStatus}
                        hasActiveKvPrefix={hasActiveKvPrefix}
                        onAction={(k, n, act) => void handleLoadoutAction(k, n, act)}
                        emptyLabel="No enabled MCP Servers. Enable one in MCP Servers."
                      />
                    </div>
                    <div className="dd-foot">
                      <span>Synced live with Composer &amp; Inspector Matrix</span>
                    </div>
                  </div>
                )}
              </div>

              {activeSession?.complexity && (
                <span
                  className={`complexity-badge ${activeSession.complexity}`}
                  data-testid="session-complexity-badge"
                >
                  {activeSession.complexity}
                </span>
              )}

              <span
                className={`kv-pill ${effectiveKvReset ? "reset" : ""}`}
                data-testid="kv-status-pill"
              >
                {effectiveKvReset ? "KV Reset (Rebuilt)" : "ENVIRONMENT.md Loaded"}
              </span>
            </div>

            <div className="top-bar-right">
              <button
                type="button"
                className={`drawer-toggle-btn ${autoPlayAudio ? "active" : ""}`}
                data-testid="auto-play-audio-toggle"
                aria-label="Auto-play audio"
                aria-pressed={autoPlayAudio}
                onClick={() => void handleToggleAutoPlayAudio()}
                title="Automatically play synthesized TTS audio clips when assistant replies"
              >
                {autoPlayAudio ? "🔊 Auto-play: ON" : "🔈 Auto-play: OFF"}
              </button>
              <span className="mono-meta">Policy: {effectivePolicy}</span>
              <button
                type="button"
                className={`drawer-toggle-btn ${inspectorOpen ? "active" : ""}`}
                onClick={() => setInspectorOpen((v) => !v)}
              >
                Inspector
              </button>
            </div>
          </header>

          {connectionError && (
            <div style={{ padding: "14px 24px 0" }}>
              <div className="error-banner" role="alert">
                <strong>ACP Connection Error:</strong> {connectionError}. Update your Agent Host
                access token in Settings.
              </div>
            </div>
          )}

          {activeView === "chat" && (
            <>
              <div className="chat-scroll">
                <div className="chat-column">
                  <div className="session-banner">
                    <div>
                      <h1>{activeSession?.title ?? `New Session in ${activeWorkspaceId}`}</h1>
                      <div className="session-banner-meta">
                        <span>{activeWorkspaceId}</span>
                        <span>·</span>
                        <span
                          className={`local-pill ${activeWorkspace?.localOnly ? "" : "unlocked"}`}
                        >
                          {activeWorkspace?.localOnly ? "Local-Only" : "Cloud Opt-in"}
                        </span>
                        <span>·</span>
                        <span className="mono-meta">
                          {activeNode
                            ? `${activeNode.name} (${
                                activeSession?.modelId ??
                                liveModelByNodeId.get(activeNode.id) ??
                                activeNode.defaultModel
                              })`
                            : "Connecting..."}
                        </span>
                        {activeSession?.routeTrace && (
                          <>
                            <span>·</span>
                            <span className="mono-meta" data-testid="router-trace-summary">
                              Auto-Seed ({activeSession.routeTrace.latencyMs}ms)
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => resetDraftForNewChat()}
                    >
                      + New Chat
                    </button>
                  </div>

                  {events.map((ev) => {
                    if (ev.kind === "compaction") {
                      return (
                        <CompactionDivider
                          key={ev.id}
                          event={ev}
                          onInspectTranscript={(childId) => setInspectingSubagentId(childId)}
                        />
                      );
                    }
                    const siblings = childrenByParent.get(ev.parentId ?? null) ?? [];
                    const siblingIndex = siblings.findIndex((s) => s.id === ev.id);
                    const hasSiblingBranches = siblings.length > 1 && siblingIndex >= 0;

                    return ev.role === "user" ? (
                      <div className="msg" key={ev.id}>
                        <div className="msg-user">
                          {hasSiblingBranches && (
                            <div style={{ marginBottom: 6, display: "flex", justifyContent: "flex-end" }}>
                              <button
                                type="button"
                                className="answer-action-btn"
                                title="Switch between conversation branches"
                                onClick={() => void handleCycleSiblingBranch(ev)}
                              >
                                ⑂ Branch {siblingIndex + 1}/{siblings.length}
                              </button>
                            </div>
                          )}
                          {ev.attachments && ev.attachments.length > 0 && (
                            <div className="msg-attachments-row" data-testid="msg-user-attachments">
                              {ev.attachments.map((att) =>
                                att.kind === "image" && att.dataBase64 ? (
                                  <img
                                    key={att.id}
                                    className="msg-attachment-image"
                                    src={`data:${att.mimeType || "image/png"};base64,${att.dataBase64}`}
                                    alt={att.name}
                                    title={att.name}
                                  />
                                ) : (
                                  <div key={att.id} className="attachment-chip">
                                    <span aria-hidden="true">📄</span>
                                    <div className="attachment-chip-meta">
                                      <span className="attachment-chip-name">{att.name}</span>
                                      {att.sizeBytes !== undefined && (
                                        <span className="attachment-chip-size">
                                          {formatAttachmentBytes(att.sizeBytes)}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                )
                              )}
                            </div>
                          )}
                          {ev.text && <div className="msg-user-text">{ev.text}</div>}
                        </div>
                      </div>
                    ) : (
                      <div className="msg msg-assistant" key={ev.id}>
                        <div className="msg-assistant-header">
                          <div className="avatar-ai" data-testid="assistant-zbolt-avatar">
                            <ZBoltIcon size={14} />
                          </div>
                          <strong>Zivatron</strong>
                          <span className="mono-meta">
                            {ev.nodeId ?? activeNode?.id} · {ev.modelId ?? activeNode?.defaultModel}
                          </span>
                          {hasSiblingBranches && (
                            <button
                              type="button"
                              className="answer-action-btn"
                              title="Switch between conversation branches"
                              onClick={() => void handleCycleSiblingBranch(ev)}
                            >
                              ⑂ Branch {siblingIndex + 1}/{siblings.length}
                            </button>
                          )}
                        </div>
                        {toolTraceByAssistantId.get(ev.id) && (
                          <details
                            data-testid="turn-tool-activity"
                            style={{
                              fontSize: "12px",
                              color: "var(--text-secondary)",
                              background: "rgba(15, 23, 42, 0.52)",
                              border: "1px solid var(--border-subtle)",
                              borderRadius: "8px",
                              padding: "7px 10px"
                            }}
                          >
                            <summary
                              style={{
                                cursor: "pointer",
                                fontFamily: "var(--font-mono)",
                                fontSize: "11px"
                              }}
                            >
                              Tool activity ({toolTraceByAssistantId.get(ev.id)!.length}{" "}
                              {toolTraceByAssistantId.get(ev.id)!.length === 1 ? "call" : "calls"})
                            </summary>
                            <div
                              style={{
                                marginTop: 6,
                                display: "flex",
                                flexDirection: "column",
                                gap: 6
                              }}
                            >
                              {toolTraceByAssistantId.get(ev.id)!.map((st) => (
                                <div
                                  key={st.id}
                                  style={{
                                    padding: "5px 8px",
                                    borderRadius: "6px",
                                    background: "rgba(9, 13, 23, 0.65)",
                                    border: "1px solid var(--border-subtle)"
                                  }}
                                >
                                  <div
                                    className="mono-meta"
                                    style={{
                                      color: st.isError ? "var(--amber)" : "var(--accent-light)",
                                      overflowWrap: "anywhere"
                                    }}
                                  >
                                    {st.isError ? "⚠" : "✓"} {st.toolName} {st.argsPreview}
                                  </div>
                                  {st.outputPreview && (
                                    <div
                                      className="mono-meta"
                                      style={{
                                        marginTop: 3,
                                        whiteSpace: "pre-wrap",
                                        overflowWrap: "anywhere"
                                      }}
                                    >
                                      {st.outputPreview}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          </details>
                        )}
                        {subagentsPlacement.byAssistantId.get(ev.id) && (
                          <div className="subagent-cards-stack">
                            {subagentsPlacement.byAssistantId.get(ev.id)!.map((sub) => (
                              <SubagentCard
                                key={sub.childSessionId}
                                subagent={sub}
                                expanded={Boolean(expandedSubagentIds[sub.childSessionId])}
                                onToggleExpand={toggleSubagentExpanded}
                                onInspectTranscript={(target) =>
                                  setInspectingSubagentId(target.childSessionId)
                                }
                              />
                            ))}
                          </div>
                        )}
                        <div className="assistant-prose">{ev.text}</div>
                        {ev.audioClips && ev.audioClips.length > 0 && (
                          <InlineTtsAudioPlayer
                            clips={ev.audioClips}
                            httpBaseUrl={httpBaseUrl}
                            token={token}
                            autoPlayAudio={autoPlayAudio}
                          />
                        )}
                        <div className="answer-actions">
                          <button
                            type="button"
                            className="answer-action-btn"
                            onClick={() => void handleBranchFrom(ev.id)}
                          >
                            ⑂ Branch from here
                          </button>
                          <button
                            type="button"
                            className="answer-action-btn"
                            onClick={() =>
                              void handleStartEvolveCapture({
                                kind: "memory",
                                sourceEventId: ev.id
                              })
                            }
                          >
                            Save to Memory
                          </button>
                          <button
                            type="button"
                            className="answer-action-btn"
                            onClick={() =>
                              void handleStartEvolveCapture({
                                kind: "skill",
                                sourceEventId: ev.id
                              })
                            }
                          >
                            Save or Polish Skill
                          </button>
                        </div>
                      </div>
                    );
                  })}

                  {recoveredTrailingToolSteps.length > 0 && (
                    <div className="msg msg-assistant" data-testid="recovered-tool-activity">
                      <div className="msg-assistant-header">
                        <div className="avatar-ai">
                          <ZBoltIcon size={14} />
                        </div>
                        <strong>Zivatron</strong>
                        <span className="mono-meta" style={{ color: "var(--amber)" }}>
                          Fail-closed session recovery ({recoveredTrailingToolSteps.length}{" "}
                          {recoveredTrailingToolSteps.length === 1 ? "tool call" : "tool calls"}{" "}
                          recovered)
                        </span>
                      </div>
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                          padding: "7px 10px",
                          borderRadius: "8px",
                          background: "rgba(15, 23, 42, 0.52)",
                          border: "1px solid var(--border-subtle)"
                        }}
                      >
                        {recoveredTrailingToolSteps.map((st) => (
                          <div key={st.id} className="mono-meta" style={{ overflowWrap: "anywhere" }}>
                            <div style={{ color: "var(--amber)" }}>
                              ⚠ {st.toolName} {st.argsPreview}
                            </div>
                            <div style={{ marginTop: 3, whiteSpace: "pre-wrap" }}>
                              {st.outputPreview}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {isStreaming && (
                    <div
                      className={`msg msg-assistant ${!hasPendingApproval ? "working-glitz" : ""}`}
                      data-testid="streaming-assistant-card"
                    >
                      <div className="msg-assistant-header">
                        <div
                          className={`avatar-ai ${!hasPendingApproval ? "zbolt-working" : ""}`}
                          data-testid="assistant-zbolt-avatar"
                        >
                          <ZBoltIcon size={14} />
                        </div>
                        <strong>Zivatron</strong>
                        <span className="mono-meta">
                          {activeNode?.shortName} ·{" "}
                          {hasPendingApproval
                            ? "⏸ Waiting for tool approval below…"
                            : streamingThinking && !streamingText
                              ? "Thinking…"
                              : "Streaming…"}
                        </span>
                      </div>
                      {streamingThinking && (
                        <details
                          data-testid="streaming-reasoning-details"
                          open={streamingThinkingOpen}
                          style={{
                            fontSize: "12px",
                            color: "var(--text-secondary)",
                            background: "rgba(15, 23, 42, 0.55)",
                            border: "1px solid var(--border-subtle)",
                            borderRadius: "8px",
                            padding: "8px 10px"
                          }}
                        >
                          <summary
                            onClick={(e) => {
                              e.preventDefault();
                              userToggledThinkingRef.current = true;
                              setStreamingThinkingOpen((prev) => !prev);
                            }}
                            style={{
                              cursor: "pointer",
                              fontFamily: "var(--font-mono)",
                              fontSize: "11px"
                            }}
                          >
                            Reasoning trace ({streamingThinking.length} chars)
                          </summary>
                          <div style={{ marginTop: 6, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                            {streamingThinking}
                          </div>
                        </details>
                      )}
                      {liveToolSteps.length > 0 && (
                        <div
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                            fontSize: "11.5px",
                            fontFamily: "var(--font-mono)",
                            padding: "6px 10px",
                            borderRadius: "8px",
                            background: "rgba(15, 23, 42, 0.55)",
                            border: "1px solid var(--border-subtle)"
                          }}
                        >
                          {liveToolSteps.map((st) => (
                            <div key={st.callId} style={{ overflowWrap: "anywhere" }}>
                              {st.status === "running"
                                ? `⚡ Running ${st.toolName}…`
                                : st.status === "error"
                                  ? `⚠ ${st.toolName} returned warning/error`
                                  : `✓ ${st.toolName} completed`}
                            </div>
                          ))}
                        </div>
                      )}
                      {subagentsPlacement.unattached.length > 0 && (
                        <div className="subagent-cards-stack">
                          {subagentsPlacement.unattached.map((sub) => (
                            <SubagentCard
                              key={sub.childSessionId}
                              subagent={sub}
                              expanded={Boolean(expandedSubagentIds[sub.childSessionId])}
                              onToggleExpand={toggleSubagentExpanded}
                              onInspectTranscript={(target) =>
                                setInspectingSubagentId(target.childSessionId)
                              }
                            />
                          ))}
                        </div>
                      )}
                      <div className="assistant-prose">
                        {streamingText ||
                          (hasPendingApproval
                            ? "⏸ Waiting for tool approval below…"
                            : streamingThinking
                              ? "Formulating response…"
                              : "Routing & generating response…")}
                      </div>
                    </div>
                  )}

                  {unresolvedApprovals.length > 0 && (
                    <div
                      ref={bottomApprovalAnchorRef}
                      style={{ display: "flex", flexDirection: "column", gap: 10 }}
                    >
                      {unresolvedApprovals.map((approval) => (
                        <ToolApprovalCard
                          key={approval.id}
                          approval={approval}
                          resolvedDecision={resolvedApprovals[approval.id]}
                          busy={resolvingApprovalId === approval.id}
                          onDecide={(id, decision) => void handleToolApprovalDecision(id, decision)}
                        />
                      ))}
                    </div>
                  )}

                  {!isStreaming && subagentsPlacement.unattached.length > 0 && (
                    <div className="subagent-cards-stack">
                      {subagentsPlacement.unattached.map((sub) => (
                        <SubagentCard
                          key={sub.childSessionId}
                          subagent={sub}
                          expanded={Boolean(expandedSubagentIds[sub.childSessionId])}
                          onToggleExpand={toggleSubagentExpanded}
                          onInspectTranscript={(target) =>
                            setInspectingSubagentId(target.childSessionId)
                          }
                        />
                      ))}
                    </div>
                  )}

                  {turnError && (
                    <div className="error-banner" role="alert">
                      <strong>Turn Error:</strong> {turnError}
                    </div>
                  )}
                </div>
              </div>

              <div className="composer-outer">
                <div
                  className={`composer-card ${isStreaming ? "composer-busy" : ""}`}
                  data-testid={isStreaming ? "busy-turn-composer" : undefined}
                >
                  <div className="composer-top-row">
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      {isFreshUnstartedSession && (
                        <div className="segmented" aria-label="Composer Seed Mode">
                          <button
                            type="button"
                            data-testid="composer-seed-auto"
                            className={`seg-btn ${seedMode === "auto" ? "active" : ""}`}
                            onClick={() => handleSwitchToAutoSeed()}
                          >
                            Auto-Seed
                          </button>
                          <button
                            type="button"
                            data-testid="composer-seed-manual"
                            className={`seg-btn ${seedMode === "manual" ? "active" : ""}`}
                            onClick={() => setSeedMode("manual")}
                          >
                            Manual-Seed
                          </button>
                        </div>
                      )}

                      <span className="mono-meta">
                        {isStreaming ? (
                          <span className="busy-status-indicator">
                            ⚡ Turn Running · Enter = Steer
                            {pendingSteerNote ? " · Steer pending active tool…" : ""}
                          </span>
                        ) : (
                          <>
                            {seedMode === "auto" ? "Auto-Seed" : "Manual-Seed"} · Prefix: ENVIRONMENT.md
                            {activeWorkspace?.hasAgentsMd ? " + Workspace AGENTS.md" : ""}
                          </>
                        )}
                      </span>
                    </div>

                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      {activeDraftingEvolveItem && (
                        <button
                          type="button"
                          data-testid="composer-evolve-drafting-pill"
                          className="evolve-drafting-pill working-glitz"
                          onClick={() => setActiveEvolveDraft(activeDraftingEvolveItem)}
                          title="Click to inspect background Evolve draft progress"
                        >
                          <span
                            className="avatar-ai zbolt-working"
                            style={{ width: 18, height: 18, borderRadius: 5 }}
                          >
                            <ZBoltIcon size={11} />
                          </span>
                          <span>
                            Drafting with {activeDraftingEvolveItem.skillUsed} on{" "}
                            {bootstrap?.nodes.find((n) => n.id === activeDraftingEvolveItem.nodeId)
                              ?.shortName ?? activeDraftingEvolveItem.nodeId}
                            …
                          </span>
                        </button>
                      )}

                      <div className="dd-wrap">
                        <button
                          type="button"
                          data-testid="composer-memory-trigger"
                          className={`mini-pill-btn ${openDropdown === "composer-memory" ? "open" : ""}`}
                          onClick={() =>
                            setOpenDropdown((prev) =>
                              prev === "composer-memory" ? null : "composer-memory"
                            )
                          }
                        >
                          <span>Memory</span>
                          <span className="loadout-count" data-testid="composer-memory-count">
                            {effectiveActiveMemories.length}
                          </span>
                          <span style={{ fontSize: 10, color: "var(--text-muted)" }}>▾</span>
                        </button>
                        {openDropdown === "composer-memory" && (
                          <div
                            className="checkbox-dropdown upward"
                            data-testid="composer-memory-menu"
                            style={{ right: 0, left: "auto" }}
                          >
                            <div className="dd-head">
                              <span className="dd-title">Memory Modules</span>
                              <span className="dd-sub">Cache-aware Z-Bolt</span>
                            </div>
                            <div className="dd-body">
                              <ZBoltLoadoutCheckboxList
                                surface="composer"
                                kind="memory"
                                items={catalog.memories}
                                getStatus={getLoadoutStatus}
                                hasActiveKvPrefix={hasActiveKvPrefix}
                                onAction={(k, n, act) => void handleLoadoutAction(k, n, act)}
                              />
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="dd-wrap">
                        <button
                          type="button"
                          data-testid="composer-skills-trigger"
                          className={`mini-pill-btn ${openDropdown === "composer-skills" ? "open" : ""}`}
                          onClick={() =>
                            setOpenDropdown((prev) =>
                              prev === "composer-skills" ? null : "composer-skills"
                            )
                          }
                        >
                          <span>Skill</span>
                          <span className="loadout-count" data-testid="composer-skills-count">
                            {effectiveActiveSkills.length}
                          </span>
                          <span style={{ fontSize: 10, color: "var(--text-muted)" }}>▾</span>
                        </button>
                        {openDropdown === "composer-skills" && (
                          <div
                            className="checkbox-dropdown upward"
                            data-testid="composer-skills-menu"
                            style={{ right: 0, left: "auto" }}
                          >
                            <div className="dd-head">
                              <span className="dd-title">Skills</span>
                              <span className="dd-sub">Cache-aware Z-Bolt</span>
                            </div>
                            <div className="dd-body">
                              <ZBoltLoadoutCheckboxList
                                surface="composer"
                                kind="skill"
                                items={catalog.skills}
                                getStatus={getLoadoutStatus}
                                hasActiveKvPrefix={hasActiveKvPrefix}
                                onAction={(k, n, act) => void handleLoadoutAction(k, n, act)}
                              />
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="dd-wrap">
                        <button
                          type="button"
                          data-testid="composer-evolve-btn"
                          aria-label={
                            activeSessionSuggestion
                              ? `Capture and Evolve: ${activeSessionSuggestion.reason}`
                              : "Capture and Evolve session"
                          }
                          className="answer-action-btn"
                          disabled={!activeSession}
                          onClick={() =>
                            setOpenDropdown((prev) =>
                              prev === "composer-evolve" ? null : "composer-evolve"
                            )
                          }
                          title={
                            activeSessionSuggestion
                              ? `Evolve suggested: ${activeSessionSuggestion.reason}`
                              : "Draft or update a Memory Module or Skill from this session"
                          }
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            maxWidth: 320,
                            ...(activeSessionSuggestion
                              ? {
                                  borderColor: "rgba(96, 165, 250, 0.8)",
                                  background: "rgba(37, 99, 235, 0.22)",
                                  color: "#DBEAFE"
                                }
                              : {})
                          }}
                        >
                          <span style={{ flexShrink: 0, display: "inline-flex" }}>
                            <ThundercloudBoltIcon size={16} />
                          </span>
                          <span
                            data-testid="composer-evolve-reason"
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap"
                            }}
                          >
                            {activeSessionSuggestion
                              ? `Evolve: ${activeSessionSuggestion.reason}`
                              : "Evolve"}
                          </span>
                          <span style={{ fontSize: 10, color: "var(--text-muted)", flexShrink: 0 }}>
                            ▾
                          </span>
                        </button>

                        {openDropdown === "composer-evolve" && (
                          <div
                            className="checkbox-dropdown upward"
                            data-testid="composer-evolve-menu"
                            style={{ right: 0, left: "auto", width: 344 }}
                          >
                            <div className="dd-head">
                              <span className="dd-title">Evolve Session Lesson</span>
                              <span className="dd-sub">Background Sub-Agent + Diff</span>
                            </div>
                            <div className="dd-body" style={{ gap: 8, padding: 10 }}>
                              {activeSessionSuggestion && (
                                <div
                                  data-testid="composer-evolve-suggested-action"
                                  style={{
                                    padding: "8px 10px",
                                    borderRadius: 8,
                                    background: "rgba(37, 99, 235, 0.16)",
                                    border: "1px solid rgba(96, 165, 250, 0.45)",
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: 6
                                  }}
                                >
                                  <div style={{ fontSize: 11.5, color: "#DBEAFE" }}>
                                    {activeSessionSuggestion.reason}
                                  </div>
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-xs"
                                    onClick={() =>
                                      void handleStartEvolveCapture({
                                        kind: activeSessionSuggestion.suggestedKind,
                                        scope: "workspace",
                                        sourceEventId: activeSessionSuggestion.turnEventId,
                                        suggestionId: activeSessionSuggestion.id,
                                        hint: activeSessionSuggestion.reason
                                      })
                                    }
                                  >
                                    Capture Suggested{" "}
                                    {activeSessionSuggestion.suggestedKind === "skill"
                                      ? "Skill"
                                      : "Memory"}
                                  </button>
                                </div>
                              )}

                              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                                <button
                                  type="button"
                                  data-testid="evolve-action-create-memory"
                                  className="btn btn-secondary"
                                  onClick={() =>
                                    void handleStartEvolveCapture({
                                      kind: "memory",
                                      scope: "workspace",
                                      suggestionId: activeSessionSuggestion?.id,
                                      hint: activeSessionSuggestion?.reason
                                    })
                                  }
                                >
                                  Create Memory
                                </button>
                                <button
                                  type="button"
                                  data-testid="evolve-action-create-skill"
                                  className="btn btn-secondary"
                                  onClick={() =>
                                    void handleStartEvolveCapture({
                                      kind: "skill",
                                      scope: "workspace",
                                      suggestionId: activeSessionSuggestion?.id,
                                      hint: activeSessionSuggestion?.reason
                                    })
                                  }
                                >
                                  Create Skill
                                </button>
                              </div>

                              <div
                                style={{
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: 5,
                                  paddingTop: 6,
                                  borderTop: "1px solid var(--border-subtle)"
                                }}
                              >
                                <span className="mono-meta">Update Existing Memory Module</span>
                                <div style={{ display: "flex", gap: 6 }}>
                                  <select
                                    aria-label="Select Memory to Update"
                                    className="loadout-select"
                                    style={{ flex: 1, fontSize: 11.5, padding: "4px 7px" }}
                                    disabled={userUpdatableMemories.length === 0}
                                    value={evolveUpdateMemoryKey}
                                    onChange={(e) => setEvolveUpdateMemoryKey(e.target.value)}
                                  >
                                    {userUpdatableMemories.length === 0 ? (
                                      <option value="">No existing memories</option>
                                    ) : (
                                      userUpdatableMemories.map((m) => (
                                        <option
                                          key={`${m.scope}::${m.name}`}
                                          value={`${m.scope}::${m.name}`}
                                        >
                                          {m.name} ({m.scope})
                                        </option>
                                      ))
                                    )}
                                  </select>
                                  <button
                                    type="button"
                                    data-testid="evolve-action-update-memory"
                                    className="btn btn-secondary"
                                    disabled={userUpdatableMemories.length === 0}
                                    onClick={() => {
                                      const [sc, nm] = evolveUpdateMemoryKey.split("::");
                                      void handleStartEvolveCapture({
                                        kind: "memory",
                                        scope: sc === "global" ? "global" : "workspace",
                                        ...(nm ? { targetName: nm } : {}),
                                        suggestionId: activeSessionSuggestion?.id,
                                        hint: activeSessionSuggestion?.reason
                                      });
                                    }}
                                  >
                                    Update Memory
                                  </button>
                                </div>
                              </div>

                              <div
                                style={{
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: 5,
                                  paddingTop: 6,
                                  borderTop: "1px solid var(--border-subtle)"
                                }}
                              >
                                <span className="mono-meta">Update Existing Skill</span>
                                <div style={{ display: "flex", gap: 6 }}>
                                  <select
                                    aria-label="Select Skill to Update"
                                    className="loadout-select"
                                    style={{ flex: 1, fontSize: 11.5, padding: "4px 7px" }}
                                    disabled={userUpdatableSkills.length === 0}
                                    value={evolveUpdateSkillKey}
                                    onChange={(e) => setEvolveUpdateSkillKey(e.target.value)}
                                  >
                                    {userUpdatableSkills.length === 0 ? (
                                      <option value="">No existing skills</option>
                                    ) : (
                                      userUpdatableSkills.map((s) => (
                                        <option
                                          key={`${s.scope}::${s.name}`}
                                          value={`${s.scope}::${s.name}`}
                                        >
                                          {s.name} ({s.scope})
                                        </option>
                                      ))
                                    )}
                                  </select>
                                  <button
                                    type="button"
                                    data-testid="evolve-action-update-skill"
                                    className="btn btn-secondary"
                                    disabled={userUpdatableSkills.length === 0}
                                    onClick={() => {
                                      const [sc, nm] = evolveUpdateSkillKey.split("::");
                                      void handleStartEvolveCapture({
                                        kind: "skill",
                                        scope: sc === "global" ? "global" : "workspace",
                                        ...(nm ? { targetName: nm } : {}),
                                        suggestionId: activeSessionSuggestion?.id,
                                        hint: activeSessionSuggestion?.reason
                                      });
                                    }}
                                  >
                                    Update Skill
                                  </button>
                                </div>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Surface 2: Pre-Session Manual-Seed Bar (shown only on fresh unstarted sessions so active sessions stay decluttered) */}
                  {isFreshUnstartedSession && seedMode === "manual" && (
                    <div className="manual-seed-row" data-testid="composer-manual-seed-bar">
                      <span className="manual-seed-label">Manual-Seed:</span>

                      <select
                        aria-label="Manual-Seed Workspace"
                        className="loadout-select"
                        style={{ padding: "3px 8px", fontSize: "11.5px" }}
                        value={activeWorkspaceId}
                        onChange={(e) => {
                          setActiveWorkspaceId(e.target.value);
                          setUserPinnedWorkspaceId(e.target.value);
                        }}
                      >
                        {(bootstrap?.workspaces ?? []).map((w) => (
                          <option key={w.id} value={w.id}>
                            WS: {w.name}
                          </option>
                        ))}
                      </select>

                      <select
                        aria-label="Manual-Seed Hardware Node"
                        className="loadout-select"
                        style={{ padding: "3px 8px", fontSize: "11.5px" }}
                        value={activeNode?.id ?? ""}
                        onChange={(e) => {
                          setSelectedNodeId(e.target.value);
                          setUserPinnedNodeId(e.target.value);
                        }}
                      >
                        {primaryNodes.map((n) => (
                          <option key={n.id} value={n.id}>
                            Node: {n.shortName}
                          </option>
                        ))}
                      </select>

                      <select
                        aria-label="Manual-Seed Model"
                        className="loadout-select"
                        style={{ padding: "3px 8px", fontSize: "11.5px" }}
                        value={
                          selectedModelId && loadedModelsForActiveNode.includes(selectedModelId)
                            ? selectedModelId
                            : loadedModelsForActiveNode[0] ?? ""
                        }
                        onChange={(e) => {
                          setSelectedModelId(e.target.value);
                          setUserPinnedModelId(e.target.value);
                        }}
                      >
                        {loadedModelsForActiveNode.length === 0 ? (
                          <option value="">No loaded models</option>
                        ) : (
                          loadedModelsForActiveNode.map((m) => (
                            <option key={m} value={m}>
                              Model: {m}
                            </option>
                          ))
                        )}
                      </select>

                      <select
                        aria-label="Manual-Seed Operating Mode"
                        className="loadout-select"
                        style={{ padding: "3px 8px", fontSize: "11.5px" }}
                        value={selectedOperatingMode}
                        onChange={(e) => {
                          setSelectedOperatingMode(e.target.value);
                          setUserPinnedOperatingMode(e.target.value);
                        }}
                      >
                        {catalog.operatingModes.map((mode) => (
                          <option key={mode} value={mode}>
                            Mode: {mode}
                          </option>
                        ))}
                      </select>

                      <div className="dd-wrap">
                        <button
                          type="button"
                          data-testid="composer-mcp-trigger"
                          className="mini-pill-btn"
                          onClick={() =>
                            setOpenDropdown((prev) =>
                              prev === "composer-mcp" ? null : "composer-mcp"
                            )
                          }
                        >
                          MCP (<span data-testid="composer-mcp-count">{effectiveActiveMcpServers.length}</span>) ▾
                        </button>
                        {openDropdown === "composer-mcp" && (
                          <div
                            className="checkbox-dropdown upward"
                            data-testid="composer-mcp-menu"
                          >
                            <div className="dd-head">
                              <span className="dd-title">Manual-Seed MCP Servers</span>
                              <span className="dd-sub">Append-only Z-Bolt</span>
                            </div>
                            <div className="dd-body">
                              <ZBoltLoadoutCheckboxList
                                surface="composer"
                                kind="mcp"
                                items={enabledMcpServers}
                                getStatus={getLoadoutStatus}
                                hasActiveKvPrefix={hasActiveKvPrefix}
                                onAction={(k, n, act) => void handleLoadoutAction(k, n, act)}
                                emptyLabel="No enabled MCP Servers."
                              />
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {queuedFollowUps.length > 0 && (
                    <div className="queued-followups-pill" data-testid="queued-followups-pill">
                      <div className="queued-followups-head">
                        <strong>
                          {queuedFollowUps.length}{" "}
                          {queuedFollowUps.length === 1 ? "Follow-Up Queued" : "Follow-Ups Queued"}
                        </strong>
                        <span className="mono-meta">
                          Drains together as 1 combined turn when active turn finishes
                        </span>
                      </div>
                      <div className="queued-followups-preview-list">
                        {queuedFollowUps.map((item, idx) => (
                          <span className="queued-followup-chip" key={`${idx}-${item}`}>
                            {idx + 1}. {item.length > 72 ? `${item.slice(0, 69)}...` : item}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {attachments.length > 0 && (
                    <div className="composer-attachments-bar" data-testid="composer-attachments-bar">
                      {attachments.map((att) => (
                        <div className="attachment-chip" key={att.id}>
                          {att.kind === "image" && att.dataBase64 ? (
                            <img
                              className="attachment-thumb"
                              src={`data:${att.mimeType || "image/png"};base64,${att.dataBase64}`}
                              alt={att.name}
                            />
                          ) : (
                            <span aria-hidden="true">📄</span>
                          )}
                          <div className="attachment-chip-meta">
                            <span className="attachment-chip-name">{att.name}</span>
                            {att.sizeBytes !== undefined && (
                              <span className="attachment-chip-size">
                                {formatAttachmentBytes(att.sizeBytes)}
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="attachment-remove-btn"
                            aria-label={`Remove ${att.name}`}
                            onClick={() =>
                              setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                            }
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="composer-input-row">
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      accept="image/*,.txt,.md,.json,.csv,.ts,.tsx,.js,.jsx,.py,.html,.css,.xml,.yaml,.yml,.log"
                      data-testid="composer-file-input"
                      style={{ display: "none" }}
                      onChange={(e) => {
                        const selected = e.target.files ? Array.from(e.target.files) : [];
                        if (selected.length > 0) {
                          void handleAttachFiles(selected);
                        }
                        e.target.value = "";
                      }}
                    />
                    <button
                      type="button"
                      className="composer-attach-btn"
                      data-testid="composer-attach-btn"
                      aria-label="Attach file or image"
                      title="Attach file or image (or paste screenshot with Ctrl+V)"
                      disabled={isStreaming}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      +
                    </button>
                    <textarea
                      ref={composerTextareaRef}
                      className="composer-textarea"
                      rows={2}
                      placeholder={
                        isStreaming
                          ? "Ask Zivatron — press Enter to Steer active turn, or click Queue Follow-Up…"
                          : "Ask Zivatron… (Enter to send, Shift+Enter for newline, Ctrl+V to paste image)"
                      }
                      value={promptDraft}
                      onChange={(e) => setPromptDraft(e.target.value)}
                      onPaste={handleComposerPaste}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          if (isStreaming) {
                            void handleSteer();
                          } else {
                            void handleSendPrompt();
                          }
                        }
                      }}
                    />
                    <VoiceDictationButton
                      disabled={false}
                      onTranscribe={async (input) => {
                        const client = clientRef.current;
                        if (!client) throw new Error("ACP client not connected");
                        return client.transcribeAudio({
                          ...input,
                          workspaceId: activeWorkspaceId,
                          sessionId: activeSession?.id
                        });
                      }}
                      onTranscript={(text) => {
                        setPromptDraft((prev) =>
                          prev.trim().length > 0 ? `${prev.trimEnd()} ${text}` : text
                        );
                      }}
                      onError={(msg) => setTurnError(msg)}
                    />
                    {isStreaming ? (
                      <div className="busy-controls-cluster">
                        <button
                          type="button"
                          className={`busy-action-btn busy-steer-btn ${!promptDraft.trim() ? "is-empty-draft" : ""}`}
                          data-testid="busy-steer-btn"
                          aria-disabled={!promptDraft.trim()}
                          onClick={() => void handleSteer()}
                          title={
                            !promptDraft.trim()
                              ? "Type or dictate a message first to steer after the active tool call"
                              : "Inject steering message right after the active tool call finishes (Enter)"
                          }
                        >
                          <ZBoltSendIcon size={15} />
                          <span>Steer</span>
                          <span className="busy-kbd">↵</span>
                        </button>
                        <button
                          type="button"
                          className={`busy-action-btn busy-queue-btn ${!promptDraft.trim() ? "is-empty-draft" : ""}`}
                          data-testid="busy-queue-followup-btn"
                          aria-disabled={!promptDraft.trim()}
                          onClick={() => void handleQueueFollowUp()}
                          title={
                            !promptDraft.trim()
                              ? "Type or dictate a message first to queue a follow-up turn"
                              : "Batch follow-up message to drain together after the active turn completes"
                          }
                        >
                          <span>Queue Follow-Up</span>
                          <span
                            className="busy-count-badge"
                            data-testid="followup-count-badge"
                          >
                            {queuedFollowUps.length}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="busy-action-btn busy-interrupt-btn"
                          data-testid="busy-interrupt-btn"
                          onClick={() => void handleInterruptNow()}
                          title="Immediately cancel generation and active tool subprocesses"
                        >
                          <span>Interrupt Now</span>
                        </button>
                      </div>
                    ) : (
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        {hasActiveAsyncSubagents && (
                          <button
                            type="button"
                            className="busy-action-btn busy-interrupt-btn"
                            data-testid="busy-interrupt-btn"
                            onClick={() => void handleInterruptNow()}
                            title="Cancel active background sub-agents"
                          >
                            <span>Interrupt Now</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="send-btn"
                          aria-label="Send message"
                          disabled={!promptDraft.trim() && attachments.length === 0}
                          onClick={() => void handleSendPrompt()}
                        >
                          <ZBoltSendIcon size={18} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="hw-status-bar">
                <div>
                  <span className="status-dot dot-green" />
                  {activeNode
                    ? `${activeNode.name} · ${activeNode.endpoint}`
                    : "Awaiting Hardware Node"}
                </div>
                <div>SQLite WAL Event Tree · ACP v1</div>
              </div>
            </>
          )}

          {activeView === "nodes" && (
            <NodesView
              nodes={bootstrap?.nodes ?? []}
              telemetry={telemetry}
              onProbePorts={async (input) => {
                const client = clientRef.current;
                if (!client) return [];
                const res = await client.probePorts(input);
                return res.discovered;
              }}
              onDetectEndpoint={async (endpoint, apiKey) => {
                const client = clientRef.current;
                if (!client) {
                  return { endpoint, reachable: false, loadedModels: [], error: "Not connected" };
                }
                return client.detectNodeEndpoint(endpoint, apiKey);
              }}
              onUpsertNode={async (node) => {
                const client = clientRef.current;
                if (!client) return;
                const res = await client.upsertNode(node);
                setBootstrap((prev) => (prev ? { ...prev, nodes: res.nodes } : prev));
                setTelemetry(res.telemetry);
                setSelectedNodeId(res.node.id);
              }}
              onDeleteNode={async (nodeId) => {
                const client = clientRef.current;
                if (!client) return;
                const res = await client.deleteNode(nodeId);
                setBootstrap((prev) => (prev ? { ...prev, nodes: res.nodes } : prev));
                setTelemetry(res.telemetry);
                if (selectedNodeId === nodeId) {
                  setSelectedNodeId(res.nodes[0]?.id ?? "");
                }
              }}
              onPollFleet={async () => {
                const client = clientRef.current;
                if (!client) return;
                const res = await client.pollFleetModels();
                setBootstrap((prev) => (prev ? { ...prev, nodes: res.nodes } : prev));
                setTelemetry(res.telemetry);
                return res.telemetry;
              }}
            />
          )}

          {activeView === "skills" && (
            <SkillsMemoryView
              client={clientRef.current}
              workspaceId={activeWorkspaceId}
              homeDir={bootstrap?.homeDir}
            />
          )}

          {activeView === "mcp" && (
            <McpServersPanel
              servers={bootstrap?.mcpServers ?? []}
              onToggleTemplate={async (templateId, enabled) => {
                const client = clientRef.current;
                if (!client) return;
                const res = await client.toggleMcpTemplate(templateId, enabled);
                setBootstrap((prev) => (prev ? { ...prev, mcpServers: res.servers } : prev));
              }}
              onUpsertServer={async (payload) => {
                const client = clientRef.current;
                if (!client) return;
                const res = await client.upsertMcpServer(payload);
                setBootstrap((prev) => (prev ? { ...prev, mcpServers: res.servers } : prev));
              }}
              onDeleteServer={async (serverId) => {
                const client = clientRef.current;
                if (!client) return;
                const res = await client.deleteMcpServer(serverId);
                setBootstrap((prev) => (prev ? { ...prev, mcpServers: res.servers } : prev));
              }}
              onExchangeOAuth={async (serverId, code) => {
                const client = clientRef.current;
                if (!client) return;
                const res = await client.exchangeMcpOAuth({ serverId, code });
                setBootstrap((prev) => (prev ? { ...prev, mcpServers: res.servers } : prev));
              }}
            />
          )}

          {activeView === "crons" && (
            <CronsView
              client={clientRef.current}
              crons={crons}
              runs={cronRuns}
              workspaces={bootstrap?.workspaces ?? []}
              primaryNodes={primaryNodes}
              skills={catalog.skills}
              memories={catalog.memories}
              mcpServers={enabledMcpServers}
              operatingModes={catalog.operatingModes}
              defaultWorkspaceId={activeWorkspaceId}
              defaultNodeId={activeNode?.id ?? ""}
              defaultModelId={selectedModelId || activeNode?.defaultModel || ""}
              onCronsChanged={(nextCrons, nextRuns) => {
                setCrons(nextCrons);
                if (nextRuns) setCronRuns(nextRuns);
              }}
              onOpenSession={(sessionId) => {
                void handleOpenSession(sessionId);
              }}
            />
          )}

          {activeView === "settings" && (
            <div className="page-scroll">
              <div className="page-container">
                <FleetHealthPreflightCard
                  nodeCount={bootstrap?.nodes.length ?? 0}
                  onRunPreflight={async () => {
                    const client = clientRef.current;
                    if (!client) {
                      throw new Error("ACP client not connected");
                    }
                    return await client.runRigPreflight();
                  }}
                />

                <SettingsPrivacyCards
                  activeWorkspace={activeWorkspace}
                  cloudConfirmationGate={
                    bootstrap?.config.cloudConfirmationGate ?? "once_per_session"
                  }
                  toolApprovalPolicy={effectivePolicy}
                  maxSubagentDepth={bootstrap?.config.maxSubagentDepth ?? 1}
                  onToggleWorkspaceLocalOnly={async (wsId, nextLocalOnly) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.updateWorkspace({ id: wsId, localOnly: nextLocalOnly });
                    setBootstrap((prev) => (prev ? { ...prev, workspaces: res.workspaces } : prev));
                    setTelemetry(res.telemetry);
                  }}
                  onChangeCloudGate={async (nextGate) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.updateConfig({ cloudConfirmationGate: nextGate });
                    setBootstrap((prev) => (prev ? { ...prev, config: res.config } : prev));
                  }}
                  onChangeMaxSubagentDepth={async (nextDepth) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.updateConfig({ maxSubagentDepth: nextDepth });
                    setBootstrap((prev) => (prev ? { ...prev, config: res.config } : prev));
                  }}
                />

                <ToolPolicySettings
                  globalPolicy={bootstrap?.config.toolApprovalPolicy ?? "balanced"}
                  globalUnrestrictedYolo={Boolean(bootstrap?.config.unrestrictedYolo)}
                  activeWorkspace={activeWorkspace}
                  onUpdateGlobalPolicy={(policy, unrestrictedYolo) =>
                    void handleUpdateGlobalPolicy(policy, unrestrictedYolo)
                  }
                  onUpdateWorkspaceOverride={(wsId, policy, unrestrictedYolo) =>
                    void handleUpdateWorkspaceOverride(wsId, policy, unrestrictedYolo)
                  }
                />

                <JevRouterSettingsCard
                  config={bootstrap?.config}
                  nodes={bootstrap?.nodes ?? []}
                  sidecars={bootstrap?.sidecars ?? []}
                  telemetry={telemetry}
                  agentHostHardware={bootstrap?.agentHostHardware}
                  distillationLogCount={bootstrap?.distillationLogCount ?? 0}
                  onUpdateRouterConfig={async (patch) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.updateConfig(patch);
                    setBootstrap((prev) =>
                      prev
                        ? {
                            ...prev,
                            config: res.config,
                            ...(res.sidecars ? { sidecars: res.sidecars } : {}),
                            ...(res.nodes ? { nodes: res.nodes } : {})
                          }
                        : prev
                    );
                    if (res.telemetry) {
                      setTelemetry(res.telemetry);
                    }
                  }}
                  onInstallSidecar={async (kind, overrides) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.installSidecar(kind, overrides);
                    setBootstrap((prev) =>
                      prev
                        ? { ...prev, sidecars: res.sidecars, nodes: res.nodes, config: res.config }
                        : prev
                    );
                    setTelemetry(res.telemetry);
                  }}
                  onProvisionSidecar={async (kind, overrides) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.provisionSidecar(kind, overrides);
                    setBootstrap((prev) =>
                      prev
                        ? { ...prev, sidecars: res.sidecars, nodes: res.nodes, config: res.config }
                        : prev
                    );
                    setTelemetry(res.telemetry);
                  }}
                  onRestartSidecar={async (kind) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.restartSidecar(kind);
                    setBootstrap((prev) =>
                      prev ? { ...prev, sidecars: res.sidecars, nodes: res.nodes } : prev
                    );
                    setTelemetry(res.telemetry);
                  }}
                  onStopSidecar={async (kind) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.stopSidecar(kind);
                    setBootstrap((prev) =>
                      prev ? { ...prev, sidecars: res.sidecars, nodes: res.nodes } : prev
                    );
                    setTelemetry(res.telemetry);
                  }}
                  onUninstallSidecar={async (kind) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.uninstallSidecar(kind);
                    setBootstrap((prev) =>
                      prev
                        ? { ...prev, sidecars: res.sidecars, nodes: res.nodes, config: res.config }
                        : prev
                    );
                    setTelemetry(res.telemetry);
                  }}
                  onExportJsonl={async () => {
                    const client = clientRef.current;
                    if (!client) {
                      throw new Error("ACP client not connected");
                    }
                    const exported = await client.exportRouterDistillationJsonl();
                    await refreshBootstrapState();
                    return exported;
                  }}
                />

                <WhisperSttSettingsCard
                  config={bootstrap?.config}
                  nodes={bootstrap?.nodes ?? []}
                  sidecars={bootstrap?.sidecars ?? []}
                  onUpdateSttConfig={async (patch) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.updateConfig(patch);
                    setBootstrap((prev) =>
                      prev
                        ? {
                            ...prev,
                            config: res.config,
                            ...(res.sidecars ? { sidecars: res.sidecars } : {}),
                            ...(res.nodes ? { nodes: res.nodes } : {})
                          }
                        : prev
                    );
                    if (res.telemetry) setTelemetry(res.telemetry);
                  }}
                  onInstallSidecar={async (kind) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.installSidecar(kind);
                    setBootstrap((prev) =>
                      prev
                        ? { ...prev, sidecars: res.sidecars, nodes: res.nodes, config: res.config }
                        : prev
                    );
                    setTelemetry(res.telemetry);
                  }}
                  onRestartSidecar={async (kind) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.restartSidecar(kind);
                    setBootstrap((prev) =>
                      prev ? { ...prev, sidecars: res.sidecars, nodes: res.nodes } : prev
                    );
                    setTelemetry(res.telemetry);
                  }}
                  onStopSidecar={async (kind) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.stopSidecar(kind);
                    setBootstrap((prev) =>
                      prev ? { ...prev, sidecars: res.sidecars, nodes: res.nodes } : prev
                    );
                    setTelemetry(res.telemetry);
                  }}
                  onUninstallSidecar={async (kind) => {
                    const client = clientRef.current;
                    if (!client) return;
                    const res = await client.uninstallSidecar(kind);
                    setBootstrap((prev) =>
                      prev
                        ? { ...prev, sidecars: res.sidecars, nodes: res.nodes, config: res.config }
                        : prev
                    );
                    setTelemetry(res.telemetry);
                  }}
                />

                <CompactionSettingsCard
                  preferInBandCompaction={preferInBandCompaction}
                  onTogglePreferInBand={(next) => void handleTogglePreferInBandCompaction(next)}
                />

                <div className="panel-card">
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 10,
                      flexWrap: "wrap"
                    }}
                  >
                    <div>
                      <strong style={{ fontSize: "14px" }}>Voice &amp; Audio Playback (STT / TTS)</strong>
                      <p className="mono-meta" style={{ marginTop: 4 }}>
                        Control whether inline TTS clips from the built-in <code>speak</code> tool
                        auto-play when assistant replies arrive.
                      </p>
                    </div>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                      <input
                        type="checkbox"
                        aria-label="Auto-play audio in Settings"
                        checked={autoPlayAudio}
                        onChange={() => void handleToggleAutoPlayAudio()}
                      />
                      <span>Auto-play audio</span>
                    </label>
                  </div>
                </div>

                <div className="panel-card">
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 10,
                      flexWrap: "wrap"
                    }}
                  >
                    <div>
                      <strong style={{ fontSize: "14px" }}>
                        First-Run Onboarding &amp; ENVIRONMENT.md Identity
                      </strong>
                      <p className="mono-meta" style={{ marginTop: 4 }}>
                        Update owner/organization identity, probe local LLM &amp; STT servers, or
                        re-run Managed Sidecar setup.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setShowSetupWizard(true)}
                    >
                      Open Setup Wizard
                    </button>
                  </div>
                </div>

                <StormSettingsCard
                  appearance={stormAppearance}
                  onChange={setStormAppearance}
                />

                <div className="panel-card">
                  <h3 style={{ fontSize: "14px" }}>Advanced · Remote Agent Host Connection</h3>
                  <p className="mono-meta">
                    Home Directory: {bootstrap?.homeDir ?? "~/.harness"} · Endpoint: {wsEndpoint}
                  </p>
                  <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <span style={{ fontSize: "12.5px", color: "var(--text-secondary)" }}>
                      Agent Host Access Token
                    </span>
                    <input
                      className="ws-create-input"
                      value={tokenDraft}
                      onChange={(e) => setTokenDraft(e.target.value)}
                    />
                  </label>
                  <div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => {
                        localStorage.setItem("zivatron_acp_token", tokenDraft);
                        setToken(tokenDraft);
                      }}
                    >
                      Reconnect ACP
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </main>

        {/* ==================== ZONE 3: COLLAPSIBLE RIGHT STACKED DUAL-PANEL INSPECTOR ==================== */}
        <aside
          className={`right-drawer ${inspectorOpen ? "" : "collapsed"}`}
          data-testid="right-inspector-drawer"
        >
          <div className="drawer-half rack-half">
            <div className="drawer-section-head">
              <span className="drawer-section-title">Live Hardware Rack</span>
              <span className="mono-meta">Environment Monitor</span>
            </div>
            <EnvironmentMonitorRack
              nodes={bootstrap?.nodes ?? []}
              telemetry={telemetry}
              activeNodeId={activeNode?.id}
              activeWorkspaceLocalOnly={Boolean(activeWorkspace?.localOnly)}
              isStreaming={isStreaming}
              onUpdateNode={async (patch) => {
                const client = clientRef.current;
                if (!client) return;
                const res = await client.upsertNode(patch);
                setBootstrap((prev) => (prev ? { ...prev, nodes: res.nodes } : prev));
                setTelemetry(res.telemetry);
              }}
            />
          </div>

          <div className="drawer-half matrix-half">
            <div className="drawer-section-head">
              <span className="drawer-section-title">Context &amp; Loadout Matrix</span>
              <span className="mono-meta" data-testid="matrix-active-summary">
                {effectiveKvReset
                  ? "KV Reset"
                  : `${effectiveActiveSkills.length + effectiveActiveMemories.length} active · KV Safe`}
              </span>
            </div>
            <div className="drawer-scroll">
              <ContextBudgetCard
                usedTokens={contextBudget.usedTokens}
                usedLabel={contextBudget.usedLabel}
                contextWindow={contextBudget.contextWindow}
                displayPct={contextBudget.displayPct}
                barWidthPct={contextBudget.barWidthPct}
                status={contextBudget.status}
                statusLabel={contextBudget.statusLabel}
                precomputedReady={contextBudget.precomputedReady}
                canCompact={Boolean(activeSession && events.some((e) => e.kind !== "compaction") && !isStreaming)}
                compacting={isManualCompacting}
                onCompactNow={() => void handleCompactNow()}
              />

              <div className="rack-card">
                <div className="rack-title">Active Prompt Prefix</div>
                <div className="mono-meta">1. ENVIRONMENT.md (Loaded)</div>
                <div className="mono-meta">
                  2. Operating Mode: {activeSession?.operatingMode ?? selectedOperatingMode}
                </div>
                <div className="mono-meta">
                  3. Workspace AGENTS.md ({activeWorkspace?.hasAgentsMd ? "Loaded" : "None"})
                </div>
              </div>

              {/* Surface 3: Right Inspector Z-Bolt Checkbox Loadout Matrix */}
              <div className="rack-card" data-testid="inspector-loadout-matrix">
                <div className="matrix-group-head">
                  <span>Skills</span>
                  <span className="mono-meta" data-testid="inspector-skills-count">
                    {effectiveActiveSkills.length}/{catalog.skills.length}
                  </span>
                </div>
                <ZBoltLoadoutCheckboxList
                  surface="inspector"
                  kind="skill"
                  items={catalog.skills}
                  getStatus={getLoadoutStatus}
                  hasActiveKvPrefix={hasActiveKvPrefix}
                  onAction={(k, n, act) => void handleLoadoutAction(k, n, act)}
                />

                <div className="matrix-group-head" style={{ marginTop: 8 }}>
                  <span>Memory Modules</span>
                  <span className="mono-meta" data-testid="inspector-memory-count">
                    {effectiveActiveMemories.length}/{catalog.memories.length}
                  </span>
                </div>
                <ZBoltLoadoutCheckboxList
                  surface="inspector"
                  kind="memory"
                  items={catalog.memories}
                  getStatus={getLoadoutStatus}
                  hasActiveKvPrefix={hasActiveKvPrefix}
                  onAction={(k, n, act) => void handleLoadoutAction(k, n, act)}
                />

                <div className="matrix-group-head" style={{ marginTop: 8 }}>
                  <span>MCP Servers</span>
                  <span className="mono-meta" data-testid="inspector-mcp-count">
                    {effectiveActiveMcpServers.length}/{enabledMcpServers.length}
                  </span>
                </div>
                <ZBoltLoadoutCheckboxList
                  surface="inspector"
                  kind="mcp"
                  items={enabledMcpServers}
                  getStatus={getLoadoutStatus}
                  hasActiveKvPrefix={hasActiveKvPrefix}
                  onAction={(k, n, act) => void handleLoadoutAction(k, n, act)}
                  emptyLabel="No enabled MCP Servers."
                />
              </div>
            </div>
          </div>
        </aside>
      </div>

      {pendingRouterFailure && (
        <JevRouterFailureModal
          failure={pendingRouterFailure}
          workspaces={bootstrap?.workspaces ?? []}
          defaultWorkspaceId={activeWorkspaceId}
          primaryNodes={primaryNodes}
          telemetry={telemetry}
          operatingModes={catalog.operatingModes}
          defaultNodeId={activeNode?.id ?? ""}
          defaultModelId={selectedModelId || undefined}
          defaultOperatingMode={selectedOperatingMode}
          skills={catalog.skills}
          memories={catalog.memories}
          activeSkills={effectiveActiveSkills}
          activeMemories={effectiveActiveMemories}
          onRetry={(pauseId) => {
            setPendingRouterFailure(null);
            void clientRef.current?.resolveTurnPause({ pauseId, action: "retry_router" });
          }}
          onEnterManualSeed={(pauseId, pins) => {
            setPendingRouterFailure(null);
            setSeedMode("manual");
            if (pins.workspaceId) setActiveWorkspaceId(pins.workspaceId);
            if (pins.nodeId) setSelectedNodeId(pins.nodeId);
            if (pins.modelId) setSelectedModelId(pins.modelId);
            if (pins.operatingMode) setSelectedOperatingMode(pins.operatingMode);
            if (pins.activeSkills) setDraftActiveSkills(pins.activeSkills);
            if (pins.activeMemories) setDraftActiveMemories(pins.activeMemories);
            setActiveSession((prev) =>
              prev
                ? {
                    ...prev,
                    seedMode: "manual",
                    workspaceId: pins.workspaceId ?? prev.workspaceId,
                    nodeId: pins.nodeId ?? prev.nodeId,
                    modelId: pins.modelId ?? prev.modelId,
                    operatingMode: pins.operatingMode ?? prev.operatingMode,
                    activeSkills: pins.activeSkills ?? prev.activeSkills,
                    activeMemories: pins.activeMemories ?? prev.activeMemories
                  }
                : prev
            );
            void clientRef.current?.resolveTurnPause({
              pauseId,
              action: "manual_seed",
              manualSeed: pins
            });
          }}
          onHold={(pauseId) => {
            setPendingRouterFailure(null);
            void clientRef.current?.resolveTurnPause({ pauseId, action: "hold" });
          }}
        />
      )}

      {pendingFailoverPause && (
        <FailoverPauseModal
          pause={pendingFailoverPause}
          onWaitRetry={(pauseId) => {
            setPendingFailoverPause(null);
            void clientRef.current?.resolveTurnPause({ pauseId, action: "wait_retry" });
          }}
          onApproveAlternative={(pauseId, nodeId, modelId) => {
            setPendingFailoverPause(null);
            void clientRef.current?.resolveTurnPause({
              pauseId,
              action: "approve_alternative",
              alternativeNodeId: nodeId,
              alternativeModelId: modelId
            });
          }}
          onHoldSession={(pauseId) => {
            setPendingFailoverPause(null);
            void clientRef.current?.resolveTurnPause({ pauseId, action: "hold" });
          }}
        />
      )}

      {showSetupWizard && (
        <SetupWizardModal
          initialIdentity={bootstrap?.onboarding?.identity}
          agentHostHardware={bootstrap?.agentHostHardware}
          telemetry={telemetry}
          autoProbe={!bootstrap?.onboarding?.completed}
          canClose={Boolean(bootstrap?.onboarding?.completed)}
          onProbePorts={async (input) => {
            const client = clientRef.current;
            if (!client) return [];
            const res = await client.probePorts(input);
            return res.discovered;
          }}
          onDetectEndpoint={async (endpoint) => {
            const client = clientRef.current;
            if (!client) {
              return { endpoint, reachable: false, loadedModels: [], error: "Not connected" };
            }
            return client.detectNodeEndpoint(endpoint);
          }}
          onComplete={async (payload) => {
            const client = clientRef.current;
            if (!client) return;
            const res = await client.completeOnboarding(payload);
            setBootstrap(res.state);
            setTelemetry(res.telemetry);
            setShowSetupWizard(false);
            const jevAfter = res.sidecars?.find((s) => s.kind === "jev_router");
            if (payload.provisionJevSidecar && jevAfter?.status === "not_provisioned") {
              void client
                .installSidecar(
                  "jev_router",
                  payload.jevSidecarModelId ? { modelId: payload.jevSidecarModelId } : undefined
                )
                .catch(() => {});
            }
            const sttAfter = res.sidecars?.find((s) => s.kind === "stt");
            if (payload.provisionSttSidecar && sttAfter?.status === "not_provisioned") {
              void client.installSidecar("stt").catch(() => {});
            }
          }}
          onClose={() => setShowSetupWizard(false)}
        />
      )}

      {pendingCloudConfirm && (
        <CloudConfirmModal
          confirm={pendingCloudConfirm}
          onApprove={(pauseId) => {
            setPendingCloudConfirm(null);
            void clientRef.current?.resolveTurnPause({ pauseId, action: "approve_cloud" });
          }}
          onDeny={(pauseId) => {
            setPendingCloudConfirm(null);
            void clientRef.current?.resolveTurnPause({ pauseId, action: "deny_cloud" });
          }}
        />
      )}

      {inspectingSubagent && (
        <SubagentTranscriptModal
          subagent={inspectingSubagent}
          client={clientRef.current}
          onClose={() => setInspectingSubagentId(null)}
        />
      )}

      {showEvolveDigest && (
        <EvolveDigestModal
          suggestions={evolveState.suggestions}
          evolutions={evolveState.evolutions}
          existingMemories={catalog.allMemories}
          existingSkills={catalog.allSkills}
          onLaunchCapture={(params) => void handleStartEvolveCapture(params)}
          onDismissSuggestion={async (suggestionId) => {
            const client = clientRef.current;
            if (!client) return;
            const res = await client.dismissEvolveSuggestion(suggestionId);
            setEvolveState((prev) => ({ ...prev, suggestions: res.suggestions }));
          }}
          onClose={() => setShowEvolveDigest(false)}
        />
      )}

      {activeEvolveDraft && (
        <EvolveDiffPreviewModal
          draft={activeEvolveDraft}
          existingSkills={catalog.allSkills}
          existingMemories={catalog.allMemories}
          onPreviewEdits={async (input) => {
            const client = clientRef.current;
            if (!client) return activeEvolveDraft;
            const res = await client.previewEvolveDraft(input);
            setActiveEvolveDraft(res.draft);
            return res.draft;
          }}
          onRedraft={async (redraftInput) => {
            const client = clientRef.current;
            if (!client) return;
            const prevDraft = activeEvolveDraft;
            await handleStartEvolveCapture({
              sessionId: prevDraft.sessionId,
              kind: redraftInput.kind,
              scope: redraftInput.scope,
              targetName: redraftInput.targetName,
              sourceEventId: prevDraft.sourceEventId,
              suggestionId: prevDraft.suggestionId ?? undefined
            });
            void client.cancelEvolveDraft(prevDraft.id).catch(() => {
              // ignore cleanup cancel error on superseded draft
            });
          }}
          onInspectTranscript={(childId) => setInspectingSubagentId(childId)}
          onSave={async (payload) => {
            const client = clientRef.current;
            if (!client) return;
            const res = await client.saveEvolveDraft(payload);
            setCatalog(res.catalog);
            setEvolveState((prev) => ({
              ...prev,
              suggestions: res.suggestions,
              evolutions: res.evolutions
            }));
            setActiveEvolveDraft(null);
          }}
          onCancel={async (draftId) => {
            expectingEvolveDraftRef.current = false;
            const client = clientRef.current;
            setActiveEvolveDraft(null);
            if (!client) return;
            try {
              await client.cancelEvolveDraft(draftId);
            } catch {
              // ignore teardown/connection close on background cancel RPC
            }
          }}
        />
      )}
    </div>
  );
}
