// Ride export for Garmin: a FIT file (Flexible and Interoperable Data Transfer),
// the format Garmin Connect reads natively. The TCX can only say Running,
// Biking or Other, so a ride exported that way becomes a plain « Vélo ». A FIT
// carries a sub-sport: the ride is declared `virtual_activity` (58), and Garmin
// files it under « Vélo virtuel » on its own.
//
// Written by hand like the TCX — the whole format used here is the file header,
// one definition and one data message per message type, and a CRC. No
// dependency, and a ride stays small enough to send from a phone.

import { TrackPoint } from './gpx';
import { haversine } from './geo';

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

interface Field {
  num: number;
  type: number;
  value: number;
}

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
  define(local: number, global: number, fields: readonly Field[]): void {
    this.bytes.push(0x40 | local, 0, 0);
    this.u16(global);
    this.bytes.push(fields.length);
    for (const field of fields) this.bytes.push(field.num, sizeOf(field.type), field.type);
  }

  /** A data message, in the field order of its definition. */
  write(local: number, fields: readonly Field[]): void {
    this.bytes.push(local);
    for (const field of fields) {
      const value = Math.round(field.value);
      switch (sizeOf(field.type)) {
        case 1:
          this.bytes.push(value & 0xff);
          break;
        case 2:
          this.u16(value & 0xffff);
          break;
        default:
          this.u32(value);
      }
    }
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

/**
 * The whole ride as a FIT activity: one lap, one session, the sub-sport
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
  data.define(0, 0, [
    { num: 0, type: BASE_ENUM, value: 0 },
    { num: 1, type: BASE_UINT16, value: 0 },
    { num: 2, type: BASE_UINT16, value: 0 },
    { num: 3, type: BASE_UINT32Z, value: 0 },
    { num: 4, type: BASE_UINT32, value: 0 },
  ]);
  data.write(0, [
    { num: 0, type: BASE_ENUM, value: 4 }, // activity
    { num: 1, type: BASE_UINT16, value: 255 }, // development: no vendor id needed
    { num: 2, type: BASE_UINT16, value: 0 },
    { num: 3, type: BASE_UINT32Z, value: 0x00000001 },
    { num: 4, type: BASE_UINT32, value: setTimestamp(startMs) },
  ]);

  // --- record: one per tracked point ------------------------------------
  data.define(1, 20, [
    { num: 253, type: BASE_UINT32, value: 0 },
    { num: 0, type: BASE_SINT32, value: 0 },
    { num: 1, type: BASE_SINT32, value: 0 },
    { num: 2, type: BASE_UINT16, value: 0 },
    { num: 5, type: BASE_UINT32, value: 0 },
    { num: 4, type: BASE_UINT8, value: 0 },
    { num: 7, type: BASE_UINT16, value: 0 },
  ]);
  let ridden = 0;
  let previous: TrackPoint | null = null;
  for (const point of points) {
    // Distance at each point, measured on the ground the wheels covered.
    if (previous) ridden += haversine(previous, point);
    previous = point;
    data.write(1, [
      { num: 253, type: BASE_UINT32, value: setTimestamp(point.time) },
      { num: 0, type: BASE_SINT32, value: semicircles(point.lat) },
      { num: 1, type: BASE_SINT32, value: semicircles(point.lon) },
      { num: 2, type: BASE_UINT16, value: clampUint(altitudeFifths(point.ele), 0xffff) },
      { num: 5, type: BASE_UINT32, value: clampUint(ridden * 100, 0xfffffffe) },
      // 0xff / 0xffff are FIT's « no value » for those two widths.
      { num: 4, type: BASE_UINT8, value: point.cadence === undefined ? 0xff : point.cadence },
      { num: 7, type: BASE_UINT16, value: point.power === undefined ? 0xffff : point.power },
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

  // --- lap ---------------------------------------------------------------
  const lapFields = (): Field[] => [
    { num: 253, type: BASE_UINT32, value: setTimestamp(endMs) },
    { num: 0, type: BASE_ENUM, value: 9 }, // lap
    { num: 1, type: BASE_ENUM, value: 1 }, // stop: the lap is closed
    { num: 2, type: BASE_UINT32, value: setTimestamp(startMs) },
    { num: 3, type: BASE_SINT32, value: startLat },
    { num: 4, type: BASE_SINT32, value: startLon },
    { num: 5, type: BASE_SINT32, value: endLat },
    { num: 6, type: BASE_SINT32, value: endLon },
    { num: 7, type: BASE_UINT32, value: durationMs },
    { num: 8, type: BASE_UINT32, value: durationMs },
    { num: 9, type: BASE_UINT32, value: clampUint(totalMetres * 100, 0xfffffffe) },
    { num: 10, type: BASE_UINT32, value: cycles },
    { num: 11, type: BASE_UINT16, value: kcal },
    { num: 13, type: BASE_UINT16, value: clampUint(avgSpeed, 0xffff) },
    { num: 14, type: BASE_UINT16, value: clampUint(maxSpeed, 0xffff) },
    { num: 17, type: BASE_UINT8, value: clampUint(ride.avgCadence, 0xff) },
    { num: 18, type: BASE_UINT8, value: clampUint(ride.maxCadence, 0xff) },
    { num: 19, type: BASE_UINT16, value: clampUint(ride.avgPower, 0xffff) },
    { num: 20, type: BASE_UINT16, value: clampUint(ride.maxPower, 0xffff) },
    { num: 21, type: BASE_UINT16, value: ascent },
    { num: 24, type: BASE_ENUM, value: 0 }, // lap trigger: manual
    { num: 25, type: BASE_ENUM, value: RECORD_SPORT_CYCLING },
  ];
  data.define(2, 19, lapFields());
  data.write(2, lapFields());

  // --- session -----------------------------------------------------------
  const sessionFields = (): Field[] => [
    { num: 253, type: BASE_UINT32, value: setTimestamp(endMs) },
    { num: 0, type: BASE_ENUM, value: 8 }, // session
    { num: 1, type: BASE_ENUM, value: 1 }, // stop: the session is closed
    { num: 2, type: BASE_UINT32, value: setTimestamp(startMs) },
    { num: 3, type: BASE_SINT32, value: startLat },
    { num: 4, type: BASE_SINT32, value: startLon },
    { num: 5, type: BASE_ENUM, value: RECORD_SPORT_CYCLING },
    { num: 6, type: BASE_ENUM, value: SUB_SPORT_VIRTUAL_ACTIVITY },
    { num: 7, type: BASE_UINT32, value: durationMs },
    { num: 8, type: BASE_UINT32, value: durationMs },
    { num: 9, type: BASE_UINT32, value: clampUint(totalMetres * 100, 0xfffffffe) },
    { num: 10, type: BASE_UINT32, value: cycles },
    { num: 11, type: BASE_UINT16, value: kcal },
    { num: 14, type: BASE_UINT16, value: clampUint(avgSpeed, 0xffff) },
    { num: 15, type: BASE_UINT16, value: clampUint(maxSpeed, 0xffff) },
    { num: 18, type: BASE_UINT8, value: clampUint(ride.avgCadence, 0xff) },
    { num: 19, type: BASE_UINT8, value: clampUint(ride.maxCadence, 0xff) },
    { num: 20, type: BASE_UINT16, value: clampUint(ride.avgPower, 0xffff) },
    { num: 21, type: BASE_UINT16, value: clampUint(ride.maxPower, 0xffff) },
    { num: 22, type: BASE_UINT16, value: ascent },
    { num: 25, type: BASE_UINT16, value: 0 }, // first lap index
    { num: 26, type: BASE_UINT16, value: 1 }, // one lap
  ];
  data.define(3, 18, sessionFields());
  data.write(3, sessionFields());

  // --- activity ----------------------------------------------------------
  const activityFields = (): Field[] => [
    { num: 253, type: BASE_UINT32, value: setTimestamp(endMs) },
    { num: 0, type: BASE_UINT32, value: durationMs },
    { num: 1, type: BASE_UINT16, value: 1 },
    { num: 2, type: BASE_ENUM, value: 0 }, // manual
    { num: 3, type: BASE_ENUM, value: 26 }, // activity
    { num: 4, type: BASE_ENUM, value: 1 }, // stop
    // The same moment on the wall clock where the ride happened, so Garmin
    // shows the local hour instead of a UTC one.
    {
      num: 5,
      type: BASE_UINT32,
      value: setTimestamp(endMs) - new Date(endMs).getTimezoneOffset() * 60,
    },
  ];
  data.define(4, 34, activityFields());
  data.write(4, activityFields());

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

/** e.g. `en-roue-libre-2026-12-04-1030.fit`, in UTC like the track. */
export function fitFileName(time: number): string {
  const stamp = new Date(time).toISOString();
  return `en-roue-libre-${stamp.slice(0, 10)}-${stamp.slice(11, 16).replace(':', '')}.fit`;
}
