// The ride in progress is kept on the phone, in IndexedDB, so an interrupted
// ride can be resumed: after a quit, or when Android Chrome closes the tab in
// the background. The record holds the rider's position and heading, the
// physics state, the trace already covered, the session and the guidance.

import type { GpxRoute, TrackPoint } from './gpx';
import { openModelDb } from './helmet';
import type { RideInterval } from './laps';
import type { RidePhysicsSnapshot } from './physics';
import type { Workout } from './workout';

/** One block of the session as it was ridden, for the summary. */
export interface SavedBlockLog {
  duration: number;
  power: number | null;
  powerEnd: number | null;
  done: number;
  watts: number;
  /** Wall-clock start and end of the block, for its lap on Garmin. */
  start?: number;
  end?: number;
}

/** State of the intervals.icu session of the ride. */
export interface SavedRideWorkout {
  /** The session being ridden, or null when none is running (or it ended). */
  workout: Workout | null;
  index: number;
  remaining: number;
  log: SavedBlockLog[];
  name: string | null;
  duration: number;
  blocks: number;
  pending: Workout | null;
}

/** A ride left in the middle, ready to continue. */
export interface SavedRide {
  version: 1;
  savedAt: number;
  /** Rider position on the map. */
  lon: number;
  lat: number;
  /** Heading in degrees, to leave in the same direction. */
  bearing: number;
  /** Loaded radius around the rider. */
  radius: number;
  physics: RidePhysicsSnapshot;
  track: TrackPoint[];
  workout: SavedRideWorkout;
  destination: { lon: number; lat: number; label: string } | null;
  route: GpxRoute | null;
  /** Place of the ride (start), for the Garmin title; absent in older records. */
  place?: string;
  /** Manual intervals triggered with the lap button, kept to resume the ride. */
  laps?: { intervals: RideInterval[]; openStart: number | null };
}

/** Object store of the ride in the shared database (see helmet.ts). */
export const RIDE_STORE = 'ride';
const KEY = 'current';

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Accept a stored record only when its key fields are readable. */
export function readStoredRide(value: unknown): SavedRide | null {
  if (!value || typeof value !== 'object') return null;
  const ride = value as Partial<SavedRide>;
  if (ride.version !== 1) return null;
  if (!finite(ride.lon) || !finite(ride.lat) || Math.abs(ride.lon) > 180 || Math.abs(ride.lat) > 90) {
    return null;
  }
  if (!finite(ride.bearing) || !finite(ride.radius) || ride.radius <= 0) return null;
  if (!ride.physics || typeof ride.physics !== 'object') return null;
  if (!Array.isArray(ride.track)) return null;
  if (!ride.workout || typeof ride.workout !== 'object') return null;
  if (ride.laps !== undefined) {
    const laps = ride.laps as Partial<SavedRide['laps']> | null;
    if (!laps || typeof laps !== 'object' || !Array.isArray(laps.intervals)) return null;
    if (laps.openStart !== null && !finite(laps.openStart)) return null;
    const valid = laps.intervals.every(
      (item) =>
        !!item &&
        typeof item === 'object' &&
        finite(item.start) &&
        finite(item.end) &&
        item.end > item.start,
    );
    if (!valid) return null;
  }
  return ride as SavedRide;
}

export async function readSavedRide(): Promise<SavedRide | null> {
  try {
    const db = await openModelDb();
    return await new Promise<SavedRide | null>((resolve) => {
      const request = db.transaction(RIDE_STORE, 'readonly').objectStore(RIDE_STORE).get(KEY);
      request.onsuccess = () => resolve(readStoredRide(request.result));
      request.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function writeSavedRide(ride: SavedRide): Promise<boolean> {
  try {
    const db = await openModelDb();
    return await new Promise<boolean>((resolve) => {
      const transaction = db.transaction(RIDE_STORE, 'readwrite');
      transaction.objectStore(RIDE_STORE).put(ride, KEY);
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => resolve(false);
      transaction.onabort = () => resolve(false);
    });
  } catch {
    return false;
  }
}

export async function clearSavedRide(): Promise<void> {
  try {
    const db = await openModelDb();
    await new Promise<void>((resolve) => {
      const transaction = db.transaction(RIDE_STORE, 'readwrite');
      transaction.objectStore(RIDE_STORE).delete(KEY);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
    });
  } catch {
    /* storage refused: nothing to clear */
  }
}
