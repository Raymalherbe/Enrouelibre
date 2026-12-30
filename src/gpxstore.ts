// Saved GPX routes live in IndexedDB, in the same database as the helmet and
// the jerseys. They used to sit in localStorage, which filled up after a few
// long traces: the next imports then vanished on the next reload. The old
// localStorage store is migrated once, then removed.

import { openModelDb } from './helmet';
import {
  GpxSavedPoint,
  MAX_SAVED_TRACKS,
  MAX_STORED_POINTS,
  SavedGpxTrack,
} from './gpxelev';

/** Object store of the routes in the shared database (see helmet.ts). */
export const GPX_STORE = 'gpxroutes';
const KEY = 'routes';
/** Older versions kept the altitude tracks here in the browser's localStorage. */
const LEGACY_KEY = 'enrouelibre.gpxalt.v1';
const MIN_ELE = -500;
const MAX_ELE = 9000;

function validEle(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' && Number.isFinite(value) && value >= MIN_ELE && value <= MAX_ELE)
  );
}

function validPoint(value: unknown): value is GpxSavedPoint {
  return (
    Array.isArray(value) &&
    value.length >= 3 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    Math.abs(value[0]) <= 180 &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1]) &&
    Math.abs(value[1]) <= 90 &&
    validEle(value[2])
  );
}

function validTrack(value: unknown): value is SavedGpxTrack {
  if (!value || typeof value !== 'object') return false;
  const track = value as { name?: unknown; points?: unknown };
  if (typeof track.name !== 'string' || !Array.isArray(track.points)) return false;
  if (track.points.length < 2) return false;
  return track.points.every(validPoint);
}

/** Keep only the readable tracks, thin the longest, keep the newest. */
export function normalizeGpxTracks(value: unknown): SavedGpxTrack[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(validTrack)
    .map((track) => ({
      name: track.name,
      points: track.points
        .slice(0, MAX_STORED_POINTS)
        .map((point) => [point[0], point[1], point[2]] as GpxSavedPoint),
    }))
    .slice(-MAX_SAVED_TRACKS);
}

async function readDb(): Promise<SavedGpxTrack[] | null> {
  try {
    const db = await openModelDb();
    return await new Promise<SavedGpxTrack[] | null>((resolve) => {
      const request = db.transaction(GPX_STORE, 'readonly').objectStore(GPX_STORE).get(KEY);
      request.onsuccess = () => resolve(normalizeGpxTracks(request.result ?? []));
      request.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function writeDb(tracks: readonly SavedGpxTrack[]): Promise<boolean> {
  try {
    const db = await openModelDb();
    return await new Promise<boolean>((resolve) => {
      const transaction = db.transaction(GPX_STORE, 'readwrite');
      const store = transaction.objectStore(GPX_STORE);
      if (tracks.length === 0) store.delete(KEY);
      else store.put(tracks, KEY);
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => resolve(false);
      transaction.onabort = () => resolve(false);
    });
  } catch {
    return false;
  }
}

function readLegacy(): SavedGpxTrack[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return [];
    return normalizeGpxTracks(JSON.parse(raw));
  } catch {
    return [];
  }
}

function writeLegacy(tracks: readonly SavedGpxTrack[]): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    if (tracks.length === 0) localStorage.removeItem(LEGACY_KEY);
    else localStorage.setItem(LEGACY_KEY, JSON.stringify(tracks));
    return true;
  } catch {
    return false;
  }
}

function clearLegacy(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(LEGACY_KEY);
  } catch {
    /* rien à retirer */
  }
}

/**
 * Routes kept on the phone, oldest first. Falls back to the old localStorage
 * store when IndexedDB is refused (private mode).
 */
export async function loadSavedGpxTracks(): Promise<SavedGpxTrack[]> {
  const stored = await readDb();
  if (stored === null) return readLegacy();
  if (stored.length > 0) {
    // Everything is now in the database: the old copy only takes room.
    clearLegacy();
    return stored;
  }
  const legacy = readLegacy();
  if (legacy.length === 0) return stored;
  if (await writeDb(legacy)) clearLegacy();
  return legacy;
}

/** Save the list; true when the phone kept it. */
export async function saveGpxTracks(tracks: readonly SavedGpxTrack[]): Promise<boolean> {
  if (await writeDb(tracks)) {
    clearLegacy();
    return true;
  }
  return writeLegacy(tracks);
}
