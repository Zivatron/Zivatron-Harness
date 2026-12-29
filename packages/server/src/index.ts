import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import {
  ZIVATRON_VERSION,
  createHarnessEngine,
  type AgentHostConfig,
  type AudioClipAttachment,
  type ClientContextHint,
  type ClockAdapter,
  type CronLoadoutMode,
  type CronScheduleMode,
  type DiskStatsAdapter,
  type EngineStreamUpdate,
  type FetchAdapter,
  type GitWorktreeIsolator,
  type HardwareNodeConfig,
  type HarnessEngine,
  type LoadedSessionView,
  type ManagedSidecarConfig,
  type ManualSeedPins,
  type McpOAuthExchangeInput,
  type McpTransportFactory,
  type NodeTelemetryIngestPayload,
  type PromptAttachment,
  type PromptSessionResult,
  type SeedMode,
  type SessionEventRecord,
  type SidecarInstallerAdapter,
  type SidecarKind,
  type SidecarProcessAdapter,
  type TaskComplexity,
  type ToolApprovalDecision,
  type ToolApprovalPolicyMode,
  type ToolOutputLimits,
  type TurnPauseAction,
  type UpdateSessionLoadoutInput,
  type WebToolAdapter
} from "@zivatron/core";

export { ZIVATRON_VERSION } from "@zivatron/core";
export {
  collectHostTelemetryMetrics,
  sendTelemetryOnce,
  type TelemetryAgentConfig
} from "./telemetry-agent.js";

export interface AgentHostServerOptions {
  homeDir?: string;
  accessToken?: string;
  host?: string;
  port?: number;
  webDistDir?: string;
  webAdapter?: WebToolAdapter;
  secrets?: Record<string, string> | string[];
  toolOutputLimits?: ToolOutputLimits;
  clock?: ClockAdapter;
  fetchImpl?: FetchAdapter;
  getDiskStats?: DiskStatsAdapter;
  lowDiskThresholdGb?: number;
  slotWaitTimeoutMs?: number;
  telemetryPollIntervalMs?: number;
  cronTickIntervalMs?: number;
  pollOnStartup?: boolean;
  sidecarProcessAdapter?: SidecarProcessAdapter;
  sidecarInstallerAdapter?: SidecarInstallerAdapter;
  mcpTransportFactory?: McpTransportFactory;
  worktreeIsolator?: GitWorktreeIsolator;
}

export interface AgentHostServer {
  readonly port: number;
  readonly host: string;
  readonly httpUrl: string;
  readonly wsUrl: string;
  readonly accessToken: string;
  readonly engine: HarnessEngine;
  close(): Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".webm": "audio/webm"
};

function tokensMatch(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  const customHeader = req.headers["x-zivatron-token"];
  if (typeof customHeader === "string" && customHeader.trim().length > 0) {
    return customHeader.trim();
  }
  if (req.url) {
    const parsed = new URL(req.url, "http://localhost");
    const qToken = parsed.searchParams.get("token");
    if (qToken) return qToken;
  }
  return null;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function resolveDefaultWebDistDir(): string {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(__dirname, "../../web/dist");
}

function resolveAdvertisedServerHost(bindHost: string): string {
  const clean = bindHost.trim();
  if (clean !== "0.0.0.0" && clean !== "::" && clean !== "[::]") {
    return clean;
  }
  try {
    const nets = os.networkInterfaces();
    for (const entries of Object.values(nets)) {
      if (!entries) continue;
      for (const info of entries) {
        if (info && info.family === "IPv4" && !info.internal && info.address) {
          return info.address;
        }
      }
    }
  } catch {
    // ignore network interface enumeration failure
  }
  return "127.0.0.1";
}

function resolveTelemetryAgentBundlePath(): string | null {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, "telemetry-agent.js"),
    path.resolve(__dirname, "../dist/telemetry-agent.js")
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

export const AGENT_HOST_RUNTIME_FILENAME = ".agent-host-runtime.json";

function parseSeedRequestContext(params: Record<string, unknown>): {
  seedMode?: SeedMode;
  manualSeed?: ManualSeedPins;
  clientContext?: ClientContextHint;
  complexity?: TaskComplexity;
} {
  const seedMode: SeedMode | undefined =
    params.seedMode === "manual"
      ? "manual"
      : params.seedMode === "auto"
        ? "auto"
        : undefined;
  const complexity: TaskComplexity | undefined =
    params.complexity === "small" ||
    params.complexity === "medium" ||
    params.complexity === "large"
      ? params.complexity
      : undefined;
  const manualSeed =
    params.manualSeed && typeof params.manualSeed === "object"
      ? (params.manualSeed as ManualSeedPins)
      : undefined;
  const clientContext =
    params.clientContext !== undefined
      ? (params.clientContext as ClientContextHint)
      : undefined;
  return { seedMode, manualSeed, clientContext, complexity };
}

export async function startAgentHostServer(
  options: AgentHostServerOptions = {}
): Promise<AgentHostServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 4310;
  const accessToken =
    options.accessToken?.trim() ||
    process.env.ZIVATRON_TOKEN?.trim() ||
    crypto.randomBytes(24).toString("hex");
  const webDistDir = path.resolve(options.webDistDir ?? resolveDefaultWebDistDir());

  const mergedSecrets: string[] = [accessToken];
  if (Array.isArray(options.secrets)) {
    mergedSecrets.push(...options.secrets);
  } else if (options.secrets) {
    mergedSecrets.push(...Object.values(options.secrets));
  }

  const engine = createHarnessEngine({
    homeDir: options.homeDir,
    webAdapter: options.webAdapter,
    secrets: mergedSecrets,
    toolOutputLimits: options.toolOutputLimits,
    clock: options.clock,
    fetchImpl: options.fetchImpl,
    getDiskStats: options.getDiskStats,
    lowDiskThresholdGb: options.lowDiskThresholdGb,
    slotWaitTimeoutMs: options.slotWaitTimeoutMs,
    telemetryPollIntervalMs: options.telemetryPollIntervalMs,
    cronTickIntervalMs: options.cronTickIntervalMs,
    pollOnStartup: options.pollOnStartup,
    sidecarProcessAdapter: options.sidecarProcessAdapter,
    sidecarInstallerAdapter: options.sidecarInstallerAdapter,
    mcpTransportFactory: options.mcpTransportFactory,
    worktreeIsolator: options.worktreeIsolator
  });

  function withResolvedClipUrls(clips?: AudioClipAttachment[]): AudioClipAttachment[] | undefined {
    if (!clips || clips.length === 0) return clips;
    return clips.map((c) => {
      const fname = c.fileName || c.filename;
      return {
        ...c,
        url: c.url ?? `/audio/${encodeURIComponent(fname)}`
      };
    });
  }

  function enrichEventForTransport(ev: SessionEventRecord): SessionEventRecord {
    if (!ev.audioClips || ev.audioClips.length === 0) return ev;
    return {
      ...ev,
      audioClips: withResolvedClipUrls(ev.audioClips)
    };
  }

  function enrichLoadedView(view: LoadedSessionView): LoadedSessionView {
    return {
      ...view,
      events: view.events.map(enrichEventForTransport),
      allEvents: view.allEvents.map(enrichEventForTransport)
    };
  }

  function enrichStreamUpdate(update: EngineStreamUpdate): EngineStreamUpdate {
    if (update.sessionUpdate === "turn_completed") {
      return {
        ...update,
        assistantEvent: enrichEventForTransport(update.assistantEvent)
      };
    }
    if (update.sessionUpdate === "turn_interrupted" && update.assistantEvent) {
      return {
        ...update,
        assistantEvent: enrichEventForTransport(update.assistantEvent)
      };
    }
    if (update.sessionUpdate === "steer_injected") {
      return {
        ...update,
        userEvent: enrichEventForTransport(update.userEvent),
        ...(update.priorAssistantEvent
          ? { priorAssistantEvent: enrichEventForTransport(update.priorAssistantEvent) }
          : {})
      };
    }
    if (update.sessionUpdate === "followup_drained") {
      return {
        ...update,
        priorAssistantEvent: enrichEventForTransport(update.priorAssistantEvent),
        userEvent: enrichEventForTransport(update.userEvent)
      };
    }
    return update;
  }

  function enrichPromptResult(res: PromptSessionResult): PromptSessionResult {
    return {
      ...res,
      userEvent: enrichEventForTransport(res.userEvent),
      ...(res.assistantEvent
        ? { assistantEvent: enrichEventForTransport(res.assistantEvent) }
        : {})
    };
  }

  let serverHttpUrlHint = `http://${host}:${requestedPort}`;

  async function dispatchRpc(
    req: JsonRpcRequest,
    notify?: (method: string, params: Record<string, unknown>) => void
  ): Promise<unknown> {
    const params = req.params ?? {};
    switch (req.method) {
      case "initialize":
      case "_zivatron/state":
        return {
          protocolVersion: 1,
          agentInfo: {
            name: "zivatron-harness",
            version: ZIVATRON_VERSION
          },
          capabilities: {
            streaming: true,
            branching: true
          },
          state: engine.getBootstrapState()
        };

      case "_zivatron/workspace/create": {
        const workspace = engine.createWorkspace({
          name: String(params.name ?? ""),
          localOnly: typeof params.localOnly === "boolean" ? params.localOnly : undefined
        });
        return { workspace, workspaces: engine.getBootstrapState().workspaces };
      }

      case "_zivatron/workspace/update": {
        const workspace = engine.updateWorkspace({
          id: String(params.id ?? params.workspaceId ?? ""),
          localOnly: typeof params.localOnly === "boolean" ? params.localOnly : undefined
        });
        return {
          workspace,
          workspaces: engine.getBootstrapState().workspaces,
          telemetry: engine.getTelemetrySnapshot({ activeWorkspaceLocalOnly: workspace.localOnly })
        };
      }

      case "_zivatron/config/update": {
        const patch: Partial<AgentHostConfig> = {};
        if (
          params.cloudConfirmationGate === "once_per_session" ||
          params.cloudConfirmationGate === "every_turn" ||
          params.cloudConfirmationGate === "auto"
        ) {
          patch.cloudConfirmationGate = params.cloudConfirmationGate;
        }
        if (
          params.toolApprovalPolicy === "safe" ||
          params.toolApprovalPolicy === "balanced" ||
          params.toolApprovalPolicy === "yolo"
        ) {
          patch.toolApprovalPolicy = params.toolApprovalPolicy;
        }
        if (typeof params.defaultNodeId === "string") {
          patch.defaultNodeId = params.defaultNodeId;
        }
        if (typeof params.defaultWorkspaceId === "string") {
          patch.defaultWorkspaceId = params.defaultWorkspaceId;
        }
        if (params.jevRouterNodeId === null || typeof params.jevRouterNodeId === "string") {
          patch.jevRouterNodeId = params.jevRouterNodeId;
        }
        if (params.jevRouterModelId === null || typeof params.jevRouterModelId === "string") {
          patch.jevRouterModelId = params.jevRouterModelId;
        }
        if (
          params.jevRouterResidency === "always_warm" ||
          params.jevRouterResidency === "on_demand"
        ) {
          patch.jevRouterResidency = params.jevRouterResidency;
        }
        if (params.jevRouterTimeoutMs === null) {
          patch.jevRouterTimeoutMs = 0;
        } else if (
          typeof params.jevRouterTimeoutMs === "number" &&
          Number.isFinite(params.jevRouterTimeoutMs) &&
          params.jevRouterTimeoutMs >= 0
        ) {
          patch.jevRouterTimeoutMs = Math.round(params.jevRouterTimeoutMs);
        }
        if (
          params.jevRouterCloudFallbackNodeId === null ||
          typeof params.jevRouterCloudFallbackNodeId === "string"
        ) {
          patch.jevRouterCloudFallbackNodeId = params.jevRouterCloudFallbackNodeId;
        }
        if (
          params.jevRouterCloudFallbackModelId === null ||
          typeof params.jevRouterCloudFallbackModelId === "string"
        ) {
          patch.jevRouterCloudFallbackModelId = params.jevRouterCloudFallbackModelId;
        }
        if (
          typeof params.maxSubagentDepth === "number" &&
          Number.isFinite(params.maxSubagentDepth)
        ) {
          patch.maxSubagentDepth = params.maxSubagentDepth;
        }
        if (typeof params.autoPlayAudio === "boolean") {
          patch.autoPlayAudio = params.autoPlayAudio;
        }
        if (typeof params.preferInBandCompaction === "boolean") {
          patch.preferInBandCompaction = params.preferInBandCompaction;
        }
        if (params.sttNodeId === null || typeof params.sttNodeId === "string") {
          patch.sttNodeId = params.sttNodeId;
        }
        if (params.ttsNodeId === null || typeof params.ttsNodeId === "string") {
          patch.ttsNodeId = params.ttsNodeId;
        }
        if (typeof params.onboardingCompleted === "boolean") {
          patch.onboardingCompleted = params.onboardingCompleted;
        }
        if (typeof params.evolveWatcherEnabled === "boolean") {
          patch.evolveWatcherEnabled = params.evolveWatcherEnabled;
        }
        const config = engine.updateConfig(patch);
        return {
          config,
          sidecars: engine.getSidecars(),
          nodes: engine.listNodes(),
          telemetry: engine.getTelemetrySnapshot()
        };
      }

      case "_zivatron/turn/resolve": {
        const { manualSeed } = parseSeedRequestContext(params);
        const resolved = engine.resolveTurnPause({
          pauseId: String(params.pauseId ?? ""),
          action: String(params.action ?? "hold") as TurnPauseAction,
          alternativeNodeId:
            typeof params.alternativeNodeId === "string" ? params.alternativeNodeId : undefined,
          alternativeModelId:
            typeof params.alternativeModelId === "string" ? params.alternativeModelId : undefined,
          manualSeed
        });
        return { resolved };
      }

      case "session/new": {
        const { seedMode, manualSeed, clientContext, complexity } =
          parseSeedRequestContext(params);
        const session = engine.createSession({
          workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
          title: typeof params.title === "string" ? params.title : undefined,
          nodeId: typeof params.nodeId === "string" ? params.nodeId : undefined,
          modelId: typeof params.modelId === "string" ? params.modelId : undefined,
          operatingMode:
            typeof params.operatingMode === "string" ? params.operatingMode : undefined,
          activeSkills: Array.isArray(params.activeSkills)
            ? params.activeSkills.map(String)
            : undefined,
          activeMemories: Array.isArray(params.activeMemories)
            ? params.activeMemories.map(String)
            : undefined,
          activeMcpServers: Array.isArray(params.activeMcpServers)
            ? params.activeMcpServers.map(String)
            : undefined,
          seedMode,
          manualSeed,
          clientContext,
          complexity
        });
        return { sessionId: session.id, session };
      }

      case "session/list": {
        return { sessions: engine.getBootstrapState().sessions };
      }

      case "session/load": {
        const sessionId = String(params.sessionId ?? "");
        return enrichLoadedView(engine.loadSession(sessionId));
      }

      case "_zivatron/subagents/list": {
        const parentSessionId = String(params.parentSessionId ?? params.sessionId ?? "");
        return { subagents: engine.listSubagents(parentSessionId) };
      }

      case "_zivatron/session/branch": {
        const sessionId = String(params.sessionId ?? "");
        const targetEventId =
          params.targetEventId === null ? null : String(params.targetEventId ?? "");
        return enrichLoadedView(engine.branchSession(sessionId, targetEventId));
      }

      case "_zivatron/nodes/list": {
        return { nodes: engine.listNodes() };
      }

      case "_zivatron/nodes/upsert": {
        const nodeInput = (params.node ?? params) as Partial<HardwareNodeConfig>;
        const node = engine.upsertNode(nodeInput);
        return { node, nodes: engine.listNodes(), telemetry: engine.getTelemetrySnapshot() };
      }

      case "_zivatron/nodes/delete": {
        const nodeId = String(params.nodeId ?? params.id ?? "");
        const deleted = engine.deleteNode(nodeId);
        return { deleted, nodes: engine.listNodes(), telemetry: engine.getTelemetrySnapshot() };
      }

      case "_zivatron/nodes/probe": {
        const hosts = Array.isArray(params.hosts) ? params.hosts.map(String) : undefined;
        const ports = Array.isArray(params.ports)
          ? params.ports.map((p) => Number(p)).filter((p) => Number.isFinite(p))
          : undefined;
        const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
        const discovered = await engine.probePorts({ hosts, ports, timeoutMs });
        return { discovered };
      }

      case "_zivatron/nodes/detect": {
        const endpoint = String(params.endpoint ?? "");
        const apiKey = typeof params.apiKey === "string" ? params.apiKey : undefined;
        return await engine.detectNodeEndpoint(endpoint, apiKey);
      }

      case "_zivatron/nodes/poll": {
        const telemetry = await engine.pollFleetModels();
        return { telemetry, nodes: engine.listNodes() };
      }

      case "_zivatron/preflight/run": {
        const nodeIds = Array.isArray(params.nodeIds)
          ? params.nodeIds.map(String).filter((s) => s.trim().length > 0)
          : undefined;
        const timeoutMs =
          typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
            ? params.timeoutMs
            : undefined;
        const report = await engine.runRigPreflight({
          nodeIds,
          timeoutMs,
          serverUrlHint: serverHttpUrlHint
        });
        return { report };
      }

      case "_zivatron/telemetry/get": {
        const activeWorkspaceLocalOnly =
          typeof params.activeWorkspaceLocalOnly === "boolean"
            ? params.activeWorkspaceLocalOnly
            : undefined;
        return { telemetry: engine.getTelemetrySnapshot({ activeWorkspaceLocalOnly }) };
      }

      case "_zivatron/mcp/list": {
        return { servers: engine.listMcpServers() };
      }

      case "_zivatron/mcp/upsert": {
        const raw = (params.server ?? params) as Record<string, unknown>;
        const server = engine.upsertMcpServer({
          id: typeof raw.id === "string" ? raw.id : undefined,
          name: String(raw.name ?? ""),
          description: typeof raw.description === "string" ? raw.description : undefined,
          transport: (raw.transport === "streamable-http" || raw.transport === "sse"
            ? raw.transport
            : "stdio") as "stdio" | "streamable-http" | "sse",
          enabled: typeof raw.enabled === "boolean" ? raw.enabled : undefined,
          command: typeof raw.command === "string" ? raw.command : undefined,
          args: Array.isArray(raw.args) ? raw.args.map(String) : undefined,
          cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
          url: typeof raw.url === "string" ? raw.url : undefined,
          headers:
            raw.headers && typeof raw.headers === "object"
              ? Object.fromEntries(
                  Object.entries(raw.headers as Record<string, unknown>).map(([k, v]) => [
                    k,
                    String(v)
                  ])
                )
              : undefined,
          env:
            raw.env && typeof raw.env === "object"
              ? Object.fromEntries(
                  Object.entries(raw.env as Record<string, unknown>).map(([k, v]) => [
                    k,
                    String(v)
                  ])
                )
              : undefined,
          auth:
            raw.auth && typeof raw.auth === "object"
              ? (raw.auth as import("@zivatron/core").McpServerAuthConfig)
              : undefined
        });
        return { server, servers: engine.listMcpServers() };
      }

      case "_zivatron/mcp/template/toggle": {
        const templateId = String(params.templateId ?? params.id ?? "");
        const enabled = Boolean(params.enabled);
        const server = engine.toggleMcpTemplate(templateId, enabled);
        return { server, servers: engine.listMcpServers() };
      }

      case "_zivatron/mcp/delete": {
        const serverId = String(params.serverId ?? params.id ?? "");
        const deleted = engine.deleteMcpServer(serverId);
        return { deleted, servers: engine.listMcpServers() };
      }

      case "_zivatron/mcp/oauth/exchange": {
        const exchangeInput: McpOAuthExchangeInput = {
          serverId: String(params.serverId ?? params.id ?? ""),
          grantType:
            params.grantType === "authorization_code" ||
            params.grantType === "client_credentials" ||
            params.grantType === "refresh_token"
              ? params.grantType
              : undefined,
          code: typeof params.code === "string" ? params.code : undefined,
          redirectUri: typeof params.redirectUri === "string" ? params.redirectUri : undefined,
          clientId: typeof params.clientId === "string" ? params.clientId : undefined,
          clientSecret:
            typeof params.clientSecret === "string" ? params.clientSecret : undefined,
          tokenUrl: typeof params.tokenUrl === "string" ? params.tokenUrl : undefined,
          scopes: Array.isArray(params.scopes) ? params.scopes.map(String) : undefined
        };
        const exchanged = await engine.exchangeMcpOAuthToken(exchangeInput);
        return {
          ...exchanged,
          servers: engine.listMcpServers()
        };
      }

      case "_zivatron/mcp/tools/list": {
        const serverId = String(params.serverId ?? params.id ?? "");
        const tools = await engine.discoverMcpTools(serverId);
        return { serverId, tools };
      }

      case "_zivatron/search/fts": {
        const query = String(params.query ?? "");
        const workspaceId =
          typeof params.workspaceId === "string" && params.workspaceId.trim()
            ? params.workspaceId.trim()
            : undefined;
        const limit = typeof params.limit === "number" ? params.limit : undefined;
        return {
          results: engine.searchTranscripts({ query, workspaceId, limit })
        };
      }

      case "_zivatron/catalog/list": {
        const workspaceId =
          typeof params.workspaceId === "string" && params.workspaceId.trim()
            ? params.workspaceId.trim()
            : undefined;
        return engine.getCatalog(workspaceId);
      }

      case "_zivatron/evolve/state": {
        return engine.getEvolveState();
      }

      case "_zivatron/evolve/capture": {
        const draft = engine.startEvolveCapture({
          sessionId: String(params.sessionId ?? ""),
          kind: params.kind === "skill" ? "skill" : "memory",
          scope:
            params.scope === "global" || params.scope === "workspace"
              ? params.scope
              : undefined,
          sourceEventId:
            typeof params.sourceEventId === "string" ? params.sourceEventId : undefined,
          targetName: typeof params.targetName === "string" ? params.targetName : undefined,
          suggestionId:
            typeof params.suggestionId === "string" ? params.suggestionId : undefined,
          hint: typeof params.hint === "string" ? params.hint : undefined
        });
        return { draft };
      }

      case "_zivatron/evolve/draft/get": {
        const draftId = String(params.draftId ?? "");
        const draft = engine.getEvolveDraft(draftId);
        if (!draft) {
          throw new Error(`Evolve draft not found: ${draftId}`);
        }
        return { draft };
      }

      case "_zivatron/evolve/draft/preview": {
        const draft = engine.previewEvolveDraft({
          draftId: String(params.draftId ?? ""),
          scope: params.scope === "global" ? "global" : "workspace",
          kind:
            params.kind === "skill" || params.kind === "memory" ? params.kind : undefined,
          name: String(params.name ?? ""),
          description: String(params.description ?? ""),
          tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined,
          body: String(params.body ?? "")
        });
        return { draft };
      }

      case "_zivatron/evolve/draft/save": {
        const rawSplit = Array.isArray(params.splitModules)
          ? (params.splitModules as Array<Record<string, unknown>>).map((m) => ({
              name: String(m.name ?? ""),
              description: String(m.description ?? ""),
              tags: Array.isArray(m.tags) ? m.tags.map(String) : undefined,
              body: String(m.body ?? "")
            }))
          : undefined;
        return engine.saveEvolveDraft({
          draftId: String(params.draftId ?? ""),
          scope: params.scope === "global" ? "global" : "workspace",
          kind:
            params.kind === "skill" || params.kind === "memory" ? params.kind : undefined,
          name: String(params.name ?? ""),
          description: String(params.description ?? ""),
          tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined,
          body: String(params.body ?? ""),
          confirmSecretWarning: Boolean(params.confirmSecretWarning),
          splitModules: rawSplit,
          actionOverride:
            params.actionOverride === "create" ||
            params.actionOverride === "update" ||
            params.actionOverride === "split" ||
            params.actionOverride === "prune"
              ? params.actionOverride
              : undefined
        });
      }

      case "_zivatron/evolve/draft/cancel": {
        const draftId = String(params.draftId ?? "");
        const cancelled = engine.cancelEvolveDraft(draftId);
        return { cancelled, draftId };
      }

      case "_zivatron/evolve/suggestion/dismiss": {
        const suggestionId = String(params.suggestionId ?? "");
        const suggestions = engine.dismissEvolveSuggestion(suggestionId);
        return { suggestions };
      }

      case "_zivatron/evolve/evolutions": {
        const limit = typeof params.limit === "number" ? params.limit : undefined;
        return { evolutions: engine.listCatalogEvolutions(limit) };
      }

      case "_zivatron/catalog/save": {
        const kind = params.kind === "skill" ? "skill" : "memory";
        const scope = params.scope === "workspace" ? "workspace" : "global";
        const workspaceId =
          typeof params.workspaceId === "string" && params.workspaceId.trim()
            ? params.workspaceId.trim()
            : undefined;
        const item = engine.saveCatalogItem({
          kind,
          scope,
          workspaceId,
          slug: typeof params.slug === "string" ? params.slug : undefined,
          name: String(params.name ?? ""),
          description: String(params.description ?? ""),
          tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined,
          body: String(params.body ?? ""),
          layout: params.layout === "folder" ? "folder" : params.layout === "file" ? "file" : undefined,
          confirmSecretWarning: Boolean(params.confirmSecretWarning)
        });
        return {
          item,
          catalog: engine.getCatalog(workspaceId)
        };
      }

      case "session/prompt": {
        const sessionId = String(params.sessionId ?? "");
        const text = String(params.text ?? "");
        const attachments = Array.isArray(params.attachments)
          ? (params.attachments as PromptAttachment[])
          : undefined;
        const parentId =
          params.parentId === null
            ? null
            : typeof params.parentId === "string"
              ? params.parentId
              : undefined;
        const { seedMode, manualSeed, clientContext } = parseSeedRequestContext(params);
        const promptResult = await engine.promptSession({
          sessionId,
          text,
          attachments,
          parentId,
          nodeId: typeof params.nodeId === "string" ? params.nodeId : undefined,
          modelId: typeof params.modelId === "string" ? params.modelId : undefined,
          seedMode,
          manualSeed,
          clientContext,
          onUpdate: (update) => {
            notify?.("session/update", {
              sessionId,
              update: enrichStreamUpdate(update)
            });
          }
        });
        return enrichPromptResult(promptResult);
      }

      case "_zivatron/turn/steer": {
        const sessionId = String(params.sessionId ?? "");
        const text = String(params.text ?? "");
        return engine.steerSession({ sessionId, text });
      }

      case "_zivatron/turn/followup": {
        const sessionId = String(params.sessionId ?? "");
        const text = String(params.text ?? "");
        return engine.queueFollowUp({ sessionId, text });
      }

      case "session/cancel":
      case "_zivatron/turn/interrupt": {
        const sessionId = String(params.sessionId ?? "");
        return engine.interruptSession(sessionId);
      }

      case "_zivatron/session/compact": {
        const sessionId = String(params.sessionId ?? "");
        const instructions =
          typeof params.instructions === "string" && params.instructions.trim()
            ? params.instructions.trim()
            : undefined;
        const compacted = await engine.compactSession({
          sessionId,
          instructions,
          onUpdate: (update) => {
            notify?.("session/update", {
              sessionId,
              update: enrichStreamUpdate(update)
            });
          }
        });
        return {
          ...compacted,
          compactionEvent: enrichEventForTransport(compacted.compactionEvent)
        };
      }

      case "_zivatron/session/loadout": {
        const sessionId = String(params.sessionId ?? "");
        const kind =
          params.kind === "memory" ? "memory" : params.kind === "mcp" ? "mcp" : "skill";
        const name = String(params.name ?? "");
        const rawAction = String(params.action ?? "enable");
        const action: UpdateSessionLoadoutInput["action"] =
          rawAction === "drop_compact" ||
          rawAction === "drop_force" ||
          rawAction === "cancel_drop"
            ? rawAction
            : "enable";
        const session = engine.updateSessionLoadout({
          sessionId,
          kind,
          name,
          action
        });
        notify?.("session/update", {
          sessionId,
          update: { sessionUpdate: "session_loadout_updated", session }
        });
        return { session };
      }

      case "_zivatron/router/logs": {
        const limit = typeof params.limit === "number" ? params.limit : undefined;
        return engine.listRouterDistillationLogs(limit);
      }

      case "_zivatron/router/export": {
        const filename =
          typeof params.filename === "string" && params.filename.trim()
            ? params.filename.trim()
            : undefined;
        return engine.exportRouterDistillationJsonl({ filename });
      }

      case "_zivatron/tool/approve": {
        const approvalId = String(params.approvalId ?? "");
        const decision = String(params.decision ?? "deny") as ToolApprovalDecision;
        const approval = engine.resolveToolApproval(approvalId, decision);
        return { approval, decision };
      }

      case "_zivatron/voice/transcribe": {
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.trim()
            ? params.sessionId.trim()
            : undefined;
        return await engine.transcribeAudio(
          {
            audioBase64: String(params.audioBase64 ?? ""),
            mimeType: typeof params.mimeType === "string" ? params.mimeType : undefined,
            filename: typeof params.filename === "string" ? params.filename : undefined,
            language: typeof params.language === "string" ? params.language : undefined,
            nodeId: typeof params.nodeId === "string" ? params.nodeId : undefined,
            workspaceId:
              typeof params.workspaceId === "string" ? params.workspaceId : undefined,
            sessionId,
            confirmCloud:
              typeof params.confirmCloud === "boolean" ? params.confirmCloud : undefined
          },
          {
            onCloudConfirm: notify
              ? (confirmEv) => {
                  notify("session/update", {
                    sessionId: sessionId ?? "voice_stt",
                    update: {
                      sessionUpdate: "cloud_confirmation_required",
                      status: "paused",
                      ...confirmEv
                    }
                  });
                }
              : undefined
          }
        );
      }

      case "_zivatron/onboarding/get": {
        return { onboarding: engine.getOnboardingState() };
      }

      case "_zivatron/onboarding/complete": {
        const state = engine.completeOnboarding({
          ownerName: typeof params.ownerName === "string" ? params.ownerName : undefined,
          organizationName:
            typeof params.organizationName === "string" ? params.organizationName : undefined,
          timezone: typeof params.timezone === "string" ? params.timezone : undefined,
          selectedLlmEndpoint:
            typeof params.selectedLlmEndpoint === "string" ? params.selectedLlmEndpoint : null,
          selectedLlmModel:
            typeof params.selectedLlmModel === "string" ? params.selectedLlmModel : null,
          selectedLlmName:
            typeof params.selectedLlmName === "string" ? params.selectedLlmName : null,
          selectedJevEndpoint:
            typeof params.selectedJevEndpoint === "string" ? params.selectedJevEndpoint : null,
          selectedJevModel:
            typeof params.selectedJevModel === "string" ? params.selectedJevModel : null,
          jevSidecarModelId:
            typeof params.jevSidecarModelId === "string" ? params.jevSidecarModelId : null,
          selectedSttEndpoint:
            typeof params.selectedSttEndpoint === "string" ? params.selectedSttEndpoint : null,
          selectedSttModel:
            typeof params.selectedSttModel === "string" ? params.selectedSttModel : null,
          provisionJevSidecar:
            typeof params.provisionJevSidecar === "boolean"
              ? params.provisionJevSidecar
              : undefined,
          provisionSttSidecar:
            typeof params.provisionSttSidecar === "boolean"
              ? params.provisionSttSidecar
              : undefined
        });
        return {
          onboarding: state.onboarding,
          state,
          nodes: state.nodes,
          sidecars: state.sidecars,
          config: state.config,
          telemetry: state.telemetry
        };
      }

      case "_zivatron/sidecars/list": {
        return {
          sidecars: engine.getSidecars(),
          nodes: engine.listNodes(),
          telemetry: engine.getTelemetrySnapshot()
        };
      }

      case "_zivatron/sidecars/provision": {
        const kind: SidecarKind = params.kind === "stt" ? "stt" : "jev_router";
        const overrides =
          params.config && typeof params.config === "object"
            ? (params.config as Partial<ManagedSidecarConfig>)
            : undefined;
        const sidecar = engine.provisionSidecar(kind, overrides);
        return {
          sidecar,
          sidecars: engine.getSidecars(),
          nodes: engine.listNodes(),
          telemetry: engine.getTelemetrySnapshot(),
          config: engine.getBootstrapState().config
        };
      }

      case "_zivatron/sidecars/install": {
        const kind: SidecarKind = params.kind === "stt" ? "stt" : "jev_router";
        const overrides =
          params.config && typeof params.config === "object"
            ? (params.config as Partial<ManagedSidecarConfig>)
            : undefined;
        const sidecar = await engine.installSidecar(kind, overrides);
        return {
          sidecar,
          sidecars: engine.getSidecars(),
          nodes: engine.listNodes(),
          telemetry: engine.getTelemetrySnapshot(),
          config: engine.getBootstrapState().config
        };
      }

      case "_zivatron/sidecars/uninstall": {
        const kind: SidecarKind = params.kind === "stt" ? "stt" : "jev_router";
        const sidecar = engine.uninstallSidecar(kind);
        return {
          sidecar,
          sidecars: engine.getSidecars(),
          nodes: engine.listNodes(),
          telemetry: engine.getTelemetrySnapshot(),
          config: engine.getBootstrapState().config
        };
      }

      case "_zivatron/sidecars/restart": {
        const kind: SidecarKind = params.kind === "stt" ? "stt" : "jev_router";
        const sidecar = engine.restartSidecar(kind);
        return {
          sidecar,
          sidecars: engine.getSidecars(),
          nodes: engine.listNodes(),
          telemetry: engine.getTelemetrySnapshot()
        };
      }

      case "_zivatron/sidecars/stop": {
        const kind: SidecarKind = params.kind === "stt" ? "stt" : "jev_router";
        const sidecar = engine.stopSidecar(kind);
        return {
          sidecar,
          sidecars: engine.getSidecars(),
          nodes: engine.listNodes(),
          telemetry: engine.getTelemetrySnapshot()
        };
      }

      case "_zivatron/policy/update": {
        const state = engine.updateToolPolicy({
          toolApprovalPolicy:
            params.toolApprovalPolicy === null
              ? null
              : typeof params.toolApprovalPolicy === "string"
                ? (params.toolApprovalPolicy as ToolApprovalPolicyMode)
                : undefined,
          unrestrictedYolo:
            params.unrestrictedYolo === null
              ? null
              : typeof params.unrestrictedYolo === "boolean"
                ? params.unrestrictedYolo
                : undefined,
          workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined
        });
        return { state };
      }

      case "_zivatron/crons/list": {
        return {
          crons: engine.listCrons(),
          runs: engine.listCronRuns({ limit: 50 })
        };
      }

      case "_zivatron/crons/runs": {
        const cronId =
          typeof params.cronId === "string" && params.cronId.trim()
            ? params.cronId.trim()
            : undefined;
        const limit = typeof params.limit === "number" ? params.limit : undefined;
        return {
          runs: engine.listCronRuns({ cronId, limit })
        };
      }

      case "_zivatron/crons/create": {
        const scheduleMode: CronScheduleMode | undefined =
          params.scheduleMode === "hourly" ||
          params.scheduleMode === "daily" ||
          params.scheduleMode === "days_of_week" ||
          params.scheduleMode === "raw"
            ? params.scheduleMode
            : undefined;
        const loadoutMode: CronLoadoutMode | undefined =
          params.loadoutMode === "auto_seed"
            ? "auto_seed"
            : params.loadoutMode === "pinned"
              ? "pinned"
              : undefined;
        const cron = engine.createCron({
          name: String(params.name ?? ""),
          scheduleMode,
          cronExpression: String(params.cronExpression ?? ""),
          workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
          loadoutMode,
          nodeId:
            params.nodeId === null
              ? null
              : typeof params.nodeId === "string"
                ? params.nodeId
                : undefined,
          modelId:
            params.modelId === null
              ? null
              : typeof params.modelId === "string"
                ? params.modelId
                : undefined,
          fallbackNodeId:
            params.fallbackNodeId === null
              ? null
              : typeof params.fallbackNodeId === "string"
                ? params.fallbackNodeId
                : undefined,
          fallbackModelId:
            params.fallbackModelId === null
              ? null
              : typeof params.fallbackModelId === "string"
                ? params.fallbackModelId
                : undefined,
          operatingMode:
            typeof params.operatingMode === "string" ? params.operatingMode : undefined,
          orderedSkills: Array.isArray(params.orderedSkills)
            ? params.orderedSkills.map(String)
            : undefined,
          activeMemories: Array.isArray(params.activeMemories)
            ? params.activeMemories.map(String)
            : undefined,
          activeMcpServers: Array.isArray(params.activeMcpServers)
            ? params.activeMcpServers.map(String)
            : undefined,
          includeEnvironmentMd:
            typeof params.includeEnvironmentMd === "boolean"
              ? params.includeEnvironmentMd
              : undefined,
          prompt: String(params.prompt ?? "")
        });
        return { cron, crons: engine.listCrons() };
      }

      case "_zivatron/crons/update": {
        const scheduleMode: CronScheduleMode | undefined =
          params.scheduleMode === "hourly" ||
          params.scheduleMode === "daily" ||
          params.scheduleMode === "days_of_week" ||
          params.scheduleMode === "raw"
            ? params.scheduleMode
            : undefined;
        const loadoutMode: CronLoadoutMode | undefined =
          params.loadoutMode === "auto_seed"
            ? "auto_seed"
            : params.loadoutMode === "pinned"
              ? "pinned"
              : undefined;
        const cron = engine.updateCron({
          id: String(params.id ?? params.cronId ?? ""),
          name: typeof params.name === "string" ? params.name : undefined,
          scheduleMode,
          cronExpression:
            typeof params.cronExpression === "string" ? params.cronExpression : undefined,
          workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
          loadoutMode,
          nodeId:
            params.nodeId === null
              ? null
              : typeof params.nodeId === "string"
                ? params.nodeId
                : undefined,
          modelId:
            params.modelId === null
              ? null
              : typeof params.modelId === "string"
                ? params.modelId
                : undefined,
          fallbackNodeId:
            params.fallbackNodeId === null
              ? null
              : typeof params.fallbackNodeId === "string"
                ? params.fallbackNodeId
                : undefined,
          fallbackModelId:
            params.fallbackModelId === null
              ? null
              : typeof params.fallbackModelId === "string"
                ? params.fallbackModelId
                : undefined,
          operatingMode:
            typeof params.operatingMode === "string" ? params.operatingMode : undefined,
          orderedSkills: Array.isArray(params.orderedSkills)
            ? params.orderedSkills.map(String)
            : undefined,
          activeMemories: Array.isArray(params.activeMemories)
            ? params.activeMemories.map(String)
            : undefined,
          activeMcpServers: Array.isArray(params.activeMcpServers)
            ? params.activeMcpServers.map(String)
            : undefined,
          includeEnvironmentMd:
            typeof params.includeEnvironmentMd === "boolean"
              ? params.includeEnvironmentMd
              : undefined,
          prompt: typeof params.prompt === "string" ? params.prompt : undefined
        });
        return { cron, crons: engine.listCrons() };
      }

      case "_zivatron/crons/delete": {
        const cronId = String(params.cronId ?? params.id ?? "");
        const deleted = engine.deleteCron(cronId);
        return {
          deleted,
          crons: engine.listCrons(),
          runs: engine.listCronRuns({ limit: 50 })
        };
      }

      case "_zivatron/crons/pause": {
        const cronId = String(params.cronId ?? params.id ?? "");
        const cron = engine.pauseCron(cronId);
        return { cron, crons: engine.listCrons() };
      }

      case "_zivatron/crons/resume": {
        const cronId = String(params.cronId ?? params.id ?? "");
        const cron = engine.resumeCron(cronId);
        return { cron, crons: engine.listCrons() };
      }

      case "_zivatron/crons/test_fire": {
        const cronId = String(params.cronId ?? params.id ?? "");
        return await engine.testFireCron(cronId, (sessionId, update) => {
          notify?.("session/update", { sessionId, update });
        });
      }

      case "_zivatron/crons/lock": {
        const cronId = String(params.cronId ?? params.id ?? "");
        const runId = String(params.runId ?? "");
        const cron = engine.lockCron(cronId, runId);
        return {
          cron,
          crons: engine.listCrons(),
          runs: engine.listCronRuns({ limit: 50 })
        };
      }

      case "_zivatron/crons/run_now": {
        const cronId = String(params.cronId ?? params.id ?? "");
        return await engine.runCronNow(cronId, (sessionId, update) => {
          notify?.("session/update", { sessionId, update });
        });
      }

      case "_zivatron/crons/tick": {
        return await engine.tickCrons((sessionId, update) => {
          notify?.("session/update", { sessionId, update });
        });
      }

      default:
        throw Object.assign(new Error(`Method not found: ${req.method}`), {
          code: -32601
        });
    }
  }

  const httpServer = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Zivatron-Token");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url ?? "/", `http://${host}`);

    if (parsedUrl.pathname.startsWith("/audio/")) {
      if (!tokensMatch(extractToken(req), accessToken)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized: valid Agent Host access token required" }));
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }
      const filename = decodeURIComponent(parsedUrl.pathname.slice("/audio/".length));
      const audioPath = engine.getAudioArtifactPath(filename);
      if (!audioPath) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Audio clip not found" }));
        return;
      }
      const ext = path.extname(audioPath).toLowerCase();
      res.writeHead(200, { "content-type": MIME_TYPES[ext] ?? "application/octet-stream" });
      if (req.method === "HEAD") {
        res.end();
      } else {
        fs.createReadStream(audioPath).pipe(res);
      }
      return;
    }

    if (parsedUrl.pathname === "/telemetry") {
      if (!tokensMatch(extractToken(req), accessToken)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized: valid Agent Host access token required" }));
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }
      try {
        const payload = (await readJsonBody(req)) as NodeTelemetryIngestPayload;
        if (!payload || typeof payload.nodeId !== "string" || !payload.nodeId.trim()) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "nodeId is required" }));
          return;
        }
        const telemetry = engine.ingestNodeTelemetry(payload);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, telemetry }));
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : "Invalid telemetry payload"
          })
        );
      }
      return;
    }

    if (parsedUrl.pathname === "/telemetry-agent.mjs") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }
      const scriptPath = resolveTelemetryAgentBundlePath();
      if (!scriptPath) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "telemetry-agent.js bundle not found; run `npm run build` first."
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      if (req.method === "HEAD") {
        res.end();
      } else {
        fs.createReadStream(scriptPath).pipe(res);
      }
      return;
    }

    if (parsedUrl.pathname === "/acp") {
      if (!tokensMatch(extractToken(req), accessToken)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized: valid Agent Host access token required" }));
        return;
      }

      if (req.method !== "POST") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }

      try {
        const rpcReq = (await readJsonBody(req)) as JsonRpcRequest;
        const result = await dispatchRpc(rpcReq);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpcReq.id ?? null, result }));
      } catch (err) {
        const errorObj = err as { code?: number; message?: string; data?: unknown };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: errorObj.code ?? -32603,
              message: errorObj.message ?? "Internal error",
              ...(errorObj.data !== undefined ? { data: errorObj.data } : {})
            }
          })
        );
      }
      return;
    }

    // Serve static Local Web UI bundle when built (SPA fallback)
    if ((req.method === "GET" || req.method === "HEAD") && fs.existsSync(webDistDir)) {
      const relPath = parsedUrl.pathname === "/" ? "index.html" : parsedUrl.pathname.replace(/^\/+/, "");
      const candidate = path.resolve(webDistDir, relPath);
      if (candidate.startsWith(webDistDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const ext = path.extname(candidate).toLowerCase();
        res.writeHead(200, { "content-type": MIME_TYPES[ext] ?? "application/octet-stream" });
        fs.createReadStream(candidate).pipe(res);
        return;
      }
      const indexHtml = path.join(webDistDir, "index.html");
      if (fs.existsSync(indexHtml)) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        fs.createReadStream(indexHtml).pipe(res);
        return;
      }
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found" }));
  });

  const wss = new WebSocketServer({ noServer: true });

  const unsubscribeTelemetry = engine.subscribeTelemetry((telemetry) => {
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      method: "_zivatron/telemetry",
      params: { telemetry }
    });
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) {
        client.send(frame);
      }
    }
  });

  const unsubscribeSessionUpdates = engine.subscribeSessionUpdates((sessionId, update) => {
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: enrichStreamUpdate(update) }
    });
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) {
        client.send(frame);
      }
    }
  });

  const unsubscribeCrons = engine.subscribeCrons((payload) => {
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      method: "_zivatron/crons/updated",
      params: payload
    });
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) {
        client.send(frame);
      }
    }
  });

  const unsubscribeSidecars = engine.subscribeSidecars((payload) => {
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      method: "_zivatron/sidecars/updated",
      params: payload
    });
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) {
        client.send(frame);
      }
    }
  });

  const unsubscribeEvolve = engine.subscribeEvolve((evolve) => {
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      method: "_zivatron/evolve/updated",
      params: { evolve }
    });
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) {
        client.send(frame);
      }
    }
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const parsedUrl = new URL(req.url ?? "/", `http://${host}`);
    if (parsedUrl.pathname !== "/acp") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!tokensMatch(extractToken(req), accessToken)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket) => {
    ws.on("message", async (raw) => {
      let rpcReq: JsonRpcRequest;
      try {
        rpcReq = JSON.parse(raw.toString()) as JsonRpcRequest;
      } catch {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" }
          })
        );
        return;
      }

      try {
        const result = await dispatchRpc(rpcReq, (method, params) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
          }
        });
        if (rpcReq.id !== undefined) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: rpcReq.id, result }));
        }
      } catch (err) {
        const errorObj = err as { code?: number; message?: string; data?: unknown };
        if (rpcReq.id !== undefined) {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpcReq.id,
              error: {
                code: errorObj.code ?? -32603,
                message: errorObj.message ?? "Internal error",
                ...(errorObj.data !== undefined ? { data: errorObj.data } : {})
              }
            })
          );
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(requestedPort, host, () => resolve());
  });

  const actualPort = (httpServer.address() as AddressInfo).port;
  const advertisedHost = resolveAdvertisedServerHost(host);
  serverHttpUrlHint = `http://${advertisedHost}:${actualPort}`;
  const localLoopbackHost =
    host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
  const runtimeStatePath = path.join(engine.homeDir, AGENT_HOST_RUNTIME_FILENAME);
  try {
    fs.writeFileSync(
      runtimeStatePath,
      JSON.stringify(
        {
          pid: process.pid,
          port: actualPort,
          httpUrl: `http://${localLoopbackHost}:${actualPort}`,
          advertisedUrl: serverHttpUrlHint,
          accessToken
        },
        null,
        2
      ) + "\n",
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {
    // ignore non-fatal runtime metadata write failure
  }

  return {
    port: actualPort,
    host,
    httpUrl: `http://${host}:${actualPort}`,
    wsUrl: `ws://${host}:${actualPort}`,
    accessToken,
    engine,
    async close() {
      try {
        if (fs.existsSync(runtimeStatePath)) {
          const current = JSON.parse(fs.readFileSync(runtimeStatePath, "utf8")) as {
            port?: number;
          };
          if (current.port === actualPort) {
            fs.unlinkSync(runtimeStatePath);
          }
        }
      } catch {
        // ignore runtime state cleanup failure
      }
      unsubscribeTelemetry();
      unsubscribeSessionUpdates();
      unsubscribeCrons();
      unsubscribeSidecars();
      unsubscribeEvolve();
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      engine.close();
    }
  };
}
