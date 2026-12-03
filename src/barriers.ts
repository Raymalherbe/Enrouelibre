// Walls, hedges and fences from OSM `barrier=*` ways.
//
// Two jobs, both pure so the headless test can check them without Three.js:
//   1. keep every barrier off the carriageway — a way mapped on the road axis
//      (or a hedge mapped slightly into it) is pushed out to the kerb plus a
//      clearance, so a wall never stands in the lane the rider follows;
//   2. extrude the line into a real volume that follows the terrain: a buried
//      base, vertical faces and a top face, at a height and thickness that
//      depend on the barrier type (hedge, stone wall, fence).

import { LocalProjection, WorldPoint } from './geo';
import { roadWidth } from './graph';
import { RawWay } from './osm';
import { tangentAt } from './polyline';

export type RGB = [number, number, number];

export type BarrierKind = 'hedge' | 'wall' | 'fence';

export interface BarrierStyle {
  kind: BarrierKind;
  /** Height above the ground, in metres. */
  height: number;
  /** True for a `natural=tree_row` line, drawn as a lower hedge. */
  treeRow?: boolean;
  /** Wall thickness (the volume is centred on the OSM line). */
  thickness: number;
  color: RGB;
}

/** Distance kept between the barrier volume and the edge of the carriageway. */
export const ROAD_CLEARANCE = 0.45;

/** Base pushed this far into the ground, so a slope never opens a gap. */
export const BARRIER_BURY = 0.5;

const HEDGE: RGB = [0.17, 0.3, 0.15];
const STONE: RGB = [0.56, 0.54, 0.5];
const BRICK: RGB = [0.46, 0.32, 0.28];
const FENCE: RGB = [0.58, 0.5, 0.4];

const DEFAULT_HEIGHT: Record<BarrierKind, number> = {
  hedge: 1.7,
  wall: 1.8,
  fence: 1.25,
};

/** A row of trees is grown from the ground: lower and narrower than a hedge. */
const TREE_ROW_HEIGHT = 1.15;

const MAX_THICKNESS: Record<BarrierKind, number> = {
  hedge: 0.9,
  wall: 0.6,
  fence: 0.18,
};

const WALL_KINDS = new Set([
  'wall',
  'retaining_wall',
  'city_wall',
  'castle_wall',
  'stone_wall',
  'brick_wall',
  'jersey_barrier',
]);
const FENCE_KINDS = new Set([
  'fence',
  'railing',
  'guard_rail',
  'handrail',
  'chain',
  'wire_fence',
  'metal',
  'wood',
]);

/** Tags that name an opening or a point obstacle, not a run of wall. */
const POINT_KINDS = new Set([
  'no',
  'entrance',
  'gate',
  'lift_gate',
  'swing_gate',
  'bollard',
  'cycle_barrier',
  'kerb',
  'toll_booth',
  'border_control',
  'block',
  'bus_trap',
  'height_restrictor',
  'sally_port',
]);

/**
 * Style of an OSM barrier way, or null when the way is not a wall, a hedge or a
 * fence (gates, bollards and unknown values are skipped rather than guessed).
 */
export function barrierStyleOf(tags: Record<string, string>): BarrierStyle | null {
  const taggedHeight = Number.parseFloat(tags.height ?? '');
  const height =
    Number.isFinite(taggedHeight) && taggedHeight > 0.2 && taggedHeight < 12
      ? taggedHeight
      : undefined;

  // A line of trees along a road or a field edge is the other way mappers draw
  // a roadside hedge: it becomes a low hedge instead of being skipped.
  if (!tags.barrier && tags.natural === 'tree_row') {
    return {
      kind: 'hedge',
      height: height ?? TREE_ROW_HEIGHT,
      thickness: 0.6,
      color: HEDGE,
      treeRow: true,
    };
  }

  const value = tags.barrier;
  if (!value || POINT_KINDS.has(value)) return null;

  if (value === 'hedge' || tags.fence_type === 'hedge') {
    return {
      kind: 'hedge',
      height: height ?? DEFAULT_HEIGHT.hedge,
      thickness: 0.8,
      color: HEDGE,
    };
  }
  if (WALL_KINDS.has(value)) {
    const color = value === 'brick_wall' || value === 'castle_wall' ? BRICK : STONE;
    return {
      kind: 'wall',
      height: height ?? (value === 'retaining_wall' ? 2.2 : DEFAULT_HEIGHT.wall),
      thickness: 0.45,
      color,
    };
  }
  if (FENCE_KINDS.has(value)) {
    return {
      kind: 'fence',
      height: height ?? DEFAULT_HEIGHT.fence,
      thickness: 0.16,
      color: FENCE,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Road clearance
// ---------------------------------------------------------------------------

interface Segment {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  /** Half width of the carriageway. */
  half: number;
}

export interface RoadHit {
  /** Closest point on the carriageway axis. */
  x: number;
  z: number;
  /** Half width of that road. */
  half: number;
  /** Distance from the queried point to the axis. */
  dist: number;
  /** Unit axis direction (x, z). */
  tx: number;
  tz: number;
}

const ROAD_CELL = 24;
/** Segments reach their cells this far beyond their bounding box. */
const SEG_PAD = 14;

export class RoadIndex {
  private cells = new Map<string, Segment[]>();

  private constructor() {}

  /** Index the carriageway axes of the loaded roads, with their real widths. */
  static build(ways: RawWay[], proj: LocalProjection): RoadIndex {
    const index = new RoadIndex();
    for (const way of ways) {
      const half = roadWidth(way.tags) / 2;
      let prev = proj.toWorld(way.coords[0].lon, way.coords[0].lat);
      for (let i = 1; i < way.coords.length; i++) {
        const next = proj.toWorld(way.coords[i].lon, way.coords[i].lat);
        const len = Math.hypot(next.x - prev.x, next.z - prev.z);
        if (len >= 0.5) index.add({ x0: prev.x, z0: prev.z, x1: next.x, z1: next.z, half });
        prev = next;
      }
    }
    return index;
  }

  private add(seg: Segment): void {
    const pad = seg.half + SEG_PAD;
    const x0 = Math.floor((Math.min(seg.x0, seg.x1) - pad) / ROAD_CELL);
    const x1 = Math.floor((Math.max(seg.x0, seg.x1) + pad) / ROAD_CELL);
    const z0 = Math.floor((Math.min(seg.z0, seg.z1) - pad) / ROAD_CELL);
    const z1 = Math.floor((Math.max(seg.z0, seg.z1) + pad) / ROAD_CELL);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = `${cx},${cz}`;
        const list = this.cells.get(key);
        if (list) list.push(seg);
        else this.cells.set(key, [seg]);
      }
    }
  }

  /** Nearest carriageway axis to a point, or null when no road is nearby. */
  nearest(x: number, z: number): RoadHit | null {
    const cx = Math.floor(x / ROAD_CELL);
    const cz = Math.floor(z / ROAD_CELL);
    let best: RoadHit | null = null;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = this.cells.get(`${cx + dx},${cz + dz}`);
        if (!list) continue;
        for (const seg of list) {
          const vx = seg.x1 - seg.x0;
          const vz = seg.z1 - seg.z0;
          const len2 = vx * vx + vz * vz;
          if (len2 < 1e-6) continue;
          let t = ((x - seg.x0) * vx + (z - seg.z0) * vz) / len2;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const px = seg.x0 + vx * t;
          const pz = seg.z0 + vz * t;
          const dist = Math.hypot(x - px, z - pz);
          if (!best || dist < best.dist) {
            const len = Math.sqrt(len2);
            best = { x: px, z: pz, half: seg.half, dist, tx: vx / len, tz: vz / len };
          }
        }
      }
    }
    return best;
  }
}

export function buildRoadIndex(ways: RawWay[], proj: LocalProjection): RoadIndex {
  return RoadIndex.build(ways, proj);
}

/** Minimum distance from a road axis at which a barrier may stand. */
export function roadOffset(half: number, clearance = ROAD_CLEARANCE): number {
  return half + clearance;
}

/**
 * Push barrier samples that would stand on the carriageway out to the kerb.
 * A sample already outside stays exactly where OSM put it.
 */
export function clampToRoadside(
  pts: WorldPoint[],
  roads: RoadIndex,
  clearance = ROAD_CLEARANCE,
): WorldPoint[] {
  return pts.map((p) => {
    const hit = roads.nearest(p.x, p.z);
    if (!hit) return p;
    const limit = roadOffset(hit.half, clearance);
    if (hit.dist >= limit - 1e-3) return p;
    // Normal of the axis: which side of the road are we on?
    const nx = -hit.tz;
    const nz = hit.tx;
    let side = (p.x - hit.x) * nx + (p.z - hit.z) * nz >= 0 ? 1 : -1;
    if (Math.abs((p.x - hit.x) * nx + (p.z - hit.z) * nz) < 1e-3) side = 1;
    return { x: hit.x + nx * limit * side, z: hit.z + nz * limit * side };
  });
}

// ---------------------------------------------------------------------------
// Volume geometry
// ---------------------------------------------------------------------------

export interface BarrierMesh {
  positions: number[];
  colors: number[];
}

function noise(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

/**
 * Extrude a barrier line into a closed volume that follows the terrain: the
 * base is buried, the top follows a per-sample height (hedges get a slight
 * irregular crown), and the thickness comes from the style.
 */
export function wallGeometry(
  pts: WorldPoint[],
  style: BarrierStyle,
  groundAt: (x: number, z: number) => number | null,
): BarrierMesh {
  const positions: number[] = [];
  const colors: number[] = [];
  if (pts.length < 2) return { positions, colors };

  const ground = pts.map((p) => groundAt(p.x, p.z));
  const top = pts.map((p, i) => {
    const g = ground[i];
    if (g === null) return null;
    const wobble = style.kind === 'hedge' ? 0.86 + noise(p.x, p.z) * 0.28 : 1;
    return g + style.height * wobble;
  });

  const half = style.thickness / 2;
  const [r, g, b] = style.color;

  for (let i = 0; i < pts.length - 1; i++) {
    const j = i + 1;
    const gi = ground[i];
    const gj = ground[j];
    const ti = top[i];
    const tj = top[j];
    if (gi === null || gj === null || ti === null || tj === null) continue;

    const tanI = tangentAt(pts, i);
    const tanJ = tangentAt(pts, j);
    const baseI = gi - BARRIER_BURY;
    const baseJ = gj - BARRIER_BURY;

    const p = (k: number, nx: number, nz: number, y: number) => ({
      x: pts[k].x + nx * half,
      y,
      z: pts[k].z + nz * half,
    });
    const li0 = p(i, -tanI.z, tanI.x, baseI);
    const li1 = p(i, -tanI.z, tanI.x, ti);
    const ri0 = p(i, tanI.z, -tanI.x, baseI);
    const ri1 = p(i, tanI.z, -tanI.x, ti);
    const lj0 = p(j, -tanJ.z, tanJ.x, baseJ);
    const lj1 = p(j, -tanJ.z, tanJ.x, tj);
    const rj0 = p(j, tanJ.z, -tanJ.x, baseJ);
    const rj1 = p(j, tanJ.z, -tanJ.x, tj);

    // Slight per-segment tone so a long wall or hedge reads as built, not flat.
    const shade = 0.92 + noise(pts[i].x, pts[i].z) * 0.16;
    const color: RGB = [r * shade, g * shade, b * shade];

    quad(positions, colors, li0, li1, lj1, lj0, color);
    quad(positions, colors, ri0, rj0, rj1, ri1, color);
    quad(positions, colors, li1, ri1, rj1, lj1, color);
  }

  return { positions, colors };
}

interface Point3 {
  x: number;
  y: number;
  z: number;
}

function quad(
  positions: number[],
  colors: number[],
  a: Point3,
  b: Point3,
  c: Point3,
  d: Point3,
  color: RGB,
): void {
  tri(positions, colors, a, b, c, color);
  tri(positions, colors, a, c, d, color);
}

function tri(
  positions: number[],
  colors: number[],
  a: Point3,
  b: Point3,
  c: Point3,
  color: RGB,
): void {
  for (const p of [a, b, c]) {
    positions.push(p.x, p.y, p.z);
    colors.push(color[0], color[1], color[2]);
  }
}
