// Distant relief: the near terrain stops after a few chunks, so the skyline was
// the edge of the mesh instead of the mountain. This layer builds a coarse
// heightfield from the same real DEM, out to the surrounding massifs, and
// discards the part the near terrain already covers. The result is the real
// ridge line of the valley, not a cut-off hillside.

import * as THREE from 'three';
import { alpineGround } from './alpine';
import { DEM_ZOOM } from './config';
import { ElevationService } from './elevation';
import { GeoPoint, LocalProjection } from './geo';
import { HeightField } from './height';
import { GroundPhotoLoader, WIDE_PHOTO, type GroundPhotoView } from './groundphoto';
import { LandCover, SURFACE } from './landcover';
import { SeaMask } from './seamask';

/** Zoom of the far tiles: 13 m pixels stay cheap over a whole massif. */
const FAR_ZOOM = Math.max(10, DEM_ZOOM - 2);
/** Half size of the far square, in metres. Inside the sky dome and far plane. */
const OUTER = 5600;
/** Sampling step of the far mesh, in metres. */
const STEP = 30;
/**
 * How far the far mesh runs under the near terrain. The hole is cut from the
 * near reach, less this overlap, so the two meshes always meet instead of
 * leaving a ring of sky between them.
 */
const HOLE_OVERLAP = 60;
/** Near heights take over from 1.2 km to this distance, so the two meshes meet. */
const NEAR_BLEND = 3000;
/** Far tiles are fetched over this radius; the mesh stays inside. */
const LOAD_RADIUS = OUTER + 400;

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
const GRASS: [number, number, number] = [0.32, 0.43, 0.2];
const FOREST: [number, number, number] = [0.11, 0.23, 0.12];

function hash(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

function smoothstep(a: number, b: number, v: number): number {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Hand the frame back so the ride keeps rendering between two slices. */
function yieldToPage(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export class DistantRelief {
  readonly group = new THREE.Group();
  private material: THREE.MeshStandardMaterial;
  private mesh: THREE.Mesh | null = null;
  private buildId = 0;
  private preloadKey = '';
  /** Centre of the mesh currently shown, and centre of the latest request. */
  private centerX = 0;
  private centerZ = 0;
  private targetX = 0;
  private targetZ = 0;
  private seaCoast = false;
  private elev = new ElevationService(FAR_ZOOM);
  /** Wide aerial photo of the whole massif on the skyline. */
  private farPhoto = new GroundPhotoLoader(WIDE_PHOTO);
  /** Placeholder bound while no photo is loaded. */
  private photoDummy = (() => {
    const texture = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    texture.needsUpdate = true;
    return texture;
  })();
  private shot = {
    map: { value: this.photoDummy as THREE.Texture },
    on: { value: 0 },
    min: { value: new THREE.Vector2(0, 0) },
    span: { value: 1 },
    lat0: { value: 0 },
    ln: { value: new THREE.Vector2(0, 1) },
    gain: { value: 0.97 },
  };
  /** Mid photo of the valley and inner slopes, shared with the near terrain. */
  private midShot = {
    map: { value: this.photoDummy as THREE.Texture },
    on: { value: 0 },
    min: { value: new THREE.Vector2(0, 0) },
    span: { value: 1 },
    lat0: { value: 0 },
    ln: { value: new THREE.Vector2(0, 1) },
    gain: { value: 0.97 },
  };
  private uniforms = {
    hole: { value: new THREE.Vector2(0, 0) },
    /** Replaced every frame by `update` from the near ground reach. */
    holeRadius: { value: 900 },
    snow: { value: 0 },
    tint: { value: new THREE.Vector3(1, 1, 1) },
  };

  constructor() {
    this.group.name = 'distant-relief';
    this.material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 1,
      metalness: 0,
    });
    // The near terrain is drawn over this layer: cut it around the rider so a
    // far patch never rises through a road, and never fights the close mesh.
    this.material.onBeforeCompile = (shader) => {
      shader.uniforms.uHole = this.uniforms.hole;
      shader.uniforms.uHoleRadius = this.uniforms.holeRadius;
      shader.uniforms.uSnow = this.uniforms.snow;
      shader.uniforms.uTint = this.uniforms.tint;
      shader.uniforms.uFarMap = this.shot.map;
      shader.uniforms.uFarOn = this.shot.on;
      shader.uniforms.uFarMin = this.shot.min;
      shader.uniforms.uFarSpan = this.shot.span;
      shader.uniforms.uFarLat0 = this.shot.lat0;
      shader.uniforms.uFarLn = this.shot.ln;
      shader.uniforms.uFarGain = this.shot.gain;
      shader.uniforms.uMidMap = this.midShot.map;
      shader.uniforms.uMidOn = this.midShot.on;
      shader.uniforms.uMidMin = this.midShot.min;
      shader.uniforms.uMidSpan = this.midShot.span;
      shader.uniforms.uMidLat0 = this.midShot.lat0;
      shader.uniforms.uMidLn = this.midShot.ln;
      shader.uniforms.uMidGain = this.midShot.gain;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vFarWorld;')
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n  vFarWorld = (modelMatrix * vec4(position, 1.0)).xyz;',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\n' +
            'varying vec3 vFarWorld;\n' +
            'uniform vec2 uHole;\n' +
            'uniform float uHoleRadius;\n' +
            'uniform float uSnow;\n' +
            'uniform vec3 uTint;\n' +
            'uniform sampler2D uFarMap;\n' +
            'uniform float uFarOn;\n' +
            'uniform vec2 uFarMin;\n' +
            'uniform float uFarSpan;\n' +
            'uniform float uFarLat0;\n' +
            'uniform vec2 uFarLn;\n' +
            'uniform float uFarGain;\n' +
            'uniform sampler2D uMidMap;\n' +
            'uniform float uMidOn;\n' +
            'uniform vec2 uMidMin;\n' +
            'uniform float uMidSpan;\n' +
            'uniform float uMidLat0;\n' +
            'uniform vec2 uMidLn;\n' +
            'uniform float uMidGain;\n' +
            'float farHash(vec2 p) {\n' +
            '  p = fract(p * vec2(123.34, 456.21));\n' +
            '  p += dot(p, p + 45.32);\n' +
            '  return fract(p.x * p.y);\n' +
            '}\n' +
            'float farNoise(vec2 p) {\n' +
            '  vec2 i = floor(p);\n' +
            '  vec2 f = fract(p);\n' +
            '  vec2 u = f * f * (3.0 - 2.0 * f);\n' +
            '  return mix(mix(farHash(i), farHash(i + vec2(1.0, 0.0)), u.x),\n' +
            '    mix(farHash(i + vec2(0.0, 1.0)), farHash(i + vec2(1.0, 1.0)), u.x), u.y);\n' +
            '}',
        )
        .replace(
          '#include <color_fragment>',
          '#include <color_fragment>\n' +
            '  if (distance(vFarWorld.xz, uHole) < uHoleRadius) discard;\n' +
            '  diffuseColor.rgb *= uTint;\n' +
            '  float farCover = 0.0;\n' +
            '  if (uFarOn > 0.001) {\n' +
            '    float farLat = uFarLat0 - vFarWorld.z / 6371008.8;\n' +
            '    float farLn = log(tan(0.7853981633974483 + farLat * 0.5));\n' +
            '    float farU = (vFarWorld.x - uFarMin.x) / uFarSpan;\n' +
            '    float farV = (farLn - uFarLn.x) / max(1e-6, uFarLn.y);\n' +
            '    if (farU >= 0.0 && farU <= 1.0 && farV >= 0.0 && farV <= 1.0) {\n' +
            '      vec4 shot = texture2D(uFarMap, vec2(farU, farV));\n' +
            '      farCover = smoothstep(0.08, 0.55, shot.a) * uFarOn;\n' +
            '      diffuseColor.rgb = mix(diffuseColor.rgb, shot.rgb * uFarGain, farCover);\n' +
            '    }\n' +
            '  }\n' +
            '  if (uMidOn > 0.001) {\n' +
            '    float midLat = uMidLat0 - vFarWorld.z / 6371008.8;\n' +
            '    float midLn = log(tan(0.7853981633974483 + midLat * 0.5));\n' +
            '    float midU = (vFarWorld.x - uMidMin.x) / uMidSpan;\n' +
            '    float midV = (midLn - uMidLn.x) / max(1e-6, uMidLn.y);\n' +
            '    if (midU >= 0.0 && midU <= 1.0 && midV >= 0.0 && midV <= 1.0) {\n' +
            '      vec4 shot = texture2D(uMidMap, vec2(midU, midV));\n' +
            '      float midCover = smoothstep(0.08, 0.55, shot.a) * uMidOn;\n' +
            '      diffuseColor.rgb = mix(diffuseColor.rgb, shot.rgb * uMidGain, midCover);\n' +
            '      farCover = max(farCover, midCover);\n' +
            '    }\n' +
            '  }\n' +
            '  float farGrain = farNoise(vFarWorld.xz * 0.004) * 0.55 + farNoise(vFarWorld.xz * 0.013) * 0.45;\n' +
            '  diffuseColor.rgb *= mix(0.84 + 0.32 * farGrain, 1.0, farCover);\n' +
            '  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.93, 0.95, 0.99), uSnow);',
        );
    };
    this.material.customProgramCacheKey = () => 'distant-relief-v3';
  }

  /** Snow cover and the season's tint, the same as the near terrain. */
  setEnvironment(snow: number, tint: [number, number, number]): void {
    this.uniforms.snow.value = snow;
    this.uniforms.tint.value.set(tint[0], tint[1], tint[2]);
  }

  /**
   * The rider's position and the ground reach `nearReach` the near terrain
   * always covers around it. The far mesh is cut inside that reach, less a
   * small overlap, so the seam stays hidden whatever the quality. The reduced
   * quality shrinks that reach, and the old fixed hole let the sky show.
   */
  update(x: number, z: number, nearReach: number): void {
    this.uniforms.hole.value.set(x, z);
    this.uniforms.holeRadius.value = Math.max(1, nearReach - HOLE_OVERLAP);
  }

  /**
   * Start fetching the far tiles as soon as the start point is known. They load
   * while the roads and the near ground are built, so the massif appears soon
   * after the ride starts instead of after another network wait.
   */
  preload(lon: number, lat: number): void {
    const key = `${lon.toFixed(4)},${lat.toFixed(4)}`;
    if (key === this.preloadKey) return;
    this.preloadKey = key;
    void this.elev.loadArea(lon, lat, LOAD_RADIUS, undefined, 0);
  }

  /**
   * Build the far relief for a region. The near world is already on screen:
   * the far tiles load in the background, then one mesh replaces the old one.
   */
  build(
    hf: HeightField,
    proj: LocalProjection,
    land: LandCover,
    sea: SeaMask | null,
    centerX = 0,
    centerZ = 0,
  ): void {
    // A new region cancels a build that is still fetching its far tiles.
    this.clear();
    this.centerX = centerX;
    this.centerZ = centerZ;
    this.targetX = centerX;
    this.targetZ = centerZ;
    const id = this.buildId;
    // At the coast the far layer must not fill the sea with a flat green plain:
    // the near water and the empty horizon stay as they are.
    this.seaCoast = !!(sea && sea.coastlines.length > 0);
    if (this.seaCoast) return;
    const geo = proj.toGeo(centerX, centerZ);
    this.loadFarPhoto(proj, centerX, centerZ, id);
    void this.buildMesh(id, hf, proj, land, geo, centerX, centerZ);
  }

  /**
   * Follow the rider: when the far mesh no longer covers the view, build a new
   * one around the rider. The old mesh stays on screen until the new one is
   * ready, so the skyline never blinks out.
   */
  recenter(
    hf: HeightField,
    proj: LocalProjection,
    land: LandCover,
    sea: SeaMask | null,
    x: number,
    z: number,
  ): void {
    if (sea && sea.coastlines.length > 0) {
      this.seaCoast = true;
      return;
    }
    if (this.seaCoast) return;
    if (Math.hypot(x - this.targetX, z - this.targetZ) < OUTER * 0.34) return;
    this.targetX = x;
    this.targetZ = z;
    this.buildId++;
    const id = this.buildId;
    const geo = proj.toGeo(x, z);
    this.preload(geo.lon, geo.lat);
    this.loadFarPhoto(proj, x, z, id);
    void this.buildMesh(id, hf, proj, land, geo, x, z);
  }

  /**
   * Fetch the wide photo around a mesh centre. Photo coordinates are absolute
   * world coordinates, so a photo is always aligned with the ground whatever
   * mesh is on screen: it is kept until the new one is ready.
   */
  private loadFarPhoto(proj: LocalProjection, x: number, z: number, id: number): void {
    this.farPhoto.update(proj, x, z, true, (view) => {
      if (id === this.buildId) this.setFarPhoto(view);
    });
  }

  private setFarPhoto(view: GroundPhotoView): void {
    this.shot.map.value = view.texture;
    this.shot.on.value = 1;
    this.shot.min.value.set(view.x0, view.z0);
    this.shot.span.value = view.span;
    this.shot.lat0.value = view.lat0;
    this.shot.ln.value.set(view.lnSouth, view.lnRange);
  }

  /** Mid photo of the valley and inner slopes, from the depth scene owns. */
  setMidPhoto(view: GroundPhotoView | null): void {
    if (!view) {
      this.midShot.on.value = 0;
      this.midShot.map.value = this.photoDummy;
      return;
    }
    this.midShot.map.value = view.texture;
    this.midShot.on.value = 1;
    this.midShot.min.value.set(view.x0, view.z0);
    this.midShot.span.value = view.span;
    this.midShot.lat0.value = view.lat0;
    this.midShot.ln.value.set(view.lnSouth, view.lnRange);
  }

  private async buildMesh(
    id: number,
    hf: HeightField,
    proj: LocalProjection,
    land: LandCover,
    geo: GeoPoint,
    cx: number,
    cz: number,
  ): Promise<void> {
    try {
      await this.elev.loadArea(geo.lon, geo.lat, LOAD_RADIUS, undefined, 0);
    } catch {
      return;
    }
    if (id !== this.buildId) return;

    const n = Math.round((OUTER * 2) / STEP) + 1;
    const heights = new Float32Array(n * n);
    const nearHeights = new Uint8Array(n * n);
    let missing = 0;
    // The whole massif in one go blocked the main thread for a long stretch
    // right after a world swap: both grid passes hand the frame back in slices.
    let sliceStart = performance.now();
    for (let iz = 0; iz < n; iz++) {
      const z = cz - OUTER + iz * STEP;
      for (let ix = 0; ix < n; ix++) {
        const x = cx - OUTER + ix * STEP;
        const p = proj.toGeo(x, z);
        let h = this.elev.sample(p.lon, p.lat);
        const d = Math.hypot(x - cx, z - cz);
        if (h !== null && d < NEAR_BLEND) {
          // The close DEM (zoom 15) meets the far one (zoom 13) over a wide
          // band: a single seam would show as a ledge along the near chunks.
          const near = hf.rawGroundAt(x, z);
          if (near !== null) {
            nearHeights[iz * n + ix] = 1;
            const w = 1 - smoothstep(1200, NEAR_BLEND, d);
            h = near * w + h * (1 - w);
          }
        }
        if (h === null) {
          missing++;
          h = 0;
        }
        heights[iz * n + ix] = h;
      }
      if (iz > 0 && (iz & 15) === 15 && performance.now() - sliceStart > 6) {
        await yieldToPage();
        if (id !== this.buildId) return;
        sliceStart = performance.now();
      }
    }
    if (missing > n * n * 0.05) return;

    const positions = new Float32Array(n * n * 3);
    const colors = new Float32Array(n * n * 3);
    sliceStart = performance.now();
    for (let iz = 0; iz < n; iz++) {
      const z = cz - OUTER + iz * STEP;
      for (let ix = 0; ix < n; ix++) {
        const x = cx - OUTER + ix * STEP;
        const i = iz * n + ix;
        const h = heights[i];
        positions[i * 3] = x;
        positions[i * 3 + 1] = h;
        positions[i * 3 + 2] = z;

        const hx =
          heights[iz * n + Math.min(n - 1, ix + 1)] -
          heights[iz * n + Math.max(0, ix - 1)];
        const hz =
          heights[Math.min(n - 1, iz + 1) * n + ix] -
          heights[Math.max(0, iz - 1) * n + ix];
        const steep = (100 * Math.hypot(hx, hz)) / (2 * STEP);
        // Curvature: gullies sit below their surroundings, ridges above them.
        // A little shade from the real shape makes the massif readable at a
        // distance, where a 30 m grid has no texture to catch the sun.
        const span = 3;
        const hL = heights[iz * n + Math.max(0, ix - span)];
        const hR = heights[iz * n + Math.min(n - 1, ix + span)];
        const hU = heights[Math.max(0, iz - span) * n + ix];
        const hD = heights[Math.min(n - 1, iz + span) * n + ix];
        const hollow = (hL + hR + hU + hD) / 4 - h;
        const shade = Math.max(-0.16, Math.min(0.16, -hollow / 45));
        const [cr, cg, cb] = this.colorAt(x, z, h, steep, land, nearHeights[i] > 0);
        const r = cr * (1 + shade);
        const g = cg * (1 + shade);
        const b = cb * (1 + shade);
        colors[i * 3] = r;
        colors[i * 3 + 1] = g;
        colors[i * 3 + 2] = b;
      }
      if (iz > 0 && (iz & 15) === 15 && performance.now() - sliceStart > 6) {
        await yieldToPage();
        if (id !== this.buildId) return;
        sliceStart = performance.now();
      }
    }

    const indices = new Uint32Array((n - 1) * (n - 1) * 6);
    let p = 0;
    for (let iz = 0; iz < n - 1; iz++) {
      for (let ix = 0; ix < n - 1; ix++) {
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

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();

    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.name = 'distant-relief-mesh';
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    const old = this.mesh;
    this.group.add(mesh);
    this.mesh = mesh;
    this.centerX = cx;
    this.centerZ = cz;
    if (old) {
      this.group.remove(old);
      old.geometry.dispose();
    }
  }

  private colorAt(
    x: number,
    z: number,
    h: number,
    steep: number,
    land: LandCover,
    near: boolean,
  ): [number, number, number] {
    // Inside the near area the OSM cover is known: use its colour, so the far
    // mesh meets the fields and forests of the close one without a seam.
    const surface = near ? land.at(x, z) : -1;
    const base =
      surface >= 0 && PALETTE[surface] ? PALETTE[surface] : this.altitudeColor(x, z, h);
    let [r, g, b] = base;

    const noise = (hash(Math.round(x / 37), Math.round(z / 37)) - 0.5) * 0.08;
    r += noise;
    g += noise * 1.1;
    b += noise * 0.7;

    // Steep faces turn to rock; high ground turns rocky then snowy, as near.
    // The far massifs are mostly above the tree line: rock takes over sooner
    // than on the close ground, where OSM still knows a meadow from a cliff.
    const rockMix = Math.min(1, Math.max(0, (steep - 35) / 45));
    if (rockMix > 0) {
      r += (ROCK[0] - r) * rockMix;
      g += (ROCK[1] - g) * rockMix;
      b += (ROCK[2] - b) * rockMix;
    }
    // One palette with the near terrain: alpine grass, scree and the summer
    // snow patches, so the massif does not change colour at the seam.
    return alpineGround([r, g, b], h, x, z, steep, surface === SURFACE.Rock);
  }

  /** Colour from altitude alone, for the ground beyond the OSM area. */
  private altitudeColor(x: number, z: number, h: number): [number, number, number] {
    // Forest fills the lower slopes, meadow the high valleys; a little noise
    // breaks the bands without inventing a tree at every point.
    const forest = Math.min(1, Math.max(0, (1850 - h) / 500)) * 0.9;
    const mix = Math.min(1, Math.max(0, hash(Math.round(x / 90), Math.round(z / 90)) * 0.25));
    const t = Math.min(1, forest + mix);
    return [
      GRASS[0] + (FOREST[0] - GRASS[0]) * t,
      GRASS[1] + (FOREST[1] - GRASS[1]) * t,
      GRASS[2] + (FOREST[2] - GRASS[2]) * t,
    ];
  }

  clear(): void {
    this.buildId++;
    this.farPhoto.reset();
    this.shot.on.value = 0;
    this.shot.map.value = this.photoDummy;
    if (this.mesh) {
      this.group.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
  }
}
