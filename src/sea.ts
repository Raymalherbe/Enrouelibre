// The sea surface. The geometry comes from a SeaMask cut by the OSM
// coastlines, so low land behind the coast stays dry; the open sea is extended
// past the loaded data to the horizon. Waves are computed on the GPU from the
// world position, and the surface is rebuilt with each region.

import * as THREE from 'three';
import { SEA_LEVEL, SeaMask } from './seamask';

/** How far the open sea is extended past the loaded coast, in metres. */
const SEA_APRON = 4000;
/** Width of the breaking foam along the shore, in metres. */
const FOAM_WIDTH = 8;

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
          '#include <common>\nuniform float uTime;\nvarying float vSeaCrest;\n' +
            'float seaWave(vec2 p, float t) {\n' +
            '  return sin(p.x * 0.045 + t * 0.9) * 0.30\n' +
            '       + sin(p.y * 0.062 - t * 1.15) * 0.22\n' +
            '       + sin((p.x + p.y) * 0.028 + t * 0.55) * 0.34\n' +
            '       + sin(p.x * 0.23 + t * 1.6) * 0.14\n' +
            '       + sin(p.y * 0.27 - t * 1.9) * 0.10;\n' +
            '}',
        )
        .replace(
          '#include <beginnormal_vertex>',
          '#include <beginnormal_vertex>\n' +
            'vec4 seaBase = modelMatrix * vec4(position, 1.0);\n' +
            'float seaE = 1.5;\n' +
            'float seaHx = seaWave(seaBase.xz + vec2(seaE, 0.0), uTime)\n' +
            '            - seaWave(seaBase.xz - vec2(seaE, 0.0), uTime);\n' +
            'float seaHz = seaWave(seaBase.xz + vec2(0.0, seaE), uTime)\n' +
            '            - seaWave(seaBase.xz - vec2(0.0, seaE), uTime);\n' +
            'objectNormal = normalize(vec3(-1.6 * seaHx / (2.0 * seaE), 1.0, -1.6 * seaHz / (2.0 * seaE)));',
        )
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n' +
            'vec4 seaWorld = modelMatrix * vec4(position, 1.0);\n' +
            'float seaH = seaWave(seaWorld.xz, uTime);\n' +
            'transformed.y += seaH;\n' +
            'vSeaCrest = seaH;',
        );
      // Bands of light on the crests and darker troughs: at a few hundred
      // metres the geometry is sub-pixel, the colour is what reads as waves.
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vSeaCrest;')
        .replace(
          '#include <color_fragment>',
          '#include <color_fragment>\n' +
            'diffuseColor.rgb *= 0.86 + 0.22 * smoothstep(-0.45, 0.65, vSeaCrest);',
        );
    };
    this.material.customProgramCacheKey = () => 'sea-waves-v1';

    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.name = 'sea';
    this.mesh.frustumCulled = false;

    // The foam of the breaking waves: a narrow ribbon on every sea edge that
    // touches the land, with a moving alpha so the line breathes on the sand.
    this.foamMaterial = new THREE.ShaderMaterial({
      uniforms: { uTime: this.uniforms.uTime },
      vertexShader: `
        attribute float aFoam;
        varying float vFoam;
        varying vec2 vWorld;
        void main() {
          vFoam = aFoam;
          vWorld = position.xz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform float uTime;
        varying float vFoam;
        varying vec2 vWorld;
        void main() {
          float pulse = 0.5 + 0.5 * sin(vWorld.x * 0.32 + vWorld.y * 0.24 + uTime * 1.7);
          float alpha = vFoam * (0.42 + 0.5 * pulse);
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
    const foamPositions: number[] = [];
    const foamShore: number[] = [];
    const n = mask.cells;
    const step = mask.step;
    const half = mask.halfSize;
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    const ids = new Int32Array((n + 1) * (n + 1)).fill(-1);

    const vertex = (ix: number, iz: number): number => {
      const key = iz * (n + 1) + ix;
      const known = ids[key];
      if (known >= 0) return known;
      const index = positions.length / 3;
      positions.push(-half + ix * step, SEA_LEVEL, -half + iz * step);
      normals.push(0, 1, 0);
      ids[key] = index;
      return index;
    };

    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        if (!mask.cellIsSea(ix, iz)) continue;
        const a = vertex(ix, iz);
        const b = vertex(ix + 1, iz);
        const c = vertex(ix + 1, iz + 1);
        const d = vertex(ix, iz + 1);
        indices.push(a, c, b, a, d, c);
      }
    }

    // Open sea beyond the loaded data: only where the mask edge is water, so
    // the horizon is sea and no strip of dry land appears past the grid.
    const apron = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number, dx: number, dz: number): void => {
      const base = positions.length / 3;
      for (const [x, z] of [[ax, az], [bx, bz], [cx, cz], [dx, dz]]) {
        positions.push(x, SEA_LEVEL, z);
        normals.push(0, 1, 0);
      }
      indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    };
    for (let i = 0; i < n; i++) {
      const lo = -half + i * step;
      const hi = lo + step;
      if (mask.cellIsSea(0, i)) apron(-half, lo, -half, hi, -half - SEA_APRON, hi, -half - SEA_APRON, lo);
      if (mask.cellIsSea(n - 1, i)) apron(half, lo, half, hi, half + SEA_APRON, hi, half + SEA_APRON, lo);
      if (mask.cellIsSea(i, 0)) apron(lo, -half, hi, -half, hi, -half - SEA_APRON, lo, -half - SEA_APRON);
      if (mask.cellIsSea(i, n - 1)) apron(lo, half, hi, half, hi, half + SEA_APRON, lo, half + SEA_APRON);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geometry.setIndex(indices);
    geometry.computeBoundingSphere();
    this.mesh.geometry = geometry;

    // Foam only where the mask still has land: the far border is open sea.
    const land = (ix: number, iz: number): boolean =>
      ix >= 0 && iz >= 0 && ix < n && iz < n && !mask.cellIsSea(ix, iz);
    const quad = (a: number[], b: number[], c: number[], d: number[]): void => {
      for (const [x, z, shore] of [a, b, c, a, c, d]) {
        foamPositions.push(x, SEA_LEVEL + 0.09, z);
        foamShore.push(shore);
      }
    };
    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        if (!mask.cellIsSea(ix, iz)) continue;
        const x0 = -half + ix * step;
        const x1 = x0 + step;
        const z0 = -half + iz * step;
        const z1 = z0 + step;
        const w = Math.min(FOAM_WIDTH, step);
        if (land(ix, iz - 1)) {
          quad([x0, z0, 1], [x1, z0, 1], [x1, z0 + w, 0], [x0, z0 + w, 0]);
        }
        if (land(ix, iz + 1)) {
          quad([x1, z1, 1], [x0, z1, 1], [x0, z1 - w, 0], [x1, z1 - w, 0]);
        }
        if (land(ix - 1, iz)) {
          quad([x0, z1, 1], [x0, z0, 1], [x0 + w, z0, 0], [x0 + w, z1, 0]);
        }
        if (land(ix + 1, iz)) {
          quad([x1, z0, 1], [x1, z1, 1], [x1 - w, z1, 0], [x1 - w, z0, 0]);
        }
      }
    }
    const foamGeometry = new THREE.BufferGeometry();
    foamGeometry.setAttribute('position', new THREE.Float32BufferAttribute(foamPositions, 3));
    foamGeometry.setAttribute('aFoam', new THREE.Float32BufferAttribute(foamShore, 1));
    foamGeometry.computeBoundingSphere();
    this.foam.geometry = foamGeometry;
  }

  /** Advance the waves; the geometry is fixed for the loaded region. */
  update(dt: number): void {
    this.time += Math.max(0, Math.min(0.1, dt));
    this.uniforms.uTime.value = this.time;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.foam.geometry.dispose();
    this.material.dispose();
    this.foamMaterial.dispose();
  }
}
