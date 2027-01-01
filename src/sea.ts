// The sea surface. The geometry is cut by the real OSM coastlines, so a beach
// follows the coast and not the cells of a grid; the open sea is extended past
// the loaded data to the horizon. Waves are computed on the GPU from the world
// position: small on the sand, full swell offshore. The surface is rebuilt with
// each region.

import * as THREE from 'three';
import { WorldPoint } from './geo';
import { resamplePolyline } from './polyline';
import { SEA_LEVEL, SeaMask } from './seamask';

/** How far the open sea is extended past the loaded coast, in metres. */
const SEA_APRON = 4000;
/** Width of the breaking foam along the shore, in metres. */
const FOAM_WIDTH = 8;
/** Waves reach full height this far from the coast, in metres. */
const WAVE_REACH = 110;

/** Shared swell used by the sea and by its foam. */
const WAVE_GLSL = `
  float seaWave(vec2 p, float t) {
    float h = sin(dot(p, vec2(0.032, 0.018)) + t * 0.85) * 0.42;
    h += sin(dot(p, vec2(-0.014, 0.041)) - t * 1.05) * 0.30;
    h += sin(dot(p, vec2(0.061, -0.047)) + t * 1.35) * 0.18;
    h += sin(dot(p, vec2(0.12, 0.09)) - t * 2.1) * 0.07;
    h += sin(dot(p, vec2(-0.09, 0.13)) + t * 2.6) * 0.05;
    return h;
  }
  float seaAmp(float shore) {
    // The crests flatten on the sand and keep clear of the beach.
    return mix(0.06, 1.0, shore);
  }
`;

export class SeaLayer {
  readonly group = new THREE.Group();
  private mesh: THREE.Mesh;
  private foam: THREE.Mesh;
  private material: THREE.MeshStandardMaterial;
  private foamMaterial: THREE.ShaderMaterial;
  private uniforms = { uTime: { value: 0 } };
  private time = 0;

  constructor() {
    const geometry = new THREE.BufferGeometry();
    this.material = new THREE.MeshStandardMaterial({
      color: 0x2f6d8c,
      roughness: 0.55,
      metalness: 0.0,
      emissive: 0x081a24,
      emissiveIntensity: 0.35,
      transparent: true,
      opacity: 0.93,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.material.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.uniforms.uTime;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform float uTime;\nattribute float aShore;\n' +
            'varying float vSeaCrest;\nvarying float vShore;\nvarying vec3 vSeaWorld;\n' +
            WAVE_GLSL,
        )
        .replace(
          '#include <beginnormal_vertex>',
          '#include <beginnormal_vertex>\n' +
            'vec4 seaBase = modelMatrix * vec4(position, 1.0);\n' +
            'float seaE = 1.5;\n' +
            'float seaA = seaAmp(aShore);\n' +
            'float seaHx = seaWave(seaBase.xz + vec2(seaE, 0.0), uTime)\n' +
            '            - seaWave(seaBase.xz - vec2(seaE, 0.0), uTime);\n' +
            'float seaHz = seaWave(seaBase.xz + vec2(0.0, seaE), uTime)\n' +
            '            - seaWave(seaBase.xz - vec2(0.0, seaE), uTime);\n' +
            'objectNormal = normalize(vec3(-1.6 * seaA * seaHx / (2.0 * seaE), 1.0, -1.6 * seaA * seaHz / (2.0 * seaE)));',
        )
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n' +
            'vec4 seaWorld = modelMatrix * vec4(position, 1.0);\n' +
            'float seaH = seaWave(seaWorld.xz, uTime) * seaAmp(aShore);\n' +
            'transformed.y += seaH;\n' +
            'vSeaCrest = seaH;\n' +
            'vShore = aShore;\n' +
            'vSeaWorld = seaWorld.xyz;',
        );
      // Bands of light on the crests, a turquoise shallow and a darker open
      // sea: at a few hundred metres the geometry is sub-pixel, the colour is
      // what reads as water. Small ripples are added in the fragment shader.
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform float uTime;\n' +
            'varying float vSeaCrest;\nvarying float vShore;\nvarying vec3 vSeaWorld;',
        )
        .replace(
          '#include <normal_fragment_begin>',
          '#include <normal_fragment_begin>\n' +
            'float seaRip = sin(vSeaWorld.x * 0.33 + uTime * 2.0)\n' +
            '             * sin(vSeaWorld.z * 0.29 - uTime * 1.5);\n' +
            'normal.x += seaRip * 0.05 * smoothstep(0.05, 0.35, vShore);\n' +
            'normal.z += cos(vSeaWorld.z * 0.37 + uTime * 1.7) * 0.04\n' +
            '          * smoothstep(0.05, 0.35, vShore);\n' +
            'normal = normalize(normal);',
        )
        .replace(
          '#include <color_fragment>',
          '#include <color_fragment>\n' +
            'float seaShore = smoothstep(0.0, 0.55, vShore);\n' +
            'diffuseColor.rgb = mix(vec3(0.25, 0.55, 0.55), diffuseColor.rgb, seaShore);\n' +
            'float seaCap = smoothstep(0.52, 0.98, vSeaCrest) * smoothstep(0.25, 0.7, vShore);\n' +
            'diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.90, 0.95, 0.95), seaCap * 0.32);\n' +
            'diffuseColor.rgb *= 0.88 + 0.2 * smoothstep(-0.6, 0.8, vSeaCrest);',
        );
    };
    this.material.customProgramCacheKey = () => 'sea-waves-v2';

    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.name = 'sea';
    this.mesh.frustumCulled = false;

    // The foam of the breaking waves: a ribbon on the real coastline, with a
    // moving alpha so the line breathes on the sand.
    this.foamMaterial = new THREE.ShaderMaterial({
      uniforms: { uTime: this.uniforms.uTime },
      vertexShader: `
        attribute float aFoam;
        attribute float aShore;
        varying float vFoam;
        varying float vShore;
        varying vec2 vWorld;
        uniform float uTime;
        ${WAVE_GLSL}
        void main() {
          vFoam = aFoam;
          vShore = aShore;
          vWorld = position.xz;
          vec3 p = position;
          p.y += seaWave(p.xz, uTime) * seaAmp(aShore);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform float uTime;
        varying float vFoam;
        varying float vShore;
        varying vec2 vWorld;
        void main() {
          float pulse = 0.5 + 0.30 * sin(vWorld.x * 0.32 + vWorld.y * 0.24 + uTime * 1.7);
          pulse += 0.20 * sin(vWorld.x * 0.11 - vWorld.y * 0.17 - uTime * 0.9);
          float alpha = vFoam * (0.28 + 0.55 * clamp(pulse, 0.0, 1.0));
          if (alpha < 0.02) discard;
          gl_FragColor = vec4(0.94, 0.97, 0.96, alpha);
        }`,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.foam = new THREE.Mesh(new THREE.BufferGeometry(), this.foamMaterial);
    this.foam.name = 'sea-foam';
    // Both are transparent: draw the sea first, then the foam on top, or the
    // water hides the white line it is supposed to break against the sand.
    this.mesh.renderOrder = 1;
    this.foam.renderOrder = 2;
    this.foam.frustumCulled = false;
    this.group.name = 'sea';
    this.group.add(this.mesh, this.foam);
    this.group.visible = false;
  }

  /** Cut the water surface for a loaded region from its coastline mask. */
  build(mask: SeaMask): void {
    this.mesh.geometry.dispose();
    this.foam.geometry.dispose();
    const n = mask.cells;
    const step = mask.step;
    const half = mask.halfSize;
    const positions: number[] = [];
    const shores: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];

    // Distance to the coast, in cells: waves shrink on the beach. A land or
    // wall cell is the coast; the sea cells are flooded from there.
    const shoreCells = new Int32Array(n * n).fill(-1);
    const queue: number[] = [];
    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        if (mask.cellIsSea(ix, iz)) continue;
        shoreCells[iz * n + ix] = 0;
        queue.push(iz * n + ix);
      }
    }
    for (let head = 0; head < queue.length; head++) {
      const i = queue[head];
      const ix = i % n;
      const iz = (i / n) | 0;
      const d = shoreCells[i] + 1;
      for (const [jx, jz] of [
        [ix - 1, iz],
        [ix + 1, iz],
        [ix, iz - 1],
        [ix, iz + 1],
      ]) {
        if (jx < 0 || jz < 0 || jx >= n || jz >= n) continue;
        if (!mask.cellIsSea(jx, jz)) continue;
        const j = jz * n + jx;
        if (shoreCells[j] >= 0) continue;
        shoreCells[j] = d;
        queue.push(j);
      }
    }
    const shoreOf = (x: number, z: number): number => {
      const ix = Math.floor((x - mask.centerX + half) / step);
      const iz = Math.floor((z - mask.centerZ + half) / step);
      if (ix < 0 || iz < 0 || ix >= n || iz >= n) return 1;
      const d = shoreCells[iz * n + ix];
      if (d < 0) return 1;
      return Math.min(1, (d * step) / WAVE_REACH);
    };

    // The sea cell is cut by the coastline: a straight edge in the middle of a
    // cell used to make the whole coast look like a staircase. The wall cells
    // (the thin band the flood fill keeps free) fill the last metres to the
    // sand once they touch open water.
    const waterSide = (
      ax: number,
      az: number,
      bx: number,
      bz: number,
      x: number,
      z: number,
    ): number => (bx - ax) * (z - az) - (bz - az) * (x - ax);

    const crossing = (
      ax: number,
      az: number,
      bx: number,
      bz: number,
      x0: number,
      z0: number,
      x1: number,
      z1: number,
    ): boolean => {
      // Liang-Barsky: does the segment really intersect the cell?
      let t0 = 0;
      let t1 = 1;
      const dx = bx - ax;
      const dz = bz - az;
      const tests: Array<[number, number]> = [
        [-dx, ax - x0],
        [dx, x1 - ax],
        [-dz, az - z0],
        [dz, z1 - az],
      ];
      for (const [p, q] of tests) {
        if (Math.abs(p) < 1e-12) {
          if (q < 0) return false;
          continue;
        }
        const r = q / p;
        if (p < 0) {
          if (r > t1) return false;
          if (r > t0) t0 = r;
        } else {
          if (r < t0) return false;
          if (r < t1) t1 = r;
        }
      }
      return true;
    };

    const clipped = (
      poly: WorldPoint[],
      ax: number,
      az: number,
      bx: number,
      bz: number,
    ): WorldPoint[] => {
      const out: WorldPoint[] = [];
      for (let i = 0; i < poly.length; i++) {
        const p = poly[i];
        const q = poly[(i + 1) % poly.length];
        const sp = waterSide(ax, az, bx, bz, p.x, p.z);
        const sq = waterSide(ax, az, bx, bz, q.x, q.z);
        if (sp >= 0) out.push(p);
        if ((sp >= 0) !== (sq >= 0)) {
          const t = sp / (sp - sq);
          out.push({ x: p.x + (q.x - p.x) * t, z: p.z + (q.z - p.z) * t });
        }
      }
      return out;
    };

    const nearSea = (ix: number, iz: number): boolean => {
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (mask.cellIsSea(ix + dx, iz + dz)) return true;
        }
      }
      return false;
    };

    const addPoint = (x: number, z: number, shore: number): number => {
      const index = positions.length / 3;
      positions.push(x, SEA_LEVEL, z);
      shores.push(shore);
      normals.push(0, 1, 0);
      return index;
    };

    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        const sea = mask.cellIsSea(ix, iz);
        const x0 = mask.centerX - half + ix * step;
        const z0 = mask.centerZ - half + iz * step;
        const x1 = x0 + step;
        const z1 = z0 + step;
        // Find the nearest coast segment, crossing the cell or not: the mask
        // keeps a one-cell wall along the coast, and those cells must still
        // carry water up to the sand. Without them a band of dark sea bed
        // showed between the water mesh and the beach.
        const segments = mask.coastSegmentsNear(x0, z0, x1, z1);
        const cx = (x0 + x1) / 2;
        const cz = (z0 + z1) / 2;
        let cut: (typeof segments)[number] | null = null;
        let best = Infinity;
        for (const s of segments) {
          const vx = s.bx - s.ax;
          const vz = s.bz - s.az;
          const len2 = vx * vx + vz * vz || 1;
          let t = ((cx - s.ax) * vx + (cz - s.az) * vz) / len2;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const d = Math.hypot(cx - (s.ax + vx * t), cz - (s.az + vz * t));
          if (d < best) {
            best = d;
            cut = s;
          }
        }
        if (!sea) {
          if (!nearSea(ix, iz) || !cut) continue;
          if (waterSide(cut.ax, cut.az, cut.bx, cut.bz, cx, cz) < 0) continue;
        }
        let poly: WorldPoint[] = [
          { x: x0, z: z0 },
          { x: x1, z: z0 },
          { x: x1, z: z1 },
          { x: x0, z: z1 },
        ];
        // One cut per cell: the nearest segment. Cutting with every segment
        // that crosses the cell made their half-planes an intersection, and
        // at a bend it erased the water corner the cell should keep.
        if (cut && crossing(cut.ax, cut.az, cut.bx, cut.bz, x0, z0, x1, z1)) {
          poly = clipped(poly, cut.ax, cut.az, cut.bx, cut.bz);
        }
        if (poly.length < 3) continue;
        const base = positions.length / 3;
        // A cut vertex lies on the sand: no wave there. Interior corners keep
        // the distance of their cell.
        for (const p of poly) {
          const onCorner =
            (p.x === x0 || p.x === x1) && (p.z === z0 || p.z === z1);
          addPoint(p.x, p.z, onCorner ? shoreOf(p.x, p.z) : 0);
        }
        // Clockwise seen from above in XZ, so the right order for a face that
        // points up: the old fan faced down and the double-sided material lit
        // the whole surface with a flipped normal, which rendered it black.
        for (let i = 1; i + 1 < poly.length; i++) {
          indices.push(base, base + i + 1, base + i);
        }
      }
    }

    // Open sea beyond the loaded data: only where the mask edge is water, so
    // the horizon is sea and no strip of dry land appears past the grid.
    const apron = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number, dx: number, dz: number): void => {
      const base = addPoint(ax, az, 1);
      addPoint(bx, bz, 1);
      addPoint(cx, cz, 1);
      addPoint(dx, dz, 1);
      indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    };
    const left = mask.centerX - half;
    const right = mask.centerX + half;
    const top = mask.centerZ - half;
    const bottom = mask.centerZ + half;
    for (let i = 0; i < n; i++) {
      const lo = top + i * step;
      const hi = lo + step;
      const lox = left + i * step;
      const hix = lox + step;
      if (mask.cellIsSea(0, i)) apron(left, lo, left, hi, left - SEA_APRON, hi, left - SEA_APRON, lo);
      if (mask.cellIsSea(n - 1, i)) apron(right, lo, right, hi, right + SEA_APRON, hi, right + SEA_APRON, lo);
      if (mask.cellIsSea(i, 0)) apron(lox, top, hix, top, hix, top - SEA_APRON, lox, top - SEA_APRON);
      if (mask.cellIsSea(i, n - 1)) apron(lox, bottom, hix, bottom, hix, bottom + SEA_APRON, lox, bottom + SEA_APRON);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geometry.setAttribute('aShore', new THREE.Float32BufferAttribute(shores, 1));
    geometry.setIndex(indices);
    geometry.computeBoundingSphere();
    this.mesh.geometry = geometry;

    // Foam on the real coastline, not on the edges of the mask: a ribbon as
    // wide as a breaking wave, its outer edge uneven so the line never reads
    // as a ruler on the sand.
    const foamPositions: number[] = [];
    const foamShore: number[] = [];
    const foamWidth: number[] = [];
    const waveAway = (x: number, z: number, rx: number, rz: number): boolean =>
      mask.isSea(x + rx * 8, z + rz * 8) ||
      mask.isSea(x + rx * (8 + step), z + rz * (8 + step));
    for (const line of mask.coastlines) {
      const pts = resamplePolyline([...line], 2.5);
      if (pts.length < 2) continue;
      const stations: Array<{
        x: number;
        z: number;
        rx: number;
        rz: number;
        width: number;
      }> = [];
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const prev = pts[Math.max(0, i - 1)];
        const next = pts[Math.min(pts.length - 1, i + 1)];
        let tx = next.x - prev.x;
        let tz = next.z - prev.z;
        const tl = Math.hypot(tx, tz) || 1;
        tx /= tl;
        tz /= tl;
        // Water is on the right of a coastline: right = (-tz, tx).
        const rx = -tz;
        const rz = tx;
        if (!waveAway(p.x, p.z, rx, rz)) continue;
        const wobble = 0.72 + 0.28 * Math.sin(p.x * 0.07 + p.z * 0.05 + i * 0.31);
        stations.push({ x: p.x, z: p.z, rx, rz, width: FOAM_WIDTH * wobble });
      }
      for (let i = 0; i + 1 < stations.length; i++) {
        const a = stations[i];
        const b = stations[i + 1];
        const inner = (s: typeof a, off: number): [number, number] => [
          s.x + s.rx * off,
          s.z + s.rz * off,
        ];
        const [ax, az] = inner(a, 0.2);
        const [bx, bz] = inner(b, 0.2);
        const [cx, cz] = inner(b, b.width);
        const [dx, dz] = inner(a, a.width);
        const quad: Array<[number, number, number, number]> = [
          [ax, az, 1, 0],
          [bx, bz, 1, 0],
          [cx, cz, 0, 0.35],
          [ax, az, 1, 0],
          [cx, cz, 0, 0.35],
          [dx, dz, 0, 0.35],
        ];
        for (const [x, z, foam, shore] of quad) {
          foamPositions.push(x, SEA_LEVEL + 0.06, z);
          foamShore.push(foam);
          foamWidth.push(shore);
        }
      }
    }
    const foamGeometry = new THREE.BufferGeometry();
    foamGeometry.setAttribute('position', new THREE.Float32BufferAttribute(foamPositions, 3));
    foamGeometry.setAttribute('aFoam', new THREE.Float32BufferAttribute(foamShore, 1));
    foamGeometry.setAttribute('aShore', new THREE.Float32BufferAttribute(foamWidth, 1));
    foamGeometry.computeBoundingSphere();
    this.foam.geometry = foamGeometry;
  }

  /** Free the water mesh while no region is loaded; build() makes a new one. */
  clear(): void {
    this.mesh.geometry.dispose();
    this.foam.geometry.dispose();
    this.mesh.geometry = new THREE.BufferGeometry();
    this.foam.geometry = new THREE.BufferGeometry();
    this.group.visible = false;
  }

  /** Advance the waves; the geometry is fixed for the loaded region. */
  update(dt: number): void {
    this.time += Math.max(0, Math.min(0.1, dt));
    this.uniforms.uTime.value = this.time;
  }

  dispose(): void {
    this.clear();
    this.material.dispose();
    this.foamMaterial.dispose();
  }
}
