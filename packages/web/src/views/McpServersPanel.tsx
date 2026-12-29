import React, { useState } from "react";
import type { McpServerSummaryInfo, UpsertMcpServerPayload } from "../acp-client.ts";

export interface McpServersPanelProps {
  servers: McpServerSummaryInfo[];
  onToggleTemplate: (templateId: string, enabled: boolean) => Promise<void>;
  onUpsertServer: (payload: UpsertMcpServerPayload) => Promise<void>;
  onDeleteServer: (serverId: string) => Promise<void>;
  onExchangeOAuth?: (serverId: string, code?: string) => Promise<void>;
}

interface QuickFillMcpPreset {
  id: string;
  label: string;
  name: string;
  transport: "stdio" | "streamable-http" | "sse";
  command: string;
  argsText: string;
  description: string;
  envText: string;
}

const QUICK_FILL_MCP_PRESETS: readonly QuickFillMcpPreset[] = [
  {
    id: "google-workspace",
    label: "Google Workspace MCP",
    name: "Google Workspace MCP",
    transport: "stdio",
    command: "uvx",
    argsText: "workspace-mcp",
    description:
      "Read and manage Google Drive documents, Gmail threads, Sheets, and Calendar events.",
    envText: "GOOGLE_OAUTH_CLIENT_ID=\nGOOGLE_OAUTH_CLIENT_SECRET="
  },
  {
    id: "discord",
    label: "Discord MCP",
    name: "Discord MCP",
    transport: "stdio",
    command: "npx",
    argsText: "-y mcp-discord",
    description:
      "Read channels, search team messages, and post status updates in Discord servers.",
    envText: "DISCORD_BOT_TOKEN=\nDISCORD_GUILD_ID="
  },
  {
    id: "blender",
    label: "Blender MCP",
    name: "Blender MCP",
    transport: "stdio",
    command: "uvx",
    argsText: "blender-mcp",
    description:
      "Inspect, model, animate, and render 3D scenes directly inside a running Blender session.",
    envText: "BLENDER_HOST=127.0.0.1\nBLENDER_PORT=9876"
  },
  {
    id: "local-sqlite",
    label: "Local Filesystem / SQLite MCP",
    name: "Local SQLite MCP",
    transport: "stdio",
    command: "uvx",
    argsText: "mcp-server-sqlite --db-path ./business.db",
    description:
      "Query and inspect local SQLite business databases and tables inside the Workspace.",
    envText: ""
  }
] as const;

function parseHeaderLines(raw: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    const eq = trimmed.indexOf("=");
    const sep = colon > 0 && (eq <= 0 || colon < eq) ? colon : eq;
    if (sep <= 0) continue;
    const key = trimmed.slice(0, sep).trim();
    const val = trimmed.slice(sep + 1).trim();
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseEnvLines(raw: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function McpServersPanel({
  servers,
  onToggleTemplate,
  onUpsertServer,
  onDeleteServer,
  onExchangeOAuth
}: McpServersPanelProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [transport, setTransport] = useState<"stdio" | "streamable-http" | "sse">("stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [url, setUrl] = useState("");
  const [authType, setAuthType] = useState<"none" | "bearer" | "oauth">("none");
  const [authToken, setAuthToken] = useState("");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [oauthTokenUrl, setOauthTokenUrl] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [envText, setEnvText] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const templates = servers.filter((s) => s.isBuiltInTemplate);
  const customServers = servers.filter((s) => !s.isBuiltInTemplate);

  function applyQuickFillPreset(preset: QuickFillMcpPreset) {
    setFormError(null);
    setName(preset.name);
    setTransport(preset.transport);
    setCommand(preset.command);
    setArgsText(preset.argsText);
    setDescription(preset.description);
    setUrl("");
    setAuthType("none");
    setAuthToken("");
    setOauthClientId("");
    setOauthClientSecret("");
    setOauthTokenUrl("");
    setHeadersText("");
    setEnvText(preset.envText);
  }

  async function handleToggle(tpl: McpServerSummaryInfo) {
    setBusyId(tpl.id);
    setFormError(null);
    try {
      await onToggleTemplate(tpl.id, !tpl.enabled);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleCreateCustom(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!name.trim()) {
      setFormError("Server name is required.");
      return;
    }
    setBusyId("__create__");
    try {
      const payload: UpsertMcpServerPayload = {
        name: name.trim(),
        description: description.trim() || undefined,
        transport,
        enabled: true,
        ...(transport === "stdio"
          ? {
              command: command.trim(),
              args: argsText
                .trim()
                .split(/\s+/)
                .filter(Boolean)
            }
          : {
              url: url.trim(),
              headers: parseHeaderLines(headersText)
            }),
        env: parseEnvLines(envText),
        auth:
          authType === "none"
            ? { type: "none" }
            : authType === "bearer"
              ? { type: "bearer", token: authToken.trim() || undefined }
              : {
                  type: "oauth",
                  clientId: oauthClientId.trim() || undefined,
                  clientSecret: oauthClientSecret.trim() || undefined,
                  tokenUrl: oauthTokenUrl.trim() || undefined,
                  accessToken: authToken.trim() || undefined
                }
      };
      await onUpsertServer(payload);
      setName("");
      setDescription("");
      setCommand("");
      setArgsText("");
      setUrl("");
      setAuthType("none");
      setAuthToken("");
      setOauthClientId("");
      setOauthClientSecret("");
      setOauthTokenUrl("");
      setHeadersText("");
      setEnvText("");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="page-scroll" data-testid="mcp-servers-view">
      <div className="page-container">
        <div className="page-header">
          <div>
            <h2>External MCP Servers &amp; Browser Templates</h2>
            <p>
              Enabled MCP servers are scanned by the Decision Router from their 1-line descriptions and
              discovered on demand mid-session without resetting your KV cache. All credentials stay
              strictly on the Agent Host.
            </p>
          </div>
        </div>

        {formError && (
          <div className="error-banner" role="alert">
            {formError}
          </div>
        )}

        {/* Built-in Browser Templates */}
        <div className="panel-card">
          <div>
            <strong style={{ fontSize: "14px" }}>Built-in Browser Templates</strong>
            <p className="mono-meta" style={{ marginTop: 3 }}>
              Inactive by default. Enable one-click browser automation templates whenever needed.
            </p>
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))",
              gap: 12
            }}
          >
            {templates.map((tpl) => (
              <div className="rack-card" key={tpl.id} data-testid={`mcp-template-card-${tpl.id}`}>
                <div className="rack-card-top">
                  <div>
                    <div className="rack-title">{tpl.name}</div>
                    <div className="rack-subtitle">
                      {tpl.transport} · {tpl.command} {(tpl.args ?? []).join(" ")}
                    </div>
                  </div>
                  <span
                    className={`status-badge ${tpl.enabled ? "badge-active" : "badge-idle"}`}
                    data-testid={`mcp-template-status-${tpl.id}`}
                  >
                    {tpl.enabled ? "Active" : "Inactive"}
                  </span>
                </div>
                <p className="mono-meta" style={{ margin: "4px 0" }}>
                  {tpl.description}
                </p>
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className={`btn ${tpl.enabled ? "btn-secondary" : "btn-primary"}`}
                    data-testid={`mcp-template-toggle-${tpl.id}`}
                    disabled={busyId === tpl.id}
                    onClick={() => void handleToggle(tpl)}
                  >
                    {tpl.enabled ? "Disable" : "Enable"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Register Custom MCP Server + Starter Quick-Fill Presets */}
        <div className="panel-card">
          <div>
            <strong style={{ fontSize: "14px" }}>Register Custom MCP Server</strong>
            <p className="mono-meta" style={{ marginTop: 3 }}>
              Connect any custom stdio, Streamable HTTP, or SSE MCP server. Credentials stay
              strictly on the Agent Host.
            </p>
          </div>

          <form onSubmit={(e) => void handleCreateCustom(e)}>
            <div className="node-form-grid">
              <label className="form-field" style={{ gap: 5, fontSize: 12.5 }}>
                <span>Server Name</span>
                <input
                  className="text-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Blender MCP"
                  required
                />
              </label>

              <label className="form-field" style={{ gap: 5, fontSize: 12.5 }}>
                <span>Transport</span>
                <select
                  className="loadout-select"
                  style={{ padding: "7px 10px" }}
                  value={transport}
                  onChange={(e) =>
                    setTransport(e.target.value as "stdio" | "streamable-http" | "sse")
                  }
                >
                  <option value="stdio">stdio (local process)</option>
                  <option value="streamable-http">streamable-http</option>
                  <option value="sse">sse (legacy SSE)</option>
                </select>
              </label>

              <label
                className="form-field"
                style={{ gridColumn: "1 / -1", gap: 5, fontSize: 12.5 }}
              >
                <span>1-Line Description (for Decision Router)</span>
                <input
                  className="text-input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Short 1-line summary so Auto-Seed knows when to activate this server"
                />
              </label>

              {transport === "stdio" ? (
                <>
                  <label className="form-field" style={{ gap: 5, fontSize: 12.5 }}>
                    <span>Command</span>
                    <input
                      className="text-input"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder="e.g. uvx or npx"
                    />
                  </label>
                  <label className="form-field" style={{ gap: 5, fontSize: 12.5 }}>
                    <span>Arguments (space-separated)</span>
                    <input
                      className="text-input"
                      value={argsText}
                      onChange={(e) => setArgsText(e.target.value)}
                      placeholder="e.g. blender-mcp"
                    />
                  </label>
                </>
              ) : (
                <label
                  className="form-field"
                  style={{ gridColumn: "1 / -1", gap: 5, fontSize: 12.5 }}
                >
                  <span>Endpoint URL</span>
                  <input
                    className="text-input"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="https://example.internal/mcp"
                  />
                </label>
              )}

              <label className="form-field" style={{ gap: 5, fontSize: 12.5 }}>
                <span>Authentication</span>
                <select
                  className="loadout-select"
                  style={{ padding: "7px 10px" }}
                  value={authType}
                  onChange={(e) => setAuthType(e.target.value as "none" | "bearer" | "oauth")}
                >
                  <option value="none">None</option>
                  <option value="bearer">Host-side Bearer Token</option>
                  <option value="oauth">Host-side OAuth Token</option>
                </select>
              </label>

              {authType !== "none" && (
                <label className="form-field" style={{ gap: 5, fontSize: 12.5 }}>
                  <span>Bearer / OAuth Token (stored on Agent Host only)</span>
                  <input
                    className="text-input"
                    type="password"
                    value={authToken}
                    onChange={(e) => setAuthToken(e.target.value)}
                    placeholder="Stored strictly on Agent Host"
                  />
                </label>
              )}

              {authType === "oauth" && (
                <>
                  <label className="form-field" style={{ gap: 5, fontSize: 12.5 }}>
                    <span>Your OAuth Client ID (optional)</span>
                    <input
                      className="text-input"
                      value={oauthClientId}
                      onChange={(e) => setOauthClientId(e.target.value)}
                      placeholder="Supply your own OAuth Client ID"
                    />
                  </label>
                  <label className="form-field" style={{ gap: 5, fontSize: 12.5 }}>
                    <span>OAuth Client Secret (optional, stored on Host)</span>
                    <input
                      className="text-input"
                      type="password"
                      value={oauthClientSecret}
                      onChange={(e) => setOauthClientSecret(e.target.value)}
                      placeholder="Stored strictly in mcp-secrets.json"
                    />
                  </label>
                  <label
                    className="form-field"
                    style={{ gridColumn: "1 / -1", gap: 5, fontSize: 12.5 }}
                  >
                    <span>OAuth Token URL (optional)</span>
                    <input
                      className="text-input"
                      value={oauthTokenUrl}
                      onChange={(e) => setOauthTokenUrl(e.target.value)}
                      placeholder="https://auth.example.com/oauth/token"
                    />
                  </label>
                </>
              )}

              {transport !== "stdio" && (
                <label
                  className="form-field"
                  style={{ gridColumn: "1 / -1", gap: 5, fontSize: 12.5 }}
                >
                  <span>Custom HTTP Headers (Header: Value per line, stored on Host)</span>
                  <textarea
                    className="text-input"
                    rows={2}
                    value={headersText}
                    onChange={(e) => setHeadersText(e.target.value)}
                    placeholder="X-Api-Key: ..."
                  />
                </label>
              )}

              <label
                className="form-field"
                style={{ gridColumn: "1 / -1", gap: 5, fontSize: 12.5 }}
              >
                <span>Host-Side Environment Secrets (KEY=VALUE per line, optional)</span>
                <textarea
                  className="text-input"
                  rows={2}
                  value={envText}
                  onChange={(e) => setEnvText(e.target.value)}
                  placeholder="API_KEY=..."
                />
              </label>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busyId === "__create__"}
              >
                Register MCP Server
              </button>
            </div>
          </form>

          <div
            data-testid="mcp-quick-fill-presets"
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 8,
              marginTop: 4,
              padding: "10px 12px",
              borderRadius: 10,
              background: "rgba(15, 23, 42, 0.55)",
              border: "1px solid var(--border-subtle)"
            }}
          >
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
              Quick-Fill Integration Presets:
            </span>
            {QUICK_FILL_MCP_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="btn btn-secondary"
                onClick={() => applyQuickFillPreset(preset)}
              >
                + {preset.label}
              </button>
            ))}
          </div>
        </div>

        {/* Registered Custom MCP Servers */}
        <div className="panel-card">
          <strong style={{ fontSize: "14px" }}>
            Registered Custom MCP Servers ({customServers.length})
          </strong>
          {customServers.length === 0 ? (
            <div className="mono-meta">No custom MCP servers registered yet.</div>
          ) : (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))",
                gap: 12
              }}
            >
              {customServers.map((srv) => (
                <div className="rack-card" key={srv.id} data-testid={`mcp-custom-card-${srv.id}`}>
                  <div className="rack-card-top">
                    <div>
                      <div className="rack-title">{srv.name}</div>
                      <div className="rack-subtitle">
                        {srv.transport} · {srv.url ?? srv.command}
                      </div>
                    </div>
                    <span className={`status-badge ${srv.enabled ? "badge-active" : "badge-idle"}`}>
                      {srv.enabled ? "Enabled" : "Disabled"}
                    </span>
                  </div>
                  <p className="mono-meta" style={{ margin: "4px 0" }}>
                    {srv.description}
                  </p>
                  <div className="mono-meta">
                    {srv.hasAuthToken ? "Auth: Host secret stored" : `Auth: ${srv.authType}`}
                    {srv.hasSecretEnv ? ` · Env keys: ${srv.envKeys.join(", ")}` : ""}
                    {srv.headerNames && srv.headerNames.length > 0
                      ? ` · Headers: ${srv.headerNames.join(", ")}`
                      : ""}
                  </div>
                  <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 4 }}>
                    {srv.authType === "oauth" && srv.oauthTokenUrl && onExchangeOAuth && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        disabled={busyId === srv.id}
                        onClick={async () => {
                          setBusyId(srv.id);
                          setFormError(null);
                          try {
                            await onExchangeOAuth(srv.id);
                          } catch (err) {
                            setFormError(err instanceof Error ? err.message : String(err));
                          } finally {
                            setBusyId(null);
                          }
                        }}
                      >
                        Exchange / Refresh OAuth
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      disabled={busyId === srv.id}
                      onClick={async () => {
                        setBusyId(srv.id);
                        try {
                          await onUpsertServer({
                            id: srv.id,
                            name: srv.name,
                            description: srv.description,
                            transport: srv.transport,
                            enabled: !srv.enabled,
                            command: srv.command,
                            args: srv.args,
                            url: srv.url
                          });
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      {srv.enabled ? "Disable" : "Enable"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-xs"
                      disabled={busyId === srv.id}
                      onClick={async () => {
                        setBusyId(srv.id);
                        try {
                          await onDeleteServer(srv.id);
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
