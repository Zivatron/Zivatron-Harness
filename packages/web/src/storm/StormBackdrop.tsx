import React, { useEffect, useRef } from "react";
import { StormController } from "./controller.ts";
import type { StormPaletteId } from "./types.ts";

export interface StormAppearanceState {
  paletteId: StormPaletteId;
  intensity: number;
  veil: number;
  timeScale: number;
  paused: boolean;
  reseedCount: number;
  manualPulseCount: number;
}

export const DEFAULT_STORM_APPEARANCE: StormAppearanceState = {
  paletteId: "obsidian",
  intensity: 0.56,
  veil: 0.62,
  timeScale: 0.48,
  paused: false,
  reseedCount: 0,
  manualPulseCount: 0
};

export interface StormBackdropProps {
  isStreaming?: boolean;
  appearance?: StormAppearanceState;
}

export function StormBackdrop({
  isStreaming = false,
  appearance = DEFAULT_STORM_APPEARANCE
}: StormBackdropProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const controllerRef = useRef<StormController | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let controller: StormController | null = null;
    try {
      controller = new StormController(canvas, {
        paletteId: appearance.paletteId,
        intensity: appearance.intensity,
        veil: appearance.veil,
        timeScale: appearance.timeScale
      });
      controllerRef.current = controller;
      controller.start();
    } catch {
      // Graceful headless / non-WebGL2 fallback (e.g. jsdom tests or software fallback)
      controllerRef.current = null;
    }

    return () => {
      controller?.dispose();
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.setPalette(appearance.paletteId);
  }, [appearance.paletteId]);

  useEffect(() => {
    controllerRef.current?.setIntensity(appearance.intensity);
  }, [appearance.intensity]);

  useEffect(() => {
    controllerRef.current?.setVeil(appearance.veil);
  }, [appearance.veil]);

  useEffect(() => {
    controllerRef.current?.setTimeScale(appearance.timeScale);
  }, [appearance.timeScale]);

  useEffect(() => {
    controllerRef.current?.setPaused(appearance.paused);
  }, [appearance.paused]);

  useEffect(() => {
    if (appearance.reseedCount > 0) {
      controllerRef.current?.reseed();
    }
  }, [appearance.reseedCount]);

  useEffect(() => {
    if (appearance.manualPulseCount > 0) {
      controllerRef.current?.emitPulse(1.15);
    }
  }, [appearance.manualPulseCount]);

  // Emit synaptic lightning bursts into the central Z constellation while streaming
  useEffect(() => {
    const ctrl = controllerRef.current;
    if (!ctrl || !isStreaming) return;
    ctrl.emitPulse(1.25);
    const interval = window.setInterval(() => {
      ctrl.emitPulse(1.15);
    }, 900);
    return () => window.clearInterval(interval);
  }, [isStreaming]);

  return (
    <div className="storm-backdrop-layer">
      <canvas
        ref={canvasRef}
        className="storm-canvas"
        data-testid="neural-storm-canvas"
        aria-hidden="true"
      />
    </div>
  );
}

export interface StormSettingsCardProps {
  appearance: StormAppearanceState;
  onChange: (next: StormAppearanceState) => void;
}

export function StormSettingsCard({ appearance, onChange }: StormSettingsCardProps) {
  return (
    <div className="panel-card" role="region" aria-label="Backdrop controls">
      <div>
        <h3 style={{ fontSize: "14px" }}>Appearance · Neural Storm Backdrop</h3>
        <p className="mono-meta" style={{ marginTop: 2 }}>
          Customize the Center Stage WebGL2 Neural Storm palette, glow intensity, and motion.
        </p>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 14 }}>
        <div className="storm-ctrl-stack">
          <div className="storm-ctrl-row">
            <span className="storm-ctrl-label">Palette</span>
          </div>
          <div className="storm-theme-pills">
            {(
              [
                { id: "obsidian", label: "Obsidian" },
                { id: "indigo", label: "Indigo" },
                { id: "slate", label: "Abyssal" }
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                className={`storm-pill-btn ${appearance.paletteId === t.id ? "active" : ""}`}
                onClick={() => onChange({ ...appearance, paletteId: t.id })}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div className="storm-ctrl-stack">
          <div className="storm-ctrl-row">
            <span className="storm-ctrl-label">Subtlety</span>
            <span className="storm-ctrl-val">{appearance.intensity.toFixed(2)}</span>
          </div>
          <input
            aria-label="Backdrop subtlety"
            type="range"
            min="0.20"
            max="1.00"
            step="0.01"
            value={appearance.intensity}
            onChange={(e) => onChange({ ...appearance, intensity: parseFloat(e.target.value) })}
          />
        </div>

        <div className="storm-ctrl-stack">
          <div className="storm-ctrl-row">
            <span className="storm-ctrl-label">Fog &amp; Halftone</span>
            <span className="storm-ctrl-val">{appearance.veil.toFixed(2)}</span>
          </div>
          <input
            aria-label="Backdrop fog"
            type="range"
            min="0.00"
            max="1.00"
            step="0.01"
            value={appearance.veil}
            onChange={(e) => onChange({ ...appearance, veil: parseFloat(e.target.value) })}
          />
        </div>

        <div className="storm-ctrl-stack">
          <div className="storm-ctrl-row">
            <span className="storm-ctrl-label">Time Scale</span>
            <span className="storm-ctrl-val">{appearance.timeScale.toFixed(2)}×</span>
          </div>
          <input
            aria-label="Backdrop time scale"
            type="range"
            min="0.15"
            max="1.20"
            step="0.01"
            value={appearance.timeScale}
            onChange={(e) => onChange({ ...appearance, timeScale: parseFloat(e.target.value) })}
          />
        </div>
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          className={`btn btn-secondary ${appearance.paused ? "active" : ""}`}
          onClick={() => onChange({ ...appearance, paused: !appearance.paused })}
        >
          {appearance.paused ? "Resume Motion" : "Pause Motion"}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() =>
            onChange({ ...appearance, manualPulseCount: appearance.manualPulseCount + 1 })
          }
        >
          Emit Z-Bolt Pulse
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => onChange({ ...appearance, reseedCount: appearance.reseedCount + 1 })}
        >
          New Storm Constellation
        </button>
      </div>
    </div>
  );
}
