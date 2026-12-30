// A jersey downloaded by the rider: a front picture and a back picture, kept
// on the phone (IndexedDB, like the helmet) and painted on the 3D torso.
//
// Downloads rarely come as a clean panel: the picture is a garment lying on a
// table with a background — often the grey checkerboard used to fake
// transparency. No cropping by hand: the background is read on the border of
// the picture and keyed out, and the jersey is framed automatically on what is
// left. A pattern board in the Personnalisation tab lays the cut-out on the
// three zones the app reads, and the picture is dragged and pinched on it; the
// two sliders say the same framing for a steady hand. Most pictures need none
// at all.

import * as THREE from 'three';
import { openModelDb } from './helmet';

export interface JerseyImage {
  name: string;
  /** The original file, so the framing can be changed later. */
  data: ArrayBuffer;
  mime: string;
}

export interface JerseyRecord {
  front: JerseyImage | null;
  back: JerseyImage | null;
  /** Read the background colours on the border of the picture and clear them. */
  cutBackground: boolean;
  /** 1 fits the cut-out jersey in its panel, more zooms in (up to 400 %). */
  zoom: number;
  /** Vertical offset of the picture, as a fraction of the panel height. */
  shift: number;
  /** Horizontal offset of the picture, as a fraction of the panel width. */
  shiftX: number;
}

export interface WardrobeItem extends JerseyRecord {
  id: string;
  name: string;
  /** When it came into the wardrobe; the rail keeps that order. */
  added: number;
}

/** Everything hanging in the dressing, and the kit currently worn. */
export interface WardrobeState {
  items: WardrobeItem[];
  activeId: string | null;
  /** The sock picture hung in the dressing, if any. */
  socks: JerseyImage | null;
}

/** Enough hangers to browse, small enough for a phone's storage. */
export const MAX_JERSEYS = 8;

const STORE = 'jersey';
/** The single jersey kept by the first version, read once and moved to the rail. */
const KEY = 'kit';
const WARDROBE_KEY = 'wardrobe';
/**
 * Pictures are shrunk before they are kept. The torso panel is 512 px and the
 * framing sliders top out at 400 %, so 1024 px on the long side still leaves
 * room to zoom into a small cut-out: a phone photo of 4000 px only costs
 * storage.
 */
const MAX_SIDE = 1024;
/** Under this, a picture is kept as it came, whatever its pixel size. */
const KEEP_BYTES = 320 * 1024;
/** How far a pixel may differ from a border colour, in percent. */
const TOLERANCE = 16;
/** How far the picture may be dragged off centre, as a fraction of the panel. */
export const SHIFT_LIMIT = 0.35;

function bounded(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function normalizeImage(raw: Partial<JerseyImage> | null | undefined): JerseyImage | null {
  if (!raw || !(raw.data instanceof ArrayBuffer) || raw.data.byteLength === 0) return null;
  return {
    name: typeof raw.name === 'string' && raw.name ? raw.name : 'maillot',
    data: raw.data,
    mime: typeof raw.mime === 'string' && raw.mime ? raw.mime : 'image/png',
  };
}

export function normalizeJersey(raw: Partial<JerseyRecord> | null | undefined): JerseyRecord | null {
  if (!raw) return null;
  // Records written by the first version kept the cropping per picture: they
  // open with the automatic framing instead of losing the jersey.
  const legacy = (raw.front ?? raw.back) as
    | { cutBackground?: boolean; zoom?: number; shift?: number }
    | null
    | undefined;
  const record: JerseyRecord = {
    front: normalizeImage(raw.front),
    back: normalizeImage(raw.back),
    cutBackground:
      typeof raw.cutBackground === 'boolean'
        ? raw.cutBackground
        : legacy?.cutBackground !== false,
    zoom: bounded(raw.zoom ?? legacy?.zoom, 1, 0.6, 4),
    shift: bounded(raw.shift ?? legacy?.shift, 0, -SHIFT_LIMIT, SHIFT_LIMIT),
    shiftX: bounded(raw.shiftX, 0, -SHIFT_LIMIT, SHIFT_LIMIT),
  };
  return record.front || record.back ? record : null;
}

export async function loadJerseyModel(): Promise<JerseyRecord | null> {
  try {
    const db = await openModelDb();
    return await new Promise((resolve) => {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(KEY);
      request.onsuccess = () => resolve(normalizeJersey(request.result as Partial<JerseyRecord>));
      request.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveJerseyModel(record: JerseyRecord): Promise<void> {
  const db = await openModelDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    transaction.objectStore(STORE).put(record, KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('écriture impossible'));
  });
}

// --- The dressing: several jerseys on hangers ------------------------------

function normalizeWardrobeItem(raw: unknown): WardrobeItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Partial<WardrobeItem>;
  const record = normalizeJersey(source);
  if (!record) return null;
  return {
    ...record,
    id:
      typeof source.id === 'string' && source.id
        ? source.id
        : `j${Math.random().toString(36).slice(2, 10)}`,
    name: typeof source.name === 'string' && source.name ? source.name : 'Maillot',
    added: bounded(source.added, 0, 0, Number.MAX_SAFE_INTEGER),
  };
}

function normalizeWardrobe(raw: unknown): WardrobeState | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Partial<WardrobeState>;
  if (!Array.isArray(source.items)) return null;
  const items = source.items
    .map(normalizeWardrobeItem)
    .filter((item): item is WardrobeItem => item !== null);
  const socks = normalizeImage(source.socks);
  const activeId =
    typeof source.activeId === 'string' && items.some((item) => item.id === source.activeId)
      ? source.activeId
      : null;
  return { items, activeId, socks };
}

/** The wardrobe kept on the phone, with the jersey of the first version moved over. */
export async function loadWardrobe(): Promise<WardrobeState> {
  try {
    const db = await openModelDb();
    const stored = await new Promise<unknown>((resolve) => {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(WARDROBE_KEY);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
    const state = normalizeWardrobe(stored);
    if (state) return state;
  } catch {
    return { items: [], activeId: null, socks: null };
  }

  const legacy = await loadJerseyModel();
  if (!legacy) return { items: [], activeId: null, socks: null };
  const item: WardrobeItem = {
    ...legacy,
    id: 'j-legacy',
    name: legacy.front?.name ?? legacy.back?.name ?? 'Maillot',
    added: Date.now(),
  };
  const state: WardrobeState = { items: [item], activeId: item.id, socks: null };
  void saveWardrobe(state);
  return state;
}

export async function saveWardrobe(state: WardrobeState): Promise<void> {
  const db = await openModelDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    transaction.objectStore(STORE).put(state, WARDROBE_KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('écriture impossible'));
  });
}

// --- Backup of the dressing in a file --------------------------------------

/** Marker and version of the backup file, so a foreign file is refused. */
const BACKUP_FORMAT = 'enrouelibre.dressing';
const BACKUP_VERSION = 1;

interface BackupImage {
  name: string;
  mime: string;
  /** The picture bytes, in base64, so the file stays plain JSON text. */
  data: string;
}

interface DressingBackup {
  format: string;
  version: number;
  items: Array<
    Omit<WardrobeItem, 'front' | 'back'> & { front: BackupImage | null; back: BackupImage | null }
  >;
  activeId: string | null;
  socks: BackupImage | null;
}

function toBase64(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): ArrayBuffer {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw new Error('image abîmée dans le fichier');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function backupImage(image: JerseyImage | null): BackupImage | null {
  return image ? { name: image.name, mime: image.mime, data: toBase64(image.data) } : null;
}

function restoreImage(raw: unknown): JerseyImage | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') throw new Error('image illisible dans le fichier');
  const source = raw as Partial<BackupImage>;
  if (typeof source.data !== 'string' || source.data.length === 0) {
    throw new Error('image vide dans le fichier');
  }
  return {
    name: typeof source.name === 'string' && source.name ? source.name : 'image',
    mime: typeof source.mime === 'string' && source.mime ? source.mime : 'image/png',
    data: fromBase64(source.data),
  };
}

type WardrobeBody = Omit<DressingBackup, 'format' | 'version'>;

function wardrobeBody(state: WardrobeState): WardrobeBody {
  return {
    items: state.items.map((item) => ({
      ...item,
      front: backupImage(item.front),
      back: backupImage(item.back),
    })),
    activeId: state.activeId,
    socks: backupImage(state.socks),
  };
}

function readWardrobeBody(raw: unknown): WardrobeState {
  if (!raw || typeof raw !== 'object') {
    throw new Error('ce fichier n’est pas un fichier de dressing');
  }
  const backup = raw as Partial<WardrobeBody>;
  if (!Array.isArray(backup.items)) {
    throw new Error('le fichier de dressing ne contient pas de maillots');
  }
  const items = backup.items.map((entry) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error('maillot illisible dans le fichier');
    }
    const source = entry as unknown as Record<string, unknown>;
    return { ...source, front: restoreImage(source.front), back: restoreImage(source.back) };
  });
  const state = normalizeWardrobe({
    items,
    activeId: backup.activeId,
    socks: restoreImage(backup.socks),
  } as unknown as Partial<WardrobeState>);
  if (!state) throw new Error('le fichier de dressing ne contient pas de maillots');
  return state;
}

/** The dressing inside the whole-app backup file. */
export function wardrobeToBackup(state: WardrobeState): unknown {
  return wardrobeBody(state);
}

/** Read the dressing section of a whole-app backup. */
export function wardrobeFromBackup(raw: unknown): WardrobeState {
  return readWardrobeBody(raw);
}

/** The whole dressing as JSON text: jerseys, framing, worn one and socks picture. */
export function exportWardrobe(state: WardrobeState): string {
  return JSON.stringify({ format: BACKUP_FORMAT, version: BACKUP_VERSION, ...wardrobeBody(state) });
}

/** Read a dressing backup back; a foreign or damaged file throws a French message. */
export function parseWardrobeBackup(text: string): WardrobeState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('ce fichier n’est pas un fichier de dressing');
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error('ce fichier n’est pas un fichier de dressing');
  }
  const backup = raw as Partial<DressingBackup>;
  if (backup.format !== BACKUP_FORMAT) {
    throw new Error('ce fichier n’est pas un fichier de dressing');
  }
  if (backup.version !== BACKUP_VERSION) {
    throw new Error('ce fichier de dressing n’est pas à la bonne version');
  }
  return readWardrobeBody(raw);
}

/** The kit worn, if the wardrobe still holds it. */
export function activeJersey(state: WardrobeState): WardrobeItem | null {
  return state.items.find((item) => item.id === state.activeId) ?? null;
}

/** A small cut-out of the jersey, to hang on a hanger in the dressing. */
export async function jerseyThumb(record: JerseyRecord, size = 256): Promise<string> {
  const image = record.front ?? record.back;
  if (!image) throw new Error('aucune image');
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2D indisponible');
  await paintPanel(ctx, image, 0, record, size);
  return canvas.toDataURL('image/png');
}

/**
 * Read a downloaded picture and keep it small. Eight kits on a phone make a
 * heavy database if each one keeps its original camera file: the picture is
 * scaled to what the texture can show and re-encoded, which turns a 4 MB photo
 * into a couple of hundred kilobytes. A picture already small enough, or one
 * the browser will not decode here, is kept untouched.
 */
export async function compactImage(file: File): Promise<JerseyImage> {
  const data = await file.arrayBuffer();
  if (data.byteLength === 0) throw new Error('fichier vide');
  const mime = file.type || 'image/png';
  const original: JerseyImage = { name: file.name, data, mime };
  try {
    const bitmap = await createImageBitmap(new Blob([data], { type: mime }));
    const longest = Math.max(bitmap.width, bitmap.height);
    if (longest <= MAX_SIDE && data.byteLength <= KEEP_BYTES) {
      bitmap.close();
      return original;
    }
    const scale = Math.min(1, MAX_SIDE / longest);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      return original;
    }
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    // WebP keeps transparency and is far smaller than PNG for a photo.
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/webp', 0.9),
    );
    if (!blob || blob.size >= data.byteLength) return original;
    return { name: file.name, data: await blob.arrayBuffer(), mime: blob.type };
  } catch {
    return original;
  }
}

// --- The sock picture ------------------------------------------------------

/** The unwrapped sock: its circumference is about 2,3 times its height. */
const SOCK_W = 512;
const SOCK_H = 224;

/**
 * The sock picture, wrapped around the sock. The cut-out fills the whole wrap
 * and is cropped in the middle, so the fabric keeps the picture's proportions
 * on the surface and no seam shows where the two edges meet.
 */
export async function sockTexture(
  image: JerseyImage,
  baseColour: string,
): Promise<THREE.CanvasTexture> {
  const canvas = document.createElement('canvas');
  canvas.width = SOCK_W;
  canvas.height = SOCK_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2D indisponible');
  ctx.fillStyle = baseColour;
  ctx.fillRect(0, 0, SOCK_W, SOCK_H);

  const bitmap = await decodeJersey(image);
  const panel = document.createElement('canvas');
  panel.width = SOCK_W;
  panel.height = SOCK_W;
  const paint = panel.getContext('2d');
  if (paint) {
    const scale = Math.min(SOCK_W / bitmap.width, SOCK_W / bitmap.height);
    const width = bitmap.width * scale;
    const height = bitmap.height * scale;
    paint.drawImage(bitmap, (SOCK_W - width) / 2, (SOCK_W - height) / 2, width, height);
    cutBorderColours(paint, SOCK_W, TOLERANCE);
    const box = alphaBox(paint, SOCK_W);
    // Cover, then keep the middle: the visible band keeps the picture's own
    // proportions on the fabric (the wrap is already stretched to the sock).
    const fit = Math.max(SOCK_W / box.w, SOCK_H / box.h);
    const sw = SOCK_W / fit;
    const sh = SOCK_H / fit;
    ctx.drawImage(
      panel,
      box.x + (box.w - sw) / 2,
      box.y + (box.h - sh) / 2,
      sw,
      sh,
      0,
      0,
      SOCK_W,
      SOCK_H,
    );
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

/** The sock picture as a cut-out, to hang in the dressing. */
export async function sockThumb(image: JerseyImage, size = 256): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2D indisponible');
  await paintPanel(
    ctx,
    image,
    0,
    { front: image, back: null, cutBackground: true, zoom: 1, shift: 0, shiftX: 0 },
    size,
  );
  return canvas.toDataURL('image/png');
}

export async function clearJerseyModel(): Promise<void> {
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

/** Decode the stored bytes. A refused picture throws: the rider is told. */
async function decodeJersey(image: JerseyImage): Promise<ImageBitmap> {
  return await createImageBitmap(new Blob([image.data], { type: image.mime }));
}

/**
 * A picture of a pair of glasses, cut out of its background: a photo is taken
 * from the front, so the pair is shown as the picture rather than rebuilt in
 * 3D, hung a few centimetres in front of the eyes (see `Cyclist.setCustomGlasses`).
 * The aspect of what is left tells how tall the panel is.
 */
export async function glassesPicture(
  image: JerseyImage,
): Promise<{ texture: THREE.CanvasTexture; aspect: number }> {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2D indisponible');
  const bitmap = await decodeJersey(image);
  const scale = Math.min(size / bitmap.width, size / bitmap.height);
  const width = bitmap.width * scale;
  const height = bitmap.height * scale;
  ctx.drawImage(bitmap, (size - width) / 2, (size - height) / 2, width, height);
  cutBorderColours(ctx, size, TOLERANCE, false);
  const box = alphaBox(ctx, size);
  const cropped = document.createElement('canvas');
  cropped.width = Math.max(2, Math.round(box.w));
  cropped.height = Math.max(2, Math.round(box.h));
  const paint = cropped.getContext('2d');
  if (!paint) throw new Error('canvas 2D indisponible');
  paint.drawImage(canvas, box.x, box.y, box.w, box.h, 0, 0, cropped.width, cropped.height);
  const texture = new THREE.CanvasTexture(cropped);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return { texture, aspect: cropped.width / cropped.height };
}

/**
 * The flat panel a glasses photo hangs on: one metre wide, as tall as the
 * picture, scaled onto the face by `Cyclist.setCustomGlasses`.
 */
export function glassesPanel(texture: THREE.Texture, aspect: number): THREE.Mesh {
  const geometry = new THREE.PlaneGeometry(1, 1 / Math.max(0.2, aspect));
  const material = new THREE.MeshStandardMaterial({
    map: texture,
    transparent: true,
    alphaTest: 0.35,
    side: THREE.DoubleSide,
    roughness: 0.4,
    metalness: 0.1,
  });
  const panel = new THREE.Mesh(geometry, material);
  // Shared with the preview and the ride: neither may dispose it.
  panel.userData.downloaded = true;
  return panel;
}

/**
 * The blank pattern of a jersey picture: the body and the two sleeves at the
 * places the app reads, on a white sheet, as a PNG to paint on before the
 * import. Labelled, so a rider who has never seen a UV map can fill it in.
 */
export function jerseyPatternSheet(): string {
  const WIDTH = 900;
  const HEIGHT = 820;
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2D indisponible');
  const band = Math.round(JERSEY_PATTERN.sleeveBand * WIDTH);
  const top = Math.round((1 - JERSEY_PATTERN.sleeveTop) * HEIGHT);
  const bottom = Math.round((1 - JERSEY_PATTERN.sleeveBottom) * HEIGHT);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  // The three pieces, in the colours of the pattern.
  ctx.fillStyle = '#dce8f8';
  ctx.fillRect(band, 0, WIDTH - band * 2, HEIGHT);
  ctx.fillStyle = '#f7e3d0';
  ctx.fillRect(0, top, band, bottom - top);
  ctx.fillRect(WIDTH - band, top, band, bottom - top);

  // The sewing lines: where the app joins the body to each sleeve.
  ctx.strokeStyle = '#8996a6';
  ctx.lineWidth = 3;
  ctx.setLineDash([16, 12]);
  ctx.beginPath();
  for (const x of [band, WIDTH - band]) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, HEIGHT);
  }
  for (const x of [0, WIDTH]) {
    ctx.moveTo(x + 0.5, top);
    ctx.lineTo(x + 0.5, bottom);
  }
  for (const [from, to] of [
    [0, band],
    [WIDTH - band, WIDTH],
  ]) {
    ctx.moveTo(from, top + 0.5);
    ctx.lineTo(to, top + 0.5);
    ctx.moveTo(from, bottom + 0.5);
    ctx.lineTo(to, bottom + 0.5);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  // Labels: what to paint in each piece, and which arm it lands on.
  ctx.textAlign = 'center';
  ctx.fillStyle = '#41618f';
  ctx.font = 'bold 52px system-ui, sans-serif';
  ctx.fillText('CORPS', WIDTH / 2, HEIGHT / 2 - 10);
  ctx.font = '30px system-ui, sans-serif';
  ctx.fillText('devant ou dos', WIDTH / 2, HEIGHT / 2 + 42);
  ctx.font = 'bold 30px system-ui, sans-serif';
  for (const [x, side] of [
    [band / 2, 'bras droit'],
    [WIDTH - band / 2, 'bras gauche'],
  ] as const) {
    ctx.save();
    ctx.translate(x, (top + bottom) / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = '#a4682f';
    ctx.fillText('MANCHE', 0, -8);
    ctx.font = '24px system-ui, sans-serif';
    ctx.fillText(`(${side})`, 0, 28);
    ctx.font = 'bold 30px system-ui, sans-serif';
    ctx.restore();
  }
  return canvas.toDataURL('image/png');
}

// --- The texture painted on the torso -------------------------------------

/** One half of the atlas: the front picture on the left, the back on the right. */
const PANEL = 512;

/**
 * The pattern the app reads in a jersey picture, as a jersey laid out for its
 * photo: the body in the middle and one sleeve at each outer edge. The torso
 * takes the middle, the sleeves take the outer bands, and the blank pattern
 * (below) draws the same boxes.
 */
export const JERSEY_PATTERN = {
  /** Each outer band is a sleeve, the middle is the body. */
  sleeveBand: 0.3,
  /** The band of the picture a sleeve occupies, top to bottom of the panel. */
  sleeveTop: 0.9,
  sleeveBottom: 0.55,
} as const;

/**
 * Build the atlas the torso is painted with. The left half is the front
 * picture, the right half the back one, both inside a jersey-coloured panel:
 * whatever the background removal clears falls back to that colour instead of
 * letting the inside of the model show.
 */
export async function jerseyTexture(
  record: JerseyRecord,
  baseColour: string,
): Promise<THREE.CanvasTexture> {
  const canvas = document.createElement('canvas');
  canvas.width = PANEL * 2;
  canvas.height = PANEL;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2D indisponible');
  ctx.fillStyle = baseColour;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await paintPanel(ctx, record.front, 0, record);
  await paintPanel(ctx, record.back, PANEL, record);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

async function paintPanel(
  ctx: CanvasRenderingContext2D,
  image: JerseyImage | null,
  left: number,
  record: JerseyRecord,
  size = PANEL,
): Promise<void> {
  if (!image) return;
  const cut = await cutout(image, record.cutBackground, size);
  const spot = framed(cut.box, size, record);

  // The panel is clipped: a zoomed picture must never spill into the other
  // half of the atlas (the back would wear the front).
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, 0, size, size);
  ctx.clip();
  ctx.drawImage(
    cut.canvas,
    cut.box.x,
    cut.box.y,
    cut.box.w,
    cut.box.h,
    left + spot.x,
    spot.y,
    spot.w,
    spot.h,
  );
  ctx.restore();
}

/** The cut-out picture on a transparent square, and the part it covers. */
interface Cutout {
  canvas: HTMLCanvasElement;
  box: { x: number; y: number; w: number; h: number };
}

/**
 * Cut-outs already read, so dragging the picture keys the background out once
 * instead of on every move: the same image, cut the same way, gives the same
 * square.
 */
const cutouts = new WeakMap<JerseyImage, Map<string, Promise<Cutout>>>();

function cutout(image: JerseyImage, cutBackground: boolean, size: number): Promise<Cutout> {
  let known = cutouts.get(image);
  if (!known) {
    known = new Map();
    cutouts.set(image, known);
  }
  const key = `${cutBackground ? 'cut' : 'plain'}|${size}`;
  const cached = known.get(key);
  if (cached) return cached;
  const work = readCutout(image, cutBackground, size);
  known.set(key, work);
  work.catch(() => known.delete(key));
  return work;
}

async function readCutout(
  image: JerseyImage,
  cutBackground: boolean,
  size: number,
): Promise<Cutout> {
  const bitmap = await decodeJersey(image);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const paint = canvas.getContext('2d');
  if (!paint) throw new Error('canvas 2D indisponible');
  // The picture is laid out whole, then the background is keyed out: what
  // remains is the garment, whose bounding box gives the framing.
  const scale = Math.min(size / bitmap.width, size / bitmap.height);
  const width = bitmap.width * scale;
  const height = bitmap.height * scale;
  paint.drawImage(bitmap, (size - width) / 2, (size - height) / 2, width, height);
  bitmap.close();
  if (cutBackground) cutBorderColours(paint, size, TOLERANCE);
  return { canvas, box: alphaBox(paint, size) };
}

/** Where the cut-out lands in its square panel, for the kept framing. */
function framed(
  box: { x: number; y: number; w: number; h: number },
  size: number,
  record: JerseyRecord,
): { x: number; y: number; w: number; h: number } {
  const fit = Math.min(size / box.w, size / box.h) * record.zoom;
  const w = box.w * fit;
  const h = box.h * fit;
  return {
    x: (size - w) / 2 + record.shiftX * size,
    y: (size - h) / 2 + record.shift * size,
    w,
    h,
  };
}

/**
 * The pattern board of the Personnalisation tab: the three zones the app reads
 * (body in the middle, one sleeve on each edge) under the cut-out picture, laid
 * on it with the framing kept in the record — the same framing the texture
 * uses, so the cyclist of the preview follows the drag.
 */
export async function paintJerseyBoard(
  canvas: HTMLCanvasElement,
  record: JerseyRecord,
  side: 'front' | 'back',
  baseColour: string,
  stillWanted: () => boolean = () => true,
): Promise<void> {
  const size = canvas.width;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = baseColour;
  ctx.fillRect(0, 0, size, size);
  drawJerseyZones(ctx, size);

  const image = side === 'front' ? record.front : record.back;
  if (!image) return;
  const cut = await cutout(image, record.cutBackground, size);
  if (!stillWanted()) return;
  const spot = framed(cut.box, size, record);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, size, size);
  ctx.clip();
  ctx.drawImage(
    cut.canvas,
    cut.box.x,
    cut.box.y,
    cut.box.w,
    cut.box.h,
    spot.x,
    spot.y,
    spot.w,
    spot.h,
  );
  ctx.restore();
  // The seams and their names stay on top: a jersey that covers the whole
  // square must not hide the pattern it is being lined up on.
  drawJerseyLines(ctx, size);
}

/** The three pieces, tinted under the picture. */
function drawJerseyZones(ctx: CanvasRenderingContext2D, size: number): void {
  const band = Math.round(JERSEY_PATTERN.sleeveBand * size);
  const top = Math.round((1 - JERSEY_PATTERN.sleeveTop) * size);
  const bottom = Math.round((1 - JERSEY_PATTERN.sleeveBottom) * size);
  ctx.save();
  ctx.fillStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.fillRect(band, 0, size - band * 2, size);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.fillRect(0, top, band, bottom - top);
  ctx.fillRect(size - band, top, band, bottom - top);
  ctx.restore();
}

/** The sewing lines and the names of the pieces, over the picture. */
function drawJerseyLines(ctx: CanvasRenderingContext2D, size: number): void {
  const band = Math.round(JERSEY_PATTERN.sleeveBand * size);
  const top = Math.round((1 - JERSEY_PATTERN.sleeveTop) * size);
  const bottom = Math.round((1 - JERSEY_PATTERN.sleeveBottom) * size);
  ctx.save();
  // A dark edge keeps a white line readable on a white jersey.
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
  ctx.lineWidth = Math.max(4, size * 0.007);
  ctx.setLineDash([size * 0.018, size * 0.012]);
  const seams = (): void => {
    ctx.beginPath();
    for (const x of [band, size - band]) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, size);
    }
    for (const [from, to] of [
      [0, band],
      [size - band, size],
    ]) {
      ctx.moveTo(from, top + 0.5);
      ctx.lineTo(to, top + 0.5);
      ctx.moveTo(from, bottom + 0.5);
      ctx.lineTo(to, bottom + 0.5);
    }
    ctx.stroke();
  };
  seams();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
  ctx.lineWidth = Math.max(2, size * 0.004);
  seams();
  ctx.setLineDash([]);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = size * 0.012;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
  ctx.font = `600 ${Math.round(size * 0.048)}px system-ui, sans-serif`;
  ctx.fillText('CORPS', size / 2, size / 2);
  ctx.font = `600 ${Math.round(size * 0.028)}px system-ui, sans-serif`;
  for (const [x, side] of [
    [band / 2, 'bras droit'],
    [size - band / 2, 'bras gauche'],
  ] as const) {
    ctx.save();
    ctx.translate(x, (top + bottom) / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText('MANCHE', 0, -Math.round(size * 0.014));
    ctx.font = `400 ${Math.round(size * 0.022)}px system-ui, sans-serif`;
    ctx.fillText(`(${side})`, 0, Math.round(size * 0.012));
    ctx.restore();
  }
  ctx.restore();
}

/** The part of the panel the jersey still covers, with a hair of margin. */
function alphaBox(
  ctx: CanvasRenderingContext2D,
  size: number,
): { x: number; y: number; w: number; h: number } {
  const pixels = ctx.getImageData(0, 0, size, size).data;
  let minX = size;
  let minY = size;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (pixels[(y * size + x) * 4 + 3] < 12) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return { x: 0, y: 0, w: size, h: size };
  const pad = Math.round(size * 0.02);
  const x = Math.max(0, minX - pad);
  const y = Math.max(0, minY - pad);
  return {
    x,
    y,
    w: Math.min(size - x, maxX - minX + 1 + pad * 2),
    h: Math.min(size - y, maxY - minY + 1 + pad * 2),
  };
}

/**
 * Key out the colours read along the border of the picture. A uniform backdrop
 * gives one colour; the grey checkerboard used to fake transparency gives two,
 * and both are removed. The colour that fills the middle is never keyed, so a
 * jersey cropped tight on the edge keeps its fabric.
 */
function cutBorderColours(
  ctx: CanvasRenderingContext2D,
  size: number,
  tolerance: number,
  // A garment fills the middle of its picture, so that colour is never keyed;
  // a photo of glasses has its backdrop in the middle, between the lenses.
  keepCentre = true,
): void {
  const data = ctx.getImageData(0, 0, size, size);
  const pixels = data.data;
  const keys = borderColours(pixels, size, keepCentre);
  if (keys.length === 0) return;
  const limit = Math.max(6, (tolerance / 100) * 441.67);
  const squared = limit * limit;

  // Mask of the pixels that look like the backdrop.
  const mask = new Uint8Array(size * size);
  for (let index = 0; index < mask.length; index++) {
    const i = index * 4;
    if (pixels[i + 3] === 0) continue;
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    for (const [kr, kg, kb] of keys) {
      const dr = r - kr;
      const dg = g - kg;
      const db = b - kb;
      if (dr * dr + dg * dg + db * db <= squared) {
        mask[index] = 1;
        break;
      }
    }
  }

  // Keep only what joins the border: a white logo in the middle of a jersey is
  // not a backdrop, while the cells of a checkerboard all reach the edge
  // (diagonal neighbours count, which the trame relies on).
  const reached = new Uint8Array(size * size);
  const queue: number[] = [];
  const push = (index: number) => {
    if (mask[index] && !reached[index]) {
      reached[index] = 1;
      queue.push(index);
    }
  };
  for (let i = 0; i < size; i++) {
    push(i);
    push((size - 1) * size + i);
    push(i * size);
    push(i * size + size - 1);
  }
  for (let head = 0; head < queue.length; head++) {
    const index = queue[head];
    const x = index % size;
    const y = (index - x) / size;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        push(ny * size + nx);
      }
    }
  }

  for (let index = 0; index < reached.length; index++) {
    if (reached[index]) pixels[index * 4 + 3] = 0;
  }
  ctx.putImageData(data, 0, 0);
}

/** The colour that fills the middle of the picture: the garment itself. */
function centreColour(pixels: Uint8ClampedArray, size: number): [number, number, number] | null {
  const from = Math.round(size * 0.32);
  const to = Math.round(size * 0.68);
  const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
  for (let y = from; y < to; y += 2) {
    for (let x = from; x < to; x += 2) {
      const i = (y * size + x) * 4;
      if (pixels[i + 3] < 8) continue;
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
      bucket.count++;
      bucket.r += r;
      bucket.g += g;
      bucket.b += b;
      buckets.set(key, bucket);
    }
  }
  let best: { count: number; r: number; g: number; b: number } | null = null;
  for (const bucket of buckets.values()) if (!best || bucket.count > best.count) best = bucket;
  return best
    ? [
        Math.round(best.r / best.count),
        Math.round(best.g / best.count),
        Math.round(best.b / best.count),
      ]
    : null;
}

function borderColours(
  pixels: Uint8ClampedArray,
  size: number,
  keepCentre = true,
): Array<[number, number, number]> {
  const band = Math.max(2, Math.round(size * 0.04));
  const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
  let total = 0;

  const add = (x: number, y: number) => {
    const i = (y * size + x) * 4;
    if (pixels[i + 3] < 8) return;
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    bucket.count++;
    bucket.r += r;
    bucket.g += g;
    bucket.b += b;
    buckets.set(key, bucket);
    total++;
  };

  for (let x = 0; x < size; x++) {
    for (let offset = 0; offset < band; offset++) {
      add(x, offset);
      add(x, size - 1 - offset);
    }
  }
  for (let y = band; y < size - band; y++) {
    for (let offset = 0; offset < band; offset++) {
      add(offset, y);
      add(size - 1 - offset, y);
    }
  }
  if (total === 0) return [];

  // A backdrop covers the border; a jersey laid on it does not. The quarter
  // threshold keeps a sleeve or a collar edge from being painted clear, and, on
  // a garment, the colour in the middle of the picture is never keyed.
  const centre = keepCentre ? centreColour(pixels, size) : null;
  const near = (value: number, target: number) => Math.abs(value - target) < 36;
  return [...buckets.values()]
    .filter((bucket) => bucket.count / total >= 0.24)
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map(
      (bucket): [number, number, number] => [
        Math.round(bucket.r / bucket.count),
        Math.round(bucket.g / bucket.count),
        Math.round(bucket.b / bucket.count),
      ],
    )
    .filter(
      ([r, g, b]) =>
        !centre || !(near(r, centre[0]) && near(g, centre[1]) && near(b, centre[2])),
    );
}
