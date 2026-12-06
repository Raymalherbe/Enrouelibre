// Rain and snow around the rider: a few hundred points, moved every frame and
// wrapped in a box that follows the camera. No texture, no download.

import * as THREE from 'three';

const COUNT = 900;
const BOX = 46;
const TOP = 26;

function wrap(value: number, centre: number): number {
  const half = BOX / 2;
  const start = centre - half;
  return start + ((((value - start) % BOX) + BOX) % BOX);
}

function wrapY(value: number, centre: number): number {
  const floor = centre - 7;
  return floor + ((((value - floor) % TOP) + TOP) % TOP);
}

export class WeatherFx {
  readonly group = new THREE.Group();
  private rain: THREE.LineSegments;
  private snow: THREE.Points;
  private rainPos: Float32Array;
  private snowPos: Float32Array;
  private mode: 'none' | 'rain' | 'snow' = 'none';
  private time = 0;

  constructor() {
    this.rainPos = new Float32Array(COUNT * 6);
    this.snowPos = new Float32Array(COUNT * 3);
    for (let i = 0; i < COUNT; i++) {
      this.snowPos[i * 3] = (Math.random() - 0.5) * BOX;
      this.snowPos[i * 3 + 1] = (Math.random() - 0.5) * TOP;
      this.snowPos[i * 3 + 2] = (Math.random() - 0.5) * BOX;
      this.rainPos[i * 6] = (Math.random() - 0.5) * BOX;
      this.rainPos[i * 6 + 1] = (Math.random() - 0.5) * TOP;
      this.rainPos[i * 6 + 2] = (Math.random() - 0.5) * BOX;
      this.rainPos[i * 6 + 3] = this.rainPos[i * 6] + 0.05;
      this.rainPos[i * 6 + 4] = this.rainPos[i * 6 + 1] - 0.7;
      this.rainPos[i * 6 + 5] = this.rainPos[i * 6 + 2];
    }

    const rainGeometry = new THREE.BufferGeometry();
    rainGeometry.setAttribute('position', new THREE.BufferAttribute(this.rainPos, 3));
    this.rain = new THREE.LineSegments(
      rainGeometry,
      new THREE.LineBasicMaterial({
        color: 0x9fb4c8,
        transparent: true,
        opacity: 0.45,
        depthWrite: false,
      }),
    );
    this.rain.frustumCulled = false;
    this.rain.visible = false;

    const snowGeometry = new THREE.BufferGeometry();
    snowGeometry.setAttribute('position', new THREE.BufferAttribute(this.snowPos, 3));
    this.snow = new THREE.Points(
      snowGeometry,
      new THREE.PointsMaterial({
        color: 0xf4f8ff,
        map: makeFlakeTexture(),
        size: 0.18,
        transparent: true,
        opacity: 0.9,
        alphaTest: 0.02,
        depthWrite: false,
        sizeAttenuation: true,
      }),
    );
    this.snow.frustumCulled = false;
    this.snow.visible = false;

    this.group.add(this.rain, this.snow);
    this.group.visible = false;
    this.group.name = 'weather';
  }

  setMode(mode: 'none' | 'rain' | 'snow'): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.group.visible = mode !== 'none';
    this.rain.visible = mode === 'rain';
    this.snow.visible = mode === 'snow';
  }

  /** Move the drops or the flakes around the camera, one frame. */
  update(dt: number, x: number, y: number, z: number): void {
    if (this.mode === 'none') return;
    const step = Math.min(dt, 0.1);
    this.time += step;

    if (this.mode === 'rain') {
      const fall = 17 * step;
      const drift = 1.6 * step;
      for (let i = 0; i < COUNT; i++) {
        const k = i * 6;
        const px = wrap(this.rainPos[k] + drift, x);
        // Wrap on the whole column: the drops start near the origin, a
        // thousand metres below the mountain, and only a modulo brings them
        // around the camera.
        const py = wrapY(this.rainPos[k + 1] - fall, y);
        const pz = wrap(this.rainPos[k + 2], z);
        this.rainPos[k] = px;
        this.rainPos[k + 1] = py;
        this.rainPos[k + 2] = pz;
        this.rainPos[k + 3] = px + 0.05;
        this.rainPos[k + 4] = py - 0.7;
        this.rainPos[k + 5] = pz;
      }
      (this.rain.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate =
        true;
    } else {
      const fall = 1.5 * step;
      for (let i = 0; i < COUNT; i++) {
        const k = i * 3;
        const sway = Math.sin(this.time * 0.9 + i * 0.7) * 0.9 * step;
        this.snowPos[k] = wrap(this.snowPos[k] + sway, x);
        this.snowPos[k + 1] = wrapY(this.snowPos[k + 1] - fall, y);
        this.snowPos[k + 2] = wrap(this.snowPos[k + 2] + sway * 0.5, z);
      }
      (this.snow.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate =
        true;
    }
  }

  dispose(): void {
    this.rain.geometry.dispose();
    (this.rain.material as THREE.Material).dispose();
    this.snow.geometry.dispose();
    const material = this.snow.material as THREE.PointsMaterial;
    material.map?.dispose();
    material.dispose();
  }
}

/** A round, soft flake: untextured points would be little white squares. */
function makeFlakeTexture(): THREE.CanvasTexture {
  const size = 32;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.55, 'rgba(255,255,255,0.8)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
