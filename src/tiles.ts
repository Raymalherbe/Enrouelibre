// Tiled OpenStreetMap loading around the rider.
//
// A ride used to ask for one big disc around the start, then ask for the whole
// disc again every time the rider reached 60 % of its radius. The map is now
// cut into square Web-Mercator tiles: only the tiles the disc touches are
// fetched, they stay cached in memory while the rider stays around them, and
// the next ring is prefetched before the region reload needs it. Since the
// ride loop keeps moving, a hundred-kilometre ride follows a rolling window of
// tiles instead of downloading the same area again and again.

import { DEG, GeoPoint } from './geo';
import { BBox, DownloadProgress, fetchBboxWorldData, RawWay, WorldData } from './osm';

/** Web-Mercator zoom of the map tiles (~1.7 km at the latitude of France). */
export const TILE_ZOOM = 14;
/** Extra margin prefetched beyond the loaded region, in metres. */
export const TILE_PREFETCH_MARGIN = 600;
/** Maximum number of tiles kept in memory (oldest unused ones are dropped). */
export const MAX_CACHED_TILES = 32;
/** Parallel tile downloads: enough to hide latency without flooding the APIs. */
const MAX_PARALLEL_TILES = 3;
const METRES_PER_DEG = 111_320;

export interface TileRef {
  key: string;
  x: number;
  y: number;
  z: number;
  bbox: BBox;
}

export type TileFetcher = (
  bbox: BBox,
  onStatus?: (message: string) => void,
  onProgress?: DownloadProgress,
  signal?: AbortSignal,
) => Promise<WorldData>;

export interface TileSample {
  tile: TileRef;
  data: WorldData;
}

export interface TileLoaderOptions {
  maxCached?: number;
  maxConcurrent?: number;
}

export interface TileLoaderStats {
  cached: number;
  inflight: number;
  fetches: number;
  failures: number;
}

function clampLat(lat: number): number {
  return Math.max(-85.05112878, Math.min(85.05112878, lat));
}

function lonToTileX(lon: number, z: number): number {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  return Math.max(0, Math.min(n - 1, x));
}

function latToTileY(lat: number, z: number): number {
  const n = 2 ** z;
  const rad = clampLat(lat) * DEG;
  const yf = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  return Math.max(0, Math.min(n - 1, Math.floor(yf)));
}

function lonOfTileX(x: number, z: number): number {
  return (x / 2 ** z) * 360 - 180;
}

function latOfTileY(y: number, z: number): number {
  const t = Math.PI * (1 - (2 * y) / 2 ** z);
  return Math.atan(Math.sinh(t)) / DEG;
}

/** A map tile from its Web-Mercator indices. */
export function tileRef(x: number, y: number, z = TILE_ZOOM): TileRef {
  const west = lonOfTileX(x, z);
  const east = lonOfTileX(x + 1, z);
  // Mercator y grows southwards: y is the north edge, y + 1 the south edge.
  const north = latOfTileY(y, z);
  const south = latOfTileY(y + 1, z);
  return {
    key: `${z}/${x}/${y}`,
    x,
    y,
    z,
    bbox: { west, south, east, north },
  };
}

/** Tile containing a geographic point. */
export function tileAt(lon: number, lat: number, z = TILE_ZOOM): TileRef {
  return tileRef(lonToTileX(lon, z), latToTileY(lat, z), z);
}

/** Stable key of the tile containing a geographic point. */
export function tileKeyAt(lon: number, lat: number, z = TILE_ZOOM): string {
  return tileAt(lon, lat, z).key;
}

/**
 * Every tile touched by a disc, ordered from the nearest to the centre to the
 * farthest. The radius is in metres; the bounding box of the disc first limits
 * the grid walk, then the exact distance from the centre to each tile rejects
 * the corners that only the box would have included.
 */
export function tilesForCircle(center: GeoPoint, radius: number, z = TILE_ZOOM): TileRef[] {
  const r = Math.max(0, Number.isFinite(radius) ? radius : 0);
  const kx = METRES_PER_DEG * Math.cos(clampLat(center.lat) * DEG);
  const kz = METRES_PER_DEG;
  const dLat = r / kz + 1e-7;
  const dLon = r / Math.max(kx, 1) + 1e-7;
  const x0 = lonToTileX(center.lon - dLon, z);
  const x1 = lonToTileX(center.lon + dLon, z);
  const y0 = latToTileY(center.lat + dLat, z);
  const y1 = latToTileY(center.lat - dLat, z);
  const tiles: Array<{ tile: TileRef; d: number }> = [];

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const tile = tileRef(x, y, z);
      const gapX =
        Math.max(tile.bbox.west - center.lon, 0, center.lon - tile.bbox.east) * kx;
      const gapZ =
        Math.max(tile.bbox.south - center.lat, 0, center.lat - tile.bbox.north) * kz;
      const d = Math.hypot(gapX, gapZ);
      if (d > r + 1) continue;
      // Distance of the tile centre, only to fetch the nearest tiles first.
      const midLon = (tile.bbox.west + tile.bbox.east) / 2;
      const midLat = (tile.bbox.south + tile.bbox.north) / 2;
      const dc = Math.hypot((midLon - center.lon) * kx, (midLat - center.lat) * kz);
      tiles.push({ tile, d: d + dc * 1e-6 });
    }
  }

  tiles.sort((a, b) => a.d - b.d || a.tile.key.localeCompare(b.tile.key));
  return tiles.map((item) => item.tile);
}

function localMetres(lon: number, lat: number, center: GeoPoint): [number, number] {
  return [
    (lon - center.lon) * METRES_PER_DEG * Math.cos(clampLat(center.lat) * DEG),
    (lat - center.lat) * METRES_PER_DEG,
  ];
}

function segmentDist2(ax: number, az: number, bx: number, bz: number): number {
  const vx = bx - ax;
  const vz = bz - az;
  const len2 = vx * vx + vz * vz;
  let t = len2 > 1e-12 ? -(ax * vx + az * vz) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const px = ax + t * vx;
  const pz = az + t * vz;
  return px * px + pz * pz;
}

function ringEnclosesOrigin(ring: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    if (zi > 0 !== zj > 0 && 0 < ((xj - xi) * (0 - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * A way is kept whole when any of its points or segments comes within the
 * disc, or when it is a closed area that encloses the centre (a forest or a
 * lake larger than the loaded region must not vanish just because all its
 * vertices are outside).
 */
function wayTouchesDisc(way: RawWay, center: GeoPoint, radius: number): boolean {
  const pts = way.coords.map((c) => localMetres(c.lon, c.lat, center));
  if (pts.length === 0) return false;
  const limit2 = (radius + 2) ** 2;
  for (const p of pts) {
    if (p[0] * p[0] + p[1] * p[1] <= limit2) return true;
  }
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (segmentDist2(a[0], a[1], b[0], b[1]) <= limit2) return true;
  }
  if (pts.length >= 4) {
    const a = pts[0];
    const b = pts[pts.length - 1];
    const closed = Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.5;
    if (closed && ringEnclosesOrigin(pts.slice(0, -1))) return true;
  }
  return false;
}

function wayKey(way: RawWay): string {
  if (way.id !== 0) return `id:${way.id}`;
  const a = way.coords[0];
  const b = way.coords[way.coords.length - 1];
  return `raw:${a.lon.toFixed(7)},${a.lat.toFixed(7)}:${b.lon.toFixed(7)},${b.lat.toFixed(7)}:${way.coords.length}:${way.tags.highway ?? ''}:${way.tags.building ?? ''}`;
}

type WayBucket =
  | 'roads'
  | 'buildings'
  | 'areas'
  | 'waterways'
  | 'coastlines'
  | 'railways'
  | 'barriers';

function collectWays(
  bucket: WayBucket,
  samples: TileSample[],
  center: GeoPoint,
  radius: number,
  seen: Set<string>,
): RawWay[] {
  const out: RawWay[] = [];
  for (const sample of samples) {
    const ways = sample.data[bucket] ?? [];
    for (const way of ways) {
      if (way.coords.length < 2) continue;
      if (!wayTouchesDisc(way, center, radius)) continue;
      // Adjacent tiles both return the complete way when it crosses their
      // boundary: keep one copy so a road is not doubled in the graph.
      const key = `${bucket}:${wayKey(way)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(way);
    }
  }
  return out;
}

/**
 * Merge loaded tiles into one world around a requested disc. The extra corners
 * sent by square tiles are discarded, ways shared by two tiles are kept once,
 * and the returned radius is the one requested so the rest of the app keeps
 * its usual region contract.
 */
export function mergeTileWorlds(
  samples: TileSample[],
  center: GeoPoint,
  radius: number,
  failed = 0,
): WorldData {
  const seen = new Set<string>();
  const roads = collectWays('roads', samples, center, radius, seen);
  const buildings = collectWays('buildings', samples, center, radius, seen);
  const areas = collectWays('areas', samples, center, radius, seen);
  const waterways = collectWays('waterways', samples, center, radius, seen);
  const coastlines = collectWays('coastlines', samples, center, radius, seen);
  const railways = collectWays('railways', samples, center, radius, seen);
  const barriers = collectWays('barriers', samples, center, radius, seen);

  const seenTrees = new Set<string>();
  const trees: GeoPoint[] = [];
  const treeLimit2 = (radius + 2) ** 2;
  for (const sample of samples) {
    for (const tree of sample.data.trees ?? []) {
      const [x, z] = localMetres(tree.lon, tree.lat, center);
      if (x * x + z * z > treeLimit2) continue;
      const key = `${tree.lat.toFixed(7)},${tree.lon.toFixed(7)}`;
      if (seenTrees.has(key)) continue;
      seenTrees.add(key);
      trees.push({ lon: tree.lon, lat: tree.lat });
    }
  }

  const sources = Array.from(
    new Set(samples.map((sample) => sample.data.source).filter((value) => value.length > 0)),
  );
  let source = sources.join(' + ') || 'OSM';
  source += ` · ${samples.length} ${samples.length > 1 ? 'tuiles' : 'tuile'}`;
  if (failed > 0) {
    source += ` · ${failed} ${failed > 1 ? 'tuiles indisponibles' : 'tuile indisponible'}`;
  }

  return {
    roads,
    buildings,
    areas,
    waterways,
    coastlines,
    railways,
    barriers,
    trees,
    center: { lon: center.lon, lat: center.lat },
    radius,
    source,
  };
}

type TileOutcome = { ok: true; data: WorldData } | { ok: false; error: string };

interface CacheEntry {
  data: WorldData;
  used: number;
}

/**
 * Rolling cache of map tiles around the rider. Only missing tiles are fetched;
 * requested tiles are protected from eviction, and the other cached tiles are
 * dropped least-recently-used first.
 */
export class TileWorldLoader {
  private readonly fetchTile: TileFetcher;
  private readonly maxCached: number;
  private readonly maxConcurrent: number;
  private cache = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<TileOutcome>>();
  private queue: Array<() => void> = [];
  private active = 0;
  private tick = 0;
  private fetches = 0;
  private failures = 0;

  constructor(
    fetchTile: TileFetcher = fetchBboxWorldData,
    options: TileLoaderOptions = {},
  ) {
    this.fetchTile = fetchTile;
    this.maxCached = Math.max(1, options.maxCached ?? MAX_CACHED_TILES);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? MAX_PARALLEL_TILES);
  }

  stats(): TileLoaderStats {
    return {
      cached: this.cache.size,
      inflight: this.inflight.size,
      fetches: this.fetches,
      failures: this.failures,
    };
  }

  /** Fetch missing tiles around a disc and merge them into one world. */
  async loadAround(
    center: GeoPoint,
    radius: number,
    onStatus?: (message: string) => void,
    onProgress?: DownloadProgress,
    signal?: AbortSignal,
  ): Promise<WorldData> {
    const needed = tilesForCircle(center, radius);
    const protect = new Set(needed.map((tile) => tile.key));
    const outcomes = new Map<string, TileOutcome>();
    const missing: TileRef[] = [];

    for (const tile of needed) {
      const entry = this.cache.get(tile.key);
      if (entry) {
        entry.used = ++this.tick;
        outcomes.set(tile.key, { ok: true, data: entry.data });
      } else {
        missing.push(tile);
      }
    }

    if (missing.length === 0) {
      onStatus?.(
        `Routes OSM · ${needed.length} ${needed.length > 1 ? 'tuiles en cache' : 'tuile en cache'}`,
      );
      onProgress?.(1);
    } else {
      const total = missing.length;
      let done = 0;
      onStatus?.(
        `Routes OSM · ${total} ${total > 1 ? 'tuiles à charger' : 'tuile à charger'}`,
      );
      onProgress?.(0);
      await Promise.all(
        missing.map((tile, index) =>
          this.getTile(
            tile,
            (message) => onStatus?.(`Tuile ${index + 1}/${total} · ${message}`),
            signal,
          ).then((outcome) => {
            outcomes.set(tile.key, outcome);
            done++;
            onProgress?.(done / total);
            onStatus?.(`Routes OSM · ${done}/${total} ${total > 1 ? 'tuiles' : 'tuile'}`);
            return outcome;
          }),
        ),
      );
    }

    if (signal?.aborted) throw new Error('Requête annulée');

    const samples: TileSample[] = [];
    let failed = 0;
    let firstError = '';
    for (const tile of needed) {
      const outcome = outcomes.get(tile.key);
      if (outcome?.ok) {
        samples.push({ tile, data: outcome.data });
      } else {
        failed++;
        if (!firstError && outcome) firstError = outcome.error;
      }
    }
    if (samples.length === 0) {
      const detail = firstError ? ` Détail : ${firstError}` : '';
      throw new Error(`Impossible de charger les tuiles OSM.${detail}`);
    }

    const merged = mergeTileWorlds(samples, center, radius, failed);
    this.evict(protect);
    return merged;
  }

  /**
   * Warm the cache around the rider ahead of the next region reload. Errors
   * are kept for the next real load (which shows them); a prefetch is silent.
   */
  async prefetch(center: GeoPoint, radius: number, signal?: AbortSignal): Promise<number> {
    const needed = tilesForCircle(center, radius);
    const protect = new Set(needed.map((tile) => tile.key));
    const missing = needed.filter((tile) => !this.cache.has(tile.key));
    if (missing.length === 0) return 0;
    const results = await Promise.all(missing.map((tile) => this.getTile(tile, undefined, signal)));
    let ok = 0;
    for (const outcome of results) if (outcome.ok) ok++;
    for (const tile of needed) {
      const entry = this.cache.get(tile.key);
      if (entry) entry.used = ++this.tick;
    }
    this.evict(protect);
    return ok;
  }

  private getTile(
    tile: TileRef,
    onStatus?: (message: string) => void,
    signal?: AbortSignal,
  ): Promise<TileOutcome> {
    const cached = this.cache.get(tile.key);
    if (cached) {
      cached.used = ++this.tick;
      return Promise.resolve({ ok: true, data: cached.data });
    }
    const running = this.inflight.get(tile.key);
    if (running) return running;
    let task: Promise<TileOutcome>;
    task = this.schedule(async (): Promise<TileOutcome> => {
      try {
        const data = await this.fetchTile(tile.bbox, onStatus, undefined, signal);
        this.fetches++;
        this.cache.set(tile.key, { data, used: ++this.tick });
        return { ok: true, data };
      } catch (error) {
        this.failures++;
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }).finally(() => {
      if (this.inflight.get(tile.key) === task) this.inflight.delete(tile.key);
    });
    this.inflight.set(tile.key, task);
    return task;
  }

  private schedule<T>(job: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        this.active++;
        void Promise.resolve()
          .then(job)
          .then(resolve, reject)
          .finally(() => {
            this.active--;
            this.pump();
          });
      };
      if (this.active < this.maxConcurrent) run();
      else this.queue.push(run);
    });
  }

  private pump(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next) next();
    }
  }

  private evict(protect: Set<string>): void {
    while (this.cache.size > this.maxCached) {
      let oldestKey: string | null = null;
      let oldestUsed = Infinity;
      for (const [key, entry] of this.cache) {
        if (protect.has(key)) continue;
        if (entry.used < oldestUsed) {
          oldestUsed = entry.used;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
      this.cache.delete(oldestKey);
    }
  }
}
