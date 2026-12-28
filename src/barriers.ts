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
import { ROAD_EDGE, roadWidth } from './graph';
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
  /**
   * Forces the untrimmed form (woody shoots above the crown) for this hedge.
   * Left unset in the world: `hedgedetail.ts` leaves some stretches to grow
   * out on its own, and `false` keeps a hedge clipped everywhere.
   */
  branchy?: boolean;
  /**
   * True for a coloured bed shrub or grass clump: its leaf clumps take
   * `color` instead of the hedge greens (see `hedgedetail.ts`).
   */
  ownClumps?: boolean;
  /** Wall thickness (the volume is centred on the OSM line). */
  thickness: number;
  color: RGB;
}

/** Distance kept between the barrier volume and the painted edge of the road. */
export const ROAD_CLEARANCE = 0.45;

/** How many roads a single sample may be pushed off (crossings, corners). */
const CLAMP_PASSES = 4;

/**
 * Canopy radius of a tree for a given scale, in metres: `details.ts` draws the
 * leaf ball (and the conifer cone base) at 2.1 × scale.
 */
export const TREE_CANOPY = 2.1;

/** Base pushed this far into the ground, so a slope never opens a gap. */
export const BARRIER_BURY = 0.5;

const HEDGE: RGB = [0.15, 0.27, 0.12];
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
  if (value === 'guard_rail' || value === 'handrail') {
    // A steel road guard rail: low, thin and grey, not a wooden fence.
    return {
      kind: 'fence',
      height: height ?? 0.78,
      thickness: 0.1,
      color: [0.64, 0.67, 0.7],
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

/**
 * Give a hedgerow its own size. A bocage is not one trimmed box: a young hedge
 * barely a metre high runs into a two-metre bramble, and the width follows. The
 * variation is keyed on a point of the way, so one hedge keeps one section from
 * end to end and the leaf tufts sit on the same crown as the volume.
 */
export function varyHedgeStyle(style: BarrierStyle, x: number, z: number): BarrierStyle {
  if (style.kind !== 'hedge') return style;
  const a = noise(x * 0.31 + 5.7, z * 0.27 - 9.3);
  const b = noise(x * 0.73 - 11.1, z * 0.41 + 3.9);
  return {
    ...style,
    height: style.height * (0.55 + a * 0.95),
    thickness: style.thickness * (0.78 + b * 0.5),
  };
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

/** The painted apron of a crossing, wider than the ribbons that meet there. */
export interface JunctionDisc {
  x: number;
  z: number;
  radius: number;
}

const ROAD_CELL = 24;
/** Segments reach their cells this far beyond their bounding box. */
const SEG_PAD = 14;

export class RoadIndex {
  private cells = new Map<string, Segment[]>();
  private discs = new Map<string, JunctionDisc[]>();

  private constructor() {}

  /** Index the carriageway axes of the loaded roads, with their real widths. */
  static build(
    ways: RawWay[],
    proj: LocalProjection,
    junctions: JunctionDisc[] = [],
  ): RoadIndex {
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
    for (const disc of junctions) index.addDisc(disc);
    return index;
  }

  private addDisc(disc: JunctionDisc): void {
    const pad = disc.radius + SEG_PAD;
    const x0 = Math.floor((disc.x - pad) / ROAD_CELL);
    const x1 = Math.floor((disc.x + pad) / ROAD_CELL);
    const z0 = Math.floor((disc.z - pad) / ROAD_CELL);
    const z1 = Math.floor((disc.z + pad) / ROAD_CELL);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = `${cx},${cz}`;
        const list = this.discs.get(key);
        if (list) list.push(disc);
        else this.discs.set(key, [disc]);
      }
    }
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
    // A junction apron is blacktop too: inside one, the point is on the road
    // whatever the ribbons say. The disc is returned as a hit centred on the
    // junction, so the caller pushes outwards from its middle.
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = this.discs.get(`${cx + dx},${cz + dz}`);
        if (!list) continue;
        for (const disc of list) {
          const rx = x - disc.x;
          const rz = z - disc.z;
          const dist = Math.hypot(rx, rz);
          if (dist >= disc.radius) continue;
          const len = dist || 1;
          // A point right on the junction centre has no radial direction to
          // push along: it is pushed to the kerb beside it instead, along the
          // tangent of the road that meets there. Without any road, any side
          // will do.
          const axis = dist < 1e-6 ? this.nearestAxis(x, z) : null;
          return {
            x: disc.x,
            z: disc.z,
            half: disc.radius - ROAD_EDGE,
            dist,
            tx: dist < 1e-6 ? (axis?.tx ?? 1) : rx / len,
            tz: dist < 1e-6 ? (axis?.tz ?? 0) : rz / len,
          };
        }
      }
    }
    return this.nearestAxis(x, z);
  }

  /**
   * Nearest road segment, ignoring the junction aprons. A sign, a lamp or a
   * gate stands along one road: an apron hit would give the direction from the
   * junction centre instead of the road tangent.
   */
  nearestAxis(x: number, z: number): RoadHit | null {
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

export function buildRoadIndex(
  ways: RawWay[],
  proj: LocalProjection,
  junctions: JunctionDisc[] = [],
): RoadIndex {
  return RoadIndex.build(ways, proj, junctions);
}

/** Closest stretch of a mapped wall, hedge or fence, with its direction. */
export interface BarrierHit {
  x: number;
  z: number;
  dist: number;
  tx: number;
  tz: number;
}

/**
 * Spatial index of the barrier lines, used to set a gate or a bollard across
 * the wall it stands in: the gap left by a mapped `barrier=gate` node is closed
 * along the line of the wall itself.
 */
export class BarrierLineIndex {
  private cells = new Map<string, Array<{ x0: number; z0: number; x1: number; z1: number }>>();

  private constructor() {}

  static build(ways: RawWay[], proj: LocalProjection): BarrierLineIndex {
    const index = new BarrierLineIndex();
    for (const way of ways) {
      if (!barrierStyleOf(way.tags) || way.coords.length < 2) continue;
      let prev = proj.toWorld(way.coords[0].lon, way.coords[0].lat);
      for (let i = 1; i < way.coords.length; i++) {
        const next = proj.toWorld(way.coords[i].lon, way.coords[i].lat);
        const len = Math.hypot(next.x - prev.x, next.z - prev.z);
        if (len >= 0.3) index.add({ x0: prev.x, z0: prev.z, x1: next.x, z1: next.z });
        prev = next;
      }
    }
    return index;
  }

  private add(seg: { x0: number; z0: number; x1: number; z1: number }): void {
    const x0 = Math.floor(Math.min(seg.x0, seg.x1) / ROAD_CELL);
    const x1 = Math.floor(Math.max(seg.x0, seg.x1) / ROAD_CELL);
    const z0 = Math.floor(Math.min(seg.z0, seg.z1) / ROAD_CELL);
    const z1 = Math.floor(Math.max(seg.z0, seg.z1) / ROAD_CELL);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = `${cx},${cz}`;
        const list = this.cells.get(key);
        if (list) list.push(seg);
        else this.cells.set(key, [seg]);
      }
    }
  }

  /** Nearest barrier line within `maxDist` metres (at most one cell away). */
  nearest(x: number, z: number, maxDist = 6): BarrierHit | null {
    const cx = Math.floor(x / ROAD_CELL);
    const cz = Math.floor(z / ROAD_CELL);
    let best: BarrierHit | null = null;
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
          if (dist > maxDist) continue;
          if (!best || dist < best.dist) {
            const len = Math.sqrt(len2);
            best = { x: px, z: pz, dist, tx: vx / len, tz: vz / len };
          }
        }
      }
    }
    return best;
  }
}

/**
 * Minimum distance from a road axis at which a barrier may stand. The road is
 * painted `ROAD_EDGE` wider than its nominal half width (the kerb strip), so
 * the clearance starts at the blacktop edge, not at the lane edge.
 */
export function roadOffset(half: number, clearance = ROAD_CLEARANCE): number {
  return half + ROAD_EDGE + clearance;
}

/**
 * True when a tree of this scale would stand on the blacktop or hang its crown
 * over it. Trees mapped on the verge are dropped by the caller rather than
 * moved: a trunk pushed aside would be a tree OSM never mapped there.
 */
export function treeOverRoad(roads: RoadIndex, x: number, z: number, scale: number): boolean {
  const hit = roads.nearest(x, z);
  if (!hit) return false;
  return hit.dist < roadOffset(hit.half) + TREE_CANOPY * scale;
}

/**
 * Push barrier samples that would stand on the carriageway out to the kerb.
 * A sample already outside stays exactly where OSM put it.
 *
 * The pass is repeated: at a crossing, a point pushed off one road can land on
 * the other one, so it is pushed again until it clears every road it touches.
 */
export function clampToRoadside(
  pts: WorldPoint[],
  roads: RoadIndex,
  clearance = ROAD_CLEARANCE,
): WorldPoint[] {
  return pts.map((p) => {
    let x = p.x;
    let z = p.z;
    for (let pass = 0; pass < CLAMP_PASSES; pass++) {
      const hit = roads.nearest(x, z);
      if (!hit) break;
      const limit = roadOffset(hit.half, clearance);
      if (hit.dist >= limit - 1e-3) break;
      // Direction from the closest point of the axis to the sample: the side of
      // the road it must stay on.
      const dx = x - hit.x;
      const dz = z - hit.z;
      const len = Math.hypot(dx, dz);
      if (len < 1e-3) {
        // Mapped right on the axis: any side will do, use the axis normal.
        x = hit.x - hit.tz * limit;
        z = hit.z + hit.tx * limit;
        continue;
      }
      x = hit.x + (dx / len) * limit;
      z = hit.z + (dz / len) * limit;
    }
    return x === p.x && z === p.z ? p : { x, z };
  });
}

/**
 * Split a barrier line where it crosses the carriageway.
 *
 * A hedge that crosses a road — a field boundary the road cuts through, or the
 * hedge of one street carried over the mouth of the next — has its samples
 * pushed to opposite kerbs by `clampToRoadside`. The segment between those two
 * kerbs would draw a green wall straight over the blacktop: the line is cut
 * there, so the hedge stops at both kerbs and the road stays clear.
 *
 * The cut happens when the middle of a segment lies on a painted road, any
 * width from a lane to a footpath. A hedge that only runs beside the road
 * keeps its samples at the kerb, so its segments never reach the blacktop and
 * it is left in one piece.
 */
export function cutAtRoadCrossings(line: WorldPoint[], roads: RoadIndex): WorldPoint[][] {
  const runs: WorldPoint[][] = [];
  let run: WorldPoint[] = [];
  const onBlacktop = (x: number, z: number): boolean => {
    const hit = roads.nearest(x, z);
    return hit !== null && hit.dist < hit.half + ROAD_EDGE - 0.02;
  };
  for (const p of line) {
    const prev = run[run.length - 1];
    if (prev) {
      const jump = Math.hypot(p.x - prev.x, p.z - prev.z);
      // Several samples pushed to the same kerb: keep one, not a stack.
      if (jump < 0.05) continue;
      if (onBlacktop((p.x + prev.x) / 2, (p.z + prev.z) / 2)) {
        if (run.length >= 2) runs.push(run);
        run = [];
      }
    }
    run.push(p);
  }
  if (run.length >= 2) runs.push(run);
  return runs;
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
 * Height of a barrier's top at a point. Hedges get an irregular crown, so the
 * volume does not end on a machined line; the foliage layer reads the same
 * height and sits exactly on it.
 */
/** Smooth undulation of a hedge along its run: two long waves, so neither the
 *  crown nor the silhouette ever follows a ruler. */
function hedgeWave(x: number, z: number): number {
  return (
    Math.sin(x * 0.21 + z * 0.09) * 0.6 +
    Math.sin(x * 0.07 - z * 0.23 + 1.7) * 0.4
  );
}

export function barrierTop(
  style: BarrierStyle,
  ground: number,
  x: number,
  z: number,
): number {
  if (style.kind !== 'hedge') return ground + style.height;
  const lump = 0.9 + hedgeWave(x, z) * 0.1 + (noise(x, z) - 0.5) * 0.1;
  return ground + style.height * lump;
}

/**
 * Cross-section of a hedge, from its foot on one side up over the crown and
 * down to the other foot: `w` is a fraction of the half thickness, `h` a
 * fraction of the height (negative: buried), `shade` a tone multiplier.
 *
 * The rounded flanks and the shaded foot are what stop the volume reading as a
 * box: the faces catch a gradient of light and the silhouette is a ridge, not
 * a wall with a lid.
 */
const HEDGE_PROFILE: ReadonlyArray<{ w: number; h: number; shade: number }> = [
  { w: -0.9, h: -1, shade: 0.34 },
  { w: -0.9, h: 0.04, shade: 0.44 },
  { w: -0.86, h: 0.4, shade: 0.58 },
  { w: -0.74, h: 0.7, shade: 0.76 },
  { w: -0.5, h: 0.9, shade: 0.94 },
  { w: -0.2, h: 0.99, shade: 1.04 },
  { w: 0.2, h: 0.99, shade: 1.04 },
  { w: 0.5, h: 0.9, shade: 0.94 },
  { w: 0.74, h: 0.7, shade: 0.76 },
  { w: 0.86, h: 0.4, shade: 0.58 },
  { w: 0.9, h: 0.04, shade: 0.44 },
  { w: 0.9, h: -1, shade: 0.34 },
];

/**
 * Extrude a barrier line into a closed volume that follows the terrain: the
 * base is buried, the top follows a per-sample height (hedges get an irregular
 * crown), and the thickness comes from the style. Walls and fences are boxes;
 * a hedge is a lofted ridge (see HEDGE_PROFILE).
 */
export function wallGeometry(
  pts: WorldPoint[],
  style: BarrierStyle,
  groundAt: (x: number, z: number) => number | null,
): BarrierMesh {
  if (pts.length < 2) return { positions: [], colors: [] };
  return style.kind === 'hedge'
    ? hedgeVolume(pts, style, groundAt)
    : boxVolume(pts, style, groundAt);
}

/** A hedge: one cross-section per sample, lofted along the line. */
function hedgeVolume(
  pts: WorldPoint[],
  style: BarrierStyle,
  groundAt: (x: number, z: number) => number | null,
): BarrierMesh {
  const positions: number[] = [];
  const colors: number[] = [];
  const half = style.thickness / 2;
  const [cr, cg, cb] = style.color;

  const paint = (shade: number): RGB => [
    Math.min(1, cr * shade),
    Math.min(1, cg * shade),
    Math.min(1, cb * shade),
  ];
  type Section = Array<{ x: number; y: number; z: number; shade: number }>;
  const sections: Section[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const ground = groundAt(p.x, p.z);
    if (ground === null) {
      sections.push([]);
      continue;
    }
    const top = barrierTop(style, ground, p.x, p.z);
    const height = Math.max(0.2, top - ground);
    const tan = tangentAt(pts, i);
    const nx = -tan.z;
    const nz = tan.x;
    // The axis wanders a little and the thickness breathes: two runs of hedge
    // never look like the same extrusion.
    const shift = hedgeWave(p.x + 11.3, p.z - 7.1) * 0.045;
    const width =
      half * (0.9 + (hedgeWave(p.x * 1.7 - 4.2, p.z * 1.7 + 2.9) + 1) * 0.02);
    const tint = 0.94 + noise(p.x + 3.3, p.z + 8.8) * 0.12;
    sections.push(
      HEDGE_PROFILE.map((q) => ({
        x: p.x + nx * (shift + q.w * width),
        y: q.h < 0 ? ground - BARRIER_BURY : ground + height * q.h,
        z: p.z + nz * (shift + q.w * width),
        shade: q.shade * tint,
      })),
    );
  }

  for (let i = 0; i < sections.length - 1; i++) {
    const a = sections[i];
    const b = sections[i + 1];
    if (a.length === 0 || b.length === 0) continue;
    for (let k = 0; k < a.length - 1; k++) {
      const shade = (a[k].shade + b[k].shade + a[k + 1].shade + b[k + 1].shade) / 4;
      // Outward winding: the profile runs from one flank over the crown to the
      // other, so (a[k], b[k], b[k + 1], a[k + 1]) faces the road, not the pith.
      quad(positions, colors, a[k], b[k], b[k + 1], a[k + 1], paint(shade));
    }
  }

  // Close both ends of the open profile, or a short bed shrub shows its hollow
  // inside: a fan runs from the middle of the end face to each profile edge,
  // facing out of the volume.
  const endCap = (s: Section | undefined, start: boolean): void => {
    if (!s || s.length === 0) return;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    let tint = 0;
    for (const q of s) {
      cx += q.x;
      cy += q.y;
      cz += q.z;
      tint += q.shade;
    }
    const center = { x: cx / s.length, y: cy / s.length, z: cz / s.length, shade: tint / s.length };
    for (let k = 0; k < s.length - 1; k++) {
      const a = s[k];
      const b = s[k + 1];
      const color = paint(((center.shade + a.shade + b.shade) / 3) * 0.82);
      if (start) tri(positions, colors, center, b, a, color);
      else tri(positions, colors, center, a, b, color);
    }
  };
  endCap(sections[0], true);
  endCap(sections[sections.length - 1], false);

  return { positions, colors };
}

/** A wall or a fence: vertical faces and a flat top. */
function boxVolume(
  pts: WorldPoint[],
  style: BarrierStyle,
  groundAt: (x: number, z: number) => number | null,
): BarrierMesh {
  const positions: number[] = [];
  const colors: number[] = [];

  const ground = pts.map((p) => groundAt(p.x, p.z));
  const top = pts.map((p, i) => {
    const g = ground[i];
    if (g === null) return null;
    return barrierTop(style, g, p.x, p.z);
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

    // Slight per-segment tone so a long wall reads as built, not flat.
    const shade = 0.92 + noise(pts[i].x, pts[i].z) * 0.16;
    const color: RGB = [r * shade, g * shade, b * shade];

    // Wound outwards: these normals are what light the faces.
    quad(positions, colors, li0, lj0, lj1, li1, color);
    quad(positions, colors, ri0, ri1, rj1, rj0, color);
    quad(positions, colors, li1, lj1, rj1, ri1, color);
  }

  // End caps: without them the hollow section of a wall is open at every end
  // and every cut at a gate, and the lane sees straight through the wall.
  const last = pts.length - 1;
  const cap = (k: number, atStart: boolean): void => {
    const gy = ground[k];
    const ty = top[k];
    if (gy === null || ty === null) return;
    const tan = tangentAt(pts, k);
    const nx = -tan.z;
    const nz = tan.x;
    const base = gy - BARRIER_BURY;
    const a0 = { x: pts[k].x + nx * half, y: base, z: pts[k].z + nz * half };
    const a1 = { x: pts[k].x + nx * half, y: ty, z: pts[k].z + nz * half };
    const b0 = { x: pts[k].x - nx * half, y: base, z: pts[k].z - nz * half };
    const b1 = { x: pts[k].x - nx * half, y: ty, z: pts[k].z - nz * half };
    const shade = 0.92 + noise(pts[k].x, pts[k].z) * 0.16;
    const tone: RGB = [r * shade, g * shade, b * shade];
    // Seen from outside: the start faces -tangent, the end faces +tangent.
    if (atStart) quad(positions, colors, a0, a1, b1, b0, tone);
    else quad(positions, colors, b0, b1, a1, a0, tone);
  };
  cap(0, true);
  if (last > 0) cap(last, false);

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
