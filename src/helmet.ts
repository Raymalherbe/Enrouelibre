// A helmet or a pair of glasses downloaded by the rider: the file is kept on the
// phone (IndexedDB, not localStorage, which is far too small for a mesh) and
// read with three's glTF loader. Nothing leaves the device, and the model is
// scaled onto the avatar by `Cyclist.setCustomHelmet` / `setCustomGlasses`.

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

export interface HelmetRecord {
  name: string;
  /** glTF binary (.glb), or the JSON text of a .gltf with embedded buffers. */
  data: ArrayBuffer | string;
  /** Half a turn when the model faces the other way (+Z instead of -Z). */
  yaw: number;
  /** A photo (JPG/PNG) hung in front of the eyes, instead of a glTF model. */
  kind?: 'model' | 'image';
  /** Mime of that photo, when `kind` is 'image'. */
  mime?: string;
}

const DB_NAME = 'enrouelibre';
const STORE = 'helmet';
const GLASSES_STORE = 'glasses';
const KEY = 'model';
/** Version 2 added the jersey store, in `src/jersey.ts`; 3 the glasses;
 * 4 the saved GPX routes, in `src/gpxstore.ts`; 5 the interrupted ride, in
 * `src/ridestore.ts`; 6 the finished rides, in `src/history.ts`. */
const DB_VERSION = 6;

/** The models and routes kept on the phone (helmet, jersey, glasses, GPX), in one database. */
export function openModelDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('stockage local indisponible'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      if (!db.objectStoreNames.contains('jersey')) db.createObjectStore('jersey');
      if (!db.objectStoreNames.contains(GLASSES_STORE)) db.createObjectStore(GLASSES_STORE);
      if (!db.objectStoreNames.contains('gpxroutes')) db.createObjectStore('gpxroutes');
      if (!db.objectStoreNames.contains('ride')) db.createObjectStore('ride');
      if (!db.objectStoreNames.contains('history')) db.createObjectStore('history');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB indisponible'));
  });
}

async function readModel(store: string): Promise<HelmetRecord | null> {
  try {
    const db = await openModelDb();
    return await new Promise((resolve) => {
      const request = db.transaction(store, 'readonly').objectStore(store).get(KEY);
      request.onsuccess = () => resolve((request.result as HelmetRecord | undefined) ?? null);
      request.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function writeModel(store: string, record: HelmetRecord): Promise<void> {
  const db = await openModelDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(store, 'readwrite');
    transaction.objectStore(store).put(record, KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('écriture impossible'));
  });
}

async function deleteModel(store: string): Promise<void> {
  try {
    const db = await openModelDb();
    await new Promise<void>((resolve) => {
      const transaction = db.transaction(store, 'readwrite');
      transaction.objectStore(store).delete(KEY);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
    });
  } catch {
    /* rien à effacer */
  }
}

export const loadHelmetModel = (): Promise<HelmetRecord | null> => readModel(STORE);
export const saveHelmetModel = (record: HelmetRecord): Promise<void> =>
  writeModel(STORE, record);
export const clearHelmetModel = (): Promise<void> => deleteModel(STORE);

export const loadGlassesModel = (): Promise<HelmetRecord | null> => readModel(GLASSES_STORE);
export const saveGlassesModel = (record: HelmetRecord): Promise<void> =>
  writeModel(GLASSES_STORE, record);
export const clearGlassesModel = (): Promise<void> => deleteModel(GLASSES_STORE);

/** A record that holds a photo rather than a glTF model. */
export function isPictureRecord(record: HelmetRecord): boolean {
  return record.kind === 'image' && typeof record.data !== 'string';
}

/**
 * Parse the file into a scene graph. A refused file throws: the caller tells
 * the rider instead of silently keeping the built-in helmet.
 */
export async function parseModel(record: HelmetRecord): Promise<THREE.Object3D> {
  const loader = new GLTFLoader();
  const gltf = await loader.parseAsync(record.data, '');
  const root: THREE.Object3D = gltf.scene;
  root.rotation.y = record.yaw ? Math.PI : 0;
  root.traverse((object) => {
    if (object instanceof THREE.Mesh) object.castShadow = true;
  });
  return root;
}

/** The helmet import reads any glTF model through the same loader. */
export const parseHelmet = parseModel;
