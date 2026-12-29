import React from "react";

export interface CompactionSettingsCardProps {
  preferInBandCompaction: boolean;
  onTogglePreferInBand: (nextValue: boolean) => void;
}

export function CompactionSettingsCard({
  preferInBandCompaction,
  onTogglePreferInBand
}: CompactionSettingsCardProps) {
  return (
    <div className="panel-card" data-testid="compaction-settings-card">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 12,
          flexWrap: "wrap"
        }}
      >
        <div>
          <strong style={{ fontSize: "14px" }}>
            Context Compaction (65% → 80% Frozen-Prefix &amp; Fallback Ladder)
          </strong>
          <p className="mono-meta" style={{ marginTop: 4 }}>
            By default, crossing 65% spawns an async Compaction Sub-Agent on a smaller local
            Hardware Node and snaps instantaneously at 80%. Enable In-Band mode to summarize on the
            active model reusing its live warm KV cache instead.
          </p>
        </div>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13 }}>
          <input
            type="checkbox"
            data-testid="prefer-inband-compaction-toggle"
            aria-label="Prefer In-Band warm-cache compaction"
            checked={preferInBandCompaction}
            onChange={(e) => onTogglePreferInBand(e.target.checked)}
          />
          <span>Prefer In-Band warm-cache compaction</span>
        </label>
      </div>
    </div>
  );
}
