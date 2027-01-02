// Tiled OpenStreetMap loading around the rider.
//
// A ride used to ask for one big disc around the start, then ask for the whole
// disc again every time the rider reached 60 % of its radius. The map is now
// cut into square Web-Mercator tiles: only the tiles the disc touches are
// fetched, they stay cached in memory while the rider stays around them, and
// the next ring is prefetched before the region reload needs it. Since the
// ride loop keeps moving, a hundred-kilometre ride follows a rolling window of
// tiles instead of downloading the same area again and again.

import { photoHouseWays } from './extrahouses';
import { DEG, GeoPoint } from './geo';
import { defaultTileStorage, TileStorage } from './offline';
import { BBox, DownloadProgress, fetchBboxWorldData, RawPoint, RawWay, WorldData } from './osm';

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
  /** On-device tile cache; null disables it, omitted uses IndexedDB. */
  storage?: TileStorage | null;
}

export interface TileLoaderStats {
  cached: number;
  inflight: number;
  fetches: number;
  failures: number;
}

/** Tiles around the rider, with only the tiles never delivered to the ride. */
export interface TileClaim {
  /** World clipped to the requested disc, as `loadAround` returns. */
  world: WorldData;
  /** Every tile of the disc, from the cache or freshly fetched. */
  samples: TileSample[];
  /** Tiles never claimed before (including tiles warmed by a prefetch). */
  fresh: TileSample[];
  failed: number;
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

export function wayKey(way: RawWay): string {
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
  const seenFurniture = new Set<string>();
  const furniture: RawPoint[] = [];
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
    for (const point of sample.data.furniture ?? []) {
      const [x, z] = localMetres(point.lon, point.lat, center);
      if (x * x + z * z > treeLimit2) continue;
      const key = `${point.lat.toFixed(7)},${point.lon.toFixed(7)}`;
      if (seenFurniture.has(key)) continue;
      seenFurniture.add(key);
      furniture.push(point);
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
    furniture,
    trees,
    center: { lon: center.lon, lat: center.lat },
    radius,
    source,
  };
}

type TileOutcome = { ok: true; data: WorldData } | { ok: false; error: string };

/**
 * Add the houses measured on the orthophoto to the tile they stand in. Done
 * on every hand-over, cached tiles included, so an old on-device tile gains
 * them without being downloaded again. The cached data itself stays clean.
 */
function withPhotoHouses(tile: TileRef, data: WorldData): WorldData {
  const extra = photoHouseWays(tile.bbox);
  if (extra.length === 0) return data;
  return { ...data, buildings: [...data.buildings, ...extra] };
}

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
  private readonly storage: TileStorage | null;
  private cache = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<TileOutcome>>();
  private queue: Array<() => void> = [];
  private active = 0;
  private tick = 0;
  private fetches = 0;
  private failures = 0;
  /** Tiles already handed to the ride's decor stream. */
  private claimed = new Set<string>();

  constructor(
    fetchTile: TileFetcher = fetchBboxWorldData,
    options: TileLoaderOptions = {},
  ) {
    this.fetchTile = fetchTile;
    this.maxCached = Math.max(1, options.maxCached ?? MAX_CACHED_TILES);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? MAX_PARALLEL_TILES);
    this.storage = options.storage === undefined ? defaultTileStorage : options.storage;
  }

  stats(): TileLoaderStats {
    return {
      cached: this.cache.size,
      inflight: this.inflight.size,
      fetches: this.fetches,
      failures: this.failures,
    };
  }

  /** Fetch every missing tile of a disc and return the samples in order. */
  private async acquire(
    center: GeoPoint,
    radius: number,
    onStatus?: (message: string) => void,
    onProgress?: DownloadProgress,
    signal?: AbortSignal,
  ): Promise<{ samples: TileSample[]; failed: number }> {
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
      // The tile error already says what failed (HTTP 429, timeout, cut link).
      throw new Error(firstError || 'Impossible de charger les tuiles OSM.');
    }

    this.evict(protect);
    return { samples, failed };
  }

  /** Fetch missing tiles around a disc and merge them into one world. */
  async loadAround(
    center: GeoPoint,
    radius: number,
    onStatus?: (message: string) => void,
    onProgress?: DownloadProgress,
    signal?: AbortSignal,
  ): Promise<WorldData> {
    const { samples, failed } = await this.acquire(center, radius, onStatus, onProgress, signal);
    return mergeTileWorlds(samples, center, radius, failed);
  }

  /** Clear the per-ride claim set; the downloaded tiles stay cached. */
  resetClaims(): void {
    this.claimed.clear();
  }

  /**
   * Forget that some tiles were already handed to this ride: the ground they
   * cover was dropped from the kept world, so coming back claims them again.
   */
  release(keys: string[]): void {
    for (const key of keys) this.claimed.delete(key);
  }

  /**
   * Like `loadAround`, but remembers which tiles the ride has already added to
   * its scene: `fresh` holds only the tiles never delivered before. A tile
   * warmed by `prefetch` is still fresh until a ride claims it.
   */
  async claimAround(
    center: GeoPoint,
    radius: number,
    onStatus?: (message: string) => void,
    onProgress?: DownloadProgress,
    signal?: AbortSignal,
  ): Promise<TileClaim> {
    const { samples, failed } = await this.acquire(center, radius, onStatus, onProgress, signal);
    const world = mergeTileWorlds(samples, center, radius, failed);
    const fresh = samples.filter((sample) => !this.claimed.has(sample.tile.key));
    for (const sample of samples) this.claimed.add(sample.tile.key);
    return { world, samples, fresh, failed };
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
      return Promise.resolve({ ok: true, data: withPhotoHouses(tile, cached.data) });
    }
    const running = this.inflight.get(tile.key);
    if (running) return running;
    let task: Promise<TileOutcome>;
    task = this.schedule(async (): Promise<TileOutcome> => {
      // The load was abandoned while this tile waited in the queue: do not
      // spend a request on it.
      if (signal?.aborted) return { ok: false, error: 'Requête annulée' };
      try {
        // A tile kept on the device from an earlier visit needs no network.
        const stored = this.storage
          ? await this.storage.get(tile.key).catch(() => null)
          : null;
        if (stored && Array.isArray(stored.roads)) {
          this.cache.set(tile.key, { data: stored, used: ++this.tick });
          return { ok: true, data: withPhotoHouses(tile, stored) };
        }
        // A failed tile is not kept: trying again fetches only this one.
        const data = await this.fetchTile(tile.bbox, onStatus, undefined, signal);
        this.fetches++;
        this.cache.set(tile.key, { data, used: ++this.tick });
        if (this.storage) void this.storage.put(tile.key, data).catch(() => {});
        return { ok: true, data: withPhotoHouses(tile, data) };
      } catch (error) {
        if (!signal?.aborted) this.failures++;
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

const WAY_BUCKETS: Array<Exclude<WayBucket, 'trees'>> = [
  'roads',
  'buildings',
  'areas',
  'waterways',
  'coastlines',
  'railways',
  'barriers',
];

function emptyWorld(center: GeoPoint, radius: number, source: string): WorldData {
  return {
    roads: [],
    buildings: [],
    areas: [],
    waterways: [],
    coastlines: [],
    railways: [],
    barriers: [],
    furniture: [],
    trees: [],
    center: { lon: center.lon, lat: center.lat },
    radius,
    source,
  };
}

/** The new content brought by one tile, with no item already owned by an earlier tile. */
export interface TileContribution {
  tile: TileRef;
  delta: WorldData;
}

export interface AccumulationResult {
  tiles: TileContribution[];
  /** Every new item of the batch, merged once across the tiles. */
  delta: WorldData;
  addedWays: number;
  addedTrees: number;
  totalTiles: number;
}

/** What one prune removed from the accumulated world. */
export interface PruneResult {
  /** Tiles the caller must release from the ride's claims. */
  released: string[];
  droppedWays: number;
  droppedTrees: number;
  droppedFurniture: number;
}

/** Distance from a point to a tile rectangle, in metres (zero inside). */
function tileGap(bbox: BBox, center: GeoPoint): number {
  const kx = METRES_PER_DEG * Math.cos(clampLat(center.lat) * DEG);
  const kz = METRES_PER_DEG;
  const west = (bbox.west - center.lon) * kx;
  const east = (bbox.east - center.lon) * kx;
  const south = (bbox.south - center.lat) * kz;
  const north = (bbox.north - center.lat) * kz;
  const gapX = Math.max(-east, 0, west);
  const gapZ = Math.max(-north, 0, south);
  return Math.hypot(gapX, gapZ);
}

/**
 * The decor world of a ride, grown tile after tile. Each way and each tree
 * enters once, even when two adjacent tiles both return it: the scene can then
 * append only the fresh content of a tile without ever rebuilding what is
 * already on screen.
 */
export class WorldAccumulator {
  world: WorldData;
  private seen = new Map<Exclude<WayBucket, 'trees'>, Set<string>>();
  private seenTrees = new Set<string>();
  private seenFurniture = new Set<string>();
  private sources = new Set<string>();
  private tileKeys = new Set<string>();
  private tileCount = 0;
  /** Rectangle of every tile still held in the world. */
  private tiles = new Map<string, BBox>();

  constructor(center: GeoPoint = { lon: 0, lat: 0 }, radius = 0) {
    this.world = emptyWorld(center, radius, 'OSM');
    this.reset(center, radius);
  }

  reset(center: GeoPoint, radius = 0): void {
    this.world = emptyWorld(center, radius, 'OSM');
    this.seen.clear();
    this.seenTrees.clear();
    this.seenFurniture.clear();
    this.sources.clear();
    this.tileKeys.clear();
    this.tileCount = 0;
    this.tiles.clear();
    for (const bucket of WAY_BUCKETS) this.seen.set(bucket, new Set());
  }

  /**
   * Drop everything that lies wholly outside a disc around `center`.
   *
   * A very long ride used to keep the roads and decor of every tile it ever
   * crossed. Once the rider has left that ground far behind, the old part is
   * removed and its keys are forgotten: back in the place, the tiles are
   * claimed again and their content enters the world a second time. A way
   * that still reaches into the disc is kept whole, so no road is cut at the
   * edge of the kept ground.
   */
  prune(center: GeoPoint, radius: number): PruneResult {
    const limit = Math.max(0, radius);
    const kx = METRES_PER_DEG * Math.cos(clampLat(center.lat) * DEG);
    const kz = METRES_PER_DEG;
    let droppedWays = 0;
    for (const bucket of WAY_BUCKETS) {
      const kept = this.world[bucket].filter((way) => wayTouchesDisc(way, center, limit));
      droppedWays += this.world[bucket].length - kept.length;
      this.world[bucket] = kept;
      // Keys of the dropped ways leave the dedupe set: seen again, the way
      // enters the world again.
      const seen = this.seen.get(bucket)!;
      seen.clear();
      for (const way of kept) seen.add(`${bucket}:${wayKey(way)}`);
    }
    const limit2 = (limit + 2) ** 2;
    const within = (point: GeoPoint): boolean => {
      const x = (point.lon - center.lon) * kx;
      const z = (point.lat - center.lat) * kz;
      return x * x + z * z <= limit2;
    };
    const trees = this.world.trees.filter(within);
    const droppedTrees = this.world.trees.length - trees.length;
    this.world.trees = trees;
    this.seenTrees.clear();
    for (const tree of trees) this.seenTrees.add(`${tree.lat.toFixed(7)},${tree.lon.toFixed(7)}`);
    const furniture = this.world.furniture.filter(within);
    const droppedFurniture = this.world.furniture.length - furniture.length;
    this.world.furniture = furniture;
    this.seenFurniture.clear();
    for (const point of furniture) {
      this.seenFurniture.add(`${point.lat.toFixed(7)},${point.lon.toFixed(7)}`);
    }
    const released: string[] = [];
    for (const [key, bbox] of [...this.tiles]) {
      if (tileGap(bbox, center) <= limit) continue;
      released.push(key);
      this.tiles.delete(key);
    }
    this.world.center = { lon: center.lon, lat: center.lat };
    this.world.radius = limit;
    return { released, droppedWays, droppedTrees, droppedFurniture };
  }

  /** Add tile samples and return only what was not already in the world. */
  addSamples(center: GeoPoint, radius: number, samples: TileSample[]): AccumulationResult {
    const merged = emptyWorld(center, radius, '');
    const tiles: TileContribution[] = [];
    let addedWays = 0;
    let addedTrees = 0;

    for (const sample of samples) {
      const tileDelta = emptyWorld(center, radius, sample.data.source);
      for (const bucket of WAY_BUCKETS) {
        const seen = this.seen.get(bucket)!;
        const incoming = sample.data[bucket] ?? [];
        for (const way of incoming) {
          if (way.coords.length < 2) continue;
          const key = `${bucket}:${wayKey(way)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          tileDelta[bucket].push(way);
          merged[bucket].push(way);
          this.world[bucket].push(way);
          addedWays++;
        }
      }
      for (const tree of sample.data.trees ?? []) {
        const key = `${tree.lat.toFixed(7)},${tree.lon.toFixed(7)}`;
        if (this.seenTrees.has(key)) continue;
        this.seenTrees.add(key);
        tileDelta.trees.push(tree);
        merged.trees.push(tree);
        this.world.trees.push(tree);
        addedTrees++;
      }
      for (const point of sample.data.furniture ?? []) {
        const key = `${point.lat.toFixed(7)},${point.lon.toFixed(7)}`;
        if (this.seenFurniture.has(key)) continue;
        this.seenFurniture.add(key);
        tileDelta.furniture.push(point);
        merged.furniture.push(point);
        this.world.furniture.push(point);
      }
      if (sample.data.source) this.sources.add(sample.data.source);
      this.tiles.set(sample.tile.key, sample.tile.bbox);
      if (!this.tileKeys.has(sample.tile.key)) {
        this.tileKeys.add(sample.tile.key);
        this.tileCount++;
      }
      tiles.push({ tile: sample.tile, delta: tileDelta });
    }

    this.world.center = { lon: center.lon, lat: center.lat };
    this.world.radius = radius;
    const origins = Array.from(this.sources).join(' + ') || 'OSM';
    this.world.source = `${origins} · ${this.tileCount} ${this.tileCount > 1 ? 'tuiles' : 'tuile'}`;
    merged.center = { lon: center.lon, lat: center.lat };
    merged.radius = radius;
    merged.source = `${origins} · ${samples.length} ${samples.length > 1 ? 'nouvelles tuiles' : 'nouvelle tuile'}`;

    return { tiles, delta: merged, addedWays, addedTrees, totalTiles: this.tileCount };
  }
}
