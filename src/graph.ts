// Routable road graph built from real OSM ways.
//
// Ways are split into edges only where they meet another way (shared OSM node),
// so a single edge can be a long curved polyline. That keeps 3D geometry smooth
// and lets the rider roll through bends instead of straight segments.

import { angleDiffDeg, bearingXZ, GeoPoint, LocalProjection, normDeg, WorldPoint } from './geo';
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
  /** OSM `ref` of the way (D 211, N 7…), empty when untagged. */
  ref: string;
  highway: string;
  width: number;
  pts: WorldPoint[];
  cum: number[];
  length: number;
  /** OSM `bridge` tag: the edge gets a deck instead of a DEM-draped ribbon. */
  bridge: boolean;
  /** OSM `tunnel` tag: the edge goes under the hill through a bored tube. */
  tunnel: boolean;
  /**
   * OSM `incline` tag in percent, positive when the edge climbs from a to b
   * (the way's own coordinate order). Null when untagged or unreadable.
   */
  incline: number | null;
  /**
   * OSM `oneway`: 1 rides a -> b only, -1 b -> a only, 0 both ways. The
   * destination itinerary obeys it; free choice at junctions keeps all roads.
   */
  oneway: 1 | -1 | 0;
  /**
   * OSM `junction=roundabout`: the ring is one-way in the way's drawn order
   * (right-hand traffic), even when `oneway=yes` is not written.
   */
  roundabout: boolean;
}

export interface EdgePose {
  x: number;
  z: number;
  bearing: number;
}

/** A bend inside an edge is rounded over this length either side of its vertex. */
const CORNER_HANDLE = 3; // m

/**
 * A rounded corner around vertex j: a quadratic from the incoming line to the
 * outgoing one, both tangents meeting at the vertex. Position and heading are
 * continuous with the straight segments at both ends, and the curve stays
 * inside the carriageway, so a sharp OSM corner is ridden as a curve instead
 * of pivoting on the point in a single frame.
 */
function cornerPose(
  edge: GraphEdge,
  j: number,
  target: number,
): { x: number; z: number; bearing: number } | null {
  const pts = edge.pts;
  const cum = edge.cum;
  if (j <= 0 || j >= pts.length - 1) return null;
  const before = cum[j] - cum[j - 1];
  const after = cum[j + 1] - cum[j];
  const handle = Math.min(CORNER_HANDLE, before / 2, after / 2);
  if (handle < 0.6) return null;
  const along = target - cum[j];
  if (Math.abs(along) >= handle) return null;
  const a = pts[j - 1];
  const v = pts[j];
  const b = pts[j + 1];
  // Every vertex is rounded, even a two-degree wrinkle. OSM points sit a few
  // metres apart and each one used to turn the bike in a single frame: at a
  // high frame rate the rider shook on each vertex, and the bank, which reads
  // the heading rate, flicked with it. The fillet keeps the heading continuous.
  const startX = v.x + ((a.x - v.x) * handle) / before;
  const startZ = v.z + ((a.z - v.z) * handle) / before;
  const endX = v.x + ((b.x - v.x) * handle) / after;
  const endZ = v.z + ((b.z - v.z) * handle) / after;
  const u = Math.min(1, Math.max(0, (along + handle) / (2 * handle)));
  const w = 1 - u;
  const x = w * w * startX + 2 * w * u * v.x + u * u * endX;
  const z = w * w * startZ + 2 * w * u * v.z + u * u * endZ;
  const tx = 2 * w * (v.x - startX) + 2 * u * (endX - v.x);
  const tz = 2 * w * (v.z - startZ) + 2 * u * (endZ - v.z);
  if (Math.hypot(tx, tz) < 1e-6) return null;
  return { x, z, bearing: bearingXZ(tx, tz) };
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

/**
 * How far along an edge the heading at a junction is read, in metres. Short on
 * purpose: a mountain road is one long edge from one junction to the next, so a
 * share of its length lands kilometres away after the bends.
 */
const JUNCTION_LOOK = 20;

function isBridge(tags: Record<string, string>): boolean {
  const value = tags.bridge;
  return value !== undefined && value !== 'no' && value !== 'false' && value !== '0';
}

/** OSM `tunnel`: any value except `no` marks a tunnel (`yes`, `culvert`, `building_passage`...). */
export function isTunnel(tags: Record<string, string>): boolean {
  const value = tags.tunnel;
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

/**
 * OSM `oneway`: "yes", "true" or "1" ride a -> b; "-1" or "reverse" ride
 * b -> a. Anything else (missing, "no") leaves the road open both ways.
 */
export function parseOneway(tags: Record<string, string>): 1 | -1 | 0 {
  const raw = tags.oneway?.trim().toLowerCase();
  if (raw === 'yes' || raw === 'true' || raw === '1') return 1;
  if (raw === '-1' || raw === 'reverse') return -1;
  return 0;
}

/** OSM `junction=roundabout` (or `circular`): the way runs one way round the ring. */
function isRoundabout(tags: Record<string, string>): boolean {
  const value = tags.junction?.trim().toLowerCase();
  return value === 'roundabout' || value === 'circular';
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
      const roundabout = isRoundabout(way.tags);
      const parsedOneway = parseOneway(way.tags);
      // junction=roundabout implies oneway=yes in OSM: the way order is the
      // traffic direction when no oneway tag says otherwise.
      const oneway: 1 | -1 | 0 = roundabout && parsedOneway === 0 ? 1 : parsedOneway;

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
          ref: way.tags.ref ?? '',
          highway: way.tags.highway ?? 'road',
          width,
          pts,
          cum,
          length,
          bridge: isBridge(way.tags),
          tunnel: isTunnel(way.tags),
          incline: parseIncline(way.tags),
          oneway,
          roundabout,
        });
        if (!g.nodes[a].edges.includes(id)) g.nodes[a].edges.push(id);
        if (!g.nodes[b].edges.includes(id)) g.nodes[b].edges.push(id);
      }
    });

    return g;
  }

  /**
   * Rebuild the graph in place from the growing world. Every holder (the ride
   * controller, the scene, the map) keeps the same RoadGraph object, so a new
   * tile adds its roads without any layer being torn down.
   */
  rebuild(ways: RawWay[], proj: LocalProjection): void {
    const next = RoadGraph.build(ways, proj);
    this.nodes = next.nodes;
    this.edges = next.edges;
    this.nodeByKey = next.nodeByKey;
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
    let x = p0.x + (p1.x - p0.x) * f;
    let z = p0.z + (p1.z - p0.z) * f;
    let forward = bearingXZ(p1.x - p0.x, p1.z - p0.z);
    // Interior vertices only: the two ends of an edge are junctions, and their
    // exact node position is shared with the junction logic and the ribbons.
    for (const j of [i, i + 1]) {
      const corner = cornerPose(edge, j, target);
      if (corner) {
        x = corner.x;
        z = corner.z;
        forward = corner.bearing;
        break;
      }
    }
    const bearing = dir === 1 ? forward : normDeg(forward + 180);
    return { x, z, bearing };
  }

  /** Heading near one end of the edge, used for junction geometry and signs. */
  outgoingBearing(edge: GraphEdge, fromNode: number): number {
    const look = Math.min(edge.length, JUNCTION_LOOK);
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
      // A roundabout is one-way: only the arc leaving in the ring's own
      // direction is offered, never the wrong way round. Every other road
      // keeps all its directions at a junction, whatever its oneway tag.
      if (edge.roundabout && dir !== edge.oneway) continue;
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

export function labelFor(highway: string): string {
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

/** Size of a direction panel in the 3D view, in metres (the sprite scale). */
export const SIGN_PANEL_WIDTH = 5.6;
export const SIGN_PANEL_HEIGHT = 1.75;
/** Height of the first panel above the junction ground, in metres. */
export const SIGN_PANEL_HEIGHT_ABOVE = 3.1;

/** Where a direction panel stands: centre in the world, and road heading. */
export interface SignSpot {
  x: number;
  y: number;
  z: number;
  /** Unit direction of the road leaving the junction. */
  ux: number;
  uz: number;
}

/**
 * Where the direction panels of a junction stand: beside the road each one
 * announces, at the kerb on the right of that road as the rider leaves the
 * junction, fully off the blacktop, a few metres in from the junction mouth.
 * A panel hung on the road axis hid the lane and the road behind it; each
 * panel now sits on its own side, like a real direction sign.
 */
export function directionSignSpots(
  graph: RoadGraph,
  options: DirectionOption[],
  nodeX: number,
  nodeZ: number,
  groundY: number,
): SignSpot[] {
  const spots: SignSpot[] = [];
  options.slice(0, 4).forEach((option, index) => {
    const edge = graph.edge(option.edgeId);
    let x = nodeX;
    let z = nodeZ;
    let bearing = option.bearing;
    let half = 2.75;
    if (edge) {
      // Along the road actually taken: a bend just after the junction would
      // leave a panel placed on the bare bearing standing off the road.
      const along = Math.min(10 + index * 1.6, Math.max(0.5, edge.length * 0.7));
      const pose = graph.pose(edge, along, option.dir);
      x = pose.x;
      z = pose.z;
      bearing = pose.bearing;
      half = edge.width / 2;
    }
    const rad = (bearing * Math.PI) / 180;
    const ux = Math.sin(rad);
    const uz = -Math.cos(rad);
    // Right-hand kerb of the outgoing road: right(d) = (-dz, dx).
    const off = half + ROAD_EDGE + SIGN_PANEL_WIDTH / 2 + 0.35;
    spots.push({
      x: x - uz * off,
      y: groundY + SIGN_PANEL_HEIGHT_ABOVE + index * 0.35,
      z: z + ux * off,
      ux,
      uz,
    });
  });
  return spots;
}
