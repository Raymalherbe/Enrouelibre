// Mountain passes ("cols"): the foot panel, the kilometre signs, the red and
// white posts and the guard rails along a climb.
//
// The passes around the rider come from Nominatim (OSM `mountain_pass`, with
// their name and altitude). For each pass the OSM API map is read around the
// saddle, then walked down the road in both directions: when the road leaves
// the read square, the next square is read around the frontier point. The DEM
// gives the altitude along the way, so the climb length, the average grade and
// the steepest kilometre come from the real terrain. Everything is cached:
// the signs are only rebuilt when the list of nearby passes changes.

import { ElevationService } from './elevation';
import { clamp, GeoPoint, haversine } from './geo';
import { GpxRoute } from './gpx';
import { roadWidth } from './graph';

/** One point of an elevation profile: distance along it and altitude. */
export interface ElevationPoint {
  /** Distance from the foot, in metres. */
  d: number;
  /** Altitude of the road, in metres. */
  ele: number;
}

export interface ColPoint extends ElevationPoint {
  lat: number;
  lon: number;
  /** Depth of the ground below the road 12 m beyond the outer edge (0 = none). */
  drop: number;
  /** +1 when the drop is on the right of the climb, -1 on the left. */
  dropSide: 1 | -1;
}

export interface ColSide {
  /** Village at the foot, when reverse geocoding knows it (Arreau). */
  footName: string | null;
  roadRef: string | null;
  roadName: string | null;
  /** Half width of the carriageway, in metres. */
  halfWidth: number;
  length: number;
  gain: number;
  avg: number;
  /** Steepest kilometre, in percent. */
  max: number;
  /** Profile from the foot (d = 0) to the summit (d = length). */
  points: ColPoint[];
}

export interface ColInfo {
  id: number;
  name: string;
  /** Altitude of the pass, in metres. */
  ele: number;
  lat: number;
  lon: number;
  /** First Tour de France crossing, when the pass is on the historic route. */
  since: number | null;
  sides: ColSide[];
}

interface ColWay {
  id: number;
  tags: Record<string, string>;
  nodes: number[];
  coords: GeoPoint[];
}

interface PassNode {
  id: number;
  name: string;
  ele: number | null;
  lat: number;
  lon: number;
}

interface MapWay {
  id: number;
  tags: Record<string, string>;
  nds: number[];
}

interface MapData {
  nodes: Map<number, GeoPoint>;
  ways: MapWay[];
}

interface NomResult {
  place_id?: number;
  category?: string;
  type?: string;
  lat?: string;
  lon?: string;
  name?: string;
  display_name?: string;
  osm_type?: string;
  osm_id?: number;
  extratags?: Record<string, string>;
}

interface RoadGraph {
  ways: ColWay[];
  adj: Map<number, Array<{ w: number; j: number }>>;
  ids: Set<number>;
}

const RIDEABLE = /^(trunk|primary|secondary|tertiary|unclassified|residential|road)$/;
/** Longest side kept, in metres. */
const MAX_SIDE = 22_000;
/** Passes farther than this from the rider are ignored, in metres. */
const NEAR_RADIUS = 22_000;
/** A climb whose road passes this close to the rider is one of his cols. */
const NEAR_SIDE = 1600;
/** Most passes read before giving up the search. */
const MAX_TRIED = 7;
/** Small square read around a saddle to know which road crosses it, in metres. */
const PROBE_HALF = 120;
/** Most passes probed to find the climbs whose road runs through the district. */
const MAX_PROBES = 16;
/** A probed road must touch the saddle within this distance, in metres. */
const PROBE_NEAR = 70;
/** A rise above the lowest point seen that ends the climb at the valley floor. */
const FOOT_RISE = 20;
/** Road squares read around the saddle and around each frontier, in metres. */
const MAP_HALF = 1200;
/** Most squares read beyond the first one for one side. */
const MAX_EXTENDS = 14;
/** Computed climbs are kept on the device for a month. */
const COL_STORAGE = 'enrouelibre.cols.v1.';
const COL_TTL = 30 * 24 * 3600_000;

/** First crossing of the pass by the Tour de France, for the historic route. */
const TOUR_SINCE: Record<string, number> = {
  "col d'aspin": 1910,
  'col du tourmalet': 1910,
  'col de peyresourde': 1910,
  "col d'aubisque": 1910,
  'col du galibier': 1911,
  'col du télégraphe': 1911,
  "col de l'iseran": 1939,
  'col de la croix de fer': 1947,
  'col de la madeleine': 1961,
};

function tourSince(name: string): number | null {
  const key = name
    .trim()
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ');
  return TOUR_SINCE[key] ?? null;
}

/** "D 918" and "D918" are the same road. */
function normRef(ref: string | null | undefined): string {
  return (ref ?? '').replace(/[\s\-_.]/g, '').toUpperCase();
}

/** Key of a road for matching: its reference, or else its name without accents. */
export function roadKey(ref: string | null | undefined, name: string | null | undefined): string {
  const key = normRef(ref);
  if (key) return key;
  return (name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
}

/** True for a road a climb can follow. */
export function climbRoad(tags: Record<string, string>): boolean {
  return RIDEABLE.test(tags.highway ?? '');
}

/** Shortest côte read from the road, in metres, and its smallest height gain. */
const MIN_CLIMB_LENGTH = 280;
const MIN_CLIMB_GAIN = 15;

/** True for a rise kept as a côte read from the road: 500 m at 3 %, or 300 m at 6 %. */
export function isClimbSide(length: number, gain: number): boolean {
  return length >= MIN_CLIMB_LENGTH && gain >= MIN_CLIMB_GAIN;
}

/**
 * Named cols keep the stricter threshold. A small pass that only reaches 300 m
 * or 15 m of gain must not raise a foot panel, kilometre signs, posts and
 * rails: those belong to real climbs, not to a bump with a name.
 */
const MIN_COL_LENGTH = 400;
const MIN_COL_GAIN = 20;

/** True for a side of a named col that gets its panels and markers. */
export function isColSide(length: number, gain: number): boolean {
  return length >= MIN_COL_LENGTH && gain >= MIN_COL_GAIN;
}

/** Box average over `half` samples on each side. */
function smooth(values: number[], half: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const a = Math.max(0, i - half);
    const b = Math.min(values.length, i + half + 1);
    let sum = 0;
    for (let k = a; k < b; k++) sum += values[k];
    out.push(sum / (b - a));
  }
  return out;
}

interface ClimbProfile {
  length: number;
  gain: number;
  avg: number;
  max: number;
  /** Foot -> summit, 10 m apart. */
  points: Array<{ lat: number; lon: number; d: number; ele: number }>;
}

/**
 * Climb profile from a road walked down from the saddle. The foot is the
 * valley floor: the lowest point before the road climbs again by FOOT_RISE.
 */
function climbProfile(
  fromSummit: GeoPoint[],
  eleAt: (p: GeoPoint) => number | null,
  summitEle: number,
): ClimbProfile | null {
  if (fromSummit.length < 2) return null;
  const dist: number[] = [0];
  for (let i = 1; i < fromSummit.length; i++) {
    dist.push(dist[i - 1] + haversine(fromSummit[i - 1], fromSummit[i]));
  }
  const raw: number[] = [];
  for (const p of fromSummit) {
    const h = eleAt(p);
    if (h === null) return null;
    raw.push(h);
  }
  const sm = smooth(raw, 3);
  let minH = sm[0];
  let minI = 0;
  let footI = raw.length - 1;
  for (let k = 1; k < sm.length; k++) {
    if (sm[k] < minH) {
      minH = sm[k];
      minI = k;
    }
    if (sm[k] - minH > FOOT_RISE) {
      footI = minI;
      break;
    }
  }
  const length = dist[footI];
  if (length < 250) return null;

  const STEP = 10;
  const count = Math.max(2, Math.ceil(length / STEP) + 1);
  const ds: number[] = [];
  const es: number[] = [];
  const geo: GeoPoint[] = [];
  let seg = 1;
  for (let k = 0; k < count; k++) {
    const target = Math.min(length, k * STEP);
    while (seg < footI && dist[seg] < target) seg++;
    const d0 = dist[seg - 1];
    const d1 = dist[seg];
    const t = d1 > d0 ? clamp((target - d0) / (d1 - d0), 0, 1) : 0;
    const a = fromSummit[seg - 1];
    const b = fromSummit[seg];
    geo.push({ lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t });
    es.push(raw[seg - 1] + (raw[seg] - raw[seg - 1]) * t);
    ds.push(target);
  }
  // A 500 m box keeps the DEM noise out of the grades the signs show. Its
  // width follows the climb: such a box on a 500 m côte would flatten it.
  const half = Math.min(25, Math.max(2, Math.round(count / 8)));
  const esm = smooth(es, half);
  // The one-sided box lags behind the real altitude at both ends of the
  // profile. Bring the curve back to the pass altitude and to the foot DEM
  // over that box: snapping the last point alone drew a false wall at the top.
  const anchor = (index: number, target: number): void => {
    const delta = target - esm[index];
    const step = index === 0 ? 1 : -1;
    for (let k = 1; k <= half; k++) {
      const j = index + step * k;
      if (j < 0 || j >= esm.length) break;
      esm[j] += (delta * (half + 1 - k)) / (half + 1);
    }
    esm[index] = target;
  };
  anchor(0, summitEle);
  anchor(esm.length - 1, es[es.length - 1]);
  const footEle = esm[esm.length - 1];
  const gain = summitEle - footEle;
  const avg = (100 * gain) / length;
  const win = Math.round(1000 / STEP);
  let max = 0;
  for (let i = 0; i + win < ds.length; i++) {
    const span = ds[i + win] - ds[i];
    if (span < 900) continue;
    const g = (100 * (esm[i] - esm[i + win])) / span;
    if (g > max) max = g;
  }
  if (max <= 0) max = avg;

  const points: ClimbProfile['points'] = [];
  for (let k = geo.length - 1; k >= 0; k--) {
    points.push({ lat: geo[k].lat, lon: geo[k].lon, d: length - ds[k], ele: esm[k] });
  }
  return { length, gain, avg, max, points };
}

// ---------------------------------------------------------------------------
// OSM API map: the road around the pass and around each frontier point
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

/** Read the nodes and ways of an OSM API `/map` answer. */
function parseMapXml(xml: string): MapData {
  const nodes = new Map<number, GeoPoint>();
  for (const match of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const a = attrsOf(match[1]);
    if (a.id && a.lat && a.lon) {
      nodes.set(Number(a.id), { lat: Number(a.lat), lon: Number(a.lon) });
    }
  }
  const ways: MapWay[] = [];
  for (const match of xml.matchAll(/<way\b([^>]*)>([\s\S]*?)<\/way>/g)) {
    const attributes = attrsOf(match[1]);
    const body = match[2];
    const tags: Record<string, string> = {};
    for (const tagMatch of body.matchAll(/<tag\b([^>]*?)\/>/g)) {
      const tag = attrsOf(tagMatch[1]);
      if (tag.k !== undefined && tag.v !== undefined) tags[tag.k] = decodeXml(tag.v);
    }
    const nds: number[] = [];
    for (const nd of body.matchAll(/<nd\b([^>]*?)\/>/g)) {
      const ref = attrsOf(nd[1]).ref;
      if (ref) nds.push(Number(ref));
    }
    if (nds.length >= 2) ways.push({ id: Number(attributes.id ?? 0), tags, nds });
  }
  return { nodes, ways };
}

async function fetchMapOnce(lat: number, lon: number, half: number): Promise<MapData> {
  const dLat = half / 111_320;
  const dLon = half / (111_320 * Math.cos((lat * Math.PI) / 180));
  const bbox = [lon - dLon, lat - dLat, lon + dLon, lat + dLat]
    .map((v) => v.toFixed(6))
    .join(',');
  const res = await fetch(`https://api.openstreetmap.org/api/0.6/map?bbox=${bbox}`);
  if (!res.ok) throw new Error(`OSM ${res.status}`);
  return parseMapXml(await res.text());
}

/** OSM API map around a point; a too-large square is retried smaller. */
async function fetchMapAt(lat: number, lon: number, half: number): Promise<MapData> {
  try {
    return await fetchMapOnce(lat, lon, half);
  } catch (error) {
    if (half > 650) return fetchMapOnce(lat, lon, 650);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Road graph and walk
// ---------------------------------------------------------------------------

function addWay(graph: RoadGraph, way: ColWay): boolean {
  if (graph.ids.has(way.id)) return false;
  graph.ids.add(way.id);
  const idx = graph.ways.length;
  graph.ways.push(way);
  for (let j = 0; j < way.nodes.length; j++) {
    const list = graph.adj.get(way.nodes[j]);
    if (list) list.push({ w: idx, j });
    else graph.adj.set(way.nodes[j], [{ w: idx, j }]);
  }
  return true;
}

/** Nearest vertex of a set of ways to a point. */
function nearestVertex(ways: ColWay[], p: GeoPoint): { w: number; i: number; dist: number } | null {
  let best: { w: number; i: number; dist: number } | null = null;
  for (let w = 0; w < ways.length; w++) {
    const coords = ways[w].coords;
    for (let i = 0; i < coords.length; i++) {
      const d = haversine(coords[i], p);
      if (!best || d < best.dist) best = { w, i, dist: d };
    }
  }
  return best;
}

/** Straightest continuation at a junction, or null at a dead end. */
function nextStep(
  graph: RoadGraph,
  endNode: number,
  curW: number,
  inX: number,
  inZ: number,
  mPerLon: number,
  mPerLat: number,
): { w: number; j: number; dir: 1 | -1; dot: number } | null {
  let best: { w: number; j: number; dir: 1 | -1; dot: number } | null = null;
  for (const cand of graph.adj.get(endNode) ?? []) {
    if (cand.w === curW) continue;
    const other = graph.ways[cand.w];
    for (const d of [1, -1] as const) {
      const j2 = cand.j + d;
      if (j2 < 0 || j2 >= other.coords.length) continue;
      const ax = other.coords[cand.j];
      const bx = other.coords[j2];
      const stepX = (bx.lon - ax.lon) * mPerLon;
      const stepZ = -(bx.lat - ax.lat) * mPerLat;
      const stepLen = Math.hypot(stepX, stepZ);
      if (stepLen < 0.01) continue;
      const dot = (stepX / stepLen) * inX + (stepZ / stepLen) * inZ;
      if (dot < 0.2) continue;
      if (!best || dot > best.dot) best = { w: cand.w, j: cand.j, dir: d, dot };
    }
  }
  return best;
}

/**
 * Walk a road down from one vertex in one direction. When the road leaves the
 * squares read so far, `extend` reads the next square around the frontier.
 */
async function walkSide(
  graph: RoadGraph,
  start: { w: number; i: number },
  dir: 1 | -1,
  pass: GeoPoint,
  maxLength: number,
  extend: (p: GeoPoint) => Promise<boolean>,
): Promise<GeoPoint[]> {
  const mPerLon = 111_320 * Math.cos((pass.lat * Math.PI) / 180);
  const mPerLat = 111_132;
  const pts: GeoPoint[] = [];
  const visited = new Set<number>();
  let curW = start.w;
  let curI = start.i;
  let curDir: 1 | -1 = dir;
  let total = 0;
  let extendsLeft = MAX_EXTENDS;
  for (let guard = 0; guard < 8000; guard++) {
    const way = graph.ways[curW];
    if (pts.length === 0) pts.push(way.coords[curI]);
    while (curI + curDir >= 0 && curI + curDir < way.coords.length) {
      const a = way.coords[curI];
      const b = way.coords[curI + curDir];
      total += haversine(a, b);
      curI += curDir;
      pts.push(way.coords[curI]);
      if (total >= maxLength) return pts;
    }
    const endNode = way.nodes[curI];
    if (visited.has(endNode)) break;
    visited.add(endNode);
    const n = pts.length;
    let inX: number;
    let inZ: number;
    if (n >= 2) {
      inX = (pts[n - 1].lon - pts[n - 2].lon) * mPerLon;
      inZ = -(pts[n - 1].lat - pts[n - 2].lat) * mPerLat;
    } else {
      // Started on an endpoint facing out: the road came into the junction
      // along this way, from the neighbour inside it.
      const j = curI - curDir;
      if (j < 0 || j >= way.coords.length) break;
      inX = (way.coords[curI].lon - way.coords[j].lon) * mPerLon;
      inZ = -(way.coords[curI].lat - way.coords[j].lat) * mPerLat;
    }
    const inLen = Math.hypot(inX, inZ);
    if (inLen < 0.01) break;
    inX /= inLen;
    inZ /= inLen;

    let best = nextStep(graph, endNode, curW, inX, inZ, mPerLon, mPerLat);
    while (!best && extendsLeft > 0) {
      extendsLeft--;
      const frontier = way.coords[curI];
      if (!(await extend(frontier))) {
        extendsLeft = 0;
        break;
      }
      best = nextStep(graph, endNode, curW, inX, inZ, mPerLon, mPerLat);
    }
    if (!best) break;
    curW = best.w;
    curI = best.j;
    curDir = best.dir;
  }
  return pts;
}

/** True when the road of a climb passes near the point, in metres. */
function sideNear(side: ColSide, at: GeoPoint): boolean {
  const pts = side.points;
  for (let i = 0; i < pts.length; i += 2) {
    if (haversine(at, pts[i]) <= NEAR_SIDE) return true;
  }
  return pts.length > 0 && haversine(at, pts[pts.length - 1]) <= NEAR_SIDE;
}

/** Altitude of a climb profile at a distance from its foot, in metres. */
export function altitudeAtDistance(points: readonly ElevationPoint[], d: number): number {
  if (points.length === 0) return 0;
  if (d <= points[0].d) return points[0].ele;
  const last = points[points.length - 1];
  if (d >= last.d) return last.ele;
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].d <= d) lo = mid;
    else hi = mid;
  }
  const a = points[lo];
  const b = points[hi];
  const span = b.d - a.d;
  const t = span > 1e-6 ? (d - a.d) / span : 0;
  return a.ele + (b.ele - a.ele) * t;
}

/** Average grade, in percent, of the next kilometre of a climb from `d`. */
export function nextKmGrade(side: ColSide, d: number): number {
  const from = Math.max(0, Math.min(side.length, d));
  const to = Math.min(side.length, from + 1000);
  const span = to - from;
  if (span < 50) return 0;
  return (
    (100 * (altitudeAtDistance(side.points, to) - altitudeAtDistance(side.points, from))) / span
  );
}

/**
 * Road furniture profile of a built-in GPX col route: the foot panel and the
 * kilometre signs follow the loaded trace itself, so every col has its panels
 * and the next-kilometre grades come from the GPX altitudes.
 */
export function colFromRoute(route: GpxRoute, id = -1): ColInfo | null {
  const src = route.points;
  if (src.length < 2) return null;
  const points: ColPoint[] = [];
  let d = 0;
  for (let i = 0; i < src.length; i++) {
    const p = src[i];
    if (p.ele === null || !Number.isFinite(p.ele)) return null;
    if (i > 0) d += haversine(src[i - 1], p);
    points.push({ lat: p.lat, lon: p.lon, d, ele: p.ele, drop: 0, dropSide: 1 });
  }
  const length = d;
  const gain = points[points.length - 1].ele - points[0].ele;
  if (!isColSide(length, gain)) return null;
  const avg = (100 * gain) / length;
  const side: ColSide = {
    footName: null,
    roadRef: null,
    roadName: null,
    halfWidth: 3,
    length,
    gain,
    avg,
    max: avg,
    points,
  };
  let max = avg;
  for (let start = 0; start + 1000 <= length; start += 100) {
    const g = nextKmGrade(side, start);
    if (g > max) max = g;
  }
  side.max = max;
  const title = route.name.trim() || 'Col';
  const split = /^(.*?)\s+depuis\s+(.+)$/i.exec(title);
  const name = (split ? split[1] : title).trim();
  side.footName = split ? split[2].trim() : null;
  const summit = points[points.length - 1];
  return {
    id,
    name,
    ele: Math.round(summit.ele),
    lat: summit.lat,
    lon: summit.lon,
    since: tourSince(name),
    sides: [side],
  };
}

export class ColService {
  private passCells = new Map<string, { at: number; passes: PassNode[] }>();
  private climbs = new Map<number, ColInfo | null>();
  private failed = new Map<number, number>();
  private pending = new Map<number, Promise<ColInfo | null>>();
  private footNames = new Map<string, string | null>();
  private last: { key: string; cols: ColInfo[] } | null = null;
  /** Stored climbs read once per session: no JSON parse on every region swap. */
  private storedCols = new Map<number, ColInfo | null>();
  /** Ids last sent to the scene, so an unchanged list is not rebuilt. */
  private emittedKey = '';
  private probes = new Map<number, string>();
  private lastNominatim = 0;

  constructor(private elevation: ElevationService) {}

  /**
   * The passes around the rider, nearest first, with both of their climbs.
   * Up to three are kept: the road a rider climbs is not always the one whose
   * pass is the nearest as the crow flies.
   */
  async near(
    center: GeoPoint,
    onUpdate?: (cols: ColInfo[]) => void,
    localRoads?: Set<string>,
  ): Promise<ColInfo[]> {
    const passes = await this.passesAt(center);
    const sorted = passes
      .map((p) => ({ p, dist: haversine(center, p) }))
      .filter((x) => x.dist <= NEAR_RADIUS && x.p.ele !== null)
      .sort((a, b) => a.dist - b.dist);
    const cols: ColInfo[] = [];
    const seen = new Set<number>();
    const isNear = (col: ColInfo): boolean => col.sides.some((s) => sideNear(s, center));
    const colKey = (): string => cols.map((c) => c.id).join(',');
    const emit = (): void => {
      const key = colKey();
      if (key === this.emittedKey) return;
      this.emittedKey = key;
      onUpdate?.([...cols]);
    };
    // Stored climbs first: no network, and the road of a climb can pass through
    // the region while its pass stays far away as the crow flies. A valley
    // holds many small passes: the nearest ones are not the rider's cols.
    for (const { p } of sorted) {
      const stored = this.loadStored(p.id);
      if (!stored) continue;
      this.climbs.set(p.id, stored);
      if (isNear(stored)) {
        cols.push(stored);
        seen.add(p.id);
      }
    }
    if (cols.length > 0) emit();
    // The pass of the rider's own climb can also come after many small passes.
    // When its road is one of the roads around the rider, it is tried first,
    // so the climb is found on the very first visit, without stored climbs.
    const order: PassNode[] = [];
    if (localRoads && localRoads.size > 0 && cols.length < 3) {
      let probes = 0;
      let errors = 0;
      const matched: PassNode[] = [];
      for (const { p } of sorted) {
        if (probes >= MAX_PROBES || matched.length >= 3) break;
        if (seen.has(p.id) || this.climbs.has(p.id)) continue;
        probes++;
        const key = await this.passRoad(p);
        if (key === null) {
          if (++errors >= 3) break;
          continue;
        }
        errors = 0;
        if (key && localRoads.has(key)) matched.push(p);
      }
      order.push(...matched);
    }
    for (const { p } of sorted) order.push(p);
    let tried = 0;
    for (const p of order) {
      if (cols.length >= 3 || tried >= MAX_TRIED) break;
      if (seen.has(p.id)) continue;
      tried++;
      const col = await this.climb(p);
      if (!col) continue;
      cols.push(col);
      seen.add(p.id);
      emit();
    }
    const key = colKey();
    if (this.last && this.last.key === key) return this.last.cols;
    this.last = { key, cols };
    this.emittedKey = key;
    return cols;
  }

  /**
   * Key of the road that crosses the saddle, read from a small map square
   * around the pass. Null when the read fails; empty when no road is in reach.
   */
  private async passRoad(pass: PassNode): Promise<string | null> {
    const hit = this.probes.get(pass.id);
    if (hit !== undefined) return hit;
    let key = '';
    try {
      const map = await fetchMapOnce(pass.lat, pass.lon, PROBE_HALF);
      const at = { lat: pass.lat, lon: pass.lon };
      let best = PROBE_NEAR;
      for (const way of map.ways) {
        if (!RIDEABLE.test(way.tags.highway ?? '')) continue;
        const k = roadKey(way.tags.ref, way.tags.name);
        if (!k) continue;
        for (const node of way.nds) {
          const c = map.nodes.get(node);
          if (!c) continue;
          const d = haversine(c, at);
          if (d <= best) {
            best = d;
            key = k;
          }
        }
      }
    } catch {
      return null;
    }
    this.probes.set(pass.id, key);
    return key;
  }

  /** The `mountain_pass` nodes inside a bounded Nominatim search around the rider. */
  private async passesAt(center: GeoPoint): Promise<PassNode[]> {
    const lat0 = Math.round(center.lat * 10) / 10;
    const lon0 = Math.round(center.lon * 10) / 10;
    const key = `${lat0.toFixed(1)},${lon0.toFixed(1)}`;
    const hit = this.passCells.get(key);
    if (hit && Date.now() - hit.at < 30 * 60_000) return hit.passes;
    const dLon = 0.26;
    const dLat = 0.19;
    const viewbox = `${(lon0 - dLon).toFixed(3)},${(lat0 + dLat).toFixed(3)},${(lon0 + dLon).toFixed(3)},${(lat0 - dLat).toFixed(3)}`;
    const passes: PassNode[] = [];
    const seen = new Set<number>();
    // Ski lifts named exactly "Col" come first; excluding them page by page
    // reaches the passes, which are partial matches.
    const exclude: string[] = [];
    try {
      for (let round = 0; round < 5; round++) {
        await this.waitNominatim();
        const params = new URLSearchParams({
          format: 'jsonv2',
          limit: '50',
          extratags: '1',
          bounded: '1',
          q: 'col',
          viewbox,
        });
        if (exclude.length > 0) params.set('exclude_place_ids', exclude.join(','));
        const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) break;
        const list = (await res.json()) as NomResult[];
        let other = 0;
        let found = 0;
        for (const r of list) {
          if (r.category !== 'mountain_pass') {
            other++;
            continue;
          }
          const lat = Number(r.lat);
          const lon = Number(r.lon);
          const name = (r.name ?? r.display_name?.split(',')[0] ?? '').trim();
          if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
          const id = typeof r.osm_id === 'number' ? r.osm_id : Math.abs(Math.round(lat * 1e5 + lon * 1e2));
          if (seen.has(id)) continue;
          seen.add(id);
          const ele = Number.parseFloat(r.extratags?.ele ?? '');
          passes.push({ id, name, ele: Number.isFinite(ele) ? ele : null, lat, lon });
          found++;
        }
        if (found > 0 || other === 0 || list.length === 0) break;
        for (const r of list) {
          if (r.place_id !== undefined) exclude.push(String(r.place_id));
        }
      }
    } catch {
      // Keep whatever was read before the failure.
    }
    if (passes.length > 0) {
      this.passCells.set(key, { at: Date.now(), passes });
      return passes;
    }
    return hit?.passes ?? [];
  }

  private loadStored(id: number): ColInfo | null {
    const cached = this.storedCols.get(id);
    if (cached !== undefined) return cached;
    let col: ColInfo | null = null;
    try {
      const raw = localStorage.getItem(COL_STORAGE + id);
      if (raw) {
        const saved = JSON.parse(raw) as { at?: number; col?: ColInfo };
        const found = saved.col;
        if (
          found &&
          saved.at &&
          Date.now() - saved.at <= COL_TTL &&
          found.id === id &&
          Array.isArray(found.sides) &&
          found.sides.length > 0
        ) {
          col = found;
        }
      }
    } catch {
      col = null;
    }
    this.storedCols.set(id, col);
    return col;
  }

  private store(col: ColInfo): void {
    this.storedCols.set(col.id, col);
    try {
      localStorage.setItem(COL_STORAGE + col.id, JSON.stringify({ at: Date.now(), col }));
    } catch {
      // Storage full or private mode: the climb is simply read again later.
    }
  }

  private climb(pass: PassNode): Promise<ColInfo | null> {
    const hit = this.climbs.get(pass.id);
    if (hit !== undefined) {
      if (hit !== null) return Promise.resolve(hit);
      const failedAt = this.failed.get(pass.id) ?? 0;
      if (Date.now() - failedAt <= 60_000) return Promise.resolve(null);
    }
    const stored = this.loadStored(pass.id);
    if (stored) {
      this.climbs.set(pass.id, stored);
      return Promise.resolve(stored);
    }
    const running = this.pending.get(pass.id);
    if (running) return running;
    const task = this.computeClimb(pass)
      .catch(() => null)
      .then((col) => {
        this.climbs.set(pass.id, col);
        if (col) {
          this.failed.delete(pass.id);
          this.store(col);
        } else {
          this.failed.set(pass.id, Date.now());
        }
        this.pending.delete(pass.id);
        return col;
      });
    this.pending.set(pass.id, task);
    return task;
  }

  private async computeClimb(pass: PassNode): Promise<ColInfo | null> {
    const at = { lat: pass.lat, lon: pass.lon };
    const map = await fetchMapAt(pass.lat, pass.lon, MAP_HALF);
    const graph: RoadGraph = { ways: [], adj: new Map(), ids: new Set() };
    const addFromMap = (data: MapData, sameRoad: (tags: Record<string, string>) => boolean): boolean => {
      let added = false;
      for (const way of data.ways) {
        if (!RIDEABLE.test(way.tags.highway ?? '')) continue;
        if (!sameRoad(way.tags)) continue;
        const coords: GeoPoint[] = [];
        let complete = true;
        for (const node of way.nds) {
          const c = data.nodes.get(node);
          if (!c) {
            complete = false;
            break;
          }
          coords.push(c);
        }
        if (!complete) continue;
        if (addWay(graph, { id: way.id, tags: way.tags, nodes: way.nds, coords })) added = true;
      }
      return added;
    };
    if (!addFromMap(map, () => true)) return null;
    const near = nearestVertex(graph.ways, at);
    if (!near || near.dist > 70) return null;
    const road = graph.ways[near.w];
    const ref = road.tags.ref?.trim() || null;
    const roadName = road.tags.name?.trim() || null;
    const halfWidth = roadWidth(road.tags) / 2;
    const roadKey = ref ? normRef(ref) : '';
    const extend = async (p: GeoPoint): Promise<boolean> => {
      try {
        const next = await fetchMapAt(p.lat, p.lon, MAP_HALF);
        return addFromMap(next, (tags) => {
          if (roadKey) return normRef(tags.ref) === roadKey;
          if (roadName) return (tags.name ?? '').trim() === roadName;
          return true;
        });
      } catch {
        return false;
      }
    };

    const down = await walkSide(graph, { w: near.w, i: near.i }, -1, at, MAX_SIDE, extend);
    const up = await walkSide(graph, { w: near.w, i: near.i }, 1, at, MAX_SIDE, extend);
    const walked = [down, up].filter((s) => s.length > 1);
    if (walked.length === 0) return null;

    // Only the tiles under the climb are needed to read its altitude.
    const probes: GeoPoint[] = [];
    for (const side of walked) {
      for (let i = 0; i < side.length; i += 3) probes.push(side[i]);
      probes.push(side[side.length - 1]);
    }
    await this.elevation.ensureTilesAt(probes);
    const eleAt = (p: GeoPoint): number | null => this.elevation.sample(p.lon, p.lat);
    const summitEle = pass.ele ?? Math.round(eleAt(at) ?? 0);
    if (summitEle <= 0) return null;

    const sides: ColSide[] = [];
    for (const side of walked) {
      const prof = climbProfile(side, eleAt, summitEle);
      if (!prof || !isColSide(prof.length, prof.gain)) continue;
      const points: ColPoint[] = prof.points.map((p) => ({
        lat: p.lat,
        lon: p.lon,
        d: p.d,
        ele: p.ele,
        drop: 0,
        dropSide: 1,
      }));
      this.addDrops(points, halfWidth);
      const footName = await this.reverseName(points[0]);
      sides.push({
        footName,
        roadRef: ref,
        roadName,
        halfWidth,
        length: prof.length,
        gain: prof.gain,
        avg: prof.avg,
        max: prof.max,
        points,
      });
    }
    if (sides.length === 0) return null;
    return {
      id: pass.id,
      name: pass.name,
      ele: summitEle,
      lat: pass.lat,
      lon: pass.lon,
      since: tourSince(pass.name),
      sides,
    };
  }

  /** Depth of the terrain 12 m off each side of the climb, for rails and posts. */
  private addDrops(points: ColPoint[], halfWidth: number): void {
    if (points.length < 2) return;
    const mPerLat = 111_132;
    const mPerLon = 111_320 * Math.cos((points[0].lat * Math.PI) / 180);
    const off = halfWidth + 12;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      const prev = points[Math.max(0, i - 1)];
      const next = points[Math.min(points.length - 1, i + 1)];
      let dx = (next.lon - prev.lon) * mPerLon;
      let dz = -(next.lat - prev.lat) * mPerLat;
      const len = Math.hypot(dx, dz);
      if (len < 0.01) continue;
      dx /= len;
      dz /= len;
      // Right of the climbing rider.
      const rx = -dz;
      const rz = dx;
      const hr = this.elevation.sample(p.lon + (rx * off) / mPerLon, p.lat - (rz * off) / mPerLat);
      const hl = this.elevation.sample(p.lon - (rx * off) / mPerLon, p.lat + (rz * off) / mPerLat);
      if (hr === null || hl === null) continue;
      const dropR = Math.max(0, p.ele - hr);
      const dropL = Math.max(0, p.ele - hl);
      // Keep the side already chosen while both sides still fall away: a
      // ridge must not make the posts jump from one edge to the other.
      if (i > 0) {
        const before = points[i - 1].dropSide;
        if (before === 1 && dropR >= dropL - 1 && dropR > 0.3) {
          p.dropSide = 1;
          p.drop = dropR;
          continue;
        }
        if (before === -1 && dropL >= dropR - 1 && dropL > 0.3) {
          p.dropSide = -1;
          p.drop = dropL;
          continue;
        }
      }
      if (dropR >= dropL) {
        p.dropSide = 1;
        p.drop = dropR;
      } else {
        p.dropSide = -1;
        p.drop = dropL;
      }
    }
  }

  private async waitNominatim(): Promise<void> {
    const wait = 1100 - (Date.now() - this.lastNominatim);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastNominatim = Date.now();
  }

  private async reverseName(p: GeoPoint): Promise<string | null> {
    const key = `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
    if (this.footNames.has(key)) return this.footNames.get(key) ?? null;
    // Nominatim asks for one request per second at most.
    await this.waitNominatim();
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&lat=${p.lat.toFixed(6)}&lon=${p.lon.toFixed(6)}`,
        { headers: { Accept: 'application/json' } },
      );
      if (!res.ok) return null;
      const json = (await res.json()) as { address?: Record<string, string>; name?: string };
      const a = json.address ?? {};
      const name = a.village ?? a.town ?? a.municipality ?? a.hamlet ?? a.city ?? json.name ?? null;
      this.footNames.set(key, name);
      return name;
    } catch {
      return null;
    }
  }
}
