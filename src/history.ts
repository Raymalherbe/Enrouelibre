// Finished rides kept on the phone: the summary the rider saw when leaving,
// with the track for the map and the Garmin downloads. The last twenty are
// kept, newest first; a new ride beyond that drops the oldest one.

import type { TrackPoint } from './gpx';
import { openModelDb } from './helmet';
import { readRideLaps, type RideLap } from './laps';
import type { SummaryStat, SummaryWorkout } from './ui';

/** Raw figures of the ride, needed again to write its GPX, TCX and FIT files. */
export interface RideHistoryMetrics {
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

export interface RideHistoryEntry {
  version: 1;
  id: string;
  stats: SummaryStat[];
  workout: SummaryWorkout | null;
  metrics: RideHistoryMetrics;
  track: TrackPoint[];
  /** Place of the ride (start), for the Garmin title; absent in older entries. */
  place?: string;
  /** Laps of the ride (intervals, workout blocks); absent in older entries. */
  laps?: RideLap[];
}

/** Object store of finished rides, in the shared database (see helmet.ts). */
const HISTORY_STORE = 'history';
/** Finished rides kept on the phone. */
const MAX_HISTORY = 20;
const METRIC_KEYS: ReadonlyArray<keyof RideHistoryMetrics> = [
  'start',
  'duration',
  'distance',
  'elevationGain',
  'avgPower',
  'maxPower',
  'avgCadence',
  'maxCadence',
  'maxSpeed',
];

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Accept a stored ride only when its key fields are readable. */
export function readHistoryEntry(value: unknown): RideHistoryEntry | null {
  if (!value || typeof value !== 'object') return null;
  const entry = value as Partial<RideHistoryEntry>;
  if (entry.version !== 1 || typeof entry.id !== 'string' || entry.id.length === 0) return null;
  if (!entry.metrics || typeof entry.metrics !== 'object') return null;
  if (METRIC_KEYS.some((key) => !finite(entry.metrics?.[key]))) return null;
  if (!Array.isArray(entry.stats) || !Array.isArray(entry.track)) return null;
  if (entry.place !== undefined && typeof entry.place !== 'string') return null;
  if (entry.laps !== undefined) {
    const laps = readRideLaps(entry.laps);
    if (laps === null) return null;
    entry.laps = laps;
  }
  return entry as RideHistoryEntry;
}

/** The finished rides kept on the device, newest first. */
export async function loadRideHistory(): Promise<RideHistoryEntry[]> {
  try {
    const db = await openModelDb();
    const rows = await new Promise<unknown[]>((resolve) => {
      const request = db.transaction(HISTORY_STORE, 'readonly').objectStore(HISTORY_STORE).getAll();
      request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result : []);
      request.onerror = () => resolve([]);
    });
    return rows
      .map(readHistoryEntry)
      .filter((entry): entry is RideHistoryEntry => entry !== null)
      .sort((a, b) => b.metrics.start - a.metrics.start)
      .slice(0, MAX_HISTORY);
  } catch {
    return [];
  }
}

/** Add a finished ride and keep only the newest `MAX_HISTORY` entries. */
export async function addRideHistory(entry: RideHistoryEntry): Promise<void> {
  try {
    const db = await openModelDb();
    await new Promise<void>((resolve) => {
      const transaction = db.transaction(HISTORY_STORE, 'readwrite');
      const store = transaction.objectStore(HISTORY_STORE);
      store.put(entry, entry.id);
      const request = store.getAll();
      request.onsuccess = () => {
        const older = (request.result as RideHistoryEntry[])
          .filter((item) => item && item.id !== entry.id && finite(item.metrics?.start))
          .sort((a, b) => b.metrics.start - a.metrics.start);
        // The new ride takes one of the twenty places: keep the rest below it.
        for (const old of older.slice(MAX_HISTORY - 1)) store.delete(old.id);
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
    });
  } catch {
    // History is a comfort: storage trouble must not stop the ride exit.
  }
}

/** Remove one finished ride from the device. */
export async function removeRideHistory(id: string): Promise<void> {
  try {
    const db = await openModelDb();
    await new Promise<void>((resolve) => {
      const transaction = db.transaction(HISTORY_STORE, 'readwrite');
      transaction.objectStore(HISTORY_STORE).delete(id);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
    });
  } catch {
    // History is a comfort: storage trouble must not stop the start screen.
  }
}

/** Remove every finished ride from the device. */
export async function clearRideHistory(): Promise<void> {
  try {
    const db = await openModelDb();
    await new Promise<void>((resolve) => {
      const transaction = db.transaction(HISTORY_STORE, 'readwrite');
      transaction.objectStore(HISTORY_STORE).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
    });
  } catch {
    // History is a comfort: storage trouble must not stop the start screen.
  }
}
