// Terrain height sampling shared by the terrain mesh, the roads, the props and
// the rider: everything must read the same DEM so nothing floats or sinks.

import { BridgeDeck, deckHeightAt, RoadRamp } from './decks';
import { ElevationService } from './elevation';
import { GeoPoint, LocalProjection, bearingXZ } from './geo';

/** Spatial cell of the bridge-deck lookup, in metres. */
const DECK_CELL = 48;
/** Spatial cell of the road-shelf lookup, in metres. */
const SHELF_CELL = 48;
/**
 * The terrain blends from the road level to the natural ground over this. Wide
 * enough for the road level to sit a few metres off the DEM at a hairpin
 * without leaving a wall along the carriageway.
 */
export const SHELF_APRON = 10;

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
  private shelves: RoadShelf[] = [];
  private shelfCells = new Map<string, number[]>();
  private rampSegments: RampSegment[] = [];
  private rampCells = new Map<string, number[]>();

  constructor(
    private elev: ElevationService,
    private proj: LocalProjection,
  ) {}

  /**
   * Register the bridge decks. The ground stays the DEM: terrain, buildings and
   * water keep reading `groundAt`, while the roads and the rider read `at` and
   * therefore ride on the deck.
   */
  setDecks(decks: BridgeDeck[]): void {
    this.decks = decks;
    this.deckCells.clear();
    decks.forEach((deck, index) => {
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
    });
  }

  clearDecks(): void {
    this.decks = [];
    this.deckCells.clear();
  }

  /** Register the road shelves the terrain has to follow. */
  setShelf(shelves: RoadShelf[]): void {
    this.shelves = shelves;
    this.shelfCells.clear();
    shelves.forEach((shelf, index) => {
      const pad = shelf.halfWidth + SHELF_APRON;
      const x0 = Math.floor((Math.min(shelf.ax, shelf.bx) - pad) / SHELF_CELL);
      const x1 = Math.floor((Math.max(shelf.ax, shelf.bx) + pad) / SHELF_CELL);
      const z0 = Math.floor((Math.min(shelf.az, shelf.bz) - pad) / SHELF_CELL);
      const z1 = Math.floor((Math.max(shelf.az, shelf.bz) + pad) / SHELF_CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = `${cx},${cz}`;
          const list = this.shelfCells.get(key);
          if (!list) this.shelfCells.set(key, [index]);
          else list.push(index);
        }
      }
    });
  }

  clearShelf(): void {
    this.shelves = [];
    this.shelfCells.clear();
  }

  /**
   * Register the bridge-approach ramps: the stretches of approach road raised
   * to meet a deck. The terrain follows them, so the embankment is real instead
   * of a floating ribbon.
   */
  setRamps(ramps: RoadRamp[]): void {
    this.rampSegments = [];
    this.rampCells.clear();
    for (const ramp of ramps) {
      for (let i = 0; i < ramp.pts.length - 1; i++) {
        const a = ramp.pts[i];
        const b = ramp.pts[i + 1];
        this.rampSegments.push({
          edgeIds: ramp.edgeIds,
          ax: a.x,
          az: a.z,
          bx: b.x,
          bz: b.z,
          y0: ramp.ys[i],
          y1: ramp.ys[i + 1],
          halfWidth: ramp.halfWidth,
        });
      }
    }
    this.rampSegments.forEach((segment, index) => {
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
    });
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
    const geo = this.proj.toGeo(x, z);
    let h = this.elev.sample(geo.lon, geo.lat);
    if (h === null) return null;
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
        if (weight > 0) h += (ramp.level - h) * weight;
      }
    }
    return h;
  }

  /** The DEM alone: no deck, no road shelf. Used to plan the shelf itself. */
  rawGroundAt(x: number, z: number): number | null {
    const geo = this.proj.toGeo(x, z);
    return this.elev.sample(geo.lon, geo.lat);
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

  /** Ramp level and its weight (1 on the carriageway, 0 off the apron). */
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
      if (
        best === null ||
        d < best.distance - 1e-6 ||
        (Math.abs(d - best.distance) <= 1e-6 && weight > best.weight)
      ) {
        best = {
          edgeIds: ramp.edgeIds,
          level: ramp.y0 + (ramp.y1 - ramp.y0) * t,
          weight,
          distance: d,
        };
      }
    }
    return best;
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
    if (this.decks.length === 0) return this.groundAt(x, z);
    const deck = this.deckHeight(x, z, ownerId);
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
