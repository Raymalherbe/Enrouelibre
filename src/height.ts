// Terrain height sampling shared by the terrain mesh, the roads, the props and
// the rider: everything must read the same DEM so nothing floats or sinks.

import { BridgeDeck, deckHeightAt } from './decks';
import { ElevationService } from './elevation';
import { GeoPoint, LocalProjection, bearingXZ } from './geo';

/** Spatial cell of the bridge-deck lookup, in metres. */
const DECK_CELL = 48;

export class HeightField {
  private decks: BridgeDeck[] = [];
  private deckCells = new Map<string, number[]>();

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

  /** Raw DEM height: the ground the terrain mesh, the props and the water sit on. */
  groundAt(x: number, z: number): number | null {
    const geo = this.proj.toGeo(x, z);
    return this.elev.sample(geo.lon, geo.lat);
  }

  /**
   * Surface height: a bridge deck where one is overhead, the ground elsewhere.
   * The roads and the rider use this one.
   */
  at(x: number, z: number): number | null {
    if (this.decks.length === 0) return this.groundAt(x, z);
    const deck = this.deckHeight(x, z);
    if (deck !== null) return deck;
    return this.groundAt(x, z);
  }

  /** Highest deck covering this point, or null when there is none. */
  private deckHeight(x: number, z: number): number | null {
    const list = this.deckCells.get(
      `${Math.floor(x / DECK_CELL)},${Math.floor(z / DECK_CELL)}`,
    );
    if (!list) return null;
    let best: number | null = null;
    for (const index of list) {
      const h = deckHeightAt(this.decks[index], x, z);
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
