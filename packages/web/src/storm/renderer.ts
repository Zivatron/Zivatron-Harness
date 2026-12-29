import type { NeuralStormGraph } from "./graph.ts";
import {
  CLOUD_FRAGMENT_SHADER,
  FILAMENT_FRAGMENT_SHADER,
  FILAMENT_VERTEX_SHADER,
  FULLSCREEN_VERTEX_SHADER,
  NODE_FRAGMENT_SHADER,
  NODE_VERTEX_SHADER,
  VEIL_FRAGMENT_SHADER
} from "./shaders.ts";
import { MAX_GPU_LIGHTS, STORM_PALETTES, WORLD_CENTER_X, type StormConfig } from "./types.ts";

export class WebGL2StormRenderer {
  private readonly canvas: HTMLCanvasElement;
  private graph: NeuralStormGraph;
  private readonly config: StormConfig;
  private readonly gl: WebGL2RenderingContext;

  private readonly cloudProgram: WebGLProgram;
  private readonly filamentProgram: WebGLProgram;
  private readonly nodeProgram: WebGLProgram;
  private readonly veilProgram: WebGLProgram;

  private readonly fullscreenVao: WebGLVertexArrayObject | null;
  private readonly filamentVao: WebGLVertexArrayObject | null;
  private readonly filamentVbo: WebGLBuffer | null;
  private readonly nodeVao: WebGLVertexArrayObject | null;
  private readonly nodeQuadVbo: WebGLBuffer | null;
  private readonly nodeInstanceVbo: WebGLBuffer | null;

  private readonly lightsBuffer = new Float32Array(MAX_GPU_LIGHTS * 4);
  private readonly vertexStrideFloats = 9;
  private vertexData = new Float32Array(0);
  private totalVertices = 0;
  private nodeInstanceData = new Float32Array(0);

  private readonly uCloud: Record<string, WebGLUniformLocation | null>;
  private readonly uFilament: Record<string, WebGLUniformLocation | null>;
  private readonly uNode: Record<string, WebGLUniformLocation | null>;
  private readonly uVeil: Record<string, WebGLUniformLocation | null>;

  constructor(canvas: HTMLCanvasElement, graph: NeuralStormGraph, config: StormConfig) {
    this.canvas = canvas;
    this.graph = graph;
    this.config = config;

    if (typeof WebGL2RenderingContext === "undefined") {
      throw new Error("WebGL2 unavailable");
    }

    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext("webgl2", {
        alpha: false,
        antialias: true,
        depth: false,
        stencil: false,
        powerPreference: "low-power",
        preserveDrawingBuffer: false
      });
    } catch {
      gl = null;
    }
    if (!gl) {
      throw new Error("WebGL2 unavailable");
    }
    this.gl = gl;

    this.cloudProgram = this.createProgram(FULLSCREEN_VERTEX_SHADER, CLOUD_FRAGMENT_SHADER);
    this.filamentProgram = this.createProgram(FILAMENT_VERTEX_SHADER, FILAMENT_FRAGMENT_SHADER);
    this.nodeProgram = this.createProgram(NODE_VERTEX_SHADER, NODE_FRAGMENT_SHADER);
    this.veilProgram = this.createProgram(FULLSCREEN_VERTEX_SHADER, VEIL_FRAGMENT_SHADER);

    this.fullscreenVao = gl.createVertexArray();
    this.filamentVao = gl.createVertexArray();
    this.filamentVbo = gl.createBuffer();

    this.nodeVao = gl.createVertexArray();
    this.nodeQuadVbo = gl.createBuffer();
    this.nodeInstanceVbo = gl.createBuffer();

    this.setupNodeQuadGeometry();

    this.uCloud = {
      time: gl.getUniformLocation(this.cloudProgram, "uTime"),
      intensity: gl.getUniformLocation(this.cloudProgram, "uIntensity"),
      resolution: gl.getUniformLocation(this.cloudProgram, "uResolution"),
      skyDeep: gl.getUniformLocation(this.cloudProgram, "uSkyDeep"),
      skyMid: gl.getUniformLocation(this.cloudProgram, "uSkyMid"),
      cloudShadow: gl.getUniformLocation(this.cloudProgram, "uCloudShadow"),
      cloudHighlight: gl.getUniformLocation(this.cloudProgram, "uCloudHighlight"),
      pulseScatter: gl.getUniformLocation(this.cloudProgram, "uPulseScatter"),
      lightCount: gl.getUniformLocation(this.cloudProgram, "uLightCount"),
      lights: gl.getUniformLocation(this.cloudProgram, "uLights[0]")
    };

    this.uFilament = {
      time: gl.getUniformLocation(this.filamentProgram, "uTime"),
      viewAspect: gl.getUniformLocation(this.filamentProgram, "uViewAspect"),
      worldCenterX: gl.getUniformLocation(this.filamentProgram, "uWorldCenterX"),
      intensity: gl.getUniformLocation(this.filamentProgram, "uIntensity"),
      filamentBase: gl.getUniformLocation(this.filamentProgram, "uFilamentBase"),
      pulseCore: gl.getUniformLocation(this.filamentProgram, "uPulseCore"),
      pulseScatter: gl.getUniformLocation(this.filamentProgram, "uPulseScatter")
    };

    this.uNode = {
      time: gl.getUniformLocation(this.nodeProgram, "uTime"),
      viewAspect: gl.getUniformLocation(this.nodeProgram, "uViewAspect"),
      worldCenterX: gl.getUniformLocation(this.nodeProgram, "uWorldCenterX"),
      intensity: gl.getUniformLocation(this.nodeProgram, "uIntensity"),
      filamentBase: gl.getUniformLocation(this.nodeProgram, "uFilamentBase"),
      pulseCore: gl.getUniformLocation(this.nodeProgram, "uPulseCore"),
      pulseScatter: gl.getUniformLocation(this.nodeProgram, "uPulseScatter")
    };

    this.uVeil = {
      time: gl.getUniformLocation(this.veilProgram, "uTime"),
      veil: gl.getUniformLocation(this.veilProgram, "uVeil"),
      resolution: gl.getUniformLocation(this.veilProgram, "uResolution"),
      fogTint: gl.getUniformLocation(this.veilProgram, "uFogTint")
    };

    this.rebuildGeometry(graph);
  }

  private compileShader(type: number, src: string): WebGLShader {
    const gl = this.gl;
    const shader = gl.createShader(type);
    if (!shader) throw new Error("Failed to allocate WebGL shader");
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`Shader compile error: ${info}`);
    }
    return shader;
  }

  private createProgram(vsSrc: string, fsSrc: string): WebGLProgram {
    const gl = this.gl;
    const vs = this.compileShader(gl.VERTEX_SHADER, vsSrc);
    const fs = this.compileShader(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    if (!prog) throw new Error("Failed to allocate WebGL program");
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(`Program link error: ${info}`);
    }
    return prog;
  }

  private setupNodeQuadGeometry(): void {
    const gl = this.gl;
    const quadVerts = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);

    gl.bindVertexArray(this.nodeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeQuadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeInstanceVbo);
    const instStride = 5 * 4;
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, instStride, 0);
    gl.vertexAttribDivisor(1, 1);

    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, instStride, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);
  }

  rebuildGeometry(graph: NeuralStormGraph): void {
    this.graph = graph;
    const gl = this.gl;

    let vertexCount = 0;
    for (let e = 0; e < graph.edges.length; e++) {
      const edge = graph.edges[e];
      const eVerts = edge.points.length * 2;
      if (e > 0) vertexCount += 2;
      edge.vertexOffset = vertexCount;
      edge.vertexCount = eVerts;
      vertexCount += eVerts;
    }

    this.totalVertices = vertexCount;
    this.vertexData = new Float32Array(vertexCount * this.vertexStrideFloats);

    let cursor = 0;
    const writeVertex = (
      x: number,
      y: number,
      nx: number,
      ny: number,
      side: number,
      s: number,
      depth: number,
      thickness: number,
      energy: number
    ) => {
      this.vertexData[cursor++] = x;
      this.vertexData[cursor++] = y;
      this.vertexData[cursor++] = nx;
      this.vertexData[cursor++] = ny;
      this.vertexData[cursor++] = side;
      this.vertexData[cursor++] = s;
      this.vertexData[cursor++] = depth;
      this.vertexData[cursor++] = thickness;
      this.vertexData[cursor++] = energy;
    };

    for (let e = 0; e < graph.edges.length; e++) {
      const edge = graph.edges[e];
      const pts = edge.points;

      const normals = pts.map((_, idx) => {
        const prev = pts[Math.max(0, idx - 1)];
        const next = pts[Math.min(pts.length - 1, idx + 1)];
        const dx = next.x - prev.x;
        const dy = next.y - prev.y;
        const len = Math.hypot(dx, dy) || 1e-5;
        return { x: -dy / len, y: dx / len };
      });

      if (e > 0) {
        const prevOffset = cursor - this.vertexStrideFloats;
        for (let k = 0; k < this.vertexStrideFloats; k++) {
          this.vertexData[cursor + k] = this.vertexData[prevOffset + k];
        }
        cursor += this.vertexStrideFloats;
        writeVertex(
          pts[0].x,
          pts[0].y,
          normals[0].x,
          normals[0].y,
          -1,
          pts[0].s,
          edge.depth,
          edge.thickness,
          0
        );
      }

      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const n = normals[i];
        writeVertex(p.x, p.y, n.x, n.y, -1, p.s, edge.depth, edge.thickness, 0);
        writeVertex(p.x, p.y, n.x, n.y, 1, p.s, edge.depth, edge.thickness, 0);
      }
    }

    gl.bindVertexArray(this.filamentVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.filamentVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.vertexData, gl.DYNAMIC_DRAW);

    const strideBytes = this.vertexStrideFloats * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, strideBytes, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, strideBytes, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, strideBytes, 16);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, strideBytes, 20);
    gl.bindVertexArray(null);

    this.nodeInstanceData = new Float32Array(graph.nodes.length * 5);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeInstanceVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.nodeInstanceData.byteLength, gl.DYNAMIC_DRAW);
  }

  private syncDynamicBuffers(): void {
    const gl = this.gl;
    const stride = this.vertexStrideFloats;

    for (let e = 0; e < this.graph.edges.length; e++) {
      const edge = this.graph.edges[e];
      const pts = edge.points;
      for (let i = 0; i < pts.length; i++) {
        const energy = this.graph.evaluateEdgeEnergy(edge.id, pts[i].s);
        const v0 = (edge.vertexOffset + i * 2) * stride + 8;
        const v1 = v0 + stride;
        this.vertexData[v0] = energy;
        this.vertexData[v1] = energy;
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.filamentVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.vertexData);

    for (let i = 0; i < this.graph.nodes.length; i++) {
      const n = this.graph.nodes[i];
      const base = i * 5;
      this.nodeInstanceData[base + 0] = n.x;
      this.nodeInstanceData[base + 1] = n.y;
      this.nodeInstanceData[base + 2] = n.depth;
      this.nodeInstanceData[base + 3] = n.radius;
      this.nodeInstanceData[base + 4] = n.charge;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeInstanceVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.nodeInstanceData);
  }

  resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, this.config.maxDpr);
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
    }
  }

  render(elapsedSeconds: number): void {
    const gl = this.gl;
    const palette = STORM_PALETTES[this.config.paletteId] ?? STORM_PALETTES.obsidian;
    const viewAspect = this.canvas.width / Math.max(this.canvas.height, 1);

    this.syncDynamicBuffers();
    const activeLights = this.graph.fillLightUniforms(elapsedSeconds, this.lightsBuffer);

    // Pass 1: Volumetric nocturnal storm clouds + subsurface scattering
    gl.disable(gl.BLEND);
    gl.useProgram(this.cloudProgram);
    gl.uniform1f(this.uCloud.time, elapsedSeconds);
    gl.uniform1f(this.uCloud.intensity, this.config.intensity);
    gl.uniform2f(this.uCloud.resolution, this.canvas.width, this.canvas.height);
    gl.uniform3fv(this.uCloud.skyDeep, palette.skyDeep);
    gl.uniform3fv(this.uCloud.skyMid, palette.skyMid);
    gl.uniform3fv(this.uCloud.cloudShadow, palette.cloudShadow);
    gl.uniform3fv(this.uCloud.cloudHighlight, palette.cloudHighlight);
    gl.uniform3fv(this.uCloud.pulseScatter, palette.pulseScatter);
    gl.uniform1i(this.uCloud.lightCount, activeLights);
    gl.uniform4fv(this.uCloud.lights, this.lightsBuffer);

    gl.bindVertexArray(this.fullscreenVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Pass 2: Persistent neural-lightning axon conduits + travelling energy bolts
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    gl.useProgram(this.filamentProgram);
    gl.uniform1f(this.uFilament.time, elapsedSeconds);
    gl.uniform1f(this.uFilament.viewAspect, viewAspect);
    gl.uniform1f(this.uFilament.worldCenterX, WORLD_CENTER_X);
    gl.uniform1f(this.uFilament.intensity, this.config.intensity);
    gl.uniform3fv(this.uFilament.filamentBase, palette.filamentBase);
    gl.uniform3fv(this.uFilament.pulseCore, palette.pulseCore);
    gl.uniform3fv(this.uFilament.pulseScatter, palette.pulseScatter);

    gl.bindVertexArray(this.filamentVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, this.totalVertices);

    // Pass 3: Soft neural cell nodes (somas) glowing gently at junctions
    gl.useProgram(this.nodeProgram);
    gl.uniform1f(this.uNode.time, elapsedSeconds);
    gl.uniform1f(this.uNode.viewAspect, viewAspect);
    gl.uniform1f(this.uNode.worldCenterX, WORLD_CENTER_X);
    gl.uniform1f(this.uNode.intensity, this.config.intensity);
    gl.uniform3fv(this.uNode.filamentBase, palette.filamentBase);
    gl.uniform3fv(this.uNode.pulseCore, palette.pulseCore);
    gl.uniform3fv(this.uNode.pulseScatter, palette.pulseScatter);

    gl.bindVertexArray(this.nodeVao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.graph.nodes.length);

    // Pass 4: Foreground atmospheric fog + subtle halftone screen veil
    if (this.config.veil > 0.005) {
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.veilProgram);
      gl.uniform1f(this.uVeil.time, elapsedSeconds);
      gl.uniform1f(this.uVeil.veil, this.config.veil);
      gl.uniform2f(this.uVeil.resolution, this.canvas.width, this.canvas.height);
      gl.uniform3fv(this.uVeil.fogTint, palette.fogTint);

      gl.bindVertexArray(this.fullscreenVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteBuffer(this.filamentVbo);
    gl.deleteBuffer(this.nodeQuadVbo);
    gl.deleteBuffer(this.nodeInstanceVbo);
    gl.deleteVertexArray(this.filamentVao);
    gl.deleteVertexArray(this.nodeVao);
    gl.deleteVertexArray(this.fullscreenVao);
    gl.deleteProgram(this.cloudProgram);
    gl.deleteProgram(this.filamentProgram);
    gl.deleteProgram(this.nodeProgram);
    gl.deleteProgram(this.veilProgram);
  }
}
