// Ride export: the trace the rider actually covered, sampled by distance so the
// file stays small, and written as GPX 1.1 for any mapping or cycling app.

import { GeoPoint, haversine } from './geo';

export interface TrackPoint {
  lon: number;
  lat: number;
  /** Altitude above sea level in metres, read from the MNT. */
  ele: number;
  /** Timestamp, milliseconds since the epoch. */
  time: number;
  /** Watts and cadence ridden at that point (Garmin exports; absent in GPX reads). */
  power?: number;
  cadence?: number;
  /** Heart rate in bpm when a belt or watch measured it (Garmin exports). */
  heartRate?: number;
}

export interface TrackMeta {
  name: string;
  /** Ride start, milliseconds since the epoch. */
  time: number;
}

/** One point every 5 m: a clean trace without a huge file on a long ride. */
export const TRACK_SPACING = 5;
/** Above this, every other point is dropped so the whole ride is kept. */
export const TRACK_MAX_POINTS = 20000;

export class RideTrack {
  readonly points: TrackPoint[] = [];

  /**
   * Store the rider's position when it is at least `TRACK_SPACING` from the
   * previous point. Returns true when a point was added.
   */
  add(
    lon: number,
    lat: number,
    ele: number,
    time: number,
    /** Watts, cadence and heart rate at that point, for Garmin exports. */
    effort?: { power: number; cadence: number; heartRate?: number | null },
  ): boolean {
    const last = this.points[this.points.length - 1];
    if (last && haversine(last, { lon, lat }) < TRACK_SPACING) return false;
    const point: TrackPoint = effort
      ? { lon, lat, ele, time, power: effort.power, cadence: effort.cadence }
      : { lon, lat, ele, time };
    const hr = effort?.heartRate;
    if (hr !== undefined && hr !== null && Number.isFinite(hr) && hr > 0) {
      point.heartRate = Math.round(hr);
    }
    this.points.push(point);
    if (this.points.length > TRACK_MAX_POINTS) {
      // Halving the points doubles the spacing: the start of the ride is kept,
      // unlike dropping the oldest point at every tick.
      const kept = this.points.filter((_, index) => index % 2 === 0);
      this.points.length = 0;
      this.points.push(...kept);
    }
    return true;
  }

  clear(): void {
    this.points.length = 0;
  }

  /** [lon, lat] pairs, the shape the 2D map draws. */
  pairs(): Array<[number, number]> {
    return this.points.map((point) => [point.lon, point.lat]);
  }
}

/**
 * Average and maximum heart rate of the tracked points that carry one, or null
 * when no belt measured the ride. Shared by the summary and the Garmin files.
 */
export function heartRateStats(points: readonly TrackPoint[]): { avg: number; max: number } | null {
  let sum = 0;
  let count = 0;
  let max = 0;
  for (const point of points) {
    const hr = point.heartRate;
    if (hr === undefined || !Number.isFinite(hr) || hr <= 0) continue;
    sum += hr;
    count++;
    if (hr > max) max = hr;
  }
  if (count === 0) return null;
  return { avg: Math.round(sum / count), max: Math.round(max) };
}

export function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

function escapeXml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
      })[char] ?? char,
  );
}

export function toGpx(points: readonly TrackPoint[], meta: TrackMeta): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Enrouelibre" xmlns="http://www.topografix.com/GPX/1/1" ' +
      'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
      'xsi:schemaLocation="http://www.topografix.com/GPX/1/1 ' +
      'https://www.topografix.com/GPX/1/1/gpx.xsd">',
    '  <metadata>',
    `    <name>${escapeXml(meta.name)}</name>`,
    `    <time>${isoTime(meta.time)}</time>`,
    '  </metadata>',
    '  <trk>',
    `    <name>${escapeXml(meta.name)}</name>`,
    '    <type>cycling</type>',
    '    <trkseg>',
  ];
  for (const point of points) {
    lines.push(
      `      <trkpt lat="${point.lat.toFixed(6)}" lon="${point.lon.toFixed(6)}">` +
        `<ele>${point.ele.toFixed(1)}</ele><time>${isoTime(point.time)}</time></trkpt>`,
    );
  }
  lines.push('    </trkseg>', '  </trk>', '</gpx>', '');
  return lines.join('\n');
}

/** e.g. `enrouelibre-2026-12-03-0900.gpx`, in UTC like the track timestamps. */
export function gpxFileName(time: number): string {
  const iso = isoTime(time);
  return `enrouelibre-${iso.slice(0, 10)}-${iso.slice(11, 16).replace(':', '')}.gpx`;
}

// ------------------------------------------------------------------ import

/** One point of an imported track, with its altitude when the file has one. */
export interface GpxTrackPoint extends GeoPoint {
  /** Altitude above sea level in metres; null when the file gives none. */
  ele: number | null;
}

/** A trace read from a GPX file: what the cyclist will follow. */
export interface GpxRoute {
  name: string;
  points: GpxTrackPoint[];
}

/** Kept for guidance only: denser fixes bring nothing to a junction choice. */
export const MAX_ROUTE_POINTS = 20000;

function readCoord(attrs: string, key: 'lat' | 'lon'): number | null {
  const match = new RegExp(`\\b${key}\\s*=\\s*["']([-+0-9.eE]+)["']`, 'i').exec(attrs);
  if (!match) return null;
  const value = Number.parseFloat(match[1]);
  return Number.isFinite(value) ? value : null;
}

function decodeXml(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-z]+);/g, (whole, code: string) => {
    const named: Record<string, string> = {
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
    };
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const value = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(value) ? String.fromCodePoint(value) : whole;
    }
    if (code.startsWith('#')) {
      const value = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : whole;
    }
    return named[code] ?? whole;
  });
}

/**
 * Read a GPX 1.0/1.1 file: `trkpt` (recorded track) first, `rtept` (route), and
 * `wpt` (waypoints) as a last resort. Each point keeps its `ele` when the file
 * gives one: the roads it follows then take their altitude from the file.
 * Time is ignored: the ride keeps the phone's clock. Throws when the file
 * holds no usable trace instead of pretending it loaded.
 */
export function parseGpx(xml: string): GpxRoute {
  const trkName = /<trk\b[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>/i.exec(xml);
  const metaName = /<metadata\b[^>]*>[\s\S]*?<name>([\s\S]*?)<\/name>/i.exec(xml);
  const rawName = decodeXml((trkName?.[1] ?? metaName?.[1] ?? '').trim());
  const name = rawName.length > 0 ? rawName : 'Parcours GPX';

  const track: GpxTrackPoint[] = [];
  const waypoints: GpxTrackPoint[] = [];
  const tag = /<(trkpt|rtept|wpt)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1\s*>)/gi;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(xml)) !== null) {
    const lat = readCoord(match[2], 'lat');
    const lon = readCoord(match[2], 'lon');
    if (lat === null || lon === null) continue;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    // Elevation is optional: a track without `ele` keeps null and the ride
    // falls back to the terrain. Absurd values are ignored like bad fixes.
    const eleMatch = match[3]
      ? /<ele\b[^>]*>\s*([-+0-9.eE]+)\s*<\/ele>/i.exec(match[3])
      : null;
    const rawEle = eleMatch ? Number.parseFloat(eleMatch[1]) : null;
    const ele =
      rawEle !== null && Number.isFinite(rawEle) && rawEle >= -500 && rawEle <= 9000
        ? rawEle
        : null;
    const target = match[1].toLowerCase() === 'wpt' ? waypoints : track;
    const previous = target[target.length - 1];
    // A paused GPS writes the same fix several times: keep one.
    if (previous && haversine(previous, { lon, lat }) < 1) continue;
    target.push({ lon, lat, ele });
    if (target.length > MAX_ROUTE_POINTS) break;
  }

  const points = track.length >= 2 ? track : waypoints;
  if (points.length < 2) {
    throw new Error(
      'Aucune trace exploitable dans ce fichier GPX (il faut au moins deux points).',
    );
  }
  return { name, points };
}

/** Total length of a track, in metres. */
export function routeLength(points: readonly GeoPoint[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversine(points[i - 1], points[i]);
  return total;
}
