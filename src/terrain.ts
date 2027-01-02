// Streamed terrain mesh: chunks of real DEM terrain built around the rider,
// coloured from OSM land cover, altitude and steepness.

import * as THREE from 'three';
import { alpineGround } from './alpine';
import { CHUNK_SIZE, QualityPreset } from './config';
import type { GroundPhotoView } from './groundphoto';
import { HeightField } from './height';
import { LandCover, SURFACE } from './landcover';
import { SeaMask } from './seamask';

interface Chunk {
  mesh: THREE.Mesh;
  geometry: THREE.BufferGeometry;
}

function hash(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

const PALETTE: Record<number, [number, number, number]> = {
  [SURFACE.Grass]: [0.32, 0.43, 0.2],
  [SURFACE.Forest]: [0.15, 0.27, 0.14],
  [SURFACE.Farm]: [0.45, 0.44, 0.24],
  [SURFACE.Water]: [0.13, 0.2, 0.24],
  [SURFACE.Urban]: [0.36, 0.35, 0.32],
  [SURFACE.Rock]: [0.42, 0.41, 0.39],
  [SURFACE.Sand]: [0.58, 0.52, 0.38],
  [SURFACE.Asphalt]: [0.24, 0.24, 0.24],
};

const ROCK: [number, number, number] = [0.45, 0.43, 0.41];
/** Dry beach and the wet sand just under the water. */
const SAND: [number, number, number] = [0.78, 0.71, 0.55];
const WET_SAND: [number, number, number] = [0.55, 0.51, 0.4];

/** Terrain chunks built per frame, so a region change never stalls the ride. */
const CHUNKS_PER_FRAME = 2;

/** Hand the frame back so the ride keeps rendering between two slices. */
function yieldToPage(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export class TerrainLayer {
  readonly group = new THREE.Group();
  private chunks = new Map<string, Chunk>();
  private building = new Set<string>();
  /** Chunks to build, at a few per frame: see CHUNKS_PER_FRAME. */
  private pending: string[] = [];
  private queued = new Set<string>();
  private quality: QualityPreset;
  private material: THREE.MeshStandardMaterial;
  /** Snow cover and the season's tint, applied in the shader: no rebuild. */
  private seasonUniforms = {
    snow: { value: 0 },
    tint: { value: new THREE.Vector3(1, 1, 1) },
  };
  /** Placeholder bound while no ground photo is loaded. */
  private photoDummy = (() => {
    const texture = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    texture.needsUpdate = true;
    return texture;
  })();
  /** Aerial ground photo draped on the ground, in world coordinates. */
  private photo = {
    map: { value: this.photoDummy as THREE.Texture },
    on: { value: 0 },
    min: { value: new THREE.Vector2(0, 0) },
    span: { value: 1 },
    gain: { value: 0.95 },
  };
  /** Mid photo under the sharp one, for the ground outside its square. */
  private mid = {
    map: { value: this.photoDummy as THREE.Texture },
    on: { value: 0 },
    min: { value: new THREE.Vector2(0, 0) },
    span: { value: 1 },
    gain: { value: 0.96 },
  };
  /** Sharp photo between the near one and the close-up (z18, 512 m). */
  private sharp = {
    map: { value: this.photoDummy as THREE.Texture },
    on: { value: 0 },
    min: { value: new THREE.Vector2(0, 0) },
    span: { value: 1 },
    gain: { value: 0.97 },
  };
  /** Close photo on top of the near one, around the rider's feet. */
  private close = {
    map: { value: this.photoDummy as THREE.Texture },
    on: { value: 0 },
    min: { value: new THREE.Vector2(0, 0) },
    span: { value: 1 },
    gain: { value: 0.97 },
  };

  constructor(
    private hf: HeightField,
    private land: LandCover,
    quality: QualityPreset,
    private sea: SeaMask | null = null,
  ) {
    this.quality = quality;
    this.group.name = 'terrain';
    this.material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.97,
      metalness: 0,
    });
    // Season, snow and the aerial photo are uniforms rather than new vertex
    // colours: switching one costs nothing, and no chunk is rebuilt.
    this.material.onBeforeCompile = (shader) => {
      shader.uniforms.uSnow = this.seasonUniforms.snow;
      shader.uniforms.uTint = this.seasonUniforms.tint;
      shader.uniforms.uPhotoMap = this.photo.map;
      shader.uniforms.uPhotoOn = this.photo.on;
      shader.uniforms.uPhotoMin = this.photo.min;
      shader.uniforms.uPhotoSpan = this.photo.span;
      shader.uniforms.uPhotoGain = this.photo.gain;
      shader.uniforms.uMidMap = this.mid.map;
      shader.uniforms.uMidOn = this.mid.on;
      shader.uniforms.uMidMin = this.mid.min;
      shader.uniforms.uMidSpan = this.mid.span;
      shader.uniforms.uMidGain = this.mid.gain;
      shader.uniforms.uSharpMap = this.sharp.map;
      shader.uniforms.uSharpOn = this.sharp.on;
      shader.uniforms.uSharpMin = this.sharp.min;
      shader.uniforms.uSharpSpan = this.sharp.span;
      shader.uniforms.uSharpGain = this.sharp.gain;
      shader.uniforms.uCloseMap = this.close.map;
      shader.uniforms.uCloseOn = this.close.on;
      shader.uniforms.uCloseMin = this.close.min;
      shader.uniforms.uCloseSpan = this.close.span;
      shader.uniforms.uCloseGain = this.close.gain;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vTerrainWorld;')
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n  vTerrainWorld = (modelMatrix * vec4(position, 1.0)).xyz;',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\n' +
            'uniform float uSnow;\n' +
            'uniform vec3 uTint;\n' +
            'uniform sampler2D uPhotoMap;\n' +
            'uniform float uPhotoOn;\n' +
            'uniform vec2 uPhotoMin;\n' +
            'uniform float uPhotoSpan;\n' +
            'uniform float uPhotoGain;\n' +
            'uniform sampler2D uMidMap;\n' +
            'uniform float uMidOn;\n' +
            'uniform vec2 uMidMin;\n' +
            'uniform float uMidSpan;\n' +
            'uniform float uMidGain;\n' +
            'uniform sampler2D uSharpMap;\n' +
            'uniform float uSharpOn;\n' +
            'uniform vec2 uSharpMin;\n' +
            'uniform float uSharpSpan;\n' +
            'uniform float uSharpGain;\n' +
            'uniform sampler2D uCloseMap;\n' +
            'uniform float uCloseOn;\n' +
            'uniform vec2 uCloseMin;\n' +
            'uniform float uCloseSpan;\n' +
            'uniform float uCloseGain;\n' +
            'varying vec3 vTerrainWorld;\n' +
            'float terrainHash(vec2 p) {\n' +
            '  p = fract(p * vec2(123.34, 456.21));\n' +
            '  p += dot(p, p + 45.32);\n' +
            '  return fract(p.x * p.y);\n' +
            '}\n' +
            'float terrainNoise(vec2 p) {\n' +
            '  vec2 i = floor(p);\n' +
            '  vec2 f = fract(p);\n' +
            '  vec2 u = f * f * (3.0 - 2.0 * f);\n' +
            '  return mix(mix(terrainHash(i), terrainHash(i + vec2(1.0, 0.0)), u.x),\n' +
            '    mix(terrainHash(i + vec2(0.0, 1.0)), terrainHash(i + vec2(1.0, 1.0)), u.x), u.y);\n' +
            '}',
        )
        .replace(
          '#include <color_fragment>',
          '#include <color_fragment>\n' +
            '  diffuseColor.rgb *= uTint;\n' +
            '  float terrainCover = 0.0;\n' +
            '  if (uMidOn > 0.001) {\n' +
            '    float midU = (vTerrainWorld.x - uMidMin.x) / uMidSpan;\n' +
            '    float midV = (uMidMin.y + uMidSpan - vTerrainWorld.z) / uMidSpan;\n' +
            '    if (midU >= 0.0 && midU <= 1.0 && midV >= 0.0 && midV <= 1.0) {\n' +
            '      vec4 shot = texture2D(uMidMap, vec2(midU, midV));\n' +
            '      terrainCover = smoothstep(0.08, 0.55, shot.a) * uMidOn;\n' +
            '      diffuseColor.rgb = mix(diffuseColor.rgb, shot.rgb * uMidGain, terrainCover);\n' +
            '    }\n' +
            '  }\n' +
            '  if (uPhotoOn > 0.001) {\n' +
            '    float terrainU = (vTerrainWorld.x - uPhotoMin.x) / uPhotoSpan;\n' +
            '    float terrainV = (uPhotoMin.y + uPhotoSpan - vTerrainWorld.z) / uPhotoSpan;\n' +
            '    if (terrainU >= 0.0 && terrainU <= 1.0 && terrainV >= 0.0 && terrainV <= 1.0) {\n' +
            '      vec4 shot = texture2D(uPhotoMap, vec2(terrainU, terrainV));\n' +
            '      float nearEdge = max(abs(terrainU - 0.5), abs(terrainV - 0.5)) * 2.0;\n' +
            '      float nearFade = 1.0 - smoothstep(0.82, 0.99, nearEdge);\n' +
            '      float nearCover = smoothstep(0.08, 0.55, shot.a) * uPhotoOn * nearFade;\n' +
            '      diffuseColor.rgb = mix(diffuseColor.rgb, shot.rgb * uPhotoGain, nearCover);\n' +
            '      terrainCover = max(terrainCover, nearCover);\n' +
            '    }\n' +
            '  }\n' +
            '  if (uSharpOn > 0.001) {\n' +
            '    float sharpU = (vTerrainWorld.x - uSharpMin.x) / uSharpSpan;\n' +
            '    float sharpV = (uSharpMin.y + uSharpSpan - vTerrainWorld.z) / uSharpSpan;\n' +
            '    if (sharpU >= 0.0 && sharpU <= 1.0 && sharpV >= 0.0 && sharpV <= 1.0) {\n' +
            '      vec4 shot = texture2D(uSharpMap, vec2(sharpU, sharpV));\n' +
            '      float sharpEdge = max(abs(sharpU - 0.5), abs(sharpV - 0.5)) * 2.0;\n' +
            '      float sharpFade = 1.0 - smoothstep(0.52, 0.94, sharpEdge);\n' +
            '      float sharpCover = smoothstep(0.08, 0.55, shot.a) * uSharpOn * sharpFade;\n' +
            '      diffuseColor.rgb = mix(diffuseColor.rgb, shot.rgb * uSharpGain, sharpCover);\n' +
            '      terrainCover = max(terrainCover, sharpCover);\n' +
            '    }\n' +
            '  }\n' +
            '  if (uCloseOn > 0.001) {\n' +
            '    float closeU = (vTerrainWorld.x - uCloseMin.x) / uCloseSpan;\n' +
            '    float closeV = (uCloseMin.y + uCloseSpan - vTerrainWorld.z) / uCloseSpan;\n' +
            '    if (closeU >= 0.0 && closeU <= 1.0 && closeV >= 0.0 && closeV <= 1.0) {\n' +
            '      vec4 shot = texture2D(uCloseMap, vec2(closeU, closeV));\n' +
            '      float closeEdge = max(abs(closeU - 0.5), abs(closeV - 0.5)) * 2.0;\n' +
            '      float closeFade = 1.0 - smoothstep(0.62, 0.96, closeEdge);\n' +
            '      float closeCover = smoothstep(0.08, 0.55, shot.a) * uCloseOn * closeFade;\n' +
            '      diffuseColor.rgb = mix(diffuseColor.rgb, shot.rgb * uCloseGain, closeCover);\n' +
            '      terrainCover = max(terrainCover, closeCover);\n' +
            '    }\n' +
            '  }\n' +
            '  float terrainGrain = terrainNoise(vTerrainWorld.xz * 0.11) * 0.55 + terrainNoise(vTerrainWorld.xz * 0.43) * 0.45;\n' +
            '  diffuseColor.rgb *= mix(0.88 + 0.24 * terrainGrain, 1.0, terrainCover);\n' +
            '  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.93, 0.95, 0.99), uSnow);',
        );
    };
    this.material.customProgramCacheKey = () => 'terrain-season-v6';
  }

  /** Aerial photo draped on the ground, or null for the procedural colours alone. */
  setGroundPhoto(view: GroundPhotoView | null): void {
    if (!view) {
      this.photo.on.value = 0;
      this.photo.map.value = this.photoDummy;
      return;
    }
    this.photo.map.value = view.texture;
    this.photo.on.value = 1;
    this.photo.min.value.set(view.x0, view.z0);
    this.photo.span.value = view.span;
  }

  /** Mid photo of the valley around, under the sharp one, or null. */
  setMidPhoto(view: GroundPhotoView | null): void {
    if (!view) {
      this.mid.on.value = 0;
      this.mid.map.value = this.photoDummy;
      return;
    }
    this.mid.map.value = view.texture;
    this.mid.on.value = 1;
    this.mid.min.value.set(view.x0, view.z0);
    this.mid.span.value = view.span;
  }

  /** Sharp photo around the rider (z18), over the near one and under the close-up. */
  setSharpPhoto(view: GroundPhotoView | null): void {
    if (!view) {
      this.sharp.on.value = 0;
      this.sharp.map.value = this.photoDummy;
      return;
    }
    this.sharp.map.value = view.texture;
    this.sharp.on.value = 1;
    this.sharp.min.value.set(view.x0, view.z0);
    this.sharp.span.value = view.span;
  }

  /** Close photo at the rider's feet, over the near one, or null. */
  setClosePhoto(view: GroundPhotoView | null): void {
    if (!view) {
      this.close.on.value = 0;
      this.close.map.value = this.photoDummy;
      return;
    }
    this.close.map.value = view.texture;
    this.close.on.value = 1;
    this.close.min.value.set(view.x0, view.z0);
    this.close.span.value = view.span;
  }

  /** Follow the rider's sea mask: chunks are rebuilt with the new shore. */
  setSeaMask(sea: SeaMask | null): void {
    if (this.sea === sea) return;
    this.sea = sea;
    this.clear();
  }

  /** Snow on the ground and the colours of the season. */
  setEnvironment(snow: number, tint: [number, number, number]): void {
    this.seasonUniforms.snow.value = snow;
    this.seasonUniforms.tint.value.set(tint[0], tint[1], tint[2]);
  }

  /** Chunks are rebuilt when the quality (resolution) changes. */
  setQuality(quality: QualityPreset): void {
    if (quality.segments === this.quality.segments) {
      this.quality = quality;
      return;
    }
    this.clear();
    this.quality = quality;
  }

  update(px: number, pz: number): void {
    const r = this.quality.viewRadius;
    const cx0 = Math.floor(px / CHUNK_SIZE);
    const cz0 = Math.floor(pz / CHUNK_SIZE);
    const needed = new Set<string>();

    // A full square of chunks: cutting the four corners left holes in the
    // ground right beside the rider in the diagonal directions, where the sky
    // showed through. A square gives a covered disc of at least r × CHUNK_SIZE
    // around the rider, the reach the far relief relies on.
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        const cx = cx0 + dx;
        const cz = cz0 + dz;
        const key = `${cx},${cz}`;
        needed.add(key);
        if (!this.chunks.has(key) && !this.building.has(key) && !this.queued.has(key)) {
          this.queued.add(key);
          this.pending.push(key);
        }
      }
    }

    for (const [key, chunk] of this.chunks) {
      if (needed.has(key)) continue;
      this.group.remove(chunk.mesh);
      chunk.geometry.dispose();
      this.chunks.delete(key);
    }

    // A few chunks per frame. Building every missing one in the same frame
    // froze the image for hundreds of milliseconds when a new region was
    // swapped in; they now fill the view over the next few frames.
    let started = 0;
    // A chunk yields between slices: cap how many are in flight so their
    // slices never add up to a long main-thread block.
    while (this.pending.length > 0 && started < CHUNKS_PER_FRAME && this.building.size < CHUNKS_PER_FRAME) {
      const key = this.pending.shift()!;
      this.queued.delete(key);
      if (this.chunks.has(key) || this.building.has(key) || !needed.has(key)) continue;
      const [cx, cz] = key.split(',').map(Number);
      this.building.add(key);
      started++;
      void this.buildChunk(cx, cz, key);
    }
  }

  /**
   * Build the chunks around a point before the layer is shown. The world swap
   * must not leave a hole under the rider while the first frames stream in:
   * the near ground is ready when the new region appears, the rest follows.
   */
  async warmup(
    px: number,
    pz: number,
    metres: number,
    breathe?: () => Promise<void>,
  ): Promise<void> {
    const reach = Math.min(metres, this.quality.viewRadius * CHUNK_SIZE);
    const cx0 = Math.floor(px / CHUNK_SIZE);
    const cz0 = Math.floor(pz / CHUNK_SIZE);
    const ring = Math.ceil(reach / CHUNK_SIZE);
    const jobs: Array<{ cx: number; cz: number; key: string; d: number }> = [];

    for (let dz = -ring; dz <= ring; dz++) {
      for (let dx = -ring; dx <= ring; dx++) {
        // The full square, like `update`: its corners fill the far relief's
        // hole whatever the rider's place inside his chunk, so no sky shows
        // between the two meshes while the outer chunks stream in.
        const d = Math.max(Math.abs(dx), Math.abs(dz)) * CHUNK_SIZE;
        if (d > reach) continue;
        const cx = cx0 + dx;
        const cz = cz0 + dz;
        const key = `${cx},${cz}`;
        if (this.chunks.has(key) || this.building.has(key)) continue;
        jobs.push({ cx, cz, key, d });
      }
    }

    // Nearest first: the ground at the rider's feet is what must not blink.
    jobs.sort((a, b) => a.d - b.d);
    let done = 0;
    for (const job of jobs) {
      this.building.add(job.key);
      await this.buildChunk(job.cx, job.cz, job.key);
      if (++done % 2 === 0 && breathe) await breathe();
    }
  }

  private async buildChunk(cx: number, cz: number, key: string): Promise<void> {
    const size = CHUNK_SIZE;
    const x0 = cx * size;
    const z0 = cz * size;
    const segs = this.quality.segments;
    const step = size / segs;
    const n = segs + 1;

    try {
      await this.hf.ensure(x0 + size / 2, z0 + size / 2, size * 0.8 + 80);
    } catch {
      this.building.delete(key);
      return;
    }
    if (this.chunks.has(key) || !this.building.has(key)) {
      this.building.delete(key);
      return;
    }

    const heights = new Float32Array(n * n);
    // A chunk is cut into slices: a mountain road splits many cells down to
    // 1.25 m, and reading the ground there with the GPX datum could hold the
    // main thread for a long stretch in one go.
    let sliceStart = performance.now();
    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        // Ground only: a bridge deck must not lift the terrain into a dam.
        // The underpass cut belongs to the terrain, not to the road above it.
        const wx = x0 + ix * step;
        const wz = z0 + iz * step;
        const h = this.hf.terrainAt(wx, wz);
        if (h === null) {
          this.building.delete(key);
          return; // retried on a later frame once the DEM tile arrives
        }
        // The DEM gives exactly zero over the sea, which is the same level as
        // the water surface: the water disappeared under a flat green sheet.
        // Only the cells the coastline lets the sea into are dug; low land
        // behind the coast keeps its own ground.
        heights[iz * n + ix] = this.sea?.isSea(wx, wz) ? h - 1.2 : h;
      }
      if (iz > 0 && (iz & 7) === 7 && performance.now() - sliceStart > 6) {
        await yieldToPage();
        if (!this.building.has(key)) return;
        sliceStart = performance.now();
      }
    }

    const positions = new Float32Array(n * n * 3);
    const colors = new Float32Array(n * n * 3);
    const shades = new Float32Array(n * n);
    sliceStart = performance.now();
    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        const i = iz * n + ix;
        const wx = x0 + ix * step;
        const wz = z0 + iz * step;
        const h = heights[i];
        positions[i * 3] = wx;
        positions[i * 3 + 1] = h;
        positions[i * 3 + 2] = wz;

        const hx = heights[iz * n + Math.min(n - 1, ix + 1)] - heights[iz * n + Math.max(0, ix - 1)];
        const hz = heights[Math.min(n - 1, iz + 1) * n + ix] - heights[Math.max(0, iz - 1) * n + ix];
        const steep = (100 * Math.hypot(hx, hz)) / (2 * step);

        const [r, g, b] = this.colorAt(wx, wz, h, steep, this.sea?.isSea(wx, wz) ?? false);
        // Curvature: gullies sit below their surroundings, ridges above them.
        // A little shade from the real shape makes a mountainside readable
        // beyond the first hundred metres, where a 5 m grid has no texture.
        const span = 4;
        const hL = heights[iz * n + Math.max(0, ix - span)];
        const hR = heights[iz * n + Math.min(n - 1, ix + span)];
        const hU = heights[Math.max(0, iz - span) * n + ix];
        const hD = heights[Math.min(n - 1, iz + span) * n + ix];
        const hollow = (hL + hR + hU + hD) / 4 - h;
        const shade = Math.max(-0.16, Math.min(0.16, -hollow / 30));
        shades[i] = shade;
        colors[i * 3] = r * (1 + shade);
        colors[i * 3 + 1] = g * (1 + shade);
        colors[i * 3 + 2] = b * (1 + shade);
      }
      if (iz > 0 && (iz & 7) === 7 && performance.now() - sliceStart > 6) {
        await yieldToPage();
        if (!this.building.has(key)) return;
        sliceStart = performance.now();
      }
    }

    // The coarse grid cannot follow a 5 m road: its triangles bridge over the
    // carriageway and rise through the ribbon as wedges of grass. Cells the
    // kerb reaches are split at about 1.25 m, the ground is read again there,
    // and the patch edges follow the coarse neighbours, so no crack opens.
    const k = Math.max(2, Math.min(10, Math.round(step / 1.25)));
    // One cell of border on each side: the neighbour chunk must agree on
    // whether the cells along the shared edge are refined.
    const refined = new Uint8Array((segs + 2) * (segs + 2));
    const cell = (ix: number, iz: number): number => (iz + 1) * (segs + 2) + ix + 1;
    let hasRefined = false;
    for (const shelf of this.hf.shelvesIn(x0 - step, z0 - step, x0 + size + step, z0 + size + step)) {
      const r = shelf.halfWidth + 0.5;
      const ix0 = Math.max(-1, Math.floor((Math.min(shelf.ax, shelf.bx) - r - x0) / step));
      const ix1 = Math.min(segs, Math.floor((Math.max(shelf.ax, shelf.bx) + r - x0) / step));
      const iz0 = Math.max(-1, Math.floor((Math.min(shelf.az, shelf.bz) - r - z0) / step));
      const iz1 = Math.min(segs, Math.floor((Math.max(shelf.az, shelf.bz) + r - z0) / step));
      for (let iz = iz0; iz <= iz1; iz++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          refined[cell(ix, iz)] = 1;
          if (ix >= 0 && iz >= 0 && ix < segs && iz < segs) hasRefined = true;
        }
      }
    }
    const isRefined = (ix: number, iz: number): boolean =>
      ix >= -1 && iz >= -1 && ix <= segs && iz <= segs && refined[cell(ix, iz)] === 1;

    let indices: Uint32Array;
    let outPositions = positions;
    let outColors = colors;
    if (hasRefined) {
      const sub = step / k;
      const capacity = n * n + segs * segs * (k + 1) * (k + 1);
      outPositions = new Float32Array(capacity * 3);
      outColors = new Float32Array(capacity * 3);
      outPositions.set(positions);
      outColors.set(colors);
      let count = n * n;
      const series = segs * k + 1;
      const fine = new Map<number, number>();
      const grid = (ix: number, iz: number): number => heights[iz * n + ix];
      const fineVertex = (cx: number, cz: number, a: number, b: number): number => {
        const gx = cx * k + a;
        const gz = cz * k + b;
        if (gx % k === 0 && gz % k === 0) return (gz / k) * n + gx / k;
        const key = gx * series + gz;
        const hit = fine.get(key);
        if (hit !== undefined) return hit;
        const x = x0 + gx * sub;
        const z = z0 + gz * sub;
        const sea = this.sea?.isSea(x, z) ?? false;
        let h: number;
        if (a === 0 && !isRefined(cx - 1, cz)) {
          h = grid(cx, cz) + (grid(cx, cz + 1) - grid(cx, cz)) * (b / k);
        } else if (a === k && !isRefined(cx + 1, cz)) {
          h = grid(cx + 1, cz) + (grid(cx + 1, cz + 1) - grid(cx + 1, cz)) * (b / k);
        } else if (b === 0 && !isRefined(cx, cz - 1)) {
          h = grid(cx, cz) + (grid(cx + 1, cz) - grid(cx, cz)) * (a / k);
        } else if (b === k && !isRefined(cx, cz + 1)) {
          h = grid(cx, cz + 1) + (grid(cx + 1, cz + 1) - grid(cx, cz + 1)) * (a / k);
        } else {
          const ground = this.hf.terrainAt(x, z) ?? grid(cx, cz);
          h = sea ? ground - 1.2 : ground;
        }
        const rise = (dx: number, dz: number): number =>
          (this.hf.terrainAt(x + dx, z + dz) ?? h) - (this.hf.terrainAt(x - dx, z - dz) ?? h);
        const [r, g, bl] = this.colorAt(x, z, h, 50 * Math.hypot(rise(1, 0), rise(0, 1)), sea);
        const fx = Math.min(n - 1.001, Math.max(0, cx + a / k));
        const fz = Math.min(n - 1.001, Math.max(0, cz + b / k));
        const ix = Math.floor(fx);
        const iz = Math.floor(fz);
        const tx = fx - ix;
        const tz = fz - iz;
        const j = iz * n + ix;
        const shade =
          (1 - tx) * (1 - tz) * shades[j] +
          tx * (1 - tz) * shades[j + 1] +
          (1 - tx) * tz * shades[j + n] +
          tx * tz * shades[j + n + 1];
        outPositions[count * 3] = x;
        outPositions[count * 3 + 1] = h;
        outPositions[count * 3 + 2] = z;
        outColors[count * 3] = r * (1 + shade);
        outColors[count * 3 + 1] = g * (1 + shade);
        outColors[count * 3 + 2] = bl * (1 + shade);
        fine.set(key, count);
        return count++;
      };
      indices = new Uint32Array(segs * segs * k * k * 6);
      let p = 0;
      sliceStart = performance.now();
      for (let iz = 0; iz < segs; iz++) {
        if (iz > 0 && performance.now() - sliceStart > 6) {
          await yieldToPage();
          if (!this.building.has(key)) return;
          sliceStart = performance.now();
        }
        for (let ix = 0; ix < segs; ix++) {
          if (!isRefined(ix, iz)) {
            const a = iz * n + ix;
            const b = a + 1;
            const c = a + n;
            const d = c + 1;
            indices[p++] = a;
            indices[p++] = c;
            indices[p++] = b;
            indices[p++] = b;
            indices[p++] = c;
            indices[p++] = d;
            continue;
          }
          for (let b = 0; b < k; b++) {
            for (let a = 0; a < k; a++) {
              const A = fineVertex(ix, iz, a, b);
              const B = fineVertex(ix, iz, a + 1, b);
              const C = fineVertex(ix, iz, a, b + 1);
              const D = fineVertex(ix, iz, a + 1, b + 1);
              indices[p++] = A;
              indices[p++] = C;
              indices[p++] = B;
              indices[p++] = B;
              indices[p++] = C;
              indices[p++] = D;
            }
          }
        }
      }
      outPositions = outPositions.slice(0, count * 3);
      outColors = outColors.slice(0, count * 3);
      indices = indices.slice(0, p);
    } else {
      indices = new Uint32Array(segs * segs * 6);
      let p = 0;
      for (let iz = 0; iz < segs; iz++) {
        for (let ix = 0; ix < segs; ix++) {
          const a = iz * n + ix;
          const b = a + 1;
          const c = a + n;
          const d = c + 1;
          indices[p++] = a;
          indices[p++] = c;
          indices[p++] = b;
          indices[p++] = b;
          indices[p++] = c;
          indices[p++] = d;
        }
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(outPositions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(outColors, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();

    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.name = `terrain-${key}`;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    this.group.add(mesh);
    this.chunks.set(key, { mesh, geometry });
    this.building.delete(key);
  }

  private colorAt(
    x: number,
    z: number,
    h: number,
    steep: number,
    sea: boolean,
  ): [number, number, number] {
    const surface = this.land.at(x, z);
    const base = surface >= 0 && PALETTE[surface] ? PALETTE[surface] : PALETTE[SURFACE.Grass];
    let [r, g, b] = base;

    // Variation so large areas never look like flat paint.
    const noise = (hash(Math.round(x / 11), Math.round(z / 11)) - 0.5) * 0.09;
    r += noise;
    g += noise * 1.1;
    b += noise * 0.7;

    // A hillside is not one green: broad, drier patches catch the sun. This
    // reads as pasture and rock at a distance, where a single tone left the
    // slope looking like a smooth plastic sheet.
    const patch = (hash(Math.round(x / 37), Math.round(z / 43)) - 0.5) * 2;
    const upland = Math.min(1, Math.max(0, (h - 350) / 1400));
    const dry = patch * 0.075 * upland;
    r += dry;
    g += dry * 0.75;
    b += dry * 0.15;

    // The sea bed, seen through the water: sand and grass must not stay bright
    // green under the waves. A sea cell on the land side of the coast is the
    // beach, not a dark slab of sea bed: the mask is coarser than the water
    // mesh, and these cells used to cut black wedges into the sand.
    const dryCoast = this.sea?.coastLandNear(x, z, 45) ?? false;
    if (sea && !dryCoast && h <= 0.2) {
      const depth = Math.min(1, Math.max(0, (1.5 - h) / 6));
      r += (0.12 - r) * depth;
      g += (0.17 - g) * depth;
      b += (0.19 - b) * depth;
      // A shallow shelf keeps its sand: the water is translucent, the beach
      // continues under the first metres of the sea.
      if (h > -3) {
        const shelf = Math.min(1, Math.max(0, (h + 3) / 3)) * 0.7;
        r += (WET_SAND[0] - r) * shelf;
        g += (WET_SAND[1] - g) * shelf;
        b += (WET_SAND[2] - b) * shelf;
      }
    } else if (this.sea) {
      // Beach along the real coast: the sand fades out from the coastline, so
      // the line on the sand follows the shore instead of a grid cell.
      const shore = this.sea.shoreDistance(x, z, 48);
      if (shore < 42) {
        const t = Math.min(1, Math.max(0, (42 - shore) / 22));
        const band = t * t * (3 - 2 * t);
        const dry = Math.min(1, Math.max(0.35, 1 - Math.abs(h) / 14));
        const mix = band * dry;
        r += (SAND[0] - r) * mix;
        g += (SAND[1] - g) * mix;
        b += (SAND[2] - b) * mix;
      }
    }

    // Under a bridge the ground is the floor of the passage: gravel and stone,
    // not the field that runs above it. Without this the approach embankment
    // showed a green wall inside the underpass. The margin keeps the 8 m mesh
    // from painting green triangles beside the abutments.
    if (this.hf.underpassAt(x, z, 9)) {
      r += (0.3 - r) * 0.85;
      g += (0.29 - g) * 0.85;
      b += (0.27 - b) * 0.85;
    }

    // Steep ground turns to rock. The high slopes get the alpine grass,
    // scree and snow of `alpineGround`, the same rules as the far massifs.
    const rockMix = Math.min(1, Math.max(0, (steep - 38) / 55));
    if (rockMix > 0) {
      r = r + (ROCK[0] - r) * rockMix;
      g = g + (ROCK[1] - g) * rockMix;
      b = b + (ROCK[2] - b) * rockMix;
    }

    return alpineGround([r, g, b], h, x, z, steep, surface === SURFACE.Rock);
  }

  clear(): void {
    for (const chunk of this.chunks.values()) {
      this.group.remove(chunk.mesh);
      chunk.geometry.dispose();
    }
    this.chunks.clear();
    this.building.clear();
    this.pending.length = 0;
    this.queued.clear();
  }

  dispose(): void {
    this.clear();
    this.material.dispose();
  }

  get loadedChunks(): number {
    return this.chunks.size;
  }

  /**
   * Ground radius the near terrain always covers around the rider, wherever the
   * rider stands in its chunk, in metres: the far relief hides inside this
   * reach.
   */
  get coverageRadius(): number {
    return this.quality.viewRadius * CHUNK_SIZE;
  }
}
