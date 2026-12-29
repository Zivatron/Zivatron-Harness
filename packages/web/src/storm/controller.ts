import { NeuralStormGraph } from "./graph.ts";
import { WebGL2StormRenderer } from "./renderer.ts";
import { MAX_GPU_LIGHTS, type StormConfig, type StormPaletteId } from "./types.ts";

export class StormController {
  readonly config: StormConfig;
  paused = false;
  private rafId: number | null = null;
  private lastFrameMs = 0;
  elapsedSeconds = 0;
  private graph: NeuralStormGraph;
  private readonly renderer: WebGL2StormRenderer;
  private readonly resizeObserver?: ResizeObserver;
  private readonly onResize: () => void;
  private readonly onVisibilityChange: () => void;

  constructor(canvas: HTMLCanvasElement, initial?: Partial<StormConfig>) {
    this.config = {
      seed: 4219,
      intensity: 0.54,
      veil: 0.64,
      timeScale: 0.48,
      maxDpr: 2.0,
      maxPulses: MAX_GPU_LIGHTS,
      paletteId: "obsidian",
      ...initial
    };

    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      this.config.timeScale = 0.2;
    }

    this.graph = new NeuralStormGraph(this.config.seed);
    this.renderer = new WebGL2StormRenderer(canvas, this.graph, this.config);

    this.onResize = () => {
      this.renderer.resize();
      if (this.paused) this.renderer.render(this.elapsedSeconds);
    };

    this.onVisibilityChange = () => {
      if (document.hidden) {
        this.lastFrameMs = 0;
      }
    };

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.onResize());
      this.resizeObserver.observe(canvas);
    }
  }

  start(): void {
    this.renderer.resize();
    window.addEventListener("resize", this.onResize);
    document.addEventListener("visibilitychange", this.onVisibilityChange);

    const tick = (nowMs: number) => {
      this.rafId = requestAnimationFrame(tick);
      if (this.paused || document.hidden) {
        this.lastFrameMs = nowMs;
        return;
      }
      const rawDt = this.lastFrameMs ? Math.min((nowMs - this.lastFrameMs) / 1000, 0.05) : 0.016;
      this.lastFrameMs = nowMs;

      const scaledDt = rawDt * this.config.timeScale;
      this.elapsedSeconds += scaledDt;
      this.graph.update(scaledDt);
      this.renderer.render(this.elapsedSeconds);
    };

    this.renderer.render(this.elapsedSeconds);
    this.rafId = requestAnimationFrame(tick);
  }

  setPalette(paletteId: StormPaletteId): void {
    this.config.paletteId = paletteId;
    if (this.paused) this.renderer.render(this.elapsedSeconds);
  }

  setIntensity(value: number): void {
    this.config.intensity = value;
    if (this.paused) this.renderer.render(this.elapsedSeconds);
  }

  setVeil(value: number): void {
    this.config.veil = value;
    if (this.paused) this.renderer.render(this.elapsedSeconds);
  }

  setTimeScale(value: number): void {
    this.config.timeScale = value;
  }

  reseed(): void {
    this.config.seed = ((this.config.seed * 1664525 + 1013904223) >>> 0) % 999999;
    this.graph = new NeuralStormGraph(this.config.seed);
    this.renderer.rebuildGeometry(this.graph);
    this.renderer.render(this.elapsedSeconds);
  }

  emitPulse(boost = 1.05): void {
    this.graph.emitNodePulse(null, boost);
  }

  setPaused(flag: boolean): void {
    this.paused = flag;
    this.lastFrameMs = 0;
  }

  dispose(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    window.removeEventListener("resize", this.onResize);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.resizeObserver?.disconnect();
    this.renderer.dispose();
  }
}
