// Bridge decks: the DEM knows nothing about a bridge, so a way tagged
// `bridge=yes` gets a real span between the ground heights of its two
// abutments. The terrain keeps the DEM; the road surface and the rider follow
// the deck, so a bridge no longer dives into the river it crosses.
//
// The deck also has to clear what passes under it: a river, another road or a
// railway. `requiredAt` gives the lowest acceptable deck level at a point, and
// the profile is lifted there and smoothed into the approach, never above the
// two abutments.
//
// Pure geometry and maths on purpose: the headless test checks it without
// Three.js or a browser.

import { bearingXZ, angleDiffDeg, WorldPoint } from './geo';
import { GraphEdge, RoadGraph } from './graph';
import { resamplePolyline } from './polyline';

export interface BridgeDeck {
  /** Centreline of the deck, resampled every few metres. */
  pts: WorldPoint[];
  /** Arc length at each point, in metres. */
  cum: number[];
  length: number;
  /** Half width of the deck, carriageway + kerb + parapet. */
  halfWidth: number;
  /** Deck level at each point of `pts`. */
  ys: number[];
  /**
   * Graph edge that rides this deck, or null for a railway bridge. A road
   * passing under another bridge must ignore the deck overhead.
   */
  ownerId: number | null;
}

/** Deck width added on each side of the carriageway (kerb + parapet). */
export const DECK_SIDE = 0.9;

/**
 * Steepest grade a synthetic bridge ramp may take, in percent. A real overpass
 * climbs over hundreds of metres; inside a 55 m OSM bridge way the clearance
 * alone forced 27-34 %, which no cyclist can pedal. The ramp now spreads onto
 * the approach roads at this grade.
 */
const RAMP_MAX_GRADE = 6;
/** A candidate approach leaving the bridge further than this is another road. */
const RAMP_MAX_TURN = 50;
/** The ramp is faded back to the ground over this length at the chain end. */
const RAMP_END_TAPER = 12;
/** Furthest approach gathered on each side of a bridge, in metres. */
const RAMP_MAX_LENGTH = 300;

/** A road level raised into a bridge approach; the terrain follows it. */
export interface RoadRamp {
  edgeId: number;
  /** Every road edge of this approach chain, so another road can cut through. */
  edgeIds: number[];
  pts: WorldPoint[];
  ys: number[];
  halfWidth: number;
}

/** The bridge edge and the approach ramps that carry its raised level. */
export interface BridgeWorks {
  deck: BridgeDeck;
  ramps: RoadRamp[];
}

/** A point read on a deck: world position, deck level and unit tangent. */
export interface DeckSample {
  x: number;
  z: number;
  y: number;
  tx: number;
  tz: number;
}

/**
 * Deck profile of a bridge edge: a straight span between the ground at both
 * ends, lifted where something passes underneath. `groundAt` is the raw DEM,
 * never the deck-aware height, otherwise the deck would chase itself.
 */
export function deckFor(
  edge: GraphEdge,
  groundAt: (x: number, z: number) => number | null,
  side = DECK_SIDE,
  requiredAt?: (x: number, z: number) => number | null,
): BridgeDeck | null {
  return deckForLine(edge.pts, edge.width, groundAt, side, requiredAt, edge.id);
}

/** Same profile for a line that is not a road edge (a railway bridge). */
export function deckForLine(
  line: WorldPoint[],
  width: number,
  groundAt: (x: number, z: number) => number | null,
  side = DECK_SIDE,
  requiredAt?: (x: number, z: number) => number | null,
  ownerId: number | null = null,
): BridgeDeck | null {
  if (line.length < 2) return null;
  const first = line[0];
  const last = line[line.length - 1];
  const y0 = groundAt(first.x, first.z);
  const y1 = groundAt(last.x, last.z);
  if (y0 === null || y1 === null) return null;

  const pts = resamplePolyline(line, 5);
  if (pts.length < 2) return null;
  const cum: number[] = [0];
  let length = 0;
  for (let i = 1; i < pts.length; i++) {
    length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    cum.push(length);
  }
  if (length < 4) return null;

  // Straight span between the two abutments.
  const base = pts.map((_, i) => y0 + ((y1 - y0) * cum[i]) / length);
  const ys = base.slice();

  if (requiredAt) {
    const lift = base.map((y, i) => {
      const required = requiredAt(pts[i].x, pts[i].z);
      return required !== null && required > y ? required - y : 0;
    });
    // Widen the lift by a sample either side, then smooth it: a bridge rises
    // over the obstacle instead of kinking at the crossing point. The ends stay
    // pinned on their abutments, so the ramp is spread inside the span.
    const widened = lift.map((_, i) => {
      let max = 0;
      for (let k = Math.max(0, i - 2); k <= Math.min(lift.length - 1, i + 2); k++) {
        max = Math.max(max, lift[k]);
      }
      return max;
    });
    let smooth = widened;
    for (let pass = 0; pass < 2; pass++) {
      smooth = smooth.map((_, i) => {
        const a = smooth[Math.max(0, i - 2)];
        const b = smooth[Math.max(0, i - 1)];
        const c = smooth[i];
        const d = smooth[Math.min(smooth.length - 1, i + 1)];
        const e = smooth[Math.min(smooth.length - 1, i + 2)];
        return (a + 2 * b + 3 * c + 2 * d + e) / 9;
      });
    }
    for (let i = 0; i < pts.length; i++) ys[i] = base[i] + smooth[i];
    // Smoothing lowers the top of the hump: the clearance itself wins.
    for (let i = 1; i < pts.length - 1; i++) {
      const required = requiredAt(pts[i].x, pts[i].z);
      if (required !== null && ys[i] < required) ys[i] = required;
    }
  }

  ys[0] = y0;
  ys[pts.length - 1] = y1;
  return { pts, cum, length, halfWidth: width / 2 + side, ys, ownerId };
}

interface ChainPiece {
  edge: GraphEdge;
  /** Points in the direction travelled away from the bridge. */
  pts: WorldPoint[];
}

function lineLength(pts: WorldPoint[]): number {
  let length = 0;
  for (let i = 1; i < pts.length; i++) {
    length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  }
  return length;
}

/** Keep the first `max` metres of a polyline, with an interpolated end point. */
function trimLine(pts: WorldPoint[], max: number): WorldPoint[] {
  if (lineLength(pts) <= max) return pts;
  const out: WorldPoint[] = [{ ...pts[0] }];
  let covered = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const d = Math.hypot(b.x - a.x, b.z - a.z);
    if (covered + d >= max) {
      const t = (max - covered) / Math.max(1e-9, d);
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
      return out;
    }
    out.push({ ...b });
    covered += d;
  }
  return out;
}

/**
 * Follow one side of a bridge along the straightest road, until `limit` metres
 * or a real turn. The road under the bridge does not share a node with it, so
 * only the approaches are gathered.
 */
function approachChain(
  bridge: GraphEdge,
  graph: RoadGraph,
  fromNode: number,
  heading: number,
  limit: number,
): ChainPiece[] {
  const out: ChainPiece[] = [];
  const used = new Set<number>([bridge.id]);
  let node = fromNode;
  let expected = heading;
  let travelled = 0;

  for (let guard = 0; guard < 40 && travelled < limit; guard++) {
    let best: { piece: ChainPiece; score: number } | null = null;
    for (const id of graph.nodes[node]?.edges ?? []) {
      if (used.has(id)) continue;
      const edge = graph.edges[id];
      // A second bridge is a different span: never raise it as an approach.
      if (edge.bridge) continue;
      const pts =
        edge.a === node ? edge.pts : edge.b === node ? [...edge.pts].reverse() : null;
      if (!pts || pts.length < 2) continue;
      const first = pts[0];
      const second = pts[1];
      const turn = Math.abs(
        angleDiffDeg(bearingXZ(second.x - first.x, second.z - first.z), expected),
      );
      if (turn > RAMP_MAX_TURN) continue;
      const score =
        turn +
        (edge.name === bridge.name ? 0 : 12) +
        (edge.highway === bridge.highway ? 0 : 6);
      if (!best || score < best.score) best = { piece: { edge, pts }, score };
    }
    if (!best) break;
    const whole = lineLength(best.piece.pts);
    const remaining = limit - travelled;
    // An OSM way can be kilometres long: take only the ramp length needed, not
    // the whole way, or a short bridge would raise a road for two kilometres.
    const pts = whole > remaining ? trimLine(best.piece.pts, remaining) : best.piece.pts;
    out.push({ edge: best.piece.edge, pts });
    used.add(best.piece.edge.id);
    travelled += lineLength(pts);
    if (whole > remaining || pts.length < 2) break;
    node = best.piece.edge.a === node ? best.piece.edge.b : best.piece.edge.a;
    const last = pts[pts.length - 1];
    const before = pts[pts.length - 2];
    expected = bearingXZ(last.x - before.x, last.z - before.z);
  }
  return out;
}

/**
 * Deck plus its approach ramps. The deck keeps its straight span between the
 * abutments; the clearance over what passes underneath is spread into a ramp at
 * `RAMP_MAX_GRADE`, continued on the approach roads. That is how a real overpass
 * works: the bridge itself is short, the embankments are long.
 */
export function bridgeWorks(
  edge: GraphEdge,
  graph: RoadGraph,
  groundAt: (x: number, z: number) => number | null,
  requiredAt: (x: number, z: number) => number | null,
): BridgeWorks | null {
  if (edge.pts.length < 2) return null;
  const first = edge.pts[0];
  const last = edge.pts[edge.pts.length - 1];
  const y0 = groundAt(first.x, first.z);
  const y1 = groundAt(last.x, last.z);
  if (y0 === null || y1 === null) return null;

  const bridge = resampleCum(edge.pts, 5);
  // `resamplePolyline` drops a tail shorter than half a metre; the deck must
  // end exactly on the abutment, or the ramp starts above the last deck vertex.
  const bridgeTail = bridge.pts[bridge.pts.length - 1];
  if (Math.hypot(bridgeTail.x - last.x, bridgeTail.z - last.z) > 1e-6) {
    bridge.length += Math.hypot(last.x - bridgeTail.x, last.z - bridgeTail.z);
    bridge.pts.push({ ...last });
    bridge.cum.push(bridge.length);
  }
  if (bridge.length < 4) return null;

  // Highest lift the bridge itself needs, to know how long the ramps must be.
  let maxLift = 0;
  for (let i = 0; i < bridge.pts.length; i++) {
    const p = bridge.pts[i];
    const base = y0 + ((y1 - y0) * bridge.cum[i]) / bridge.length;
    const required = requiredAt(p.x, p.z);
    if (required !== null) maxLift = Math.max(maxLift, required - base);
  }
  const limit = Math.min(
    RAMP_MAX_LENGTH,
    Math.max(70, Math.ceil(maxLift / (RAMP_MAX_GRADE / 100)) + 30),
  );

  // Walk both ends away from the bridge, along the road that continues there.
  const n = edge.pts.length;
  const forward = bearingXZ(
    edge.pts[n - 1].x - edge.pts[n - 2].x,
    edge.pts[n - 1].z - edge.pts[n - 2].z,
  );
  const backward = bearingXZ(
    edge.pts[0].x - edge.pts[1].x,
    edge.pts[0].z - edge.pts[1].z,
  );
  const before = approachChain(edge, graph, edge.a, backward, limit);
  const after = approachChain(edge, graph, edge.b, forward, limit);

  // Far side first, then the bridge, then the near side: one chain in the order
  // it is ridden, whatever the edge's own a->b direction. The bridge itself is
  // kept as a straight span; the approaches follow their planned ground.
  const chainPts: WorldPoint[] = [];
  const push = (pts: WorldPoint[]): void => {
    for (const p of pts) {
      const tail = chainPts[chainPts.length - 1];
      if (tail && Math.hypot(p.x - tail.x, p.z - tail.z) < 1e-6) continue;
      chainPts.push(p);
    }
  };
  for (let i = before.length - 1; i >= 0; i--) push([...before[i].pts].reverse());
  const bridgeStart = lineLength(chainPts);
  push(edge.pts);
  const bridgeEnd = lineLength(chainPts);
  for (const piece of after) push(piece.pts);
  if (chainPts.length < 2) return null;

  // Even stations every 3 m over the whole chain. A single chain avoids the
  // short seam stations that two separately resampled ways leave at the bridge
  // joint, where a 10 cm step used to appear as a 17 % bump.
  const chain = resampleCum(chainPts, 3);
  const stations: Array<{ x: number; z: number; s: number; base: number }> = [];
  let missing = false;
  for (let i = 0; i < chain.pts.length; i++) {
    const p = chain.pts[i];
    const s = chain.cum[i];
    const ground = groundAt(p.x, p.z);
    if (ground === null) {
      missing = true;
      continue;
    }
    const onBridge = s >= bridgeStart - 1e-6 && s <= bridgeEnd + 1e-6;
    const run = Math.max(1e-6, bridgeEnd - bridgeStart);
    // The span is straight between the two abutments: the distance along the
    // bridge is divided by its length before it is clamped. Clamping the metres
    // first made the deck flat at y0 and dropped the whole fall at its far end,
    // a 30 to 70 % step at the abutment.
    const base = onBridge
      ? y0 + (y1 - y0) * Math.min(1, Math.max(0, (s - bridgeStart) / run))
      : ground;
    stations.push({ x: p.x, z: p.z, s, base });
  }
  if (missing || stations.length < 2) return null;
  // The two abutments are exact stations: the clearance under a short bridge
  // reaches its own ends, and an interpolated station 16 cm low would put the
  // deck into the road underneath at the abutment face.
  for (const joint of [
    { ...first, s: bridgeStart, base: y0 },
    { ...last, s: bridgeEnd, base: y1 },
  ]) {
    const near = stations.findIndex((station) => Math.abs(station.s - joint.s) < 1e-4);
    if (near >= 0) {
      stations[near] = { ...stations[near], ...joint };
      continue;
    }
    const index = stations.findIndex((station) => station.s > joint.s);
    if (index < 0) stations.push({ ...joint });
    else stations.splice(index, 0, { ...joint });
  }

  // Clearance is read on the bridge itself only. An approach running beside a
  // motorway is not above it: reading the obstacle there lifted the ramp by
  // metres along a road that only passes next to it.
  const lift = stations.map((station) => {
    if (station.s < bridgeStart - 1e-6 || station.s > bridgeEnd + 1e-6) return 0;
    const required = requiredAt(station.x, station.z);
    return required !== null && required > station.base ? required - station.base : 0;
  });

  // Upper envelope of 6 % cones around every required clearance point. The
  // result is >= every requirement, reaches the ground outside the ramp, and
  // never climbs faster than the cap.
  const grade = RAMP_MAX_GRADE / 100;
  const envelope = stations.map((station, i) => {
    let value = 0;
    for (let j = 0; j < stations.length; j++) {
      if (lift[j] <= 0) continue;
      const cone = lift[j] - grade * Math.abs(station.s - stations[j].s);
      if (cone > value) value = cone;
    }
    return value;
  });

  // Round the crest by three samples, then keep the clearance itself: a bridge
  // must not become lower because the ramp is prettier.
  const smoothed = envelope.map((_, i) => {
    const a = envelope[Math.max(0, i - 1)];
    const b = envelope[i];
    const c = envelope[Math.min(envelope.length - 1, i + 1)];
    return (a + b + c) / 3;
  });
  for (let i = 0; i < smoothed.length; i++) {
    if (smoothed[i] < lift[i]) smoothed[i] = lift[i];
    // Fade into the ground where the chain ends before the cone has run out:
    // a raised ribbon stopping at a junction would leave a wall across the road.
    const fromEnd = Math.min(stations[i].s, chain.length - stations[i].s);
    if (fromEnd < RAMP_END_TAPER) {
      const t = 0.5 - 0.5 * Math.cos((Math.PI * fromEnd) / RAMP_END_TAPER);
      smoothed[i] = Math.max(lift[i], smoothed[i] * t);
    }
  }

  const profileS = stations.map((station) => station.s);
  const profileY = stations.map((station, i) => station.base + smoothed[i]);
  const at = (s: number): number => valueAt(profileS, profileY, s);

  const deck: BridgeDeck = {
    pts: bridge.pts,
    cum: bridge.cum,
    length: bridge.length,
    halfWidth: edge.width / 2 + DECK_SIDE,
    ys: bridge.cum.map((s) => at(bridgeStart + s)),
    ownerId: edge.id,
  };

  const ramps: RoadRamp[] = [];
  const startJoint = { ...edge.pts[0] };
  const endJoint = { ...edge.pts[edge.pts.length - 1] };
  const beforeStations = stations.filter((station) => station.s < bridgeStart - 1e-6);
  const afterStations = stations.filter((station) => station.s > bridgeEnd + 1e-6);
  // The joints are put back exactly: the decks read `at(bridgeStart)` and
  // `at(bridgeEnd)`, so the ramps must start on the same two heights.
  beforeStations.push({
    ...startJoint,
    s: bridgeStart,
    base: groundAt(startJoint.x, startJoint.z) ?? y0,
  });
  afterStations.unshift({
    ...endJoint,
    s: bridgeEnd,
    base: groundAt(endJoint.x, endJoint.z) ?? y1,
  });
  const beforeEdge = before.length > 0 ? before[before.length - 1].edge : edge;
  const afterEdge = after.length > 0 ? after[0].edge : edge;
  // A road that passes under the bridge belongs to none of these edges: its
  // shelf must win over this ramp, or the underpass climbs the embankment.
  // A road that joins the approach at a junction (the N13 slip road at the
  // D902 bridge) shares its node and level: it is not a road underneath, so
  // its shelf must not cancel the ramp either.
  const chainIds = new Set([
    ...before.map((piece) => piece.edge.id),
    edge.id,
    ...after.map((piece) => piece.edge.id),
  ]);
  for (const id of [...chainIds]) {
    const linked = graph.edges[id];
    for (const node of [linked.a, linked.b]) {
      for (const other of graph.nodes[node]?.edges ?? []) chainIds.add(other);
    }
  }
  const chainEdgeIds = Array.from(chainIds);
  if (beforeStations.length >= 2) {
    ramps.push({
      edgeId: beforeEdge.id,
      edgeIds: chainEdgeIds,
      pts: beforeStations.map((station) => ({ x: station.x, z: station.z })),
      ys: beforeStations.map((station) => at(station.s)),
      halfWidth: beforeEdge.width / 2 + 0.3,
    });
  }
  if (afterStations.length >= 2) {
    ramps.push({
      edgeId: afterEdge.id,
      edgeIds: chainEdgeIds,
      pts: afterStations.map((station) => ({ x: station.x, z: station.z })),
      ys: afterStations.map((station) => at(station.s)),
      halfWidth: afterEdge.width / 2 + 0.3,
    });
  }
  // Near the abutment the planned ground can step by a few decimetres (the
  // bridge edge has no shelf). Reading it raw put a 31 % bump right at the end
  // of the ramp; the profile is now slope-limited away from the joint, which
  // stays exactly on the deck height.
  const gradeLimit = RAMP_MAX_GRADE / 100;
  for (const ramp of ramps) {
    const firstIsJoint = Math.hypot(
      ramp.pts[0].x - endJoint.x,
      ramp.pts[0].z - endJoint.z,
    ) < 0.01;
    if (firstIsJoint) {
      for (let i = 1; i < ramp.ys.length; i++) {
        const ds = Math.hypot(
          ramp.pts[i].x - ramp.pts[i - 1].x,
          ramp.pts[i].z - ramp.pts[i - 1].z,
        );
        const max = gradeLimit * ds;
        const delta = ramp.ys[i] - ramp.ys[i - 1];
        if (Math.abs(delta) > max) {
          ramp.ys[i] = ramp.ys[i - 1] + Math.sign(delta) * max;
        }
      }
    } else {
      for (let i = ramp.ys.length - 2; i >= 0; i--) {
        const ds = Math.hypot(
          ramp.pts[i].x - ramp.pts[i + 1].x,
          ramp.pts[i].z - ramp.pts[i + 1].z,
        );
        const max = gradeLimit * ds;
        const delta = ramp.ys[i] - ramp.ys[i + 1];
        if (Math.abs(delta) > max) {
          ramp.ys[i] = ramp.ys[i + 1] + Math.sign(delta) * max;
        }
      }
    }
  }

  return { deck, ramps };
}

interface Resampled {
  pts: WorldPoint[];
  cum: number[];
  length: number;
}

function resampleCum(line: WorldPoint[], step: number): Resampled {
  const pts = resamplePolyline(line, step);
  const cum: number[] = [0];
  let length = 0;
  for (let i = 1; i < pts.length; i++) {
    length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    cum.push(length);
  }
  return { pts, cum, length };
}

/** Piecewise-linear reading of a profile, clamped at both ends. */
function valueAt(s: readonly number[], y: readonly number[], target: number): number {
  if (target <= s[0]) return y[0];
  const last = s.length - 1;
  if (target >= s[last]) return y[last];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (s[mid] <= target) lo = mid;
    else hi = mid;
  }
  const span = s[hi] - s[lo];
  if (span <= 1e-9) return y[hi];
  return y[lo] + ((y[hi] - y[lo]) * (target - s[lo])) / span;
}

/** Height of the deck at a world point, or null when the point is off the deck. */
export function deckHeightAt(
  deck: BridgeDeck,
  x: number,
  z: number,
  margin = 0,
): number | null {
  const limit = deck.halfWidth + margin;
  const pts = deck.pts;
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
  return deck.ys[bestI] + (deck.ys[bestI + 1] - deck.ys[bestI]) * bestT;
}

/** Sample a deck at arc length `s`; used for piers, abutments and rails. */
export function deckSampleAt(deck: BridgeDeck, s: number): DeckSample {
  const target = Math.max(0, Math.min(deck.length, s));
  let i = 0;
  while (i < deck.pts.length - 2 && deck.cum[i + 1] < target) i++;
  const a = deck.pts[i];
  const b = deck.pts[i + 1];
  const span = deck.cum[i + 1] - deck.cum[i];
  const t = span > 1e-6 ? (target - deck.cum[i]) / span : 0;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz) || 1;
  return {
    x: a.x + dx * t,
    z: a.z + dz * t,
    y: deck.ys[i] + (deck.ys[i + 1] - deck.ys[i]) * t,
    tx: dx / len,
    tz: dz / len,
  };
}
