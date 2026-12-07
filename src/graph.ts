// Routable road graph built from real OSM ways.
//
// Ways are split into edges only where they meet another way (shared OSM node),
// so a single edge can be a long curved polyline. That keeps 3D geometry smooth
// and lets the rider roll through bends instead of straight segments.

import { angleDiffDeg, bearingXZ, GeoPoint, LocalProjection, WorldPoint } from './geo';
import { RawWay } from './osm';

export interface GraphNode {
  id: number;
  geo: GeoPoint;
  x: number;
  z: number;
  edges: number[];
}

export interface GraphEdge {
  id: number;
  a: number;
  b: number;
  wayId: number;
  name: string;
  highway: string;
  width: number;
  pts: WorldPoint[];
  cum: number[];
  length: number;
  /** OSM `bridge` tag: the edge gets a deck instead of a DEM-draped ribbon. */
  bridge: boolean;
  /**
   * OSM `incline` tag in percent, positive when the edge climbs from a to b
   * (the way's own coordinate order). Null when untagged or unreadable.
   */
  incline: number | null;
}

export interface EdgePose {
  x: number;
  z: number;
  bearing: number;
}

export interface DirectionOption {
  edgeId: number;
  /** +1 = travel a->b, -1 = travel b->a */
  dir: 1 | -1;
  bearing: number;
  /** Signed bearing change versus the incoming heading, degrees. */
  delta: number;
  name: string;
  highway: string;
  width: number;
}

/**
 * Blacktop painted beyond the nominal half width: the kerb strip of the road
 * shelf (`pushShelves`). Anything standing beside the road must clear this
 * edge, not the nominal width, or its volume ends up on the asphalt.
 */
export const ROAD_EDGE = 0.3;

const ROAD_WIDTH: Record<string, number> = {
  motorway: 11,
  motorway_link: 7,
  trunk: 9,
  trunk_link: 6,
  primary: 8,
  primary_link: 5.5,
  secondary: 7,
  secondary_link: 5,
  tertiary: 6,
  tertiary_link: 4.5,
  residential: 5.6,
  living_street: 5,
  unclassified: 5.2,
  road: 5,
  service: 4,
  track: 3,
  cycleway: 3,
  path: 2.4,
  bridleway: 2.4,
};

/** Carriageway width of an OSM road way, from `width` or the highway class. */
export function roadWidth(tags: Record<string, string>): number {
  const tagged = Number.parseFloat(tags.width ?? '');
  if (Number.isFinite(tagged) && tagged > 1 && tagged < 40) return tagged;
  return ROAD_WIDTH[tags.highway] ?? 5;
}

const coordKey = (geo: GeoPoint) => `${geo.lat.toFixed(7)},${geo.lon.toFixed(7)}`;

function isBridge(tags: Record<string, string>): boolean {
  const value = tags.bridge;
  return value !== undefined && value !== 'no' && value !== 'false' && value !== '0';
}

/**
 * OSM `incline`: "12%", "-10 %", "8" or the unhelpful "up"/"down". Only an
 * explicit percentage can stand in for a road profile: "up" says which way the
 * road climbs, not how steep it is. Absurd values are rejected as typos.
 */
export function parseIncline(tags: Record<string, string>): number | null {
  const raw = tags.incline?.trim();
  if (!raw) return null;
  const match = /^([+-]?\d+(?:[.,]\d+)?)\s*%?$/.exec(raw);
  if (!match) return null;
  const value = Number.parseFloat(match[1].replace(',', '.'));
  if (!Number.isFinite(value) || Math.abs(value) > 40) return null;
  return value;
}

export class RoadGraph {
  nodes: GraphNode[] = [];
  edges: GraphEdge[] = [];
  private nodeByKey = new Map<string, number>();

  static build(ways: RawWay[], proj: LocalProjection): RoadGraph {
    const g = new RoadGraph();

    // 1. Count how many ways use each coordinate: >= 2 means a real junction.
    const wayKeys: string[][] = ways.map((w) => w.coords.map(coordKey));
    const counts = new Map<string, number>();
    for (const keys of wayKeys) {
      for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
    }

    const nodeAt = (geo: GeoPoint): number => {
      const key = coordKey(geo);
      let id = g.nodeByKey.get(key);
      if (id === undefined) {
        const w = proj.toWorld(geo.lon, geo.lat);
        id = g.nodes.length;
        g.nodes.push({ id, geo, x: w.x, z: w.z, edges: [] });
        g.nodeByKey.set(key, id);
      }
      return id;
    };

    // 2. Split each way at junctions and build edges.
    ways.forEach((way, wi) => {
      const coords = way.coords;
      const keys = wayKeys[wi];
      if (coords.length < 2) return;

      const splitIdx: number[] = [0];
      for (let i = 1; i < coords.length - 1; i++) {
        if ((counts.get(keys[i]) ?? 0) >= 2) splitIdx.push(i);
      }
      splitIdx.push(coords.length - 1);

      const width = roadWidth(way.tags);
      const name = way.tags.name ?? way.tags.ref ?? labelFor(way.tags.highway ?? 'route');

      for (let s = 0; s < splitIdx.length - 1; s++) {
        const i0 = splitIdx[s];
        const i1 = splitIdx[s + 1];
        if (i1 <= i0) continue;
        const slice = coords.slice(i0, i1 + 1);
        const pts: WorldPoint[] = slice.map((c) => proj.toWorld(c.lon, c.lat));

        let length = 0;
        const cum: number[] = [0];
        for (let i = 1; i < pts.length; i++) {
          length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
          cum.push(length);
        }
        if (length < 0.6) continue;

        const a = nodeAt(slice[0]);
        const b = nodeAt(slice[slice.length - 1]);
        const id = g.edges.length;
        g.edges.push({
          id,
          a,
          b,
          wayId: way.id,
          name,
          highway: way.tags.highway ?? 'road',
          width,
          pts,
          cum,
          length,
          bridge: isBridge(way.tags),
          incline: parseIncline(way.tags),
        });
        if (!g.nodes[a].edges.includes(id)) g.nodes[a].edges.push(id);
        if (!g.nodes[b].edges.includes(id)) g.nodes[b].edges.push(id);
      }
    });

    return g;
  }

  edge(id: number): GraphEdge {
    return this.edges[id];
  }

  node(id: number): GraphNode {
    return this.nodes[id];
  }

  /** Position + tangent heading at arc length s, travelling in direction dir. */
  pose(edge: GraphEdge, s: number, dir: 1 | -1): EdgePose {
    const t = dir === 1 ? s : edge.length - s;
    const target = Math.max(0, Math.min(edge.length, t));
    const pts = edge.pts;
    let i = 0;
    while (i < pts.length - 2 && edge.cum[i + 1] < target) i++;
    const t0 = edge.cum[i];
    const t1 = edge.cum[i + 1];
    const f = t1 > t0 ? (target - t0) / (t1 - t0) : 0;
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const x = p0.x + (p1.x - p0.x) * f;
    const z = p0.z + (p1.z - p0.z) * f;
    const bearing =
      dir === 1 ? bearingXZ(p1.x - p0.x, p1.z - p0.z) : bearingXZ(p0.x - p1.x, p0.z - p1.z);
    return { x, z, bearing };
  }

  /** Heading near one end of the edge, used for junction geometry. */
  private outgoingBearing(edge: GraphEdge, fromNode: number): number {
    const look = Math.min(edge.length, Math.max(8, edge.length * 0.35));
    const dir: 1 | -1 = fromNode === edge.a ? 1 : -1;
    const far = this.pose(edge, look, dir);
    const start = fromNode === edge.a ? edge.pts[0] : edge.pts[edge.pts.length - 1];
    return bearingXZ(far.x - start.x, far.z - start.z);
  }

  /**
   * Rideable directions at a junction, ordered from straightest to sharpest.
   * The first entry is the "keep going straight" default.
   */
  optionsAt(nodeId: number, fromEdge: number, incomingBearing: number): DirectionOption[] {
    const node = this.nodes[nodeId];
    const options: DirectionOption[] = [];
    for (const edgeId of node.edges) {
      if (edgeId === fromEdge) continue;
      const edge = this.edges[edgeId];
      if (edge.length < 0.6) continue;
      const dir: 1 | -1 = edge.a === nodeId ? 1 : -1;
      const bearing = this.outgoingBearing(edge, nodeId);
      options.push({
        edgeId,
        dir,
        bearing,
        delta: angleDiffDeg(bearing, incomingBearing),
        name: edge.name,
        highway: edge.highway,
        width: edge.width,
      });
    }
    options.sort((p, q) => Math.abs(p.delta) - Math.abs(q.delta));
    // Sharp turns stay available; only near-U-turns are hidden — and even then
    // only when another direction exists (dead ends keep their U-turn).
    const sane = options.filter((o) => Math.abs(o.delta) <= 120);
    return sane.length > 0 ? sane : options;
  }

  /** Closest point on the network to a world position. */
  nearest(target: WorldPoint): { edgeId: number; s: number; dist: number; pose: EdgePose } | null {
    let best: { edgeId: number; s: number; dist: number; pose: EdgePose } | null = null;
    for (const edge of this.edges) {
      const pts = edge.pts;
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i];
        const p1 = pts[i + 1];
        const vx = p1.x - p0.x;
        const vz = p1.z - p0.z;
        const len2 = vx * vx + vz * vz;
        if (len2 < 1e-6) continue;
        let t = ((target.x - p0.x) * vx + (target.z - p0.z) * vz) / len2;
        t = Math.max(0, Math.min(1, t));
        const px = p0.x + vx * t;
        const pz = p0.z + vz * t;
        const dist = Math.hypot(target.x - px, target.z - pz);
        if (!best || dist < best.dist) {
          best = {
            edgeId: edge.id,
            s: edge.cum[i] + t * Math.sqrt(len2),
            dist,
            pose: { x: px, z: pz, bearing: bearingXZ(vx, vz) },
          };
        }
      }
    }
    return best;
  }

  /**
   * Where the rider stands once the world was rebuilt around it: the nearest
   * edge, with the arc length measured from the end it travels from and the
   * direction that keeps its heading.
   *
   * The heading is what stopped the unexplained U-turns: resuming every edge
   * a->b turned the rider around whenever it was travelling b->a, which the
   * region reload does silently every few hundred metres.
   */
  resumeOnNearest(
    target: WorldPoint,
    heading: number,
  ): { edgeId: number; s: number; dir: 1 | -1 } | null {
    const near = this.nearest(target);
    if (!near) return null;
    const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, heading)) < 90 ? 1 : -1;
    // `s` is an arc length from the end the rider starts at, so it flips with
    // the direction while `nearest` always measures from the a end.
    const s = dir === 1 ? near.s : this.edges[near.edgeId].length - near.s;
    return { edgeId: near.edgeId, s, dir };
  }

  junctionNodes(): GraphNode[] {
    return this.nodes.filter((n) => n.edges.length >= 3);
  }

  get totalLength(): number {
    let total = 0;
    for (const e of this.edges) total += e.length;
    return total;
  }
}

function labelFor(highway: string): string {
  const labels: Record<string, string> = {
    primary: 'Route principale',
    secondary: 'Route secondaire',
    tertiary: 'Route locale',
    residential: 'Rue',
    unclassified: 'Route',
    service: 'Voie de service',
    track: 'Chemin',
    cycleway: 'Piste cyclable',
    path: 'Sentier',
    trunk: 'Route nationale',
    living_street: 'Rue résidentielle',
  };
  return labels[highway] ?? 'Route';
}
