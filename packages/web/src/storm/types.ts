export type Vec3 = [number, number, number];

export type StormPaletteId = "obsidian" | "indigo" | "slate";

export interface StormPalette {
  id: StormPaletteId;
  skyDeep: Vec3;
  skyMid: Vec3;
  cloudShadow: Vec3;
  cloudHighlight: Vec3;
  fogTint: Vec3;
  filamentBase: Vec3;
  pulseCore: Vec3;
  pulseScatter: Vec3;
}

export interface StormConfig {
  seed: number;
  intensity: number;
  veil: number;
  timeScale: number;
  maxDpr: number;
  maxPulses: number;
  paletteId: StormPaletteId;
}

export interface PathPoint {
  x: number;
  y: number;
  s: number;
}

export interface StormNode {
  id: number;
  x: number;
  y: number;
  depth: number;
  radius: number;
  charge: number;
  edgeIds: number[];
  isLogoNode: boolean;
}

export interface FilamentEdge {
  id: number;
  fromNode: number;
  toNode: number | null;
  depth: number;
  isDendrite: boolean;
  isLogoEdge: boolean;
  thickness: number;
  points: PathPoint[];
  totalLength: number;
  vertexOffset: number;
  vertexCount: number;
}

export interface EnergyPulse {
  edgeId: number;
  direction: 1 | -1;
  progress: number;
  speed: number;
  energy: number;
  tailLength: number;
  headSharpness: number;
  arrived: boolean;
  originNode: number;
  targetNode: number | null;
}

export const STORM_PALETTES: Readonly<Record<StormPaletteId, StormPalette>> = Object.freeze({
  obsidian: {
    id: "obsidian",
    skyDeep: [0.013, 0.018, 0.034],
    skyMid: [0.028, 0.042, 0.074],
    cloudShadow: [0.016, 0.024, 0.044],
    cloudHighlight: [0.064, 0.09, 0.146],
    fogTint: [0.022, 0.032, 0.056],
    filamentBase: [0.32, 0.46, 0.7],
    pulseCore: [0.64, 0.79, 0.94],
    pulseScatter: [0.2, 0.38, 0.68]
  },
  indigo: {
    id: "indigo",
    skyDeep: [0.016, 0.013, 0.036],
    skyMid: [0.038, 0.031, 0.084],
    cloudShadow: [0.021, 0.018, 0.05],
    cloudHighlight: [0.086, 0.072, 0.172],
    fogTint: [0.03, 0.024, 0.064],
    filamentBase: [0.42, 0.4, 0.74],
    pulseCore: [0.72, 0.72, 0.95],
    pulseScatter: [0.32, 0.28, 0.68]
  },
  slate: {
    id: "slate",
    skyDeep: [0.012, 0.021, 0.029],
    skyMid: [0.025, 0.046, 0.064],
    cloudShadow: [0.016, 0.029, 0.041],
    cloudHighlight: [0.058, 0.104, 0.136],
    fogTint: [0.019, 0.036, 0.048],
    filamentBase: [0.28, 0.5, 0.62],
    pulseCore: [0.62, 0.84, 0.88],
    pulseScatter: [0.16, 0.44, 0.58]
  }
});

export const MAX_GPU_LIGHTS = 22;
export const WORLD_WIDTH = 32 / 9; // 3.5556 world units wide, height = 1.0
export const WORLD_CENTER_X = WORLD_WIDTH * 0.5;

export interface LogoAnchor {
  x: number;
  y: number;
  isHub: boolean;
}

/**
 * Exact 11 geometric anchor points extracted from the Zivatron Lightning Z brand mark
 * (10 perimeter vertices + 1 central synaptic nexus), normalized in 1:1 logo space (Y-up).
 */
export const LOGO_ANCHORS: ReadonlyArray<LogoAnchor> = Object.freeze([
  { x: 0.1895, y: 0.7993, isHub: true }, // 0: top-left tip
  { x: 0.5073, y: 0.6128, isHub: false }, // 1: upper-left inner notch
  { x: 0.3647, y: 0.4658, isHub: false }, // 2: mid-left outer peak
  { x: 0.458, y: 0.4653, isHub: false }, // 3: mid-left inner step
  { x: 0.292, y: 0.2944, isHub: true }, // 4: bottom-left corner
  { x: 0.8105, y: 0.188, isHub: true }, // 5: bottom-right tip
  { x: 0.4922, y: 0.3735, isHub: false }, // 6: lower-right inner notch
  { x: 0.6343, y: 0.52, isHub: false }, // 7: mid-right outer peak
  { x: 0.542, y: 0.5215, isHub: false }, // 8: mid-right inner step
  { x: 0.7065, y: 0.6909, isHub: true }, // 9: top-right corner
  { x: 0.5, y: 0.4935, isHub: true } // 10: central synaptic heart
]);
