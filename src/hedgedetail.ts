// Low-poly roadside hedge detail: faceted leaf clumps and a few woody stems,
// generated only around the rider. Some stretches are left to grow out: woody
// shoots with leaf tufts rise over the crown, like a hedgerow tree's branches. The prismatic hedge volume stays as the dark
// core and as the far LOD; this layer dresses the hedges near the camera.
//
// Nothing here touches Three.js: the caller turns the arrays into instanced
// meshes. Placement is deterministic (a spatial hash, not Math.random), so a
// rebuild as the rider moves never makes the hedge twinkle.

import { BarrierStyle, barrierTop } from './barriers';
import { WorldPoint } from './geo';

export interface HedgePiece {
  pts: WorldPoint[];
  style: BarrierStyle;
}

export interface LeafClump {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  yaw: number;
  tiltX: number;
  tiltZ: number;
  /** Index into the green tones of the renderer, dark at the foot to lit on top. */
  tone: number;
  /** Index of the clump shape the renderer has, so neighbours do not repeat. */
  variant: number;
}

export interface HedgeStem {
  x: number;
  y: number;
  z: number;
  height: number;
  radius: number;
  /** Unit direction of the stem, from its base towards its tip. */
  dx: number;
  dy: number;
  dz: number;
}

export interface HedgeDetail {
  clumps: LeafClump[];
  stems: HedgeStem[];
}

/** The renderer holds three crumpled clump shapes (see details.ts). */
const VARIANTS = 3;
/** Fourth shape: a leaf spray used at the tips of the hedge shoots. */
const SPRAY_VARIANT = 3;

/** A branch every this many metres of hedge: discrete, not a palisade. */
const STEM_GAP = 2.4; // m

/** Distance between two fans of shoots along a hedge, in metres. */
const FAN_GAP = 2.2;

/**
 * Patches of hedgerow left to grow out rather than clipped: above the crown,
 * woody shoots carry loose tufts of leaves, the hedgerow tree's crown laid
 * along the line. Two waves cross, so a stretch of ten to thirty metres here
 * and there grows out and the rest stays clipped; a bocage keeps both forms,
 * and any long hedge shows the mix. Keyed on position, so a rebuild never
 * changes the hedge in front of the rider.
 */
function branchyAt(x: number, z: number): boolean {
  return (
    Math.sin(x * 0.21 + z * 0.13 + 1.3) * Math.sin(x * 0.09 - z * 0.17 + 0.4) > 0.02
  );
}

function hash(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

interface Band {
  /** Distance between two stations along the hedge. */
  step: number;
  /** Clump size multiplier. */
  grow: number;
  /** Rows of clumps stacked up each face, to cover a smaller clump size. */
  rows: number;
}

/**
 * Foliage density by distance. Right beside the rider the clumps overlap so no
 * flat wall shows between them; far away a broken silhouette is enough and the
 * prism carries the detail.
 */
function bandAt(dist: number, radius: number, spacing: number): Band {
  const t = dist / radius;
  // Beside the rider the clumps must be leaf-sized, not stone-sized; smaller
  // clumps need more rows to cover the same section, so the near band gets
  // seven rows where the far one is content with four.
  if (t < 0.22) return { step: spacing * 0.3, grow: 0.52, rows: 7 };
  if (t < 0.5) return { step: spacing * 0.55, grow: 0.72, rows: 5 };
  if (t < 0.78) return { step: spacing * 1.4, grow: 1.6, rows: 4 };
  return { step: spacing * 2.4, grow: 2.35, rows: 4 };
}

/** Darker at the foot, lighter on the crown: a hedge lit from above. */
function toneAt(y: number, ground: number, height: number, seed: number): number {
  const frac = (y - ground) / Math.max(0.2, height);
  const tone = Math.floor(Math.max(0, Math.min(1, frac)) * 3.2 + seed * 2.2);
  return tone < 0 ? 0 : tone > 4 ? 4 : tone;
}

/**
 * Leaf clumps and stems for the hedge pieces within `radius` of the rider.
 *
 * The clumps cover both faces in stacked rows and round the crown; they are
 * pushed slightly out of the volume, so the faces read as foliage instead of a
 * flat wall glimpsed between bumps. Close to the rider the clumps are smaller
 * and the rows more numerous, so the hedge reads as leaves rather than stones.
 * The stems rise inside the clumps and show only here and there. Everything is
 * culled by distance, which is the LOD: beyond `radius`, the cheap prism stays
 * on its own.
 */
export function buildHedgeDetail(
  pieces: readonly HedgePiece[],
  center: { x: number; z: number },
  radius: number,
  spacing: number,
  groundAt: (x: number, z: number) => number | null,
  maxClumps = 24000,
  maxStems = 8000,
): HedgeDetail {
  const clumps: LeafClump[] = [];
  const stems: HedgeStem[] = [];
  if (radius <= 0 || spacing <= 0) return { clumps, stems };

  // Closest pieces first: when a budget runs out it is the far hedges that go
  // back to the bare prism, not the one beside the rider.
  const ordered = pieces
    .map((piece) => {
      const mid = piece.pts[Math.floor(piece.pts.length / 2)];
      return { piece, dist: Math.hypot(mid.x - center.x, mid.z - center.z) };
    })
    .sort((a, b) => a.dist - b.dist);

  const clip = (value: number, lo: number, hi: number) =>
    value < lo ? lo : value > hi ? hi : value;

  for (const { piece } of ordered) {
    const pts = piece.pts;
    const style = piece.style;
    if (pts.length < 2) continue;
    const half = style.thickness / 2;
    let sinceStem = hash(pts[0].x, pts[0].z) * STEM_GAP;

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 0.2) continue;
      const tx = dx / len;
      const tz = dz / len;
      const nx = -tz;
      const nz = tx;
      const midX = (a.x + b.x) / 2;
      const midZ = (a.z + b.z) / 2;
      const band = bandAt(Math.hypot(midX - center.x, midZ - center.z), radius, spacing);
      const steps = Math.max(1, Math.floor(len / band.step));
      const step = len / steps;

      for (let k = 0; k < steps; k++) {
        const along = (k + 0.5) * step;
        const x = a.x + tx * along;
        const z = a.z + tz * along;
        if (Math.hypot(x - center.x, z - center.z) > radius) continue;
        const ground = groundAt(x, z);
        if (ground === null) continue;
        const top = barrierTop(style, ground, x, z);
        const height = Math.max(0.2, top - ground);
        const grow = band.grow;
        // A taller hedge keeps the same leaf size: its tufts grow with it, so
        // the rows still touch on a two-metre bramble and do not swallow a low
        // one-metre hedge.
        const sizeK = clip(height / 1.7, 0.7, 1.3);

        // --- Leaves on both faces, stacked rows per face ---------------
        // The rows follow the hedge's rounded section (narrower towards the
        // crown) and are close enough that the flat faces of the volume never
        // show between them, even with small clumps.
        const rows: Array<{ f: number; w: number }> = [];
        for (let r = 0; r < band.rows; r++) {
          const f = 0.03 + (0.88 * r) / (band.rows - 1);
          rows.push({ f, w: 1 - 0.72 * f * f });
        }
        for (const side of [-1, 1]) {
          for (let row = 0; row < rows.length; row++) {
            if (clumps.length >= maxClumps) break;
            const hs = hash(x + side * 3.1 + row * 17.3, z - side * 1.7 + row * 9.1);
            const sx = (0.24 + hs * 0.13) * grow * sizeK;
            const sy = (0.15 + hash(x + 2.3 + row * 5.1, z + 4.1) * 0.08) * grow * sizeK;
            const sz = (0.21 + hash(x - 1.3, z + 2.9 + side * 4.3) * 0.11) * grow * sizeK;
            const frac = rows[row].f + hs * 0.11;
            const lateral =
              half * (rows[row].w + hash(x + row * 7.7, z - side * 2.3) * 0.12) + 0.02;
            const y = clip(
              ground + height * frac,
              ground + sy * 0.8,
              top + sy * 0.2,
            );
            clumps.push({
              x: x + nx * side * lateral,
              y,
              z: z + nz * side * lateral,
              sx,
              sy,
              sz,
              yaw: hash(x + 1.7 + row, z + 3.4) * Math.PI,
              tiltX: (hash(x + 2.9 + row, z + 5.1) - 0.5) * 0.9,
              tiltZ: (hash(x + 4.4, z + 7.2 + row) - 0.5) * 0.9,
              tone: toneAt(y, ground, height, hs),
              variant: Math.floor(hash(x + 21.7 + row, z + 5.3) * VARIANTS) % VARIANTS,
            });
          }
        }

        // --- Crown: one tuft over each shoulder and one on the ridge -----
        // The two on the shoulders hang slightly outside the volume, so the
        // sharp top edge of the prism never shows as a line along the hedge.
        // Crown tufts stay within a hair of the row size, otherwise they read
        // as boulders laid along the top of the hedge.
        const crownGrow = Math.max(0.6, grow * 0.9);
        for (const side of [-1, 0, 1]) {
          if (clumps.length >= maxClumps) break;
          const ht = hash(x - 4.2 + side * 6.1, z + 6.7);
          const sx = (0.21 + ht * 0.11) * crownGrow * sizeK;
          const sy = (0.14 + hash(x + 6.1, z - 3.8 + side) * 0.08) * crownGrow * sizeK;
          const sz = (0.2 + ht * 0.1) * crownGrow * sizeK;
          const lateral = side * half * (side === 0 ? 0.12 + ht * 0.3 : 0.95 + ht * 0.15);
          const y = clip(
            top - 0.12 + ht * 0.2,
            ground + sy,
            top + sy * 0.45,
          );
          clumps.push({
            x: x + nx * lateral,
            y,
            z: z + nz * lateral,
            sx,
            sy,
            sz,
            yaw: ht * Math.PI,
            tiltX: (hash(x + 11.3 + side, z + 1.4) - 0.5) * 0.8,
            tiltZ: (hash(x + 1.6, z + 12.8 + side) - 0.5) * 0.8,
            tone: toneAt(y, ground, height, ht),
            variant: Math.floor(hash(x + 13.7, z + 14.2 + side) * VARIANTS) % VARIANTS,
          });
        }

        // --- A woody stem, inside the foliage on the outer face ------------
        sinceStem += step;
        if (sinceStem >= STEM_GAP && stems.length < maxStems) {
          sinceStem = hash(x + 7.7, z + 2.2) * STEM_GAP * 0.4;
          const side = hash(x + 3.3, z + 8.8) > 0.5 ? 1 : -1;
          const lean = 0.06 + hash(x + 9.1, z + 4.6) * 0.26;
          const stemHeight = clip(
            height * (0.5 + hash(x + 5.5, z + 6.2) * 0.36),
            0.32,
            1.45,
          );
          stems.push({
            x: x + nx * side * half * 0.8,
            y: ground - 0.06,
            z: z + nz * side * half * 0.8,
            height: stemHeight,
            radius: 0.02 + hash(x + 2.1, z + 7.9) * 0.012,
            dx: nx * side * Math.sin(lean),
            dy: Math.cos(lean),
            dz: nz * side * Math.sin(lean),
          });
        }
      }
    }

    // Above the clipped crown, some hedges are left to grow out: a few woody
    // shoots carry tufts of leaves, like the branches of a hedgerow tree. It is
    // added after the rows so the hedge body itself still reads as foliage.
    addBranchFans(clumps, stems, piece, center, radius, groundAt, maxClumps, maxStems);
  }

  return { clumps, stems };
}

/**
 * Woody shoots and leaf tufts over the crown of an untrimmed hedge: three
 * brown shoots leave the crown per fan, each leaning out of the row and
 * ending in a spray of single-triangle leaves. The grammar is the hedgerow tree
 * crown's (see `hedgeCrownGeometry` in details.ts), laid along the hedge, so
 * the two silhouettes read the same way from the saddle. Fans land every
 * `FAN_GAP` metres, with a gap where the hedge was cut back.
 */
function addBranchFans(
  clumps: LeafClump[],
  stems: HedgeStem[],
  piece: HedgePiece,
  center: { x: number; z: number },
  radius: number,
  groundAt: (x: number, z: number) => number | null,
  maxClumps: number,
  maxStems: number,
): void {
  const pts = piece.pts;
  const style = piece.style;
  if (style.kind !== 'hedge' || style.branchy === false) return;
  const half = style.thickness / 2;
  let sinceFan = 0;

  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.2) continue;
    const tx = dx / len;
    const tz = dz / len;
    const nx = -tz;
    const nz = tx;
    const steps = Math.max(1, Math.floor(len / FAN_GAP));
    const step = len / steps;

    for (let k = 0; k < steps; k++) {
      sinceFan += step;
      if (sinceFan < FAN_GAP) continue;
      sinceFan = 0;
      if (clumps.length >= maxClumps || stems.length >= maxStems) return;
      const along = (k + 0.5) * step;
      const x = a.x + tx * along;
      const z = a.z + tz * along;
      if (Math.hypot(x - center.x, z - center.z) > radius) continue;
      const ground = groundAt(x, z);
      if (ground === null) continue;
      const top = barrierTop(style, ground, x, z);
      // The wave says whether this stretch has grown out; a further few fans
      // were cut back, so the top of the hedge is not a comb of identical
      // shoots.
      if (style.branchy !== true && !branchyAt(x, z)) continue;
      if (hash(x + 2.7, z - 4.3) > 0.86) continue;

      for (let s = 0; s < 3; s++) {
        if (clumps.length >= maxClumps || stems.length >= maxStems) return;
        const hb = hash(x + s * 9.1, z - s * 5.7);
        const hc = hash(x - s * 3.3, z + s * 7.9 + 1.7);
        const hd = hash(x + s * 5.4 + 3.9, z - s * 8.2 + 6.1);
        // Two shoots lean to either side of the row, the third rises between
        // them; a wander along the line keeps them from fanning in one plane.
        const side = s === 0 ? -1 : s === 1 ? 0 : 1;
        const lateral = side === 0 ? (hb - 0.5) * 0.6 : side * (0.7 + hb * 0.5);
        const alongLean = (hc - 0.5) * 1;
        let dirX = nx * lateral + tx * alongLean;
        let dirZ = nz * lateral + tz * alongLean;
        const dirLen = Math.hypot(dirX, dirZ) || 1;
        dirX /= dirLen;
        dirZ /= dirLen;
        const lean = 0.5 + hb * 0.35;
        const dxB = dirX * Math.sin(lean);
        const dyB = Math.cos(lean);
        const dzB = dirZ * Math.sin(lean);
        const shoot = 0.85 + hc * 0.6;
        const rootX = x + nx * side * half * 0.35;
        const rootZ = z + nz * side * half * 0.35;
        const rootY = top - 0.14 + hb * 0.06;
        stems.push({
          x: rootX,
          y: rootY,
          z: rootZ,
          height: shoot,
          radius: 0.03 + hd * 0.02,
          dx: dxB,
          dy: dyB,
          dz: dzB,
        });

        // Leaves at the end of the shoot: sprays of thin single-triangle blades
        // (a fourth clump shape with a tiny core), not the rounder clump whose
        // dark octahedron reads as a faceted stone once scaled up. Each spray
        // is offset around the branch, so the tip is a loose cluster of leaves
        // and the branch still shows between them.
        for (let t = 0; t < 3; t++) {
          const f = 0.55 + t * 0.225;
          const sprays = t === 2 ? 3 : 1;
          for (let q = 0; q < sprays; q++) {
            if (clumps.length >= maxClumps) break;
            const hq = hash(
              x + s * 6.1 + t * 13.7 + q * 5.3,
              z - s * 3.7 + t * 7.9 - q * 4.1,
            );
            const tuft = 0.23 + hq * 0.12;
            const ang = hq * Math.PI * 2 + q * 1.7;
            const off = tuft * (0.4 + hash(x + q * 7.3, z + s * 2.9 + t) * 0.5);
            const oy = (hash(x + 9.1 + q, z + 4.3 + t + s) - 0.5) * tuft * 0.7;
            clumps.push({
              x: rootX + dxB * shoot * f + Math.cos(ang) * off,
              y: rootY + dyB * shoot * f + oy,
              z: rootZ + dzB * shoot * f + Math.sin(ang) * off,
              sx: tuft,
              sy: tuft * (0.66 + hq * 0.18),
              sz: tuft * (0.84 + hc * 0.2),
              yaw: hash(x + 1.9 + t * 3.1 + q, z + 8.3 + s) * Math.PI,
              tiltX: (hash(x + 5.1 + s + q, z + 9.7 + t) - 0.5) * 0.7,
              tiltZ: (hash(x + 7.7 + t + q, z + 2.1 + s) - 0.5) * 0.7,
              tone: 3 + t,
              variant: SPRAY_VARIANT,
            });
          }
        }
      }
    }
  }
}
