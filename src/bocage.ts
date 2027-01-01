// Bocage read from the IGN orthophoto.
//
// OSM maps very few roadside hedges in large parts of rural France, while the
// IGN BD ORTHO shows every one of them. This module scans the orthophoto along
// the loaded roads and turns the hedge bands it finds into barrier ways, so the
// existing barrier volumes render them. It is an opt-in layer: OSM always wins,
// a hedge is only added where OSM maps nothing nearby.
//
// The pixel rule was calibrated on the Negreville orthophoto against the
// hedges it already detected: a green tint is required at every brightness
// (a shadow is neutral grey, a hedge is not), and a flat area is rejected
// unless it is strongly green, which keeps mown verges and sunlit fields out.
//
// Everything here is pure apart from `loadIgnTile`, which needs a browser.
// The headless test builds its own tile loader.

import { GeoPoint, LocalProjection, WorldPoint } from './geo';
import { RawWay } from './osm';

/** IGN BD ORTHO, the French national orthophoto. Open licence, covers France. */
export const BOCAGE_ATTRIBUTION = '© IGN BD ORTHO®';
/** Credits of every aerial imagery service the hedge layer can read. */
export const BOCAGE_CREDITS =
  '© IGN BD ORTHO® (France) · © swisstopo (Suisse) · © Beeldmateriaal Nederland / PDOK (Pays-Bas) · ' +
  '© Instituto Geográfico Nacional de España PNOA (Espagne) · © basemap.at (Autriche)';
export const BOCAGE_ZOOM = 18;
export const BOCAGE_TILE_SIZE = 256;
/**
 * Radius of an automatic scan, in metres. Each circle costs about one tile per
 * 80 m of road, so the radius is what decides the wait; 500 m covers the road
 * ahead and is rescanned before the rider reaches its edge.
 */
export const BOCAGE_RADIUS = 500;
/** The rider is scanned again after this much travel, in metres. */
export const BOCAGE_RESCAN_DISTANCE = 350;

const BOCAGE_LAYER = 'ORTHOIMAGERY.ORTHOPHOTOS';

export function bocageTileUrl(tx: number, ty: number, zoom = BOCAGE_ZOOM): string {
  return (
    'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0' +
    `&LAYER=${BOCAGE_LAYER}&STYLE=normal&TILEMATRIXSET=PM` +
    `&TILEMATRIX=${zoom}&TILEROW=${ty}&TILECOL=${tx}&FORMAT=image/jpeg`
  );
}

// ---------------------------------------------------------------------------
// Imagery sources by country
// ---------------------------------------------------------------------------

/** One national aerial imagery service: Web-Mercator 256 px tiles, open access. */
export interface HedgeSource {
  id: string;
  /** Short name shown in the status messages. */
  label: string;
  /** Credit line the licence asks for. */
  attribution: string;
  /** Web-Mercator zoom of the tiles (about 0.5 to 0.8 m per pixel). */
  zoom: number;
  /** True when the imagery covers this geographic point. */
  covers(lat: number, lon: number): boolean;
  /** Address of the tile `tx`, `ty` at the source zoom. */
  tileUrl(tx: number, ty: number): string;
}

type LonLatRing = ReadonlyArray<readonly [lon: number, lat: number]>;

/** Ray casting on a [lon, lat] ring: rough country shapes are enough to pick a source. */
function inRing(lon: number, lat: number, ring: LonLatRing): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function inRings(lon: number, lat: number, rings: readonly LonLatRing[]): boolean {
  return rings.some((ring) => inRing(lon, lat, ring));
}

// Rough outlines: a point just outside a border may pick the neighbour, whose
// tiles then simply have no image there. Good enough to choose a service.
const CH_RING: LonLatRing = [
  [5.96, 46.15], [6.05, 46.35], [6.2, 46.45], [6.45, 46.75], [6.9, 47.05], [7.05, 47.4],
  [7.6, 47.58], [8.6, 47.7], [9.55, 47.6], [9.6, 47.1], [10.45, 47.05], [10.5, 46.85],
  [10.0, 46.5], [10.15, 46.25], [9.45, 46.05], [9.0, 45.82], [8.3, 45.92], [7.0, 45.85],
  [6.5, 46.05], [6.1, 46.1],
];
const NL_RING: LonLatRing = [
  [3.35, 51.4], [4.0, 51.5], [4.2, 52.1], [4.8, 52.5], [5.0, 53.0], [5.3, 53.5], [6.8, 53.5],
  [7.2, 53.4], [7.1, 52.9], [7.0, 52.5], [7.05, 51.9], [6.5, 51.85], [6.1, 51.5], [5.6, 51.05],
  [5.35, 50.8], [5.0, 50.8], [4.5, 51.35], [3.6, 51.35],
];
const ES_RINGS: readonly LonLatRing[] = [
  [
    [-9.3, 43.6], [-7.5, 43.8], [-4, 43.5], [-1.8, 43.4], [0.5, 42.8], [3.2, 42.4], [3.0, 41.7],
    [0.0, 40.0], [-0.5, 38.2], [-2.0, 36.7], [-5.4, 36.0], [-7.4, 36.9], [-9.5, 37.0], [-9.3, 39.5],
    [-9.2, 41.9], [-9.0, 43.2],
  ],
  [[1.1, 38.6], [4.5, 38.6], [4.5, 40.2], [1.1, 40.2]],
  [[-18.3, 27.5], [-13.3, 27.5], [-13.3, 29.5], [-18.3, 29.5]],
];
const AT_RING: LonLatRing = [
  [9.5, 47.0], [9.6, 47.55], [11.0, 47.7], [12.2, 48.1], [12.75, 48.58], [13.8, 48.77], [14.9, 48.9],
  [15.9, 48.85], [16.9, 48.7], [17.15, 48.0], [16.5, 47.6], [16.1, 46.9], [15.0, 46.65], [13.7, 46.5],
  [12.1, 46.6], [11.0, 46.8], [10.45, 46.85], [9.6, 47.0],
];
const FR_RINGS: readonly LonLatRing[] = [
  [
    [-5.1, 48.5], [-4.7, 48.6], [-1.5, 49.7], [1.6, 50.95], [2.5, 51.1], [4.0, 49.95], [4.8, 50.1],
    [6.0, 49.5], [7.6, 49.0], [8.2, 49.0], [7.6, 47.6], [7.0, 47.4], [6.0, 46.2], [6.8, 45.8],
    [7.2, 45.4], [6.6, 44.8], [7.5, 43.85], [6.0, 43.1], [4.0, 43.5], [3.0, 42.4], [1.6, 42.5],
    [-1.8, 43.3], [-1.4, 44.6], [-1.6, 46.0], [-2.5, 47.3], [-4.7, 48.0],
  ],
  [[8.5, 41.3], [9.6, 41.3], [9.6, 43.05], [8.5, 43.05]],
];

const WORLD3857 = 20037508.342789244;

/** A PDOK WMS layer read as one Web-Mercator tile of 256 px. */
function pdokTileUrl(layer: string, zoom: number, tx: number, ty: number): string {
  const span = (2 * WORLD3857) / 2 ** zoom;
  const minX = -WORLD3857 + tx * span;
  const maxY = WORLD3857 - ty * span;
  return (
    'https://service.pdok.nl/hwh/luchtfotorgb/wms/v1_0?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0' +
    `&LAYERS=${layer}&STYLES=&FORMAT=image/jpeg&CRS=EPSG:3857` +
    `&BBOX=${minX.toFixed(2)},${(maxY - span).toFixed(2)},${(minX + span).toFixed(2)},${maxY.toFixed(2)}` +
    '&WIDTH=256&HEIGHT=256'
  );
}

/**
 * Imagery services tried in this order. Neighbours come before France so a
 * border point picks the national service more precisely; outside all the
 * outlines there is no aerial photo and the scan stays on OSM.
 */
export const HEDGE_SOURCES: readonly HedgeSource[] = [
  {
    id: 'ch',
    label: 'swisstopo',
    attribution: '© swisstopo',
    zoom: BOCAGE_ZOOM,
    covers: (lat, lon) => inRing(lon, lat, CH_RING),
    tileUrl: (tx, ty) =>
      `https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage-product/default/current/3857/${BOCAGE_ZOOM}/${tx}/${ty}.jpeg`,
  },
  {
    id: 'nl',
    label: 'PDOK',
    attribution: '© Beeldmateriaal Nederland / PDOK',
    zoom: BOCAGE_ZOOM,
    covers: (lat, lon) => inRing(lon, lat, NL_RING),
    tileUrl: (tx, ty) => pdokTileUrl('Actueel_ortho25', BOCAGE_ZOOM, tx, ty),
  },
  {
    id: 'es',
    label: 'PNOA',
    attribution: '© Instituto Geográfico Nacional de España PNOA',
    zoom: BOCAGE_ZOOM,
    covers: (lat, lon) => inRings(lon, lat, ES_RINGS),
    tileUrl: (tx, ty) =>
      'https://www.ign.es/wmts/pnoa-ma?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0' +
      '&LAYER=OI.OrthoimageCoverage&STYLE=default&TILEMATRIXSET=GoogleMapsCompatible' +
      `&TILEMATRIX=${BOCAGE_ZOOM}&TILEROW=${ty}&TILECOL=${tx}&FORMAT=image/jpeg`,
  },
  {
    id: 'at',
    label: 'basemap.at',
    attribution: '© basemap.at',
    zoom: BOCAGE_ZOOM,
    covers: (lat, lon) => inRing(lon, lat, AT_RING),
    tileUrl: (tx, ty) =>
      `https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/${BOCAGE_ZOOM}/${ty}/${tx}.jpeg`,
  },
  {
    id: 'fr',
    label: 'IGN BD ORTHO',
    attribution: BOCAGE_ATTRIBUTION,
    zoom: BOCAGE_ZOOM,
    covers: (lat, lon) => inRings(lon, lat, FR_RINGS),
    tileUrl: (tx, ty) => bocageTileUrl(tx, ty, BOCAGE_ZOOM),
  },
];

/**
 * Address of one tile of a source at any Web-Mercator zoom. The hedge scan
 * reads the source's own zoom; the terrain photo drapes a wider square one zoom
 * lower, so the same services serve both without a second list of URLs.
 */
export function hedgeSourceTileUrl(
  source: HedgeSource,
  tx: number,
  ty: number,
  zoom = source.zoom,
): string {
  switch (source.id) {
    case 'ch':
      return `https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage-product/default/current/3857/${zoom}/${tx}/${ty}.jpeg`;
    case 'nl':
      return pdokTileUrl('Actueel_ortho25', zoom, tx, ty);
    case 'es':
      return (
        'https://www.ign.es/wmts/pnoa-ma?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0' +
        '&LAYER=OI.OrthoimageCoverage&STYLE=default&TILEMATRIXSET=GoogleMapsCompatible' +
        `&TILEMATRIX=${zoom}&TILEROW=${ty}&TILECOL=${tx}&FORMAT=image/jpeg`
      );
    case 'at':
      return `https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/${zoom}/${ty}/${tx}.jpeg`;
    case 'fr':
      return bocageTileUrl(tx, ty, zoom);
    default:
      return source.tileUrl(tx, ty);
  }
}

/** The imagery service that covers a geographic point, or null outside all of them. */
export function hedgeSourceAt(lat: number, lon: number): HedgeSource | null {
  for (const source of HEDGE_SOURCES) {
    if (source.covers(lat, lon)) return source;
  }
  return null;
}

/** Ground resolution of the orthophoto at a latitude, in metres per pixel. */
export function metresPerPixel(lat: number, zoom = BOCAGE_ZOOM): number {
  return (156543.03392804097 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
}

/** Web-Mercator pixel of a geographic point at the scan zoom. */
export function mercatorPixel(lon: number, lat: number, zoom = BOCAGE_ZOOM): { x: number; y: number } {
  const n = 2 ** zoom * BOCAGE_TILE_SIZE;
  const rad = (lat * Math.PI) / 180;
  return {
    x: ((lon + 180) / 360) * n,
    y: ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n,
  };
}

// ---------------------------------------------------------------------------
// Pixel rule
// ---------------------------------------------------------------------------

/**
 * Decision thresholds, measured on the Negreville orthophoto (z18) against
 * 23 000 hedge pixels and 70 000 shoulder / field / carriageway pixels.
 *
 * - `MIN_GREEN`: no vegetation, no hedge. This is what kills a shadowed
 *   carriageway or a gravel shoulder: dark grey has no green excess at all.
 * - `MAX_LUM`: sunlit grass and harvested fields are brighter than a hedge.
 * - `MIN_CONTRAST` / `STRONG_GREEN`: a hedge canopy is broken (leaves, gaps,
 *   its own shadow); a mown verge is flat. Strongly green pixels pass anyway,
 *   because JPEG smoothing flattens small hedges.
 */
export const MIN_GREEN = 4;
export const MAX_LUM = 100;
export const MIN_CONTRAST = 6;
export const STRONG_GREEN = 10;

/** Very dark pixels need a clearer green excess to count as foliage. */
const DARK_LUM = 26;
const DARK_GREEN = 9;

export interface PixelStats {
  /** Mean luminance of the 3×3 window, 0–255. */
  lum: number;
  /** Mean green excess `g - (r + b) / 2` of the window. */
  green: number;
  /** Highest luminance difference inside the window. */
  contrast: number;
}

/** Does this 3×3 window look like the top of a hedge? */
export function isHedgePixel(stats: PixelStats): boolean {
  const { lum, green, contrast } = stats;
  if (green < MIN_GREEN) return false;
  if (lum > MAX_LUM) return false;
  if (lum < DARK_LUM && green < DARK_GREEN) return false;
  return contrast >= MIN_CONTRAST || green >= STRONG_GREEN;
}

export interface TilePixels {
  width: number;
  height: number;
  /** RGBA, row-major. */
  data: Uint8ClampedArray | Uint8Array;
}

/** Reads a 3×3 window of a tile, or null when the window leaves the tile. */
export function tileStats(
  tile: TilePixels,
  tx: number,
  ty: number,
  globalX: number,
  globalY: number,
): PixelStats | null {
  const ix = Math.floor(globalX - tx * BOCAGE_TILE_SIZE);
  const iy = Math.floor(globalY - ty * BOCAGE_TILE_SIZE);
  const w = tile.width;
  const h = tile.height;
  if (ix < 1 || iy < 1 || ix >= w - 1 || iy >= h - 1) return null;
  const data = tile.data;

  let sumLum = 0;
  let sumGreen = 0;
  let minLum = Infinity;
  let maxLum = -Infinity;
  for (let dy = -1; dy <= 1; dy++) {
    const row = (iy + dy) * w;
    for (let dx = -1; dx <= 1; dx++) {
      const i = (row + ix + dx) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      sumLum += lum;
      sumGreen += g - (r + b) / 2;
      if (lum < minLum) minLum = lum;
      if (lum > maxLum) maxLum = lum;
    }
  }
  return { lum: sumLum / 9, green: sumGreen / 9, contrast: maxLum - minLum };
}

// ---------------------------------------------------------------------------
// Settings of the scan
// ---------------------------------------------------------------------------

/** Distances from the road axis probed on each side, in metres. */
const OFFSETS = [2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5, 9.5];
/** Distance between two samples along a road, in metres. */
const SAMPLE_STEP = 1.5;
/** Probes across the road at each offset: a single pixel is noise. */
const ALONG = [-0.4, 0, 0.4];
/** Both sides of the road, offsets outwards then along the road. */
const PROBES_PER_SIDE = OFFSETS.length * ALONG.length;
const PROBES_PER_SAMPLE = PROBES_PER_SIDE * 2;
/** Half width of the smoothing window, in samples (±6 m). */
const SMOOTH = 4;
const SMOOTH_RATIO = 0.65;
/** Shortest hedge kept, in metres. */
const MIN_HEDGE_LENGTH = 10;
/** An OSM barrier this close makes the photo redundant: OSM wins. */
export const OSM_CLEARANCE = 10;
/** Safety stop for a pathological road network. */
const MAX_SAMPLES = 24_000;
/**
 * Tiles fetched in parallel. A zone needs ~100 tiles, so this is what decides
 * how long the first read takes: the IGN answers in ~10 KB and the wait is
 * mostly network latency, not bandwidth.
 */
const CONCURRENCY = 12;

export const BOCAGE_HEDGE_TAGS: Record<string, string> = {
  barrier: 'hedge',
  height: '1.8',
  bocage: 'photo',
};

export type TileLoader = (tx: number, ty: number, signal?: AbortSignal) => Promise<TilePixels | null>;

export interface HedgeScanOptions {
  /** Scan centre, in the local world frame (the projection origin). */
  center: GeoPoint;
  radius: number;
  roads: RawWay[];
  /** Every barrier way OSM already maps, hedges and tree rows included. */
  osmBarriers: RawWay[];
  proj: LocalProjection;
  loadTile: TileLoader;
  /** Web-Mercator zoom of the tiles; the source zoom, 18 by default. */
  zoom?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export interface HedgeScanResult {
  /** Detected hedges, ready for the barrier layer. */
  ways: RawWay[];
  metres: number;
  /** Road length analysed, in metres. */
  roadMetres: number;
  tiles: number;
  /** Tiles the IGN has no image for (sea, border, occasional 404). */
  missingTiles: number;
  /** Tiles that could not be downloaded at all. */
  failedTiles: number;
  /** True when the scan stopped early (abort, network). */
  aborted: boolean;
}

const EMPTY: HedgeScanResult = {
  ways: [],
  metres: 0,
  roadMetres: 0,
  tiles: 0,
  missingTiles: 0,
  failedTiles: 0,
  aborted: false,
};

// ---------------------------------------------------------------------------
// OSM barrier index (what the photo must not duplicate)
// ---------------------------------------------------------------------------

const BARRIER_CELL = 48;

class BarrierGrid {
  private cells = new Map<string, { x0: number; z0: number; x1: number; z1: number }[]>();

  constructor(
    ways: RawWay[],
    proj: LocalProjection,
    private pad = OSM_CLEARANCE,
  ) {
    for (const way of ways) {
      if (way.coords.length < 2) continue;
      let prev = proj.toWorld(way.coords[0].lon, way.coords[0].lat);
      for (let i = 1; i < way.coords.length; i++) {
        const next = proj.toWorld(way.coords[i].lon, way.coords[i].lat);
        this.add({ x0: prev.x, z0: prev.z, x1: next.x, z1: next.z });
        prev = next;
      }
    }
  }

  private add(seg: { x0: number; z0: number; x1: number; z1: number }): void {
    const pad = this.pad;
    const cx0 = Math.floor((Math.min(seg.x0, seg.x1) - pad) / BARRIER_CELL);
    const cx1 = Math.floor((Math.max(seg.x0, seg.x1) + pad) / BARRIER_CELL);
    const cz0 = Math.floor((Math.min(seg.z0, seg.z1) - pad) / BARRIER_CELL);
    const cz1 = Math.floor((Math.max(seg.z0, seg.z1) + pad) / BARRIER_CELL);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const key = `${cx},${cz}`;
        const list = this.cells.get(key);
        if (list) list.push(seg);
        else this.cells.set(key, [seg]);
      }
    }
  }

  /** Distance from a point to the nearest indexed barrier segment, capped. */
  distance(x: number, z: number): number {
    const list = this.cells.get(`${Math.floor(x / BARRIER_CELL)},${Math.floor(z / BARRIER_CELL)}`);
    if (!list) return Infinity;
    let best = Infinity;
    for (const seg of list) {
      const vx = seg.x1 - seg.x0;
      const vz = seg.z1 - seg.z0;
      const len2 = vx * vx + vz * vz;
      let t = len2 < 1e-6 ? 0 : ((x - seg.x0) * vx + (z - seg.z0) * vz) / len2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = Math.hypot(x - (seg.x0 + vx * t), z - (seg.z0 + vz * t));
      if (d < best) best = d;
    }
    return best;
  }
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

interface SampleTrack {
  way: RawWay;
  side: 1 | -1;
  first: number;
  count: number;
}

/**
 * Hand the browser a frame back: the aerial scan runs next to the ride, so its
 * grids and probes are cut into small slices instead of one long blocking loop.
 */
function yieldFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      requestAnimationFrame(finish);
      setTimeout(finish, 60);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

export async function scanHedges(options: HedgeScanOptions): Promise<HedgeScanResult> {
  const { center, radius, roads, osmBarriers, proj, loadTile, signal, onProgress } = options;
  const zoom = options.zoom ?? BOCAGE_ZOOM;
  const mpp = metresPerPixel(center.lat, zoom);
  if (!Number.isFinite(mpp) || mpp <= 0 || radius <= 0) return EMPTY;

  const osm = new BarrierGrid(osmBarriers ?? [], proj);
  // The scan may be re-centred on the rider, so the disc is measured from the
  // scan centre in the local world frame, not from the projection origin.
  const origin = proj.toWorld(center.lon, center.lat);
  const sampleX: number[] = [];
  const sampleZ: number[] = [];
  const normalX: number[] = [];
  const normalZ: number[] = [];
  const tangentX: number[] = [];
  const tangentZ: number[] = [];
  const tracks: SampleTrack[] = [];
  let roadMetres = 0;
  let truncated = false;
  let wayNo = 0;

  for (const way of roads) {
    if (++wayNo % 24 === 0) await yieldFrame();
    if (way.coords.length < 2) continue;
    const tags = way.tags;
    // A hedge does not grow on a bridge deck or inside a tunnel.
    if (tags.bridge || tags.tunnel || tags.covered === 'yes') continue;

    const pts = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
    const start = sampleX.length;

    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const segLen = Math.hypot(b.x - a.x, b.z - a.z);
      if (segLen < 0.5) continue;
      // Keep the walk inside the scanned disc.
      if (
        Math.hypot((a.x + b.x) / 2 - origin.x, (a.z + b.z) / 2 - origin.z) >
        radius + segLen
      ) {
        continue;
      }
      roadMetres += segLen;

      const tx = (b.x - a.x) / segLen;
      const tz = (b.z - a.z) / segLen;
      const nx = -tz;
      const nz = tx;
      const count = Math.max(1, Math.ceil(segLen / SAMPLE_STEP));
      for (let k = 0; k < count; k++) {
        if (sampleX.length >= MAX_SAMPLES) {
          truncated = true;
          break;
        }
        const t = (k + 0.5) / count;
        const x = a.x + (b.x - a.x) * t;
        const z = a.z + (b.z - a.z) * t;
        if (Math.hypot(x - origin.x, z - origin.z) > radius) continue;
        // OSM already maps something here: leave it to OSM.
        if (osm.distance(x, z) <= OSM_CLEARANCE) continue;
        sampleX.push(x);
        sampleZ.push(z);
        normalX.push(nx);
        normalZ.push(nz);
        tangentX.push(tx);
        tangentZ.push(tz);
      }
      if (truncated) break;
    }
    if (truncated) break;

    const count = sampleX.length - start;
    if (count > 0) {
      tracks.push({ way, side: 1, first: start, count });
      tracks.push({ way, side: -1, first: start, count });
    }
  }

  if (sampleX.length === 0) return { ...EMPTY, roadMetres };

  // Pixel position of every sample, once: the projection is a local tangent
  // plane, so an offset in metres is just an offset divided by the resolution.
  const px = new Float64Array(sampleX.length);
  const py = new Float64Array(sampleX.length);
  for (let i = 0; i < sampleX.length; i++) {
    const geo = proj.toGeo(sampleX[i], sampleZ[i]);
    const pixel = mercatorPixel(geo.lon, geo.lat, zoom);
    px[i] = pixel.x;
    py[i] = pixel.y;
  }

  const probes = sampleX.length * PROBES_PER_SAMPLE;
  const probeX = new Float32Array(probes);
  const probeY = new Float32Array(probes);
  // Tile coordinates can be negative west of the prime meridian, so the key is
  // the pair itself, not a packed integer.
  const buckets = new Map<string, number[]>();

  for (let i = 0; i < sampleX.length; i++) {
    if (i > 0 && i % 512 === 0) await yieldFrame();
    const step = 1 / mpp;
    const tx = tangentX[i] * step;
    const tz = tangentZ[i] * step;
    const nx = normalX[i] * step;
    const nz = normalZ[i] * step;
    let p = i * PROBES_PER_SAMPLE;
    for (let side = -1; side <= 1; side += 2) {
      for (const offset of OFFSETS) {
        for (const along of ALONG) {
          const x = px[i] + side * nx * offset + tx * along;
          const y = py[i] + side * nz * offset + tz * along;
          probeX[p] = x;
          probeY[p] = y;
          const key = `${Math.floor(x / BOCAGE_TILE_SIZE)}/${Math.floor(y / BOCAGE_TILE_SIZE)}`;
          const bucket = buckets.get(key);
          if (bucket) bucket.push(p);
          else buckets.set(key, [p]);
          p++;
        }
      }
    }
  }

  // 0 = unknown (tile missing or failed), 1 = hedge, 2 = not hedge.
  const verdict = new Uint8Array(probes);
  const keys = [...buckets.keys()].map((key) => {
    const [tx, ty] = key.split('/').map(Number);
    return { key, tx, ty };
  });
  let missingTiles = 0;
  let failedTiles = 0;
  let aborted = false;

  for (let i = 0; i < keys.length; i += CONCURRENCY) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    const batch = keys.slice(i, i + CONCURRENCY);
    const tiles = await Promise.all(
      batch.map(async ({ tx, ty }) => {
        try {
          return await loadTile(tx, ty, signal);
        } catch {
          return undefined;
        }
      }),
    );

    tiles.forEach((tile, index) => {
      const { key, tx, ty } = batch[index];
      const list = buckets.get(key);
      if (!list) return;
      if (tile === undefined) {
        failedTiles++;
        return;
      }
      if (tile === null) {
        missingTiles++;
        return;
      }
      for (const p of list) {
        const stats = tileStats(tile, tx, ty, probeX[p], probeY[p]);
        if (stats === null) continue;
        verdict[p] = isHedgePixel(stats) ? 1 : 2;
      }
    });

    onProgress?.(Math.min(keys.length, i + CONCURRENCY), keys.length);
    if ((i / CONCURRENCY + 1) % 8 === 0) await yieldFrame();
  }

  // Stopping half-way would place hedges from a partial image: drop the scan.
  if (aborted) {
    return { ...EMPTY, roadMetres, tiles: keys.length, missingTiles, failedTiles, aborted: true };
  }

  // A majority of failed downloads means the service is unreachable: report it
  // instead of returning a map with no hedges at all.
  if (failedTiles > Math.max(3, keys.length * 0.4)) {
    return {
      ...EMPTY,
      roadMetres,
      tiles: keys.length,
      missingTiles,
      failedTiles,
      aborted: false,
    };
  }

  const ways: RawWay[] = [];
  let metres = 0;
  let trackNo = 0;

  for (const track of tracks) {
    if (++trackNo % 12 === 0) await yieldFrame();
    const { first, count, side } = track;
    const present = new Uint8Array(count);
    const unknown = new Uint8Array(count);
    const chosen = new Int8Array(count).fill(-1);

    for (let i = 0; i < count; i++) {
      const base = (first + i) * PROBES_PER_SAMPLE + (side === 1 ? PROBES_PER_SIDE : 0);
      let usable = 0;
      for (let o = 0; o < OFFSETS.length; o++) {
        let hit = 0;
        let known = 0;
        for (let a = 0; a < ALONG.length; a++) {
          const v = verdict[base + o * ALONG.length + a];
          if (v === 0) continue;
          known++;
          if (v === 1) hit++;
        }
        // Two of the three along-probes must agree: one dark pixel is noise.
        if (known >= 2) {
          usable++;
          if (hit >= 2) {
            present[i] = 1;
            if (chosen[i] < 0) chosen[i] = o;
          }
        }
      }
      // A sample whose probes all fell on missing tiles carries no evidence.
      if (usable === 0) unknown[i] = 1;
    }

    const smooth = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      let known = 0;
      let seen = 0;
      for (let q = Math.max(0, i - SMOOTH); q <= Math.min(count - 1, i + SMOOTH); q++) {
        if (unknown[q]) continue;
        known++;
        if (present[q]) seen++;
      }
      smooth[i] = known >= 2 && seen / known >= SMOOTH_RATIO ? 1 : 0;
    }

    let i = 0;
    while (i < count) {
      if (!smooth[i]) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < count && smooth[j + 1]) j++;
      const length = (j - i) * SAMPLE_STEP;
      if (length >= MIN_HEDGE_LENGTH) {
        const points: WorldPoint[] = [];
        for (let q = i; q <= j; q++) {
          const ds: number[] = [];
          for (let k = Math.max(i, q - 3); k <= Math.min(j, q + 3); k++) {
            if (chosen[k] >= 0) ds.push(OFFSETS[chosen[k]]);
          }
          const offset = ds.length > 0 ? ds.sort((a, b) => a - b)[ds.length >> 1] : OFFSETS[0];
          const s = first + q;
          points.push({
            x: sampleX[s] + normalX[s] * side * offset,
            z: sampleZ[s] + normalZ[s] * side * offset,
          });
        }
        const coords: GeoPoint[] = [];
        for (const p of points) {
          const geo = proj.toGeo(p.x, p.z);
          coords.push({ lon: geo.lon, lat: geo.lat });
        }
        ways.push({ id: -(ways.length + 1), tags: { ...BOCAGE_HEDGE_TAGS }, coords });
        metres += length;
      }
      i = j + 1;
    }
  }

  return {
    ways,
    metres,
    roadMetres,
    tiles: keys.length,
    missingTiles,
    failedTiles,
    aborted: truncated,
  };
}

// ---------------------------------------------------------------------------
// Field and garden boundaries read from the orthophoto
// ---------------------------------------------------------------------------

/** Grid step of the plot scan, in metres. */
export const FIELD_STEP = 1.5;
/**
 * A plot boundary stands this far from a road axis: the road scan already reads
 * the verge (2.5 to 9.5 m from the axis), and this gap keeps the two scans from
 * drawing the same hedge twice.
 */
export const FIELD_ROAD_MARGIN = 11;
/** Shortest plot boundary kept, in metres. */
export const FIELD_MIN_LENGTH = 12;
/**
 * A hedge is a line, not a wood: the median thickness of the band across the
 * line stays within this many cells (4.5 m). A wood, a copse or a garden tree
 * canopy is wider and is left out.
 */
export const FIELD_MAX_THICK = 3;
/** One missing sample does not cut a hedge line. */
const FIELD_GAP = 1;

export interface FieldScanResult {
  /** Plot boundaries, ready for the barrier layer. */
  ways: RawWay[];
  metres: number;
  tiles: number;
  missingTiles: number;
  failedTiles: number;
  aborted: boolean;
}

const EMPTY_FIELD: FieldScanResult = {
  ways: [],
  metres: 0,
  tiles: 0,
  missingTiles: 0,
  failedTiles: 0,
  aborted: false,
};

/**
 * Read the hedges that close fields and gardens, away from the roads. The road
 * scan only looks at the verge; in a bocage every field edge, every garden
 * hedge is a line the photo shows. The whole disc is sampled on a 1.5 m grid,
 * each hedge cell is grouped with the others on its line in four directions
 * (east, south, south-east, south-west), and a long, thin run of cells becomes
 * one hedge. The longest runs are kept first so a diagonal hedge is not drawn
 * twice. OSM still wins: nothing is sampled near a mapped barrier, or on the
 * road verge.
 */
export async function scanFieldBoundaries(
  options: HedgeScanOptions,
): Promise<FieldScanResult> {
  const { center, radius, roads, osmBarriers, proj, loadTile, signal, onProgress } = options;
  const zoom = options.zoom ?? BOCAGE_ZOOM;
  const mpp = metresPerPixel(center.lat, zoom);
  if (!Number.isFinite(mpp) || mpp <= 0 || radius <= 0) return { ...EMPTY_FIELD };

  const step = FIELD_STEP;
  const osm = new BarrierGrid(osmBarriers ?? [], proj);
  const roadGrid = new BarrierGrid(roads, proj, FIELD_ROAD_MARGIN);
  const origin = proj.toWorld(center.lon, center.lat);
  const gx0 = Math.floor((origin.x - radius) / step);
  const gx1 = Math.floor((origin.x + radius) / step);
  const gz0 = Math.floor((origin.z - radius) / step);
  const gz1 = Math.floor((origin.z + radius) / step);
  const width = gx1 - gx0 + 1;
  const height = gz1 - gz0 + 1;

  // 0 = unknown (missing tile), 1 = hedge, 2 = not hedge.
  const mask = new Uint8Array(width * height);
  const probeX: number[] = [];
  const probeY: number[] = [];
  const probeIndex: number[] = [];
  const buckets = new Map<string, number[]>();
  for (let gz = gz0; gz <= gz1; gz++) {
    if (gz > gz0 && (gz - gz0) % 32 === 0) await yieldFrame();
    for (let gx = gx0; gx <= gx1; gx++) {
      const x = (gx + 0.5) * step;
      const z = (gz + 0.5) * step;
      if (Math.hypot(x - origin.x, z - origin.z) > radius) continue;
      if (roadGrid.distance(x, z) < FIELD_ROAD_MARGIN) continue;
      if (osm.distance(x, z) <= OSM_CLEARANCE) continue;
      const geo = proj.toGeo(x, z);
      const pixel = mercatorPixel(geo.lon, geo.lat, zoom);
      // The 3×3 window of a sample needs one pixel of margin inside its tile:
      // a sample on a tile seam would be dropped and leave a hole in the grid.
      const fx = pixel.x - Math.floor(pixel.x / BOCAGE_TILE_SIZE) * BOCAGE_TILE_SIZE;
      const fy = pixel.y - Math.floor(pixel.y / BOCAGE_TILE_SIZE) * BOCAGE_TILE_SIZE;
      if (fx < 1) pixel.x += 1;
      else if (fx >= BOCAGE_TILE_SIZE - 1) pixel.x -= 1;
      if (fy < 1) pixel.y += 1;
      else if (fy >= BOCAGE_TILE_SIZE - 1) pixel.y -= 1;
      const p = probeX.length;
      probeX.push(pixel.x);
      probeY.push(pixel.y);
      probeIndex.push((gz - gz0) * width + (gx - gx0));
      const key = `${Math.floor(pixel.x / BOCAGE_TILE_SIZE)}/${Math.floor(pixel.y / BOCAGE_TILE_SIZE)}`;
      const bucket = buckets.get(key);
      if (bucket) bucket.push(p);
      else buckets.set(key, [p]);
    }
  }

  const keys = [...buckets.keys()].map((key) => {
    const [tx, ty] = key.split('/').map(Number);
    return { key, tx, ty };
  });
  const verdict = new Uint8Array(probeX.length);
  let missingTiles = 0;
  let failedTiles = 0;
  let aborted = false;

  for (let i = 0; i < keys.length; i += CONCURRENCY) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    const batch = keys.slice(i, i + CONCURRENCY);
    const tiles = await Promise.all(
      batch.map(async ({ tx, ty }) => {
        try {
          return await loadTile(tx, ty, signal);
        } catch {
          return undefined;
        }
      }),
    );
    tiles.forEach((tile, index) => {
      const { key, tx, ty } = batch[index];
      const list = buckets.get(key);
      if (!list) return;
      if (tile === undefined) {
        failedTiles++;
        return;
      }
      if (tile === null) {
        missingTiles++;
        return;
      }
      for (const p of list) {
        const stats = tileStats(tile, tx, ty, probeX[p], probeY[p]);
        if (stats === null) continue;
        verdict[p] = isHedgePixel(stats) ? 1 : 2;
      }
    });
    onProgress?.(Math.min(keys.length, i + CONCURRENCY), keys.length);
    if ((i / CONCURRENCY + 1) % 8 === 0) await yieldFrame();
  }

  if (aborted) {
    return { ...EMPTY_FIELD, tiles: keys.length, missingTiles, failedTiles, aborted: true };
  }
  // Most downloads failed: the service is unreachable, add nothing.
  if (failedTiles > Math.max(3, keys.length * 0.4)) {
    return { ...EMPTY_FIELD, tiles: keys.length, missingTiles, failedTiles };
  }
  for (let p = 0; p < verdict.length; p++) mask[probeIndex[p]] = verdict[p];

  const cell = (gx: number, gz: number): number =>
    gx >= gx0 && gx <= gx1 && gz >= gz0 && gz <= gz1
      ? mask[(gz - gz0) * width + (gx - gx0)]
      : 0;

  // Hedge cells once, then each direction walks its own lines.
  const hx: number[] = [];
  const hz: number[] = [];
  for (let gz = gz0; gz <= gz1; gz++) {
    if (gz > gz0 && (gz - gz0) % 32 === 0) await yieldFrame();
    for (let gx = gx0; gx <= gx1; gx++) {
      if (cell(gx, gz) === 1) {
        hx.push(gx);
        hz.push(gz);
      }
    }
  }

  const dirs = [
    { dx: 1, dz: 0, px: 0, pz: 1, diag: false },
    { dx: 0, dz: 1, px: 1, pz: 0, diag: false },
    { dx: 1, dz: 1, px: 1, pz: -1, diag: true },
    { dx: 1, dz: -1, px: 1, pz: 1, diag: true },
  ] as const;

  interface Candidate {
    length: number;
    cells: Array<[number, number]>;
    px: number;
    pz: number;
  }
  const candidates: Candidate[] = [];

  for (const dir of dirs) {
    // Cells of one line share a key; `order` sorts them along the line.
    const lines = new Map<number, Array<[number, number, number]>>();
    for (let i = 0; i < hx.length; i++) {
      const gx = hx[i];
      const gz = hz[i];
      let key: number;
      let order: number;
      if (dir.dx === 1 && dir.dz === 0) {
        key = gz;
        order = gx;
      } else if (dir.dx === 0) {
        key = gx;
        order = gz;
      } else if (dir.dz === 1) {
        key = gz - gx;
        order = gx;
      } else {
        key = gz + gx;
        order = gx;
      }
      const list = lines.get(key);
      if (list) list.push([order, gx, gz]);
      else lines.set(key, [[order, gx, gz]]);
    }
    for (const list of lines.values()) {
      if (list.length < 2) continue;
      list.sort((a, b) => a[0] - b[0]);
      let s = 0;
      while (s < list.length) {
        let e = s;
        while (e + 1 < list.length && list[e + 1][0] - list[e][0] <= FIELD_GAP + 1) e++;
        const span = list[e][0] - list[s][0] + 1;
        const cells = list.slice(s, e + 1);
        const length = span * step * (dir.diag ? Math.SQRT2 : 1);
        if (length >= FIELD_MIN_LENGTH && cells.length >= span * 0.6) {
          // Thickness across the line: a wood is thick on both sides.
          const widths: number[] = [];
          for (const [, gx, gz] of cells) {
            let thick = 1;
            for (const sign of [1, -1]) {
              let k = 1;
              while (
                k <= FIELD_MAX_THICK + 1 &&
                cell(gx + sign * dir.px * k, gz + sign * dir.pz * k) === 1
              ) {
                k++;
              }
              thick += k - 1;
            }
            widths.push(thick);
          }
          widths.sort((a, b) => a - b);
          if (widths[widths.length >> 1] <= FIELD_MAX_THICK) {
            candidates.push({
              length,
              cells: cells.map((c) => [c[1], c[2]] as [number, number]),
              px: dir.px,
              pz: dir.pz,
            });
          }
        }
        s = e + 1;
      }
    }
    await yieldFrame();
  }

  // The longest boundary wins a cell: a hedge at 30° to the axes would
  // otherwise come out twice, once per direction, and a hedge two or three
  // cells thick (a double row, a wide crown) would come out once per row.
  // So a cell next to an already claimed cell, across the line, counts as taken.
  candidates.sort((a, b) => b.length - a.length);
  const claimed = new Uint8Array(width * height);
  const ways: RawWay[] = [];
  let metres = 0;
  let candNo = 0;
  for (const cand of candidates) {
    if (++candNo % 200 === 0) await yieldFrame();
    let taken = 0;
    for (const [gx, gz] of cand.cells) {
      if (cell(gx, gz) !== 1) {
        taken++;
        continue;
      }
      const beside = (ox: number, oz: number): boolean => {
        const nx = gx + ox;
        const nz = gz + oz;
        return (
          nx >= gx0 && nx <= gx1 && nz >= gz0 && nz <= gz1 &&
          claimed[(nz - gz0) * width + (nx - gx0)] === 1
        );
      };
      if (
        claimed[(gz - gz0) * width + (gx - gx0)] ||
        beside(cand.px, cand.pz) ||
        beside(-cand.px, -cand.pz)
      ) {
        taken++;
      }
    }
    if (taken > cand.cells.length * 0.35) continue;
    for (const [gx, gz] of cand.cells) {
      if (cell(gx, gz) === 1) claimed[(gz - gz0) * width + (gx - gx0)] = 1;
    }
    const coords: GeoPoint[] = [];
    for (const [gx, gz] of cand.cells) {
      const geo = proj.toGeo((gx + 0.5) * step, (gz + 0.5) * step);
      coords.push({ lon: geo.lon, lat: geo.lat });
    }
    if (coords.length < 2) continue;
    ways.push({ id: -(100_000 + ways.length + 1), tags: { ...BOCAGE_HEDGE_TAGS }, coords });
    metres += cand.length;
  }

  return { ways, metres, tiles: keys.length, missingTiles, failedTiles, aborted: false };
}

// ---------------------------------------------------------------------------
// Browser tile source
// ---------------------------------------------------------------------------

const TILE_CACHE_MAX = 128;
const tileCache = new Map<string, Promise<TilePixels | null>>();

function decodeTile(blob: Blob): Promise<TilePixels | null> {
  return (async () => {
    const bitmap = await createImageBitmap(blob);
    const width = bitmap.width;
    const height = bitmap.height;
    const canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(width, height)
        : Object.assign(document.createElement('canvas'), { width, height });
    const ctx = canvas.getContext('2d') as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!ctx) {
      bitmap.close();
      return null;
    }
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const image = ctx.getImageData(0, 0, width, height);
    return { width: image.width, height: image.height, data: image.data };
  })();
}

/**
 * Download and decode one aerial tile of a source. A 404 or 204 means the
 * service has no image there (sea, border): the scan treats it as unknown
 * instead of as ground.
 */
export async function loadHedgeTile(
  source: HedgeSource,
  tx: number,
  ty: number,
  signal?: AbortSignal,
): Promise<TilePixels | null> {
  const key = `${source.id}/${tx}/${ty}`;
  const cached = tileCache.get(key);
  if (cached) return cached;

  const task = (async () => {
    const res = await fetch(source.tileUrl(tx, ty), { signal });
    if (res.status === 404 || res.status === 204) return null;
    if (!res.ok) throw new Error(`${source.label} ${res.status}`);
    const blob = await res.blob();
    return decodeTile(blob);
  })();

  tileCache.set(key, task);
  // Bounded cache: the scan of a moving rider keeps reusing the same tiles.
  if (tileCache.size > TILE_CACHE_MAX) {
    const oldest = tileCache.keys().next();
    if (!oldest.done) tileCache.delete(oldest.value);
  }
  try {
    return await task;
  } catch (error) {
    tileCache.delete(key);
    throw error;
  }
}

export function clearHedgeTileCache(): void {
  tileCache.clear();
}
