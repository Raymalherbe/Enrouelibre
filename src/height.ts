// Terrain height sampling shared by the terrain mesh, the roads, the props and
// the rider: everything must read the same DEM so nothing floats or sinks.

import { BridgeDeck, deckHeightAt, RoadRamp } from './decks';
import { ElevationService } from './elevation';
import { GeoPoint, LocalProjection, WorldPoint, bearingXZ } from './geo';
import type { GpxElevation } from './gpxelev';
import { TunnelSpan, tunnelDarknessOf, tunnelPointAt } from './tunnels';

/** Spatial cell of the bridge-deck lookup, in metres. */
const DECK_CELL = 48;
/** Spatial cell of the road-shelf lookup, in metres. */
const SHELF_CELL = 48;
/** Spatial cell of the river-bed lookup, in metres. */
const RIVER_CELL = 64;
/** The bank rises from the bed to the natural ground over this distance. */
const RIVER_BANK = 35;
/** Bed under the water line: the ribbon is drawn 18 cm over this. */
const RIVER_DEPTH = 0.6;
/**
 * The terrain blends from the road level to the natural ground over this. Wide
 * enough for the road level to sit a few metres off the DEM at a hairpin
 * without leaving a wall along the carriageway.
 */
export const SHELF_APRON = 10;
/**
 * Flat half width of the cut made at an underpass. The terrain mesh is sampled
 * every few metres: a cut only as wide as the carriageway was bridged over by
 * the ground, which then covered the road. A real underpass has a flat bottom
 * wide enough for the ground to follow it.
 */
const CUT_HALF = 13;
/** The cut opens back to the natural ground over this distance from the dip. */
const CUT_REACH = 34;

/**
 * A stretch of road level, cut into the terrain as a flat shelf. A mountain
 * road is a bench: the hillside above it rises, the one below falls, and the
 * carriageway itself is level across. Sampling the DEM left and right of the
 * centreline made the ribbon bank with the hillside instead (up to 40° on the
 * Alpe d'Huez switchbacks), so the road level is registered here and the
 * terrain is pulled onto it.
 */
export interface RoadShelf {
  edgeId: number;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  /** Road level at the first and at the last point of the segment. */
  y0: number;
  y1: number;
  /** Half width of the carriageway plus its kerb. */
  halfWidth: number;
  /** Shelf of the road cut by an underpass: the terrain must follow it. */
  cut?: boolean;
}

interface RiverSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  half: number;
  bed: number;
}

interface RampSegment {
  edgeIds: number[];
  ax: number;
  az: number;
  bx: number;
  bz: number;
  y0: number;
  y1: number;
  halfWidth: number;
}

export class HeightField {
  private decks: BridgeDeck[] = [];
  private deckCells = new Map<string, number[]>();
  private tunnelSpans: TunnelSpan[] = [];
  private tunnelCells = new Map<string, number[]>();
  private shelves: RoadShelf[] = [];
  private shelfCells = new Map<string, number[]>();
  private rampSegments: RampSegment[] = [];
  private rampCells = new Map<string, number[]>();
  private riverSegments: RiverSegment[] = [];
  private riverCells = new Map<string, number[]>();
  private gpxElev: GpxElevation | null = null;

  constructor(
    private elev: ElevationService,
    private proj: LocalProjection,
  ) {}

  /**
   * Saved GPX traces: the road shelves take their altitudes, and the land
   * around them takes the GPX datum so the road does not sit in a trench.
   */
  setGpxElevation(elev: GpxElevation | null): void {
    this.gpxElev = elev;
  }

  /**
   * Register the bridge decks. The ground stays the DEM: buildings and water
   * keep reading `groundAt`, while the roads and the rider read `at` and
   * therefore ride on the deck.
   */
  private indexDeck(deck: BridgeDeck, index: number): void {
    const pad = deck.halfWidth + 1;
    for (let i = 0; i < deck.pts.length - 1; i++) {
      const a = deck.pts[i];
      const b = deck.pts[i + 1];
      const x0 = Math.floor((Math.min(a.x, b.x) - pad) / DECK_CELL);
      const x1 = Math.floor((Math.max(a.x, b.x) + pad) / DECK_CELL);
      const z0 = Math.floor((Math.min(a.z, b.z) - pad) / DECK_CELL);
      const z1 = Math.floor((Math.max(a.z, b.z) + pad) / DECK_CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = `${cx},${cz}`;
          const list = this.deckCells.get(key);
          if (!list) this.deckCells.set(key, [index]);
          else if (!list.includes(index)) list.push(index);
        }
      }
    }
  }

  setDecks(decks: BridgeDeck[]): void {
    this.decks = decks;
    this.deckCells.clear();
    decks.forEach((deck, index) => this.indexDeck(deck, index));
  }

  /** Add the decks of a new tile without touching the bridges already indexed. */
  addDecks(decks: BridgeDeck[]): void {
    for (const deck of decks) {
      const index = this.decks.length;
      this.decks.push(deck);
      this.indexDeck(deck, index);
    }
  }

  clearDecks(): void {
    this.decks = [];
    this.deckCells.clear();
  }

  /**
   * Register the tunnel bores. Unlike a bridge deck, the ground keeps the DEM
   * over the tunnel: the hill stays a hill, and only the tunnel's own edge (or
   * a point inside the bore) reads the floor below it.
   */
  private indexTunnel(span: TunnelSpan, index: number): void {
    const pad = span.halfWidth + 1;
    for (let i = 0; i < span.pts.length - 1; i++) {
      const a = span.pts[i];
      const b = span.pts[i + 1];
      const x0 = Math.floor((Math.min(a.x, b.x) - pad) / DECK_CELL);
      const x1 = Math.floor((Math.max(a.x, b.x) + pad) / DECK_CELL);
      const z0 = Math.floor((Math.min(a.z, b.z) - pad) / DECK_CELL);
      const z1 = Math.floor((Math.max(a.z, b.z) + pad) / DECK_CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = `${cx},${cz}`;
          const list = this.tunnelCells.get(key);
          if (!list) this.tunnelCells.set(key, [index]);
          else if (!list.includes(index)) list.push(index);
        }
      }
    }
  }

  setTunnels(spans: TunnelSpan[]): void {
    this.tunnelSpans = spans;
    this.tunnelCells.clear();
    spans.forEach((span, index) => this.indexTunnel(span, index));
  }

  /** Add the tunnels of a new tile without touching those already indexed. */
  addTunnels(spans: TunnelSpan[]): void {
    for (const span of spans) {
      const index = this.tunnelSpans.length;
      this.tunnelSpans.push(span);
      this.indexTunnel(span, index);
    }
  }

  clearTunnels(): void {
    this.tunnelSpans = [];
    this.tunnelCells.clear();
  }

  /** Floor level of a bore at a world point, or null when off its tube. */
  private tunnelHeight(x: number, z: number, ownerId?: number | null): number | null {
    const list = this.tunnelCells.get(
      `${Math.floor(x / DECK_CELL)},${Math.floor(z / DECK_CELL)}`,
    );
    if (!list) return null;
    let best: number | null = null;
    for (const index of list) {
      const span = this.tunnelSpans[index];
      if (ownerId !== undefined && ownerId !== null && span.edgeId !== ownerId) continue;
      const hit = tunnelPointAt(span, x, z);
      if (hit !== null && (best === null || hit.y > best)) best = hit.y;
    }
    return best;
  }

  /** 0 outside the tunnels, 1 deep inside: the darkness the scene follows. */
  tunnelDarknessAt(x: number, z: number): number {
    if (this.tunnelSpans.length === 0) return 0;
    return tunnelDarknessOf(this.tunnelSpans, x, z);
  }

  /**
   * Cut a road into a dip under a bridge. The shelf decides the road ribbon
   * and the terrain, so the lower road really goes down; the bridge above can
   * then keep the grade of its own road instead of climbing over a road that
   * the DEM left at the same level.
   */
  lowerShelf(edgeId: number, x: number, z: number, depth: number, reach = 90): void {
    const falloff = (px: number, pz: number): number => {
      const d = Math.hypot(px - x, pz - z);
      if (d >= reach) return 0;
      const t = 1 - d / reach;
      return t * t * (3 - 2 * t);
    };
    // The flat core grows around the dip, then narrows back to the road width.
    const widen = (px: number, pz: number): number => {
      const d = Math.hypot(px - x, pz - z);
      if (d >= CUT_REACH) return 0;
      const t = 1 - d / CUT_REACH;
      return t * t * (3 - 2 * t);
    };
    for (const shelf of this.shelves) {
      if (shelf.edgeId !== edgeId) continue;
      shelf.y0 -= depth * falloff(shelf.ax, shelf.az);
      shelf.y1 -= depth * falloff(shelf.bx, shelf.bz);
      const extra = CUT_HALF * Math.max(widen(shelf.ax, shelf.az), widen(shelf.bx, shelf.bz));
      if (extra > shelf.halfWidth) shelf.halfWidth = extra;
      // The terrain must go down with the road even where another road's own
      // shelf is nearer (a short, skewed bridge puts the upper approach within
      // a few metres of the dip).
      shelf.cut = true;
    }
  }

  /**
   * Road level of the underpass cut covering this point, with the shelf weight
   * (1 on the lowered carriageway, 0 off its apron).
   */
  private cutAt(x: number, z: number): { level: number; weight: number } | null {
    const list = this.shelfCells.get(
      `${Math.floor(x / SHELF_CELL)},${Math.floor(z / SHELF_CELL)}`,
    );
    if (!list) return null;
    let best: { level: number; weight: number } | null = null;
    for (const index of list) {
      const shelf = this.shelves[index];
      if (!shelf.cut) continue;
      const vx = shelf.bx - shelf.ax;
      const vz = shelf.bz - shelf.az;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.min(1, Math.max(0, ((x - shelf.ax) * vx + (z - shelf.az) * vz) / len2));
      const d = Math.hypot(x - (shelf.ax + vx * t), z - (shelf.az + vz * t));
      if (d > shelf.halfWidth + SHELF_APRON) continue;
      const raw = d <= shelf.halfWidth ? 1 : 1 - (d - shelf.halfWidth) / SHELF_APRON;
      const weight = raw * raw * (3 - 2 * raw);
      const level = shelf.y0 + (shelf.y1 - shelf.y0) * t;
      if (
        best === null ||
        level < best.level - 1e-6 ||
        (Math.abs(level - best.level) <= 1e-6 && weight > best.weight)
      ) {
        best = { level, weight };
      }
    }
    return best;
  }

  /**
   * Ground read by the terrain mesh: the normal ground, cut down towards the
   * road under an underpass. The cut only ever lowers the terrain, so the
   * upper road keeps its own shelf and ramp; the mesh cannot bridge over the
   * passage from a nearby abutment.
   */
  terrainAt(x: number, z: number): number | null {
    const h = this.groundAt(x, z);
    if (h === null) return null;
    const cut = this.cutAt(x, z);
    if (!cut) return h;
    const target = h + (cut.level - h) * cut.weight;
    return target < h ? target : h;
  }

  private indexShelf(shelf: RoadShelf, index: number): void {
    // A shelf widened at an underpass must still be found from its new edge.
    const pad = Math.max(shelf.halfWidth, CUT_HALF) + SHELF_APRON;
    const x0 = Math.floor((Math.min(shelf.ax, shelf.bx) - pad) / SHELF_CELL);
    const x1 = Math.floor((Math.max(shelf.ax, shelf.bx) + pad) / SHELF_CELL);
    const z0 = Math.floor((Math.min(shelf.az, shelf.bz) - pad) / SHELF_CELL);
    const z1 = Math.floor((Math.max(shelf.az, shelf.bz) + pad) / SHELF_CELL);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = `${cx},${cz}`;
        const list = this.shelfCells.get(key);
        if (list) list.push(index);
        else this.shelfCells.set(key, [index]);
      }
    }
  }

  /** Register the road shelves the terrain has to follow. */
  setShelf(shelves: RoadShelf[]): void {
    this.shelves = shelves;
    this.shelfCells.clear();
    shelves.forEach((shelf, index) => this.indexShelf(shelf, index));
  }

  /** Add the shelves of a new tile; the shelves already indexed stay in place. */
  addShelf(shelves: RoadShelf[]): void {
    for (const shelf of shelves) {
      const index = this.shelves.length;
      this.shelves.push(shelf);
      this.indexShelf(shelf, index);
    }
  }

  clearShelf(): void {
    this.shelves = [];
    this.shelfCells.clear();
  }

  /** Road shelves registered near a rectangle, underpass floors left out. */
  shelvesIn(x0: number, z0: number, x1: number, z1: number): RoadShelf[] {
    const seen = new Set<number>();
    const cx0 = Math.floor(x0 / SHELF_CELL);
    const cx1 = Math.floor(x1 / SHELF_CELL);
    const cz0 = Math.floor(z0 / SHELF_CELL);
    const cz1 = Math.floor(z1 / SHELF_CELL);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const list = this.shelfCells.get(`${cx},${cz}`);
        if (!list) continue;
        for (const index of list) {
          if (!this.shelves[index].cut) seen.add(index);
        }
      }
    }
    return [...seen].map((index) => this.shelves[index]);
  }

  private indexRamp(segment: RampSegment, index: number): void {
    const pad = segment.halfWidth + SHELF_APRON;
    const x0 = Math.floor((Math.min(segment.ax, segment.bx) - pad) / SHELF_CELL);
    const x1 = Math.floor((Math.max(segment.ax, segment.bx) + pad) / SHELF_CELL);
    const z0 = Math.floor((Math.min(segment.az, segment.bz) - pad) / SHELF_CELL);
    const z1 = Math.floor((Math.max(segment.az, segment.bz) + pad) / SHELF_CELL);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = `${cx},${cz}`;
        const list = this.rampCells.get(key);
        if (list) list.push(index);
        else this.rampCells.set(key, [index]);
      }
    }
  }

  private addRampSegments(ramps: RoadRamp[]): void {
    for (const ramp of ramps) {
      for (let i = 0; i < ramp.pts.length - 1; i++) {
        const a = ramp.pts[i];
        const b = ramp.pts[i + 1];
        const segment: RampSegment = {
          edgeIds: ramp.edgeIds,
          ax: a.x,
          az: a.z,
          bx: b.x,
          bz: b.z,
          y0: ramp.ys[i],
          y1: ramp.ys[i + 1],
          halfWidth: ramp.halfWidth,
        };
        const index = this.rampSegments.length;
        this.rampSegments.push(segment);
        this.indexRamp(segment, index);
      }
    }
  }

  /**
   * Register the bridge-approach ramps: the stretches of approach road raised
   * to meet a deck. The terrain follows them, so the embankment is real instead
   * of a floating ribbon.
   */
  setRamps(ramps: RoadRamp[]): void {
    this.rampSegments = [];
    this.rampCells.clear();
    this.addRampSegments(ramps);
  }

  /** Add the ramps of a new tile without rebuilding the indexed ones. */
  addRamps(ramps: RoadRamp[]): void {
    this.addRampSegments(ramps);
  }

  clearRamps(): void {
    this.rampSegments = [];
    this.rampCells.clear();
  }

  /**
   * Ground height: the DEM, except along a road, where it is the road's own
   * level. The terrain mesh, the props and the water read this, so the hillside
   * follows the road cut instead of crossing the carriageway.
   */
  groundAt(x: number, z: number): number | null {
    let h = this.demAt(x, z);
    if (h === null) return null;
    if (this.riverSegments.length > 0) h = this.carveRiver(x, z, h);
    const shelf = this.shelves.length > 0 ? this.shelfAt(x, z) : null;
    if (shelf) h += (shelf.level - h) * shelf.weight;
    if (this.rampSegments.length > 0) {
      const ramp = this.rampAt(x, z);
      if (ramp) {
        // A bridge approach must not lift a different road that passes under
        // it: the underpass keeps its own shelf, and the embankment is cut.
        let weight = ramp.weight;
        if (shelf && !ramp.edgeIds.includes(shelf.edgeId)) {
          weight *= 1 - shelf.weight;
        }
        // Near a skewed overpass the two blacktops overlap in plan and the
        // nearest shelf is the raised approach's own, so the shelf above is no
        // evidence. The road under the bridge keeps its carriageway: without
        // this, the embankment rose through the lane as a grass wall. Only
        // under the span itself: past the abutment, the shoulder of the lower
        // road still reaches the approach and used to cut its ramp for half a
        // metre at the abutment (N13 over the unclassified at Valognes).
        if (
          weight > 0 &&
          this.underSpanAt(x, z, ramp.edgeIds) &&
          this.otherCarriagewayAt(x, z, ramp.edgeIds)
        ) {
          weight = 0;
        }
        // The ground under a low bridge is the passage, not the approach: the
        // ramp belongs to the road on top. Without this the embankment filled
        // the whole opening of a road bridge, leaving a green wall by the lane.
        // Only the apron is cut: the carriageway keeps its ramp up to the
        // abutment joint, or the road dives under the deck end and climbs back
        // onto it (the D902 bridge over the N13 at Valognes did).
        if (weight > 0 && ramp.weight < 1 && this.underpassAt(x, z)) weight = 0;
        if (weight > 0) h += (ramp.level - h) * weight;
      }
    }
    return h;
  }

  /**
   * Height of a deck whose span proper covers this point, or null. Unlike
   * `deckHeightAt`, the ends are not capped: a point just past the abutment is
   * outside the span, where the approach road keeps its own level.
   */
  private underSpanAt(x: number, z: number, owners: readonly number[]): number | null {
    const list = this.deckCells.get(
      `${Math.floor(x / DECK_CELL)},${Math.floor(z / DECK_CELL)}`,
    );
    if (!list) return null;
    let best: number | null = null;
    for (const index of list) {
      const deck = this.decks[index];
      if (deck.ownerId === null || !owners.includes(deck.ownerId)) continue;
      const pts = deck.pts;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const vx = b.x - a.x;
        const vz = b.z - a.z;
        const len2 = vx * vx + vz * vz;
        if (len2 < 1e-6) continue;
        const t = ((x - a.x) * vx + (z - a.z) * vz) / len2;
        if (t < 0 || t > 1) continue;
        if (Math.hypot(x - (a.x + vx * t), z - (a.z + vz * t)) > deck.halfWidth) continue;
        const h = deck.ys[i] + (deck.ys[i + 1] - deck.ys[i]) * t;
        if (best === null || h > best) best = h;
      }
    }
    return best;
  }

  /**
   * Is a low bridge overhead at this point, within `margin` metres? A road or
   * rail bridge close to the ground is an underpass: its floor is the ground
   * of the passage. A tall viaduct leaves the ground below untouched.
   */
  underpassAt(x: number, z: number, margin = 0): boolean {
    const list = this.deckCells.get(
      `${Math.floor(x / DECK_CELL)},${Math.floor(z / DECK_CELL)}`,
    );
    if (!list) return false;
    const ground = this.rawGroundAt(x, z);
    if (ground === null) return false;
    for (const index of list) {
      const deck = this.decks[index];
      const h = deckHeightAt(deck, x, z, margin);
      if (h !== null && h - ground <= 10) return true;
    }
    return false;
  }

  /**
   * Is this point on the carriageway of a road outside these edges? Used to
   * stop a bridge approach from lifting the road that passes under it, even
   * when their blacktops overlap in plan.
   */
  private otherCarriagewayAt(x: number, z: number, except: readonly number[]): boolean {
    const list = this.shelfCells.get(
      `${Math.floor(x / SHELF_CELL)},${Math.floor(z / SHELF_CELL)}`,
    );
    if (!list) return false;
    for (const index of list) {
      const shelf = this.shelves[index];
      if (except.includes(shelf.edgeId)) continue;
      // A widened shelf is the flat floor of the underpass, not blacktop: the
      // embankment beyond the bridge may rise over it.
      if (shelf.cut) continue;
      const vx = shelf.bx - shelf.ax;
      const vz = shelf.bz - shelf.az;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.min(1, Math.max(0, ((x - shelf.ax) * vx + (z - shelf.az) * vz) / len2));
      const d = Math.hypot(x - (shelf.ax + vx * t), z - (shelf.az + vz * t));
      if (d <= shelf.halfWidth) return true;
    }
    return false;
  }

  /**
   * Register the bed of every river. A 30 m DEM flattens the banks to the same
   * height as the water: the 130 m ribbon of the Seine then shows only as a
   * narrow thread between two hills of DEM. Cutting the bed under the whole
   * ribbon makes the water visible from bank to bank; the natural ground rises
   * again over RIVER_BANK metres outside it.
   */
  private addRiverSegments(rivers: Array<{ pts: WorldPoint[]; half: number }>): void {
    const add = (segment: RiverSegment): void => {
      const index = this.riverSegments.length;
      this.riverSegments.push(segment);
      const pad = segment.half + RIVER_BANK + 4;
      const x0 = Math.floor((Math.min(segment.ax, segment.bx) - pad) / RIVER_CELL);
      const x1 = Math.floor((Math.max(segment.ax, segment.bx) + pad) / RIVER_CELL);
      const z0 = Math.floor((Math.min(segment.az, segment.bz) - pad) / RIVER_CELL);
      const z1 = Math.floor((Math.max(segment.az, segment.bz) + pad) / RIVER_CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = `${cx},${cz}`;
          const list = this.riverCells.get(key);
          if (list) list.push(index);
          else this.riverCells.set(key, [index]);
        }
      }
    };
    for (const river of rivers) {
      if (river.half < 2.5) continue;
      for (let i = 0; i + 1 < river.pts.length; i++) {
        const a = river.pts[i];
        const b = river.pts[i + 1];
        const level = this.rawGroundAt((a.x + b.x) / 2, (a.z + b.z) / 2);
        if (level === null) continue;
        add({ ax: a.x, az: a.z, bx: b.x, bz: b.z, half: river.half, bed: level - RIVER_DEPTH });
      }
    }
  }

  setRivers(rivers: Array<{ pts: WorldPoint[]; half: number }>): void {
    this.riverSegments = [];
    this.riverCells.clear();
    this.addRiverSegments(rivers);
  }

  /** Cut the beds of the rivers of a new tile; the old beds stay indexed. */
  addRivers(rivers: Array<{ pts: WorldPoint[]; half: number }>): void {
    this.addRiverSegments(rivers);
  }

  private carveRiver(x: number, z: number, h: number): number {
    const list = this.riverCells.get(`${Math.floor(x / RIVER_CELL)},${Math.floor(z / RIVER_CELL)}`);
    if (!list) return h;
    let best: { bed: number; half: number; distance: number } | null = null;
    for (const index of list) {
      const river = this.riverSegments[index];
      const vx = river.bx - river.ax;
      const vz = river.bz - river.az;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.min(1, Math.max(0, ((x - river.ax) * vx + (z - river.az) * vz) / len2));
      const d = Math.hypot(x - (river.ax + vx * t), z - (river.az + vz * t));
      if (d > river.half + RIVER_BANK) continue;
      if (!best || d < best.distance) best = { bed: river.bed, half: river.half, distance: d };
    }
    if (!best) return h;
    if (best.distance <= best.half) return Math.min(h, best.bed);
    const t = (best.distance - best.half) / RIVER_BANK;
    const k = t * t * (3 - 2 * t);
    const target = best.bed + (h - best.bed) * k;
    return Math.min(h, target);
  }

  /** The DEM alone (plus the GPX datum near a saved trace): no deck, no shelf. */
  rawGroundAt(x: number, z: number): number | null {
    return this.demAt(x, z);
  }

  /** DEM height, shifted near a saved GPX trace to the GPX altitude datum. */
  private demAt(x: number, z: number): number | null {
    const geo = this.proj.toGeo(x, z);
    const h = this.elev.sample(geo.lon, geo.lat);
    if (h === null) return null;
    return h + (this.gpxElev?.datumAt(x, z) ?? 0);
  }

  /** Road level and its weight (1 on the carriageway, 0 off the apron). */
  private shelfAt(
    x: number,
    z: number,
  ): { edgeId: number; level: number; weight: number } | null {
    const list = this.shelfCells.get(
      `${Math.floor(x / SHELF_CELL)},${Math.floor(z / SHELF_CELL)}`,
    );
    if (!list) return null;
    // The segment that actually carries the point wins, not the first one whose
    // kerb reaches it: on the carriageway every neighbouring segment is at full
    // weight, and taking the first left the level clamped at that segment's end
    // — a stair every few metres, 30 cm high on a climb.
    let best: {
      edgeId: number;
      level: number;
      weight: number;
      distance: number;
    } | null = null;
    for (const index of list) {
      const shelf = this.shelves[index];
      const vx = shelf.bx - shelf.ax;
      const vz = shelf.bz - shelf.az;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.min(1, Math.max(0, ((x - shelf.ax) * vx + (z - shelf.az) * vz) / len2));
      const d = Math.hypot(x - (shelf.ax + vx * t), z - (shelf.az + vz * t));
      if (d > shelf.halfWidth + SHELF_APRON) continue;
      const raw = d <= shelf.halfWidth ? 1 : 1 - (d - shelf.halfWidth) / SHELF_APRON;
      const weight = raw * raw * (3 - 2 * raw);
      if (
        best === null ||
        d < best.distance - 1e-6 ||
        (Math.abs(d - best.distance) <= 1e-6 && weight > best.weight)
      ) {
        best = {
          edgeId: shelf.edgeId,
          level: shelf.y0 + (shelf.y1 - shelf.y0) * t,
          weight,
          distance: d,
        };
      }
    }
    return best;
  }

  /**
   * Ramp level and its weight (1 on the carriageway, 0 off the apron). When
   * two bridges share an approach, their ramps overlap on the same road and
   * the centrelines coincide: the raised ramp must win, or the flat ramp of
   * the neighbouring bridge lowers the road by a metre in the middle of the
   * climb (N13 over the Route de la Ferme at Valognes).
   */
  private rampAt(
    x: number,
    z: number,
  ): { edgeIds: number[]; level: number; weight: number } | null {
    const list = this.rampCells.get(
      `${Math.floor(x / SHELF_CELL)},${Math.floor(z / SHELF_CELL)}`,
    );
    if (!list) return null;
    let best: {
      edgeIds: number[];
      level: number;
      weight: number;
      distance: number;
    } | null = null;
    let full: {
      edgeIds: number[];
      level: number;
      weight: number;
      distance: number;
    } | null = null;
    for (const index of list) {
      const ramp = this.rampSegments[index];
      const vx = ramp.bx - ramp.ax;
      const vz = ramp.bz - ramp.az;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.min(1, Math.max(0, ((x - ramp.ax) * vx + (z - ramp.az) * vz) / len2));
      const d = Math.hypot(x - (ramp.ax + vx * t), z - (ramp.az + vz * t));
      if (d > ramp.halfWidth + SHELF_APRON) continue;
      const raw = d <= ramp.halfWidth ? 1 : 1 - (d - ramp.halfWidth) / SHELF_APRON;
      const weight = raw * raw * (3 - 2 * raw);
      const candidate = {
        edgeIds: ramp.edgeIds,
        level: ramp.y0 + (ramp.y1 - ramp.y0) * t,
        weight,
        distance: d,
      };
      if (
        best === null ||
        d < best.distance - 1e-6 ||
        (Math.abs(d - best.distance) <= 1e-6 && weight > best.weight)
      ) {
        best = candidate;
      }
      if (d <= ramp.halfWidth) {
        // Among full-width ramps near the same centreline, the highest wins.
        const near = 0.1;
        if (
          full === null ||
          d < full.distance - near ||
          (d <= full.distance + near &&
            (candidate.level > full.level + 1e-6 ||
              (Math.abs(candidate.level - full.level) <= 1e-6 && d < full.distance - 1e-6)))
        ) {
          full = candidate;
        }
      }
    }
    return full ?? best;
  }

  /**
   * Surface height: a bridge deck where one is overhead, the ground elsewhere.
   * The roads and the rider use this one.
   *
   * `ownerId` names the road edge that is being read. A road passing under
   * another bridge then keeps its own ground instead of climbing onto the deck
   * overhead; without it, the highest deck wins (the rider on its own bridge).
   */
  at(x: number, z: number, ownerId?: number | null): number | null {
    if (this.decks.length === 0 && this.tunnelSpans.length === 0) {
      return this.groundAt(x, z);
    }
    let deck = this.deckHeight(x, z, ownerId);
    // A tunnel floor is below the hill that the DEM keeps over it: the rider,
    // the road ribbon and the camera inside the bore read it as the surface.
    const tunnel = this.tunnelHeight(x, z, ownerId);
    if (tunnel !== null && (deck === null || tunnel > deck)) deck = tunnel;
    if (deck !== null) return deck;
    return this.groundAt(x, z);
  }

  /** Highest deck covering this point for the given owner, or null. */
  private deckHeight(x: number, z: number, ownerId?: number | null): number | null {
    const list = this.deckCells.get(
      `${Math.floor(x / DECK_CELL)},${Math.floor(z / DECK_CELL)}`,
    );
    if (!list) return null;
    let best: number | null = null;
    for (const index of list) {
      const deck = this.decks[index];
      if (ownerId !== undefined && deck.ownerId !== ownerId) continue;
      const h = deckHeightAt(deck, x, z);
      if (h !== null && (best === null || h > best)) best = h;
    }
    return best;
  }

  atOrZero(x: number, z: number): number {
    return this.at(x, z) ?? 0;
  }

  geoAt(x: number, z: number): GeoPoint {
    return this.proj.toGeo(x, z);
  }

  /** Make sure the DEM covers a disc of `radius` metres around a world point. */
  async ensure(x: number, z: number, radius: number): Promise<void> {
    const geo = this.proj.toGeo(x, z);
    await this.elev.loadArea(geo.lon, geo.lat, radius);
  }

  /** Slope in percent along a heading (positive uphill). */
  slope(x: number, z: number, bearingDeg: number): number {
    const step = 6;
    const rad = (bearingDeg * Math.PI) / 180;
    const dx = Math.sin(rad) * step;
    const dz = -Math.cos(rad) * step;
    const a = this.at(x + dx, z + dz);
    const b = this.at(x - dx, z - dz);
    if (a === null || b === null) return 0;
    return (100 * (a - b)) / (2 * step);
  }

  /** Gradient magnitude in percent (used for colouring steep rock faces). */
  steepness(x: number, z: number, step = 8): number {
    const h = this.groundAt(x, z);
    if (h === null) return 0;
    const hx = this.groundAt(x + step, z);
    const hz = this.groundAt(x, z + step);
    if (hx === null || hz === null) return 0;
    return (100 * Math.hypot(hx - h, hz - h)) / step;
  }

  /** Tilt of the ground surface along a heading, in radians (positive = uphill). */
  pitch(x: number, z: number, bearingDeg: number): number {
    return Math.atan(this.slope(x, z, bearingDeg) / 100);
  }
}

/** Bearing of the vector between two world points (degrees). */
export function headingBetween(x0: number, z0: number, x1: number, z1: number): number {
  return bearingXZ(x1 - x0, z1 - z0);
}
