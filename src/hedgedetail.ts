// Low-poly roadside hedge detail: rounded leaf clumps and a few woody stems,
// generated only around the rider. A clump is the tree canopy's lump: a round
// mass of small facets, with no twig sticking out of it. The prismatic hedge
// volume stays as the dark core and as the far LOD; this layer dresses the
// hedges near the camera.
//
// Nothing here touches Three.js: the caller turns the arrays into instanced
// meshes. Placement is deterministic (a spatial hash, not Math.random), so a
// rebuild as the rider moves never makes the hedge twinkle.

import { BarrierStyle, RGB, barrierTop } from './barriers';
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
  /** Colour of the clump for a bed shrub that carries its own (`ownClumps`). */
  rgb?: RGB;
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
  /** True when the clump budget ran out before the edge of the radius. */
  capped: boolean;
}

/** The renderer holds three crumpled clump shapes (see details.ts). */
const VARIANTS = 3;
/** A branch every this many metres of hedge: discrete, not a palisade. */
const STEM_GAP = 2.4; // m

/** One young trunk every this many metres: the hedge is a planted row. */
const TRUNK_GAP = 0.6; // m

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
 * Foliage density by distance, in metres (not as a share of the radius): the
 * near hedges get the fine leaf cover, and the rest of the radius stays cheap
 * enough that the clump budget reaches its edge. The bands used to spend the
 * whole budget on the first hundred metres, so a hedge further ahead stayed a
 * bare green volume until the rider was past it and the detail was rebuilt.
 */
function bandAt(dist: number, spacing: number): Band {
  // Beside the rider the clumps must be leaf-sized, not stone-sized; smaller
  // clumps need more rows to cover the same section.
  if (dist < 20) return { step: spacing * 0.34, grow: 0.58, rows: 7 };
  if (dist < 60) return { step: spacing * 0.62, grow: 0.9, rows: 5 };
  if (dist < 140) return { step: spacing * 1.0, grow: 1.3, rows: 4 };
  if (dist < 280) return { step: spacing * 2.5, grow: 2.5, rows: 3 };
  return { step: spacing * 4.0, grow: 3.1, rows: 2 };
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
function* hedgeDetailSteps(
  pieces: readonly HedgePiece[],
  center: { x: number; z: number },
  radius: number,
  spacing: number,
  groundAt: (x: number, z: number) => number | null,
  maxClumps: number,
  maxStems: number,
): Generator<void, HedgeDetail> {
  const clumps: LeafClump[] = [];
  const stems: HedgeStem[] = [];
  if (radius <= 0 || spacing <= 0) return { clumps, stems, capped: false };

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
  // A bed shrub tints its clumps with its own colour, dark at the foot and
  // sunlit on the crown, instead of the renderer's greens.
  const ownColour = (style: BarrierStyle, tone: number): RGB | undefined => {
    if (!style.ownClumps) return undefined;
    const f = 0.62 + tone * 0.11;
    return [style.color[0] * f, style.color[1] * f, style.color[2] * f];
  };

  for (const { piece } of ordered) {
    const pts = piece.pts;
    const style = piece.style;
    if (pts.length < 2) continue;
    const half = style.thickness / 2;
    let sinceStem = hash(pts[0].x, pts[0].z) * STEM_GAP;
    let sinceTrunk = hash(pts[0].z, pts[0].x) * TRUNK_GAP;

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
      const midDist = Math.hypot(midX - center.x, midZ - center.z);
      const band = bandAt(midDist, spacing);
      const steps = Math.max(1, Math.floor(len / band.step));
      const step = len / steps;

      for (let k = 0; k < steps; k++) {
        // Both budgets are full: the rest of the radius adds nothing.
        if (clumps.length >= maxClumps && stems.length >= maxStems) {
          return { clumps, stems, capped: clumps.length >= maxClumps };
        }
        const along = (k + 0.5) * step;
        const x = a.x + tx * along;
        const z = a.z + tz * along;
        // Each station slides a little along the line: the rows of leaves do
        // not line up in perfect columns, which is what a trimmed hedge shows.
        const slip = (hash(x - 3.3, z + 4.9) - 0.5) * step * 0.6;
        const rowX = x + tx * slip;
        const rowZ = z + tz * slip;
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

        // --- A young trunk every half metre, under the leaf band -------
        sinceTrunk += step;
        if (sinceTrunk >= TRUNK_GAP && stems.length < maxStems) {
          sinceTrunk = 0;
          const trunkH = clip(height * (0.6 + hash(x + 1.9, z + 7.3) * 0.1), 0.5, 1.45);
          const wobble = (hash(x - 2.3, z + 4.7) - 0.5) * 0.12;
          stems.push({
            x: x + nx * wobble,
            y: ground - 0.05,
            z: z + nz * wobble,
            height: trunkH,
            radius: 0.018 + hash(x + 3.1, z + 6.9) * 0.008,
            dx: 0,
            dy: 1,
            dz: 0,
          });
        }

        // --- Leaves on both faces, stacked rows per face ---------------
        // The rows follow the hedge's rounded section (narrower towards the
        // crown) and are close enough that the flat faces of the volume never
        // show between them, even with small clumps.
        const rows: Array<{ f: number; w: number }> = [];
        for (let r = 0; r < band.rows; r++) {
          // Leaves start above the foot: the bare trunks show under them.
          const f = 0.3 + (0.66 * r) / (band.rows - 1);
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
            // Now and then a short twig shows under a face tuft, holding it
            // out of the hedge. One twig per face row at most, and only away
            // from the foot, where a stem would start under the ground.
            if (
              row % 2 === 1 &&
              hash(x + row * 5.3 + side * 8.1, z - 2.7) > 0.86 &&
              y > ground + 0.34
            ) {
              if (stems.length < maxStems) {
                const lean = 0.3 + hs * 0.25;
                stems.push({
                  x: rowX + nx * side * (lateral - 0.08),
                  y: y - 0.3,
                  z: rowZ + nz * side * (lateral - 0.08),
                  height: 0.3,
                  radius: 0.009 + hs * 0.006,
                  dx: nx * side * Math.sin(lean),
                  dy: Math.cos(lean),
                  dz: nz * side * Math.sin(lean),
                });
              }
            }
            const tone = toneAt(y, ground, height, hs);
            clumps.push({
              x: rowX + nx * side * lateral,
              y,
              z: rowZ + nz * side * lateral,
              sx,
              sy,
              sz,
              yaw: hash(x + 1.7 + row, z + 3.4) * Math.PI,
              tiltX: (hash(x + 2.9 + row, z + 5.1) - 0.5) * 0.9,
              tiltZ: (hash(x + 4.4, z + 7.2 + row) - 0.5) * 0.9,
              tone,
              rgb: ownColour(style, tone),
              variant: Math.floor(hash(x + 21.7 + row, z + 5.3) * VARIANTS) % VARIANTS,
            });
          }
        }

        // --- Crown: two or three tufts on the ridge, each on a twig -----
        // The volume ends in a narrow ridge (±0.2 of its width), so a crown
        // tuft sits on that ridge: set beside it, the tuft would hang in the
        // air above the flank. Each tuft has a short woody twig under it, so a
        // cluster of leaves always grows out of a branch.
        const crownGrow = Math.max(0.6, grow * 0.9);
        // Far away one crown tuft per station is enough and saves the budget.
        const crownTufts =
          midDist < 140 ? 2 + (hash(x + 8.2, z - 1.9) > 0.5 ? 1 : 0) : 1;
        for (let c = 0; c < crownTufts; c++) {
          if (clumps.length >= maxClumps) break;
          const ht = hash(x - 4.2 + c * 6.1, z + 6.7 + c * 3.3);
          const hs = hash(x + 2.7 + c * 4.9, z - 3.1 + c * 7.7);
          const sx = (0.18 + ht * 0.09) * crownGrow * sizeK;
          const sy = (0.15 + hash(x + 6.1 + c, z - 3.8 + c) * 0.06) * crownGrow * sizeK;
          const sz = (0.17 + ht * 0.08) * crownGrow * sizeK;
          const lateral = half * (hs - 0.5) * 0.32;
          const along = (hash(x + c * 3.7, z + 5.1) - 0.5) * 0.5;
          const tuftX = x + tx * along + nx * lateral;
          const tuftZ = z + tz * along + nz * lateral;
          // The tuft sits a hair above the crest so it hides the flat ridge of
          // the volume between two clusters; the twig below ties it down.
          const y = top + 0.02 + ht * 0.08;
          const tuftTone = toneAt(y, ground, height, ht);
          clumps.push({
            x: tuftX,
            y,
            z: tuftZ,
            sx,
            sy,
            sz,
            yaw: ht * Math.PI,
            tiltX: (hash(x + 11.3 + c, z + 1.4) - 0.5) * 0.8,
            tiltZ: (hash(x + 1.6, z + 12.8 + c) - 0.5) * 0.8,
            tone: tuftTone,
            rgb: ownColour(style, tuftTone),
            variant: Math.floor(hash(x + 13.7, z + 14.2 + c) * VARIANTS) % VARIANTS,
          });
          // The twig: a thin woody shoot out of the crown, under its leaves.
          if (stems.length < maxStems) {
            const lean = 0.1 + hs * 0.18;
            const out = lateral >= 0 ? 1 : -1;
            stems.push({
              x: tuftX - nx * lateral * 0.35,
              y: y - 0.32,
              z: tuftZ - nz * lateral * 0.35,
              height: 0.36,
              radius: 0.01 + hs * 0.008,
              dx: nx * out * Math.sin(lean),
              dy: Math.cos(lean),
              dz: nz * out * Math.sin(lean),
            });
          }
        }

        // --- A woody stem, inside the foliage on the outer face ------------
        sinceStem += step;
        if (sinceStem >= STEM_GAP && stems.length < maxStems) {
          sinceStem = hash(x + 7.7, z + 2.2) * STEM_GAP * 0.4;
          const side = hash(x + 3.3, z + 8.8) > 0.5 ? 1 : -1;
          const lean = 0.06 + hash(x + 9.1, z + 4.6) * 0.26;
          // A stem stops under the crown: a twig that rose above the hedge
          // would read as a branch floating over the leaves.
          const stemHeight = clip(
            height * (0.42 + hash(x + 5.5, z + 6.2) * 0.3),
            0.32,
            Math.min(1.45, height * 0.78),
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
        // One station at a time: the caller spreads the work over frames.
        yield;
      }
    }
  }

  return { clumps, stems, capped: clumps.length >= maxClumps };
}

/** A foliage build that can be advanced a little at a time. */
export interface HedgeDetailJob {
  /** True once the detail is complete. */
  done: boolean;
  /** Work for at most `budgetMs`; returns the detail when it is complete. */
  step(budgetMs: number): HedgeDetail | null;
}

/**
 * Start a foliage build the caller advances one slice at a time, so a rebuild
 * never holds a frame. Same deterministic result as buildHedgeDetail.
 */
export function hedgeDetailJob(
  pieces: readonly HedgePiece[],
  center: { x: number; z: number },
  radius: number,
  spacing: number,
  groundAt: (x: number, z: number) => number | null,
  maxClumps = 24000,
  maxStems = 8000,
): HedgeDetailJob {
  const steps = hedgeDetailSteps(pieces, center, radius, spacing, groundAt, maxClumps, maxStems);
  const first = steps.next();
  let result: HedgeDetail | null = first.done ? first.value : null;
  const job: HedgeDetailJob = {
    done: result !== null,
    step(budgetMs: number): HedgeDetail | null {
      if (result) return result;
      const deadline = performance.now() + Math.max(0, budgetMs);
      do {
        const next = steps.next();
        if (next.done) {
          result = next.value;
          job.done = true;
          return result;
        }
      } while (performance.now() < deadline);
      return null;
    },
  };
  return job;
}

/** Leaf clumps and stems for the hedge pieces within `radius` of the rider. */
export function buildHedgeDetail(
  pieces: readonly HedgePiece[],
  center: { x: number; z: number },
  radius: number,
  spacing: number,
  groundAt: (x: number, z: number) => number | null,
  maxClumps = 24000,
  maxStems = 8000,
): HedgeDetail {
  const detail = hedgeDetailJob(
    pieces,
    center,
    radius,
    spacing,
    groundAt,
    maxClumps,
    maxStems,
  ).step(Number.POSITIVE_INFINITY);
  if (!detail) throw new Error('haies : calcul du feuillage inachevé');
  return detail;
}

