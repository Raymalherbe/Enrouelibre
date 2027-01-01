// Training laps of a ride: a manual interval opened and closed with the lap
// button, a block of a structured workout, and the rest between them. The
// same laps feed the summary, the history and the Garmin files (FIT and TCX).

import { haversine } from './geo';
import type { TrackPoint } from './gpx';

/** A manual interval triggered during the ride, milliseconds since the epoch. */
export interface RideInterval {
  start: number;
  end: number;
}

/** One block of a structured workout as it was ridden, in wall-clock time. */
export interface RideBlockSpan {
  start: number;
  end: number;
}

export type LapKind = 'lap' | 'interval' | 'block';

/** One lap of the ride: the whole ride is cut into consecutive laps. */
export interface RideLap {
  start: number;
  /** Milliseconds since the epoch. */
  end: number;
  kind: LapKind;
  /** 1-based number of the interval, or of the workout block. */
  number?: number;
}

/** Figures of one lap, measured on the track points between its two times. */
export interface LapMetrics {
  start: number;
  end: number;
  /** Seconds, wall clock. */
  duration: number;
  /** Metres. */
  distance: number;
  /** Metres per second. */
  avgSpeed: number;
  maxSpeed: number;
  /** Metres. */
  elevationGain: number;
  avgPower: number | null;
  maxPower: number | null;
  avgCadence: number | null;
  maxCadence: number | null;
  avgHeartRate: number | null;
  maxHeartRate: number | null;
}

/** What the summary shows for one manually triggered interval. */
export interface IntervalSummary {
  number: number;
  /** Seconds. */
  duration: number;
  /** Metres. */
  distance: number;
  avgPower: number | null;
  avgCadence: number | null;
  avgHeartRate: number | null;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Clip, sort and trim overlapping spans to the ride window. */
function cleanSpans(
  spans: readonly { start: number; end: number }[] | undefined,
  start: number,
  end: number,
): { start: number; end: number }[] {
  if (!spans) return [];
  const sorted: { start: number; end: number }[] = [];
  for (const span of spans) {
    if (!span || !finite(span.start) || !finite(span.end)) continue;
    const a = Math.max(start, Math.min(end, span.start));
    const b = Math.max(start, Math.min(end, span.end));
    if (b - a < 1) continue;
    sorted.push({ start: a, end: b });
  }
  sorted.sort((x, y) => x.start - y.start || x.end - y.end);
  const kept: { start: number; end: number }[] = [];
  let lastEnd = start;
  for (const span of sorted) {
    if (span.start < lastEnd) {
      span.start = lastEnd;
      if (span.end - span.start < 1) continue;
    }
    kept.push(span);
    lastEnd = span.end;
  }
  return kept;
}

function pushLap(laps: RideLap[], lap: RideLap): void {
  const previous = laps[laps.length - 1];
  if (
    previous &&
    previous.end === lap.start &&
    previous.kind === lap.kind &&
    previous.number === lap.number
  ) {
    previous.end = lap.end;
    return;
  }
  laps.push(lap);
}

/**
 * Cut the ride into consecutive laps: each manual interval is one `interval`
 * lap, each ridden workout block one `block` lap, and the rest normal laps.
 * Returns an empty list when the ride has neither an interval nor a block:
 * the whole ride is then one lap, as before.
 */
export function buildRideLaps(
  rideStart: number,
  rideEnd: number,
  intervals: readonly RideInterval[] = [],
  blocks: readonly RideBlockSpan[] = [],
): RideLap[] {
  const start = Math.min(rideStart, rideEnd);
  const end = Math.max(rideStart, rideEnd);
  const cleanIntervals = cleanSpans(intervals, start, end);
  const cleanBlocks = cleanSpans(blocks, start, end);
  if (cleanIntervals.length === 0 && cleanBlocks.length === 0) return [];

  const marks = [start, end];
  for (const span of cleanIntervals) marks.push(span.start, span.end);
  for (const span of cleanBlocks) marks.push(span.start, span.end);
  marks.sort((a, b) => a - b);

  const laps: RideLap[] = [];
  for (let i = 0; i + 1 < marks.length; i++) {
    const a = marks[i];
    const b = marks[i + 1];
    if (b - a < 1) continue;
    const intervalIndex = cleanIntervals.findIndex((span) => a >= span.start && b <= span.end);
    if (intervalIndex >= 0) {
      pushLap(laps, { start: a, end: b, kind: 'interval', number: intervalIndex + 1 });
      continue;
    }
    const blockIndex = cleanBlocks.findIndex((span) => a >= span.start && b <= span.end);
    if (blockIndex >= 0) {
      pushLap(laps, { start: a, end: b, kind: 'block', number: blockIndex + 1 });
      continue;
    }
    pushLap(laps, { start: a, end: b, kind: 'lap' });
  }
  return laps;
}

/** True when the ride has laps to write as several laps on Garmin. */
export function hasTrainingLaps(laps: readonly RideLap[] | undefined): boolean {
  return !!laps && laps.some((lap) => lap.kind === 'interval' || lap.kind === 'block');
}

/** Accept a stored lap list only when every lap is readable. */
export function readRideLaps(value: unknown): RideLap[] | null {
  if (!Array.isArray(value)) return null;
  const out: RideLap[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') return null;
    const item = raw as Partial<RideLap>;
    if (!finite(item.start) || !finite(item.end) || item.end <= item.start) return null;
    if (item.kind !== 'lap' && item.kind !== 'interval' && item.kind !== 'block') return null;
    if (item.number !== undefined && !finite(item.number)) return null;
    out.push({
      start: item.start,
      end: item.end,
      kind: item.kind,
      ...(item.number !== undefined ? { number: item.number } : {}),
    });
  }
  return out;
}

/** Measure every lap on the track points: time, distance, power, cadence and heart. */
export function measureLaps(
  points: readonly TrackPoint[],
  laps: readonly RideLap[],
): LapMetrics[] {
  const count = points.length;
  const cumulative = new Float64Array(count);
  for (let i = 1; i < count; i++) {
    cumulative[i] = cumulative[i - 1] + haversine(points[i - 1], points[i]);
  }

  /** Distance covered from the start of the track at a given time, in metres. */
  const distanceAt = (ms: number): number => {
    if (count === 0) return 0;
    if (ms <= points[0].time) return 0;
    if (ms >= points[count - 1].time) return cumulative[count - 1];
    let lo = 0;
    let hi = count - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (points[mid].time <= ms) lo = mid;
      else hi = mid;
    }
    const a = points[lo];
    const b = points[hi];
    const span = b.time - a.time;
    const ratio = span > 0 ? Math.max(0, Math.min(1, (ms - a.time) / span)) : 0;
    return cumulative[lo] + (cumulative[hi] - cumulative[lo]) * ratio;
  };

  interface Acc {
    sum: number;
    weight: number;
    max: number | null;
  }

  return laps.map((lap) => {
    const start = Math.min(lap.start, lap.end);
    const end = Math.max(lap.start, lap.end);
    const duration = Math.max(0, (end - start) / 1000);
    const distance = Math.max(0, distanceAt(end) - distanceAt(start));
    let gain = 0;
    let maxSpeed = 0;
    const power: Acc = { sum: 0, weight: 0, max: null };
    const cadence: Acc = { sum: 0, weight: 0, max: null };
    const heart: Acc = { sum: 0, weight: 0, max: null };

    const add = (acc: Acc, value: number | undefined, weight: number, positive = false): void => {
      if (!finite(value)) return;
      if (positive && value <= 0) return;
      if (weight > 0) {
        acc.sum += value * weight;
        acc.weight += weight;
      }
      if (acc.max === null || value > acc.max) acc.max = value;
    };

    for (let i = 0; i + 1 < count; i++) {
      const a = points[i];
      const b = points[i + 1];
      const from = Math.max(start, a.time);
      const to = Math.min(end, b.time);
      if (to <= from) continue;
      const weight = (to - from) / 1000;
      // A value read at one point holds until the next one: weight it by the
      // time actually spent there, so slow climbs count as much as fast ones.
      add(power, a.power, weight);
      add(cadence, a.cadence, weight);
      add(heart, a.heartRate, weight, true);
      const dt = (b.time - a.time) / 1000;
      if (dt > 0.1) {
        const speed = (cumulative[i + 1] - cumulative[i]) / dt;
        if (speed > maxSpeed) maxSpeed = speed;
      }
      if (b.ele > a.ele) gain += b.ele - a.ele;
    }

    // Peaks include the closing point of the lap.
    for (const point of points) {
      if (point.time < start) continue;
      if (point.time > end) break;
      add(power, point.power, 0);
      add(cadence, point.cadence, 0);
      add(heart, point.heartRate, 0, true);
    }

    const average = (acc: Acc): number | null => (acc.weight > 0 ? acc.sum / acc.weight : null);
    const avgSpeed = duration > 0 ? distance / duration : 0;
    return {
      start,
      end,
      duration,
      distance,
      avgSpeed,
      maxSpeed: Math.max(maxSpeed, avgSpeed),
      elevationGain: gain,
      avgPower: average(power),
      maxPower: power.max,
      avgCadence: average(cadence),
      maxCadence: cadence.max,
      avgHeartRate: average(heart),
      maxHeartRate: heart.max,
    };
  });
}

/**
 * Time-weighted average power between two times (ms since the epoch), with the
 * same rule as `measureLaps`: a value read at one point holds until the next
 * one. The segment still running after the last tracked point counts up to
 * `end`, so the live figure of an interval is ready before its end. Returns
 * null when no power was read in the span.
 */
export function averagePowerInSpan(
  points: readonly TrackPoint[],
  start: number,
  end: number,
): number | null {
  if (points.length === 0 || !(end > start)) return null;
  // First point after the span start; the one before holds its value into it.
  let a = 0;
  let b = points.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (points[mid].time <= start) a = mid + 1;
    else b = mid;
  }
  let sum = 0;
  let weight = 0;
  const add = (value: number | undefined, seconds: number): void => {
    if (seconds <= 0 || !finite(value)) return;
    sum += value * seconds;
    weight += seconds;
  };
  for (let i = Math.max(0, a - 1); i + 1 < points.length; i++) {
    const from = Math.max(start, points[i].time);
    const to = Math.min(end, points[i + 1].time);
    if (to > from) add(points[i].power, (to - from) / 1000);
    if (points[i + 1].time >= end) break;
  }
  // The last value read holds until the end of the span.
  const last = points[points.length - 1];
  if (last.time < end) add(last.power, (end - Math.max(start, last.time)) / 1000);
  return weight > 0 ? sum / weight : null;
}

/** The manually triggered intervals of the ride, with their figures for the summary. */
export function intervalSummaries(
  points: readonly TrackPoint[],
  laps: readonly RideLap[],
): IntervalSummary[] {
  const measured = measureLaps(points, laps);
  const out: IntervalSummary[] = [];
  laps.forEach((lap, index) => {
    if (lap.kind !== 'interval') return;
    const metrics = measured[index];
    out.push({
      number: lap.number ?? out.length + 1,
      duration: metrics.duration,
      distance: metrics.distance,
      avgPower: metrics.avgPower,
      avgCadence: metrics.avgCadence,
      avgHeartRate: metrics.avgHeartRate,
    });
  });
  return out;
}
