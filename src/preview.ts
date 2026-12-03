// The rider preview of the start screen's Personnalisation tab: the same 3D
// cyclist, alone on a small stage, turned in every direction by dragging.

import * as THREE from 'three';
import { Cyclist } from './cyclist';
import { RiderProfile } from './rider';

export class RiderPreview {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private cyclist: Cyclist;
  private static_ground: THREE.Mesh;
  private target = new THREE.Vector3(0, 0.95, 0.02);
  /** Horizontal and vertical angles of the camera around the rider. */
  private yaw = 0.85;
  private pitch = 0.2;
  private distance = 3.4;
  /** Travelled distance, only used to pedal and spin the wheels. */
  private travelled = 0;
  private clock = new THREE.Clock();
  private frame = 0;
  private lastX = 0;
  private lastY = 0;
  private dragging = false;
  private listeners: Array<() => void> = [];

  constructor(
    private canvas: HTMLCanvasElement,
    profile: RiderProfile,
  ) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.shadowMap.enabled = false;
    this.scene.background = new THREE.Color('#0b1017');

    this.camera = new THREE.PerspectiveCamera(42, 1, 0.1, 60);

    const hemi = new THREE.HemisphereLight(0xdfe9f5, 0x1b2028, 1.5);
    this.scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 2.1);
    key.position.set(2.4, 4, 2.6);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0x8fd0ff, 0.9);
    rim.position.set(-3, 2, -2.5);
    this.scene.add(rim);

    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(2.2, 48),
      new THREE.MeshStandardMaterial({ color: 0x1a2430, roughness: 0.9, metalness: 0.05 }),
    );
    ground.rotation.x = -Math.PI / 2;
    this.scene.add(ground);
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(2.2, 2.28, 64),
      new THREE.MeshBasicMaterial({ color: 0x2f465c, side: THREE.DoubleSide }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.002;
    this.scene.add(ring);
    this.static_ground = ground;

    this.cyclist = new Cyclist(profile);
    this.scene.add(this.cyclist.group);

    this.bindPointer();
    this.resize();
    this.loop();
  }

  setProfile(profile: RiderProfile): void {
    this.scene.remove(this.cyclist.group);
    this.cyclist.dispose();
    this.cyclist = new Cyclist(profile);
    this.scene.add(this.cyclist.group);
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
    this.static_ground.geometry.dispose();
    (this.static_ground.material as THREE.Material).dispose();
    this.renderer.dispose();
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
    const down = (event: PointerEvent) => {
      this.dragging = true;
      this.lastX = event.clientX;
      this.lastY = event.clientY;
      el.setPointerCapture?.(event.pointerId);
    };
    const move = (event: PointerEvent) => {
      if (!this.dragging) return;
      const dx = event.clientX - this.lastX;
      const dy = event.clientY - this.lastY;
      this.lastX = event.clientX;
      this.lastY = event.clientY;
      this.yaw -= dx * 0.012;
      this.pitch = Math.max(-1.25, Math.min(1.25, this.pitch + dy * 0.01));
      this.placeCamera();
    };
    const up = () => {
      this.dragging = false;
    };
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      this.distance = Math.max(1.5, Math.min(6.5, this.distance + event.deltaY * 0.002));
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
