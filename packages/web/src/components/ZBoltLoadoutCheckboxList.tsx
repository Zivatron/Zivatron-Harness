import React, { useState } from "react";
import type { CatalogItemInfo, LoadoutItemStatus } from "../acp-client.ts";
import { ZBOLT_PATH } from "../zbolt-utils.ts";

export type LoadoutSurfaceId = "top" | "composer" | "inspector";

export type LoadoutToggleAction = "enable" | "drop_compact" | "drop_force" | "cancel_drop";

export type LoadoutItemKind = "skill" | "memory" | "mcp";

export interface LoadoutItemOption {
  id?: string;
  name: string;
  description?: string;
  tokenEstimate?: number;
}

export interface ZBoltLoadoutCheckboxListProps {
  surface: LoadoutSurfaceId;
  kind: LoadoutItemKind;
  items: Array<CatalogItemInfo | LoadoutItemOption>;
  getStatus: (kind: LoadoutItemKind, name: string) => LoadoutItemStatus;
  onAction: (kind: LoadoutItemKind, name: string, action: LoadoutToggleAction) => void;
  hasActiveKvPrefix?: boolean;
  emptyLabel?: string;
}

export function ZBoltLoadoutCheckboxList({
  surface,
  kind,
  items,
  getStatus,
  onAction,
  hasActiveKvPrefix = true,
  emptyLabel
}: ZBoltLoadoutCheckboxListProps) {
  const [pendingDropName, setPendingDropName] = useState<string | null>(null);

  if (items.length === 0) {
    return (
      <div className="mono-meta" style={{ padding: "6px 8px" }}>
        {emptyLabel ??
          `No ${kind === "skill" ? "Skills" : kind === "memory" ? "Memory Modules" : "MCP Servers"} found.`}
      </div>
    );
  }

  return (
    <div className="matrix-list">
      {items.map((item) => {
        const itemKey = kind === "mcp" && "id" in item && item.id ? item.id : item.name;
        const status = getStatus(kind, itemKey);
        const isOn = status === "on";
        const isDropping = status === "dropping";
        const showMicroChoice = hasActiveKvPrefix && pendingDropName === itemKey && isOn;

        return (
          <div className="chk-item-wrap" key={`${surface}-${kind}-${itemKey}`}>
            <button
              type="button"
              role="checkbox"
              aria-checked={isOn ? "true" : isDropping ? "mixed" : "false"}
              aria-label={`${item.name} (${status})`}
              data-testid={`loadout-chk-${surface}-${kind}-${itemKey}`}
              data-status={status}
              className={`chk-row ${isOn ? "is-on" : ""} ${isDropping ? "is-dropping" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                if (status === "off") {
                  setPendingDropName(null);
                  onAction(kind, itemKey, "enable");
                } else if (status === "dropping") {
                  setPendingDropName(null);
                  onAction(kind, itemKey, "cancel_drop");
                } else if (!hasActiveKvPrefix) {
                  setPendingDropName(null);
                  onAction(kind, itemKey, "drop_force");
                } else {
                  setPendingDropName((prev) => (prev === itemKey ? null : itemKey));
                }
              }}
            >
              <span className="chk-row-left">
                <span className="cb-box">
                  {isOn ? (
                    <svg
                      width={11}
                      height={11}
                      viewBox="0 0 24 24"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <path d={ZBOLT_PATH} />
                    </svg>
                  ) : isDropping ? (
                    <span style={{ fontSize: 10, fontWeight: 700, lineHeight: 1 }}>–</span>
                  ) : null}
                </span>
                <span className="cb-label-col">
                  <span className="cb-name">{item.name}</span>
                  {item.description && <span className="cb-desc">{item.description}</span>}
                </span>
              </span>
              <span className="cb-right">
                {isDropping ? (
                  <span
                    className="state-tag dropping"
                    data-testid={`drop-badge-${surface}-${kind}-${itemKey}`}
                  >
                    Drop @ 65%
                  </span>
                ) : isOn ? (
                  <span className="tok-pill">
                    {typeof item.tokenEstimate === "number" ? `~${item.tokenEstimate} tok` : "ON"}
                  </span>
                ) : (
                  <span className="tok-pill" style={{ opacity: 0.55 }}>
                    OFF
                  </span>
                )}
              </span>
            </button>

            {showMicroChoice && (
              <div
                className="drop-micro-choice"
                data-testid={`drop-micro-choice-${surface}-${kind}-${itemKey}`}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="drop-micro-title">
                  <strong>{item.name}</strong> is in the active KV prefix. Choose how to remove it:
                </div>
                <div className="drop-micro-btns">
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={() => {
                      setPendingDropName(null);
                      onAction(kind, itemKey, "drop_compact");
                    }}
                  >
                    Drop at next compaction (KV Safe)
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-xs"
                    onClick={() => {
                      setPendingDropName(null);
                      onAction(kind, itemKey, "drop_force");
                    }}
                  >
                    Force drop now (Resets KV)
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
