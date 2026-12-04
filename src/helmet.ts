// A helmet downloaded by the rider: the file is kept on the phone (IndexedDB,
// not localStorage, which is far too small for a mesh) and read with three's
// glTF loader. Nothing leaves the device, and the model is scaled onto the
// avatar's head by `Cyclist.setCustomHelmet`.

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

export interface HelmetRecord {
  name: string;
  /** glTF binary (.glb), or the JSON text of a .gltf with embedded buffers. */
  data: ArrayBuffer | string;
  /** Half a turn when the model faces the other way (+Z instead of -Z). */
  yaw: number;
}

const DB_NAME = 'enrouelibre';
const STORE = 'helmet';
const KEY = 'model';
/** Version 2 added the jersey store, in `src/jersey.ts`. */
const DB_VERSION = 2;

/** The models kept on the phone (helmet, jersey), in one database. */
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
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB indisponible'));
  });
}

export async function loadHelmetModel(): Promise<HelmetRecord | null> {
  try {
    const db = await openModelDb();
    return await new Promise((resolve) => {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(KEY);
      request.onsuccess = () => resolve((request.result as HelmetRecord | undefined) ?? null);
      request.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveHelmetModel(record: HelmetRecord): Promise<void> {
  const db = await openModelDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    transaction.objectStore(STORE).put(record, KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('écriture impossible'));
  });
}

export async function clearHelmetModel(): Promise<void> {
  try {
    const db = await openModelDb();
    await new Promise<void>((resolve) => {
      const transaction = db.transaction(STORE, 'readwrite');
      transaction.objectStore(STORE).delete(KEY);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
    });
  } catch {
    /* rien à effacer */
  }
}

/**
 * Parse the file into a scene graph. A refused file throws: the caller tells
 * the rider instead of silently keeping the built-in helmet.
 */
export async function parseHelmet(record: HelmetRecord): Promise<THREE.Object3D> {
  const loader = new GLTFLoader();
  const gltf = await loader.parseAsync(record.data, '');
  const root: THREE.Object3D = gltf.scene;
  root.rotation.y = record.yaw ? Math.PI : 0;
  root.traverse((object) => {
    if (object instanceof THREE.Mesh) object.castShadow = true;
  });
  return root;
}
