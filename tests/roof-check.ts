// Headless checks for the roofs of the houses: a gable must run along the long
// axis whatever vertex the ring starts at, a hipped roof must follow the
// footprint (no roof bridging the notch of an L) and no two roof faces may
// cover the same ground twice, which is how a crossing roof reads from below.
// Run from tests/ride-alignment.test.ts.

import { gableEnds, gablePlan, hipPlan, roofPieces, RoofPlan } from '../src/roof';

interface PlanPoint {
  x: number;
  z: number;
}

function footprintArea(ring: PlanPoint[]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    area += a.x * b.z - b.x * a.z;
  }
  return Math.abs(area) / 2;
}

/** Plan area covered by the surfaces of a roof: walls have none. */
function coveredArea(plan: RoofPlan): number {
  let area = 0;
  for (const face of plan.faces) {
    const ring = face.corners;
    let sum = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      sum += a.x * b.z - b.x * a.z;
    }
    area += Math.abs(sum) / 2;
  }
  return area;
}

/** Plan triangles of the roof surfaces, wound counter-clockwise. */
function roofTriangles(plan: RoofPlan): PlanPoint[][] {
  const triangles: PlanPoint[][] = [];
  for (const face of plan.faces) {
    if (face.wall) continue;
    let ring = face.corners.map((v) => ({ x: v.x, z: v.z }));
    if (ring.length === 3) {
      if ((ring[1].x - ring[0].x) * (ring[2].z - ring[0].z) - (ring[2].x - ring[0].x) * (ring[1].z - ring[0].z) < 0) {
        ring = [ring[0], ring[2], ring[1]];
      }
      triangles.push(ring);
      continue;
    }
    const halves = [
      [ring[0], ring[1], ring[2]],
      [ring[0], ring[2], ring[3]],
    ];
    for (const half of halves) {
      const tri =
        (half[1].x - half[0].x) * (half[2].z - half[0].z) -
          (half[2].x - half[0].x) * (half[1].z - half[0].z) <
        0
          ? [half[0], half[2], half[1]]
          : half;
      triangles.push(tri);
    }
  }
  return triangles;
}

function side(a: PlanPoint, b: PlanPoint, p: PlanPoint): number {
  return (b.x - a.x) * (p.z - a.z) - (b.z - a.z) * (p.x - a.x);
}

function crossPoint(
  a: PlanPoint,
  b: PlanPoint,
  sa: number,
  sb: number,
): PlanPoint {
  const t = sa / (sa - sb);
  return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
}

/** Sutherland–Hodgman: clip a counter-clockwise triangle by another one. */
function clipByTriangle(subject: PlanPoint[], clip: PlanPoint[]): PlanPoint[] {
  let out = subject;
  for (let i = 0; i < clip.length && out.length > 0; i++) {
    const a = clip[i];
    const b = clip[(i + 1) % clip.length];
    const input = out;
    out = [];
    for (let j = 0; j < input.length; j++) {
      const cur = input[j];
      const prev = input[(j + input.length - 1) % input.length];
      const sc = side(a, b, cur);
      const sp = side(a, b, prev);
      if (sc >= -1e-9) {
        if (sp < -1e-9) out.push(crossPoint(prev, cur, sp, sc));
        out.push(cur);
      } else if (sp >= -1e-9) {
        out.push(crossPoint(prev, cur, sp, sc));
      }
    }
  }
  return out;
}

function polygonArea(ring: PlanPoint[]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    area += a.x * b.z - b.x * a.z;
  }
  return Math.abs(area) / 2;
}

/** Ground covered by two roof triangles at once: positive only when they cross. */
function overlappingArea(plan: RoofPlan): number {
  const tris = roofTriangles(plan);
  let overlap = 0;
  for (let i = 0; i < tris.length; i++) {
    for (let j = i + 1; j < tris.length; j++) {
      const clipped = clipByTriangle(tris[i], tris[j]);
      if (clipped.length >= 3) overlap += polygonArea(clipped);
    }
  }
  return overlap;
}

function checkFootprint(
  name: string,
  ring: PlanPoint[],
  build: (ring: PlanPoint[]) => RoofPlan,
  minRidges: number,
): RoofPlan {
  const plan = build(ring);
  const footprint = footprintArea(ring);
  const covered = coveredArea(plan);
  if (Math.abs(covered - footprint) > 0.2) {
    throw new Error(
      `toits : ${name} — la toiture couvre ${covered.toFixed(1)} m² pour une empreinte de ${footprint.toFixed(1)} m²`,
    );
  }
  if (plan.ridges.length < minRidges) {
    throw new Error(`toits : ${name} — ${plan.ridges.length} faîtage(s) au lieu de ${minRidges}`);
  }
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
  for (const face of plan.faces) {
    for (const v of face.corners) {
      if (v.x < minX - 0.01 || v.x > maxX + 0.01 || v.z < minZ - 0.01 || v.z > maxZ + 0.01) {
        throw new Error(`toits : ${name} — un pan déborde de l'empreinte`);
      }
      if (v.h < -1e-6) throw new Error(`toits : ${name} — un pan passe sous les murs`);
    }
  }
  const overlap = overlappingArea(plan);
  if (overlap > 0.02) {
    throw new Error(`toits : ${name} — deux pans se croisent sur ${overlap.toFixed(2)} m²`);
  }
  return plan;
}

function rotate(ring: PlanPoint[], angle: number): PlanPoint[] {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return ring.map((p) => ({ x: p.x * cos - p.z * sin, z: p.x * sin + p.z * cos }));
}

export function runRoofChecks(): void {
  // A 10 × 6 m house, once with the ring starting on a long wall and once on a
  // short wall: the ridge must run along the 10 m length in both cases. The
  // old code only got the second one right.
  const longFirst: PlanPoint[] = [
    { x: 0, z: 0 },
    { x: 10, z: 0 },
    { x: 10, z: 6 },
    { x: 0, z: 6 },
  ];
  const shortFirst: PlanPoint[] = [
    { x: 0, z: 0 },
    { x: 6, z: 0 },
    { x: 6, z: 10 },
    { x: 0, z: 10 },
  ];
  for (const [name, ring] of [
    ['maison 10 × 6', longFirst],
    ['maison 6 × 10', shortFirst],
  ] as const) {
    // The gable ends are the short walls: they stay bare of windows.
    const ends = gableEnds(ring).join(',');
    const expected = ring === longFirst ? '1,3' : '0,2';
    if (ends !== expected) {
      throw new Error(`toits : ${name} — pignons ${ends} au lieu de ${expected}`);
    }
    const plan = checkFootprint(name, ring, gablePlan, 1);
    const ridge = plan.ridges[0];
    const span = Math.hypot(ridge.m1.x - ridge.m0.x, ridge.m1.z - ridge.m0.z);
    if (Math.abs(span - 10) > 0.01) {
      throw new Error(`toits : ${name} — faîtage de ${span.toFixed(2)} m au lieu de 10 m`);
    }
    if (ridge.rise < 1.4) throw new Error(`toits : ${name} — toit plat`);
  }

  // The village lanes run at every angle: a hinged roof over a rotated
  // rectangle must still follow its long side, not the world axes.
  for (const angle of [0.35, 1.2, 2.9]) {
    checkFootprint('maison tournée', rotate(longFirst, angle), hipPlan, 1);
  }

  // L-shaped house: the roof must follow the L, not bridge the notch.
  const lShape: PlanPoint[] = [
    { x: 0, z: 0 },
    { x: 10, z: 0 },
    { x: 10, z: 8 },
    { x: 4, z: 8 },
    { x: 4, z: 4 },
    { x: 0, z: 4 },
  ];
  const lPlan = checkFootprint('maison en L', lShape, hipPlan, 2);
  if (roofPieces(lShape).length < 2) {
    throw new Error('toits : la maison en L n’est pas découpée en deux pans');
  }
  // The L, turned like the houses of the lane: no assumption on the axes.
  for (const angle of [0.4, 1.1, 2.4]) {
    checkFootprint('maison en L tournée', rotate(lShape, angle), hipPlan, 2);
  }

  // U-shaped row: one pan per wing, and no roof over the courtyard.
  const uShape: PlanPoint[] = [
    { x: 0, z: 0 },
    { x: 12, z: 0 },
    { x: 12, z: 10 },
    { x: 8, z: 10 },
    { x: 8, z: 4 },
    { x: 4, z: 4 },
    { x: 4, z: 10 },
    { x: 0, z: 10 },
  ];
  checkFootprint('rangée en U', uShape, hipPlan, 3);

  // A convex five-sided footprint keeps one roof, all the way to its apex.
  const pentagon: PlanPoint[] = [
    { x: 0, z: 0 },
    { x: 9, z: 0 },
    { x: 11, z: 5 },
    { x: 5, z: 9 },
    { x: 0, z: 7 },
  ];
  const pent = checkFootprint('maison à cinq pans', pentagon, hipPlan, 1);
  if (pent.faces.length < 5) {
    throw new Error(`toits : ${pent.faces.length} pans sur une empreinte à cinq côtés`);
  }

  // Two footprints read from Rue Général de Gaulle, at the angle the lane
  // runs: six points with one inward corner, and the ten-point row next door.
  const laneL: PlanPoint[] = [
    { x: -5.81, z: 1.57 },
    { x: -3.68, z: -4.18 },
    { x: -0.69, z: -2.75 },
    { x: -0.69, z: -1.64 },
    { x: 6.78, z: 1.79 },
    { x: 4.1, z: 5.21 },
  ];
  checkFootprint('maison en L de la rue', laneL, hipPlan, 2);
  const laneRow: PlanPoint[] = [
    { x: -8.05, z: 3.21 },
    { x: -5.54, z: -2.32 },
    { x: -1.92, z: -1.11 },
    { x: -0.35, z: -5.64 },
    { x: 0.99, z: -4.97 },
    { x: 1.07, z: -4.2 },
    { x: 6.02, z: -1.99 },
    { x: 4.29, z: 3.21 },
    { x: 2.25, z: 7.07 },
    { x: 1.23, z: 6.74 },
  ];
  checkFootprint('rangée de la rue', laneRow, hipPlan, 1);

  // A chamfered house keeps planar pans along its straight walls.
  const chamfered: PlanPoint[] = [
    { x: 0, z: 0 },
    { x: 9, z: 0 },
    { x: 10, z: 1 },
    { x: 10, z: 7 },
    { x: 9, z: 8 },
    { x: 1, z: 8 },
    { x: 0, z: 7 },
    { x: 0, z: 1 },
  ];
  checkFootprint('maison à pans coupés', chamfered, hipPlan, 1);

  const r = lPlan.ridges[0];
  console.log(
    `toits : OK (maison en L : ${lPlan.ridges.length} faîtages sur ${lPlan.faces.length} pans, ` +
      `U et L tournés couverts au m² près sans pan qui se croise, ` +
      `faîtage de ${Math.hypot(r.m1.x - r.m0.x, r.m1.z - r.m0.z).toFixed(1)} m, ` +
      `gabarit 10 × 6 couvert au m² près)`,
  );
}
