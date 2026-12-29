import React from "react";

export interface YoloWarningBannerProps {
  visible: boolean;
  unrestrictedYolo: boolean;
  workspaceName: string;
  onSwitchToBalanced: () => void;
}

export function YoloWarningBanner({
  visible,
  unrestrictedYolo,
  workspaceName,
  onSwitchToBalanced
}: YoloWarningBannerProps) {
  if (!visible) return null;

  return (
    <div
      className="yolo-banner visible"
      role="status"
      data-testid="yolo-warning-banner"
    >
      <span>
        <strong>YOLO Mode Active</strong> ({workspaceName}) — Tools run automatically without
        confirmation.{" "}
        {unrestrictedYolo
          ? "Unrestricted YOLO enabled: catastrophic command guard is OFF."
          : "Catastrophic OS/disk-wipe commands remain blocked."}
      </span>
      <button type="button" onClick={onSwitchToBalanced}>
        Switch to Balanced
      </button>
    </div>
  );
}
