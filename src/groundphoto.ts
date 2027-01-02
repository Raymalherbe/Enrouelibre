// Aerial photo draped on the near terrain and on the far relief: the closest
// thing to the real scenery that a phone can draw — national orthophotos laid
// over the real relief. Panoroad builds its terrain mesh from LiDAR (laser)
// surveys and drapes aerial photos on it: this photo over the public DTM is our
// own, lighter method, not a copy of theirs. Five squares are
// loaded around the rider: a very sharp close-up (0.19 m per pixel, the native
// z19 detail, for the ground at his feet and the road markings), a sharp photo
// (384 m, 0.37 m per pixel), a near photo
// (1 km, 0.8 m per pixel), a mid photo of the valley (3.2 km, 2 m per pixel)
// and a wide one for the far massifs (11.2 km). The shader fades each square into the next, so the change of
// resolution is a soft ring instead of a visible square edge. Each falls back
// to the procedural colours where no service covers the country or a tile is
// missing.
//
// The region and the tile positions are pure functions: the headless tests
// check them without a browser. Only `GroundPhotoLoader` needs the DOM.

import * as THREE from 'three';
import {
  hedgeSourceAt,
  hedgeSourceTileUrl,
  mercatorPixel,
  type HedgeSource,
} from './bocage';
import type { LocalProjection } from './geo';

/** Web-Mercator zoom of the close photo: about 0.2 m per pixel at 45°. */
export const CLOSE_ZOOM = 19;
/**
 * Side of the close square at the rider's feet, in metres. 192 m at 1024 px
 * keeps the whole native z19 detail (0.19 m per pixel) and asks for a quarter
 * fewer tiles than a 256 m square: sharper and lighter at once.
 */
export const CLOSE_SPAN = 192;
export const CLOSE_PIXELS = 1024;
/** Travel before the close square is rebuilt around the rider, in metres. */
export const CLOSE_RELOAD = 110;
/** Web-Mercator zoom of the sharp photo around the rider: about 0.4 m per pixel. */
export const SHARP_ZOOM = 18;
/** Side of the sharp square around the rider, in metres. */
export const SHARP_SPAN = 384;
/** Sharp texture resolution: 1024² keeps the z18 detail (~0.37 m per pixel). */
export const SHARP_PIXELS = 1024;
/** Travel before the sharp square is rebuilt around the rider, in metres. */
export const SHARP_RELOAD = 200;
/** Web-Mercator zoom of the near photo: about 0.8 m per pixel at 45°. */
export const PHOTO_ZOOM = 17;
/** Side of the sharp square covered around the rider, in metres. */
export const PHOTO_SPAN = 1024;
/** Near texture resolution: 1280² keeps the z17 detail (~9 MB with mipmaps). */
export const PHOTO_PIXELS = 1280;
/** Travel before the sharp square is rebuilt around the rider, in metres. */
export const PHOTO_RELOAD = 330;
/** Mid photo: the hillside and the valley around, z16 at two metres per pixel. */
export const MID_ZOOM = 16;
export const MID_SPAN = 3200;
export const MID_PIXELS = 1536;
/** Wide photo: one z13 tile covers 3.4 km, so the whole massif fits in a few. */
export const WIDE_ZOOM = 13;
/** Side of the wide square: it holds the far relief (11.2 km across) and more. */
export const WIDE_SPAN = 11264;
/** Wide texture resolution: one pixel is about 11 m on the ground. */
export const WIDE_PIXELS = 1024;
const TILE_SIZE = 256;

/**
 * Everything a terrain or relief shader needs to sample a draped photo. The
 * shader maps world coordinates straight to texels: x across, z from north
 * to south. Mercator latitude would need `log(tan(...))` per pixel, and that
 * subtraction of two nearly equal logarithms loses all its digits on phone
 * GPUs (and in software renderers): the close photo vanished or the layers
 * slid by tens of metres. Over 11 km the straight mapping is within a quarter
 * of a pixel of the Mercator tile placement.
 */
export interface GroundPhotoView {
  texture: THREE.Texture;
  /** World x of the west edge. */
  x0: number;
  /** World z of the north edge (z grows southwards). */
  z0: number;
  span: number;
}

/** What a loader fetches: zoom, square size, texture size and refresh range. */
export interface GroundPhotoOptions {
  zoom: number;
  span: number;
  pixels: number;
  reload: number;
  concurrency: number;
  anisotropy: number;
}

/** The close photo at the rider's feet: native z19, 0.19 m per pixel. */
export const CLOSE_PHOTO: GroundPhotoOptions = {
  zoom: CLOSE_ZOOM,
  span: CLOSE_SPAN,
  pixels: CLOSE_PIXELS,
  reload: CLOSE_RELOAD,
  concurrency: 4,
  anisotropy: 16,
};

/**
 * The sharp photo around the rider, between the close-up and the near one.
 * 384 m and 1024 px: at most 25 tiles and a 4 MB texture instead of 36 to 49
 * tiles and a 1280² texture, so the layer stays light on a phone.
 */
export const SHARP_PHOTO: GroundPhotoOptions = {
  zoom: SHARP_ZOOM,
  span: SHARP_SPAN,
  pixels: SHARP_PIXELS,
  reload: SHARP_RELOAD,
  concurrency: 4,
  anisotropy: 8,
};

/** The near photo around the rider. */
export const NEAR_PHOTO: GroundPhotoOptions = {
  zoom: PHOTO_ZOOM,
  span: PHOTO_SPAN,
  pixels: PHOTO_PIXELS,
  reload: PHOTO_RELOAD,
  concurrency: 6,
  anisotropy: 16,
};

/** The mid photo: two metres per pixel, shared by the near ground and the inner massifs. */
export const MID_PHOTO: GroundPhotoOptions = {
  zoom: MID_ZOOM,
  span: MID_SPAN,
  pixels: MID_PIXELS,
  reload: 520,
  concurrency: 6,
  anisotropy: 8,
};

/** The wide photo for the far massifs on the skyline. */
export const WIDE_PHOTO: GroundPhotoOptions = {
  zoom: WIDE_ZOOM,
  span: WIDE_SPAN,
  pixels: WIDE_PIXELS,
  reload: 1500,
  concurrency: 6,
  anisotropy: 4,
};

/** One source tile drawn into the square, with its place in the canvas. */
export interface PhotoTilePlacement {
  tx: number;
  ty: number;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}

/** The square of photo around a point: its bounds, its source and its tiles. */
export interface PhotoRegion {
  source: HedgeSource;
  x0: number;
  z0: number;
  span: number;
  pixels: number;
  lat0: number;
  lnSouth: number;
  lnRange: number;
  pxMin: number;
  pyMin: number;
  pxSpanX: number;
  pxSpanY: number;
  tiles: PhotoTilePlacement[];
}

/** Mercator ordinate used by the texture v coordinate (grows northwards). */
function lnMercator(latDeg: number): number {
  return Math.log(Math.tan(Math.PI / 4 + (latDeg * Math.PI) / 360));
}

/**
 * The photo square around (cx, cz) in the local world frame, or null when no
 * aerial service covers the point. The canvas is always `pixels` square; the
 * shader maps each world point to its exact place in it, Mercator latitude
 * included, so the photo stays aligned with the roads and the buildings.
 */
export function photoRegion(
  proj: LocalProjection,
  cx: number,
  cz: number,
  span = PHOTO_SPAN,
  zoom = PHOTO_ZOOM,
  pixels = PHOTO_PIXELS,
): PhotoRegion | null {
  const geo = proj.toGeo(cx, cz);
  const source = hedgeSourceAt(geo.lat, geo.lon);
  if (!source) return null;
  const x0 = cx - span / 2;
  const z0 = cz - span / 2;
  const west = proj.toGeo(x0, cz);
  const east = proj.toGeo(x0 + span, cz);
  const north = proj.toGeo(cx, z0);
  const south = proj.toGeo(cx, z0 + span);
  const nw = mercatorPixel(west.lon, north.lat, zoom);
  const se = mercatorPixel(east.lon, south.lat, zoom);
  const pxMin = nw.x;
  const pyMin = nw.y;
  const pxSpanX = se.x - pxMin;
  const pxSpanY = se.y - pyMin;
  if (!(pxSpanX > 0) || !(pxSpanY > 0)) return null;

  const sx = pixels / pxSpanX;
  const sy = pixels / pxSpanY;
  const tx0 = Math.floor(pxMin / TILE_SIZE);
  const tx1 = Math.floor((pxMin + pxSpanX - 1e-6) / TILE_SIZE);
  const ty0 = Math.floor(pyMin / TILE_SIZE);
  const ty1 = Math.floor((pyMin + pxSpanY - 1e-6) / TILE_SIZE);
  const tiles: PhotoTilePlacement[] = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      tiles.push({
        tx,
        ty,
        dx: (tx * TILE_SIZE - pxMin) * sx,
        dy: (ty * TILE_SIZE - pyMin) * sy,
        dw: TILE_SIZE * sx,
        dh: TILE_SIZE * sy,
      });
    }
  }
  const lnSouth = lnMercator(south.lat);
  const lnNorth = lnMercator(north.lat);
  return {
    source,
    x0,
    z0,
    span,
    pixels,
    lat0: (proj.lat0 * Math.PI) / 180,
    lnSouth,
    lnRange: lnNorth - lnSouth,
    pxMin,
    pyMin,
    pxSpanX,
    pxSpanY,
    tiles,
  };
}

async function decodePhoto(blob: Blob): Promise<CanvasImageSource | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob);
    } catch {
      return null;
    }
  }
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    image.src = url;
  });
}

/**
 * Fetches the photo tiles around a point and builds the texture. The old photo
 * stays on screen until the new one is ready; a missed tile leaves its square
 * transparent, so the procedural ground shows through.
 */
export class GroundPhotoLoader {
  private token = 0;
  private abort: AbortController | null = null;
  private texture: THREE.Texture | null = null;
  private centerX = 0;
  private centerZ = 0;
  private active = false;

  constructor(private options: GroundPhotoOptions = NEAR_PHOTO) {}

  /** Forget the current photo and cancel a load in progress (world change). */
  reset(): void {
    this.token++;
    this.abort?.abort();
    this.abort = null;
    this.active = false;
    this.centerX = 0;
    this.centerZ = 0;
    this.texture?.dispose();
    this.texture = null;
  }

  /**
   * Follow the rider: load a new square when none is active, when `force` is
   * set (new world), or when he has left the keep radius. On ready, `onReady`
   * receives the view to hand to the terrain shader.
   */
  update(
    proj: LocalProjection,
    x: number,
    z: number,
    force: boolean,
    onReady: (view: GroundPhotoView) => void,
  ): void {
    if (
      !force &&
      this.active &&
      Math.hypot(x - this.centerX, z - this.centerZ) < this.options.reload
    ) {
      return;
    }
    const region = photoRegion(proj, x, z, this.options.span, this.options.zoom, this.options.pixels);
    if (!region) {
      if (this.active || this.texture) this.reset();
      return;
    }
    this.active = true;
    this.centerX = x;
    this.centerZ = z;
    const token = ++this.token;
    this.abort?.abort();
    const abort = new AbortController();
    this.abort = abort;
    void this.load(region, token, abort.signal, onReady);
  }

  private async load(
    region: PhotoRegion,
    token: number,
    signal: AbortSignal,
    onReady: (view: GroundPhotoView) => void,
  ): Promise<void> {
    const canvas = document.createElement('canvas');
    canvas.width = region.pixels;
    canvas.height = region.pixels;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const queue = region.tiles.slice();
    let loaded = 0;
    const worker = async (): Promise<void> => {
      while (queue.length > 0) {
        if (signal.aborted) return;
        const tile = queue.shift()!;
        try {
          const res = await fetch(
            hedgeSourceTileUrl(region.source, tile.tx, tile.ty, this.options.zoom),
            { signal },
          );
          if (!res.ok) continue;
          const image = await decodePhoto(await res.blob());
          if (!image) continue;
          if (signal.aborted || token !== this.token) {
            if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close();
            return;
          }
          ctx.drawImage(image, tile.dx, tile.dy, tile.dw, tile.dh);
          if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close();
          loaded++;
        } catch {
          // Missing tile (sea, border, network): the procedural ground stays.
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(this.options.concurrency, queue.length) }, () => worker()),
    );
    if (token !== this.token || signal.aborted || loaded === 0) return;

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = this.options.anisotropy;
    texture.needsUpdate = true;
    this.texture?.dispose();
    this.texture = texture;
    onReady({
      texture,
      x0: region.x0,
      z0: region.z0,
      span: region.span,
    });
  }
}
