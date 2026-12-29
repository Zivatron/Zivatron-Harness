import React, { useEffect, useState } from "react";
import type {
  CatalogItemInfo,
  CatalogSnapshotInfo,
  ZivatronAcpClient
} from "../acp-client.ts";

export interface SkillsMemoryViewProps {
  client: ZivatronAcpClient | null;
  workspaceId: string;
  homeDir?: string;
}

interface EditorDraft {
  kind: "skill" | "memory";
  scope: "global" | "workspace";
  slug?: string;
  name: string;
  description: string;
  tagsText: string;
  body: string;
  isNew: boolean;
}

function formatBudgetLabel(status: CatalogItemInfo["wordBudgetStatus"]): {
  label: string;
  className: string;
} {
  if (status === "over_budget") {
    return { label: "Over budget", className: "budget-pill over" };
  }
  if (status === "approaching") {
    return { label: "Approaching budget", className: "budget-pill warn" };
  }
  return { label: "Within budget", className: "budget-pill ok" };
}

export function SkillsMemoryView({ client, workspaceId, homeDir }: SkillsMemoryViewProps) {
  const [catalog, setCatalog] = useState<CatalogSnapshotInfo | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [secretWarning, setSecretWarning] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [saving, setSaving] = useState<boolean>(false);

  async function refreshCatalog() {
    if (!client) return;
    setLoading(true);
    setError(null);
    try {
      const data = await client.listCatalog(workspaceId);
      setCatalog(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refreshCatalog();
  }, [client, workspaceId]);

  function openItemEditor(item: CatalogItemInfo) {
    setStatusMessage(null);
    setSecretWarning(null);
    setError(null);
    setDraft({
      kind: item.kind,
      scope: item.scope,
      slug: item.slug,
      name: item.name,
      description: item.description,
      tagsText: item.tags.join(", "),
      body: item.body,
      isNew: false
    });
  }

  function openNewEditor(kind: "skill" | "memory") {
    setStatusMessage(null);
    setSecretWarning(null);
    setError(null);
    setDraft({
      kind,
      scope: "global",
      name: "",
      description: "",
      tagsText: "",
      body: "",
      isNew: true
    });
  }

  async function submitSave(confirmSecretWarning: boolean) {
    if (!client || !draft) return;
    setSaving(true);
    setError(null);
    setSecretWarning(null);
    setStatusMessage(null);
    try {
      const tags = draft.tagsText
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      const res = await client.saveCatalogItem({
        kind: draft.kind,
        scope: draft.scope,
        workspaceId: draft.scope === "workspace" ? workspaceId : undefined,
        slug: draft.slug,
        name: draft.name,
        description: draft.description,
        tags,
        body: draft.body,
        confirmSecretWarning
      });
      setCatalog(res.catalog);
      setStatusMessage(`Saved ${res.item.name} (${res.item.scope})`);
      setDraft({
        kind: res.item.kind,
        scope: res.item.scope,
        slug: res.item.slug,
        name: res.item.name,
        description: res.item.description,
        tagsText: res.item.tags.join(", "),
        body: res.item.body,
        isNew: false
      });
    } catch (err) {
      const rpcErr = err as Error & { data?: { secretWarning?: boolean } };
      if (rpcErr?.data?.secretWarning) {
        setSecretWarning(rpcErr.message);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    await submitSave(false);
  }

  const allSkills = catalog?.allSkills ?? [];
  const allMemories = catalog?.allMemories ?? [];

  function renderCatalogCard(item: CatalogItemInfo) {
    const budget = formatBudgetLabel(item.wordBudgetStatus);
    const isSelected =
      draft && !draft.isNew && draft.kind === item.kind && draft.name === item.name && draft.scope === item.scope;

    return (
      <button
        type="button"
        key={`${item.kind}:${item.scope}:${item.name}`}
        className={`catalog-card ${isSelected ? "selected" : ""}`}
        onClick={() => openItemEditor(item)}
      >
        <div className="catalog-card-top">
          <div className="catalog-card-title-row">
            <span className="catalog-item-name">{item.name}</span>
            <span className={`scope-badge ${item.scope}`}>
              {item.scope === "workspace" ? `Workspace (${workspaceId})` : "Global"}
            </span>
            {item.overridesGlobal && (
              <span className="scope-badge override">Overrides Global</span>
            )}
            {item.overriddenByWorkspace && (
              <span className="scope-badge overridden">Overridden</span>
            )}
          </div>
          <div className="catalog-metrics">
            <span className="mono-meta">~{item.tokenEstimate} tok</span>
            <span className="mono-meta">{item.wordCount} words</span>
            <span className={budget.className}>{budget.label}</span>
          </div>
        </div>
        {item.description && <p className="catalog-card-desc">{item.description}</p>}
        <div className="catalog-card-footer">
          {item.tags.map((tag) => (
            <span key={tag} className="tag-chip">
              #{tag}
            </span>
          ))}
          {item.scripts && item.scripts.length > 0 && (
            <span className="mono-meta">Scripts: {item.scripts.join(", ")}</span>
          )}
          {item.references && item.references.length > 0 && (
            <span className="mono-meta">Refs: {item.references.join(", ")}</span>
          )}
        </div>
      </button>
    );
  }

  return (
    <div className="page-scroll">
      <div className="skills-memory-layout">
        <div className="panel-card">
          <div className="catalog-header-row">
            <div>
              <h2>How Your Agent Evolves — Skill Polishing &amp; Modular Memory</h2>
              <p style={{ color: "var(--text-secondary)", lineHeight: 1.6, marginTop: 6 }}>
                Zivatron never silently pollutes your memory behind your back. Whenever you and
                your agent work through a tricky workflow, fix an error, or establish a business
                rule, <strong>Evolve</strong> highlights those moments so a smaller local model
                can draft a clean <strong>Memory Module</strong> or polish a reusable{" "}
                <strong>Skill</strong> for your review before saving.
              </p>
            </div>
            <div className="catalog-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => openNewEditor("skill")}
              >
                + New Skill
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => openNewEditor("memory")}
              >
                + New Memory Module
              </button>
            </div>
          </div>
          <p className="mono-meta" style={{ marginTop: 8 }}>
            Active Workspace: {workspaceId} · Agent Host Home: {homeDir ?? "~/.harness"} · Soft
            module budget: ~1,500–2,000 words
          </p>
        </div>

        {error && (
          <div className="error-banner" role="alert">
            <strong>Catalog Error:</strong> {error}
          </div>
        )}
        {secretWarning && (
          <div className="error-banner" role="alert" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
            <div>
              <strong>Secret Warning:</strong> {secretWarning}
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={saving}
              onClick={() => void submitSave(true)}
            >
              Save Anyway
            </button>
          </div>
        )}
        {statusMessage && (
          <div className="status-banner" role="status">
            {statusMessage}
          </div>
        )}

        <div className="catalog-columns">
          <div className="catalog-list-col">
            <div className="panel-card">
              <div className="catalog-section-head">
                <h3>Skills ({allSkills.length})</h3>
                <span className="mono-meta">skills/&lt;slug&gt;/SKILL.md</span>
              </div>
              {loading && !catalog ? (
                <p className="mono-meta">Loading catalog…</p>
              ) : allSkills.length === 0 ? (
                <p className="mono-meta">
                  No Skills yet. Click &ldquo;+ New Skill&rdquo; to create one.
                </p>
              ) : (
                <div className="catalog-card-list">{allSkills.map(renderCatalogCard)}</div>
              )}
            </div>

            <div className="panel-card">
              <div className="catalog-section-head">
                <h3>Memory Modules ({allMemories.length})</h3>
                <span className="mono-meta">memories/&lt;topic&gt;.md</span>
              </div>
              {loading && !catalog ? (
                <p className="mono-meta">Loading catalog…</p>
              ) : allMemories.length === 0 ? (
                <p className="mono-meta">
                  No Memory Modules yet. Click &ldquo;+ New Memory Module&rdquo; to create one.
                </p>
              ) : (
                <div className="catalog-card-list">{allMemories.map(renderCatalogCard)}</div>
              )}
            </div>
          </div>

          <div className="catalog-editor-col">
            <div className="panel-card">
              <h3>
                {draft
                  ? `${draft.isNew ? "New" : "Edit"} ${draft.kind === "skill" ? "Skill" : "Memory Module"}`
                  : "Markdown & Frontmatter Viewer / Editor"}
              </h3>
              {!draft ? (
                <p style={{ color: "var(--text-secondary)", marginTop: 8 }}>
                  Select any Skill or Memory Module on the left to inspect or edit its YAML
                  frontmatter and Markdown body, or create a new global or Workspace-scoped item.
                </p>
              ) : (
                <form className="catalog-editor-form" onSubmit={handleSave}>
                  <div className="catalog-form-row">
                    <label className="catalog-field">
                      <span>Name</span>
                      <input
                        className="ws-create-input"
                        value={draft.name}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        required
                      />
                    </label>
                    <label className="catalog-field">
                      <span>Scope</span>
                      <select
                        className="loadout-select"
                        value={draft.scope}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            scope: e.target.value === "workspace" ? "workspace" : "global"
                          })
                        }
                      >
                        <option value="global">Global (~/.harness)</option>
                        <option value="workspace">Workspace ({workspaceId})</option>
                      </select>
                    </label>
                  </div>

                  <label className="catalog-field">
                    <span>Description</span>
                    <input
                      className="ws-create-input"
                      value={draft.description}
                      onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                      placeholder="1-line summary for the Decision Router"
                    />
                  </label>

                  <label className="catalog-field">
                    <span>Tags (comma-separated)</span>
                    <input
                      className="ws-create-input"
                      value={draft.tagsText}
                      onChange={(e) => setDraft({ ...draft, tagsText: e.target.value })}
                      placeholder="billing, sop, procurement"
                    />
                  </label>

                  <label className="catalog-field">
                    <span>Markdown Body</span>
                    <textarea
                      className="catalog-textarea"
                      rows={10}
                      value={draft.body}
                      onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                      placeholder="Write concise instructions or topic-scoped memory..."
                    />
                  </label>

                  <div className="catalog-editor-actions">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setDraft(null)}
                    >
                      Close
                    </button>
                    <button type="submit" className="btn btn-primary" disabled={saving}>
                      {saving ? "Saving…" : "Save Changes"}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
