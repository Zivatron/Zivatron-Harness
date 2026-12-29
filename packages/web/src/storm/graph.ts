import { SeededRng } from "./rng.ts";
import {
  LOGO_ANCHORS,
  MAX_GPU_LIGHTS,
  WORLD_CENTER_X,
  WORLD_WIDTH,
  type EnergyPulse,
  type FilamentEdge,
  type PathPoint,
  type StormNode
} from "./types.ts";

interface CreateEdgeOptions {
  fromNode: number;
  toNode: number | null;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  depth: number;
  isDendrite: boolean;
  isLogoEdge?: boolean;
  thickness: number;
  jag: number;
  bowScale?: number;
  subdivisions: number;
}

export class NeuralStormGraph {
  readonly seed: number;
  private readonly rng: SeededRng;
  readonly nodes: StormNode[] = [];
  readonly edges: FilamentEdge[] = [];
  pulses: EnergyPulse[] = [];
  private spawnTimer = 0;

  constructor(seed: number) {
    this.seed = seed;
    this.rng = new SeededRng(seed);
    this.buildConstellation();
    this.seedInitialPulses();
  }

  private buildConstellation(): void {
    const cx = WORLD_CENTER_X;
    const cy = 0.5;
    const scale = 1.16;
    const logoCenterY = 0.4935;
    const isDefaultSeed = this.seed === 4219;

    // 1. Place the 11 Lightning Z logo anchor nodes in the central 1:1 safe zone
    for (let i = 0; i < LOGO_ANCHORS.length; i++) {
      const pt = LOGO_ANCHORS[i];
      const jitter = isDefaultSeed ? 0.0 : 0.009;
      const x = cx + (pt.x - 0.5) * scale + this.rng.range(-jitter, jitter);
      const y = cy + (pt.y - logoCenterY) * scale + this.rng.range(-jitter, jitter);
      const depth = i === 10 ? 0.6 : (pt.isHub ? 0.85 : 0.74) + this.rng.range(-0.05, 0.05);

      this.nodes.push({
        id: i,
        x,
        y,
        depth: Math.max(0.25, Math.min(0.94, depth)),
        radius: (pt.isHub ? 0.032 : 0.025) * (0.82 + 0.25 * depth),
        charge: pt.isHub ? this.rng.range(0.18, 0.34) : this.rng.range(0.1, 0.22),
        edgeIds: [],
        isLogoNode: true
      });
    }

    const addConduit = (
      aId: number,
      bId: number,
      opts: {
        isLogoEdge?: boolean;
        thickness: number;
        jag: number;
        bowScale: number;
        subdivisions: number;
      }
    ): number => {
      const a = this.nodes[aId];
      const b = this.nodes[bId];
      const edgeId = this.createEdge({
        fromNode: aId,
        toNode: bId,
        x0: a.x,
        y0: a.y,
        x1: b.x,
        y1: b.y,
        depth: (a.depth + b.depth) * 0.5,
        isDendrite: false,
        isLogoEdge: Boolean(opts.isLogoEdge),
        thickness: opts.thickness,
        jag: opts.jag,
        bowScale: opts.bowScale,
        subdivisions: opts.subdivisions
      });
      a.edgeIds.push(edgeId);
      b.edgeIds.push(edgeId);
      return edgeId;
    };

    // 2. Connect the 10 perimeter edges of the Lightning Z outline
    for (let i = 0; i < 10; i++) {
      const next = (i + 1) % 10;
      addConduit(i, next, {
        isLogoEdge: true,
        thickness: 0.96,
        jag: this.rng.range(0.024, 0.036),
        bowScale: 0.018,
        subdivisions: 4
      });
    }

    // 3. Subtle internal neural spine connecting the central heart (10) to the 4 inner notches
    for (const innerId of [1, 3, 6, 8]) {
      addConduit(10, innerId, {
        isLogoEdge: false,
        thickness: 0.54,
        jag: 0.042,
        bowScale: 0.045,
        subdivisions: 3
      });
    }

    // 4. Populate extended 32:9 left & right storm wings with organic satellite nodes
    const wingZones = [
      { xMin: 0.1, xMax: cx - 0.42, count: 9 },
      { xMin: cx + 0.42, xMax: WORLD_WIDTH - 0.1, count: 9 }
    ];

    const minDistFromAny = 0.25;
    const marginY = 0.1;

    for (const zone of wingZones) {
      let added = 0;
      let attempts = 0;
      while (added < zone.count && attempts < 700) {
        attempts++;
        const x = this.rng.range(zone.xMin, zone.xMax);
        const y = this.rng.range(marginY, 1.0 - marginY);

        let tooClose = false;
        for (const other of this.nodes) {
          if (Math.hypot(x - other.x, y - other.y) < minDistFromAny) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;

        const distFromCenter = Math.abs(x - cx) / (WORLD_WIDTH * 0.5);
        const depth = Math.max(
          0.2,
          Math.min(0.64, 0.56 - distFromCenter * 0.22 + this.rng.range(-0.1, 0.1))
        );

        this.nodes.push({
          id: this.nodes.length,
          x,
          y,
          depth,
          radius: this.rng.range(0.019, 0.027) * (0.76 + 0.3 * depth),
          charge: this.rng.range(0.06, 0.16),
          edgeIds: [],
          isLogoNode: false
        });
        added++;
      }
    }

    // 5. Connect ambient wing nodes using a sparse proximity mesh tethered to the central Z
    const existingPairs = new Set<string>();
    for (const e of this.edges) {
      if (e.toNode !== null) {
        const k = e.fromNode < e.toNode ? `${e.fromNode}-${e.toNode}` : `${e.toNode}-${e.fromNode}`;
        existingPairs.add(k);
      }
    }

    for (let i = 11; i < this.nodes.length; i++) {
      const amb = this.nodes[i];
      const ranked = this.nodes
        .filter((n) => n.id !== amb.id)
        .map((n) => ({ id: n.id, d: Math.hypot(n.x - amb.x, n.y - amb.y) }))
        .sort((a, b) => a.d - b.d);

      let links = 0;
      for (const cand of ranked) {
        if (links >= 2 || cand.d > 0.68) break;
        const key = amb.id < cand.id ? `${amb.id}-${cand.id}` : `${cand.id}-${amb.id}`;
        if (existingPairs.has(key)) continue;
        existingPairs.add(key);

        addConduit(amb.id, cand.id, {
          isLogoEdge: false,
          thickness: this.rng.range(0.46, 0.64),
          jag: this.rng.range(0.056, 0.078),
          bowScale: 0.085,
          subdivisions: 4
        });
        links++;
      }

      const outAngle = Math.atan2(amb.y - cy, amb.x - cx) + this.rng.range(-0.7, 0.7);
      const wispLen = this.rng.range(0.11, 0.21);
      const wispId = this.createEdge({
        fromNode: amb.id,
        toNode: null,
        x0: amb.x,
        y0: amb.y,
        x1: amb.x + Math.cos(outAngle) * wispLen,
        y1: amb.y + Math.sin(outAngle) * wispLen,
        depth: Math.max(0.18, amb.depth - 0.06),
        isDendrite: true,
        isLogoEdge: false,
        thickness: 0.36,
        jag: 0.058,
        bowScale: 0.07,
        subdivisions: 3
      });
      amb.edgeIds.push(wispId);
    }
  }

  private createEdge({
    fromNode,
    toNode,
    x0,
    y0,
    x1,
    y1,
    depth,
    isDendrite,
    isLogoEdge = false,
    thickness,
    jag,
    bowScale = 0.06,
    subdivisions
  }: CreateEdgeOptions): number {
    const totalDist = Math.hypot(x1 - x0, y1 - y0) || 1e-5;
    const bowDir = this.rng.next() < 0.5 ? 1 : -1;
    const bowAmp = totalDist * this.rng.range(bowScale * 0.35, bowScale) * bowDir;
    const ux = -(y1 - y0) / totalDist;
    const uy = (x1 - x0) / totalDist;

    let pts = [
      { x: x0, y: y0 },
      { x: (x0 + x1) * 0.5 + ux * bowAmp, y: (y0 + y1) * 0.5 + uy * bowAmp },
      { x: x1, y: y1 }
    ];

    let disp = jag * totalDist * 0.52;
    for (let iter = 0; iter < subdivisions; iter++) {
      const nextPts = [pts[0]];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const mx = (a.x + b.x) * 0.5;
        const my = (a.y + b.y) * 0.5;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy) || 1e-5;
        const nx = -dy / len;
        const ny = dx / len;
        const offset = this.rng.range(-1, 1) * disp;
        nextPts.push({ x: mx + nx * offset, y: my + ny * offset });
        nextPts.push(b);
      }
      pts = nextPts;
      disp *= 0.48;
    }

    for (let pass = 0; pass < 2; pass++) {
      const smooth = [pts[0]];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        smooth.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 });
        smooth.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 });
      }
      smooth.push(pts[pts.length - 1]);
      pts = smooth;
    }

    const cumRaw = [0];
    let totalLength = 0;
    for (let i = 1; i < pts.length; i++) {
      totalLength += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      cumRaw.push(totalLength);
    }

    const stepLen = 0.013;
    const sampleCount = Math.max(10, Math.min(72, Math.round(totalLength / stepLen)));
    const parameterized: PathPoint[] = [];
    let segIdx = 0;

    for (let k = 0; k <= sampleCount; k++) {
      const s = k / sampleCount;
      const targetDist = s * totalLength;
      while (segIdx < cumRaw.length - 2 && cumRaw[segIdx + 1] < targetDist) {
        segIdx++;
      }
      const span = cumRaw[segIdx + 1] - cumRaw[segIdx] || 1e-5;
      const t = Math.max(0, Math.min(1, (targetDist - cumRaw[segIdx]) / span));
      parameterized.push({
        x: pts[segIdx].x + (pts[segIdx + 1].x - pts[segIdx].x) * t,
        y: pts[segIdx].y + (pts[segIdx + 1].y - pts[segIdx].y) * t,
        s
      });
    }

    const id = this.edges.length;
    this.edges.push({
      id,
      fromNode,
      toNode,
      depth,
      isDendrite,
      isLogoEdge,
      thickness,
      points: parameterized,
      totalLength,
      vertexOffset: 0,
      vertexCount: 0
    });

    return id;
  }

  sampleEdge(edge: FilamentEdge, s: number): { x: number; y: number } {
    const clamped = Math.max(0, Math.min(1, s));
    const pts = edge.points;
    const fIdx = clamped * (pts.length - 1);
    const i0 = Math.floor(fIdx);
    const i1 = Math.min(pts.length - 1, i0 + 1);
    const t = fIdx - i0;
    return {
      x: pts[i0].x + (pts[i1].x - pts[i0].x) * t,
      y: pts[i0].y + (pts[i1].y - pts[i0].y) * t
    };
  }

  private seedInitialPulses(): void {
    const logoEdges = this.edges.filter((e) => e.isLogoEdge);
    const leftWing = this.edges.filter(
      (e) => !e.isLogoEdge && !e.isDendrite && e.points[0].x < WORLD_CENTER_X - 0.35
    );
    const rightWing = this.edges.filter(
      (e) => !e.isLogoEdge && !e.isDendrite && e.points[0].x > WORLD_CENTER_X + 0.35
    );

    const pool = [
      logoEdges[0],
      logoEdges[4],
      logoEdges[6],
      logoEdges[9],
      leftWing[0],
      rightWing[0]
    ].filter((e): e is FilamentEdge => Boolean(e));

    for (const edge of pool) {
      const dir: 1 | -1 = this.rng.next() < 0.5 ? 1 : -1;
      const originNode = dir === 1 ? edge.fromNode : (edge.toNode ?? edge.fromNode);
      const targetNode = dir === 1 ? edge.toNode : edge.fromNode;
      this.pulses.push({
        edgeId: edge.id,
        direction: dir,
        progress: this.rng.range(0.12, 0.78),
        speed: this.rng.range(0.062, 0.1),
        energy: this.rng.range(0.56, 0.84),
        tailLength: this.rng.range(0.28, 0.42),
        headSharpness: this.rng.range(0.06, 0.09),
        arrived: false,
        originNode,
        targetNode
      });
    }
  }

  emitNodePulse(nodeId: number | null = null, boost = 1.0): void {
    if (this.pulses.length >= MAX_GPU_LIGHTS - 4) return;
    const startId =
      nodeId !== null
        ? nodeId
        : this.rng.next() < 0.62
          ? this.rng.int(0, 10)
          : this.rng.int(0, this.nodes.length - 1);
    const node = this.nodes[startId];
    if (!node || node.edgeIds.length === 0) return;

    const axonEdges = node.edgeIds.filter((eid) => !this.edges[eid].isDendrite);
    const pool = axonEdges.length > 0 ? axonEdges : node.edgeIds;
    const edgeId = pool[this.rng.int(0, pool.length - 1)];
    const edge = this.edges[edgeId];
    const dir: 1 | -1 = edge.fromNode === startId ? 1 : -1;
    const targetNode = dir === 1 ? edge.toNode : edge.fromNode;

    node.charge = Math.min(1.0, node.charge + 0.55 * boost);
    this.pulses.push({
      edgeId,
      direction: dir,
      progress: 0.0,
      speed: this.rng.range(0.06, 0.098),
      energy: Math.min(0.95, this.rng.range(0.58, 0.82) * boost),
      tailLength: this.rng.range(0.28, 0.44),
      headSharpness: this.rng.range(0.06, 0.09),
      arrived: false,
      originNode: startId,
      targetNode
    });
  }

  update(dtSeconds: number): void {
    for (const node of this.nodes) {
      node.charge = Math.max(0.08, node.charge - dtSeconds * 0.18);
    }

    this.spawnTimer -= dtSeconds;
    if (this.spawnTimer <= 0 && this.pulses.length < 7) {
      this.emitNodePulse(null, 0.95);
      this.spawnTimer = this.rng.range(2.2, 4.4);
    }

    const spawned: EnergyPulse[] = [];
    const alive: EnergyPulse[] = [];

    for (const p of this.pulses) {
      const edge = this.edges[p.edgeId];
      if (!edge) continue;

      const flowEase = 0.82 + 0.32 * Math.sin(Math.min(1, p.progress) * Math.PI);
      p.progress += p.speed * flowEase * dtSeconds;

      if (!p.arrived && p.progress >= 1.0 && p.targetNode !== null) {
        p.arrived = true;
        const dest = this.nodes[p.targetNode];
        if (dest) {
          dest.charge = Math.min(1.0, dest.charge + p.energy * 0.78);

          const candidates = dest.edgeIds.filter((eid) => {
            if (eid === p.edgeId) return false;
            const cand = this.edges[eid];
            return !cand.isDendrite || this.rng.next() < 0.22;
          });

          if (candidates.length > 0 && p.energy > 0.34) {
            const relayCount =
              this.pulses.length + spawned.length < 9 && this.rng.next() < 0.34 ? 2 : 1;
            for (let r = 0; r < Math.min(relayCount, candidates.length); r++) {
              const logoCands = candidates.filter((eid) => this.edges[eid].isLogoEdge);
              let pickIdx: number;
              if (logoCands.length > 0 && this.rng.next() < 0.68) {
                const chosenId = logoCands[this.rng.int(0, logoCands.length - 1)];
                pickIdx = candidates.indexOf(chosenId);
              } else {
                pickIdx = this.rng.int(0, candidates.length - 1);
              }
              const nextEdgeId = candidates.splice(pickIdx, 1)[0];
              const nextEdge = this.edges[nextEdgeId];
              const nextDir: 1 | -1 = nextEdge.fromNode === dest.id ? 1 : -1;
              const nextTarget = nextDir === 1 ? nextEdge.toNode : nextEdge.fromNode;

              if (this.pulses.length + spawned.length < MAX_GPU_LIGHTS - 3) {
                spawned.push({
                  edgeId: nextEdgeId,
                  direction: nextDir,
                  progress: 0.0,
                  speed: p.speed * this.rng.range(0.92, 1.12),
                  energy: p.energy * (nextEdge.isDendrite ? 0.65 : this.rng.range(0.84, 0.96)),
                  tailLength: p.tailLength,
                  headSharpness: p.headSharpness,
                  arrived: false,
                  originNode: dest.id,
                  targetNode: nextTarget
                });
              }
            }
          }
        }
      }

      if (p.progress - p.tailLength < 1.12) {
        alive.push(p);
      }
    }

    this.pulses = alive.concat(spawned);
  }

  evaluateEdgeEnergy(edgeId: number, s: number): number {
    let total = 0;
    for (let i = 0; i < this.pulses.length; i++) {
      const p = this.pulses[i];
      if (p.edgeId !== edgeId) continue;

      const coord = p.direction === 1 ? s : 1.0 - s;
      const delta = p.progress - coord;
      let shape = 0;
      if (delta >= 0) {
        const u = delta / p.tailLength;
        shape = Math.exp(-u * u * 2.1);
      } else {
        const u = -delta / p.headSharpness;
        shape = Math.exp(-u * u * 3.2);
      }

      const envIn = Math.min(1, Math.max(0, (p.progress + 0.08) / 0.18));
      const envOut = Math.min(1, Math.max(0, (1.18 - p.progress) / 0.28));
      total += shape * p.energy * envIn * envOut;
    }
    return Math.min(1.15, total);
  }

  fillLightUniforms(time: number, outVec4Array: Float32Array): number {
    outVec4Array.fill(0);
    let count = 0;

    for (let i = 0; i < this.pulses.length && count < MAX_GPU_LIGHTS; i++) {
      const p = this.pulses[i];
      if (p.progress < -0.02 || p.progress > 1.05) continue;
      const edge = this.edges[p.edgeId];
      if (!edge) continue;

      const s = p.direction === 1 ? p.progress : 1.0 - p.progress;
      const pos = this.sampleEdge(edge, s);
      const driftX = Math.sin(time * 0.14 + pos.y * 2.8 + edge.depth * 3.6) * 0.014;
      const driftY = Math.cos(time * 0.11 + pos.x * 2.2 - edge.depth * 2.8) * 0.011;

      const envIn = Math.min(1, Math.max(0, (p.progress + 0.05) / 0.18));
      const envOut = Math.min(1, Math.max(0, (1.06 - p.progress) / 0.24));
      const intensity = p.energy * envIn * envOut * 0.82;

      const base = count * 4;
      outVec4Array[base + 0] = pos.x + driftX - WORLD_CENTER_X;
      outVec4Array[base + 1] = pos.y + driftY - 0.5;
      outVec4Array[base + 2] = intensity;
      outVec4Array[base + 3] = 0.24 + (1.0 - edge.depth) * 0.22;
      count++;
    }

    for (let i = 0; i < this.nodes.length && count < MAX_GPU_LIGHTS; i++) {
      const n = this.nodes[i];
      if (n.charge < 0.24) continue;
      const driftX = Math.sin(time * 0.14 + n.y * 2.8 + n.depth * 3.6) * 0.014;
      const driftY = Math.cos(time * 0.11 + n.x * 2.2 - n.depth * 2.8) * 0.011;

      const base = count * 4;
      outVec4Array[base + 0] = n.x + driftX - WORLD_CENTER_X;
      outVec4Array[base + 1] = n.y + driftY - 0.5;
      outVec4Array[base + 2] = n.charge * 0.72;
      outVec4Array[base + 3] = 0.2 + (1.0 - n.depth) * 0.18;
      count++;
    }

    return count;
  }
}
