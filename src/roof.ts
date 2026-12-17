// Roofs of the houses of the lane.
//
// A rectangular house carries a gable: two planes rising from the long walls to
// a ridge that joins the middle of the two short walls. The first version read
// the ring's first edge to place that ridge, so a footprint whose ring started
// on a long wall got its roof built across the short axis: planes crossed the
// house diagonally and the gable ends stood over the eaves. The ridge now comes
// from the pair of short edges, whatever vertex the ring starts at.
//
// Anything else used to get one hipped roof stretched over the bounding box of
// its footprint. Over an L-shaped house that roof bridged the inner corner (the
// notch had a roof but no walls under it), and over the U-shaped rows of the
// village its roof planes crossed each other. The footprint is now cut at its
// inward corners into simple pieces, and each piece gets its own hipped pans;
// where a piece is too irregular for planar pans it gets a pyramid of four
// sloping faces instead. Either way the roof follows the plan and its faces do
// not cross.
//
// Pure geometry, no Three.js: the headless test builds the same roofs and
// checks their plan coverage and their intersections.

import { WorldPoint } from './geo';

export interface RoofVertex {
  x: number;
  z: number;
  /** Height above the top of the walls, in metres. */
  h: number;
}

export interface RoofFace {
  /** Three or four corners, counter-clockwise seen from above. */
  corners: RoofVertex[];
  /** A gable end in plaster rather than a roof plane. */
  wall: boolean;
}

export interface RoofRidge {
  m0: WorldPoint;
  m1: WorldPoint;
  /** Height of the ridge above the wall top. */
  rise: number;
}

export interface RoofPlan {
  faces: RoofFace[];
  /** Ridges of the roof, the longest one carrying the chimney. */
  ridges: RoofRidge[];
}

/** Steepness of a roof for a footprint's short side, in metres. */
export function roofRise(span: number): number {
  return Math.min(3.4, Math.max(1.4, span * 0.34));
}

/**
 * Gable roof over a quadrilateral: the ridge joins the middle of the two short
 * walls (the gable ends), the roof planes rise from the two long walls. Works
 * for any starting vertex of the ring, which the old code did not.
 */
/**
 * Indices of the two walls that carry the gable ends of a quadrilateral roof:
 * the shorter pair of opposite walls. Empty for any other footprint, whose
 * hipped roof has no gable end.
 */
export function gableEnds(ring: WorldPoint[]): number[] {
  if (ring.length !== 4) return [];
  const length = ring.map((p, i) => {
    const q = ring[(i + 1) % 4];
    return Math.hypot(q.x - p.x, q.z - p.z);
  });
  // The ridge joins the midpoints of the shorter pair of opposite walls.
  return length[0] + length[2] <= length[1] + length[3] ? [0, 2] : [1, 3];
}

export function gablePlan(ring: WorldPoint[]): RoofPlan {
  const length = ring.map((p, i) => {
    const q = ring[(i + 1) % 4];
    return Math.hypot(q.x - p.x, q.z - p.z);
  });
  const mid = ring.map((p, i) => {
    const q = ring[(i + 1) % 4];
    return { x: (p.x + q.x) / 2, z: (p.z + q.z) / 2 };
  });
  const ends = gableEnds(ring);
  const rise = roofRise(Math.min(...length));
  const faces: RoofFace[] = [];

  for (let e = 0; e < 4; e++) {
    if (ends.includes(e)) continue;
    const next = (e + 1) % 4;
    const before = (e + 3) % 4;
    faces.push({
      corners: [
        { x: ring[e].x, z: ring[e].z, h: 0 },
        { x: ring[next].x, z: ring[next].z, h: 0 },
        { x: mid[next].x, z: mid[next].z, h: rise },
        { x: mid[before].x, z: mid[before].z, h: rise },
      ],
      wall: false,
    });
  }
  for (const e of ends) {
    const next = (e + 1) % 4;
    // Outward winding for a counter-clockwise ring.
    faces.push({
      corners: [
        { x: ring[next].x, z: ring[next].z, h: 0 },
        { x: ring[e].x, z: ring[e].z, h: 0 },
        { x: mid[e].x, z: mid[e].z, h: rise },
      ],
      wall: true,
    });
  }

  return {
    faces,
    ridges: [{ m0: mid[ends[0]], m1: mid[ends[1]], rise }],
  };
}

/**
 * Hipped roof over a footprint of any shape: the ring is cut at its inward
 * corners, and each piece is roofed on its own. Over an L-shaped house this
 * gives two pans meeting in the inner corner instead of one roof bridging the
 * notch; over a U-shaped row it gives one pan per wing.
 */
export function hipPlan(ring: WorldPoint[]): RoofPlan {
  const faces: RoofFace[] = [];
  const ridges: RoofRidge[] = [];
  for (const piece of roofPieces(ring)) {
    const roof = roofPiece(piece);
    faces.push(...roof.faces);
    ridges.push(roof.ridge);
  }
  return { faces, ridges };
}

/** One simple piece of a footprint: hipped pans when they stay planar, else a pyramid. */
function roofPiece(ring: WorldPoint[]): { faces: RoofFace[]; ridge: RoofRidge } {
  const ridge = obbRidge(ring);
  return hipFits(ring, ridge) ? hipPiece(ring, ridge) : pyramidPiece(ring);
}

/**
 * Ridge of a hipped roof: along the long side of the smallest rectangle that
 * contains the piece. The village lanes run at every angle, so the bounding
 * box has to be the oriented one: a world-axis box puts the ridge across a
 * rotated house and its pans then cross over the walls.
 */
function obbRidge(ring: WorldPoint[]): RoofRidge {
  let ux = 1;
  let uz = 0;
  let bestArea = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    const length = Math.hypot(q.x - p.x, q.z - p.z);
    if (length < 0.5) continue;
    const ex = (q.x - p.x) / length;
    const ez = (q.z - p.z) / length;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const r of ring) {
      const u = r.x * ex + r.z * ez;
      const v = -r.x * ez + r.z * ex;
      minU = Math.min(minU, u);
      maxU = Math.max(maxU, u);
      minV = Math.min(minV, v);
      maxV = Math.max(maxV, v);
    }
    const area = (maxU - minU) * (maxV - minV);
    if (area < bestArea - 1e-9) {
      bestArea = area;
      ux = ex;
      uz = ez;
    }
  }
  const vx = -uz;
  const vz = ux;
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const r of ring) {
    const u = r.x * ux + r.z * uz;
    const v = r.x * vx + r.z * vz;
    minU = Math.min(minU, u);
    maxU = Math.max(maxU, u);
    minV = Math.min(minV, v);
    maxV = Math.max(maxV, v);
  }
  const long = Math.max(maxU - minU, maxV - minV);
  const short = Math.min(maxU - minU, maxV - minV);
  const cu = (minU + maxU) / 2;
  const cv = (minV + maxV) / 2;
  const cx = ux * cu + vx * cv;
  const cz = uz * cu + vz * cv;
  const half = (long - short) / 2;
  const alongU = maxU - minU >= maxV - minV;
  const ax = alongU ? ux : vx;
  const az = alongU ? uz : vz;
  return {
    m0: { x: cx - ax * half, z: cz - az * half },
    m1: { x: cx + ax * half, z: cz + az * half },
    rise: roofRise(short),
  };
}

/**
 * Do the roof planes of a piece stay planar? Each eave edge rises to the ridge
 * segment; when its two ends land at different points of the ridge the face is
 * a quadrilateral, and it is only a plane if the eave runs parallel to the
 * ridge. A rectangle, a chamfered rectangle and a trapezoid whose slanted
 * sides project onto one ridge end all pass; a piece cut on the diagonal does
 * not, and gets a pyramid instead.
 */
function hipFits(ring: WorldPoint[], ridge: RoofRidge): boolean {
  const dx = ridge.m1.x - ridge.m0.x;
  const dz = ridge.m1.z - ridge.m0.z;
  const len2 = dx * dx + dz * dz;
  if (len2 < 1e-9) return true;
  const len = Math.sqrt(len2);
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    const ex = q.x - p.x;
    const ez = q.z - p.z;
    const elen = Math.hypot(ex, ez);
    if (elen < 0.05) continue;
    const tp = Math.max(0, Math.min(1, ((p.x - ridge.m0.x) * dx + (p.z - ridge.m0.z) * dz) / len2));
    const tq = Math.max(0, Math.min(1, ((q.x - ridge.m0.x) * dx + (q.z - ridge.m0.z) * dz) / len2));
    if (Math.abs(tp - tq) < 1e-9) continue;
    if (Math.abs(ex * dz - ez * dx) / (elen * len) > 0.02) return false;
  }
  return true;
}

/** Hipped pans over one piece whose eave edges are parallel to the ridge or end on it. */
function hipPiece(ring: WorldPoint[], ridge: RoofRidge): { faces: RoofFace[]; ridge: RoofRidge } {
  const { m0, m1, rise } = ridge;
  const dx = m1.x - m0.x;
  const dz = m1.z - m0.z;
  const len2 = dx * dx + dz * dz;
  const project = (p: WorldPoint): number => {
    if (len2 < 1e-9) return 0;
    return Math.max(0, Math.min(1, ((p.x - m0.x) * dx + (p.z - m0.z) * dz) / len2));
  };
  const ridgeAt = (t: number): RoofVertex => ({ x: m0.x + dx * t, z: m0.z + dz * t, h: rise });

  const faces: RoofFace[] = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    if (Math.hypot(q.x - p.x, q.z - p.z) < 0.05) continue;
    const tp = project(p);
    const tq = project(q);
    const a: RoofVertex = { x: p.x, z: p.z, h: 0 };
    const b: RoofVertex = { x: q.x, z: q.z, h: 0 };
    if (Math.abs(tp - tq) < 1e-9) {
      faces.push({ corners: [a, b, ridgeAt(tp)], wall: false });
    } else {
      faces.push({ corners: [a, b, ridgeAt(tq), ridgeAt(tp)], wall: false });
    }
  }
  return { faces, ridge };
}

/** Four-pan roof over a piece too irregular for planar pans: one apex, flat triangles. */
function pyramidPiece(ring: WorldPoint[]): { faces: RoofFace[]; ridge: RoofRidge } {
  let area = 0;
  let cx = 0;
  let cz = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    const cross = p.x * q.z - q.x * p.z;
    area += cross;
    cx += (p.x + q.x) * cross;
    cz += (p.z + q.z) * cross;
  }
  const apex = area > 1e-6
    ? { x: cx / (3 * area), z: cz / (3 * area) }
    : { x: ring.reduce((s, p) => s + p.x, 0) / ring.length, z: ring.reduce((s, p) => s + p.z, 0) / ring.length };

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of ring) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minZ = Math.min(minZ, p.z);
    maxZ = Math.max(maxZ, p.z);
  }
  const rise = roofRise(Math.min(maxX - minX, maxZ - minZ));
  const faces: RoofFace[] = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    if (Math.hypot(q.x - p.x, q.z - p.z) < 0.05) continue;
    faces.push({
      corners: [
        { x: p.x, z: p.z, h: 0 },
        { x: q.x, z: q.z, h: 0 },
        { x: apex.x, z: apex.z, h: rise },
      ],
      wall: false,
    });
  }
  return { faces, ridge: { m0: apex, m1: apex, rise } };
}

// ---------------------------------------------------------------------------
// Cutting a footprint at its inward corners
// ---------------------------------------------------------------------------

function cross(a: WorldPoint, b: WorldPoint, c: WorldPoint): number {
  return (b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z);
}

/** Index of the first inward (reflex) corner of a counter-clockwise ring. */
function reflexIndex(ring: WorldPoint[]): number {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[(i + n - 1) % n];
    const b = ring[i];
    const c = ring[(i + 1) % n];
    const e1 = Math.hypot(b.x - a.x, b.z - a.z);
    const e2 = Math.hypot(c.x - b.x, c.z - b.z);
    if (e1 < 1e-6 || e2 < 1e-6) continue;
    // A right-angled inward corner turns far more than this; the tolerance
    // ignores the nearly collinear points OSM leaves along a façade.
    if (cross(a, b, c) < -0.03 * e1 * e2) return i;
  }
  return -1;
}

interface Cut {
  /** Index of the boundary edge the cut lands on. */
  edge: number;
  point: WorldPoint;
  /** False when the cut lands exactly on a vertex. */
  midEdge: boolean;
}

/** Cast the cut direction from a reflex corner to the boundary, nearest hit. */
function castCut(ring: WorldPoint[], from: WorldPoint, dx: number, dz: number): Cut | null {
  const n = ring.length;
  let best: Cut | null = null;
  let bestT = Infinity;
  for (let k = 0; k < n; k++) {
    const p = ring[k];
    const q = ring[(k + 1) % n];
    const ex = q.x - p.x;
    const ez = q.z - p.z;
    if (Math.hypot(ex, ez) < 1e-6) continue;
    const wx = p.x - from.x;
    const wz = p.z - from.z;
    const denom = dx * ez - dz * ex;
    if (Math.abs(denom) < 1e-9) continue;
    const t = (wx * ez - wz * ex) / denom;
    const s = (wx * dz - wz * dx) / denom;
    if (t < 0.3 || t >= bestT) continue;
    if (s < -1e-6 || s > 1 + 1e-6) continue;
    const nearStart = Math.abs(s) < 1e-6;
    const nearEnd = Math.abs(s - 1) < 1e-6;
    const point = nearStart ? p : nearEnd ? q : { x: p.x + ex * s, z: p.z + ez * s };
    bestT = t;
    best = { edge: k, point, midEdge: !nearStart && !nearEnd };
  }
  return best;
}

/** Split a ring along the cut from vertex `i` to `cut`. */
function splitRing(ring: WorldPoint[], i: number, cut: Cut): [WorldPoint[], WorldPoint[]] | null {
  const n = ring.length;
  const j = cut.edge;
  const a: WorldPoint[] = [];
  for (let k = i; ; k = (k + 1) % n) {
    a.push(ring[k]);
    if (k === j) break;
  }
  if (cut.midEdge) a.push(cut.point);

  const b: WorldPoint[] = [];
  if (cut.midEdge) b.push(cut.point);
  for (let k = (j + 1) % n; ; k = (k + 1) % n) {
    b.push(ring[k]);
    if (k === i) break;
  }
  const clean = (poly: WorldPoint[]): WorldPoint[] => {
    const out: WorldPoint[] = [];
    for (const p of poly) {
      const prev = out[out.length - 1];
      if (prev && Math.hypot(prev.x - p.x, prev.z - p.z) < 0.01) continue;
      out.push(p);
    }
    while (out.length > 1 && Math.hypot(out[0].x - out[out.length - 1].x, out[0].z - out[out.length - 1].z) < 0.01) {
      out.pop();
    }
    return out;
  };
  const pieceA = clean(a);
  const pieceB = clean(b);
  if (pieceA.length < 3 || pieceB.length < 3) return null;
  return [pieceA, pieceB];
}

/**
 * Cut a simple counter-clockwise ring at its inward corners until every piece
 * is convex. Each cut runs from the corner along one of its walls, into the
 * footprint, which is how a builder would split an L-shaped house into two
 * rectangles.
 */
export function roofPieces(ring: WorldPoint[]): WorldPoint[][] {
  const pieces: WorldPoint[][] = [];
  const queue: WorldPoint[][] = [ring];
  let cuts = 0;
  while (queue.length > 0) {
    const poly = queue.pop()!;
    const i = poly.length >= 4 ? reflexIndex(poly) : -1;
    if (i < 0 || cuts++ > 80) {
      pieces.push(poly);
      continue;
    }
    const prev = poly[(i + poly.length - 1) % poly.length];
    const next = poly[(i + 1) % poly.length];
    const directions = [
      { dx: poly[i].x - prev.x, dz: poly[i].z - prev.z },
      { dx: poly[i].x - next.x, dz: poly[i].z - next.z },
    ];
    let split: [WorldPoint[], WorldPoint[]] | null = null;
    for (const direction of directions) {
      const length = Math.hypot(direction.dx, direction.dz);
      if (length < 0.3) continue;
      const cut = castCut(poly, poly[i], direction.dx / length, direction.dz / length);
      if (!cut) continue;
      split = splitRing(poly, i, cut);
      if (split) break;
    }
    if (!split) {
      pieces.push(poly);
      continue;
    }
    queue.push(split[0], split[1]);
  }
  return pieces;
}
