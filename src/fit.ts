// Ride export for Garmin: a FIT file (Flexible and Interoperable Data Transfer),
// the format Garmin Connect reads natively. The TCX can only say Running,
// Biking or Other, so a ride exported that way becomes a plain « Vélo ». A FIT
// carries a sub-sport: the ride is declared `virtual_activity` (58), and Garmin
// files it under « Vélo virtuel » on its own.
//
// Written by hand like the TCX — the whole format used here is the file header,
// one definition and one data message per message type, and a CRC. No
// dependency, and a ride stays small enough to send from a phone.
//
// Each message type is described once, as a layout of fields (number and type),
// and every data message then carries only its values, in that order.

import { heartRateStats, TrackPoint } from './gpx';
import { haversine } from './geo';
import { hasTrainingLaps, measureLaps, type RideLap } from './laps';

export interface FitRide {
  points: readonly TrackPoint[];
  /** Ride start, milliseconds since the epoch. */
  start: number;
  /** Moving time, seconds. */
  duration: number;
  /** Metres. */
  distance: number;
  elevationGain: number;
  avgPower: number;
  maxPower: number;
  avgCadence: number;
  maxCadence: number;
  maxSpeed: number;
  /** Place of the ride (start), added to the title Garmin shows. */
  place?: string;
  /** Training laps of the ride: written as several laps when present. */
  laps?: readonly RideLap[];
}

/** Title Garmin shows for the ride: the sport profile name and the file name. */
export const GARMIN_TITLE = 'EnRoueLibre sortie virtuelle';

/** The title written in the file: the app's name, then the place when known. */
export function garminTitle(place?: string | null): string {
  const clean = (place ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > 0 ? `${GARMIN_TITLE} — ${clean}` : GARMIN_TITLE;
}

/** Characters a phone file system refuses: kept out of the downloaded file name. */
function fileNameSafe(text: string): string {
  return text.replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim();
}

/** FIT times count seconds from 1989-12-31 00:00:00 UTC, not from 1970. */
const FIT_EPOCH = 631065600;
const RECORD_SPORT_CYCLING = 2;
/** « Vélo virtuel » in Garmin Connect: the sub-sport the TCX cannot carry. */
const SUB_SPORT_VIRTUAL_ACTIVITY = 58;

// Base types: the low byte is the size in bytes, the high nibble the kind.
const BASE_ENUM = 0x00;
const BASE_UINT8 = 0x02;
const BASE_UINT16 = 0x84;
const BASE_SINT32 = 0x85;
const BASE_UINT32 = 0x86;
const BASE_UINT32Z = 0x8c;
const BASE_STRING = 0x07;

interface Field {
  num: number;
  type: number;
  /** Fixed byte count for a string field, including its NUL terminator. */
  size?: number;
}

/** The fields of one message, in the order its values are given to `write`. */
type Layout = readonly Field[];

/** Bytes on the wire: the low nibble of a base type is not its size. */
const BASE_SIZE: Record<number, number> = {
  [BASE_ENUM]: 1,
  [BASE_UINT8]: 1,
  [BASE_UINT16]: 2,
  [BASE_SINT32]: 4,
  [BASE_UINT32]: 4,
  [BASE_UINT32Z]: 4,
};

function sizeOf(type: number): number {
  return BASE_SIZE[type] ?? 1;
}

/** Little-endian data records, with a definition before each first message. */
class FitData {
  readonly bytes: number[] = [];
  /** Type and width in bytes of each field, in definition order, per handle. */
  private readonly fields = new Map<number, { type: number; width: number }[]>();

  private u16(value: number): void {
    this.bytes.push(value & 0xff, (value >>> 8) & 0xff);
  }

  private u32(value: number): void {
    const v = value >>> 0;
    this.bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  }

  /**
   * A definition message: the field list the following data messages carry.
   * `local` is the handle those messages use, one per message type.
   */
  define(local: number, global: number, layout: Layout): void {
    this.bytes.push(0x40 | local, 0, 0);
    this.u16(global);
    this.bytes.push(layout.length);
    const fields: { type: number; width: number }[] = [];
    for (const field of layout) {
      const width = field.size ?? sizeOf(field.type);
      fields.push({ type: field.type, width });
      this.bytes.push(field.num, width, field.type);
    }
    this.fields.set(local, fields);
  }

  /** A data message: one value per field of its layout, in that order. */
  write(local: number, values: readonly (number | string)[]): void {
    this.bytes.push(local);
    const fields = this.fields.get(local) ?? [];
    for (let i = 0; i < fields.length; i++) {
      this.put(fields[i], values[i]);
    }
  }

  /** A value on the wire, in the width its field was defined with. */
  private put(field: { type: number; width: number }, value: number | string): void {
    if (field.type === BASE_STRING) {
      // UTF-8, cut on a whole character, then NUL and zero padding.
      const bytes = Array.from(new TextEncoder().encode(String(value)));
      let n = Math.min(bytes.length, field.width - 1);
      while (n > 0 && (bytes[n] & 0xc0) === 0x80) n--;
      for (let i = 0; i < field.width; i++) this.bytes.push(i < n ? bytes[i] : 0);
      return;
    }
    const number = Math.round(Number(value));
    if (field.width === 1) this.bytes.push(number & 0xff);
    else if (field.width === 2) this.u16(number & 0xffff);
    else this.u32(number);
  }
}

/** FIT's CRC-16, nibble table and all: the last two bytes of every file. */
const CRC_TABLE = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401,
  0x5000, 0x9c01, 0x8801, 0x4400,
];

function crc16(bytes: readonly number[], start = 0): number {
  let crc = start;
  for (const byte of bytes) {
    let tmp = CRC_TABLE[crc & 0xf];
    crc = ((crc >>> 4) & 0x0fff) ^ tmp ^ CRC_TABLE[byte & 0xf];
    tmp = CRC_TABLE[crc & 0xf];
    crc = ((crc >>> 4) & 0x0fff) ^ tmp ^ CRC_TABLE[(byte >>> 4) & 0xf];
  }
  return crc & 0xffff;
}

function setTimestamp(ms: number): number {
  return Math.round(ms / 1000) - FIT_EPOCH;
}

/** Positions travel as semicircles: 2^31 for half a turn. */
function semicircles(degrees: number): number {
  return Math.round((degrees * 2147483648) / 180);
}

/** Altitude is stored in fifths of a metre, offset by 500 m below sea level. */
function altitudeFifths(metres: number): number {
  return Math.round((metres + 500) * 5);
}

function millimetresPerSecond(mps: number): number {
  return Math.round(mps * 1000);
}

/** Energy of the ride, in kcal: a kilojoule of work is about a kcal burnt. */
function calories(avgPower: number, duration: number): number {
  return Math.max(0, Math.round((avgPower * duration) / 1000));
}

/** Beyond this a value would wrap: clamp rather than write nonsense. */
function clampUint(value: number, max: number): number {
  return Math.max(0, Math.min(max, Math.round(value)));
}

// ------------------------------------------------------------------ messages

/** `file_id`: what this file is, and which device wrote it. */
const FILE_ID: Layout = [
  { num: 0, type: BASE_ENUM }, // type: activity
  { num: 1, type: BASE_UINT16 }, // manufacturer
  { num: 2, type: BASE_UINT16 }, // product
  { num: 3, type: BASE_UINT32Z }, // serial number
  { num: 4, type: BASE_UINT32 }, // time created
];

/** `record`: one tracked point, with the heart rate, watts and cadence of that moment. */
const RECORD: Layout = [
  { num: 253, type: BASE_UINT32 }, // timestamp
  { num: 0, type: BASE_SINT32 }, // latitude, semicircles
  { num: 1, type: BASE_SINT32 }, // longitude, semicircles
  { num: 2, type: BASE_UINT16 }, // altitude, fifths of a metre offset by 500 m
  { num: 5, type: BASE_UINT32 }, // distance, centimetres
  { num: 3, type: BASE_UINT8 }, // heart rate, bpm
  { num: 4, type: BASE_UINT8 }, // cadence, rpm
  { num: 7, type: BASE_UINT16 }, // power, watts
];

/** `lap`: one closed lap of the ride (the whole ride, or a training lap). */
const LAP: Layout = [
  { num: 253, type: BASE_UINT32 }, // timestamp
  { num: 0, type: BASE_ENUM }, // event
  { num: 1, type: BASE_ENUM }, // event type
  { num: 2, type: BASE_UINT32 }, // start time
  { num: 3, type: BASE_SINT32 }, // start latitude
  { num: 4, type: BASE_SINT32 }, // start longitude
  { num: 5, type: BASE_SINT32 }, // end latitude
  { num: 6, type: BASE_SINT32 }, // end longitude
  { num: 7, type: BASE_UINT32 }, // total elapsed time, ms
  { num: 8, type: BASE_UINT32 }, // total timer time, ms
  { num: 9, type: BASE_UINT32 }, // total distance, centimetres
  { num: 10, type: BASE_UINT32 }, // total cycles
  { num: 11, type: BASE_UINT16 }, // total calories
  { num: 13, type: BASE_UINT16 }, // average speed, mm/s
  { num: 14, type: BASE_UINT16 }, // maximum speed, mm/s
  { num: 15, type: BASE_UINT8 }, // average heart rate, bpm
  { num: 16, type: BASE_UINT8 }, // maximum heart rate, bpm
  { num: 17, type: BASE_UINT8 }, // average cadence
  { num: 18, type: BASE_UINT8 }, // maximum cadence
  { num: 19, type: BASE_UINT16 }, // average power
  { num: 20, type: BASE_UINT16 }, // maximum power
  { num: 21, type: BASE_UINT16 }, // total ascent, metres
  { num: 23, type: BASE_ENUM }, // intensity: active, resting, interval…
  { num: 24, type: BASE_ENUM }, // lap trigger
  { num: 25, type: BASE_ENUM }, // sport
];

/** `sport`: the sport, its sub-sport and the profile name Garmin names the ride by. */
const SPORT: Layout = [
  { num: 0, type: BASE_ENUM }, // sport
  { num: 1, type: BASE_ENUM }, // sub-sport
  { num: 3, type: BASE_STRING, size: 96 }, // name: activity title, with the place
];

/** `session`: the lap again, plus the sport and the sub-sport Garmin files it by. */
const SESSION: Layout = [
  { num: 253, type: BASE_UINT32 }, // timestamp
  { num: 0, type: BASE_ENUM }, // event
  { num: 1, type: BASE_ENUM }, // event type
  { num: 2, type: BASE_UINT32 }, // start time
  { num: 3, type: BASE_SINT32 }, // start latitude
  { num: 4, type: BASE_SINT32 }, // start longitude
  { num: 5, type: BASE_ENUM }, // sport
  { num: 6, type: BASE_ENUM }, // sub-sport
  { num: 7, type: BASE_UINT32 }, // total elapsed time, ms
  { num: 8, type: BASE_UINT32 }, // total timer time, ms
  { num: 9, type: BASE_UINT32 }, // total distance, centimetres
  { num: 10, type: BASE_UINT32 }, // total cycles
  { num: 11, type: BASE_UINT16 }, // total calories
  { num: 14, type: BASE_UINT16 }, // average speed, mm/s
  { num: 15, type: BASE_UINT16 }, // maximum speed, mm/s
  { num: 16, type: BASE_UINT8 }, // average heart rate, bpm
  { num: 17, type: BASE_UINT8 }, // maximum heart rate, bpm
  { num: 18, type: BASE_UINT8 }, // average cadence
  { num: 19, type: BASE_UINT8 }, // maximum cadence
  { num: 20, type: BASE_UINT16 }, // average power
  { num: 21, type: BASE_UINT16 }, // maximum power
  { num: 22, type: BASE_UINT16 }, // total ascent, metres
  { num: 25, type: BASE_UINT16 }, // first lap index
  { num: 26, type: BASE_UINT16 }, // number of laps
  { num: 110, type: BASE_STRING, size: 96 }, // sport profile name: activity title, with the place
];

/** `activity`: which sessions this file holds, and the local clock of the ride. */
const ACTIVITY: Layout = [
  { num: 253, type: BASE_UINT32 }, // timestamp
  { num: 0, type: BASE_UINT32 }, // total timer time, ms
  { num: 1, type: BASE_UINT16 }, // number of sessions
  { num: 2, type: BASE_ENUM }, // activity
  { num: 3, type: BASE_ENUM }, // event
  { num: 4, type: BASE_ENUM }, // event type
  { num: 5, type: BASE_UINT32 }, // local timestamp
];

/**
 * The ride as a FIT activity: one lap per training interval or workout block
 * (or one lap for the whole ride), one session, the sub-sport
 * `virtual_activity`, and a record every few metres with its watts and cadence.
 */
export function toFit(ride: FitRide): Uint8Array {
  const points = ride.points;
  const first = points.length > 0 ? points[0] : null;
  const last = points.length > 0 ? points[points.length - 1] : null;
  const startMs = first ? first.time : ride.start;
  const endMs = last ? Math.max(last.time, startMs + 1000) : startMs + Math.round(ride.duration * 1000);
  const elapsed = Math.max(1, Math.round((endMs - startMs) / 1000));
  const durationMs = Math.round(Math.max(ride.duration, elapsed) * 1000);
  // The ride as the instruments saw it, even when the track is shorter.
  const totalMetres = Math.max(ride.distance, 0);

  const data = new FitData();

  // --- file_id: this file is an activity --------------------------------
  data.define(0, 0, FILE_ID);
  data.write(0, [
    4, // type: activity
    255, // manufacturer: development, no vendor id needed
    0, // product
    0x00000001, // serial number
    setTimestamp(startMs), // time created
  ]);

  // --- record: one per tracked point ------------------------------------
  data.define(1, 20, RECORD);
  let ridden = 0;
  let previous: TrackPoint | null = null;
  for (const point of points) {
    // Distance at each point, measured on the ground the wheels covered.
    if (previous) ridden += haversine(previous, point);
    previous = point;
    const hr = point.heartRate;
    data.write(1, [
      setTimestamp(point.time),
      semicircles(point.lat),
      semicircles(point.lon),
      clampUint(altitudeFifths(point.ele), 0xffff),
      clampUint(ridden * 100, 0xfffffffe),
      // 0xff / 0xffff are FIT's « no value » for those two widths.
      hr === undefined || hr <= 0 ? 0xff : clampUint(hr, 0xfe),
      point.cadence === undefined ? 0xff : clampUint(point.cadence, 0xfe),
      point.power === undefined ? 0xffff : point.power,
    ]);
  }

  const startLat = first ? semicircles(first.lat) : 0;
  const startLon = first ? semicircles(first.lon) : 0;
  const endLat = last ? semicircles(last.lat) : startLat;
  const endLon = last ? semicircles(last.lon) : startLon;
  const avgSpeed = millimetresPerSecond(durationMs > 0 ? totalMetres / (durationMs / 1000) : 0);
  const maxSpeed = millimetresPerSecond(ride.maxSpeed);
  const ascent = clampUint(Math.max(ride.elevationGain, 0), 0xffff);
  const kcal = clampUint(calories(ride.avgPower, durationMs / 1000), 0xffff);
  const cycles = clampUint((ride.avgCadence * durationMs) / 1000 / 60, 0xfffffffe);
  const heart = heartRateStats(points);
  const avgHr = heart ? clampUint(heart.avg, 0xfe) : 0xff;
  const maxHr = heart ? clampUint(heart.max, 0xfe) : 0xff;
  const title = garminTitle(ride.place);

  const distance = clampUint(totalMetres * 100, 0xfffffffe);
  const trainingLaps = hasTrainingLaps(ride.laps) && ride.laps && ride.laps.length > 0 ? ride.laps : null;
  const lapCount = trainingLaps ? trainingLaps.length : 1;

  // --- laps --------------------------------------------------------------
  data.define(2, 19, LAP);
  if (trainingLaps) {
    // Manual intervals and workout blocks split the ride into consecutive
    // laps, each with its own time, distance, power, cadence and heart rate.
    const measured = measureLaps(points, trainingLaps);
    for (let i = 0; i < trainingLaps.length; i++) {
      const lap = trainingLaps[i];
      const figures = measured[i];
      const inside = points.filter(
        (point) => point.time >= figures.start && point.time <= figures.end,
      );
      const lapFirst = inside[0] ?? last ?? first;
      const lapLast = inside[inside.length - 1] ?? lapFirst;
      const lapMs = Math.max(1, Math.round(figures.end - figures.start));
      const lapSeconds = lapMs / 1000;
      const lapCycles = clampUint(((figures.avgCadence ?? 0) * lapSeconds) / 60, 0xfffffffe);
      const lapKcal = clampUint(calories(figures.avgPower ?? 0, lapSeconds), 0xffff);
      const lapAvgHr = figures.avgHeartRate === null ? 0xff : clampUint(figures.avgHeartRate, 0xfe);
      const lapMaxHr = figures.maxHeartRate === null ? 0xff : clampUint(figures.maxHeartRate, 0xfe);
      const lapAvgCadence = figures.avgCadence === null ? 0xff : clampUint(figures.avgCadence, 0xfe);
      const lapMaxCadence = figures.maxCadence === null ? 0xff : clampUint(figures.maxCadence, 0xfe);
      const lapAvgPower = figures.avgPower === null ? 0xffff : clampUint(figures.avgPower, 0xffff);
      const lapMaxPower = figures.maxPower === null ? 0xffff : clampUint(figures.maxPower, 0xffff);
      const intensity = lap.kind === 'interval' ? 5 : lap.kind === 'block' ? 0 : 1;
      data.write(2, [
        setTimestamp(figures.end),
        9, // event: lap
        1, // event type: stop, the lap is closed
        setTimestamp(figures.start),
        lapFirst ? semicircles(lapFirst.lat) : 0,
        lapFirst ? semicircles(lapFirst.lon) : 0,
        lapLast ? semicircles(lapLast.lat) : 0,
        lapLast ? semicircles(lapLast.lon) : 0,
        lapMs,
        lapMs,
        clampUint(figures.distance * 100, 0xfffffffe),
        lapCycles,
        lapKcal,
        clampUint(millimetresPerSecond(figures.avgSpeed), 0xffff),
        clampUint(millimetresPerSecond(figures.maxSpeed), 0xffff),
        lapAvgHr,
        lapMaxHr,
        lapAvgCadence,
        lapMaxCadence,
        lapAvgPower,
        lapMaxPower,
        clampUint(figures.elevationGain, 0xffff),
        intensity,
        0, // lap trigger: manual
        RECORD_SPORT_CYCLING,
      ]);
    }
  } else {
    data.write(2, [
      setTimestamp(endMs),
      9, // event: lap
      1, // event type: stop, the lap is closed
      setTimestamp(startMs),
      startLat,
      startLon,
      endLat,
      endLon,
      durationMs,
      durationMs,
      distance,
      cycles,
      kcal,
      clampUint(avgSpeed, 0xffff),
      clampUint(maxSpeed, 0xffff),
      avgHr,
      maxHr,
      clampUint(ride.avgCadence, 0xfe),
      clampUint(ride.maxCadence, 0xfe),
      clampUint(ride.avgPower, 0xffff),
      clampUint(ride.maxPower, 0xffff),
      ascent,
      0, // intensity: active
      0, // lap trigger: manual
      RECORD_SPORT_CYCLING,
    ]);
  }

  // --- session -----------------------------------------------------------
  data.define(3, 18, SESSION);
  data.write(3, [
    setTimestamp(endMs),
    8, // event: session
    1, // event type: stop, the session is closed
    setTimestamp(startMs),
    startLat,
    startLon,
    RECORD_SPORT_CYCLING,
    SUB_SPORT_VIRTUAL_ACTIVITY,
    durationMs,
    durationMs,
    distance,
    cycles,
    kcal,
    clampUint(avgSpeed, 0xffff),
    clampUint(maxSpeed, 0xffff),
    avgHr,
    maxHr,
    clampUint(ride.avgCadence, 0xfe),
    clampUint(ride.maxCadence, 0xfe),
    clampUint(ride.avgPower, 0xffff),
    clampUint(ride.maxPower, 0xffff),
    ascent,
    0, // first lap index
    lapCount, // number of laps
    title,
  ]);

  // --- activity ----------------------------------------------------------
  data.define(4, 34, ACTIVITY);
  data.write(4, [
    setTimestamp(endMs),
    durationMs,
    1, // one session
    0, // activity
    26, // event: activity
    1, // event type: stop
    // The same moment on the wall clock where the ride happened, so Garmin
    // shows the local hour instead of a UTC one.
    setTimestamp(endMs) - new Date(endMs).getTimezoneOffset() * 60,
  ]);

  // --- sport: the title Garmin shows for the ride -------------------------
  data.define(5, 12, SPORT);
  data.write(5, [RECORD_SPORT_CYCLING, SUB_SPORT_VIRTUAL_ACTIVITY, title]);

  // --- header, data, CRC ------------------------------------------------
  const headerSize = 14;
  const header = [
    headerSize,
    0x10, // protocol 1.0
    0x10,
    0x08, // profile 21.84, informational
    data.bytes.length & 0xff,
    (data.bytes.length >>> 8) & 0xff,
    (data.bytes.length >>> 16) & 0xff,
    (data.bytes.length >>> 24) & 0xff,
    0x2e,
    0x46,
    0x49,
    0x54, // .FIT
  ];
  const headerCrc = crc16(header);
  const all = [...header, headerCrc & 0xff, (headerCrc >>> 8) & 0xff, ...data.bytes];
  const crc = crc16(all);
  all.push(crc & 0xff, (crc >>> 8) & 0xff);
  return Uint8Array.from(all);
}

/** e.g. `EnRoueLibre sortie virtuelle — Le Poiré 2026-12-04 1030.fit`, in UTC like the track. */
export function fitFileName(time: number, place?: string | null): string {
  const stamp = new Date(time).toISOString();
  return fileNameSafe(
    `${garminTitle(place)} ${stamp.slice(0, 10)} ${stamp.slice(11, 16).replace(':', '')}.fit`,
  );
}
