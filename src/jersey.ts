// A jersey downloaded by the rider: a front picture and a back picture, kept
// on the phone (IndexedDB, like the helmet) and painted on the 3D torso.
//
// Downloads rarely come as a clean panel: the picture is cropped around a
// garment lying on a table, with a background — often the grey checkerboard
// used to fake transparency. The crop rectangle is chosen by the rider, and
// the background is read on the border of the kept part, then keyed out: what
// is left shows the jersey colour, so no hole opens in the model.

import * as THREE from 'three';
import { openModelDb } from './helmet';

/** The kept part of a picture, in fractions of its width and height. */
export interface JerseyCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface JerseyImage {
  name: string;
  /** The original file, so the crop can be changed later without re-picking. */
  data: ArrayBuffer;
  mime: string;
  crop: JerseyCrop;
  /** Read the background colours on the border of the crop and make them clear. */
  cutBackground: boolean;
  /** How far a pixel may differ from a background colour, in percent. */
  tolerance: number;
}

export interface JerseyRecord {
  front: JerseyImage | null;
  back: JerseyImage | null;
}

const STORE = 'jersey';
const KEY = 'kit';
const FULL: JerseyCrop = { x: 0, y: 0, w: 1, h: 1 };

function normalizeCrop(raw: Partial<JerseyCrop> | null | undefined): JerseyCrop {
  const crop = { ...FULL, ...(raw ?? {}) };
  const number = (value: number, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
  const x = number(crop.x, 0);
  const y = number(crop.y, 0);
  const w = Math.min(1 - x, Math.max(0.04, number(crop.w, 1)));
  const h = Math.min(1 - y, Math.max(0.04, number(crop.h, 1)));
  return { x, y, w, h };
}

function normalizeImage(raw: Partial<JerseyImage> | null | undefined): JerseyImage | null {
  if (!raw || !(raw.data instanceof ArrayBuffer) || raw.data.byteLength === 0) return null;
  return {
    name: typeof raw.name === 'string' && raw.name ? raw.name : 'maillot',
    data: raw.data,
    mime: typeof raw.mime === 'string' && raw.mime ? raw.mime : 'image/png',
    crop: normalizeCrop(raw.crop),
    cutBackground: raw.cutBackground !== false,
    tolerance:
      typeof raw.tolerance === 'number' && Number.isFinite(raw.tolerance)
        ? Math.min(40, Math.max(2, Math.round(raw.tolerance)))
        : 12,
  };
}

export function normalizeJersey(raw: Partial<JerseyRecord> | null | undefined): JerseyRecord | null {
  if (!raw) return null;
  const record: JerseyRecord = {
    front: normalizeImage(raw.front),
    back: normalizeImage(raw.back),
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
export async function decodeJersey(image: JerseyImage): Promise<ImageBitmap> {
  return await createImageBitmap(new Blob([image.data], { type: image.mime }));
}

// --- The texture painted on the torso -------------------------------------

/** One half of the atlas: the front picture on the left, the back on the right. */
const PANEL = 512;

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
  await paintPanel(ctx, record.front, 0);
  await paintPanel(ctx, record.back, PANEL);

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
): Promise<void> {
  if (!image) return;
  const bitmap = await decodeJersey(image);
  const crop = pixelCrop(image.crop, bitmap.width, bitmap.height);
  const panel = document.createElement('canvas');
  panel.width = PANEL;
  panel.height = PANEL;
  const paint = panel.getContext('2d');
  if (!paint) return;
  // The kept part fills the panel without being distorted: a jersey picture
  // keeps its own proportions, the panel shows the jersey colour where the
  // picture does not reach.
  const scale = Math.min(PANEL / crop.sw, PANEL / crop.sh);
  const width = crop.sw * scale;
  const height = crop.sh * scale;
  paint.drawImage(
    bitmap,
    crop.sx,
    crop.sy,
    crop.sw,
    crop.sh,
    (PANEL - width) / 2,
    (PANEL - height) / 2,
    width,
    height,
  );
  if (image.cutBackground) cutBorderColours(paint, PANEL, image.tolerance);
  ctx.drawImage(panel, left, 0);
}

function pixelCrop(crop: JerseyCrop, width: number, height: number) {
  const w = Math.min(width, Math.max(4, Math.round(crop.w * width)));
  const h = Math.min(height, Math.max(4, Math.round(crop.h * height)));
  const x = Math.min(width - w, Math.max(0, Math.round(crop.x * width)));
  const y = Math.min(height - h, Math.max(0, Math.round(crop.y * height)));
  return { sx: x, sy: y, sw: w, sh: h };
}

/**
 * Key out the colours read along the border of the kept part. A uniform
 * backdrop gives one colour; the grey checkerboard used to fake transparency
 * gives two, and both are removed. Only colours that really run along the
 * border are taken, so a picture cropped tight on the jersey keeps its fabric.
 */
function cutBorderColours(ctx: CanvasRenderingContext2D, size: number, tolerance: number): void {
  const data = ctx.getImageData(0, 0, size, size);
  const pixels = data.data;
  const keys = borderColours(pixels, size);
  if (keys.length === 0) return;
  // 0 → 40 % of the RGB diagonal: enough for a shaded or photographed backdrop,
  // little enough to leave the jersey's own colours alone.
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

  // A backdrop covers the border; a jersey cropped tight does not. The quarter
  // threshold keeps a sleeve or a collar edge from being painted clear, and the
  // colour in the middle of the picture is never keyed: a crop that ends on the
  // garment puts it right on the border, where it must stay.
  const centre = centreColour(pixels, size);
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

// --- Crop editor -----------------------------------------------------------

/**
 * The small canvas of the Cycliste tab: the picture is shown whole, the kept
 * part stays lit and the rest is dimmed. Dragging draws a new kept part, which
 * is handed back to the caller as soon as the finger lifts.
 */
export class JerseyCropEditor {
  private image: JerseyImage | null = null;
  private bitmap: ImageBitmap | null = null;
  private crop: JerseyCrop = { ...FULL };
  private origin: { x: number; y: number } | null = null;
  private dragging = false;

  constructor(
    private canvas: HTMLCanvasElement,
    private onChange: (crop: JerseyCrop) => void,
  ) {
    canvas.addEventListener('pointerdown', (event) => this.down(event));
    canvas.addEventListener('pointermove', (event) => this.move(event));
    canvas.addEventListener('pointerup', () => this.up());
    canvas.addEventListener('pointercancel', () => this.up());
  }

  /** Show a side, ready to be cropped. */
  async show(image: JerseyImage): Promise<void> {
    this.image = image;
    this.crop = { ...image.crop };
    this.bitmap = await decodeJersey(image);
    this.paint();
  }

  private down(event: PointerEvent): void {
    if (!this.bitmap) return;
    const point = this.point(event);
    if (!point) return;
    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch {
      /* a pointer already gone cannot be captured */
    }
    this.origin = point;
    this.dragging = true;
    this.paint();
  }

  private move(event: PointerEvent): void {
    if (!this.dragging || !this.origin) return;
    const point = this.point(event);
    if (!point) return;
    const x = Math.min(this.origin.x, point.x);
    const y = Math.min(this.origin.y, point.y);
    const w = Math.max(0.05, Math.abs(point.x - this.origin.x));
    const h = Math.max(0.05, Math.abs(point.y - this.origin.y));
    this.crop = {
      x: Math.min(x, 1 - w),
      y: Math.min(y, 1 - h),
      w: Math.min(w, 1),
      h: Math.min(h, 1),
    };
    this.paint();
  }

  private up(): void {
    if (!this.dragging) return;
    this.dragging = false;
    this.origin = null;
    if (this.image) this.onChange({ ...this.crop });
  }

  /** Pointer position as a fraction of the picture, or null off the picture. */
  private point(event: PointerEvent): { x: number; y: number } | null {
    if (!this.bitmap) return null;
    const rect = this.canvas.getBoundingClientRect();
    const fit = this.fit();
    const x = (event.clientX - rect.left) * (this.canvas.width / Math.max(1, rect.width));
    const y = (event.clientY - rect.top) * (this.canvas.height / Math.max(1, rect.height));
    return {
      x: Math.min(1, Math.max(0, (x - fit.x) / Math.max(1, fit.w))),
      y: Math.min(1, Math.max(0, (y - fit.y) / Math.max(1, fit.h))),
    };
  }

  private fit(): { x: number; y: number; w: number; h: number } {
    const bitmap = this.bitmap;
    if (!bitmap) return { x: 0, y: 0, w: this.canvas.width, h: this.canvas.height };
    const scale = Math.min(this.canvas.width / bitmap.width, this.canvas.height / bitmap.height);
    const w = bitmap.width * scale;
    const h = bitmap.height * scale;
    return { x: (this.canvas.width - w) / 2, y: (this.canvas.height - h) / 2, w, h };
  }

  private paint(): void {
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    const width = this.canvas.width;
    const height = this.canvas.height;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#0b1017';
    ctx.fillRect(0, 0, width, height);
    if (!this.bitmap) return;
    const fit = this.fit();
    ctx.drawImage(this.bitmap, fit.x, fit.y, fit.w, fit.h);

    const x = fit.x + this.crop.x * fit.w;
    const y = fit.y + this.crop.y * fit.h;
    const w = this.crop.w * fit.w;
    const h = this.crop.h * fit.h;
    ctx.fillStyle = 'rgba(5, 9, 13, 0.66)';
    ctx.fillRect(fit.x, fit.y, fit.w, y - fit.y);
    ctx.fillRect(fit.x, y + h, fit.w, fit.y + fit.h - (y + h));
    ctx.fillRect(fit.x, y, x - fit.x, h);
    ctx.fillRect(x + w, y, fit.x + fit.w - (x + w), h);
    ctx.strokeStyle = '#b6f24a';
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, Math.max(1, w - 2), Math.max(1, h - 2));
  }
}
