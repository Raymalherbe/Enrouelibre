// The rider preview of the start screen's Personnalisation tab: the same 3D
// cyclist, alone on a small stage, turned in every direction by dragging,
// pinching or twisting. Colours are repainted in place; the model is only
// rebuilt when the height or the wheel size really changes.

import * as THREE from 'three';
import { Cyclist } from './cyclist';
import { bodyScale, RiderProfile } from './rider';

/** Changes with every field a repaint handles, so a drag never repaints for nothing. */
function colourKey(profile: RiderProfile): string {
  return [
    profile.jersey,
    profile.shorts,
    profile.socks,
    profile.shoes,
    profile.frame,
    profile.rim,
    profile.hairColour,
    profile.hairLength,
    profile.beardColour,
    profile.beardLength,
    profile.glassesColour,
    profile.glasses,
  ].join('|');
}

export class RiderPreview {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private cyclist: Cyclist;
  private helmet: THREE.Object3D | null = null;
  private glasses: THREE.Object3D | null = null;
  private jersey: THREE.Texture | null = null;
  private socks: THREE.Texture | null = null;
  private ground: THREE.Mesh;
  private ring: THREE.Mesh;
  private shadow: THREE.Mesh;
  private target = new THREE.Vector3(0, 0.88, -0.02);
  /** Horizontal and vertical angles of the camera around the rider. */
  private yaw = 0.85;
  private pitch = 0.17;
  private distance = 4;
  private colours = '';
  /** Travelled distance, only used to pedal and spin the wheels. */
  private travelled = 0;
  private clock = new THREE.Clock();
  private frame = 0;
  private lastX = 0;
  private lastY = 0;
  private dragging = false;
  private fingers = new Map<number, { x: number; y: number }>();
  private spread = 0;
  private angle = 0;
  private listeners: Array<() => void> = [];

  constructor(
    private canvas: HTMLCanvasElement,
    profile: RiderProfile,
  ) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.shadowMap.enabled = false;
    // Same tone mapping as the ride, so the kit looks identical in both.
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.scene.background = new THREE.Color('#101a24');

    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 60);

    const hemi = new THREE.HemisphereLight(0xdfe9f5, 0x243040, 1.7);
    this.scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 2.3);
    key.position.set(2.4, 4, 2.6);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0x8fd0ff, 1.15);
    rim.position.set(-3, 2.2, -2.5);
    this.scene.add(rim);
    // A low fill from the front, so the face is never a silhouette.
    const fill = new THREE.DirectionalLight(0xffe8cf, 0.5);
    fill.position.set(0.4, 1.2, -3);
    this.scene.add(fill);

    this.ground = new THREE.Mesh(
      new THREE.CircleGeometry(2.2, 56),
      new THREE.MeshStandardMaterial({ color: 0x22303f, roughness: 0.9, metalness: 0.05 }),
    );
    this.ground.rotation.x = -Math.PI / 2;
    this.scene.add(this.ground);
    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(2.2, 2.28, 72),
      new THREE.MeshBasicMaterial({ color: 0x2f465c, side: THREE.DoubleSide }),
    );
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.position.y = 0.002;
    this.scene.add(this.ring);

    // Soft contact shadow, like the one under the bike on the road: it grounds
    // the model on the stage instead of leaving it floating.
    this.shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(1.6, 2.2),
      new THREE.MeshBasicMaterial({
        map: makeShadowTexture(),
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
      }),
    );
    this.shadow.rotation.x = -Math.PI / 2;
    this.shadow.position.y = 0.004;
    this.scene.add(this.shadow);

    this.cyclist = new Cyclist(profile);
    this.scene.add(this.cyclist.group);

    this.bindPointer();
    this.resize();
    this.loop();
  }

  /** New colours, height or wheels: repaint in place when nothing moved. */
  setProfile(profile: RiderProfile): void {
    // A tall rider stands higher: the view follows, or the head leaves the
    // stage when the height slider goes up.
    this.target.y = 0.88 * bodyScale(profile);
    this.placeCamera();
    if (this.cyclist.matchesGeometry(profile)) {
      this.setColours(profile);
      return;
    }
    this.scene.remove(this.cyclist.group);
    this.cyclist.dispose();
    this.cyclist = new Cyclist(profile);
    this.cyclist.setCustomHelmet(this.helmet);
    this.cyclist.setCustomGlasses(this.glasses);
    this.cyclist.setJerseyTexture(this.jersey);
    this.cyclist.setSockTexture(this.socks);
    this.colours = colourKey(profile);
    this.scene.add(this.cyclist.group);
  }

  /** Wear a downloaded helmet, or the modelled one when given null. */
  setHelmet(model: THREE.Object3D | null): void {
    this.helmet = model;
    this.cyclist.setCustomHelmet(model);
  }

  /** Wear downloaded glasses, or the drawn pair when given null. */
  setGlasses(model: THREE.Object3D | null): void {
    this.glasses = model;
    this.cyclist.setCustomGlasses(model);
  }

  /** Wear a downloaded jersey, or the plain one when given null. */
  setJersey(texture: THREE.Texture | null): void {
    this.jersey = texture;
    this.cyclist.setJerseyTexture(texture);
  }

  /** Wear downloaded socks, or the plain colour when given null. */
  setSocks(texture: THREE.Texture | null): void {
    this.socks = texture;
    this.cyclist.setSockTexture(texture);
  }

  /** Paint the kit and the bike without rebuilding the model. */
  setColours(profile: RiderProfile): void {
    const key = colourKey(profile);
    if (key === this.colours) return;
    this.colours = key;
    this.cyclist.setColours(profile);
  }

  /** Called when the tab becomes visible again: the canvas may have been 0×0. */
  resize(): void {
    const width = this.canvas.clientWidth || this.canvas.parentElement?.clientWidth || 300;
    const height = this.canvas.clientHeight || this.canvas.parentElement?.clientHeight || 240;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
    this.placeCamera();
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.listeners.forEach((off) => off());
    this.listeners = [];
    this.cyclist.dispose();
    for (const mesh of [this.ground, this.ring, this.shadow]) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    this.renderer.dispose();
    // Hand the GPU memory back at once: the ride needs it for its own world.
    this.renderer.forceContextLoss();
  }

  private placeCamera(): void {
    const cos = Math.cos(this.pitch);
    this.camera.position.set(
      this.target.x + Math.sin(this.yaw) * cos * this.distance,
      this.target.y + Math.sin(this.pitch) * this.distance,
      this.target.z + Math.cos(this.yaw) * cos * this.distance,
    );
    this.camera.lookAt(this.target);
  }

  private bindPointer(): void {
    const el = this.canvas;

    /** Distance and screen angle between the first two fingers down. */
    const measure = () => {
      const [a, b] = [...this.fingers.values()];
      return {
        spread: Math.hypot(a.x - b.x, a.y - b.y),
        angle: Math.atan2(b.y - a.y, b.x - a.x),
      };
    };

    const down = (event: PointerEvent) => {
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        /* a pointer that is already gone cannot be captured */
      }
      this.fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      this.dragging = this.fingers.size === 1;
      this.lastX = event.clientX;
      this.lastY = event.clientY;
      if (this.fingers.size === 2) {
        const m = measure();
        this.spread = m.spread;
        this.angle = m.angle;
      }
    };

    const move = (event: PointerEvent) => {
      const point = this.fingers.get(event.pointerId);
      if (!point) return;
      point.x = event.clientX;
      point.y = event.clientY;

      // Two fingers: pinch to zoom, twist to turn the rider.
      if (this.fingers.size >= 2) {
        const m = measure();
        if (this.spread > 10 && m.spread > 10) {
          this.distance = Math.max(2.1, Math.min(6.5, this.distance * (this.spread / m.spread)));
          let delta = m.angle - this.angle;
          if (delta > Math.PI) delta -= Math.PI * 2;
          if (delta < -Math.PI) delta += Math.PI * 2;
          this.yaw -= delta * 1.4;
        }
        this.spread = m.spread;
        this.angle = m.angle;
        this.placeCamera();
        return;
      }

      if (!this.dragging) return;
      const dx = event.clientX - this.lastX;
      const dy = event.clientY - this.lastY;
      this.lastX = event.clientX;
      this.lastY = event.clientY;
      this.yaw -= dx * 0.012;
      this.pitch = Math.max(-1.25, Math.min(1.25, this.pitch + dy * 0.01));
      this.placeCamera();
    };

    const up = (event: PointerEvent) => {
      this.fingers.delete(event.pointerId);
      this.dragging = this.fingers.size === 1;
      const remaining = [...this.fingers.values()][0];
      if (remaining) {
        this.lastX = remaining.x;
        this.lastY = remaining.y;
      }
    };
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      this.distance = Math.max(2.1, Math.min(6.5, this.distance + event.deltaY * 0.002));
      this.placeCamera();
    };
    const context = (event: Event) => event.preventDefault();

    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('contextmenu', context);
    this.listeners.push(() => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('contextmenu', context);
    });
  }

  private loop = (): void => {
    this.frame = requestAnimationFrame(this.loop);
    const dt = Math.min(this.clock.getDelta(), 0.05);
    // Hidden tab: nothing to draw, and the rider stops pedalling meanwhile.
    if (this.canvas.offsetParent === null) return;
    this.travelled += dt * 2.4;
    this.cyclist.update(dt, 2.4, this.travelled, 0, 0);
    this.renderer.render(this.scene, this.camera);
  };
}

function makeShadowTexture(): THREE.Texture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, 'rgba(0,0,0,0.6)');
  gradient.addColorStop(0.55, 'rgba(0,0,0,0.26)');
  gradient.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}
