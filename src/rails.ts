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
import { LocalProjection, WorldPoint } from './geo';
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
/** A pier every this many metres, when the deck is high enough. */
const PIER_SPACING = 26;
const PIER_END_CLEARANCE = 10;
const PIER_MIN_HEIGHT = 3;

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

/** Stations of a deck: the rail follows the deck level, not the DEM. */
function deckStations(deck: BridgeDeck): Station[] {
  const out: Station[] = [];
  for (let i = 0; i < deck.pts.length; i++) {
    const t = tangentAt(deck.pts, i);
    out.push({ x: deck.pts[i].x, z: deck.pts[i].z, y: deck.ys[i], tx: t.x, tz: t.z });
  }
  return out;
}

export class RailLayer {
  readonly group = new THREE.Group();
  private mesh: THREE.Mesh | null = null;
  private geometry: THREE.BufferGeometry | null = null;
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
    const positions: number[] = [];
    const colors: number[] = [];

    for (const way of ways) {
      if (way.coords.length < 2) continue;
      const line = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      const tram = way.tags.railway === 'tram';
      let deck: BridgeDeck | null = null;
      if (!tram && isBridge(way.tags)) {
        deck = deckForLine(
          smoothLine(line),
          DECK_WIDTH,
          (x, z) => hf.groundAt(x, z),
          0.4,
          under ? under.forRail(way.id) : undefined,
        );
      }
      // A `bridge=yes` rail way whose deck sits on the ground is a level
      // crossing or a culvert, not a viaduct: drawing a slab and parapets there
      // would wall off the road. Keep the deck only when it really rises.
      if (deck) {
        const mid = deckSampleAt(deck, deck.length / 2);
        const ground = hf.groundAt(mid.x, mid.z);
        if (ground !== null && mid.y - ground < 1.2) deck = null;
      }

      let stations: Station[];
      if (deck) {
        stations = deckStations(deck);
        this.addDeck(deck, hf, positions, colors);
      } else {
        stations = groundStations(resamplePolyline(line, 3), hf);
      }
      if (stations.length >= 2) this.addTrack(stations, tram, positions, colors);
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
    this.mesh = mesh;
    this.geometry = geometry;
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
      const botI = topI - 0.85;
      const botJ = topJ - 0.85;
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
    if (this.mesh) {
      this.group.remove(this.mesh);
      this.mesh = null;
    }
    this.geometry?.dispose();
    this.geometry = null;
  }

  destroy(): void {
    this.dispose();
    this.material.dispose();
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
