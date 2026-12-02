// Bridge decks: the DEM knows nothing about a bridge, so a way tagged
// `bridge=yes` gets a real span between the ground heights of its two
// abutments. The terrain keeps the DEM; the road surface and the rider follow
// the deck, so a bridge no longer dives into the river it crosses.
//
// Pure geometry and maths on purpose: the headless test checks it without
// Three.js or a browser.

import { WorldPoint } from './geo';
import { GraphEdge } from './graph';
import { resamplePolyline } from './polyline';

export interface BridgeDeck {
  /** Centreline of the deck, resampled every few metres. */
  pts: WorldPoint[];
  /** Arc length at each point, in metres. */
  cum: number[];
  length: number;
  /** Half width of the deck, carriageway + kerb + parapet. */
  halfWidth: number;
  /** Deck height at the first and at the last point of `pts`. */
  y0: number;
  y1: number;
}

/** Deck width added on each side of the carriageway (kerb + parapet). */
export const DECK_SIDE = 0.9;

/**
 * Deck profile of a bridge edge: a straight span between the ground at both
 * ends. `groundAt` is the raw DEM, never the deck-aware height, otherwise the
 * deck would chase itself.
 */
export function deckFor(
  edge: GraphEdge,
  groundAt: (x: number, z: number) => number | null,
  side = DECK_SIDE,
): BridgeDeck | null {
  if (edge.pts.length < 2) return null;
  const first = edge.pts[0];
  const last = edge.pts[edge.pts.length - 1];
  const y0 = groundAt(first.x, first.z);
  const y1 = groundAt(last.x, last.z);
  if (y0 === null || y1 === null) return null;

  const pts = resamplePolyline(edge.pts, 5);
  if (pts.length < 2) return null;
  const cum: number[] = [0];
  let length = 0;
  for (let i = 1; i < pts.length; i++) {
    length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    cum.push(length);
  }
  if (length < 4) return null;

  return { pts, cum, length, halfWidth: edge.width / 2 + side, y0, y1 };
}

/** Height of the deck at a world point, or null when the point is off the deck. */
export function deckHeightAt(deck: BridgeDeck, x: number, z: number): number | null {
  const limit = deck.halfWidth;
  const pts = deck.pts;
  let best = Infinity;
  let bestS = 0;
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
      bestS = deck.cum[i] + t * Math.sqrt(len2);
    }
  }
  if (best > limit * limit) return null;
  const f = deck.length > 0 ? bestS / deck.length : 0;
  return deck.y0 + (deck.y1 - deck.y0) * f;
}
