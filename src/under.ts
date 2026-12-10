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

/** Vertical clearance over a road passing under the bridge. */
const ROAD_CLEARANCE = 4.2;
/** Vertical clearance over a railway passing under the bridge. */
const RAIL_CLEARANCE = 5;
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

/** The roads, rails and rivers that a deck must stay above. */
export class UnderWorld {
  private cells = new Map<string, number[]>();

  constructor(
    private hf: HeightField,
    private obstacles: Obstacle[],
    private waters: WaterArea[],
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

  /** Clearance for a railway bridge: its own line is not an obstacle. */
  forRail(wayId: number): (x: number, z: number) => number | null {
    const skip = new Set<number>();
    this.obstacles.forEach((other, index) => {
      if (other.wayId === wayId) skip.add(index);
    });
    if (skip.size === 0) return (x, z) => this.at(x, z);
    return (x, z) => this.atExcept(x, z, skip);
  }

  private atExcept(x: number, z: number, skip: Set<number>): number | null {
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

  return new UnderWorld(hf, obstacles, waters);
}
