import React, { useEffect, useMemo, useState } from "react";
import type {
  CatalogItemInfo,
  EvolveCaptureKind,
  EvolveDraftInfo,
  EvolveSplitModuleDraftInfo,
  SaveEvolveDraftPayload
} from "../acp-client.ts";

export interface EvolveDiffPreviewModalProps {
  draft: EvolveDraftInfo;
  existingSkills?: CatalogItemInfo[];
  existingMemories?: CatalogItemInfo[];
  onPreviewEdits: (input: {
    draftId: string;
    scope: "global" | "workspace";
    kind?: "memory" | "skill";
    name: string;
    description: string;
    tags: string[];
    body: string;
  }) => Promise<EvolveDraftInfo>;
  onRedraft?: (input: {
    kind: EvolveCaptureKind;
    scope: "global" | "workspace";
    targetName?: string;
  }) => Promise<void>;
  onInspectTranscript?: (childSessionId: string) => void;
  onSave: (input: SaveEvolveDraftPayload) => Promise<void>;
  onCancel: (draftId: string) => Promise<void>;
}

const BUILTIN_EVOLVE_SKILL_NAMES = new Set([
  "zivatronmemorywriter",
  "zivatronskillwriter",
  "zivatron-memory-writer",
  "zivatron-skill-writer",
  "memory-writer",
  "skill-polisher"
]);

function toSafeSlug(raw: string, fallback = "captured-item"): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || fallback;
}

function countWordsLocal(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function formatFrontmatterDoc(params: {
  name: string;
  description: string;
  tags: string[];
  body: string;
}): string {
  const lines = [
    "---",
    `name: ${params.name.trim()}`,
    `description: ${params.description.trim()}`
  ];
  if (params.tags.length > 0) {
    lines.push("tags:");
    for (const t of params.tags) {
      lines.push(`  - ${t}`);
    }
  }
  lines.push("---", params.body.trim(), "");
  return lines.join("\n");
}

function buildSplitUnifiedDiffPreview(params: {
  draft: EvolveDraftInfo;
  scope: "global" | "workspace";
  kind: EvolveCaptureKind;
  splitModules: EvolveSplitModuleDraftInfo[];
}): string {
  const prefix = params.scope === "workspace" ? ".harness/" : "";
  const buildLabel = (slug: string) =>
    params.kind === "skill"
      ? `${prefix}skills/${slug}/SKILL.md`
      : `${prefix}memories/${slug}.md`;

  const blocks: string[] = [];
  const origSlug = toSafeSlug(params.draft.slug || params.draft.name || "captured-item");
  const splitSlugs = new Set(params.splitModules.map((m) => toSafeSlug(m.name)));

  // Show removal diff of superseded original monolith when updating an existing item
  if (
    params.draft.action === "update" &&
    params.draft.existingRaw &&
    !splitSlugs.has(origSlug)
  ) {
    const origLines = params.draft.existingRaw.replace(/\r\n/g, "\n").split("\n");
    if (origLines.length > 0 && origLines[origLines.length - 1] === "") {
      origLines.pop();
    }
    const origLabel = buildLabel(origSlug);
    blocks.push(
      [
        `--- a/${origLabel}`,
        "+++ /dev/null",
        `@@ -1,${origLines.length} +0,0 @@`,
        ...origLines.map((l) => `-${l}`)
      ].join("\n")
    );
  }

  for (const mod of params.splitModules) {
    const slug = toSafeSlug(mod.name);
    const label = buildLabel(slug);
    const rawDoc = formatFrontmatterDoc({
      name: mod.name,
      description: mod.description,
      tags: mod.tags,
      body: mod.body
    });
    const newLines = rawDoc.replace(/\r\n/g, "\n").split("\n");
    if (newLines.length > 0 && newLines[newLines.length - 1] === "") {
      newLines.pop();
    }
    blocks.push(
      [
        "--- /dev/null",
        `+++ b/${label}`,
        `@@ -0,0 +1,${newLines.length} @@`,
        ...newLines.map((l) => `+${l}`)
      ].join("\n")
    );
  }

  return blocks.join("\n\n");
}

function renderUnifiedDiffLines(unifiedDiff: string) {
  const lines = unifiedDiff.split("\n");
  return lines.map((line, idx) => {
    let color = "var(--text-secondary)";
    let bg = "transparent";
    if (line.startsWith("+++") || line.startsWith("---")) {
      color = "#93C5FD";
    } else if (line.startsWith("@@")) {
      color = "#A78BFA";
    } else if (line.startsWith("+")) {
      color = "#86EFAC";
      bg = "rgba(34, 197, 94, 0.12)";
    } else if (line.startsWith("-")) {
      color = "#FCA5A5";
      bg = "rgba(239, 68, 68, 0.12)";
    }
    return (
      <div
        key={idx}
        style={{
          color,
          background: bg,
          padding: "1px 8px",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word"
        }}
      >
        {line || " "}
      </div>
    );
  });
}

export function EvolveDiffPreviewModal({
  draft,
  existingSkills = [],
  existingMemories = [],
  onPreviewEdits,
  onRedraft,
  onInspectTranscript,
  onSave,
  onCancel
}: EvolveDiffPreviewModalProps) {
  const [scope, setScope] = useState<"global" | "workspace">(draft.scope);
  const [redraftKind, setRedraftKind] = useState<EvolveCaptureKind>(draft.kind);
  const [redraftTarget, setRedraftTarget] = useState<string>(
    draft.action === "update" ? draft.name : ""
  );
  const [name, setName] = useState(draft.name);
  const [description, setDescription] = useState(draft.description);
  const [tagsText, setTagsText] = useState(draft.tags.join(", "));
  const [body, setBody] = useState(draft.body);
  const [isEditing, setIsEditing] = useState(false);
  const [useSplitMode, setUseSplitMode] = useState(false);
  const [splitModules, setSplitModules] = useState<EvolveSplitModuleDraftInfo[]>(
    draft.budgetWarning?.suggestedSplit ?? []
  );
  const [actionOverride, setActionOverride] = useState<"prune" | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [secretWarningMatches, setSecretWarningMatches] = useState<string[]>(
    draft.secretWarningMatches ?? []
  );

  // Sync local form fields when the background sub-agent finishes drafting
  useEffect(() => {
    setScope(draft.scope);
    setRedraftKind(draft.kind);
    setRedraftTarget(draft.action === "update" ? draft.name : "");
    setName(draft.name);
    setDescription(draft.description);
    setTagsText(draft.tags.join(", "));
    setBody(draft.body);
    setUseSplitMode(false);
    setIsEditing(false);
    setSplitModules(draft.budgetWarning?.suggestedSplit ?? []);
    setSecretWarningMatches(draft.secretWarningMatches ?? []);
  }, [draft.id, draft.status]);

  const targetCandidates = useMemo(() => {
    const rawPool = redraftKind === "skill" ? existingSkills : existingMemories;
    return rawPool.filter(
      (item) =>
        redraftKind !== "skill" || !BUILTIN_EVOLVE_SKILL_NAMES.has(item.name.toLowerCase())
    );
  }, [existingMemories, existingSkills, redraftKind]);

  const effectiveUnifiedDiff = useMemo(() => {
    if (useSplitMode && splitModules.length > 0) {
      return buildSplitUnifiedDiffPreview({
        draft,
        scope,
        kind: draft.kind,
        splitModules
      });
    }
    return draft.unifiedDiff;
  }, [draft, scope, splitModules, useSplitMode]);

  function parseTags(): string[] {
    return tagsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }

  async function handleScopeSwitch(nextScope: "global" | "workspace") {
    setScope(nextScope);
    if (draft.status !== "ready" || useSplitMode) return;
    try {
      const updated = await onPreviewEdits({
        draftId: draft.id,
        scope: nextScope,
        kind: draft.kind,
        name,
        description,
        tags: parseTags(),
        body
      });
      setSecretWarningMatches(updated.secretWarningMatches ?? []);
    } catch {
      // ignore preview error
    }
  }

  async function handleToggleEdit() {
    if (isEditing && draft.status === "ready" && !useSplitMode) {
      try {
        const updated = await onPreviewEdits({
          draftId: draft.id,
          scope,
          kind: draft.kind,
          name,
          description,
          tags: parseTags(),
          body
        });
        setSecretWarningMatches(updated.secretWarningMatches ?? []);
      } catch {
        // ignore
      }
    }
    setIsEditing((prev) => !prev);
  }

  async function handleApplyPrune() {
    if (!draft.budgetWarning?.suggestedPrunedBody) return;
    const pruned = draft.budgetWarning.suggestedPrunedBody;
    setBody(pruned);
    setUseSplitMode(false);
    setActionOverride("prune");
    try {
      const updated = await onPreviewEdits({
        draftId: draft.id,
        scope,
        kind: draft.kind,
        name,
        description,
        tags: parseTags(),
        body: pruned
      });
      setSecretWarningMatches(updated.secretWarningMatches ?? []);
    } catch {
      // ignore
    }
  }

  function updateSplitModuleAt(
    index: number,
    patch: Partial<{ name: string; description: string; tags: string[]; body: string }>
  ) {
    setSplitModules((prev) =>
      prev.map((mod, idx) => {
        if (idx !== index) return mod;
        const nextName = patch.name !== undefined ? patch.name : mod.name;
        const nextBody = patch.body !== undefined ? patch.body : mod.body;
        return {
          ...mod,
          ...patch,
          slug: toSafeSlug(nextName),
          wordCount: countWordsLocal(nextBody)
        };
      })
    );
    setSecretWarningMatches([]);
    setSaveError(null);
  }

  async function handleSaveClick(confirmSecretWarning = false) {
    setSaving(true);
    setSaveError(null);
    try {
      await onSave({
        draftId: draft.id,
        scope,
        kind: draft.kind,
        name,
        description,
        tags: parseTags(),
        body,
        confirmSecretWarning,
        ...(useSplitMode && splitModules.length > 0
          ? {
              splitModules: splitModules.map((m) => ({
                name: m.name,
                description: m.description,
                tags: m.tags,
                body: m.body
              }))
            }
          : {}),
        ...(actionOverride ? { actionOverride } : {})
      });
    } catch (err) {
      const e = err as Error & { code?: number; data?: { secretWarning?: boolean; matches?: string[] } };
      if (e.code === -32010 && e.data?.secretWarning) {
        setSecretWarningMatches(e.data.matches ?? ["Potential secret pattern detected"]);
        setSaveError(e.message);
      } else {
        setSaveError(e.message || "Failed to save draft");
      }
    } finally {
      setSaving(false);
    }
  }

  const kindLabel = draft.kind === "skill" ? "Skill" : "Memory Module";

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Evolve Diff Preview"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1200,
        background: "rgba(2, 6, 23, 0.78)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20
      }}
    >
      <div
        className="card"
        style={{
          width: "min(860px, 96vw)",
          maxHeight: "90vh",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 12,
          padding: 18,
          background: "#0B1120",
          border: "1px solid rgba(96, 165, 250, 0.42)",
          boxShadow: "0 20px 50px rgba(0, 0, 0, 0.65)"
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16 }}>
              Evolve · {kindLabel} Diff Preview
            </h3>
            <div className="mono-meta" style={{ marginTop: 3 }}>
              Sub-Agent: <strong>{draft.skillUsed}</strong> · Node: {draft.nodeId} ({draft.modelId}) ·{" "}
              {draft.action === "update" ? "Updating existing" : "Creating new"}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {draft.childSessionId && onInspectTranscript && (
              <button
                type="button"
                className="answer-action-btn"
                data-testid="evolve-inspect-transcript-btn"
                onClick={() => onInspectTranscript(draft.childSessionId!)}
              >
                Inspect Sub-Agent Transcript
              </button>
            )}
            <div className="segmented" aria-label="Target Scope">
              <button
                type="button"
                className={`seg-btn ${scope === "workspace" ? "active" : ""}`}
                onClick={() => void handleScopeSwitch("workspace")}
              >
                Workspace
              </button>
              <button
                type="button"
                className={`seg-btn ${scope === "global" ? "active" : ""}`}
                onClick={() => void handleScopeSwitch("global")}
              >
                Global
              </button>
            </div>
          </div>
        </div>

        {onRedraft && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
              padding: "6px 10px",
              borderRadius: 8,
              background: "rgba(15, 23, 42, 0.6)",
              border: "1px solid var(--border-subtle)"
            }}
          >
            <span className="mono-meta">Target / Re-Draft:</span>
            <select
              aria-label="Modal Evolve Kind"
              className="loadout-select"
              style={{ padding: "3px 8px", fontSize: 12 }}
              value={redraftKind}
              onChange={(e) => {
                setRedraftKind(e.target.value === "skill" ? "skill" : "memory");
                setRedraftTarget("");
              }}
            >
              <option value="memory">Memory Module</option>
              <option value="skill">Skill</option>
            </select>

            <select
              aria-label="Modal Evolve Target"
              className="loadout-select"
              style={{ padding: "3px 8px", fontSize: 12, maxWidth: 260 }}
              value={redraftTarget}
              onChange={(e) => setRedraftTarget(e.target.value)}
            >
              <option value="">Auto / Create New</option>
              {targetCandidates.map((item) => (
                <option key={`${item.scope}:${item.name}`} value={item.name}>
                  {item.name} ({item.scope})
                </option>
              ))}
            </select>

            <button
              type="button"
              className="btn btn-secondary"
              data-testid="evolve-redraft-btn"
              disabled={draft.status === "drafting" || saving}
              style={{ padding: "3px 10px", fontSize: 12 }}
              onClick={() =>
                void onRedraft({
                  kind: redraftKind,
                  scope,
                  ...(redraftTarget ? { targetName: redraftTarget } : {})
                })
              }
            >
              Re-Draft
            </button>
          </div>
        )}

        {draft.status === "drafting" && (
          <div
            data-testid="evolve-drafting-status"
            style={{
              padding: "16px 14px",
              borderRadius: 8,
              background: "rgba(30, 58, 138, 0.25)",
              border: "1px solid rgba(96, 165, 250, 0.35)",
              fontSize: 13
            }}
          >
            Drafting {kindLabel} in the background with <strong>{draft.skillUsed}</strong> on{" "}
            <code>{draft.nodeId}</code> ({draft.modelId})… Your main chat remains responsive and its KV cache is untouched.
          </div>
        )}

        {draft.status === "error" && (
          <div className="error-banner" role="alert">
            Evolve sub-agent failed: {draft.error || "Unknown error"}
          </div>
        )}

        {draft.status === "ready" && (
          <>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <span className="pill-chip">
                Target: <strong>{scope === "global" ? "Global (~/.harness)" : "Workspace (.harness)"}</strong>
              </span>
              <span className="pill-chip">
                {draft.wordCount} words (soft budget ~1,500–2,000)
              </span>
              {draft.sanitizedSecretCount > 0 && (
                <span
                  data-testid="evolve-sanitized-note"
                  className="pill-chip"
                  style={{ borderColor: "rgba(34, 197, 94, 0.45)", color: "#86EFAC" }}
                >
                  Replaced {draft.sanitizedSecretCount} raw secret
                  {draft.sanitizedSecretCount === 1 ? "" : "s"} with .env/keychain refs
                </span>
              )}
            </div>

            {draft.budgetWarning?.exceeded && (
              <div
                data-testid="evolve-budget-warning"
                style={{
                  padding: "10px 12px",
                  borderRadius: 8,
                  background: "rgba(245, 158, 11, 0.14)",
                  border: "1px solid rgba(245, 158, 11, 0.48)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8
                }}
              >
                <div style={{ fontSize: 12.5, color: "#FDE68A" }}>
                  <strong>Word Budget Warning:</strong> {draft.budgetWarning.message}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  <button
                    type="button"
                    className={`btn ${useSplitMode ? "btn-primary" : "btn-secondary"}`}
                    onClick={() => {
                      setUseSplitMode((v) => !v);
                      setActionOverride(undefined);
                    }}
                  >
                    {useSplitMode
                      ? `Split Active (${splitModules.length} Sub-Modules)`
                      : `Split into ${splitModules.length} Sub-Modules`}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void handleApplyPrune()}
                  >
                    Prune Stale Entries
                  </button>
                </div>
                {useSplitMode && splitModules.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    {splitModules.map((mod, idx) => (
                      <div key={idx} className="mono-meta">
                        • <strong>{mod.name}</strong> ({mod.wordCount} words) — {mod.description}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {secretWarningMatches.length > 0 && (
              <div
                data-testid="evolve-secret-warning"
                role="alert"
                style={{
                  padding: "10px 12px",
                  borderRadius: 8,
                  background: "rgba(239, 68, 68, 0.16)",
                  border: "1px solid rgba(239, 68, 68, 0.55)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8
                }}
              >
                <div style={{ fontSize: 12.5, color: "#FECACA" }}>
                  <strong>Secret Pattern Detected:</strong> {secretWarningMatches.join(", ")}. Replace raw credentials with{" "}
                  <code>.env</code> or keychain variable references before saving, or override explicitly.
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setIsEditing(true)}
                  >
                    Edit &amp; Remove Secret
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={saving}
                    onClick={() => void handleSaveClick(true)}
                  >
                    Save Anyway (Override Warning)
                  </button>
                </div>
              </div>
            )}

            {saveError && secretWarningMatches.length === 0 && (
              <div className="error-banner" role="alert">
                {saveError}
              </div>
            )}

            {isEditing ? (
              useSplitMode && splitModules.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  {splitModules.map((mod, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: 12,
                        borderRadius: 8,
                        background: "rgba(15, 23, 42, 0.65)",
                        border: "1px solid var(--border-subtle)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 8
                      }}
                    >
                      <div className="mono-meta" style={{ fontWeight: 600 }}>
                        Split Sub-Module {idx + 1} ({mod.wordCount} words)
                      </div>
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                        <label className="form-field">
                          <span>Name</span>
                          <input
                            aria-label={`Split Module ${idx + 1} Name`}
                            className="ws-create-input"
                            value={mod.name}
                            onChange={(e) =>
                              updateSplitModuleAt(idx, { name: e.target.value })
                            }
                          />
                        </label>
                        <label className="form-field">
                          <span>Tags (comma-separated)</span>
                          <input
                            aria-label={`Split Module ${idx + 1} Tags`}
                            className="ws-create-input"
                            value={mod.tags.join(", ")}
                            onChange={(e) =>
                              updateSplitModuleAt(idx, {
                                tags: e.target.value
                                  .split(",")
                                  .map((t) => t.trim())
                                  .filter(Boolean)
                              })
                            }
                          />
                        </label>
                      </div>
                      <label className="form-field">
                        <span>Description</span>
                        <input
                          aria-label={`Split Module ${idx + 1} Description`}
                          className="ws-create-input"
                          value={mod.description}
                          onChange={(e) =>
                            updateSplitModuleAt(idx, { description: e.target.value })
                          }
                        />
                      </label>
                      <label className="form-field">
                        <span>Markdown Body</span>
                        <textarea
                          aria-label={`Split Module ${idx + 1} Body`}
                          className="ws-create-input"
                          rows={7}
                          style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}
                          value={mod.body}
                          onChange={(e) =>
                            updateSplitModuleAt(idx, { body: e.target.value })
                          }
                        />
                      </label>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                    <label className="form-field">
                      <span>Name</span>
                      <input
                        aria-label="Draft Name"
                        className="ws-create-input"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                      />
                    </label>
                    <label className="form-field">
                      <span>Tags (comma-separated)</span>
                      <input
                        aria-label="Draft Tags"
                        className="ws-create-input"
                        value={tagsText}
                        onChange={(e) => setTagsText(e.target.value)}
                      />
                    </label>
                  </div>
                  <label className="form-field">
                    <span>Description</span>
                    <input
                      aria-label="Draft Description"
                      className="ws-create-input"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </label>
                  <label className="form-field">
                    <span>Markdown Body</span>
                    <textarea
                      aria-label="Markdown Body"
                      className="ws-create-input"
                      rows={12}
                      style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}
                      value={body}
                      onChange={(e) => {
                        setBody(e.target.value);
                        setSecretWarningMatches([]);
                        setSaveError(null);
                      }}
                    />
                  </label>
                </div>
              )
            ) : (
              <div
                data-testid="evolve-unified-diff"
                style={{
                  fontFamily: "var(--font-mono)",
                  fontSize: 12,
                  lineHeight: 1.45,
                  background: "rgba(2, 6, 23, 0.85)",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 8,
                  maxHeight: 340,
                  overflow: "auto",
                  padding: "8px 0"
                }}
              >
                {renderUnifiedDiffLines(effectiveUnifiedDiff)}
              </div>
            )}
          </>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={saving}
            onClick={() => void onCancel(draft.id)}
          >
            Cancel
          </button>
          {draft.status === "ready" && (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={saving}
                onClick={() => void handleToggleEdit()}
              >
                {isEditing ? "Preview Diff" : "Edit"}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving}
                onClick={() => void handleSaveClick(false)}
              >
                {saving
                  ? "Saving…"
                  : useSplitMode && splitModules.length > 0
                    ? `Save Split (${splitModules.length})`
                    : "Save"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
