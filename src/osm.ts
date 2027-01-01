// Real OpenStreetMap data.
//
// Primary source: the OSM API `/api/0.6/map` endpoint (one request per start,
// ~2 s for a 1.2 km disc, CORS open, no key). It is meant for modest areas, so
// it is used up to 1.5 km; above that the Overpass mirrors are tried first.
// Public Overpass instances are often saturated, hence the fallback order and
// the short per-mirror timeout.

import { GeoPoint } from './geo';
import { furnitureKindOf } from './streetfurniture';

export interface RawWay {
  id: number;
  tags: Record<string, string>;
  coords: GeoPoint[];
}

/** A tagged OSM node: a tree, a sign, a lamp, a gate or a point barrier. */
export interface RawPoint {
  lat: number;
  lon: number;
  tags: Record<string, string>;
}

export interface BBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface WorldData {
  roads: RawWay[];
  buildings: RawWay[];
  areas: RawWay[];
  waterways: RawWay[];
  /** `natural=coastline` ways: the boundary between land and sea. */
  coastlines: RawWay[];
  /** `railway=rail|light_rail|tram…` ways: ballast, sleepers and rails. */
  railways: RawWay[];
  /** `barrier=*` and `natural=tree_row` ways: walls, hedges, fences, tree rows. */
  barriers: RawWay[];
  /** Priority signs, traffic lights, street lamps, gates and point barriers. */
  furniture: RawPoint[];
  trees: GeoPoint[];
  center: GeoPoint;
  radius: number;
  /** Honest provenance, shown in the UI. */
  source: string;
}

const MIRRORS = [
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.openstreetmap.fr/api/interpreter',
];

const MIRROR_TIMEOUT_MS = 40_000;
const OSM_API_MAX_RADIUS = 1500;
/** A tile must not hang a load: its two sources get shorter limits than a disc. */
const TILE_API_TIMEOUT_MS = 25_000;
const TILE_MIRROR_TIMEOUT_MS = 15_000;

const RIDEABLE_SKIP = new Set([
  'motorway',
  'motorway_link',
  'footway',
  'steps',
  'pedestrian',
  'corridor',
  'construction',
  'proposed',
  'platform',
  'raceway',
  'bridleway',
]);

const RAIL_ALLOWED = new Set([
  'rail',
  'light_rail',
  'narrow_gauge',
  'preserved',
  'tram',
]);

const NATURAL_ALLOWED = new Set([
  'water',
  'wood',
  'scrub',
  'grassland',
  'bare_rock',
  'sand',
  'beach',
  'wetland',
  'heath',
  'scree',
  'cliff',
]);

export interface Classified {
  roads: RawWay[];
  buildings: RawWay[];
  areas: RawWay[];
  waterways: RawWay[];
  coastlines: RawWay[];
  railways: RawWay[];
  barriers: RawWay[];
}

/** Sort raw ways into the buckets the 3D world needs. */
export function classify(ways: RawWay[]): Classified {
  const roads: RawWay[] = [];
  const buildings: RawWay[] = [];
  const areas: RawWay[] = [];
  const waterways: RawWay[] = [];
  const coastlines: RawWay[] = [];
  const railways: RawWay[] = [];
  const barriers: RawWay[] = [];

  for (const way of ways) {
    if (way.coords.length < 2) continue;
    const tags = way.tags;
    const isArea = way.coords.length >= 3;

    if (tags.highway && !tags['area:highway']) {
      if (!RIDEABLE_SKIP.has(tags.highway)) roads.push(way);
      continue;
    }
    if (tags.railway && RAIL_ALLOWED.has(tags.railway)) {
      railways.push(way);
      continue;
    }
    if (tags.natural === 'coastline') {
      coastlines.push(way);
      continue;
    }
    if ((tags.building || tags['building:part']) && isArea) {
      buildings.push(way);
      continue;
    }
    // `waterway=riverbank` is an area of water, not a centreline: sending it to
    // the waterway bucket dropped the surface and left the river invisible.
    if (isArea && tags.waterway === 'riverbank') {
      areas.push(way);
      continue;
    }
    if (tags.waterway) {
      waterways.push(way);
      continue;
    }
    if (tags.barrier && tags.barrier !== 'no') {
      barriers.push(way);
      continue;
    }
    // A line of trees along a road or a field edge is rendered as a low hedge:
    // in most of France and Belgium that is how the roadside hedges are mapped.
    if (tags.natural === 'tree_row') {
      barriers.push(way);
      continue;
    }
    if (isArea && (tags.landuse || tags.leisure || tags['area:highway'] || tags.amenity)) {
      areas.push(way);
      continue;
    }
    if (isArea && tags.natural && NATURAL_ALLOWED.has(tags.natural)) {
      areas.push(way);
    }
  }
  return { roads, buildings, areas, waterways, coastlines, railways, barriers };
}

export function buildQuery(lat: number, lon: number, radius: number): string {
  const r = Math.round(radius);
  return `[out:json][timeout:45];
(
  way(around:${r},${lat},${lon})[highway];
  way(around:${r},${lat},${lon})[building];
  way(around:${r},${lat},${lon})[landuse];
  way(around:${r},${lat},${lon})[leisure];
  way(around:${r},${lat},${lon})[waterway];
  way(around:${r},${lat},${lon})[natural=coastline];
  way(around:${r},${lat},${lon})[railway];
  way(around:${r},${lat},${lon})[natural~"^(water|wood|scrub|grassland|bare_rock|sand|beach|wetland|heath|scree|cliff)$"];
  way(around:${r},${lat},${lon})["area:highway"];
  way(around:${r},${lat},${lon})[barrier];
  way(around:${r},${lat},${lon})[natural=tree_row];
  node(around:${r},${lat},${lon})[natural=tree];
  node(around:${r},${lat},${lon})[highway~"^(stop|give_way|priority|street_lamp|traffic_signals)$"];
  node(around:${r},${lat},${lon})[barrier];
);
out geom;`;
}

export function buildBboxQuery(bounds: BBox): string {
  const area = [bounds.south, bounds.west, bounds.north, bounds.east]
    .map((v) => v.toFixed(6))
    .join(',');
  return `[out:json][timeout:45];
(
  way(${area})[highway];
  way(${area})[building];
  way(${area})[landuse];
  way(${area})[leisure];
  way(${area})[waterway];
  way(${area})[natural=coastline];
  way(${area})[railway];
  way(${area})[natural~"^(water|wood|scrub|grassland|bare_rock|sand|beach|wetland|heath|scree|cliff)$"];
  way(${area})["area:highway"];
  way(${area})[barrier];
  way(${area})[natural=tree_row];
  node(${area})[natural=tree];
  node(${area})[highway~"^(stop|give_way|priority|street_lamp|traffic_signals)$"];
  node(${area})[barrier];
);
out geom;`;
}

// ---------------------------------------------------------------------------
// OSM API /map (primary)
// ---------------------------------------------------------------------------

function decodeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&');
}

function attrsOf(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([\w:-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) out[match[1]] = match[2];
  return out;
}

interface ParsedOsm {
  nodes: Map<string, GeoPoint>;
  ways: RawWay[];
  trees: GeoPoint[];
  furniture: RawPoint[];
}

export type DownloadProgress = (fraction: number | 'unknown') => void;

/**
 * Read a response body as text while reporting how much of it has arrived.
 * Overpass sometimes answers chunked without a length: then the fraction is
 * 'unknown' and the UI shows an activity bar instead of a fake percentage.
 */
async function readBodyWithProgress(
  res: Response,
  onProgress?: DownloadProgress,
): Promise<string> {
  if (!onProgress || !res.body) {
    const text = await res.text();
    onProgress?.(text.length > 0 ? 1 : 'unknown');
    return text;
  }
  const declared = Number(res.headers.get('content-length') ?? 0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  onProgress(declared > 0 ? 0 : 'unknown');
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    received += value.byteLength;
    // The header counts compressed bytes, so stay just short of 100 %.
    onProgress(declared > 0 ? Math.min(0.99, received / declared) : 'unknown');
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress(1);
  return new TextDecoder().decode(merged);
}

/** Tags of an XML element body: `<tag k="…" v="…"/>` children. */
function tagsOf(body: string): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const tagMatch of body.matchAll(/<tag\b([^>]*?)\/>/g)) {
    const tag = attrsOf(tagMatch[1]);
    if (tag.k !== undefined && tag.v !== undefined) tags[tag.k] = decodeXml(tag.v);
  }
  return tags;
}

/**
 * Small dedicated parser: the API answers with ~5 MB of XML for a 1.2 km disc,
 * which is much faster to walk with regexes than to turn into a DOM.
 */
export function parseOsmXml(xml: string): ParsedOsm {
  const nodes = new Map<string, GeoPoint>();
  const trees: GeoPoint[] = [];
  const furniture: RawPoint[] = [];
  for (const match of xml.matchAll(/<node\b([^>]*?)(?:\/>|>([\s\S]*?)<\/node>)/g)) {
    const attributes = attrsOf(match[1]);
    if (!attributes.id || !attributes.lat || !attributes.lon) continue;
    const point = { lat: Number(attributes.lat), lon: Number(attributes.lon) };
    nodes.set(attributes.id, point);
    const tags = match[2] ? tagsOf(match[2]) : {};
    if (tags.natural === 'tree') trees.push(point);
    else if (furnitureKindOf(tags)) furniture.push({ ...point, tags });
  }

  const ways: RawWay[] = [];
  for (const match of xml.matchAll(/<way\b([^>]*)>([\s\S]*?)<\/way>/g)) {
    const attributes = attrsOf(match[1]);
    const body = match[2];
    const tags = tagsOf(body);
    const coords: GeoPoint[] = [];
    for (const nd of body.matchAll(/<nd\b([^>]*?)\/>/g)) {
      const ref = attrsOf(nd[1]).ref;
      const node = ref ? nodes.get(ref) : undefined;
      if (node) coords.push(node);
    }
    if (coords.length >= 2) ways.push({ id: Number(attributes.id ?? 0), tags, coords });
  }
  return { nodes, ways, trees, furniture };
}

function circleBBox(center: GeoPoint, radius: number): BBox {
  const dLat = radius / 111_320;
  const dLon = radius / (111_320 * Math.cos((center.lat * Math.PI) / 180));
  return {
    west: center.lon - dLon,
    south: center.lat - dLat,
    east: center.lon + dLon,
    north: center.lat + dLat,
  };
}

function roundedBBox(bbox: BBox): string {
  return [bbox.west, bbox.south, bbox.east, bbox.north]
    .map((v) => v.toFixed(6))
    .join(',');
}

async function fetchFromOsmApiBBox(
  bounds: BBox,
  center: GeoPoint,
  radius: number,
  onStatus?: (message: string) => void,
  signal?: AbortSignal,
  onProgress?: DownloadProgress,
  allowEmpty = false,
  timeoutMs = 60_000,
): Promise<WorldData> {
  const bbox = roundedBBox(bounds);
  onStatus?.('Routes OSM · API OSM');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort);

  try {
    const res = await fetch(`https://api.openstreetmap.org/api/0.6/map?bbox=${bbox}`, {
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`API OSM ${res.status}${text ? ` — ${text.slice(0, 140).replace(/\s+/g, ' ')}` : ''}`);
    }
    const xml = await readBodyWithProgress(res, onProgress);
    const parsed = parseOsmXml(xml);
    if (parsed.ways.length === 0 && !allowEmpty) throw new Error('API OSM : zone vide');
    const buckets = classify(parsed.ways);
    return {
      ...buckets,
      trees: parsed.trees,
      furniture: parsed.furniture,
      center,
      radius,
      source: parsed.ways.length === 0 ? 'API OSM (vide)' : 'API OSM',
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function fetchFromOsmApi(
  center: GeoPoint,
  radius: number,
  onStatus?: (message: string) => void,
  signal?: AbortSignal,
  onProgress?: DownloadProgress,
): Promise<WorldData> {
  return fetchFromOsmApiBBox(
    circleBBox(center, radius),
    center,
    radius,
    onStatus,
    signal,
    onProgress,
  );
}

// ---------------------------------------------------------------------------
// Overpass (fallback / large radii)
// ---------------------------------------------------------------------------

interface OverpassElement {
  type: string;
  id: number;
  tags?: Record<string, string>;
  geometry?: { lat: number; lon: number }[];
  lat?: number;
  lon?: number;
}

async function queryMirror(
  mirror: string,
  query: string,
  signal: AbortSignal,
  onProgress?: DownloadProgress,
): Promise<OverpassElement[]> {
  const res = await fetch(mirror, {
    method: 'POST',
    body: new URLSearchParams({ data: query }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${mirror} → ${res.status}. ${text.slice(0, 120).replace(/\s+/g, ' ')}`);
  }
  const json = JSON.parse(await readBodyWithProgress(res, onProgress)) as {
    elements?: OverpassElement[];
    remark?: string;
  };
  if (!json.elements) throw new Error(`${json.remark ?? `${mirror} : réponse inattendue`}`);
  return json.elements;
}

async function fetchOverpassQuery(
  query: string,
  center: GeoPoint,
  radius: number,
  onStatus?: (message: string) => void,
  signal?: AbortSignal,
  onProgress?: DownloadProgress,
  allowEmpty = false,
  mirrorTimeoutMs = MIRROR_TIMEOUT_MS,
): Promise<WorldData> {
  const errors: string[] = [];

  for (const mirror of MIRRORS) {
    if (signal?.aborted) throw new Error('Requête annulée');
    const host = new URL(mirror).hostname;
    onStatus?.(`Routes OSM · ${host}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), mirrorTimeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort);
    try {
      const elements = await queryMirror(mirror, query, controller.signal, onProgress);
      const ways: RawWay[] = [];
      const trees: GeoPoint[] = [];
      const furniture: RawPoint[] = [];
      for (const el of elements) {
        if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
          const tags = el.tags ?? {};
          if (tags.natural === 'tree') trees.push({ lon: el.lon, lat: el.lat });
          else if (furnitureKindOf(tags)) furniture.push({ lon: el.lon, lat: el.lat, tags });
          continue;
        }
        if (el.type !== 'way' || !el.geometry) continue;
        ways.push({
          id: el.id,
          tags: el.tags ?? {},
          coords: el.geometry.map((g) => ({ lon: g.lon, lat: g.lat })),
        });
      }
      if (ways.length === 0 && !allowEmpty) throw new Error(`${host} : aucune donnée`);
      return {
        ...classify(ways),
        trees,
        furniture,
        center,
        radius,
        source: ways.length === 0 ? `${host} (vide)` : `Overpass (${host})`,
      };
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  if (signal?.aborted) throw new Error('Requête annulée');
  throw new Error(errors.join(' | '));
}

async function fetchFromOverpass(
  center: GeoPoint,
  radius: number,
  onStatus?: (message: string) => void,
  signal?: AbortSignal,
  onProgress?: DownloadProgress,
): Promise<WorldData> {
  return fetchOverpassQuery(
    buildQuery(center.lat, center.lon, radius),
    center,
    radius,
    onStatus,
    signal,
    onProgress,
  );
}

/**
 * Load one map tile, bounded by a geographic box. Used by the tiled road
 * network loader: the OSM API is tried first, then the Overpass mirrors with
 * the same box. An empty tile is a valid answer (forest, lake, at sea), not a
 * failure, so it is cached like any other tile.
 */
export async function fetchBboxWorldData(
  bounds: BBox,
  onStatus?: (message: string) => void,
  onProgress?: DownloadProgress,
  signal?: AbortSignal,
): Promise<WorldData> {
  const center: GeoPoint = {
    lon: (bounds.west + bounds.east) / 2,
    lat: (bounds.south + bounds.north) / 2,
  };
  const dLat = ((bounds.north - bounds.south) / 2) * 111_320;
  const dLon =
    ((bounds.east - bounds.west) / 2) * 111_320 * Math.cos((center.lat * Math.PI) / 180);
  const radius = Math.hypot(dLat, dLon);
  const errors: string[] = [];

  try {
    return await fetchFromOsmApiBBox(
      bounds,
      center,
      radius,
      onStatus,
      signal,
      onProgress,
      true,
      TILE_API_TIMEOUT_MS,
    );
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    onStatus?.('API OSM indisponible · essai Overpass…');
  }

  try {
    return await fetchOverpassQuery(
      buildBboxQuery(bounds),
      center,
      radius,
      onStatus,
      signal,
      onProgress,
      true,
      TILE_MIRROR_TIMEOUT_MS,
    );
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  if (signal?.aborted) throw new Error('Requête annulée');
  const detail = errors.length > 0 ? ` Détail : ${errors[0]}` : '';
  throw new Error(`Impossible de charger la tuile OSM.${detail}`);
}

// ---------------------------------------------------------------------------

/**
 * Load the real world around a point. Starts with the OSM API for small areas
 * (fast and reliable), then tries the Overpass mirrors, then the OSM API again
 * as a last resort for larger radii.
 */
export async function fetchWorldData(
  center: GeoPoint,
  radius: number,
  onStatus?: (message: string) => void,
  onProgress?: DownloadProgress,
  signal?: AbortSignal,
): Promise<WorldData> {
  const errors: string[] = [];

  if (radius <= OSM_API_MAX_RADIUS) {
    try {
      return await fetchFromOsmApi(center, radius, onStatus, signal, onProgress);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      onStatus?.('API OSM indisponible · essai Overpass…');
    }
  }

  try {
    return await fetchFromOverpass(center, radius, onStatus, signal, onProgress);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  if (radius > OSM_API_MAX_RADIUS) {
    try {
      onStatus?.('Miroirs saturés · nouvelle tentative via l’API OSM…');
      return await fetchFromOsmApi({ ...center }, OSM_API_MAX_RADIUS, onStatus, signal, onProgress);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (signal?.aborted) throw new Error('Requête annulée');
  const detail = errors.length > 0 ? ` Détail : ${errors[0]}` : '';
  throw new Error(`Impossible de charger les données OSM.${detail}`);
}

export interface PlaceHit {
  name: string;
  lat: number;
  lon: number;
}

export async function searchPlace(query: string, near?: GeoPoint): Promise<PlaceHit[]> {
  const params = new URLSearchParams({
    format: 'jsonv2',
    limit: '6',
    'accept-language': 'fr',
    q: query,
  });
  if (near) {
    const d = 0.6;
    params.set('viewbox', `${near.lon - d},${near.lat + d},${near.lon + d},${near.lat - d}`);
  }
  const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Recherche indisponible (${res.status})`);
  const json = (await res.json()) as { display_name: string; lat: string; lon: string }[];
  return json.map((r) => ({ name: r.display_name, lat: Number(r.lat), lon: Number(r.lon) }));
}

/**
 * Short place name taken from a start-screen label: « Le Poiré, Morville » →
 * « Le Poiré », « Bourg-d'Oisans — pied de l'Alpe d'Huez » → « Bourg-d'Oisans ».
 * Empty when the label is no place name (« Ma position » or tapped coordinates).
 */
export function shortPlaceName(label: string): string {
  const text = label.replace(/\s+/g, ' ').trim();
  if (text.length === 0 || /^ma position$/i.test(text)) return '';
  // A tap on the map gives "lat, lon": no name to show, the point is reverse-geocoded.
  if (/^-?\d+(?:[.,]\d+)?\s*,\s*-?\d+(?:[.,]\d+)?$/.test(text)) return '';
  const first = text.split(/\s+—\s+|,/)[0].trim();
  return first.slice(0, 48).trim();
}

/**
 * Name of the place at a point (village, town or commune), for the Garmin
 * activity title. Null when Nominatim cannot be read (offline, no answer).
 */
export async function reversePlace(
  lon: number,
  lat: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const params = new URLSearchParams({
      format: 'jsonv2',
      zoom: '14',
      lat: lat.toFixed(6),
      lon: lon.toFixed(6),
      'accept-language': 'fr',
    });
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?${params.toString()}`, {
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { address?: Record<string, string>; name?: string };
    const a = json.address ?? {};
    const name =
      a.village ?? a.town ?? a.municipality ?? a.city ?? a.hamlet ?? a.county ?? json.name ?? '';
    const clean = name.replace(/\s+/g, ' ').trim();
    return clean.length > 0 ? clean : null;
  } catch {
    return null;
  }
}

