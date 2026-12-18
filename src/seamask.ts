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
  /** Coastline segments, flat: ax, az, bx, bz. */
  private segments: number[] = [];
  /** Segment indices per 48 m bucket, so a distance query stays local. */
  private segmentCells = new Map<string, number[]>();
  /** The coast polylines, for the foam ribbon. */
  coastlines: WorldPoint[][] = [];

  private constructor(
    readonly halfSize: number,
    readonly cells: number,
    readonly step: number,
    /** World position of the grid centre: the mask follows the rider. */
    readonly centerX = 0,
    readonly centerZ = 0,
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
    centerX = 0,
    centerZ = 0,
  ): SeaMask {
    const mask = new SeaMask(halfSize, cells, (2 * halfSize) / cells, centerX, centerZ);
    mask.coastlines = coastlines.map((line) => line.slice());
    if (coastlines.length === 0 || cells < 2) return mask;
    const n = cells;
    const step = mask.step;

    // Exact coast index: the sea mesh is clipped and the beach faded from the
    // real polylines, not from the 18 m cells of the mask.
    const BUCKET = 48;
    const bucketAdd = (index: number, x: number, z: number): void => {
      const key = `${Math.floor(x / BUCKET)},${Math.floor(z / BUCKET)}`;
      const list = mask.segmentCells.get(key);
      if (!list) mask.segmentCells.set(key, [index]);
      else if (!list.includes(index)) list.push(index);
    };
    for (const line of coastlines) {
      for (let i = 0; i + 1 < line.length; i++) {
        const a = line[i];
        const b = line[i + 1];
        const index = mask.segments.length / 4;
        mask.segments.push(a.x, a.z, b.x, b.z);
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / (BUCKET / 2)));
        for (let k = 0; k <= steps; k++) {
          const t = k / steps;
          bucketAdd(index, a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t);
        }
      }
    }
    const coordX = (index: number) => centerX - halfSize + (index + 0.5) * step;
    const coordZ = (index: number) => centerZ - halfSize + (index + 0.5) * step;

    // Sea bed candidates: ground at or under the water line.
    const candidate = new Uint8Array(n * n);
    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        const h = demAt(coordX(ix), coordZ(iz));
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
          const ix = Math.floor((a.x + (b.x - a.x) * t - centerX + halfSize) / step);
          const iz = Math.floor((a.z + (b.z - a.z) * t - centerZ + halfSize) / step);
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
      if (!waterSide(coordX(ix), coordZ(iz))) return;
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
    const ix = Math.floor((x - this.centerX + this.halfSize) / this.step);
    const iz = Math.floor((z - this.centerZ + this.halfSize) / this.step);
    return this.cellIsSea(ix, iz);
  }

  /**
   * Nearest coastline segment. `water` is true on the sea side: land is on the
   * left of a coastline, as in the OSM convention.
   */
  private nearestCoast(
    x: number,
    z: number,
    reach = 120,
  ): { distance: number; water: boolean } | null {
    const BUCKET = 48;
    const span = Math.max(1, Math.ceil(reach / BUCKET));
    const cx = Math.floor(x / BUCKET);
    const cz = Math.floor(z / BUCKET);
    let best = Infinity;
    let water = false;
    for (let dz = -span; dz <= span; dz++) {
      for (let dx = -span; dx <= span; dx++) {
        const list = this.segmentCells.get(`${cx + dx},${cz + dz}`);
        if (!list) continue;
        for (const index of list) {
          const ax = this.segments[index * 4];
          const az = this.segments[index * 4 + 1];
          const bx = this.segments[index * 4 + 2];
          const bz = this.segments[index * 4 + 3];
          const vx = bx - ax;
          const vz = bz - az;
          const len2 = vx * vx + vz * vz || 1;
          let t = ((x - ax) * vx + (z - az) * vz) / len2;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const px = ax + vx * t;
          const pz = az + vz * t;
          const d2 = (x - px) * (x - px) + (z - pz) * (z - pz);
          if (d2 < best) {
            best = d2;
            water = vx * (z - az) - vz * (x - ax) > 0;
          }
        }
      }
    }
    return best === Infinity ? null : { distance: Math.sqrt(best), water };
  }

  /** Distance to the real coastline, in metres; Infinity when none is near. */
  shoreDistance(x: number, z: number, reach = 120): number {
    return this.nearestCoast(x, z, reach)?.distance ?? Infinity;
  }

  /**
   * True on the land side of the coast within `width` metres, even when the
   * coarse mask calls the cell sea. The terrain paints this band as sand, so a
   * sea cell behind the waterline does not show as a dark slab of sea bed.
   */
  coastLandNear(x: number, z: number, width = 45): boolean {
    const near = this.nearestCoast(x, z, width + 24);
    return near !== null && !near.water && near.distance <= width;
  }

  /**
   * True on land within `width` metres of the real coastline. The terrain
   * paints the beach from this, so the sand follows the coast instead of the
   * 18 m cells of the sea mask.
   */
  nearShore(x: number, z: number, width = 30): boolean {
    if (this.isSea(x, z)) return false;
    return this.coastLandNear(x, z, width);
  }

  /**
   * Coastline segments whose bucket overlaps a box, for the sea mesh cut. The
   * caller keeps the segments that really cross the box.
   */
  coastSegmentsNear(
    x0: number,
    z0: number,
    x1: number,
    z1: number,
  ): Array<{ ax: number; az: number; bx: number; bz: number }> {
    const BUCKET = 48;
    const out: Array<{ ax: number; az: number; bx: number; bz: number }> = [];
    const seen = new Set<number>();
    const cx0 = Math.floor(x0 / BUCKET);
    const cx1 = Math.floor(x1 / BUCKET);
    const cz0 = Math.floor(z0 / BUCKET);
    const cz1 = Math.floor(z1 / BUCKET);
    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        for (const index of this.segmentCells.get(`${cx},${cz}`) ?? []) {
          if (seen.has(index)) continue;
          seen.add(index);
          out.push({
            ax: this.segments[index * 4],
            az: this.segments[index * 4 + 1],
            bx: this.segments[index * 4 + 2],
            bz: this.segments[index * 4 + 3],
          });
        }
      }
    }
    return out;
  }

  get seaCells(): number {
    let count = 0;
    for (const cell of this.water) if (cell === 1) count++;
    return count;
  }
}
