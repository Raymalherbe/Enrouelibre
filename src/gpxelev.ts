// GPX altitudes: a track that carries elevations improves the roads it runs
// along. The road level, the terrain shelf, the grade shown and the resistance
// all read from it instead of the game's DEM; the track is saved on the phone
// so the same roads keep those altitudes on a ride without GPX.

import { LocalProjection, angleDiffDeg, bearingXZ, haversine } from './geo';
import type { GpxRoute } from './gpx';

/** One stored fix: longitude, latitude (degrees) and altitude (metres), or
 * null when the GPX file gave none. */
export type GpxSavedPoint = [lon: number, lat: number, ele: number | null];
/** A fix with a real altitude: what the slope engine reads. */
export type GpxElevPoint = [lon: number, lat: number, ele: number];

export interface SavedGpxTrack {
  name: string;
  points: GpxSavedPoint[];
}

/** The oldest saved route makes room for a new import beyond this. */
export const MAX_SAVED_TRACKS = 20;
/** Two stored fixes closer than this add nothing to an altitude profile. */
const STORE_STEP = 4; // m
/** Hard cap per track: a 100 km ride still fits on the phone. */
export const MAX_STORED_POINTS = 12000;
/** A road within this distance of a GPX trace is the one the GPX followed. */
export const MATCH_RADIUS = 20; // m
/** A trace crossing the road at a wider angle is another road. */
export const MATCH_ANGLE = 60; // degrees, modulo 180
/** Spatial cell of the trace index, in metres. */
const CELL = 64;
/** Metres around the trace where the terrain takes the GPX altitude in full. */
const DATUM_FULL = 35;
/** Beyond this distance from the trace, the terrain keeps the game's own datum. */
export const DATUM_RADIUS = 320;
/** Trace length either side over which the DEM–GPX gap is averaged, in metres. */
const DATUM_SMOOTHING = 250;
/** Spatial cell of the datum index, in metres. */
const DATUM_CELL = 128;
const MIN_ELE = -500;
const MAX_ELE = 9000;

function validEle(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= MIN_ELE && value <= MAX_ELE;
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

interface LooseFix {
  lon: number;
  lat: number;
  ele: number | null;
}

/** Thin fixes to the stored step, the first and last kept; altitudes may be null. */
function thinFixes(fixes: readonly LooseFix[]): GpxSavedPoint[] {
  let total = 0;
  for (let i = 1; i < fixes.length; i++) total += haversine(fixes[i - 1], fixes[i]);
  const step = Math.max(STORE_STEP, total / (MAX_STORED_POINTS - 1));
  const points: GpxSavedPoint[] = [];
  const push = (fix: LooseFix): void => {
    points.push([
      round6(fix.lon),
      round6(fix.lat),
      validEle(fix.ele) ? Math.round(fix.ele * 10) / 10 : null,
    ]);
  };
  push(fixes[0]);
  let since = 0;
  for (let i = 1; i < fixes.length; i++) {
    since += haversine(fixes[i - 1], fixes[i]);
    if (since < step && i < fixes.length - 1) continue;
    const last = points[points.length - 1];
    if (haversine({ lon: last[0], lat: last[1] }, fixes[i]) > 0.5) push(fixes[i]);
    since = 0;
  }
  return points;
}

/**
 * The fixes that carry a real altitude, checked for a usable profile: at least
 * two points, ten metres of trace and a real height difference (a file with
 * the same value everywhere carries no altitude). Null otherwise.
 */
function usableElevation(
  points: ReadonlyArray<readonly [number, number, number | null]>,
): GpxElevPoint[] | null {
  const out: GpxElevPoint[] = [];
  for (const point of points) {
    if (typeof point[2] === 'number' && validEle(point[2])) {
      out.push([point[0], point[1], point[2]]);
    }
  }
  if (out.length < 2) return null;
  let low = Infinity;
  let high = -Infinity;
  let total = 0;
  for (let i = 0; i < out.length; i++) {
    low = Math.min(low, out[i][2]);
    high = Math.max(high, out[i][2]);
    if (i > 0) {
      total += haversine({ lon: out[i - 1][0], lat: out[i - 1][1] }, { lon: out[i][0], lat: out[i][1] });
    }
  }
  if (total < 10) return null;
  if (high - low < 0.1) return null;
  return out;
}

/** The altitude fixes of a saved route, or null when it has no usable profile. */
export function elevationPoints(track: SavedGpxTrack): GpxElevPoint[] | null {
  return usableElevation(track.points);
}

/**
 * The elevation track of an imported GPX, thinned to what a road profile
 * needs. Null when the file has no usable altitudes (missing, absurd or
 * constant): the ride then stays on the game's relief.
 */
export function trackWithElevation(route: GpxRoute): SavedGpxTrack | null {
  const fixes = route.points.filter(
    (point): point is { lon: number; lat: number; ele: number } => validEle(point.ele),
  );
  if (fixes.length < 2) return null;
  const elev = usableElevation(thinFixes(fixes));
  return elev ? { name: route.name, points: elev } : null;
}

/**
 * The route kept on the phone: every point of the file, thinned, with its
 * altitude when the GPX gives one. A route without altitude is still saved
 * and followed; it simply imposes no slope.
 */
export function trackFromRoute(route: GpxRoute): SavedGpxTrack | null {
  if (route.points.length < 2) return null;
  const points = thinFixes(route.points);
  return points.length >= 2 ? { name: route.name, points } : null;
}

/** Add a track, replacing the same ride imported again; the newest is kept. */
export function rememberGpxTrack(
  tracks: readonly SavedGpxTrack[],
  track: SavedGpxTrack,
): SavedGpxTrack[] {
  const kept = tracks.filter((saved) => !sameRide(saved, track));
  kept.push(track);
  while (kept.length > MAX_SAVED_TRACKS) kept.shift();
  return kept;
}

/** Rename one saved route in place; an empty name or the same name changes nothing. */
export function renameGpxTrack(
  tracks: readonly SavedGpxTrack[],
  index: number,
  name: string,
): SavedGpxTrack[] {
  const clean = name.trim().slice(0, 80);
  const target = tracks[index];
  if (!target || clean.length === 0 || clean === target.name) return [...tracks];
  return tracks.map((saved, i) => (i === index ? { ...saved, name: clean } : saved));
}

/**
 * Same GPX ride: same name, same start and same end within 150 m, and nearly
 * the same length. Two different tours from home that share a title are kept
 * side by side; importing the same file twice replaces it.
 */
export function sameRide(a: SavedGpxTrack, b: SavedGpxTrack): boolean {
  if (a.name !== b.name) return false;
  const near = (p: GpxSavedPoint, q: GpxSavedPoint): boolean =>
    haversine({ lon: p[0], lat: p[1] }, { lon: q[0], lat: q[1] }) < 150;
  if (!near(a.points[0], b.points[0])) return false;
  if (!near(a.points[a.points.length - 1], b.points[b.points.length - 1])) return false;
  const la = savedTracksLength([a]);
  const lb = savedTracksLength([b]);
  return Math.abs(la - lb) <= Math.max(50, Math.max(la, lb) * 0.02);
}

/** Total length of the saved traces, in metres. */
export function savedTracksLength(tracks: readonly SavedGpxTrack[]): number {
  let metres = 0;
  for (const track of tracks) {
    for (let i = 1; i < track.points.length; i++) {
      const a = track.points[i - 1];
      const b = track.points[i];
      metres += haversine({ lon: a[0], lat: a[1] }, { lon: b[0], lat: b[1] });
    }
  }
  return metres;
}

interface Segment {
  ax: number;
  az: number;
  dx: number;
  dz: number;
  len2: number;
  aEle: number;
  bEle: number;
  bearing: number;
}

interface DatumSegment {
  ax: number;
  az: number;
  dx: number;
  dz: number;
  len2: number;
  aBias: number;
  bBias: number;
}

/** Fill the gaps between known values along a track, holding the end values. */
function fillBias(raw: ReadonlyArray<number | null>): number[] | null {
  const first = raw.findIndex((value) => value !== null);
  if (first < 0) return null;
  const out = new Array<number>(raw.length).fill(0);
  for (let i = 0; i <= first; i++) out[i] = raw[first]!;
  let previous = first;
  for (let i = first + 1; i < raw.length; i++) {
    if (raw[i] === null) continue;
    const a = raw[previous]!;
    const b = raw[i]!;
    for (let k = previous + 1; k < i; k++) out[k] = a + ((b - a) * (k - previous)) / (i - previous);
    out[i] = b;
    previous = i;
  }
  for (let i = previous + 1; i < raw.length; i++) out[i] = raw[previous]!;
  return out;
}

/** Average a bias along the track over ±window metres, triangle weighted. */
function smoothBias(values: readonly number[], arc: readonly number[], window: number): number[] {
  const n = values.length;
  const out: number[] = new Array(n).fill(0);
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n; i++) {
    while (lo < i && arc[i] - arc[lo] > window) lo++;
    if (hi < i) hi = i;
    while (hi + 1 < n && arc[hi + 1] - arc[i] <= window) hi++;
    let sum = 0;
    let weight = 0;
    for (let j = lo; j <= hi; j++) {
      const w = 1 - Math.abs(arc[j] - arc[i]) / window;
      sum += values[j] * w;
      weight += w;
    }
    out[i] = weight > 0 ? sum / weight : values[i];
  }
  return out;
}

/** Metres around the world origin beyond which a trace changes nothing here. */
const TRACE_REACH = 4000;

/** Pack a grid cell into one number: cheaper than building a string key. */
function cellKey(cx: number, cz: number): number {
  return (cx + 4096) * 8192 + (cz + 4096);
}

/**
 * The saved GPX traces in the world of one ride, ready to give the altitude
 * of a road point. A spatial grid keeps the lookup cheap: only the traces in
 * the point's cell are tested.
 *
 * With a DEM reader, the trace also gives the local gap between the GPX
 * altitude and the game's DEM, so the terrain around it can take the GPX
 * datum instead of sitting metres above or below the road.
 */
export class GpxElevation {
  private segments: Segment[] = [];
  private cells = new Map<number, number[]>();
  private datumSegments: DatumSegment[] = [];
  private datumCells = new Map<number, number[]>();

  constructor(
    tracks: readonly SavedGpxTrack[],
    proj: LocalProjection,
    demAt?: (lon: number, lat: number) => number | null,
  ) {
    // A quick degree box first: traces kept from other rides can be all over
    // the country, and projecting every point of every one of them on each
    // world build added up for nothing.
    const latPad = TRACE_REACH / 110000;
    const lonPad = TRACE_REACH / (110000 * Math.max(0.1, Math.cos((proj.lat0 * Math.PI) / 180)));
    for (const track of tracks) {
      // A route saved without altitude never changes a slope.
      const fixes = elevationPoints(track);
      if (!fixes) continue;
      let inBox = false;
      for (const point of fixes) {
        if (
          Math.abs(point[0] - proj.lon0) <= lonPad &&
          Math.abs(point[1] - proj.lat0) <= latPad
        ) {
          inBox = true;
          break;
        }
      }
      if (!inBox) continue;
      const world = fixes.map((point) => proj.toWorld(point[0], point[1]));
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const w of world) {
        if (w.x < minX) minX = w.x;
        if (w.x > maxX) maxX = w.x;
        if (w.z < minZ) minZ = w.z;
        if (w.z > maxZ) maxZ = w.z;
      }
      if (
        maxX < -TRACE_REACH ||
        minX > TRACE_REACH ||
        maxZ < -TRACE_REACH ||
        minZ > TRACE_REACH
      ) {
        continue;
      }

      // Altitude gap along the trace: GPX minus DEM, smoothed so the terrain
      // follows the GPX datum without inheriting the DEM's 30 m noise.
      let bias: number[] | null = null;
      if (demAt) {
        const raw: Array<number | null> = fixes.map((point) => {
          const dem = demAt(point[0], point[1]);
          return dem !== null && Number.isFinite(dem) ? point[2] - dem : null;
        });
        const filled = fillBias(raw);
        if (filled) {
          const arc = [0];
          for (let i = 1; i < fixes.length; i++) {
            const a = fixes[i - 1];
            const b = fixes[i];
            arc.push(arc[i - 1] + haversine({ lon: a[0], lat: a[1] }, { lon: b[0], lat: b[1] }));
          }
          bias = smoothBias(filled, arc, DATUM_SMOOTHING);
        }
      }

      let previousWorld = world[0];
      for (let i = 1; i < fixes.length; i++) {
        const next = fixes[i];
        const nextWorld = world[i];
        const dx = nextWorld.x - previousWorld.x;
        const dz = nextWorld.z - previousWorld.z;
        const len2 = dx * dx + dz * dz;
        const inside =
          Math.max(previousWorld.x, nextWorld.x) >= -TRACE_REACH &&
          Math.min(previousWorld.x, nextWorld.x) <= TRACE_REACH &&
          Math.max(previousWorld.z, nextWorld.z) >= -TRACE_REACH &&
          Math.min(previousWorld.z, nextWorld.z) <= TRACE_REACH;
        if (len2 >= 1e-4 && inside) {
          const index = this.segments.length;
          this.segments.push({
            ax: previousWorld.x,
            az: previousWorld.z,
            dx,
            dz,
            len2,
            aEle: fixes[i - 1][2],
            bEle: next[2],
            bearing: bearingXZ(dx, dz),
          });
          this.index(this.cells, index, previousWorld, nextWorld, MATCH_RADIUS, CELL);
          if (bias) {
            const datumIndex = this.datumSegments.length;
            this.datumSegments.push({
              ax: previousWorld.x,
              az: previousWorld.z,
              dx,
              dz,
              len2,
              aBias: bias[i - 1],
              bBias: bias[i],
            });
            this.index(
              this.datumCells,
              datumIndex,
              previousWorld,
              nextWorld,
              DATUM_RADIUS,
              DATUM_CELL,
            );
          }
        }
        previousWorld = nextWorld;
      }
    }
  }

  private index(
    cells: Map<number, number[]>,
    index: number,
    a: { x: number; z: number },
    b: { x: number; z: number },
    pad: number,
    cell: number,
  ): void {
    const x0 = Math.floor((Math.min(a.x, b.x) - pad) / cell);
    const x1 = Math.floor((Math.max(a.x, b.x) + pad) / cell);
    const z0 = Math.floor((Math.min(a.z, b.z) - pad) / cell);
    const z1 = Math.floor((Math.max(a.z, b.z) + pad) / cell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = cellKey(cx, cz);
        const list = cells.get(key);
        if (list) list.push(index);
        else cells.set(key, [index]);
      }
    }
  }

  /** Number of trace segments indexed; zero means no saved GPX runs here. */
  get size(): number {
    return this.segments.length;
  }

  /**
   * Altitude in metres from the closest saved GPX trace that runs along the
   * same heading (a trace crossing the road is another road), or null when no
   * trace covers this road point.
   */
  at(x: number, z: number, headingDeg: number): number | null {
    if (this.segments.length === 0) return null;
    const list = this.cells.get(cellKey(Math.floor(x / CELL), Math.floor(z / CELL)));
    if (!list) return null;
    const limit = MATCH_RADIUS * MATCH_RADIUS;
    let bestD2 = Infinity;
    let bestEle: number | null = null;
    for (let k = 0; k < list.length; k++) {
      const segment = this.segments[list[k]];
      const ox = x - segment.ax;
      const oz = z - segment.az;
      let t = (ox * segment.dx + oz * segment.dz) / segment.len2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = ox - segment.dx * t;
      const ez = oz - segment.dz * t;
      const d2 = ex * ex + ez * ez;
      if (d2 > limit || d2 >= bestD2) continue;
      let diff = Math.abs(angleDiffDeg(segment.bearing, headingDeg));
      if (diff > 90) diff = 180 - diff;
      if (diff > MATCH_ANGLE) continue;
      bestD2 = d2;
      bestEle = segment.aEle + (segment.bEle - segment.aEle) * t;
    }
    return bestEle;
  }

  /**
   * Height to add to the game's DEM around the trace so the land takes the GPX
   * altitude datum: the GPX–DEM gap in full near the road, faded to zero at
   * `DATUM_RADIUS` metres. Null when no trace is close enough (or no DEM gap
   * was measured).
   */
  datumAt(x: number, z: number): number | null {
    if (this.datumSegments.length === 0) return null;
    const list = this.datumCells.get(
      cellKey(Math.floor(x / DATUM_CELL), Math.floor(z / DATUM_CELL)),
    );
    if (!list) return null;
    const limit = DATUM_RADIUS * DATUM_RADIUS;
    let bestD2 = limit;
    let bestBias = 0;
    let found = false;
    for (let k = 0; k < list.length; k++) {
      const segment = this.datumSegments[list[k]];
      const ox = x - segment.ax;
      const oz = z - segment.az;
      let t = (ox * segment.dx + oz * segment.dz) / segment.len2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = ox - segment.dx * t;
      const ez = oz - segment.dz * t;
      const d2 = ex * ex + ez * ez;
      if (d2 >= bestD2) continue;
      bestD2 = d2;
      bestBias = segment.aBias + (segment.bBias - segment.aBias) * t;
      found = true;
    }
    if (!found) return null;
    let weight = 1;
    if (bestD2 > DATUM_FULL * DATUM_FULL) {
      const distance = Math.sqrt(bestD2);
      const t = (distance - DATUM_FULL) / (DATUM_RADIUS - DATUM_FULL);
      weight = 1 - t * t * (3 - 2 * t);
    }
    return bestBias * weight;
  }
}
