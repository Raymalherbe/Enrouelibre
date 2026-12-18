// Railway tracks: ballast, sleepers and two steel rails, from the OSM
// `railway=*` ways. A rail way tagged `bridge=yes` gets a concrete deck with
// parapets and supports, lifted over the road, the river or the other line it
// crosses, so a bridge above a railway and a railway above a road both read as
// real structures.
//
// One merged mesh, like the bridges: no per-sleeper draw call.

import * as THREE from 'three';
import { BridgeDeck, deckForLine, deckSampleAt } from './decks';
import { HeightField } from './height';
import { angleDiffDeg, bearingXZ, LocalProjection, WorldPoint } from './geo';
import { RawWay } from './osm';
import { resamplePolyline, tangentAt } from './polyline';
import { addBox, RGB } from './bridges';
import { UnderWorld } from './under';

/** Ballast shoulder on each side of the track axis. */
const BALLAST_HALF = 1.9;
/** Half of the standard gauge (1.435 m between rail inner faces). */
const GAUGE_HALF = 0.7175;
const RAIL_HALF_WIDTH = 0.045;
/** A sleeper every this many metres. */
const SLEEPER_STEP = 0.95;
/** Carriageway-equivalent width given to `deckForLine` for a rail bridge. */
const DECK_WIDTH = 4.2;
/**
 * Length over which the ballast slope opens out from the bridge abutment. At
 * the bridge the slope is held to the track width, like a real wing wall: a
 * full-width slope there covered the road passing underneath.
 */
const WING_LENGTH = 14;
/** A pier every this many metres, when the deck is high enough. */
const PIER_SPACING = 26;
const PIER_END_CLEARANCE = 10;
const PIER_MIN_HEIGHT = 3;
/** Slab thickness of a railway deck, in metres. */
const DECK_THICKNESS = 0.85;

const BALLAST: RGB = [0.4, 0.36, 0.31];
const BALLAST_SIDE: RGB = [0.33, 0.3, 0.26];
const SLEEPER: RGB = [0.22, 0.18, 0.15];
const STEEL: RGB = [0.6, 0.61, 0.64];
const CONCRETE: RGB = [0.42, 0.41, 0.39];
const CONCRETE_DARK: RGB = [0.3, 0.3, 0.29];
const PARAPET: RGB = [0.45, 0.44, 0.42];

interface Station {
  x: number;
  z: number;
  y: number;
  tx: number;
  tz: number;
  /** Arc length along the chain; used to skip the bridge sections. */
  s?: number;
}

interface RailItem {
  way: RawWay;
  pts: WorldPoint[];
  bridge: boolean;
  tram: boolean;
}

interface Point3 {
  x: number;
  y: number;
  z: number;
}

function isBridge(tags: Record<string, string>): boolean {
  const value = tags.bridge;
  return value !== undefined && value !== 'no' && value !== 'false' && value !== '0';
}

/** Ground stations, dropping the samples whose DEM is not loaded. */
function groundStations(pts: WorldPoint[], hf: HeightField): Station[] {
  const kept: WorldPoint[] = [];
  const heights: number[] = [];
  for (const p of pts) {
    const h = hf.groundAt(p.x, p.z);
    if (h === null) continue;
    kept.push(p);
    heights.push(h);
  }
  const out: Station[] = [];
  for (let i = 0; i < kept.length; i++) {
    const t = tangentAt(kept, i);
    out.push({ x: kept[i].x, z: kept[i].z, y: heights[i], tx: t.x, tz: t.z });
  }
  return out;
}


export class RailLayer {
  readonly group = new THREE.Group();
  private meshes: THREE.Mesh[] = [];
  private geometries: THREE.BufferGeometry[] = [];
  private material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.82,
    metalness: 0.12,
    side: THREE.DoubleSide,
  });

  constructor() {
    this.group.name = 'rails';
  }

  build(
    ways: RawWay[],
    proj: LocalProjection,
    hf: HeightField,
    under?: UnderWorld,
  ): void {
    this.dispose();
    this.append(ways, proj, hf, under);
  }

  /** Add the rails of a new tile; the meshes of earlier tiles stay in place. */
  append(
    ways: RawWay[],
    proj: LocalProjection,
    hf: HeightField,
    under?: UnderWorld,
  ): void {
    if (ways.length === 0) return;
    const positions: number[] = [];
    const colors: number[] = [];

    const items: RailItem[] = [];
    for (const way of ways) {
      if (way.coords.length < 2) continue;
      items.push({
        way,
        pts: way.coords.map((c) => proj.toWorld(c.lon, c.lat)),
        bridge: isBridge(way.tags),
        tram: way.tags.railway === 'tram',
      });
    }

    // Rails are built by continuous chains, not by isolated ways. A bridge is
    // usually a 10 m `bridge=yes` way between two long ways: lifting it alone
    // made the track climb at 90° inside those ten metres. The chain lets the
    // ramp run along the neighbouring ways at 6 %, like the road ramps.
    const used = new Set<number>();
    const chains = buildRailChains(items, used);
    for (const chain of chains) this.addChain(chain, hf, under, positions, colors);

    // Trams stay in the asphalt and keep their ground profile.
    for (let i = 0; i < items.length; i++) {
      if (used.has(i) || !items[i].tram) continue;
      const stations = groundStations(resamplePolyline(items[i].pts, 3), hf);
      if (stations.length >= 2) this.addTrack(stations, true, positions, colors);
      used.add(i);
    }
    for (let i = 0; i < items.length; i++) {
      if (used.has(i)) continue;
      const stations = groundStations(resamplePolyline(items[i].pts, 3), hf);
      if (stations.length >= 2) this.addTrack(stations, false, positions, colors);
    }

    if (positions.length === 0) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.name = 'rail-tracks';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.group.add(mesh);
    this.meshes.push(mesh);
    this.geometries.push(geometry);
  }

  /**
   * One continuous rail chain: track, ballast embankment on the raised
   * approaches, and a deck over each bridge. Heights are spread along the
   * chain at 6 %, so the rails reach a bridge over tens of metres instead of
   * climbing at 90° inside a ten-metre bridge way.
   */
  private addChain(
    chain: RailItem[],
    hf: HeightField,
    under: UnderWorld | undefined,
    positions: number[],
    colors: number[],
  ): void {
    const line: WorldPoint[] = [];
    const starts: number[] = [];
    let total = 0;
    for (const item of chain) {
      starts.push(total);
      for (const p of item.pts) {
        const tail = line[line.length - 1];
        if (!tail || Math.hypot(p.x - tail.x, p.z - tail.z) > 1e-6) line.push(p);
      }
      total += lineLength(item.pts);
    }
    if (line.length < 2) return;

    const chainLine = resampleCum(line, 3);
    const grounds = chainLine.pts.map((p) => hf.groundAt(p.x, p.z));
    if (grounds.some((h) => h === null)) return;
    const ground = grounds as number[];

    const bridges: Array<{ deck: BridgeDeck; start: number; end: number }> = [];
    const lifts: Array<{ s: number; lift: number }> = [];
    for (let i = 0; i < chain.length; i++) {
      const item = chain[i];
      if (!item.bridge) continue;
      const start = starts[i];
      // The clearance is the opening under the slab, so the rail top must also
      // clear the slab itself. Without it a road under a rail bridge keeps only
      // 4.2 m less 0.85 m: a 3.3 m slot no lorry could pass.
      const lowest = under ? under.forRail(item.way.id) : null;
      const requiredAt = lowest
        ? (x: number, z: number) => {
            const need = lowest(x, z);
            return need === null ? null : need + DECK_THICKNESS;
          }
        : undefined;
      const local = deckForLine(
        smoothLine(item.pts),
        DECK_WIDTH,
        (x, z) => hf.groundAt(x, z),
        0.4,
        requiredAt,
      );
      if (!local) continue;
      // A level crossing or a culvert is not a viaduct: no deck, no ramp.
      const mid = deckSampleAt(local, local.length / 2);
      const midGround = hf.groundAt(mid.x, mid.z);
      if (midGround !== null && mid.y - midGround < 1.2) continue;
      bridges.push({ deck: local, start, end: start + lineLength(item.pts) });
      for (let j = 0; j < local.pts.length; j++) {
        const p = local.pts[j];
        const g = hf.groundAt(p.x, p.z);
        if (g === null) continue;
        const lift = local.ys[j] - g;
        if (lift > 0.05) lifts.push({ s: start + local.cum[j], lift });
      }
    }

    // Upper envelope of 6 % cones around every raised deck point: the rails
    // rise before the bridge and come down after it, never faster than a train
    // could climb.
    const grade = 0.06;
    const profile = chainLine.cum.map((s) => {
      let value = 0;
      for (const l of lifts) value = Math.max(value, l.lift - grade * Math.abs(s - l.s));
      return value;
    });
    const stationY = chainLine.pts.map((_, i) => ground[i] + profile[i]);
    const stations: Station[] = chainLine.pts.map((p, i) => {
      const t = tangentAt(chainLine.pts, i);
      return {
        x: p.x,
        z: p.z,
        y: stationY[i],
        tx: t.x,
        tz: t.z,
        s: chainLine.cum[i],
      };
    });
    this.addTrack(stations, false, positions, colors);
    this.addEmbankment(
      stations,
      ground,
      bridges.map((b) => [b.start, b.end] as [number, number]),
      positions,
      colors,
    );

    for (const bridge of bridges) {
      const ys = bridge.deck.cum.map((s) => valueAt(chainLine.cum, stationY, bridge.start + s));
      const raised: BridgeDeck = {
        pts: bridge.deck.pts,
        cum: bridge.deck.cum,
        length: bridge.deck.length,
        halfWidth: bridge.deck.halfWidth,
        ys,
        ownerId: null,
      };
      this.addDeck(raised, hf, positions, colors);
    }
  }

  /**
   * Ballast slopes down to the ground on the raised approach; without them the
   * new rail ramp would float over the meadow. The bridge sections are left to
   * their concrete deck.
   */
  private addEmbankment(
    st: Station[],
    ground: number[],
    bridges: Array<[number, number]>,
    positions: number[],
    colors: number[],
  ): void {
    /** Distance from the nearest bridge end, 0 on the span itself. */
    const clearOfBridge = (s: number): number => {
      let best = Infinity;
      for (const [a, b] of bridges) {
        if (s >= a && s <= b) return 0;
        best = Math.min(best, Math.abs(s - a), Math.abs(s - b));
      }
      return best;
    };
    for (let i = 0; i < st.length - 1; i++) {
      const s = st[i].s ?? 0;
      const s1 = st[i + 1].s ?? s;
      // A segment that reaches a deck is left to that deck and its abutment:
      // the wedge it made ran into the opening and hid the road under it.
      if (bridges.some(([a, b]) => s1 >= a - 0.5 && s <= b + 0.5)) continue;
      const lift0 = st[i].y - ground[i];
      const lift1 = st[i + 1].y - ground[i + 1];
      if (Math.max(lift0, lift1) < 0.4) continue;
      // The slope opens out over WING_LENGTH: narrow at the abutment, full
      // width further away.
      const wing0 = Math.min(1, clearOfBridge(s) / WING_LENGTH);
      const wing1 = Math.min(1, clearOfBridge(s1) / WING_LENGTH);
      for (const side of [1, -1] as const) {
        const foot0 = BALLAST_HALF + Math.min(7, Math.max(0, lift0) * 1.6) * wing0;
        const foot1 = BALLAST_HALF + Math.min(7, Math.max(0, lift1) * 1.6) * wing1;
        const aTop = offset(st[i], side * BALLAST_HALF, st[i].y - 0.12);
        const bTop = offset(st[i + 1], side * BALLAST_HALF, st[i + 1].y - 0.12);
        const aBot = offset(st[i], side * foot0, ground[i] - 0.15);
        const bBot = offset(st[i + 1], side * foot1, ground[i + 1] - 0.15);
        quad(positions, colors, aTop, bTop, bBot, aBot, BALLAST_SIDE);
      }
    }
  }

  /** Ballast, sleepers and two rails along a line of stations. */
  private addTrack(
    st: Station[],
    tram: boolean,
    positions: number[],
    colors: number[],
  ): void {
    const width = tram ? 0.06 : BALLAST_HALF;
    if (!tram) {
      // Ballast bed: a flat top with two short shoulders.
      for (let i = 0; i < st.length - 1; i++) {
        const a = st[i];
        const b = st[i + 1];
        const aL = offset(a, width, a.y + 0.1);
        const aR = offset(a, -width, a.y + 0.1);
        const bL = offset(b, width, b.y + 0.1);
        const bR = offset(b, -width, b.y + 0.1);
        const aLd = { ...aL, y: a.y - 0.22 };
        const aRd = { ...aR, y: a.y - 0.22 };
        const bLd = { ...bL, y: b.y - 0.22 };
        const bRd = { ...bR, y: b.y - 0.22 };
        quad(positions, colors, aL, bL, bR, aR, BALLAST);
        quad(positions, colors, aLd, aL, aR, aRd, BALLAST_SIDE);
        quad(positions, colors, bL, bLd, bRd, bR, BALLAST_SIDE);
      }

      // Sleepers, spaced along the arc so bends keep their rhythm.
      let arc = 0;
      for (let i = 0; i < st.length - 1; i++) {
        const a = st[i];
        const b = st[i + 1];
        const seg = Math.hypot(b.x - a.x, b.z - a.z);
        if (seg < 1e-4) continue;
        let s = SLEEPER_STEP - arc;
        while (s <= seg) {
          const t = s / seg;
          const x = a.x + (b.x - a.x) * t;
          const z = a.z + (b.z - a.z) * t;
          const y = a.y + (b.y - a.y) * t;
          const tx = a.tx + (b.tx - a.tx) * t;
          const tz = a.tz + (b.tz - a.tz) * t;
          const len = Math.hypot(tx, tz) || 1;
          const nx = -tz / len;
          const nz = tx / len;
          const half = 1.28;
          const along = 0.11;
          const cx = x + (tx / len) * 0;
          const cz = z + (tz / len) * 0;
          quad(
            positions,
            colors,
            { x: cx + (tx / len) * along - nx * half, y: y + 0.19, z: cz + (tz / len) * along - nz * half },
            { x: cx + (tx / len) * along + nx * half, y: y + 0.19, z: cz + (tz / len) * along + nz * half },
            { x: cx - (tx / len) * along + nx * half, y: y + 0.19, z: cz - (tz / len) * along + nz * half },
            { x: cx - (tx / len) * along - nx * half, y: y + 0.19, z: cz - (tz / len) * along - nz * half },
            SLEEPER,
          );
          s += SLEEPER_STEP;
        }
        arc = (arc + seg) % SLEEPER_STEP;
      }
    }

    // Two rails: a bright top and a dark side, enough to read as steel.
    // A tram rail lies in the asphalt: the road ribbon is 22 cm above the
    // shelf, so the rail top has to clear it or the street hides the track.
    const railTop = tram ? 0.24 : 0.3;
    for (const side of [1, -1] as const) {
      const off = side * GAUGE_HALF;
      for (let i = 0; i < st.length - 1; i++) {
        const a = st[i];
        const b = st[i + 1];
        const aIn = offset(a, off - RAIL_HALF_WIDTH, a.y + railTop);
        const aOut = offset(a, off + RAIL_HALF_WIDTH, a.y + railTop);
        const bIn = offset(b, off - RAIL_HALF_WIDTH, b.y + railTop);
        const bOut = offset(b, off + RAIL_HALF_WIDTH, b.y + railTop);
        quad(positions, colors, aIn, bIn, bOut, aOut, STEEL);
        const aLow = { ...aIn, y: a.y + railTop - 0.11 };
        const bLow = { ...bIn, y: b.y + railTop - 0.11 };
        quad(positions, colors, aLow, bLow, bIn, aIn, CONCRETE_DARK);
      }
    }
  }

  /** Concrete slab, parapets and supports under a railway bridge. */
  private addDeck(
    deck: BridgeDeck,
    hf: HeightField,
    positions: number[],
    colors: number[],
  ): void {
    const half = deck.halfWidth;
    for (let i = 0; i < deck.pts.length - 1; i++) {
      const j = i + 1;
      const topI = deck.ys[i];
      const topJ = deck.ys[j];
      const botI = topI - DECK_THICKNESS;
      const botJ = topJ - DECK_THICKNESS;
      const ti = tangentAt(deck.pts, i);
      const tj = tangentAt(deck.pts, j);
      const lTopI = { x: deck.pts[i].x - ti.z * half, y: topI, z: deck.pts[i].z + ti.x * half };
      const lTopJ = { x: deck.pts[j].x - tj.z * half, y: topJ, z: deck.pts[j].z + tj.x * half };
      const rTopI = { x: deck.pts[i].x + ti.z * half, y: topI, z: deck.pts[i].z - ti.x * half };
      const rTopJ = { x: deck.pts[j].x + tj.z * half, y: topJ, z: deck.pts[j].z - tj.x * half };
      const lBotI = { ...lTopI, y: botI };
      const lBotJ = { ...lTopJ, y: botJ };
      const rBotI = { ...rTopI, y: botI };
      const rBotJ = { ...rTopJ, y: botJ };
      quad(positions, colors, lTopI, lTopJ, rTopJ, rTopI, CONCRETE);
      quad(positions, colors, lBotI, rBotI, rBotJ, lBotJ, CONCRETE_DARK);
      quad(positions, colors, lTopI, lBotI, lBotJ, lTopJ, CONCRETE_DARK);
      quad(positions, colors, rTopI, rTopJ, rBotJ, rBotI, CONCRETE_DARK);

      // Parapets: low walls on both edges, above the deck.
      for (const side of [1, -1] as const) {
        const inner = half - 0.28;
        const outer = half;
        const iTopI = { x: deck.pts[i].x - ti.z * side * inner, y: topI, z: deck.pts[i].z + ti.x * side * inner };
        const iTopJ = { x: deck.pts[j].x - tj.z * side * inner, y: topJ, z: deck.pts[j].z + tj.x * side * inner };
        const oTopI = { x: deck.pts[i].x - ti.z * side * outer, y: topI, z: deck.pts[i].z + ti.x * side * outer };
        const oTopJ = { x: deck.pts[j].x - tj.z * side * outer, y: topJ, z: deck.pts[j].z + tj.x * side * outer };
        const iUpI = { ...iTopI, y: topI + 0.95 };
        const iUpJ = { ...iTopJ, y: topJ + 0.95 };
        const oUpI = { ...oTopI, y: topI + 0.95 };
        const oUpJ = { ...oTopJ, y: topJ + 0.95 };
        quad(positions, colors, iTopI, iTopJ, iUpJ, iUpI, PARAPET);
        quad(positions, colors, oTopI, oUpI, oUpJ, oTopJ, PARAPET);
        quad(positions, colors, iUpI, iUpJ, oUpJ, oUpI, PARAPET);
      }
    }

    // Abutments at both ends, then a pier under each long span.
    const abutment = (s: number): void => {
      const p = deckSampleAt(deck, s);
      const top = p.y - 0.8;
      const ground = hf.groundAt(p.x, p.z);
      if (ground === null || top <= ground + 0.15) return;
      addBox(positions, colors, p.x, p.z, p.tx, p.tz, 2.4, half * 2 - 0.2, ground - 0.8, top, CONCRETE_DARK);
    };
    abutment(0.8);
    abutment(deck.length - 0.8);
    let index = 0;
    for (let s = PIER_SPACING * 0.6; s < deck.length - PIER_END_CLEARANCE; s += PIER_SPACING) {
      if (index++ > 8) break;
      if (s < PIER_END_CLEARANCE) continue;
      const p = deckSampleAt(deck, s);
      const top = p.y - 0.8;
      const ground = hf.groundAt(p.x, p.z);
      if (ground === null || top - ground < PIER_MIN_HEIGHT) continue;
      addBox(positions, colors, p.x, p.z, p.tx, p.tz, 1.25, 2.4, ground - 0.6, top, CONCRETE_DARK);
    }
  }

  dispose(): void {
    for (const mesh of this.meshes) this.group.remove(mesh);
    for (const geometry of this.geometries) geometry.dispose();
    this.meshes = [];
    this.geometries = [];
  }

  destroy(): void {
    this.dispose();
    this.material.dispose();
  }
}

function samePoint(a: WorldPoint, b: WorldPoint): boolean {
  return Math.hypot(a.x - b.x, a.z - b.z) < 0.02;
}

function lineLength(pts: WorldPoint[]): number {
  let length = 0;
  for (let i = 1; i < pts.length; i++) {
    length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  }
  return length;
}

interface Resampled {
  pts: WorldPoint[];
  cum: number[];
}

function resampleCum(line: WorldPoint[], step: number): Resampled {
  const pts = resamplePolyline(line, step);
  const cum: number[] = [0];
  let length = 0;
  for (let i = 1; i < pts.length; i++) {
    length += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    cum.push(length);
  }
  return { pts, cum };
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

/**
 * Group rail ways into continuous chains by shared endpoints, always taking
 * the straightest continuation at a junction. A bridge is then a small piece
 * of a long chain, which is what lets its ramp spread.
 */
function buildRailChains(items: RailItem[], used: Set<number>): RailItem[][] {
  const byEnd = new Map<string, number[]>();
  const keyOf = (p: WorldPoint): string => `${p.x.toFixed(5)},${p.z.toFixed(5)}`;
  items.forEach((item, index) => {
    if (item.tram) return;
    for (const p of [item.pts[0], item.pts[item.pts.length - 1]]) {
      const key = keyOf(p);
      const list = byEnd.get(key);
      if (list) list.push(index);
      else byEnd.set(key, [index]);
    }
  });

  const chains: RailItem[][] = [];
  for (let seed = 0; seed < items.length; seed++) {
    if (used.has(seed) || items[seed].tram) continue;
    used.add(seed);
    const chain: RailItem[] = [items[seed]];
    extendRailChain(chain, false, items, used, byEnd);
    extendRailChain(chain, true, items, used, byEnd);
    chains.push(chain);
  }
  return chains;
}

function extendRailChain(
  chain: RailItem[],
  atStart: boolean,
  items: RailItem[],
  used: Set<number>,
  byEnd: Map<string, number[]>,
): void {
  const keyOf = (p: WorldPoint): string => `${p.x.toFixed(5)},${p.z.toFixed(5)}`;
  for (let guard = 0; guard < 20; guard++) {
    const item = atStart ? chain[0] : chain[chain.length - 1];
    const pts = item.pts;
    const end = atStart ? pts[0] : pts[pts.length - 1];
    const prev = atStart ? pts[1] : pts[pts.length - 2];
    if (!prev) return;
    const outward = bearingXZ(end.x - prev.x, end.z - prev.z);

    let best: { index: number; pts: WorldPoint[]; turn: number } | null = null;
    for (const index of byEnd.get(keyOf(end)) ?? []) {
      if (used.has(index)) continue;
      const candidate = items[index];
      if (candidate.tram) continue;
      const forward = samePoint(candidate.pts[0], end)
        ? candidate.pts
        : [...candidate.pts].reverse();
      if (!samePoint(forward[0], end) || forward.length < 2) continue;
      const turn = Math.abs(
        angleDiffDeg(bearingXZ(forward[1].x - forward[0].x, forward[1].z - forward[0].z), outward),
      );
      if (turn > 55) continue;
      if (!best || turn < best.turn) best = { index, pts: forward, turn };
    }
    if (!best) return;
    used.add(best.index);
    const oriented = atStart ? [...best.pts].reverse() : best.pts;
    const next: RailItem = { ...items[best.index], pts: oriented };
    if (atStart) chain.unshift(next);
    else chain.push(next);
  }
}

/**
 * Round the corners of a rail line before decking it: an OSM rail bridge is
 * often split at a sharp node, and a deck that follows the raw V looks like a
 * folded slab. Two Chaikin passes keep the ends and turn the V into a curve.
 */
function smoothLine(pts: WorldPoint[], passes = 2): WorldPoint[] {
  let out = pts;
  for (let pass = 0; pass < passes; pass++) {
    if (out.length < 3) return out;
    const next: WorldPoint[] = [out[0]];
    for (let i = 0; i < out.length - 1; i++) {
      const a = out[i];
      const b = out[i + 1];
      next.push({ x: a.x * 0.75 + b.x * 0.25, z: a.z * 0.75 + b.z * 0.25 });
      next.push({ x: a.x * 0.25 + b.x * 0.75, z: a.z * 0.25 + b.z * 0.75 });
    }
    next.push(out[out.length - 1]);
    out = next;
  }
  return out;
}

function offset(st: Station, off: number, y: number): Point3 {
  return { x: st.x - st.tz * off, y, z: st.z + st.tx * off };
}

function quad(
  positions: number[],
  colors: number[],
  a: Point3,
  b: Point3,
  c: Point3,
  d: Point3,
  color: RGB,
): void {
  tri(positions, colors, a, b, c, color);
  tri(positions, colors, a, c, d, color);
}

function tri(
  positions: number[],
  colors: number[],
  a: Point3,
  b: Point3,
  c: Point3,
  color: RGB,
): void {
  for (const p of [a, b, c]) {
    positions.push(p.x, p.y, p.z);
    colors.push(color[0], color[1], color[2]);
  }
}
