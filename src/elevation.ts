// Real elevation data (DEM).
// Source: Terrarium tiles, AWS Open Data elevation-tiles-prod (public, CORS *).
// Encoding: height = (R * 256 + G + B / 256) - 32768
// Sub-tile bilinear interpolation gives ~3-5 m sampling at zoom 15 (mid latitudes).

import { LocalProjection, DEG, clamp, GeoPoint } from './geo';
import { defaultDemStorage, DemStorage } from './offline';

const TILE_SIZE = 256;
const TILE_URL = (z: number, x: number, y: number) =>
  `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
/** A relief tile must not hang a load: its download gives up after this delay, in ms. */
const DEM_TIMEOUT_MS = 12_000;

interface DemTile {
  data: Float32Array;
  used: number;
}

export interface ElevationStats {
  loaded: number;
  pending: number;
  failed: number;
}

export class ElevationService {
  readonly zoom: number;
  // A packed number keys each tile: height sampling runs tens of thousands of
  // times per terrain chunk, and building a string key every pixel was a
  // large share of that work.
  private tiles = new Map<number, DemTile>();
  private pending = new Map<number, Promise<boolean>>();
  private tick = 0;
  private failed = 0;
  private concurrency = 6;
  private active = 0;
  // 256 × 256 heights of 4 bytes each: 180 tiles is about 46 MB of RAM, where
  // 260 was 66 MB. The tiles around the rider fit, and an evicted one comes
  // back from the on-device cache without the network.
  maxTiles = 180;
  private readonly store: DemStorage | null;

  /** `store` keeps decoded tiles on the device; null disables the local cache. */
  constructor(zoom = 15, store?: DemStorage | null) {
    this.zoom = zoom;
    this.store = store === undefined ? defaultDemStorage : store;
  }

  private key(z: number, x: number, y: number): number {
    return (z * 131072 + x) * 131072 + y;
  }

  private tileCoords(lon: number, lat: number, z = this.zoom) {
    const n = 2 ** z;
    const xf = ((lon + 180) / 360) * n;
    const rad = clamp(lat, -85.05112878, 85.05112878) * DEG;
    const yf = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
    return { xf, yf };
  }

  private async loadTile(z: number, x: number, y: number): Promise<boolean> {
    const key = this.key(z, x, y);
    if (this.tiles.has(key)) return true;
    const inflight = this.pending.get(key);
    if (inflight) return inflight;

    const task = (async () => {
      while (this.active >= this.concurrency) {
        await new Promise((r) => setTimeout(r, 30));
      }
      this.active++;
      try {
        const tileKey = `${z}/${x}/${y}`;
        const stored = this.store ? await this.store.get(tileKey).catch(() => null) : null;
        let data: Float32Array;
        if (stored && stored.length === TILE_SIZE * TILE_SIZE) {
          data = stored;
        } else {
          data = await this.downloadTile(z, x, y);
          if (this.store) void this.store.put(tileKey, data).catch(() => {});
        }
        this.tiles.set(key, { data, used: ++this.tick });
        this.evict();
        return true;
      } catch {
        this.failed++;
        return false;
      } finally {
        this.active--;
        this.pending.delete(key);
      }
    })();

    this.pending.set(key, task);
    return task;
  }

  /** Fetch and decode one DEM tile from the network, without any cache. */
  protected async downloadTile(z: number, x: number, y: number): Promise<Float32Array> {
    // A stalled tile server must not keep the whole load waiting.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEM_TIMEOUT_MS);
    try {
      const res = await fetch(TILE_URL(z, x, y), {
        mode: 'cors',
        cache: 'force-cache',
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`DEM tile ${z}/${x}/${y} -> HTTP ${res.status}`);
      const blob = await res.blob();
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = TILE_SIZE;
      canvas.height = TILE_SIZE;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('2D context unavailable');
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      const img = ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data;
      const data = new Float32Array(TILE_SIZE * TILE_SIZE);
      for (let i = 0; i < data.length; i++) {
        const r = img[i * 4];
        const g = img[i * 4 + 1];
        const b = img[i * 4 + 2];
        data[i] = r * 256 + g + b / 256 - 32768;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  private evict() {
    if (this.tiles.size <= this.maxTiles) return;
    const entries = [...this.tiles.entries()].sort((a, b) => a[1].used - b[1].used);
    const remove = this.tiles.size - this.maxTiles;
    for (let i = 0; i < remove; i++) this.tiles.delete(entries[i][0]);
  }

  /**
   * Load every tile needed to cover `radius` metres around a point (plus margin).
   * `onProgress` receives (finished, total) so the UI can show a real bar.
   */
  async loadArea(
    lon: number,
    lat: number,
    radius: number,
    onProgress?: (done: number, total: number) => void,
    margin = 2,
  ): Promise<void> {
    const z = this.zoom;
    const mPerPixel = (40075016.686 * Math.cos(lat * DEG)) / (TILE_SIZE * 2 ** z);
    // Tiles of look-ahead so sampling is seamless at borders. The far relief
    // asks for none: it only needs the square its mesh samples.
    const { xf, yf } = this.tileCoords(lon, lat, z);
    const pad = Math.ceil(radius / (mPerPixel * TILE_SIZE)) + margin;
    const cx = Math.floor(xf);
    const cy = Math.floor(yf);
    const jobs: Promise<boolean>[] = [];
    const total = (pad * 2 + 1) ** 2;
    let done = 0;
    for (let dy = -pad; dy <= pad; dy++) {
      for (let dx = -pad; dx <= pad; dx++) {
        jobs.push(
          this.loadTile(z, cx + dx, cy + dy).then((ok) => {
            done++;
            onProgress?.(done, total);
            return ok;
          }),
        );
      }
    }
    await Promise.all(jobs);
  }

  /**
   * Load the tiles under a list of points: a climb is read far outside the
   * loaded region, and its profile needs the DEM all the way to the valley.
   */
  async ensureTilesAt(points: GeoPoint[]): Promise<void> {
    const jobs: Promise<boolean>[] = [];
    const seen = new Set<number>();
    for (const p of points) {
      const { xf, yf } = this.tileCoords(p.lon, p.lat, this.zoom);
      const cx = Math.floor(xf);
      const cy = Math.floor(yf);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const tx = cx + dx;
          const ty = cy + dy;
          const key = this.key(this.zoom, tx, ty);
          if (this.tiles.has(key) || seen.has(key)) continue;
          seen.add(key);
          jobs.push(this.loadTile(this.zoom, tx, ty));
        }
      }
    }
    await Promise.all(jobs);
  }

  hasTile(lon: number, lat: number): boolean {
    const z = this.zoom;
    const { xf, yf } = this.tileCoords(lon, lat, z);
    const gx = xf * TILE_SIZE;
    const gy = yf * TILE_SIZE;
    for (let j = 0; j < 2; j++) {
      for (let i = 0; i < 2; i++) {
        const px = Math.floor(gx) + i;
        const py = Math.floor(gy) + j;
        const k = this.key(z, Math.floor(px / TILE_SIZE), Math.floor(py / TILE_SIZE));
        if (!this.tiles.has(k)) return false;
      }
    }
    return true;
  }

  private pixel(px: number, py: number): number | null {
    const z = this.zoom;
    const tx = Math.floor(px / TILE_SIZE);
    const ty = Math.floor(py / TILE_SIZE);
    const tile = this.tiles.get(this.key(z, tx, ty));
    if (!tile) return null;
    const lx = px - tx * TILE_SIZE;
    const ly = py - ty * TILE_SIZE;
    return tile.data[ly * TILE_SIZE + lx];
  }

  /** Bilinear ground height in metres, or null when the DEM is not loaded yet. */
  sample(lon: number, lat: number): number | null {
    const { xf, yf } = this.tileCoords(lon, lat);
    const gx = xf * TILE_SIZE - 0.5;
    const gy = yf * TILE_SIZE - 0.5;
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const fx = gx - x0;
    const fy = gy - y0;
    const h00 = this.pixel(x0, y0);
    const h10 = this.pixel(x0 + 1, y0);
    const h01 = this.pixel(x0, y0 + 1);
    const h11 = this.pixel(x0 + 1, y0 + 1);
    if (h00 === null || h10 === null || h01 === null || h11 === null) return null;
    return (
      h00 * (1 - fx) * (1 - fy) +
      h10 * fx * (1 - fy) +
      h01 * (1 - fx) * fy +
      h11 * fx * fy
    );
  }

  /** Slope in percent along a bearing at a point (positive = uphill). */
  slopePercent(lon: number, lat: number, bearingDeg: number, step = 4): number | null {
    const rad = bearingDeg * DEG;
    const dx = Math.sin(rad) * step;
    const dz = -Math.cos(rad) * step;
    const mPerDegLat = 111132;
    const mPerDegLon = 111320 * Math.cos(lat * DEG);
    const ahead = this.sample(lon + dx / mPerDegLon, lat - dz / mPerDegLat);
    const behind = this.sample(lon - dx / mPerDegLon, lat + dz / mPerDegLat);
    if (ahead === null || behind === null) return null;
    return (100 * (ahead - behind)) / (2 * step);
  }

  get stats(): ElevationStats {
    return { loaded: this.tiles.size, pending: this.pending.size, failed: this.failed };
  }

  /** Elevation of the start point once loaded (used for the HUD). */
  baseHeight(proj: LocalProjection): number {
    const { lon, lat } = proj.toGeo(0, 0);
    return this.sample(lon, lat) ?? 0;
  }
}
