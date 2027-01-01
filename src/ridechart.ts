// Figures of a finished ride for its summary charts: the altitude profile
// with the grade of each slope, the speed, power, cadence and heart-rate
// curves, and the time spent in each power and heart-rate zone.

import { haversine } from './geo';
import type { TrackPoint } from './gpx';
import { hrZones, type RiderProfile } from './rider';

/** One sample of the charts, at the place and time of a track point. */
export interface RideChartSample {
  /** Metres covered since the start. */
  d: number;
  /** Seconds since the start of the ride. */
  t: number;
  /** Altitude, metres. */
  ele: number;
  /** Grade around the point, percent. */
  grade: number;
  /** Speed towards the next point, km/h. */
  speed: number;
  power: number | null;
  cadence: number | null;
  heartRate: number | null;
}

export interface RideChartData {
  samples: RideChartSample[];
  /** Metres. */
  distance: number;
  minEle: number;
  maxEle: number;
  hasPower: boolean;
  hasCadence: boolean;
  hasHeart: boolean;
}

/** One zone of the summary: its name, its range in watts or bpm, its colour. */
export interface ZoneBand {
  name: string;
  range: string;
  color: string;
  low: number;
  high: number | null;
}

export interface ZoneTime extends ZoneBand {
  seconds: number;
  /** Share of the measured time, percent. */
  share: number;
}

export interface RideZoneTimes {
  power: ZoneTime[];
  /** Null when no heart belt measured the ride. */
  heart: ZoneTime[] | null;
  ftp: number;
  fcMax: number;
}

const POWER_COLORS = ['#7d8da1', '#45d1ff', '#3ddc97', '#e1dd3b', '#ffb347', '#ff7a45', '#ff4d6d'];
const HEART_COLORS = ['#45d1ff', '#3ddc97', '#e1dd3b', '#ffb347', '#ff4d6d'];
const LOW_HEART_COLOR = '#5d6d80';
/** Upper bounds of the seven power zones, as a share of FTP. */
const POWER_BOUNDS = [0.55, 0.75, 0.9, 1.05, 1.2, 1.5];
/** Longest gap between two points counted in the zone times, in seconds:
 * a paused ride leaves a long gap that is not time spent in a zone. */
const MAX_ZONE_STEP = 10;

/** The seven power zones, from active recovery to neuromuscular. */
export function powerZoneBands(ftp: number): ZoneBand[] {
  const safeFtp = Math.max(1, ftp);
  const highs = POWER_BOUNDS.map((bound) => Math.round(safeFtp * bound));
  const bands: ZoneBand[] = [];
  for (let i = 0; i < POWER_BOUNDS.length + 1; i++) {
    const low = i === 0 ? 0 : highs[i - 1];
    const high = i < highs.length ? highs[i] : null;
    const range =
      i === 0
        ? `≤ ${highs[0]} W`
        : high === null
          ? `> ${highs[highs.length - 1]} W`
          : `${highs[i - 1]}–${high} W`;
    bands.push({
      name: `Z${i + 1}`,
      range,
      color: POWER_COLORS[i % POWER_COLORS.length],
      low,
      high,
    });
  }
  return bands;
}

/** The five heart-rate zones of the rider, plus the time under the first one. */
export function heartZoneBands(fcMax: number): ZoneBand[] {
  const zones = hrZones(fcMax);
  const bands: ZoneBand[] = [
    {
      name: 'Sous Z1',
      range: `< ${zones[0]?.low ?? 0} bpm`,
      color: LOW_HEART_COLOR,
      low: 0,
      high: zones[0]?.low ?? null,
    },
  ];
  zones.forEach((zone, index) => {
    bands.push({
      name: zone.name,
      range: `${zone.low}–${zone.high} bpm`,
      color: HEART_COLORS[index % HEART_COLORS.length],
      low: zone.low,
      high: zone.high,
    });
  });
  return bands;
}

function zoneIndex(value: number, bands: readonly ZoneBand[]): number {
  for (let i = 0; i < bands.length; i++) {
    const high = bands[i].high;
    if (high === null || value < high) return i;
  }
  return bands.length - 1;
}

function powerIndex(watts: number, ftp: number): number {
  const share = watts / Math.max(1, ftp);
  for (let i = 0; i < POWER_BOUNDS.length; i++) {
    if (share <= POWER_BOUNDS[i]) return i;
  }
  return POWER_BOUNDS.length;
}

function withShares(bands: readonly ZoneBand[], seconds: readonly number[]): ZoneTime[] {
  const total = seconds.reduce((sum, value) => sum + value, 0);
  return bands.map((band, index) => ({
    ...band,
    seconds: seconds[index] ?? 0,
    share: total > 0 ? ((seconds[index] ?? 0) / total) * 100 : 0,
  }));
}

/**
 * Time spent in each zone, weighted by the time between consecutive points.
 * Power zones follow the rider's FTP; heart zones follow his max heart rate.
 */
export function rideZoneTimes(data: RideChartData, profile: RiderProfile): RideZoneTimes {
  const ftp = Math.max(1, Math.round(profile.ftpW));
  const fcMax = Math.max(1, Math.round(profile.fcMax));
  const powerBands = powerZoneBands(ftp);
  const heartBands = heartZoneBands(fcMax);
  const powerSeconds = new Array<number>(powerBands.length).fill(0);
  const heartSeconds = new Array<number>(heartBands.length).fill(0);
  let powerSeen = false;
  let heartSeen = false;

  for (let i = 0; i + 1 < data.samples.length; i++) {
    const sample = data.samples[i];
    const next = data.samples[i + 1];
    const gap = next.t - sample.t;
    if (!(gap > 0)) continue;
    const weight = Math.min(gap, MAX_ZONE_STEP);
    if (sample.power !== null && data.hasPower) {
      powerSeconds[powerIndex(sample.power, ftp)] += weight;
      powerSeen = true;
    }
    if (sample.heartRate !== null && data.hasHeart) {
      heartSeconds[zoneIndex(sample.heartRate, heartBands)] += weight;
      heartSeen = true;
    }
  }

  return {
    power: powerSeen ? withShares(powerBands, powerSeconds) : [],
    heart: heartSeen ? withShares(heartBands, heartSeconds) : null,
    ftp,
    fcMax,
  };
}

/**
 * Build the chart samples from the tracked points. A point every few metres
 * is enough: speed and grade are read between neighbours, and the grade is
 * smoothed over about 20 metres on each side so the profile stays readable.
 */
export function buildRideChart(points: readonly TrackPoint[]): RideChartData {
  const count = points.length;
  if (count < 2) {
    return {
      samples: [],
      distance: 0,
      minEle: count === 1 ? points[0].ele : 0,
      maxEle: count === 1 ? points[0].ele : 0,
      hasPower: false,
      hasCadence: false,
      hasHeart: false,
    };
  }

  const distances = new Float64Array(count);
  for (let i = 1; i < count; i++) {
    distances[i] = distances[i - 1] + haversine(points[i - 1], points[i]);
  }
  const startTime = points[0].time;
  const speeds = new Float64Array(count);
  for (let i = 0; i + 1 < count; i++) {
    const dt = (points[i + 1].time - points[i].time) / 1000;
    if (dt > 0) speeds[i] = ((distances[i + 1] - distances[i]) / dt) * 3.6;
  }
  speeds[count - 1] = speeds[count - 2];

  let minEle = Infinity;
  let maxEle = -Infinity;
  let hasPower = false;
  let hasCadence = false;
  let hasHeart = false;
  const samples: RideChartSample[] = [];
  for (let i = 0; i < count; i++) {
    const point = points[i];
    if (point.ele < minEle) minEle = point.ele;
    if (point.ele > maxEle) maxEle = point.ele;

    let lo = i;
    let hi = i;
    while (lo > 0 && distances[i] - distances[lo] < 20) lo--;
    while (hi < count - 1 && distances[hi] - distances[i] < 20) hi++;
    const span = distances[hi] - distances[lo];
    const grade = span > 0.5 ? ((points[hi].ele - points[lo].ele) / span) * 100 : 0;

    const power = typeof point.power === 'number' && Number.isFinite(point.power) ? point.power : null;
    const cadence =
      typeof point.cadence === 'number' && Number.isFinite(point.cadence) ? point.cadence : null;
    const heartRate =
      typeof point.heartRate === 'number' && Number.isFinite(point.heartRate) && point.heartRate > 0
        ? point.heartRate
        : null;
    if (power !== null) hasPower = true;
    if (cadence !== null) hasCadence = true;
    if (heartRate !== null) hasHeart = true;

    samples.push({
      d: distances[i],
      t: (point.time - startTime) / 1000,
      ele: point.ele,
      grade,
      speed: speeds[i],
      power,
      cadence,
      heartRate,
    });
  }

  return {
    samples,
    distance: distances[count - 1],
    minEle: Number.isFinite(minEle) ? minEle : 0,
    maxEle: Number.isFinite(maxEle) ? maxEle : 0,
    hasPower,
    hasCadence,
    hasHeart,
  };
}
