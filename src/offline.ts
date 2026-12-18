// On-device caches for the ride data: OSM tiles (roads, buildings, areas…)
// and DEM height tiles. Kept in IndexedDB so a known place starts again without
// downloading anything, and a ride can begin without network. The app shell
// itself is cached by the service worker (`public/sw.js`).

import type { WorldData } from './osm';

export interface TileStorage {
  get(key: string): Promise<WorldData | null>;
  put(key: string, data: WorldData): Promise<void>;
}

export interface DemStorage {
  get(key: string): Promise<Float32Array | null>;
  put(key: string, data: Float32Array): Promise<void>;
}

const DB_NAME = 'enrouelibre-offline';
const DB_VERSION = 1;
const OSM = 'osm';
const OSM_USED = 'osm-used';
const DEM = 'dem';
const DEM_USED = 'dem-used';

/** OSM tiles kept on the device (the oldest used ones are dropped first). */
export const MAX_CACHED_OSM = 160;
/** DEM tiles kept on the device: about 50 MB (256 × 256 heights, 4 bytes each). */
export const MAX_CACHED_DEM = 200;

let dbPromise: Promise<IDBDatabase> | null = null;
let clock = Date.now();
let writes: Promise<unknown> = Promise.resolve();

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('stockage local indisponible'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of [OSM, OSM_USED, DEM, DEM_USED]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB indisponible'));
  });
  dbPromise = opening;
  // A failed open is retried on the next call instead of staying broken.
  opening.catch(() => {
    if (dbPromise === opening) dbPromise = null;
  });
  return opening;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('lecture impossible'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('écriture impossible'));
    tx.onabort = () => reject(tx.error ?? new Error('écriture annulée'));
  });
}

async function read<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openDb();
  const tx = db.transaction(storeName, 'readonly');
  const value = await request(tx.objectStore(storeName).get(key));
  return (value as T | undefined) ?? null;
}

/** Refresh the last-used stamp so pruning drops the oldest tile of the map. */
async function touch(usedStore: string, key: string): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(usedStore, 'readwrite');
    tx.objectStore(usedStore).put(++clock, key);
    await done(tx);
  } catch {
    /* l'ordre d'utilisation n'est qu'une préférence */
  }
}

/** Writes run one after another, so a prune never races a concurrent put. */
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const next = writes.then(job, job);
  writes = next.catch(() => {});
  return next;
}

/** Keys to drop when a store keeps more than `max` entries: oldest used first. */
export function oldestKeys(
  keys: ArrayLike<unknown>,
  used: ArrayLike<unknown>,
  max: number,
): string[] {
  if (keys.length <= max) return [];
  const entries = Array.from(keys, (key, index) => ({
    key: String(key),
    used: typeof used[index] === 'number' ? (used[index] as number) : 0,
  }));
  entries.sort((a, b) => a.used - b.used);
  return entries.slice(0, entries.length - max).map((entry) => entry.key);
}

async function prune(
  db: IDBDatabase,
  dataStore: string,
  usedStore: string,
  max: number,
): Promise<void> {
  // Both requests are created in the same transaction, before any await: an
  // IndexedDB transaction closes as soon as it has no pending request.
  const reader = db.transaction(usedStore, 'readonly').objectStore(usedStore);
  const [keys, used] = await Promise.all([
    request(reader.getAllKeys()),
    request(reader.getAll()),
  ]);
  const drop = oldestKeys(keys, used, max);
  if (drop.length === 0) return;
  const tx = db.transaction([dataStore, usedStore], 'readwrite');
  for (const key of drop) {
    tx.objectStore(dataStore).delete(key);
    tx.objectStore(usedStore).delete(key);
  }
  await done(tx);
}

async function write<T>(
  dataStore: string,
  usedStore: string,
  key: string,
  value: T,
  max: number,
): Promise<void> {
  await enqueue(async () => {
    const db = await openDb();
    const tx = db.transaction([dataStore, usedStore], 'readwrite');
    tx.objectStore(dataStore).put(value, key);
    tx.objectStore(usedStore).put(++clock, key);
    await done(tx);
    await prune(db, dataStore, usedStore, max);
  });
}

/** OSM tiles kept on the device; every failure leaves the ride to the network. */
export const defaultTileStorage: TileStorage = {
  async get(key) {
    try {
      const data = await read<WorldData>(OSM, key);
      if (!data || !Array.isArray(data.roads)) return null;
      void touch(OSM_USED, key);
      return data;
    } catch {
      return null;
    }
  },
  async put(key, data) {
    try {
      await write(OSM, OSM_USED, key, data, MAX_CACHED_OSM);
    } catch {
      /* stockage plein ou navigation privée : le cache mémoire suffit */
    }
  },
};

/** DEM height tiles kept on the device, as raw 256 × 256 float arrays. */
export const defaultDemStorage: DemStorage = {
  async get(key) {
    try {
      const stored = await read<ArrayBuffer | Float32Array>(DEM, key);
      if (!stored) return null;
      void touch(DEM_USED, key);
      return stored instanceof ArrayBuffer ? new Float32Array(stored) : stored;
    } catch {
      return null;
    }
  },
  async put(key, data) {
    try {
      const copy = data.slice();
      await write(DEM, DEM_USED, key, copy.buffer, MAX_CACHED_DEM);
    } catch {
      /* stockage plein ou navigation privée : le cache mémoire suffit */
    }
  },
};
