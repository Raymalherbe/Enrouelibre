// Priority signs read from the painted road markings at the junctions.
//
// The aerial photo shows each approach's road marking just before a junction:
// a STOP line (one solid white bar across the lane) or a give-way line (a row
// of white blocks). A junction with such a line gets the matching sign on its
// approach; the other road's approaches get the priority diamond. Pure pixels
// and graph maths: no Three.js, no network; the headless test paints a
// crossroads by hand.

import { GraphEdge, RoadGraph, ROAD_EDGE } from './graph';
import type { SignKind } from './streetfurniture';

/** Pixels of the photo square, north-west corner at (x0, z0), `span` metres wide. */
export interface PaintPixels {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}

/** One sign read on the markings: world metres, face normal toward its traffic. */
export interface MarkingSign {
  kind: SignKind;
  x: number;
  z: number;
  /** Unit normal of the sign face, toward the traffic that reads it. */
  nx: number;
  nz: number;
  nodeId: number;
  edgeId: number;
}

/** White paint: bright and neutral, never a sunlit lawn or a slate roof. */
const WHITE_LUM = 140;
const WHITE_CHROMA = 40;
/** Sampling steps of one approach, in metres. */
const STEP_U = 0.25;
const STEP_V = 0.2;
/** Part of the approach scanned, measured from the junction centre, in metres. */
const U_MIN = 2.6;
const U_MAX = 14.5;
/** A solid bar fills nearly the whole approach lane. */
const STOP_FRAC = 0.78;
/** A give-way line is a row of blocks: about half the lane, in several runs. */
const GIVE_MIN = 0.22;
const GIVE_MAX = 0.74;
/** A crossing or a painted arrow keeps its white over several metres. */
const THIN_FRAC = 0.36;
const THIN_CHECK = 1.2;
/** Roads that never carry a priority diamond of their own. */
const MINOR_HIGHWAYS = new Set([
  'track',
  'path',
  'cycleway',
  'footway',
  'bridleway',
  'steps',
  'pedestrian',
  'service',
  'construction',
]);

interface RowScan {
  u: number;
  /** Share of the approach lane painted white at this row. */
  frac: number;
  /** Number of separate white runs across the lane. */
  clusters: number;
}

/** True when the pixel at (ix, iz) is white road paint. */
function paintAt(pixels: PaintPixels, ix: number, iz: number): boolean {
  const w = pixels.width;
  const h = pixels.height;
  const x = ix < 0 ? 0 : ix >= w ? w - 1 : ix;
  const z = iz < 0 ? 0 : iz >= h ? h - 1 : iz;
  const k = (z * w + x) * 4;
  const r = pixels.data[k];
  const g = pixels.data[k + 1];
  const b = pixels.data[k + 2];
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  if (lum < WHITE_LUM) return false;
  const max = r > g ? (r > b ? r : b) : g > b ? g : b;
  const min = r < g ? (r < b ? r : b) : g < b ? g : b;
  return max - min < WHITE_CHROMA;
}

/**
 * Scan the approach lane of one edge at a junction: the right half of the road
 * for the traffic coming toward the node (the lane that would carry a STOP or
 * give-way line). The centre line and the edge line are left out.
 */
function scanApproach(
  pixels: PaintPixels,
  x0: number,
  z0: number,
  span: number,
  graph: RoadGraph,
  edge: GraphEdge,
  nodeId: number,
): RowScan[] {
  const dir: 1 | -1 = edge.a === nodeId ? 1 : -1;
  const half = edge.width / 2;
  const v0 = 0.25;
  const v1 = half - 0.35;
  if (v1 <= v0 + 0.4) return [];
  const uMax = Math.min(U_MAX, edge.length - 0.5);
  if (uMax < U_MIN + 1) return [];
  const nv = Math.max(3, Math.round((v1 - v0) / STEP_V) + 1);
  const rows: RowScan[] = [];
  for (let u = U_MIN; u <= uMax + 1e-6; u += STEP_U) {
    const pose = graph.pose(edge, u, dir);
    const rad = (pose.bearing * Math.PI) / 180;
    // Outward tangent from the node; the traffic approaches along -t.
    const tx = Math.sin(rad);
    const tz = -Math.cos(rad);
    // Right of the approaching traffic (in an x east, z south frame).
    const rx = tz;
    const rz = -tx;
    const bits: boolean[] = [];
    let white = 0;
    for (let j = 0; j < nv; j++) {
      const v = v0 + (j / (nv - 1)) * (v1 - v0);
      const px = pose.x + rx * v;
      const pz = pose.z + rz * v;
      let painted = false;
      if (px >= x0 && px < x0 + span && pz >= z0 && pz < z0 + span) {
        const ix = Math.floor(((px - x0) / span) * pixels.width);
        const iz = Math.floor(((pz - z0) / span) * pixels.height);
        painted = paintAt(pixels, ix, iz);
      }
      bits.push(painted);
      if (painted) white++;
    }
    let clusters = 0;
    let run = 0;
    for (let j = 0; j <= nv; j++) {
      if (j < nv && bits[j]) {
        run++;
        continue;
      }
      if (run > 0) clusters++;
      run = 0;
    }
    rows.push({ u, frac: white / nv, clusters });
  }
  return rows;
}

/** Stop line, give-way line, or no line on one approach. */
function classifyApproach(rows: RowScan[]): { kind: 'stop' | 'give_way'; u: number } | null {
  if (rows.length === 0) return null;
  const near = (u: number): RowScan | null => {
    let best: RowScan | null = null;
    let gap = STEP_U * 0.6;
    for (const row of rows) {
      const d = Math.abs(row.u - u);
      if (d <= gap) {
        gap = d;
        best = row;
      }
    }
    return best;
  };
  // A line is painted over one narrow band of u only: a zebra crossing or a
  // long painted arrow keeps its white over several metres along the road.
  const quiet = (u: number): boolean => {
    for (const d of [-THIN_CHECK, THIN_CHECK]) {
      const row = near(u + d);
      if (row && row.frac > THIN_FRAC) return false;
    }
    return true;
  };
  let give: { u: number } | null = null;
  for (const row of rows) {
    if (row.frac >= STOP_FRAC && row.clusters <= 2 && quiet(row.u)) {
      return { kind: 'stop', u: row.u };
    }
    if (
      give === null &&
      row.frac >= GIVE_MIN &&
      row.frac <= GIVE_MAX &&
      row.clusters >= 3 &&
      quiet(row.u)
    ) {
      give = { u: row.u };
    }
  }
  return give ? { kind: 'give_way', u: give.u } : null;
}

/** True when no other road of the junction runs through the sign's spot. */
function spotFree(graph: RoadGraph, nodeId: number, edgeId: number, x: number, z: number): boolean {
  const node = graph.node(nodeId);
  for (const otherId of node.edges) {
    if (otherId === edgeId) continue;
    const other = graph.edge(otherId);
    const dir: 1 | -1 = other.a === nodeId ? 1 : -1;
    const reach = Math.min(other.length, 22);
    for (let s = 0; s <= reach; s += 1.5) {
      const p = graph.pose(other, s, dir);
      if (Math.hypot(p.x - x, p.z - z) < other.width / 2 + 0.5) return false;
    }
  }
  return true;
}

/**
 * Read the priority signs of the junctions inside `radius` around (centerX,
 * centerZ) on one photo square. Empty when the photo shows no marked approach.
 */
export function detectMarkingSigns(
  pixels: PaintPixels,
  x0: number,
  z0: number,
  span: number,
  graph: RoadGraph,
  centerX: number,
  centerZ: number,
  radius: number,
): MarkingSign[] {
  const signs: MarkingSign[] = [];
  if (
    pixels.width < 8 ||
    pixels.height < 8 ||
    span <= 0 ||
    pixels.data.length < pixels.width * pixels.height * 4
  ) {
    return signs;
  }
  const half = span / 2;
  for (const node of graph.nodes) {
    if (node.edges.length < 3) continue;
    if (Math.hypot(node.x - centerX, node.z - centerZ) > radius) continue;
    if (node.edges.some((id) => graph.edge(id).roundabout)) continue;
    const kinds = node.edges.map((id) => {
      const edge = graph.edge(id);
      if (edge.length < U_MIN + 1.5) return null;
      return classifyApproach(scanApproach(pixels, x0, z0, span, graph, edge, node.id));
    });
    const markedWays = new Set<number>();
    node.edges.forEach((id, i) => {
      if (kinds[i]) markedWays.add(graph.edge(id).wayId);
    });
    if (markedWays.size === 0) continue;
    node.edges.forEach((id, i) => {
      const edge = graph.edge(id);
      const found = kinds[i];
      const dir: 1 | -1 = edge.a === node.id ? 1 : -1;
      let kind: SignKind;
      let u: number;
      if (found) {
        kind = found.kind;
        // The sign stands before the line, on the side of the approaching traffic.
        u = found.u + (found.kind === 'stop' ? 0.8 : 1.0);
      } else {
        // The other direction of a stopped road gets nothing; the crossing
        // road, unmarked, is on the priority road.
        if (markedWays.has(edge.wayId)) return;
        if (MINOR_HIGHWAYS.has(edge.highway)) return;
        if (edge.length < 5) return;
        kind = 'priority';
        u = Math.min(7, edge.length - 0.5);
      }
      if (u > edge.length - 0.3) return;
      const pose = graph.pose(edge, u, dir);
      const rad = (pose.bearing * Math.PI) / 180;
      const tx = Math.sin(rad);
      const tz = -Math.cos(rad);
      const rx = tz;
      const rz = -tx;
      const off = edge.width / 2 + ROAD_EDGE + 0.65;
      // The right kerb first, then the left one: at a T-junction the right
      // kerb can be the crossing road itself.
      for (const side of [1, -1]) {
        const sx = pose.x + rx * off * side;
        const sz = pose.z + rz * off * side;
        if (Math.abs(sx - centerX) > half - 1 || Math.abs(sz - centerZ) > half - 1) continue;
        if (!spotFree(graph, node.id, id, sx, sz)) continue;
        signs.push({ kind, x: sx, z: sz, nx: tx, nz: tz, nodeId: node.id, edgeId: id });
        break;
      }
    });
  }
  return signs;
}
