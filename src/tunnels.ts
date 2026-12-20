// Road tunnels: a way tagged `tunnel=*` goes under the hill instead of
// climbing over it. The DEM knows nothing about the bore: the floor is a
// straight span between the ground at the two portals, the terrain keeps the
// hill above, and a tube drawn around the floor gives the rider walls and a
// ceiling to ride through.
//
// Pure geometry and maths on purpose: the headless test checks it without
// Three.js or a browser.

import { WorldPoint } from './geo';
import { GraphEdge, RoadGraph } from './graph';
import { resamplePolyline } from './polyline';

/** Walkway and kerb inside the tube, each side of the carriageway. */
export const TUNNEL_SIDE = 1.0;
/** Clear height under the ceiling, in metres. */
export const TUNNEL_HEIGHT = 5.0;
/** Thickness of the tube walls, outside the inner face. */
export const TUNNEL_WALL = 0.5;
/** Depth at which the inside is fully dark, in metres from the nearest portal. */
export const TUNNEL_DARK_RAMP = 9;
/** Shortest tunnel that gets a bore: shorter passages stay a simple cut. */
const TUNNEL_MIN_LENGTH = 6;

export interface TunnelSpan {
  edgeId: number;
  /** Centreline of the bore, from the a end to the b end. */
  pts: WorldPoint[];
  cum: number[];
  length: number;
  /** Floor level at each point of `pts`. */
  ys: number[];
  /** Half width of the inside of the tube: carriageway + walkway. */
  halfWidth: number;
  /** True when the tunnel opens to the sky at each end. */
  portalA: boolean;
  portalB: boolean;
}

/** Closest point of a bore to a world position. */
export interface TunnelPoint {
  /** Distance from the centreline, in metres. */
  lateral: number;
  /** Arc length of the closest point, from the a end. */
  s: number;
  y: number;
  tx: number;
  tz: number;
}

/**
 * Which ends of a tunnel edge open to the sky: an end with no other tunnel
 * edge continuing past it is a portal, the other is a joint inside the bore.
 */
export function tunnelPortals(graph: RoadGraph, edge: GraphEdge): { a: boolean; b: boolean } {
  const open = (nodeId: number): boolean =>
    !graph.nodes[nodeId].edges.some((id) => id !== edge.id && graph.edges[id].tunnel);
  return { a: open(edge.a), b: open(edge.b) };
}

/**
 * Bore of a tunnel edge: a straight floor between the ground at both ends,
 * like a bridge deck. The DEM keeps the hill over it, so the rider passes
 * under the summit instead of climbing it.
 */
export function tunnelSpanFor(
  edge: GraphEdge,
  groundAt: (x: number, z: number) => number | null,
  portalA = true,
  portalB = true,
  side = TUNNEL_SIDE,
): TunnelSpan | null {
  if (edge.pts.length < 2) return null;
  const first = edge.pts[0];
  const last = edge.pts[edge.pts.length - 1];
  const y0 = groundAt(first.x, first.z);
  const y1 = groundAt(last.x, last.z);
  if (y0 === null || y1 === null) return null;

  const pts = resamplePolyline(edge.pts, 3);
  if (pts.length < 2) return null;
  // Keep the exact joints: the portal frame stands on them and must meet the
  // approach road without a gap.
  if (Math.hypot(pts[0].x - first.x, pts[0].z - first.z) > 1e-6) pts.unshift({ ...first });
  const tail = pts[pts.length - 1];
  if (Math.hypot(tail.x - last.x, tail.z - last.z) > 1e-6) pts.push({ ...last });

  const cum: number[] = [0];
  let length = 0;
  for (let i = 1; i < pts.length; i++) {
    length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    cum.push(length);
  }
  if (length < TUNNEL_MIN_LENGTH) return null;

  const ys = cum.map((s) => y0 + ((y1 - y0) * s) / length);
  return {
    edgeId: edge.id,
    pts,
    cum,
    length,
    ys,
    halfWidth: edge.width / 2 + side,
    portalA,
    portalB,
  };
}

/** Closest point of a bore, or null when the point is off its carriageway. */
export function tunnelPointAt(
  span: TunnelSpan,
  x: number,
  z: number,
  margin = 0,
): TunnelPoint | null {
  const limit = span.halfWidth + margin;
  const pts = span.pts;
  let best = Infinity;
  let bestI = 0;
  let bestT = 0;
  let bestLen = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const vx = b.x - a.x;
    const vz = b.z - a.z;
    const len2 = vx * vx + vz * vz;
    if (len2 < 1e-6) continue;
    let t = ((x - a.x) * vx + (z - a.z) * vz) / len2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = a.x + vx * t;
    const pz = a.z + vz * t;
    const d2 = (x - px) * (x - px) + (z - pz) * (z - pz);
    if (d2 < best) {
      best = d2;
      bestI = i;
      bestT = t;
      bestLen = Math.sqrt(len2);
    }
  }
  if (best > limit * limit) return null;
  const a = pts[bestI];
  const b = pts[bestI + 1];
  const y = span.ys[bestI] + (span.ys[bestI + 1] - span.ys[bestI]) * bestT;
  const s = span.cum[bestI] + (span.cum[bestI + 1] - span.cum[bestI]) * bestT;
  return {
    lateral: Math.sqrt(best),
    s,
    y,
    tx: (b.x - a.x) / (bestLen || 1),
    tz: (b.z - a.z) / (bestLen || 1),
  };
}

function smoothstep(t: number): number {
  const k = Math.max(0, Math.min(1, t));
  return k * k * (3 - 2 * k);
}

/**
 * How much a world point is in the dark: 0 outside every bore, ramping up to
 * 1 within `ramp` metres of an open portal. A short tunnel never gets fully
 * dark, because a portal is always in sight.
 */
export function tunnelDarknessOf(
  spans: readonly TunnelSpan[],
  x: number,
  z: number,
  ramp = TUNNEL_DARK_RAMP,
): number {
  let amount = 0;
  for (const span of spans) {
    const hit = tunnelPointAt(span, x, z, 0.5);
    if (!hit) continue;
    let depth = Infinity;
    if (span.portalA) depth = Math.min(depth, hit.s);
    if (span.portalB) depth = Math.min(depth, span.length - hit.s);
    if (!Number.isFinite(depth)) continue;
    const k = smoothstep(depth / Math.max(0.1, ramp));
    if (k > amount) amount = k;
  }
  return amount;
}
