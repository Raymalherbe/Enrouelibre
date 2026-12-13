// What passes under a bridge: a river, another road or a railway. The DEM
// cannot be trusted to keep the deck above it (a 30 m model flattens a river
// bed, an underpass or a cutting), so the deck builder asks this module for a
// minimum deck level. The answer is a height, not a surface: the deck profile
// climbs over the obstacle and the ride stays smooth.
//
// Pure geometry with a small spatial grid; no Three.js.

import { LocalProjection, WorldPoint } from './geo';
import { GraphEdge, RoadGraph } from './graph';
import { HeightField } from './height';
import { LandCover, pointInRing } from './landcover';
import { WorldData } from './osm';
import { SEA_LEVEL, SeaMask } from './seamask';

/** Vertical clearance over a road passing under the bridge. */
const ROAD_CLEARANCE = 4.2;
/**
 * Vertical clearance over a railway passing under the bridge. A deck is 0.85 m
 * thick: at 5 m the underside left a 4 m slot over the road, which read as a
 * culvert and hid the road. 6 m keeps a normal underpass opening.
 */
const RAIL_CLEARANCE = 6;
/** Vertical clearance over a river or a stream. */
const WATER_CLEARANCE = 1.6;
/** Half width of the corridor that counts as "passing under" a river. */
const WATER_HALF = 2.6;
/** Half width of the corridor that counts as "passing under" a railway. */
const RAIL_HALF = 2.3;
/** Grid cell of the obstacle index, in metres. */
const CELL = 64;

type Kind = 'road' | 'rail' | 'water';

interface Obstacle {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  half: number;
  clearance: number;
  kind: Kind;
  wayId: number;
  edgeId: number | null;
  nodeA: number | null;
  nodeB: number | null;
}

interface WaterArea {
  ring: WorldPoint[];
  bbox: [number, number, number, number];
  /** Water surface, from the lowest ground of the ring (same as the renderer). */
  level: number;
}

const NOTHING = new Set<number>();

/**
 * Cut the roads that pass under a bridge. A 30 m DEM cannot show the cutting
 * of a trunk road under an overpass: both read at the same height, so the
 * bridge builder lifted the upper road into a hump. Lowering the shelf of the
 * road below gives the real section: the upper road keeps its grade.
 *
 * Runs after the road shelves are planned and before the decks are computed,
 * so the bridge reads the lowered road. Only road bridges are handled: a rail
 * bridge already stands high on its own embankment, and cutting the road under
 * it would add a needless dip to the approach.
 */
export function lowerUnderpasses(graph: RoadGraph, hf: HeightField): void {
  interface Seg {
    edgeId: number;
    wayId: number;
    ax: number;
    az: number;
    bx: number;
    bz: number;
    na: number | null;
    nb: number | null;
  }
  const CELL = 64;
  const cells = new Map<string, number[]>();
  const segs: Seg[] = [];
  const add = (seg: Seg): void => {
    const index = segs.length;
    segs.push(seg);
    const pad = 7;
    const x0 = Math.floor((Math.min(seg.ax, seg.bx) - pad) / CELL);
    const x1 = Math.floor((Math.max(seg.ax, seg.bx) + pad) / CELL);
    const z0 = Math.floor((Math.min(seg.az, seg.bz) - pad) / CELL);
    const z1 = Math.floor((Math.max(seg.az, seg.bz) + pad) / CELL);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = `${cx},${cz}`;
        const list = cells.get(key);
        if (list) list.push(index);
        else cells.set(key, [index]);
      }
    }
  };
  for (const edge of graph.edges) {
    if (edge.bridge) continue;
    for (let i = 0; i + 1 < edge.pts.length; i++) {
      add({
        edgeId: edge.id,
        wayId: edge.wayId,
        ax: edge.pts[i].x,
        az: edge.pts[i].z,
        bx: edge.pts[i + 1].x,
        bz: edge.pts[i + 1].z,
        na: i === 0 ? edge.a : null,
        nb: i === edge.pts.length - 2 ? edge.b : null,
      });
    }
  }

  const crossing = (
    ax: number,
    az: number,
    bx: number,
    bz: number,
    cx: number,
    cz: number,
    dx: number,
    dz: number,
  ): { x: number; z: number; d: number } | null => {
    const r = { x: bx - ax, z: bz - az };
    const s = { x: dx - cx, z: dz - cz };
    const den = r.x * s.z - r.z * s.x;
    if (Math.abs(den) > 1e-9) {
      const qx = cx - ax;
      const qz = cz - az;
      const t = (qx * s.z - qz * s.x) / den;
      const u = (qx * r.z - qz * r.x) / den;
      if (t >= -0.02 && t <= 1.02 && u >= 0 && u <= 1) {
        return { x: ax + r.x * t, z: az + r.z * t, d: 0 };
      }
    }
    // Nearly parallel roads: a close pass under the bridge also counts.
    const pointSeg = (
      px: number,
      pz: number,
      sx: number,
      sz: number,
      ex: number,
      ez: number,
    ): { d: number; x: number; z: number } => {
      const vx = ex - sx;
      const vz = ez - sz;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.min(1, Math.max(0, ((px - sx) * vx + (pz - sz) * vz) / len2));
      const x = sx + vx * t;
      const z = sz + vz * t;
      return { d: Math.hypot(px - x, pz - z), x, z };
    };
    const points = [
      pointSeg(cx, cz, ax, az, bx, bz),
      pointSeg(dx, dz, ax, az, bx, bz),
      pointSeg(ax, az, cx, cz, dx, dz),
      pointSeg(bx, bz, cx, cz, dx, dz),
    ];
    let best = points[0];
    for (const p of points) if (p.d < best.d) best = p;
    return best.d < 2 ? { x: best.x, z: best.z, d: best.d } : null;
  };

  const dips: Array<{ edgeId: number; x: number; z: number; depth: number }> = [];
  const scan = (
    line: WorldPoint[],
    skipEdgeId: number | null,
    skipWayId: number | null,
    skipNodes: Set<number>,
    depth: number,
  ): void => {
    for (let i = 0; i + 1 < line.length; i++) {
      const a = line[i];
      const b = line[i + 1];
      const x0 = Math.floor((Math.min(a.x, b.x) - 3) / CELL);
      const x1 = Math.floor((Math.max(a.x, b.x) + 3) / CELL);
      const z0 = Math.floor((Math.min(a.z, b.z) - 3) / CELL);
      const z1 = Math.floor((Math.max(a.z, b.z) + 3) / CELL);
      const seen = new Set<number>();
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          for (const index of cells.get(`${cx},${cz}`) ?? []) {
            if (seen.has(index)) continue;
            seen.add(index);
            const seg = segs[index];
            if (seg.edgeId === skipEdgeId || seg.wayId === skipWayId) continue;
            if (skipNodes.has(seg.na ?? -1) || skipNodes.has(seg.nb ?? -1)) continue;
            const hit = crossing(a.x, a.z, b.x, b.z, seg.ax, seg.az, seg.bx, seg.bz);
            if (!hit) continue;
            dips.push({ edgeId: seg.edgeId, x: hit.x, z: hit.z, depth });
          }
        }
      }
    }
  };

  // Road bridges over roads.
  for (const edge of graph.edges) {
    if (!edge.bridge) continue;
    scan(edge.pts, edge.id, edge.wayId, new Set([edge.a, edge.b]), 5.2);
  }
  // One dip per road, at the deepest crossing, so a road under two bridges is
  // not cut twice in the same place.
  const chosen = new Map<number, { x: number; z: number; depth: number }>();
  for (const dip of dips) {
    const prev = chosen.get(dip.edgeId);
    if (!prev || dip.depth > prev.depth) chosen.set(dip.edgeId, dip);
  }
  for (const [edgeId, dip] of chosen) {
    hf.lowerShelf(edgeId, dip.x, dip.z, dip.depth, 90);
  }
}

/** The roads, rails and rivers that a deck must stay above. */
export class UnderWorld {
  private cells = new Map<string, number[]>();

  constructor(
    private hf: HeightField,
    private obstacles: Obstacle[],
    private waters: WaterArea[],
    private seaMask: SeaMask | null = null,
  ) {
    obstacles.forEach((obstacle, index) => {
      const pad = obstacle.half + 0.5;
      const x0 = Math.floor((Math.min(obstacle.ax, obstacle.bx) - pad) / CELL);
      const x1 = Math.floor((Math.max(obstacle.ax, obstacle.bx) + pad) / CELL);
      const z0 = Math.floor((Math.min(obstacle.az, obstacle.bz) - pad) / CELL);
      const z1 = Math.floor((Math.max(obstacle.az, obstacle.bz) + pad) / CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = `${cx},${cz}`;
          const list = this.cells.get(key);
          if (list) list.push(index);
          else this.cells.set(key, [index]);
        }
      }
    });
  }

  /** Lowest deck level accepted at a world point, or null when nothing is under. */
  at(x: number, z: number): number | null {
    return this.atExcept(x, z, NOTHING);
  }

  /**
   * Clearance function for one bridge: its own way and the roads it connects
   * to are approaches, not obstacles under the span.
   */
  forBridge(edge: GraphEdge): (x: number, z: number) => number | null {
    const skip = new Set<number>();
    this.obstacles.forEach((other, index) => {
      if (other.edgeId === null) return;
      if (
        other.edgeId === edge.id ||
        other.wayId === edge.wayId ||
        other.nodeA === edge.a ||
        other.nodeA === edge.b ||
        other.nodeB === edge.a ||
        other.nodeB === edge.b
      ) {
        skip.add(index);
      }
    });
    if (skip.size === 0) return (x, z) => this.at(x, z);
    return (x, z) => this.atExcept(x, z, skip);
  }

  /**
   * Clearance for a railway bridge: its own line is not an obstacle, and a
   * track at the same level beside it is not one either. The two tracks of a
   * double line are 3 m apart and 6 m was read as a flyover: each bridge rose
   * into the air above its neighbour, a fake viaduct over empty ground.
   */
  forRail(wayId: number): (x: number, z: number) => number | null {
    const skip = new Set<number>();
    this.obstacles.forEach((other, index) => {
      if (other.wayId === wayId) skip.add(index);
    });
    return (x, z) => this.atExcept(x, z, skip, true);
  }

  private atExcept(
    x: number,
    z: number,
    skip: Set<number>,
    railBridge = false,
  ): number | null {
    let required: number | null = null;
    const list = this.cells.get(`${Math.floor(x / CELL)},${Math.floor(z / CELL)}`);
    if (list) {
      for (const index of list) {
        if (skip.has(index)) continue;
        const obstacle = this.obstacles[index];
        const vx = obstacle.bx - obstacle.ax;
        const vz = obstacle.bz - obstacle.az;
        const len2 = vx * vx + vz * vz || 1;
        let t = ((x - obstacle.ax) * vx + (z - obstacle.az) * vz) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const px = obstacle.ax + vx * t;
        const pz = obstacle.az + vz * t;
        if (Math.hypot(x - px, z - pz) > obstacle.half) continue;
        const surface = this.hf.groundAt(px, pz);
        if (surface === null) continue;
        // A neighbouring track at the same level is not an underpass. Only a
        // line really below (a cutting, a lower bridge) keeps its clearance.
        if (railBridge && obstacle.kind === 'rail') {
          const here = this.hf.groundAt(x, z);
          if (here !== null && Math.abs(here - surface) < 1.5) continue;
        }
        // A river seen from above has its water level 18 cm over the ground:
        // the details layer draws it there.
        const level = surface + (obstacle.kind === 'water' ? 0.18 : 0) + obstacle.clearance;
        if (required === null || level > required) required = level;
      }
    }

    for (const water of this.waters) {
      const [minX, minZ, maxX, maxZ] = water.bbox;
      if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
      if (!pointInRing(x, z, water.ring)) continue;
      const level = water.level + WATER_CLEARANCE;
      if (required === null || level > required) required = level;
    }

    // The sea is a water surface too: a bridge over an estuary or a coastal
    // inlet must clear it, even when the sea bed is the only ground under it.
    if (this.seaMask && this.seaMask.isSea(x, z)) {
      const level = SEA_LEVEL + WATER_CLEARANCE;
      if (required === null || level > required) required = level;
    }
    return required;
  }
}

function addLine(
  out: Obstacle[],
  pts: WorldPoint[],
  half: number,
  clearance: number,
  kind: Kind,
  wayId: number,
  edgeId: number | null = null,
  nodeA: number | null = null,
  nodeB: number | null = null,
): void {
  for (let i = 0; i < pts.length - 1; i++) {
    out.push({
      ax: pts[i].x,
      az: pts[i].z,
      bx: pts[i + 1].x,
      bz: pts[i + 1].z,
      half,
      clearance,
      kind,
      wayId,
      edgeId,
      nodeA,
      nodeB,
    });
  }
}

/** Index everything a deck can pass over. Built once per region. */
export function buildUnderWorld(
  graph: RoadGraph,
  world: WorldData,
  proj: LocalProjection,
  hf: HeightField,
  land: LandCover,
  seaMask: SeaMask | null = null,
): UnderWorld {
  const obstacles: Obstacle[] = [];

  // Roads under a bridge: the bridge edges are the decks themselves, never
  // obstacles. The approaches are filtered per bridge in `forBridge`.
  for (const edge of graph.edges) {
    if (edge.bridge) continue;
    addLine(
      obstacles,
      edge.pts,
      edge.width / 2 + 0.8,
      ROAD_CLEARANCE,
      'road',
      edge.wayId,
      edge.id,
      edge.a,
      edge.b,
    );
  }

  // Railways: ballast + two rails.
  for (const way of world.railways ?? []) {
    const pts = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
    addLine(obstacles, pts, RAIL_HALF, RAIL_CLEARANCE, 'rail', way.id);
  }

  // Rivers and streams drawn as a ribbon by the details layer.
  for (const way of world.waterways) {
    if (way.tags.waterway === 'riverbank') continue;
    const pts = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
    addLine(obstacles, pts, WATER_HALF, WATER_CLEARANCE, 'water', way.id);
  }

  // Lakes and wide rivers mapped as an area: flat water at the lowest ring.
  const waters: WaterArea[] = [];
  for (const area of land.waterAreas()) {
    const heights = area.ring.map((p) => hf.groundAt(p.x, p.z));
    if (heights.some((h) => h === null)) continue;
    let level = Infinity;
    for (const h of heights) level = Math.min(level, h as number);
    waters.push({ ring: area.ring, bbox: area.bbox, level: level + 0.25 });
  }

  return new UnderWorld(hf, obstacles, waters, seaMask);
}
