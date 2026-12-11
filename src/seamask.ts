// Where the sea is. A flat water plane at sea level flooded every low land:
// polders, marshes and the land behind a dune all sit near zero. The coastline
// (`natural=coastline`, land on the left, water on the right) is the real
// boundary: the sea is the part of the grid connected to the open sea without
// crossing it. Land behind the line stays dry even when its ground is below
// sea level.
//
// Pure geometry and a small grid on purpose: the headless test checks the
// polder case and an estuary without a browser.

import { WorldPoint } from './geo';

/** The sea surface, in metres. The DEM is orthometric: zero is the sea. */
export const SEA_LEVEL = 0;
/** Ground at or under this height can be sea bed. A 30 m DEM rounds coasts. */
const SEA_GROUND = 0.35;
/** Samples per cell along a coastline segment, so its wall has no gap. */
const WALL_SAMPLES = 6;

export class SeaMask {
  private water: Uint8Array;

  private constructor(
    readonly halfSize: number,
    readonly cells: number,
    readonly step: number,
  ) {
    this.water = new Uint8Array(cells * cells);
  }

  /**
   * Cut the sea out of a square grid. `demAt` gives the ground; `coastlines`
   * are the OSM coastways in world coordinates. With no coastline there is no
   * sea: an inland basin below zero must not turn into an ocean.
   */
  static build(
    coastlines: readonly WorldPoint[][],
    demAt: (x: number, z: number) => number | null,
    halfSize: number,
    cells: number,
  ): SeaMask {
    const mask = new SeaMask(halfSize, cells, (2 * halfSize) / cells);
    if (coastlines.length === 0 || cells < 2) return mask;
    const n = cells;
    const step = mask.step;
    const coord = (index: number) => -halfSize + (index + 0.5) * step;

    // Sea bed candidates: ground at or under the water line.
    const candidate = new Uint8Array(n * n);
    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        const h = demAt(coord(ix), coord(iz));
        if (h !== null && h <= SEA_GROUND) candidate[iz * n + ix] = 1;
      }
    }

    // Walls: every grid cell a coastline segment passes through. Sampling
    // finer than a cell keeps a diagonal segment watertight for the 4-way
    // flood fill.
    const wall = new Uint8Array(n * n);
    for (const line of coastlines) {
      for (let i = 0; i + 1 < line.length; i++) {
        const a = line[i];
        const b = line[i + 1];
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / (step / WALL_SAMPLES)));
        for (let k = 0; k <= steps; k++) {
          const t = k / steps;
          const ix = Math.floor((a.x + (b.x - a.x) * t + halfSize) / step);
          const iz = Math.floor((a.z + (b.z - a.z) * t + halfSize) / step);
          if (ix >= 0 && iz >= 0 && ix < n && iz < n) wall[iz * n + ix] = 1;
        }
      }
    }

    // Open sea pours in from the edge of the grid, but only on the water side
    // of the coast: a low border behind the coastline must not seed the fill.
    const waterSide = (x: number, z: number): boolean => {
      let best = Infinity;
      let side = false;
      for (const line of coastlines) {
        for (let i = 0; i + 1 < line.length; i++) {
          const a = line[i];
          const b = line[i + 1];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const len2 = dx * dx + dz * dz || 1;
          let t = ((x - a.x) * dx + (z - a.z) * dz) / len2;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const px = a.x + dx * t;
          const pz = a.z + dz * t;
          const d2 = (x - px) * (x - px) + (z - pz) * (z - pz);
          if (d2 < best) {
            best = d2;
            // Land is on the left of a coastline: water is on the right.
            side = dx * (z - a.z) - dz * (x - a.x) > 0;
          }
        }
      }
      return side;
    };

    const water = mask.water;
    const queue: number[] = [];
    const seed = (ix: number, iz: number): void => {
      const i = iz * n + ix;
      if (!candidate[i] || wall[i] || water[i]) return;
      if (!waterSide(coord(ix), coord(iz))) return;
      water[i] = 1;
      queue.push(i);
    };
    for (let ix = 0; ix < n; ix++) {
      seed(ix, 0);
      seed(ix, n - 1);
    }
    for (let iz = 0; iz < n; iz++) {
      seed(0, iz);
      seed(n - 1, iz);
    }
    for (let head = 0; head < queue.length; head++) {
      const i = queue[head];
      const ix = i % n;
      const iz = (i / n) | 0;
      const push = (jx: number, jz: number): void => {
        if (jx < 0 || jz < 0 || jx >= n || jz >= n) return;
        const j = jz * n + jx;
        if (!candidate[j] || wall[j] || water[j]) return;
        water[j] = 1;
        queue.push(j);
      };
      push(ix - 1, iz);
      push(ix + 1, iz);
      push(ix, iz - 1);
      push(ix, iz + 1);
    }
    return mask;
  }

  cellIsSea(ix: number, iz: number): boolean {
    if (ix < 0 || iz < 0 || ix >= this.cells || iz >= this.cells) return false;
    return this.water[iz * this.cells + ix] === 1;
  }

  isSea(x: number, z: number): boolean {
    const ix = Math.floor((x + this.halfSize) / this.step);
    const iz = Math.floor((z + this.halfSize) / this.step);
    return this.cellIsSea(ix, iz);
  }

  /**
   * True on land within `width` metres of a sea cell. The terrain paints the
   * beach from this, so the sand follows the real coastline instead of a hand
   * drawn strip.
   */
  nearShore(x: number, z: number, width = 30): boolean {
    if (this.isSea(x, z)) return false;
    const reach = Math.max(1, Math.ceil(width / this.step));
    const ix = Math.floor((x + this.halfSize) / this.step);
    const iz = Math.floor((z + this.halfSize) / this.step);
    for (let dz = -reach; dz <= reach; dz++) {
      for (let dx = -reach; dx <= reach; dx++) {
        if (Math.hypot(dx * this.step, dz * this.step) > width) continue;
        if (this.cellIsSea(ix + dx, iz + dz)) return true;
      }
    }
    return false;
  }

  get seaCells(): number {
    let count = 0;
    for (const cell of this.water) if (cell === 1) count++;
    return count;
  }
}
