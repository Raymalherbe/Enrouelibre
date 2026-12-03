// Ride export: the trace the rider actually covered, sampled by distance so the
// file stays small, and written as GPX 1.1 for any mapping or cycling app.

import { haversine } from './geo';

export interface TrackPoint {
  lon: number;
  lat: number;
  /** Altitude above sea level in metres, read from the MNT. */
  ele: number;
  /** Timestamp, milliseconds since the epoch. */
  time: number;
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
  add(lon: number, lat: number, ele: number, time: number): boolean {
    const last = this.points[this.points.length - 1];
    if (last && haversine(last, { lon, lat }) < TRACK_SPACING) return false;
    this.points.push({ lon, lat, ele, time });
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
