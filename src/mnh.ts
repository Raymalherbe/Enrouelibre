// Real heights of buildings and trees from the IGN LiDAR HD height model
// (MNH: height of everything above the bare ground, in metres, at 0.5 m).
// The IGN serves that raster through its WMS-R service as a raw 32-bit float
// grid ("image/x-bil;bits=32"), so no image decoding is needed: one request
// per 0.01° square (about 1.1 km × 0.75 km) sampled every ~3 m. Only France
// is covered; elsewhere the service answers the nodata value (-9999) and the
// caller keeps its own heights. The relief itself is not touched: only the
// wall and roof heights of buildings and the size of trees take these values.

import type { GeoPoint, LocalProjection, WorldPoint } from './geo';
import { gablePlan, hipPlan, type RoofPlan } from './roof';

/** WMS-R layer of the MNH derived from the IGN LiDAR HD point clouds. */
export const MNH_LAYER = 'IGNF_LIDAR-HD_MNH_ELEVATION.ELEVATIONGRIDCOVERAGE.WGS84G';
const WMS_URL = 'https://data.geopf.fr/wms-r/wms';
/** Side of one MNH square in degrees (latitude and longitude). */
export const MNH_TILE_DEG = 0.01;
/** Pixels of a square: about 3 m on the ground across metropolitan France. */
export const MNH_WIDTH = 256;
export const MNH_HEIGHT = 372;
/** Heights outside this range are the nodata value of the service. */
const MNH_MIN_VALID = -1;
const MNH_MAX_VALID = 120;
/** Most tiles kept in memory: about 10 MB of heights. */
const MAX_TILES = 24;
/** Requests in flight at once: the IGN service throttles a burst of tiles. */
const MAX_PARALLEL = 3;
/** Highest and lowest heights a house or a tree may take from the model. */
const MIN_BUILDING_HEIGHT = 1.8;
const MAX_HEIGHT = 45;
const MIN_TREE_HEIGHT = 1.5;

export interface MnhSampler {
  /** Height above ground in metres, or null where no tile is loaded there. */
  sample(lon: number, lat: number): number | null;
}

/**
 * WMS-R GetMap URL of one tile. The layer is served in EPSG:4326 (axis order
 * latitude, longitude) as 32-bit floats: the body is a plain grid of heights,
 * one per pixel, row by row from north to south.
 */
export function mnhTileUrl(ti: number, tj: number): string {
  const south = tj * MNH_TILE_DEG;
  const west = ti * MNH_TILE_DEG;
  const north = south + MNH_TILE_DEG;
  const east = west + MNH_TILE_DEG;
  const bbox = `${south},${west},${north},${east}`;
  return (
    `${WMS_URL}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${MNH_LAYER}` +
    `&STYLES=&CRS=EPSG:4326&BBOX=${bbox}&WIDTH=${MNH_WIDTH}&HEIGHT=${MNH_HEIGHT}` +
    `&FORMAT=${encodeURIComponent('image/x-bil;bits=32')}`
  );
}

/** Decode a raw float32 grid (little endian); nodata and absurd values become NaN. */
export function decodeMnh(buffer: ArrayBuffer, width: number, height: number): Float32Array | null {
  if (width <= 0 || height <= 0 || buffer.byteLength !== width * height * 4) return null;
  const view = new DataView(buffer);
  const out = new Float32Array(width * height);
  for (let i = 0; i < out.length; i++) {
    const v = view.getFloat32(i * 4, true);
    // A few centimetres below zero come from the model noise: the ground is 0.
    out[i] = v >= MNH_MIN_VALID && v <= MNH_MAX_VALID ? Math.max(0, v) : Number.NaN;
  }
  return out;
}

/** Nearest pixel of a tile: row 0 is the north edge, column 0 the west edge. */
export function sampleMnhTile(
  data: Float32Array,
  north: number,
  west: number,
  lon: number,
  lat: number,
): number | null {
  let c = Math.floor(((lon - west) / MNH_TILE_DEG) * MNH_WIDTH);
  let r = Math.floor(((north - lat) / MNH_TILE_DEG) * MNH_HEIGHT);
  if (c < 0) c = 0;
  if (c >= MNH_WIDTH) c = MNH_WIDTH - 1;
  if (r < 0) r = 0;
  if (r >= MNH_HEIGHT) r = MNH_HEIGHT - 1;
  const v = data[r * MNH_WIDTH + c];
  return Number.isFinite(v) ? v : null;
}

interface MnhTile {
  data: Float32Array;
  north: number;
  west: number;
  used: number;
}

const DEG_TO_M = 111_195;

/** True when the square of a tile comes within reach of a disc on the ground. */
function tileMeetsDisc(ti: number, tj: number, center: GeoPoint, radiusM: number): boolean {
  const cos = Math.cos((center.lat * Math.PI) / 180) || 1e-6;
  const kx = DEG_TO_M * cos;
  const west = ti * MNH_TILE_DEG;
  const south = tj * MNH_TILE_DEG;
  const x0 = (west - center.lon) * kx;
  const x1 = (west + MNH_TILE_DEG - center.lon) * kx;
  const z0 = (center.lat - (south + MNH_TILE_DEG)) * DEG_TO_M; // north edge
  const z1 = (center.lat - south) * DEG_TO_M; // south edge
  const dx = x0 > 0 ? x0 : x1 < 0 ? x1 : 0;
  const dz = z0 > 0 ? z0 : z1 < 0 ? z1 : 0;
  return Math.hypot(dx, dz) <= radiusM + 40;
}

/**
 * Heights read from the IGN LiDAR HD model around the rider. Tiles are kept
 * in memory (the HTTP cache also keeps them 21 days); a missing or foreign
 * tile simply means "no height here", never an error.
 */
export class MnhField implements MnhSampler {
  private tiles = new Map<string, MnhTile>();
  private pending = new Map<string, Promise<number>>();
  private clock = 0;
  private active = 0;
  private waiting: Array<() => void> = [];

  sample(lon: number, lat: number): number | null {
    const key = `${Math.floor(lon / MNH_TILE_DEG)},${Math.floor(lat / MNH_TILE_DEG)}`;
    const tile = this.tiles.get(key);
    if (!tile) return null;
    tile.used = ++this.clock;
    return sampleMnhTile(tile.data, tile.north, tile.west, lon, lat);
  }

  /**
   * Read the tiles covering a disc of `radiusM` around `center`. Resolves with
   * the number of tiles that brought heights (a tile outside France is kept
   * empty and does not count). A failed request is not kept: the next call
   * tries it again.
   */
  async loadArea(center: GeoPoint, radiusM: number): Promise<number> {
    const dLat = radiusM / DEG_TO_M;
    const cos = Math.cos((center.lat * Math.PI) / 180) || 1e-6;
    const dLon = radiusM / (DEG_TO_M * cos);
    const ti0 = Math.floor((center.lon - dLon) / MNH_TILE_DEG);
    const ti1 = Math.floor((center.lon + dLon) / MNH_TILE_DEG);
    const tj0 = Math.floor((center.lat - dLat) / MNH_TILE_DEG);
    const tj1 = Math.floor((center.lat + dLat) / MNH_TILE_DEG);
    const jobs: Promise<number>[] = [];
    for (let tj = tj0; tj <= tj1; tj++) {
      for (let ti = ti0; ti <= ti1; ti++) {
        if (!tileMeetsDisc(ti, tj, center, radiusM)) continue;
        const key = `${ti},${tj}`;
        const known = this.tiles.get(key);
        if (known) {
          known.used = ++this.clock;
          continue;
        }
        let job = this.pending.get(key);
        if (!job) {
          job = this.fetchTile(ti, tj, key);
          this.pending.set(key, job);
        }
        jobs.push(job);
      }
    }
    if (jobs.length === 0) return 0;
    const counts = await Promise.all(jobs);
    return counts.reduce((a, b) => a + b, 0);
  }

  /** Take a request slot; resolves when one of the MAX_PARALLEL slots is free. */
  private acquire(): Promise<void> {
    if (this.active < MAX_PARALLEL) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }

  private async fetchTile(ti: number, tj: number, key: string): Promise<number> {
    await this.acquire();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetch(mnhTileUrl(ti, tj), { signal: controller.signal });
      if (!res.ok) return 0;
      const data = decodeMnh(await res.arrayBuffer(), MNH_WIDTH, MNH_HEIGHT);
      if (!data) return 0;
      let useful = false;
      for (let i = 0; i < data.length; i++) {
        if (Number.isFinite(data[i])) {
          useful = true;
          break;
        }
      }
      this.tiles.set(key, {
        data,
        north: (tj + 1) * MNH_TILE_DEG,
        west: ti * MNH_TILE_DEG,
        used: ++this.clock,
      });
      this.evict();
      return useful ? 1 : 0;
    } catch {
      return 0;
    } finally {
      clearTimeout(timer);
      this.pending.delete(key);
      this.release();
    }
  }

  private evict(): void {
    while (this.tiles.size > MAX_TILES) {
      let oldestKey: string | null = null;
      let oldest = Infinity;
      for (const [key, tile] of this.tiles) {
        if (tile.used < oldest) {
          oldest = tile.used;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
      this.tiles.delete(oldestKey);
    }
  }
}

/** Distance from a point to a segment, metres. */
function distanceToSegment(
  x: number,
  z: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz || 1e-9;
  let t = ((x - ax) * dx + (z - az) * dz) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(x - (ax + t * dx), z - (az + t * dz));
}

/** The sampled height grid step, in metres: fine enough to meet every 3 m pixel. */
const SAMPLE_STEP = 1.25;

/**
 * Highest MNH height inside a building footprint, keeping 0.8 m off the walls:
 * a roof overhang and a tree just outside the house are left out. Null when
 * no MNH data covers the footprint.
 */
export function mnhBuildingHeight(
  mnh: MnhSampler,
  proj: LocalProjection,
  ring: readonly WorldPoint[],
  insetM = 0.8,
): number | null {
  if (ring.length < 3) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of ring) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  if (maxX - minX < 0.5 || maxZ - minZ < 0.5) return null;
  let best = -1;
  let any = false;
  const n = ring.length;
  for (let z = minZ + SAMPLE_STEP * 0.5; z < maxZ; z += SAMPLE_STEP) {
    for (let x = minX + SAMPLE_STEP * 0.5; x < maxX; x += SAMPLE_STEP) {
      let inside = false;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const a = ring[j];
        const b = ring[i];
        if (a.z > z !== b.z > z && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) {
          inside = !inside;
        }
      }
      if (!inside) continue;
      let clear = true;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const a = ring[j];
        const b = ring[i];
        if (distanceToSegment(x, z, a.x, a.z, b.x, b.z) < insetM) {
          clear = false;
          break;
        }
      }
      if (!clear) continue;
      const geo = proj.toGeo(x, z);
      const h = mnh.sample(geo.lon, geo.lat);
      if (h === null) continue;
      any = true;
      if (h > best) best = h;
    }
  }
  if (!any || best < MIN_BUILDING_HEIGHT || best > MAX_HEIGHT) return null;
  return best;
}

/**
 * Highest MNH height in a small disc around a tree trunk: the top of its
 * crown. Null when no data covers the spot or when the ground is all there is.
 */
export function mnhTreeHeight(
  mnh: MnhSampler,
  proj: LocalProjection,
  x: number,
  z: number,
  radiusM: number,
): number | null {
  const r = Math.max(1.1, Math.min(3, radiusM));
  const center = proj.toGeo(x, z);
  // No tile at the trunk: the crown is not covered either, skip the disc.
  if (mnh.sample(center.lon, center.lat) === null) return null;
  let best = -1;
  let any = false;
  const steps = Math.ceil((2 * r) / SAMPLE_STEP);
  const start = -r + (2 * r) / (steps * 2);
  for (let i = 0; i < steps; i++) {
    const dx = start + (i * 2 * r) / steps;
    for (let j = 0; j < steps; j++) {
      const dz = start + (j * 2 * r) / steps;
      if (dx * dx + dz * dz > r * r) continue;
      const geo = proj.toGeo(x + dx, z + dz);
      const h = mnh.sample(geo.lon, geo.lat);
      if (h === null) continue;
      any = true;
      if (h > best) best = h;
    }
  }
  if (!any || best < MIN_TREE_HEIGHT || best > MAX_HEIGHT) return null;
  return best;
}

/** Highest point of a roof plan above the wall top, metres. */
function planTop(plan: RoofPlan): number {
  let top = 0;
  for (const face of plan.faces) {
    for (const corner of face.corners) {
      if (corner.h > top) top = corner.h;
    }
  }
  return top;
}

/**
 * Wall height (under the eaves) that makes a building as high as `totalM`
 * metres above the ground, the way `addBuildings` builds it: the wall stands
 * on a base 0.5 m under the lowest ground point and the roof plan adds its
 * own rise (see roof.ts). A rectangular house keeps its gable (or hipped)
 * roof; another footprint taller than 10 m walls gets the flat cap.
 */
export function wallHeightForTotal(
  ring: readonly WorldPoint[],
  totalM: number,
  hip = false,
): number {
  const total = Math.max(2.2, Math.min(MAX_HEIGHT, totalM));
  const points = ring.slice();
  if (ring.length === 4) {
    const plan = hip ? hipPlan(points) : gablePlan(points);
    return Math.max(2.2, Math.min(45, total + 0.5 - planTop(plan)));
  }
  const plan = hipPlan(points);
  const roofed = total + 0.5 - planTop(plan);
  if (roofed > 10) return Math.min(45, total + 0.5);
  return Math.max(2.2, roofed);
}
