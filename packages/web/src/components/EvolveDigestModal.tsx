import React, { useMemo, useState } from "react";
import type {
  CatalogEvolutionRecordInfo,
  CatalogItemInfo,
  EvolveCaptureKind,
  EvolveSuggestionInfo
} from "../acp-client.ts";

const BUILTIN_EVOLVE_SKILL_NAMES = new Set([
  "zivatronmemorywriter",
  "zivatronskillwriter",
  "zivatron-memory-writer",
  "zivatron-skill-writer",
  "memory-writer",
  "skill-polisher"
]);

export interface EvolveDigestModalProps {
  suggestions: EvolveSuggestionInfo[];
  evolutions: CatalogEvolutionRecordInfo[];
  existingMemories?: CatalogItemInfo[];
  existingSkills?: CatalogItemInfo[];
  onLaunchCapture: (params: {
    sessionId: string;
    kind: EvolveCaptureKind;
    scope?: "global" | "workspace";
    targetName?: string;
    sourceEventId?: string | null;
    suggestionId?: string;
    hint?: string;
  }) => void;
  onDismissSuggestion: (suggestionId: string) => Promise<void>;
  onClose: () => void;
}

export function EvolveDigestModal({
  suggestions,
  evolutions,
  existingMemories = [],
  existingSkills = [],
  onLaunchCapture,
  onDismissSuggestion,
  onClose
}: EvolveDigestModalProps) {
  const userSkills = useMemo(
    () =>
      existingSkills.filter(
        (s) => !BUILTIN_EVOLVE_SKILL_NAMES.has(s.name.toLowerCase())
      ),
    [existingSkills]
  );
  const [selectedMemTargetById, setSelectedMemTargetById] = useState<Record<string, string>>({});
  const [selectedSkillTargetById, setSelectedSkillTargetById] = useState<Record<string, string>>({});
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Evolve Digest"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1150,
        background: "rgba(2, 6, 23, 0.74)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20
      }}
    >
      <div
        className="card"
        style={{
          width: "min(720px, 95vw)",
          maxHeight: "86vh",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 14,
          padding: 18,
          background: "#0B1120",
          border: "1px solid rgba(96, 165, 250, 0.38)"
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16 }}>Evolve Digest</h3>
            <div className="mono-meta" style={{ marginTop: 2 }}>
              How Your Agent Evolves — human-reviewed lessons surfaced after completed turns, with zero silent auto-writes
            </div>
          </div>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-secondary)" }}>
            Suggested Captures ({suggestions.length})
          </div>
          {suggestions.length === 0 ? (
            <div className="mono-meta" style={{ padding: "10px 0" }}>
              No pending Evolve suggestions yet. Complete a troubleshooting turn or click Evolve in the composer anytime.
            </div>
          ) : (
            suggestions.map((sug) => (
              <div
                key={sug.id}
                data-testid="evolve-digest-item"
                style={{
                  padding: "10px 12px",
                  borderRadius: 8,
                  background: "rgba(15, 23, 42, 0.78)",
                  border: "1px solid var(--border-subtle)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{sug.sessionTitle}</span>
                  <span className="pill-chip">
                    {sug.source === "jev_router" ? "Warm Decision Router" : "Local Heuristic"}
                  </span>
                </div>
                <div style={{ fontSize: 12.5, color: "#DBEAFE" }}>{sug.reason}</div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 2 }}>
                  <button
                    type="button"
                    className={`btn ${sug.suggestedKind === "memory" ? "btn-primary" : "btn-secondary"}`}
                    onClick={() => {
                      onLaunchCapture({
                        sessionId: sug.sessionId,
                        kind: "memory",
                        sourceEventId: sug.turnEventId,
                        suggestionId: sug.id,
                        hint: sug.reason
                      });
                      onClose();
                    }}
                  >
                    Create Memory
                  </button>
                  <button
                    type="button"
                    className={`btn ${sug.suggestedKind === "skill" ? "btn-primary" : "btn-secondary"}`}
                    onClick={() => {
                      onLaunchCapture({
                        sessionId: sug.sessionId,
                        kind: "skill",
                        sourceEventId: sug.turnEventId,
                        suggestionId: sug.id,
                        hint: sug.reason
                      });
                      onClose();
                    }}
                  >
                    Create Skill
                  </button>

                  {existingMemories.length > 0 && (
                    <select
                      aria-label={`Target Memory for ${sug.sessionTitle}`}
                      className="loadout-select"
                      style={{ padding: "3px 7px", fontSize: 11.5 }}
                      value={
                        selectedMemTargetById[sug.id] ??
                        `${existingMemories[0].scope}::${existingMemories[0].name}`
                      }
                      onChange={(e) =>
                        setSelectedMemTargetById((prev) => ({
                          ...prev,
                          [sug.id]: e.target.value
                        }))
                      }
                    >
                      {existingMemories.map((m) => (
                        <option key={`${m.scope}::${m.name}`} value={`${m.scope}::${m.name}`}>
                          {m.name} ({m.scope})
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={existingMemories.length === 0}
                    onClick={() => {
                      const rawKey =
                        selectedMemTargetById[sug.id] ??
                        (existingMemories[0]
                          ? `${existingMemories[0].scope}::${existingMemories[0].name}`
                          : "");
                      const [sc, nm] = rawKey.split("::");
                      onLaunchCapture({
                        sessionId: sug.sessionId,
                        kind: "memory",
                        scope: sc === "global" ? "global" : "workspace",
                        ...(nm ? { targetName: nm } : {}),
                        sourceEventId: sug.turnEventId,
                        suggestionId: sug.id,
                        hint: sug.reason
                      });
                      onClose();
                    }}
                  >
                    Update Memory
                  </button>

                  {userSkills.length > 0 && (
                    <select
                      aria-label={`Target Skill for ${sug.sessionTitle}`}
                      className="loadout-select"
                      style={{ padding: "3px 7px", fontSize: 11.5 }}
                      value={
                        selectedSkillTargetById[sug.id] ??
                        `${userSkills[0].scope}::${userSkills[0].name}`
                      }
                      onChange={(e) =>
                        setSelectedSkillTargetById((prev) => ({
                          ...prev,
                          [sug.id]: e.target.value
                        }))
                      }
                    >
                      {userSkills.map((s) => (
                        <option key={`${s.scope}::${s.name}`} value={`${s.scope}::${s.name}`}>
                          {s.name} ({s.scope})
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={userSkills.length === 0}
                    onClick={() => {
                      const rawKey =
                        selectedSkillTargetById[sug.id] ??
                        (userSkills[0]
                          ? `${userSkills[0].scope}::${userSkills[0].name}`
                          : "");
                      const [sc, nm] = rawKey.split("::");
                      onLaunchCapture({
                        sessionId: sug.sessionId,
                        kind: "skill",
                        scope: sc === "global" ? "global" : "workspace",
                        ...(nm ? { targetName: nm } : {}),
                        sourceEventId: sug.turnEventId,
                        suggestionId: sug.id,
                        hint: sug.reason
                      });
                      onClose();
                    }}
                  >
                    Update Skill
                  </button>

                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void onDismissSuggestion(sug.id)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        {evolutions.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-secondary)" }}>
              Recent Evolution History ({evolutions.length})
            </div>
            {evolutions.slice(0, 10).map((evo) => (
              <div
                key={evo.id}
                className="mono-meta"
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  padding: "5px 8px",
                  borderRadius: 6,
                  background: "rgba(15, 23, 42, 0.5)"
                }}
              >
                <span>
                  [{evo.action}] {evo.kind}: <strong>{evo.name}</strong> ({evo.scope}) · {evo.wordCount}w
                </span>
                <span>{new Date(evo.createdAt).toLocaleString()}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
