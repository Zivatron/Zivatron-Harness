import React, { useEffect, useMemo, useState } from "react";
import type {
  CatalogItemInfo,
  CronJobInfo,
  CronLoadoutMode,
  CronRunInfo,
  CronScheduleMode,
  HardwareNodeInfo,
  McpServerSummaryInfo,
  ToolApprovalDecision,
  WorkspaceInfo,
  ZivatronAcpClient
} from "../acp-client.ts";
import { CronTestFireModal } from "../components/CronTestFireModal.tsx";

export interface CronsViewProps {
  client: ZivatronAcpClient | null;
  crons: CronJobInfo[];
  runs: CronRunInfo[];
  workspaces: WorkspaceInfo[];
  primaryNodes: HardwareNodeInfo[];
  skills: CatalogItemInfo[];
  memories?: CatalogItemInfo[];
  mcpServers?: McpServerSummaryInfo[];
  operatingModes: string[];
  defaultWorkspaceId: string;
  defaultNodeId: string;
  defaultModelId: string;
  onCronsChanged: (nextCrons: CronJobInfo[], nextRuns?: CronRunInfo[]) => void;
  onOpenSession: (sessionId: string) => void;
}

const WEEKDAYS = [
  { value: 0, label: "Sun" },
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" }
] as const;

function buildExpressionFromBuilder(params: {
  mode: CronScheduleMode;
  minute: number;
  timeValue: string;
  daysOfWeek: number[];
  rawExpression: string;
}): string {
  if (params.mode === "raw") {
    return params.rawExpression.trim();
  }
  if (params.mode === "hourly") {
    const m = Math.max(0, Math.min(59, Number.isFinite(params.minute) ? Math.floor(params.minute) : 0));
    return `${m} * * * *`;
  }
  const [hStr, mStr] = (params.timeValue || "08:00").split(":");
  const hour = Math.max(0, Math.min(23, Number(hStr) || 0));
  const minute = Math.max(0, Math.min(59, Number(mStr) || 0));
  if (params.mode === "daily") {
    return `${minute} ${hour} * * *`;
  }
  const days = params.daysOfWeek.length > 0 ? [...params.daysOfWeek].sort((a, b) => a - b) : [1, 2, 3, 4, 5];
  return `${minute} ${hour} * * ${days.join(",")}`;
}

function stateBadgeMeta(state: CronJobInfo["state"]): {
  label: string;
  color: string;
  bg: string;
  border: string;
} {
  switch (state) {
    case "verified_active":
      return {
        label: "Verified Active",
        color: "#86EFAC",
        bg: "rgba(34, 197, 94, 0.14)",
        border: "rgba(34, 197, 94, 0.42)"
      };
    case "paused":
      return {
        label: "Paused",
        color: "#CBD5E1",
        bg: "rgba(148, 163, 184, 0.14)",
        border: "rgba(148, 163, 184, 0.35)"
      };
    case "flagged_drift":
      return {
        label: "Flagged Drift",
        color: "#FCA5A5",
        bg: "rgba(239, 68, 68, 0.18)",
        border: "rgba(239, 68, 68, 0.55)"
      };
    case "pending_test_fire":
    default:
      return {
        label: "Pending Test-Fire",
        color: "#FCD34D",
        bg: "rgba(245, 158, 11, 0.15)",
        border: "rgba(245, 158, 11, 0.45)"
      };
  }
}

export function CronsView({
  client,
  crons,
  runs,
  workspaces,
  primaryNodes,
  skills,
  memories = [],
  mcpServers = [],
  operatingModes,
  defaultWorkspaceId,
  defaultNodeId,
  defaultModelId,
  onCronsChanged,
  onOpenSession
}: CronsViewProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState<string>("");
  const [scheduleMode, setScheduleMode] = useState<CronScheduleMode>("daily");
  const [hourlyMinute, setHourlyMinute] = useState<number>(0);
  const [timeValue, setTimeValue] = useState<string>("08:00");
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([1, 2, 3, 4, 5]);
  const [rawExpression, setRawExpression] = useState<string>("0 8 * * 1-5");

  const [workspaceId, setWorkspaceId] = useState<string>(defaultWorkspaceId || "default");
  const [loadoutMode, setLoadoutMode] = useState<CronLoadoutMode>("pinned");
  const [nodeId, setNodeId] = useState<string>(defaultNodeId || primaryNodes[0]?.id || "");
  const [modelId, setModelId] = useState<string>(defaultModelId || primaryNodes[0]?.defaultModel || "");
  const [fallbackNodeId, setFallbackNodeId] = useState<string>("");
  const [fallbackModelId, setFallbackModelId] = useState<string>("");
  const [operatingMode, setOperatingMode] = useState<string>("default");
  const [orderedSkills, setOrderedSkills] = useState<string[]>([]);
  const [activeMemories, setActiveMemories] = useState<string[]>([]);
  const [activeMcpServers, setActiveMcpServers] = useState<string[]>([]);
  const [includeEnvironmentMd, setIncludeEnvironmentMd] = useState<boolean>(true);
  const [prompt, setPrompt] = useState<string>("");

  const [formError, setFormError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [testFireCron, setTestFireCron] = useState<CronJobInfo | null>(null);

  useEffect(() => {
    if (!editingId && !nodeId && (defaultNodeId || primaryNodes[0]?.id)) {
      const nextNodeId = defaultNodeId || primaryNodes[0]?.id || "";
      setNodeId(nextNodeId);
      const found = primaryNodes.find((n) => n.id === nextNodeId) ?? primaryNodes[0];
      if (found) {
        setModelId(defaultModelId || found.defaultModel || found.loadedModels[0] || "");
      }
    }
  }, [editingId, nodeId, defaultNodeId, defaultModelId, primaryNodes]);

  const selectedNode = useMemo(
    () => primaryNodes.find((n) => n.id === nodeId) ?? primaryNodes[0] ?? null,
    [primaryNodes, nodeId]
  );

  const selectedFallbackNode = useMemo(
    () => (fallbackNodeId ? (primaryNodes.find((n) => n.id === fallbackNodeId) ?? null) : null),
    [primaryNodes, fallbackNodeId]
  );

  const computedExpression = useMemo(
    () =>
      buildExpressionFromBuilder({
        mode: scheduleMode,
        minute: hourlyMinute,
        timeValue,
        daysOfWeek,
        rawExpression
      }),
    [scheduleMode, hourlyMinute, timeValue, daysOfWeek, rawExpression]
  );

  const availableSkillsToAdd = useMemo(
    () => skills.filter((s) => !orderedSkills.includes(s.name)),
    [skills, orderedSkills]
  );

  function resetBuilder() {
    setEditingId(null);
    setName("");
    setScheduleMode("daily");
    setHourlyMinute(0);
    setTimeValue("08:00");
    setDaysOfWeek([1, 2, 3, 4, 5]);
    setRawExpression("0 8 * * 1-5");
    setWorkspaceId(defaultWorkspaceId || "default");
    setLoadoutMode("pinned");
    setNodeId(defaultNodeId || primaryNodes[0]?.id || "");
    setModelId(defaultModelId || primaryNodes[0]?.defaultModel || "");
    setFallbackNodeId("");
    setFallbackModelId("");
    setOperatingMode("default");
    setOrderedSkills([]);
    setActiveMemories([]);
    setActiveMcpServers([]);
    setIncludeEnvironmentMd(true);
    setPrompt("");
    setFormError(null);
  }

  function startEditCron(cron: CronJobInfo) {
    setEditingId(cron.id);
    setName(cron.name);
    setScheduleMode(cron.scheduleMode);
    setRawExpression(cron.cronExpression);
    const parts = cron.cronExpression.split(/\s+/);
    if (parts.length === 5) {
      const m = Number(parts[0]);
      const h = Number(parts[1]);
      if (Number.isInteger(m)) setHourlyMinute(m);
      if (Number.isInteger(h) && Number.isInteger(m)) {
        setTimeValue(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
      }
      if (cron.scheduleMode === "days_of_week" && parts[4] !== "*") {
        const parsedDays = parts[4]
          .split(",")
          .map((d) => Number(d))
          .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
        if (parsedDays.length > 0) setDaysOfWeek(parsedDays);
      }
    }
    setWorkspaceId(cron.workspaceId);
    setLoadoutMode(cron.loadoutMode);
    setNodeId(cron.nodeId ?? primaryNodes[0]?.id ?? "");
    setModelId(cron.modelId ?? primaryNodes[0]?.defaultModel ?? "");
    setFallbackNodeId(cron.fallbackNodeId ?? "");
    setFallbackModelId(cron.fallbackModelId ?? "");
    setOperatingMode(cron.operatingMode || "default");
    setOrderedSkills([...cron.orderedSkills]);
    setActiveMemories([...(cron.activeMemories ?? [])]);
    setActiveMcpServers([...(cron.activeMcpServers ?? [])]);
    setIncludeEnvironmentMd(cron.includeEnvironmentMd);
    setPrompt(cron.prompt);
    setFormError(null);
  }

  function toggleWeekday(day: number) {
    setDaysOfWeek((prev) =>
      prev.includes(day)
        ? prev.length > 1
          ? prev.filter((d) => d !== day)
          : prev
        : [...prev, day].sort((a, b) => a - b)
    );
  }

  function addSkill(skillName: string) {
    setOrderedSkills((prev) => (prev.includes(skillName) ? prev : [...prev, skillName]));
  }

  function removeSkill(skillName: string) {
    setOrderedSkills((prev) => prev.filter((s) => s !== skillName));
  }

  function toggleMemory(memoryName: string) {
    setActiveMemories((prev) =>
      prev.includes(memoryName)
        ? prev.filter((m) => m !== memoryName)
        : [...prev, memoryName]
    );
  }

  function toggleMcpServer(serverId: string) {
    setActiveMcpServers((prev) =>
      prev.includes(serverId)
        ? prev.filter((id) => id !== serverId)
        : [...prev, serverId]
    );
  }

  function moveSkill(index: number, delta: -1 | 1) {
    setOrderedSkills((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  }

  async function handleSubmit(ev: React.FormEvent) {
    ev.preventDefault();
    if (!client) return;
    setFormError(null);
    if (!name.trim()) {
      setFormError("Please enter a Cron Name.");
      return;
    }
    if (!prompt.trim()) {
      setFormError("Please enter a Cron Prompt.");
      return;
    }

    setBusyAction("save");
    try {
      const payload = {
        name: name.trim(),
        scheduleMode,
        cronExpression: computedExpression,
        workspaceId,
        loadoutMode,
        nodeId: loadoutMode === "pinned" ? nodeId || null : null,
        modelId: loadoutMode === "pinned" ? modelId || null : null,
        fallbackNodeId:
          loadoutMode === "pinned" && fallbackNodeId ? fallbackNodeId : null,
        fallbackModelId:
          loadoutMode === "pinned" && fallbackNodeId && fallbackModelId
            ? fallbackModelId
            : null,
        operatingMode,
        orderedSkills,
        activeMemories: loadoutMode === "pinned" ? activeMemories : [],
        activeMcpServers: loadoutMode === "pinned" ? activeMcpServers : [],
        includeEnvironmentMd,
        prompt: prompt.trim()
      };
      if (editingId) {
        const res = await client.updateCron({ id: editingId, ...payload });
        onCronsChanged(res.crons);
      } else {
        const res = await client.createCron(payload);
        onCronsChanged(res.crons);
      }
      resetBuilder();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePauseResume(cron: CronJobInfo) {
    if (!client) return;
    setBusyAction(cron.id);
    try {
      const res =
        cron.state === "paused"
          ? await client.resumeCron(cron.id)
          : await client.pauseCron(cron.id);
      onCronsChanged(res.crons);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRunNow(cron: CronJobInfo) {
    if (!client) return;
    setBusyAction(`run-${cron.id}`);
    try {
      await client.runCronNow(cron.id);
      const refreshed = await client.listCrons();
      onCronsChanged(refreshed.crons, refreshed.runs);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDelete(cron: CronJobInfo) {
    if (!client) return;
    setBusyAction(`del-${cron.id}`);
    try {
      const res = await client.deleteCron(cron.id);
      onCronsChanged(res.crons, res.runs);
      if (editingId === cron.id) resetBuilder();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleResolveDriftApproval(
    approvalId: string,
    decision: ToolApprovalDecision
  ) {
    if (!client) return;
    setBusyAction(`appr-${approvalId}`);
    try {
      await client.approveToolCall(approvalId, decision);
      const refreshed = await client.listCrons();
      onCronsChanged(refreshed.crons, refreshed.runs);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="page-scroll" data-testid="crons-view">
      {/* Plain-English Explainer */}
      <div className="panel-card" style={{ marginBottom: 14 }}>
        <h2 style={{ marginTop: 0 }}>Scheduled Crons &amp; Test-Fire Verification</h2>
        <p style={{ color: "var(--text-secondary)", lineHeight: 1.6, marginBottom: 0 }}>
          Automate recurring business digests, inbox triage, or workspace routines on a schedule.
          Every new or edited cron starts in <strong>Pending Test-Fire</strong> and will never run
          unattended until you run one live <strong>Test-Fire &amp; Lock</strong> check, approve its
          tool calls, and lock those exact action patterns into its persistent allowlist.
        </p>
      </div>

      {/* Inline Visual Cron Builder */}
      <form
        className="panel-card"
        data-testid="cron-inline-builder"
        onSubmit={(ev) => void handleSubmit(ev)}
        style={{ marginBottom: 16, display: "flex", flexDirection: "column", gap: 14 }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>
            {editingId ? "Edit Scheduled Cron" : "Create Scheduled Cron"}
          </h3>
          {editingId && (
            <button type="button" className="btn btn-secondary" onClick={resetBuilder}>
              Cancel Edit
            </button>
          )}
        </div>

        {formError && (
          <div
            role="alert"
            style={{
              padding: "8px 12px",
              borderRadius: 8,
              background: "rgba(239, 68, 68, 0.14)",
              border: "1px solid rgba(239, 68, 68, 0.4)",
              color: "#FCA5A5",
              fontSize: 12.5
            }}
          >
            {formError}
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
            <span>Cron Name</span>
            <input
              type="text"
              className="text-input"
              aria-label="Cron Name"
              placeholder="e.g., Morning Business Digest"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
            <span>Target Workspace</span>
            <select
              className="text-input"
              aria-label="Target Workspace"
              value={workspaceId}
              onChange={(e) => setWorkspaceId(e.target.value)}
            >
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name} {ws.localOnly ? "(Local-Only)" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* Mini Visual Schedule Builder */}
        <div
          style={{
            padding: 12,
            borderRadius: 8,
            background: "rgba(15, 23, 42, 0.55)",
            border: "1px solid rgba(148, 163, 184, 0.16)",
            display: "flex",
            flexDirection: "column",
            gap: 10
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>Schedule</span>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }} role="group" aria-label="Schedule Mode">
              {(
                [
                  ["hourly", "Hourly"],
                  ["daily", "Daily"],
                  ["days_of_week", "Days of Week"],
                  ["raw", "Raw Cron (5-field)"]
                ] as const
              ).map(([modeKey, label]) => (
                <button
                  key={modeKey}
                  type="button"
                  className={`btn ${scheduleMode === modeKey ? "btn-primary" : "btn-secondary"}`}
                  style={{ padding: "4px 10px", fontSize: 12 }}
                  onClick={() => setScheduleMode(modeKey)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {scheduleMode === "hourly" && (
            <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12.5 }}>
              <span>Run every hour at minute:</span>
              <input
                type="number"
                min={0}
                max={59}
                className="text-input"
                aria-label="Hourly Minute"
                style={{ width: 80 }}
                value={hourlyMinute}
                onChange={(e) => setHourlyMinute(Number(e.target.value))}
              />
            </label>
          )}

          {(scheduleMode === "daily" || scheduleMode === "days_of_week") && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
              {scheduleMode === "days_of_week" && (
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }} aria-label="Days of Week">
                  {WEEKDAYS.map((day) => {
                    const active = daysOfWeek.includes(day.value);
                    return (
                      <button
                        key={day.value}
                        type="button"
                        className={`btn ${active ? "btn-primary" : "btn-secondary"}`}
                        style={{ padding: "4px 8px", fontSize: 11.5 }}
                        onClick={() => toggleWeekday(day.value)}
                      >
                        {day.label}
                      </button>
                    );
                  })}
                </div>
              )}
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
                <span>Time:</span>
                <input
                  type="time"
                  className="text-input"
                  aria-label="Schedule Time"
                  value={timeValue}
                  onChange={(e) => setTimeValue(e.target.value)}
                />
              </label>
            </div>
          )}

          {scheduleMode === "raw" && (
            <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
              <span>5-Field Cron Expression (min hour dom month dow)</span>
              <input
                type="text"
                className="text-input"
                aria-label="Raw Cron Expression"
                placeholder="0 8 * * 1-5"
                value={rawExpression}
                onChange={(e) => setRawExpression(e.target.value)}
              />
            </label>
          )}

          <div className="mono-meta">
            Expression: <code data-testid="cron-computed-expression">{computedExpression}</code>
          </div>
        </div>

        {/* Loadout Mode: Pinned Loadout (default) vs Auto-Seed (opt-in) */}
        <div
          style={{
            padding: 12,
            borderRadius: 8,
            background: "rgba(15, 23, 42, 0.55)",
            border: "1px solid rgba(148, 163, 184, 0.16)",
            display: "flex",
            flexDirection: "column",
            gap: 10
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>Hardware Node &amp; Loadout</span>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className={`btn ${loadoutMode === "pinned" ? "btn-primary" : "btn-secondary"}`}
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={() => setLoadoutMode("pinned")}
              >
                Pinned Loadout
              </button>
              <button
                type="button"
                className={`btn ${loadoutMode === "auto_seed" ? "btn-primary" : "btn-secondary"}`}
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={() => setLoadoutMode("auto_seed")}
              >
                Auto-Seed
              </button>
            </div>
          </div>

          {loadoutMode === "pinned" ? (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>Hardware Node</span>
                  <select
                    className="text-input"
                    aria-label="Cron Hardware Node"
                    value={nodeId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setNodeId(nextId);
                      const found = primaryNodes.find((n) => n.id === nextId);
                      if (found) {
                        setModelId(found.defaultModel || found.loadedModels[0] || "");
                      }
                    }}
                  >
                    {primaryNodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.shortName} ({n.tier})
                      </option>
                    ))}
                  </select>
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>Model</span>
                  <select
                    className="text-input"
                    aria-label="Cron Model"
                    value={modelId}
                    onChange={(e) => setModelId(e.target.value)}
                  >
                    {(selectedNode?.loadedModels.length
                      ? selectedNode.loadedModels
                      : [selectedNode?.defaultModel || modelId].filter(Boolean)
                    ).map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>Operating Mode</span>
                  <select
                    className="text-input"
                    aria-label="Cron Operating Mode"
                    value={operatingMode}
                    onChange={(e) => setOperatingMode(e.target.value)}
                  >
                    {operatingModes.map((mode) => (
                      <option key={mode} value={mode}>
                        {mode}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginTop: 4 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>Fallback Hardware Node (Optional — Auto-Failover if Primary Offline)</span>
                  <select
                    className="text-input"
                    aria-label="Cron Fallback Hardware Node"
                    value={fallbackNodeId}
                    onChange={(e) => {
                      const nextFbId = e.target.value;
                      setFallbackNodeId(nextFbId);
                      if (!nextFbId) {
                        setFallbackModelId("");
                        return;
                      }
                      const fbNode = primaryNodes.find((n) => n.id === nextFbId);
                      setFallbackModelId(
                        fbNode?.defaultModel || fbNode?.loadedModels[0] || ""
                      );
                    }}
                  >
                    <option value="">None (No automatic fallback)</option>
                    {primaryNodes
                      .filter((n) => n.id !== nodeId)
                      .map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.shortName} ({n.tier})
                        </option>
                      ))}
                  </select>
                </label>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  <span>Fallback Model</span>
                  <select
                    className="text-input"
                    aria-label="Cron Fallback Model"
                    disabled={!fallbackNodeId}
                    value={fallbackModelId}
                    onChange={(e) => setFallbackModelId(e.target.value)}
                  >
                    {!selectedFallbackNode ? (
                      <option value="">Select fallback node first</option>
                    ) : (
                      (selectedFallbackNode.loadedModels.length
                        ? selectedFallbackNode.loadedModels
                        : [selectedFallbackNode.defaultModel || fallbackModelId].filter(Boolean)
                      ).map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))
                    )}
                  </select>
                </label>
              </div>

              <div
                style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginTop: 4 }}
              >
                <div
                  data-testid="cron-memories-picker"
                  style={{
                    padding: 8,
                    borderRadius: 6,
                    background: "rgba(9, 13, 23, 0.48)",
                    border: "1px solid rgba(148, 163, 184, 0.14)"
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                    Pinned Memory Modules
                  </div>
                  {memories.length === 0 ? (
                    <div className="mono-meta">No Memory Modules available.</div>
                  ) : (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {memories.map((mem) => (
                        <label
                          key={mem.name}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 5,
                            fontSize: 12,
                            cursor: "pointer"
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={activeMemories.includes(mem.name)}
                            onChange={() => toggleMemory(mem.name)}
                          />
                          <span>{mem.name}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>

                <div
                  data-testid="cron-mcp-servers-picker"
                  style={{
                    padding: 8,
                    borderRadius: 6,
                    background: "rgba(9, 13, 23, 0.48)",
                    border: "1px solid rgba(148, 163, 184, 0.14)"
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                    Pinned MCP Servers
                  </div>
                  {mcpServers.length === 0 ? (
                    <div className="mono-meta">No enabled MCP Servers available.</div>
                  ) : (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {mcpServers.map((srv) => (
                        <label
                          key={srv.id}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 5,
                            fontSize: 12,
                            cursor: "pointer"
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={activeMcpServers.includes(srv.id)}
                            onChange={() => toggleMcpServer(srv.id)}
                          />
                          <span>{srv.name}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="mono-meta">
              Auto-Seed will route this cron dynamically using the Decision Router on each run.
            </div>
          )}
        </div>

        {/* Ordered Skill List */}
        <div
          style={{
            padding: 12,
            borderRadius: 8,
            background: "rgba(15, 23, 42, 0.55)",
            border: "1px solid rgba(148, 163, 184, 0.16)",
            display: "flex",
            flexDirection: "column",
            gap: 8
          }}
          data-testid="cron-ordered-skills-picker"
        >
          <div style={{ fontSize: 12.5, fontWeight: 600 }}>
            Ordered Skill Load List (preserved in exact prompt order)
          </div>

          {orderedSkills.length > 0 ? (
            <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 6 }}>
              {orderedSkills.map((skillName, idx) => (
                <li
                  key={skillName}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "4px 8px",
                    borderRadius: 6,
                    background: "rgba(30, 58, 138, 0.18)"
                  }}
                >
                  <span style={{ fontSize: 12.5 }}>
                    <strong>{idx + 1}.</strong> {skillName}
                  </span>
                  <div style={{ display: "flex", gap: 4 }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      data-testid={`cron-skill-move-up-${skillName}`}
                      style={{ padding: "2px 7px", fontSize: 11 }}
                      disabled={idx === 0}
                      onClick={() => moveSkill(idx, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      data-testid={`cron-skill-move-down-${skillName}`}
                      style={{ padding: "2px 7px", fontSize: 11 }}
                      disabled={idx === orderedSkills.length - 1}
                      onClick={() => moveSkill(idx, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: "2px 7px", fontSize: 11 }}
                      onClick={() => removeSkill(skillName)}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <div className="mono-meta">No Skills pinned to this cron yet.</div>
          )}

          {availableSkillsToAdd.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 4 }}>
              {availableSkillsToAdd.map((skill) => (
                <button
                  key={skill.name}
                  type="button"
                  className="btn btn-secondary"
                  data-testid={`cron-add-skill-${skill.name}`}
                  style={{ padding: "3px 9px", fontSize: 11.5 }}
                  onClick={() => addSkill(skill.name)}
                >
                  + {skill.name}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Include ENVIRONMENT.md toggle */}
        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            fontSize: 13,
            cursor: "pointer"
          }}
        >
          <input
            type="checkbox"
            checked={includeEnvironmentMd}
            onChange={(e) => setIncludeEnvironmentMd(e.target.checked)}
          />
          <span>
            <strong>Include ENVIRONMENT.md</strong>{" "}
            <span className="mono-meta">
              (ON by default; switch OFF for ultra-lean narrow single-purpose crons)
            </span>
          </span>
        </label>

        {/* Prompt Editor */}
        <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5 }}>
          <span>Cron Prompt</span>
          <textarea
            className="text-input"
            aria-label="Cron Prompt"
            rows={3}
            placeholder="Describe the exact recurring routine this cron should perform..."
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </label>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busyAction === "save"}
          >
            {editingId ? "Save Changes (Requires Re-Verification)" : "Create Cron"}
          </button>
        </div>
      </form>

      {/* Scheduled Crons List */}
      <div className="panel-card" style={{ marginBottom: 16 }} data-testid="crons-list">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>Configured Crons ({crons.length})</h3>
        </div>

        {crons.length === 0 ? (
          <p className="mono-meta" style={{ margin: 0 }}>
            No scheduled crons yet. Create one using the inline builder above.
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {crons.map((cron) => {
              const badge = stateBadgeMeta(cron.state);
              return (
                <div
                  key={cron.id}
                  data-testid={`cron-card-${cron.id}`}
                  style={{
                    padding: 12,
                    borderRadius: 10,
                    background: "rgba(15, 23, 42, 0.6)",
                    border: "1px solid rgba(148, 163, 184, 0.18)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 14 }}>{cron.name}</strong>
                      <span
                        style={{
                          fontSize: 11.5,
                          fontWeight: 600,
                          padding: "2px 8px",
                          borderRadius: 999,
                          color: badge.color,
                          background: badge.bg,
                          border: `1px solid ${badge.border}`
                        }}
                      >
                        {badge.label}
                      </span>
                    </div>

                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ padding: "4px 10px", fontSize: 12 }}
                        onClick={() => setTestFireCron(cron)}
                      >
                        Test-Fire &amp; Lock
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "4px 10px", fontSize: 12 }}
                        disabled={cron.state !== "verified_active" || busyAction === `run-${cron.id}`}
                        onClick={() => void handleRunNow(cron)}
                      >
                        Run Now
                      </button>
                      {cron.state !== "flagged_drift" && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: "4px 10px", fontSize: 12 }}
                          disabled={busyAction === cron.id}
                          onClick={() => void handlePauseResume(cron)}
                        >
                          {cron.state === "paused" ? "Resume" : "Pause"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "4px 10px", fontSize: 12 }}
                        onClick={() => startEditCron(cron)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "4px 10px", fontSize: 12 }}
                        disabled={busyAction === `del-${cron.id}`}
                        onClick={() => void handleDelete(cron)}
                      >
                        Delete
                      </button>
                    </div>
                  </div>

                  <div style={{ display: "flex", flexWrap: "wrap", gap: 10, fontSize: 12, color: "var(--text-secondary)" }}>
                    <span>
                      {cron.scheduleSummary} (<code>{cron.cronExpression}</code>)
                    </span>
                    <span>Workspace: {cron.workspaceId}</span>
                    <span>
                      Loadout:{" "}
                      {cron.loadoutMode === "auto_seed"
                        ? "Auto-Seed"
                        : `Pinned (${cron.nodeId || "default"} / ${cron.modelId || "default"})`}
                    </span>
                    {cron.fallbackNodeId && (
                      <span>
                        Fallback: {cron.fallbackNodeId}
                        {cron.fallbackModelId ? ` / ${cron.fallbackModelId}` : ""}
                      </span>
                    )}
                    <span>
                      ENVIRONMENT.md: {cron.includeEnvironmentMd ? "Included" : "Omitted"}
                    </span>
                    {cron.orderedSkills.length > 0 && (
                      <span>Skills: {cron.orderedSkills.join(" → ")}</span>
                    )}
                    {cron.activeMemories && cron.activeMemories.length > 0 && (
                      <span>Memory: {cron.activeMemories.join(", ")}</span>
                    )}
                    {cron.activeMcpServers && cron.activeMcpServers.length > 0 && (
                      <span>MCP: {cron.activeMcpServers.join(", ")}</span>
                    )}
                    <span>Locked Actions: {cron.lockedAllowlist.length}</span>
                  </div>

                  <div style={{ fontSize: 12.5, color: "var(--text-primary)", opacity: 0.9 }}>
                    {cron.prompt}
                  </div>

                  {cron.lastDriftReason && (
                    <div
                      style={{
                        padding: "6px 10px",
                        borderRadius: 6,
                        background: "rgba(239, 68, 68, 0.14)",
                        border: "1px solid rgba(239, 68, 68, 0.4)",
                        color: "#FCA5A5",
                        fontSize: 12
                      }}
                    >
                      {cron.lastDriftReason}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Cron Runs Feed */}
      <div className="panel-card" data-testid="cron-runs-feed">
        <h3 style={{ marginTop: 0, marginBottom: 10, fontSize: 15 }}>
          Cron Runs ({runs.length})
        </h3>
        {runs.length === 0 ? (
          <p className="mono-meta" style={{ margin: 0 }}>
            No cron runs recorded yet. Completed and flagged runs appear here as clickable session
            transcripts.
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {runs.map((run) => (
              <div
                key={run.id}
                style={{
                  padding: "10px 12px",
                  borderRadius: 8,
                  background: "rgba(15, 23, 42, 0.55)",
                  border:
                    run.driftDetected || run.status === "flagged_drift"
                      ? "1px solid rgba(239, 68, 68, 0.55)"
                      : "1px solid rgba(148, 163, 184, 0.16)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <button
                    type="button"
                    onClick={() => onOpenSession(run.sessionId)}
                    style={{
                      background: "transparent",
                      border: "none",
                      color: "var(--text-primary)",
                      textAlign: "left",
                      cursor: "pointer",
                      padding: 0,
                      flex: 1
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 13 }}>{run.cronName}</strong>
                      <span className="mono-meta">({run.trigger})</span>
                      {(run.driftDetected || run.status === "flagged_drift") ? (
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            padding: "2px 7px",
                            borderRadius: 999,
                            color: "#FCA5A5",
                            background: "rgba(239, 68, 68, 0.2)",
                            border: "1px solid rgba(239, 68, 68, 0.5)"
                          }}
                        >
                          Flagged Drift
                        </span>
                      ) : (
                        <span className="mono-meta">{run.status}</span>
                      )}
                    </div>
                    {run.summary && (
                      <div className="mono-meta" style={{ marginTop: 3 }}>
                        {run.summary}
                      </div>
                    )}
                  </button>

                  {run.pendingApprovalId && (
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ padding: "4px 9px", fontSize: 11.5 }}
                        disabled={busyAction === `appr-${run.pendingApprovalId}`}
                        onClick={() =>
                          void handleResolveDriftApproval(run.pendingApprovalId!, "allow_once")
                        }
                      >
                        Approve Drift Once
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "4px 9px", fontSize: 11.5 }}
                        disabled={busyAction === `appr-${run.pendingApprovalId}`}
                        onClick={() =>
                          void handleResolveDriftApproval(run.pendingApprovalId!, "deny")
                        }
                      >
                        Deny
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {testFireCron && client && (
        <CronTestFireModal
          cron={testFireCron}
          client={client}
          onLocked={() => {
            setTestFireCron(null);
            void client.listCrons().then((res) => onCronsChanged(res.crons, res.runs));
          }}
          onClose={() => {
            setTestFireCron(null);
            void client.listCrons().then((res) => onCronsChanged(res.crons, res.runs));
          }}
        />
      )}
    </div>
  );
}
