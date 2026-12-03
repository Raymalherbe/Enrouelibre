// Procedural 3D cyclist + bike. Posture is fixed (sitting on the saddle, hands
// on the bars) and the legs are solved with two-bone IK onto the moving pedals,
// so the pedalling is continuous with the wheel rotation and the speed.
//
// The model reads the rider's profile: weight is physics only, but height scales
// the body, the kit colours paint it and the wheel size sets the wheels' radius
// (and therefore how fast they turn).

import * as THREE from 'three';
import { bodyScale, DEFAULT_RIDER, RiderProfile, wheelRadiusM } from './rider';
import { clamp, damp } from './geo';

const CRANK_RADIUS = 0.17;
const GEAR_RATIO = 3.1;

const SADDLE = new THREE.Vector3(0, 0.95, 0.3);
const BOTTOM_BRACKET = new THREE.Vector3(0, 0.29, 0.1);
const HANDLEBAR = new THREE.Vector3(0, 1, -0.44);
const HEAD_TUBE_TOP = new THREE.Vector3(0, 0.94, -0.42);
const HIP = new THREE.Vector3(0, 0.97, 0.26);
const SHOULDER = new THREE.Vector3(0, 1.3, -0.12);

const THIGH = 0.44;
const SHIN = 0.44;

export interface CyclistMaterials {
  frame: THREE.MeshStandardMaterial;
  tire: THREE.MeshStandardMaterial;
  rim: THREE.MeshStandardMaterial;
  skin: THREE.MeshStandardMaterial;
  jersey: THREE.MeshStandardMaterial;
  shorts: THREE.MeshStandardMaterial;
  socks: THREE.MeshStandardMaterial;
  shoe: THREE.MeshStandardMaterial;
  helmet: THREE.MeshStandardMaterial;
}

function makeMaterials(profile: RiderProfile): CyclistMaterials {
  const colour = (hex: string) => new THREE.Color(hex);
  return {
    frame: new THREE.MeshStandardMaterial({
      color: colour(profile.frame),
      roughness: 0.42,
      metalness: 0.55,
    }),
    tire: new THREE.MeshStandardMaterial({ color: 0x14161a, roughness: 0.9 }),
    rim: new THREE.MeshStandardMaterial({
      color: colour(profile.rim),
      roughness: 0.35,
      metalness: 0.8,
    }),
    skin: new THREE.MeshStandardMaterial({ color: 0xc99b74, roughness: 0.75 }),
    jersey: new THREE.MeshStandardMaterial({ color: colour(profile.jersey), roughness: 0.7 }),
    shorts: new THREE.MeshStandardMaterial({ color: colour(profile.shorts), roughness: 0.8 }),
    socks: new THREE.MeshStandardMaterial({ color: colour(profile.socks), roughness: 0.85 }),
    shoe: new THREE.MeshStandardMaterial({ color: colour(profile.shoes), roughness: 0.5 }),
    helmet: new THREE.MeshStandardMaterial({ color: 0xf2f4f7, roughness: 0.35, metalness: 0.1 }),
  };
}

function cylinderBetween(a: THREE.Vector3, b: THREE.Vector3, radius: number, material: THREE.Material): THREE.Mesh {
  const geometry = new THREE.CylinderGeometry(radius, radius, 1, 8, 1, false);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.userData.a = a;
  mesh.userData.b = b;
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
  mesh.scale.set(1, len, 1);
  return mesh;
}

function setCylinder(mesh: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3): void {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  if (len < 1e-5) return;
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
  mesh.scale.set(1, len, 1);
}

function makeWheel(
  radius: number,
  materials: CyclistMaterials,
): { spin: THREE.Group; mesh: THREE.Group } {
  const root = new THREE.Group();
  const spin = new THREE.Group();
  root.add(spin);

  const tire = new THREE.Mesh(
    new THREE.TorusGeometry(radius - 0.02, 0.025, 6, 28),
    materials.tire,
  );
  tire.rotation.y = Math.PI / 2;
  spin.add(tire);

  const rim = new THREE.Mesh(
    new THREE.TorusGeometry(radius - 0.045, 0.008, 4, 28),
    materials.rim,
  );
  rim.rotation.y = Math.PI / 2;
  spin.add(rim);

  const spokeGeometry = new THREE.BoxGeometry(0.004, (radius - 0.05) * 2, 0.004);
  for (let i = 0; i < 10; i++) {
    const spoke = new THREE.Mesh(spokeGeometry, materials.rim);
    spoke.rotation.x = (i / 10) * Math.PI;
    spin.add(spoke);
  }

  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.11, 8), materials.rim);
  hub.rotation.z = Math.PI / 2;
  spin.add(hub);

  return { spin, mesh: root };
}

export class Cyclist {
  readonly group = new THREE.Group();
  readonly materials: CyclistMaterials;
  readonly wheelRadius: number;
  private pitchGroup = new THREE.Group();
  private leanGroup = new THREE.Group();
  private rearWheel: THREE.Group;
  private frontWheel: THREE.Group;
  private crank = new THREE.Group();
  private pedals: THREE.Group[] = [];

  private thighs: THREE.Mesh[] = [];
  private shins: THREE.Mesh[] = [];
  private socks: THREE.Mesh[] = [];
  private shoes: THREE.Mesh[] = [];

  private lean = 0;
  private roadPitch = 0;
  private distance = 0;
  private cadenceAngle = 0;

  constructor(profile: RiderProfile = DEFAULT_RIDER) {
    const materials = makeMaterials(profile);
    this.materials = materials;
    const radius = wheelRadiusM(profile);
    this.wheelRadius = radius;
    const scale = bodyScale(profile);
    /** Body point scaled about the hip: the rider grows from the saddle. */
    const body = (x: number, y: number, z: number) =>
      new THREE.Vector3(x, HIP.y + (y - HIP.y) * scale, HIP.z + (z - HIP.z) * scale);

    const rearHub = new THREE.Vector3(0, radius, 0.53);
    const frontHub = new THREE.Vector3(0, radius, -0.56);

    this.group.name = 'cyclist';
    this.group.add(this.pitchGroup);
    this.pitchGroup.add(this.leanGroup);

    const rear = makeWheel(radius, materials);
    const front = makeWheel(radius, materials);
    this.rearWheel = rear.spin;
    this.frontWheel = front.spin;
    rear.mesh.position.copy(rearHub);
    front.mesh.position.copy(frontHub);
    this.leanGroup.add(rear.mesh, front.mesh);

    // Frame tubes: they follow the hubs, so a bigger wheel lifts the frame.
    const tubes: [THREE.Vector3, THREE.Vector3, number][] = [
      [BOTTOM_BRACKET, SADDLE, 0.022],
      [BOTTOM_BRACKET, HEAD_TUBE_TOP, 0.026],
      [SADDLE, HEAD_TUBE_TOP, 0.02],
      [HEAD_TUBE_TOP, frontHub, 0.016],
      [BOTTOM_BRACKET, rearHub, 0.014],
      [SADDLE, rearHub, 0.013],
    ];
    for (const [a, b, r] of tubes) {
      this.leanGroup.add(cylinderBetween(a, b, r, materials.frame));
    }

    // Saddle
    const saddle = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.05, 0.26), materials.shorts);
    saddle.position.copy(SADDLE).add(new THREE.Vector3(0, 0.03, 0.02));
    this.leanGroup.add(saddle);

    // Handlebars
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.42, 8), materials.frame);
    bar.rotation.z = Math.PI / 2;
    bar.position.copy(HANDLEBAR);
    this.leanGroup.add(bar);
    const stem = cylinderBetween(HEAD_TUBE_TOP, HANDLEBAR, 0.015, materials.frame);
    this.leanGroup.add(stem);
    for (const side of [-1, 1]) {
      const hood = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.04, 0.11), materials.frame);
      hood.position.copy(HANDLEBAR).add(new THREE.Vector3(side * 0.19, 0.02, -0.03));
      this.leanGroup.add(hood);
    }

    // Drivetrain
    const chainring = new THREE.Mesh(new THREE.TorusGeometry(0.1, 0.008, 4, 20), materials.rim);
    chainring.rotation.y = Math.PI / 2;
    chainring.position.copy(BOTTOM_BRACKET);
    this.leanGroup.add(chainring);

    this.crank.position.copy(BOTTOM_BRACKET);
    this.leanGroup.add(this.crank);
    for (const side of [-1, 1]) {
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.018, CRANK_RADIUS, 0.026), materials.rim);
      arm.position.set(side * 0.085, 0, 0);
      // Arms point opposite each other.
      arm.rotation.z = side > 0 ? 0 : Math.PI;
      arm.translateY(CRANK_RADIUS / 2);
      this.crank.add(arm);
    }
    for (const side of [-1, 1]) {
      const pedal = new THREE.Group();
      const platform = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.016, 0.1), materials.frame);
      pedal.add(platform);
      this.crank.add(pedal);
      this.pedals.push(pedal);
      pedal.userData.side = side;
    }

    // Rider: the torso, head and arms grow from the hip, the legs stay on the
    // pedals (their length is scaled and the IK bends them accordingly).
    const shoulder = body(SHOULDER.x, SHOULDER.y, SHOULDER.z);
    const torso = cylinderBetween(HIP, shoulder, 0.15 * Math.sqrt(scale), materials.jersey);
    this.leanGroup.add(torso);
    const pelvis = new THREE.Mesh(new THREE.BoxGeometry(0.27, 0.16, 0.2), materials.shorts);
    pelvis.position.copy(HIP).add(new THREE.Vector3(0, -0.02, 0.02));
    this.leanGroup.add(pelvis);

    const neckTop = body(0, 1.44, -0.2);
    const neck = cylinderBetween(shoulder, neckTop, 0.055, materials.skin);
    this.leanGroup.add(neck);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.105, 14, 12), materials.skin);
    head.position.copy(body(0, 1.47, -0.23));
    this.leanGroup.add(head);
    const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.115, 14, 12), materials.helmet);
    helmet.scale.set(1, 0.78, 1.15);
    helmet.position.copy(body(0, 1.51, -0.26));
    this.leanGroup.add(helmet);

    // Arms: shoulder -> elbow -> hand on the bars. The hands stay on the bars
    // whatever the height: only the shoulder end moves.
    for (const side of [-1, 1]) {
      const shoulderSide = shoulder.clone().add(new THREE.Vector3(side * 0.16 * scale, 0, 0.02 * scale));
      const hand = HANDLEBAR.clone().add(new THREE.Vector3(side * 0.18, 0.03, 0.02));
      const elbow = shoulderSide
        .clone()
        .lerp(hand, 0.5)
        .add(new THREE.Vector3(side * 0.055, -0.05, 0.02));
      this.leanGroup.add(cylinderBetween(shoulderSide, elbow, 0.045, materials.jersey));
      this.leanGroup.add(cylinderBetween(elbow, hand, 0.036, materials.skin));
      const glove = new THREE.Mesh(new THREE.SphereGeometry(0.045, 8, 6), materials.shorts);
      glove.position.copy(hand);
      this.leanGroup.add(glove);
    }

    // Legs (animated with IK) and the socks at the ankles.
    const thighLength = THIGH * scale;
    const shinLength = SHIN * scale;
    this.thighLength = thighLength;
    this.shinLength = shinLength;
    for (let side = 0; side < 2; side++) {
      const thigh = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.052, 1, 8), materials.jersey);
      const shin = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.036, 1, 8), materials.skin);
      const sock = new THREE.Mesh(new THREE.CylinderGeometry(0.041, 0.038, 1, 8), materials.socks);
      const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.05, 0.19), materials.shoe);
      this.leanGroup.add(thigh, shin, sock, shoe);
      this.thighs.push(thigh);
      this.shins.push(shin);
      this.socks.push(sock);
      this.shoes.push(shoe);
    }

    this.leanGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.castShadow = true;
      }
    });
  }

  private thighLength = THIGH;
  private shinLength = SHIN;

  /**
   * @param distance total distance ridden (m) — drives wheels and cranks
   * @param leanTarget positive = leaning right
   */
  update(dt: number, speed: number, distance: number, leanTarget: number, pitch: number): void {
    this.distance = distance;

    const wheelAngle = -distance / this.wheelRadius;
    this.rearWheel.rotation.x = wheelAngle;
    this.frontWheel.rotation.x = wheelAngle;

    // Cadence follows the wheel through the gear ratio.
    const crankAngle = wheelAngle / GEAR_RATIO;
    this.crank.rotation.x = crankAngle;

    this.lean = damp(this.lean, clamp(leanTarget, -0.45, 0.45), 6, dt);
    this.leanGroup.rotation.z = -this.lean;
    this.roadPitch = damp(this.roadPitch, pitch, 5, dt);
    this.pitchGroup.rotation.x = this.roadPitch;

    this.animateLegs(crankAngle);
    void this.cadenceAngle;
    void speed;
  }

  private animateLegs(crankAngle: number): void {
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1;
      const phase = crankAngle + (side > 0 ? 0 : Math.PI);
      // Pedal position relative to the bottom bracket (crank turns around X).
      const pedalY = BOTTOM_BRACKET.y + Math.cos(phase) * CRANK_RADIUS;
      const pedalZ = BOTTOM_BRACKET.z + Math.sin(phase) * CRANK_RADIUS;
      const pedalX = side * 0.085;

      const pedal = this.pedals[i];
      pedal.position.set(pedalX, pedalY - BOTTOM_BRACKET.y, pedalZ - BOTTOM_BRACKET.z);
      pedal.rotation.x = 0;

      const foot = new THREE.Vector3(pedalX, pedalY + 0.045, pedalZ - 0.04);
      const hip = new THREE.Vector3(side * 0.095, HIP.y - 0.03, HIP.z - 0.02);
      const knee = solveKnee(hip, foot, this.thighLength, this.shinLength);

      setCylinder(this.thighs[i], hip, knee);
      setCylinder(this.shins[i], knee, foot);
      // The sock covers the ankle, from the shoe up a quarter of the shin.
      const sockTop = foot.clone().lerp(knee, 0.24);
      setCylinder(this.socks[i], foot, sockTop);
      this.shoes[i].position.copy(foot).add(new THREE.Vector3(0, 0.01, -0.02));
      this.shoes[i].rotation.x = Math.sin(phase) * 0.22;
    }
  }

  /** Total wheel turns for a distance, exposed for the HUD. */
  get wheelRotations(): number {
    return this.distance / (2 * Math.PI * this.wheelRadius);
  }

  /** Free the GPU resources: a new profile builds a new cyclist. */
  dispose(): void {
    this.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) obj.geometry.dispose();
    });
    for (const material of Object.values(this.materials)) material.dispose();
  }
}

/**
 * Two-bone IK in the sagittal plane; the knee is pushed forward (-Z) like on a
 * real bike, and clamped so the leg never over-extends.
 */
function solveKnee(hip: THREE.Vector3, foot: THREE.Vector3, thigh: number, shin: number): THREE.Vector3 {
  const dy = foot.y - hip.y;
  const dz = foot.z - hip.z;
  const dist = Math.hypot(dy, dz);
  const d = clamp(dist, Math.abs(thigh - shin) + 0.02, thigh + shin - 0.01);
  const cosA = clamp((thigh * thigh + d * d - shin * shin) / (2 * thigh * d), -1, 1);
  const angleToFoot = Math.atan2(dz, dy);
  const offset = Math.acos(cosA);

  // Try both solutions, keep the knee that points forward (smaller z).
  const c1 = angleToFoot + offset;
  const c2 = angleToFoot - offset;
  const k1 = new THREE.Vector3(hip.x, hip.y + Math.cos(c1) * thigh, hip.z + Math.sin(c1) * thigh);
  const k2 = new THREE.Vector3(hip.x, hip.y + Math.cos(c2) * thigh, hip.z + Math.sin(c2) * thigh);
  return k1.z < k2.z ? k1 : k2;
}
