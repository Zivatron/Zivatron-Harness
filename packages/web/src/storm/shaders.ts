import { MAX_GPU_LIGHTS } from "./types.ts";

export const FULLSCREEN_VERTEX_SHADER = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

export const CLOUD_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform float uTime;
uniform float uIntensity;
uniform vec2  uResolution;
uniform vec3  uSkyDeep;
uniform vec3  uSkyMid;
uniform vec3  uCloudShadow;
uniform vec3  uCloudHighlight;
uniform vec3  uPulseScatter;
uniform int   uLightCount;
uniform vec4  uLights[${MAX_GPU_LIGHTS}];

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

const mat2 ROT = mat2(0.80, -0.60, 0.60, 0.80);

float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 5; i++) {
    v += amp * noise(p);
    p = ROT * p * 2.03 + vec2(17.1, 31.7);
    amp *= 0.5;
  }
  return v;
}

void main() {
  vec2 uv = vUv;
  float aspect = uResolution.x / max(uResolution.y, 1.0);
  float viewHalfH = (aspect < 1.0) ? (0.5 / max(aspect, 0.1)) : 0.5;
  float viewHalfW = viewHalfH * aspect;

  vec2 p = vec2((uv.x - 0.5) * 2.0 * viewHalfW, (uv.y - 0.5) * 2.0 * viewHalfH);

  float t = uTime * 0.026;
  vec2 q = vec2(
    fbm(p * 1.45 + vec2(t * 0.60, -t * 0.22)),
    fbm(p * 1.45 + vec2(-t * 0.42 + 5.2, t * 0.30 + 1.3))
  );

  vec2 r = vec2(
    fbm(p * 1.95 + 1.60 * q + vec2(t * 0.35, 1.7)),
    fbm(p * 1.95 + 1.60 * q + vec2(-t * 0.26, 9.2))
  );

  float cloudMain = fbm(p * 1.75 + 1.40 * r + vec2(t * 0.20, -t * 0.12));
  float cloudVeil = fbm(p * 2.95 - 0.85 * q + vec2(-t * 0.28, t * 0.16));

  float density = smoothstep(0.20, 0.84, cloudMain * 0.68 + cloudVeil * 0.32);
  float rim = smoothstep(0.28, 0.72, cloudMain) * (1.0 - smoothstep(0.56, 0.92, cloudMain));

  vec3 col = mix(uSkyDeep, uSkyMid, smoothstep(0.0, 1.0, uv.y * 0.80 + 0.20));
  col = mix(col, uCloudShadow, density * 0.72);
  col += uCloudHighlight * (rim * 0.68 + cloudVeil * density * 0.26);

  vec3 scatterAccum = vec3(0.0);
  for (int i = 0; i < ${MAX_GPU_LIGHTS}; i++) {
    if (i >= uLightCount) break;
    vec4 light = uLights[i];
    vec2 d = p - light.xy;
    float distSq = dot(d, d);
    float radius = max(light.w, 0.08);
    float falloff = exp(-distSq / (radius * radius * 0.62));
    float softCore = exp(-distSq / (radius * radius * 0.12));

    float cloudScatter = (0.36 + 0.92 * rim + 0.34 * density);
    scatterAccum += uPulseScatter * light.z * (falloff * 0.24 * cloudScatter + softCore * 0.10);
  }
  col += scatterAccum * (0.55 + 0.65 * uIntensity);

  vec2 vCoord = (uv - 0.5) * 2.0;
  float vig = 1.0 - smoothstep(0.58, 1.48, length(vCoord * vec2(0.85, 0.98)));
  col *= mix(0.58, 1.0, vig);

  fragColor = vec4(max(col, 0.0), 1.0);
}`;

export const FILAMENT_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2  aPos;
layout(location = 1) in vec2  aNormal;
layout(location = 2) in float aSide;
layout(location = 3) in vec4  aMeta;

uniform float uTime;
uniform float uViewAspect;
uniform float uWorldCenterX;

out float vSide;
out float vS;
out float vDepth;
out float vThickness;
out float vEnergy;
out vec2  vWorldPos;

void main() {
  float depth = aMeta.y;
  float thickness = aMeta.z;
  float energy = aMeta.w;

  vec2 drift = vec2(
    sin(uTime * 0.14 + aPos.y * 2.8 + depth * 3.6) * 0.014,
    cos(uTime * 0.11 + aPos.x * 2.2 - depth * 2.8) * 0.011
  );
  float micro = sin(uTime * 0.72 + aMeta.x * 14.0 + depth * 9.0) * 0.0008 * (0.35 + energy * 0.65);

  vec2 pos = aPos + drift + aNormal * micro;

  float junctionFlare = 1.0 + 0.25 * (1.0 - sin(aMeta.x * 3.14159));
  float baseHalfWidth = (0.0068 + 0.0072 * thickness) * junctionFlare;
  float energizedWidth = baseHalfWidth * (1.0 + energy * 0.68);

  vec2 extruded = pos + aNormal * (aSide * energizedWidth);

  float viewHalfH = (uViewAspect < 1.0) ? (0.5 / max(uViewAspect, 0.1)) : 0.5;
  float viewHalfW = viewHalfH * uViewAspect;
  vec2 rel = extruded - vec2(uWorldCenterX, 0.5);
  vec2 ndc = vec2(rel.x / viewHalfW, rel.y / viewHalfH);
  gl_Position = vec4(ndc, 0.0, 1.0);

  vSide = aSide;
  vS = aMeta.x;
  vDepth = depth;
  vThickness = thickness;
  vEnergy = energy;
  vWorldPos = rel;
}`;

export const FILAMENT_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in float vSide;
in float vS;
in float vDepth;
in float vThickness;
in float vEnergy;
in vec2  vWorldPos;

uniform float uTime;
uniform float uIntensity;
uniform vec3  uFilamentBase;
uniform vec3  uPulseCore;
uniform vec3  uPulseScatter;

out vec4 fragColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

void main() {
  float d = abs(vSide);

  float core   = exp(-d * d * 36.0);
  float sheath = exp(-d * 4.4);
  float halo   = exp(-d * 2.0) * (1.0 - smoothstep(0.65, 1.0, d));

  float breath = 0.80 + 0.20 * sin(uTime * 0.36 + vS * 6.2 + vDepth * 4.5);

  float t = uTime * 0.026;
  float cloudPocket = noise(vWorldPos * 2.0 + vec2(t * 0.45, -t * 0.22)) * 0.65
                    + noise(vWorldPos * 3.9 - vec2(t * 0.28, t * 0.18)) * 0.35;
  float depthVis = mix(0.34, 0.88, vDepth);
  float occlusion = mix(1.0 - cloudPocket * 0.62, 1.0, depthVis);

  float basePresence = (0.24 + 0.18 * vThickness) * breath;
  vec3 baseCol = uFilamentBase * (core * 0.68 + sheath * 0.28 + halo * 0.12) * basePresence;

  float e = vEnergy;
  vec3 pulseCol = uPulseCore * (core * 0.72 + sheath * 0.30) * e
                + uPulseScatter * (halo * 0.32) * e;

  vec3 finalRgb = (baseCol + pulseCol) * occlusion * uIntensity;
  float alpha = clamp((core * 0.70 + sheath * 0.40 + halo * 0.20) * (basePresence + e * 0.78) * occlusion * uIntensity, 0.0, 1.0);

  fragColor = vec4(finalRgb, alpha);
}`;

export const NODE_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aQuad;
layout(location = 1) in vec4 aNodePos;
layout(location = 2) in float aCharge;

uniform float uTime;
uniform float uViewAspect;
uniform float uWorldCenterX;

out vec2  vLocal;
out float vDepth;
out float vCharge;

void main() {
  vec2 center = aNodePos.xy;
  float depth = aNodePos.z;
  float radius = aNodePos.w;

  vec2 drift = vec2(
    sin(uTime * 0.14 + center.y * 2.8 + depth * 3.6) * 0.014,
    cos(uTime * 0.11 + center.x * 2.2 - depth * 2.8) * 0.011
  );

  float swell = radius * (1.0 + aCharge * 0.65);
  vec2 pos = center + drift + aQuad * swell;

  float viewHalfH = (uViewAspect < 1.0) ? (0.5 / max(uViewAspect, 0.1)) : 0.5;
  float viewHalfW = viewHalfH * uViewAspect;
  vec2 rel = pos - vec2(uWorldCenterX, 0.5);
  vec2 ndc = vec2(rel.x / viewHalfW, rel.y / viewHalfH);
  gl_Position = vec4(ndc, 0.0, 1.0);

  vLocal = aQuad;
  vDepth = depth;
  vCharge = aCharge;
}`;

export const NODE_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2  vLocal;
in float vDepth;
in float vCharge;

uniform float uTime;
uniform float uIntensity;
uniform vec3  uFilamentBase;
uniform vec3  uPulseCore;
uniform vec3  uPulseScatter;

out vec4 fragColor;

void main() {
  float r = length(vLocal);
  if (r > 1.0) discard;

  float nucleus  = exp(-r * r * 28.0);
  float cellBody = exp(-r * r * 7.5);
  float membrane = exp(-pow((r - 0.34) * 9.0, 2.0)) * 0.22;
  float aura     = exp(-r * 2.8) * (1.0 - smoothstep(0.65, 1.0, r));

  float depthFade = mix(0.45, 0.92, vDepth);
  float breath = 0.85 + 0.15 * sin(uTime * 0.45 + vDepth * 8.0);

  vec3 quiescent = uFilamentBase * (nucleus * 0.58 + cellBody * 0.34 + membrane * 1.35 + aura * 0.22) * breath;
  vec3 excited   = uPulseCore * (nucleus * 0.78 + cellBody * 0.42) * vCharge
                 + uPulseScatter * (aura * 0.48) * vCharge;

  vec3 col = (quiescent + excited) * depthFade * uIntensity;
  float alpha = clamp((nucleus * 0.65 + cellBody * 0.38 + aura * 0.24) * (0.35 + vCharge * 0.72) * depthFade * uIntensity, 0.0, 1.0);

  fragColor = vec4(col, alpha);
}`;

export const VEIL_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform float uTime;
uniform float uVeil;
uniform vec2  uResolution;
uniform vec3  uFogTint;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm3(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 3; i++) {
    v += amp * noise(p);
    p = rot * p * 2.05 + vec2(11.3, 27.1);
    amp *= 0.5;
  }
  return v;
}

void main() {
  vec2 uv = vUv;
  float aspect = uResolution.x / max(uResolution.y, 1.0);
  float viewHalfH = (aspect < 1.0) ? (0.5 / max(aspect, 0.1)) : 0.5;
  float viewHalfW = viewHalfH * aspect;
  vec2 p = vec2((uv.x - 0.5) * 2.0 * viewHalfW, (uv.y - 0.5) * 2.0 * viewHalfH);

  float t = uTime * 0.022;
  float mist1 = fbm3(p * 1.9 + vec2(-t * 0.55, t * 0.18));
  float mist2 = fbm3(p * 3.4 + vec2(t * 0.35, -t * 0.24) + mist1 * 0.8);
  float fogDensity = smoothstep(0.22, 0.86, mist1 * 0.6 + mist2 * 0.4);

  float angle = 0.2618;
  mat2 htRot = mat2(cos(angle), -sin(angle), sin(angle), cos(angle));
  float cellPx = max(4.5, min(uResolution.x, uResolution.y) / 150.0);
  vec2 htCoord = (htRot * gl_FragCoord.xy) / cellPx;
  vec2 htCell = fract(htCoord) - 0.5;
  float dotDist = length(htCell);
  float halftoneMask = smoothstep(0.24, 0.44, dotDist);

  float fogAlpha = (0.14 + fogDensity * 0.36) * uVeil;
  float htAlpha = halftoneMask * 0.12 * uVeil;
  float totalAlpha = clamp(fogAlpha + htAlpha, 0.0, 0.72);

  float dither = (hash21(gl_FragCoord.xy + fract(uTime * 0.1)) - 0.5) / 255.0;
  vec3 veilCol = uFogTint * (0.78 + 0.32 * mist2) + dither;

  fragColor = vec4(max(veilCol, 0.0), totalAlpha);
}`;
