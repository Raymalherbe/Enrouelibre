// Procedural 3D cyclist + bike on a compact road frame. Posture is fixed
// (sitting on the saddle, hands on the hoods) and the legs are solved with
// two-bone IK onto the moving pedals, so the pedalling is continuous with the
// wheel rotation and the speed.
//
// The model reads the rider's profile: weight is physics only, but height scales
// the body, the kit colours paint it and the wheel size sets the wheels' radius
// (and therefore how fast they turn). Colours are painted in place
// (`setColours`), so dragging a colour picker never rebuilds the model.

import * as THREE from 'three';
import { bodyScale, DEFAULT_RIDER, RiderProfile, wheelRadiusM } from './rider';
import { clamp, damp } from './geo';

const CRANK_RADIUS = 0.1725;
const GEAR_RATIO = 3.1;

const UP = new THREE.Vector3(0, 1, 0);

// Bike geometry in metres, drawn for the 178 cm reference rider: a compact
// road frame with the hoods a little under the saddle.
const BOTTOM_BRACKET = new THREE.Vector3(0, 0.27, 0.14);
const SADDLE = new THREE.Vector3(0, 0.95, 0.34);
const SEAT_TOP = new THREE.Vector3(0, 0.93, 0.32);
const HEAD_TUBE_BOTTOM = new THREE.Vector3(0, 0.6, -0.5);
const HEAD_TUBE_TOP = new THREE.Vector3(0, 0.84, -0.475);
const HANDLEBAR = new THREE.Vector3(0, 0.87, -0.56);
const HIP = new THREE.Vector3(0, 0.97, 0.32);
const SHOULDER = new THREE.Vector3(0, 1.37, -0.12);

const THIGH = 0.45;
const SHIN = 0.45;

export interface CyclistMaterials {
  frame: THREE.MeshStandardMaterial;
  frameDark: THREE.MeshStandardMaterial;
  tire: THREE.MeshStandardMaterial;
  rim: THREE.MeshStandardMaterial;
  hub: THREE.MeshStandardMaterial;
  skin: THREE.MeshStandardMaterial;
  jersey: THREE.MeshStandardMaterial;
  jerseyDark: THREE.MeshStandardMaterial;
  shorts: THREE.MeshStandardMaterial;
  socks: THREE.MeshStandardMaterial;
  sockBand: THREE.MeshStandardMaterial;
  shoe: THREE.MeshStandardMaterial;
  sole: THREE.MeshStandardMaterial;
  helmet: THREE.MeshStandardMaterial;
  glasses: THREE.MeshStandardMaterial;
  chain: THREE.MeshStandardMaterial;
}

/** Same hue, darker or lighter: gives the kit its bands without a texture. */
function shade(colour: string, factor: number): THREE.Color {
  const value = new THREE.Color(colour);
  const hsl = { h: 0, s: 0, l: 0 };
  value.getHSL(hsl);
  return value.setHSL(hsl.h, Math.min(1, hsl.s * 1.05), clamp(hsl.l * factor, 0.02, 0.96));
}

function makeMaterials(profile: RiderProfile): CyclistMaterials {
  const hex = (value: string) => new THREE.Color(value);
  return {
    // A painted frame: metalness without an environment map turns black, so the
    // shine comes from a low roughness and a strong key light instead.
    frame: new THREE.MeshStandardMaterial({
      color: hex(profile.frame),
      roughness: 0.3,
      metalness: 0.35,
    }),
    frameDark: new THREE.MeshStandardMaterial({
      color: shade(profile.frame, 0.7),
      roughness: 0.45,
      metalness: 0.25,
    }),
    tire: new THREE.MeshStandardMaterial({ color: 0x16181c, roughness: 0.88, metalness: 0.02 }),
    rim: new THREE.MeshStandardMaterial({
      color: hex(profile.rim),
      roughness: 0.26,
      metalness: 0.5,
    }),
    hub: new THREE.MeshStandardMaterial({
      color: shade(profile.rim, 0.8),
      roughness: 0.4,
      metalness: 0.4,
    }),
    skin: new THREE.MeshStandardMaterial({ color: 0xd2a179, roughness: 0.62, metalness: 0.02 }),
    jersey: new THREE.MeshStandardMaterial({
      color: hex(profile.jersey),
      roughness: 0.62,
      metalness: 0.03,
    }),
    jerseyDark: new THREE.MeshStandardMaterial({
      color: shade(profile.jersey, 0.66),
      roughness: 0.62,
    }),
    shorts: new THREE.MeshStandardMaterial({ color: hex(profile.shorts), roughness: 0.72 }),
    socks: new THREE.MeshStandardMaterial({ color: hex(profile.socks), roughness: 0.8 }),
    sockBand: new THREE.MeshStandardMaterial({
      color: shade(profile.socks, 0.4),
      roughness: 0.8,
    }),
    shoe: new THREE.MeshStandardMaterial({
      color: hex(profile.shoes),
      roughness: 0.42,
      metalness: 0.06,
    }),
    sole: new THREE.MeshStandardMaterial({ color: 0x2a2f36, roughness: 0.7 }),
    helmet: new THREE.MeshStandardMaterial({ color: 0xf4f6f9, roughness: 0.3, metalness: 0.05 }),
    glasses: new THREE.MeshStandardMaterial({ color: 0x141a20, roughness: 0.16, metalness: 0.6 }),
    chain: new THREE.MeshStandardMaterial({ color: 0x9099a3, roughness: 0.42, metalness: 0.6 }),
  };
}

/** A tapered tube with its length baked in: the frame never stretches. */
function tube(
  a: THREE.Vector3,
  b: THREE.Vector3,
  radiusA: number,
  radiusB: number,
  material: THREE.Material,
  segments = 10,
): THREE.Mesh {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = Math.max(0.001, dir.length());
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radiusB, radiusA, len, segments), material);
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(UP, dir.normalize());
  return mesh;
}

/** A unit-length tube placed between two moving points (legs, arms). */
function limb(
  radiusA: number,
  radiusB: number,
  material: THREE.Material,
  segments = 10,
): THREE.Mesh {
  return new THREE.Mesh(new THREE.CylinderGeometry(radiusB, radiusA, 1, segments), material);
}

function setLimb(mesh: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3): void {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  if (len < 1e-5) return;
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(UP, dir.clone().normalize());
  mesh.scale.set(1, len, 1);
}

function ball(radius: number, material: THREE.Material, segments = 14): THREE.Mesh {
  return new THREE.Mesh(new THREE.SphereGeometry(radius, segments, Math.max(8, segments - 4)), material);
}

function makeWheel(
  radius: number,
  materials: CyclistMaterials,
): { spin: THREE.Group; mesh: THREE.Group } {
  const root = new THREE.Group();
  const spin = new THREE.Group();
  root.add(spin);

  const rimRadius = Math.max(0.12, radius - 0.032);

  const tire = new THREE.Mesh(new THREE.TorusGeometry(radius - 0.023, 0.023, 10, 40), materials.tire);
  tire.rotation.y = Math.PI / 2;
  spin.add(tire);

  const rim = new THREE.Mesh(new THREE.TorusGeometry(rimRadius, 0.011, 6, 40), materials.rim);
  rim.rotation.y = Math.PI / 2;
  spin.add(rim);

  // Twenty spokes in one draw call: one instanced mesh, cross-laced in pairs so
  // the wheel reads as a real one instead of a flat disc.
  const spokes = 20;
  const spokeMesh = new THREE.InstancedMesh(
    new THREE.BoxGeometry(0.0026, (rimRadius - 0.03) * 2, 0.0026),
    materials.rim,
    spokes,
  );
  const matrix = new THREE.Matrix4();
  const offset = new THREE.Matrix4();
  for (let i = 0; i < spokes; i++) {
    matrix.makeRotationX((i / spokes) * Math.PI * 2);
    offset.makeTranslation(i % 2 === 0 ? 0.015 : -0.015, 0, 0);
    matrix.multiply(offset);
    spokeMesh.setMatrixAt(i, matrix);
  }
  spokeMesh.instanceMatrix.needsUpdate = true;
  spin.add(spokeMesh);

  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.021, 0.021, 0.1, 12), materials.hub);
  hub.rotation.z = Math.PI / 2;
  spin.add(hub);
  for (const side of [-1, 1]) {
    const flange = new THREE.Mesh(new THREE.CylinderGeometry(0.037, 0.037, 0.007, 16), materials.hub);
    flange.rotation.z = Math.PI / 2;
    flange.position.x = side * 0.026;
    spin.add(flange);
  }

  // Valve: a mark that makes the spin visible.
  const valve = new THREE.Mesh(new THREE.CylinderGeometry(0.005, 0.005, 0.05, 6), materials.rim);
  valve.position.set(0, rimRadius - 0.008, 0);
  spin.add(valve);

  return { spin, mesh: root };
}

/** Drop bar with hoods: the curve is a real tube, not a straight cylinder. */
function makeHandlebar(materials: CyclistMaterials): THREE.Group {
  const bar = new THREE.Group();

  const top = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.013, 0.4, 10), materials.frame);
  top.rotation.z = Math.PI / 2;
  top.position.copy(HANDLEBAR);
  bar.add(top);

  for (const side of [-1, 1]) {
    const points = [
      new THREE.Vector3(side * 0.198, HANDLEBAR.y, HANDLEBAR.z + 0.03),
      new THREE.Vector3(side * 0.203, HANDLEBAR.y - 0.004, HANDLEBAR.z - 0.03),
      new THREE.Vector3(side * 0.205, HANDLEBAR.y - 0.055, HANDLEBAR.z - 0.085),
      new THREE.Vector3(side * 0.2, HANDLEBAR.y - 0.12, HANDLEBAR.z - 0.1),
      new THREE.Vector3(side * 0.195, HANDLEBAR.y - 0.17, HANDLEBAR.z - 0.05),
      new THREE.Vector3(side * 0.19, HANDLEBAR.y - 0.185, HANDLEBAR.z + 0.02),
    ];
    const curve = new THREE.CatmullRomCurve3(points);
    bar.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 22, 0.012, 8, false), materials.frame));

    // Hoods and brake levers, where the hands actually rest.
    const hood = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.032, 0.1), materials.tire);
    hood.position.set(side * 0.198, HANDLEBAR.y + 0.028, HANDLEBAR.z - 0.05);
    bar.add(hood);
    const lever = tube(
      new THREE.Vector3(side * 0.2, HANDLEBAR.y - 0.02, HANDLEBAR.z - 0.09),
      new THREE.Vector3(side * 0.2, HANDLEBAR.y - 0.1, HANDLEBAR.z - 0.12),
      0.006,
      0.005,
      materials.rim,
      6,
    );
    bar.add(lever);
  }
  return bar;
}

export class Cyclist {
  readonly group = new THREE.Group();
  readonly materials: CyclistMaterials;
  readonly wheelRadius: number;
  private profile: RiderProfile;
  private pitchGroup = new THREE.Group();
  private leanGroup = new THREE.Group();
  private rearWheel: THREE.Group;
  private frontWheel: THREE.Group;
  private crank = new THREE.Group();
  private pedals: THREE.Group[] = [];

  private thighs: THREE.Mesh[] = [];
  private thighLows: THREE.Mesh[] = [];
  private shins: THREE.Mesh[] = [];
  private knees: THREE.Mesh[] = [];
  private socks: THREE.Mesh[] = [];
  private sockBands: THREE.Mesh[] = [];
  private shoes: THREE.Group[] = [];

  private lean = 0;
  private roadPitch = 0;
  private distance = 0;
  private thighLength = THIGH;
  private shinLength = SHIN;

  constructor(profile: RiderProfile = DEFAULT_RIDER) {
    this.profile = { ...profile };
    const materials = makeMaterials(profile);
    this.materials = materials;
    const radius = wheelRadiusM(profile);
    this.wheelRadius = radius;
    const scale = bodyScale(profile);
    this.thighLength = THIGH * scale;
    this.shinLength = SHIN * scale;
    /** Body point scaled about the hip: the rider grows from the saddle. */
    const body = (x: number, y: number, z: number) =>
      new THREE.Vector3(x, HIP.y + (y - HIP.y) * scale, HIP.z + (z - HIP.z) * scale);

    const rearHub = new THREE.Vector3(0, radius, 0.42);
    const frontHub = new THREE.Vector3(0, radius, -0.62);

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

    // --- Frame -----------------------------------------------------------
    this.leanGroup.add(
      tube(BOTTOM_BRACKET, SADDLE, 0.026, 0.019, materials.frame),
      tube(BOTTOM_BRACKET, HEAD_TUBE_BOTTOM, 0.03, 0.022, materials.frame),
      tube(SEAT_TOP, HEAD_TUBE_TOP, 0.02, 0.019, materials.frame),
      tube(HEAD_TUBE_BOTTOM, HEAD_TUBE_TOP, 0.026, 0.026, materials.frame),
      tube(HEAD_TUBE_TOP, HANDLEBAR, 0.015, 0.014, materials.frameDark),
      // Seat post, a darker sleeve under the saddle.
      tube(
        new THREE.Vector3(0, 0.87, 0.3),
        SADDLE,
        0.012,
        0.011,
        materials.frameDark,
      ),
    );
    for (const side of [-1, 1]) {
      this.leanGroup.add(
        tube(
          new THREE.Vector3(side * 0.05, BOTTOM_BRACKET.y, BOTTOM_BRACKET.z),
          new THREE.Vector3(side * 0.055, rearHub.y, rearHub.z),
          0.013,
          0.01,
          materials.frame,
        ),
        tube(
          new THREE.Vector3(side * 0.035, SEAT_TOP.y - 0.02, SEAT_TOP.z),
          new THREE.Vector3(side * 0.05, rearHub.y, rearHub.z),
          0.011,
          0.009,
          materials.frame,
        ),
        tube(
          new THREE.Vector3(side * 0.03, HEAD_TUBE_BOTTOM.y, HEAD_TUBE_BOTTOM.z),
          new THREE.Vector3(side * 0.05, frontHub.y, frontHub.z),
          0.014,
          0.011,
          materials.frame,
        ),
      );
    }
    // Fork crown, one piece across the blades.
    this.leanGroup.add(
      tube(
        new THREE.Vector3(-0.045, HEAD_TUBE_BOTTOM.y, HEAD_TUBE_BOTTOM.z),
        new THREE.Vector3(0.045, HEAD_TUBE_BOTTOM.y, HEAD_TUBE_BOTTOM.z),
        0.018,
        0.018,
        materials.frame,
      ),
    );

    // --- Saddle ----------------------------------------------------------
    const saddle = ball(0.075, materials.shorts, 16);
    saddle.scale.set(0.82, 0.32, 2);
    saddle.position.copy(SADDLE).add(new THREE.Vector3(0, 0.038, -0.02));
    this.leanGroup.add(saddle);

    // --- Cockpit ---------------------------------------------------------
    this.leanGroup.add(makeHandlebar(materials));

    // --- Drivetrain ------------------------------------------------------
    const chainring = new THREE.Mesh(new THREE.TorusGeometry(0.1, 0.008, 5, 26), materials.chain);
    chainring.rotation.y = Math.PI / 2;
    chainring.position.set(0.048, BOTTOM_BRACKET.y, BOTTOM_BRACKET.z);
    this.leanGroup.add(chainring);

    const cassette = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.035, 16), materials.chain);
    cassette.rotation.z = Math.PI / 2;
    cassette.position.set(0.05, rearHub.y, rearHub.z);
    this.leanGroup.add(cassette);

    this.leanGroup.add(
      tube(
        new THREE.Vector3(0.048, BOTTOM_BRACKET.y + 0.1, BOTTOM_BRACKET.z),
        new THREE.Vector3(0.05, rearHub.y + 0.045, rearHub.z),
        0.0045,
        0.0045,
        materials.chain,
        6,
      ),
      tube(
        new THREE.Vector3(0.048, BOTTOM_BRACKET.y - 0.1, BOTTOM_BRACKET.z),
        new THREE.Vector3(0.05, rearHub.y - 0.045, rearHub.z),
        0.0045,
        0.0045,
        materials.chain,
        6,
      ),
    );

    // Bottle on the down tube, in the kit's colour.
    const bottle = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, 0.17, 14), materials.jersey);
    const bottleAt = BOTTOM_BRACKET.clone().lerp(HEAD_TUBE_BOTTOM, 0.45);
    bottle.position.copy(bottleAt).add(new THREE.Vector3(0.05, 0.06, -0.02));
    bottle.rotation.z = 0.18;
    bottle.rotation.x = -0.42;
    this.leanGroup.add(bottle);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.028, 0.03, 12), materials.tire);
    cap.position.copy(bottle.position).add(new THREE.Vector3(-0.045, 0.082, 0.028));
    cap.rotation.z = 0.18;
    cap.rotation.x = -0.42;
    this.leanGroup.add(cap);

    // Crank and pedals
    this.crank.position.copy(BOTTOM_BRACKET);
    this.leanGroup.add(this.crank);
    for (const side of [-1, 1]) {
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.017, CRANK_RADIUS, 0.026), materials.chain);
      arm.position.set(side * 0.085, 0, 0);
      arm.rotation.z = side > 0 ? 0 : Math.PI;
      arm.translateY(CRANK_RADIUS / 2);
      this.crank.add(arm);

      const pedal = new THREE.Group();
      const platform = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.013, 0.095), materials.frameDark);
      pedal.add(platform);
      this.crank.add(pedal);
      this.pedals.push(pedal);
    }

    // --- Rider -----------------------------------------------------------
    const shoulder = body(SHOULDER.x, SHOULDER.y, SHOULDER.z);

    // Pelvis in the shorts, then the jersey over a slightly tapered torso.
    const pelvis = ball(1, materials.shorts, 16);
    pelvis.scale.set(0.113, 0.084, 0.104);
    pelvis.position.copy(HIP).add(new THREE.Vector3(0, -0.032, 0.016));
    this.leanGroup.add(pelvis);
    this.leanGroup.add(tube(HIP, shoulder, 0.108, 0.128, materials.jersey, 16));

    const chest = ball(0.128, materials.jersey, 16);
    chest.scale.set(1.22, 0.82, 0.86);
    chest.position.copy(shoulder).add(new THREE.Vector3(0, -0.005, 0.005));
    this.leanGroup.add(chest);

    // Jersey bands: one across the chest, one at the collar.
    const torsoDir = new THREE.Vector3().subVectors(shoulder, HIP).normalize();
    const band = new THREE.Mesh(new THREE.TorusGeometry(0.125, 0.01, 6, 24), materials.jerseyDark);
    band.position.copy(HIP).lerp(shoulder, 0.62);
    band.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), torsoDir);
    this.leanGroup.add(band);
    // Rear pocket panel: a shallow curved shell on the back of the jersey, the
    // rider being mostly seen from behind in the ride.
    const pockets = new THREE.Mesh(
      new THREE.CylinderGeometry(0.117, 0.117, 0.11, 18, 1, true, -0.6, 1.2),
      materials.jerseyDark,
    );
    pockets.position.copy(HIP).lerp(shoulder, 0.24);
    pockets.quaternion.setFromUnitVectors(UP, torsoDir);
    this.leanGroup.add(pockets);
    for (const side of [-1, 1]) {
      const cap = ball(0.058, materials.jersey, 14);
      cap.position.copy(shoulder).add(new THREE.Vector3(side * 0.135 * scale, -0.005, 0.005));
      this.leanGroup.add(cap);
    }

    // Jersey hem over the shorts: the torso then ends on a line, not on a ball.
    const hem = new THREE.Mesh(new THREE.TorusGeometry(0.103, 0.013, 6, 24), materials.jerseyDark);
    hem.position.copy(HIP).add(new THREE.Vector3(0, 0.015, 0));
    hem.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), torsoDir);
    this.leanGroup.add(hem);
    const collar = new THREE.Mesh(new THREE.TorusGeometry(0.05, 0.01, 6, 20), materials.jerseyDark);
    const neckTop = body(0, 1.51, -0.2);
    collar.position.copy(neckTop).add(new THREE.Vector3(0, -0.035, 0.012));
    collar.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), torsoDir);
    this.leanGroup.add(collar);

    // Neck, head, helmet, glasses.
    this.leanGroup.add(tube(shoulder, neckTop, 0.052, 0.045, materials.skin, 10));
    const head = ball(0.103, materials.skin, 18);
    head.scale.set(0.94, 1.06, 1);
    head.position.copy(body(0, 1.53, -0.24));
    this.leanGroup.add(head);
    // The helmet sits over the skull, its brim just above the eyes.
    const helmet = new THREE.Mesh(
      new THREE.SphereGeometry(0.116, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.58),
      materials.helmet,
    );
    helmet.scale.set(1, 0.96, 1.16);
    helmet.position.copy(body(0, 1.542, -0.248));
    this.leanGroup.add(helmet);
    const glasses = new THREE.Mesh(new THREE.BoxGeometry(0.128, 0.028, 0.018), materials.glasses);
    glasses.position.copy(body(0, 1.528, -0.322));
    this.leanGroup.add(glasses);

    // Arms: shoulder -> elbow -> hand resting on the hoods.
    for (const side of [-1, 1]) {
      const shoulderSide = shoulder.clone().add(new THREE.Vector3(side * 0.158 * scale, 0, 0.018 * scale));
      const hand = new THREE.Vector3(side * 0.19, HANDLEBAR.y + 0.035, HANDLEBAR.z - 0.05);
      const elbow = shoulderSide
        .clone()
        .lerp(hand, 0.52)
        .add(new THREE.Vector3(side * 0.05, -0.055, 0.015));
      this.leanGroup.add(tube(shoulderSide, elbow, 0.047, 0.037, materials.jersey, 10));
      this.leanGroup.add(tube(elbow, hand, 0.034, 0.028, materials.skin, 10));
      const joint = ball(0.043, materials.jersey);
      joint.position.copy(elbow);
      this.leanGroup.add(joint);
      const glove = ball(0.038, materials.shorts);
      glove.scale.set(1, 0.8, 1.3);
      glove.position.copy(hand);
      this.leanGroup.add(glove);
    }

    // Legs: shorts down to mid-thigh, then skin, socks and shoes on the pedals.
    for (let side = 0; side < 2; side++) {
      const thigh = limb(0.08, 0.068, materials.shorts);
      const thighLow = limb(0.068, 0.05, materials.skin);
      const shin = limb(0.05, 0.035, materials.skin);
      const knee = ball(0.055, materials.skin);
      const sock = limb(0.039, 0.037, materials.socks);
      const band2 = limb(0.041, 0.04, materials.sockBand);
      this.leanGroup.add(thigh, thighLow, shin, knee, sock, band2);
      this.thighs.push(thigh);
      this.thighLows.push(thighLow);
      this.shins.push(shin);
      this.knees.push(knee);
      this.socks.push(sock);
      this.sockBands.push(band2);

      const shoe = new THREE.Group();
      const upper = ball(1, materials.shoe, 16);
      upper.scale.set(0.042, 0.035, 0.1);
      upper.position.set(0, 0.008, -0.055);
      const sole = new THREE.Mesh(new THREE.BoxGeometry(0.081, 0.014, 0.21), materials.sole);
      sole.position.set(0, -0.026, -0.06);
      const heel = ball(1, materials.shoe, 12);
      heel.scale.set(0.04, 0.04, 0.045);
      heel.position.set(0, 0.012, -0.005);
      shoe.add(upper, sole, heel);
      this.leanGroup.add(shoe);
      this.shoes.push(shoe);
    }

    this.leanGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh) obj.castShadow = true;
    });
  }

  /**
   * Paint the kit and the bike without touching the geometry: the colour
   * pickers then follow the finger with no rebuild at all.
   */
  setColours(profile: RiderProfile): void {
    this.profile = { ...profile };
    const m = this.materials;
    m.frame.color.set(profile.frame);
    m.frameDark.color.copy(shade(profile.frame, 0.7));
    m.rim.color.set(profile.rim);
    m.hub.color.copy(shade(profile.rim, 0.8));
    m.jersey.color.set(profile.jersey);
    m.jerseyDark.color.copy(shade(profile.jersey, 0.66));
    m.shorts.color.set(profile.shorts);
    m.socks.color.set(profile.socks);
    m.sockBand.color.copy(shade(profile.socks, 0.4));
    m.shoe.color.set(profile.shoes);
  }

  /** True when only the colours changed: the model can be repainted in place. */
  matchesGeometry(profile: RiderProfile): boolean {
    return (
      this.profile.heightCm === profile.heightCm && this.profile.wheelSize === profile.wheelSize
    );
  }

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
      pedal.rotation.x = Math.sin(phase) * 0.12;

      const foot = new THREE.Vector3(pedalX, pedalY + 0.05, pedalZ - 0.045);
      const hip = new THREE.Vector3(side * 0.092, HIP.y - 0.035, HIP.z - 0.02);
      const knee = solveKnee(hip, foot, this.thighLength, this.shinLength);

      // Shorts cover the upper thigh, the rest is bare skin.
      const shortsEnd = hip.clone().lerp(knee, 0.4);
      setLimb(this.thighs[i], hip, shortsEnd);
      setLimb(this.thighLows[i], shortsEnd, knee);
      setLimb(this.shins[i], knee, foot);
      this.knees[i].position.copy(knee);

      // Sock from the ankle up, with its band at the top.
      const sockTop = foot.clone().lerp(knee, 0.26);
      const bandTop = foot.clone().lerp(knee, 0.31);
      setLimb(this.socks[i], foot, sockTop);
      setLimb(this.sockBands[i], sockTop, bandTop);

      this.shoes[i].position.copy(foot).add(new THREE.Vector3(0, 0.02, 0));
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
