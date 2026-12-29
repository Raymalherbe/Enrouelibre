// Procedural 3D cyclist + bike on a compact road frame. Posture is fixed
// (sitting on the saddle, hands on the hoods) and the legs are solved with
// two-bone IK onto the moving pedals, so the pedalling is continuous with the
// wheel rotation and the speed.
//
// The bike is drawn at real road-bike dimensions for a 178 cm rider on 700 × 25
// wheels: 0,99 m wheelbase, 0,405 m chainstays, 27 cm bottom bracket, a 73°
// seat tube and the hoods 7 cm under the saddle. Everything below is derived
// from those numbers, so a wheel change lifts the hubs without breaking the
// frame.
//
// The body is one continuous shell (a lathe profile from the hips to the
// shoulders) instead of a tube and a ball: the jersey and the shorts share the
// same silhouette. Colours are painted in place (`setColours`), so dragging a
// colour picker never rebuilds the model.

import * as THREE from 'three';
import {
  bodyScale,
  DEFAULT_RIDER,
  REFERENCE_HEIGHT_CM,
  RiderProfile,
  wheelRadiusM,
} from './rider';
import { clamp, damp } from './geo';
import { JERSEY_PATTERN } from './jersey';

const CRANK_RADIUS = 0.1725;
const GEAR_RATIO = 3.1;

const UP = new THREE.Vector3(0, 1, 0);

// --- Bike, in metres (700 × 25 reference) -----------------------------------
const BOTTOM_BRACKET = new THREE.Vector3(0, 0.272, 0.14);
const SADDLE = new THREE.Vector3(0, 0.95, 0.364);
// Compact frame like the build in the photo: the seat tube stops low and the
// post is left showing for about fifteen centimetres.
const SEAT_TOP = new THREE.Vector3(0, 0.8, 0.328);
const HEAD_TUBE_BOTTOM = new THREE.Vector3(0, 0.685, -0.375);
const HEAD_TUBE_TOP = new THREE.Vector3(0, 0.855, -0.323);
/** Hoods: 7 cm under the saddle, 0,75 m in front of it — a road position. */
const HANDLEBAR = new THREE.Vector3(0, 0.885, -0.415);
const CHAINSTAY = 0.407;
const WHEELBASE = 0.99;

// --- Rider -----------------------------------------------------------------
const HIP = new THREE.Vector3(0, 0.97, 0.32);
const THIGH = 0.45;
const SHIN = 0.45;
/**
 * How much the hips (and with them the saddle and the seat post) rise per unit
 * of body scale. It follows the legs: they grow with the height, and the hip
 * has to sit higher over the pedal for the knee angle to stay the same.
 */
const HIP_RISE = 0.9;

/**
 * Danseuse : 0 assis sur la selle, 1 debout sur les pédales.
 * Le cycliste se lève dans les rampes (dès 2 %, entier à 5,5 %) et au sprint
 * sur le plat (dès 1,9 fois sa FTP, entier à 2,5 fois) ; un effort appuyé
 * assis le laisse sur la selle, en position aéro. Il se rassoit en roue libre.
 */
export function standTarget(grade: number, power: number, ftpW = DEFAULT_RIDER.ftpW): number {
  if (grade <= -1) return 0;
  const slope = clamp((grade - 2) / 3.5, 0, 1);
  const sprint = clamp((power / Math.max(1, ftpW) - 1.9) / 0.6, 0, 1);
  return Math.max(slope, sprint);
}

/**
 * Where a hand rests: on the hoods (drops = 0), or down on the drops of the
 * bar for the sprints (drops = 1).
 */
function handSpot(side: number, drops: number): THREE.Vector3 {
  return new THREE.Vector3(
    side * (0.172 - 0.01 * drops),
    HANDLEBAR.y + 0.05 - 0.235 * drops,
    HANDLEBAR.z - 0.055 + 0.02 * drops,
  );
}

/**
 * Silhouette of the upper body, as (radius, fraction of the hip→shoulder
 * length): narrow at the waist, wide at the chest, closing on the trapezius.
 */
const TORSO_PROFILE: Array<[number, number]> = [
  // The jersey closes to a point at the hip, inside the shorts: a wider ring
  // there showed as a red lip sticking out of the waistband.
  [0.03, 0.0],
  [0.106, 0.05],
  [0.1, 0.2],
  [0.118, 0.4],
  [0.136, 0.62],
  [0.138, 0.78],
  [0.12, 0.86],
  [0.05, 0.93],
  // Snug collar above the shoulders: its opening is narrower than the neck,
  // so the shell has no hole and the neck shows instead of the inside. It
  // rises to the base of the neck, not to the collarbone: a collar that stops
  // low leaves the neck absurdly long.
  [0.036, 0.955],
];
/**
 * The shorts: a pear that goes on below the hip and closes under the seat, so
 * the seat and the thighs are one surface instead of a shell with a hole under
 * it. It flares out to the hips, which are wider than the waist.
 */
const SHORTS_PROFILE: Array<[number, number]> = [
  [0.03, -0.07],
  [0.105, -0.055],
  [0.135, -0.02],
  [0.15, 0.04],
  [0.16, 0.12],
  [0.155, 0.22],
];

export interface CyclistMaterials {
  frame: THREE.MeshStandardMaterial;
  frameDark: THREE.MeshStandardMaterial;
  tire: THREE.MeshStandardMaterial;
  rim: THREE.MeshStandardMaterial;
  hub: THREE.MeshStandardMaterial;
  skin: THREE.MeshStandardMaterial;
  jersey: THREE.MeshStandardMaterial;
  /** The torso shell: the only surface a downloaded jersey is painted on. */
  jerseyBody: THREE.MeshStandardMaterial;
  /** The sleeves: the same picture as the torso, wrapped round the arm. */
  jerseySleeve: THREE.MeshStandardMaterial;
  jerseyDark: THREE.MeshStandardMaterial;
  shorts: THREE.MeshStandardMaterial;
  socks: THREE.MeshStandardMaterial;
  sockBand: THREE.MeshStandardMaterial;
  shoe: THREE.MeshStandardMaterial;
  sole: THREE.MeshStandardMaterial;
  helmet: THREE.MeshStandardMaterial;
  helmetTrim: THREE.MeshStandardMaterial;
  /** Vent openings: rounded slots laid on the shell. */
  vent: THREE.MeshStandardMaterial;
  /** The dark trim: the mouth line and the head unit's screen. */
  glasses: THREE.MeshStandardMaterial;
  /** The sunglasses' lenses, bridge and arms. */
  eyewear: THREE.MeshStandardMaterial;
  hair: THREE.MeshStandardMaterial;
  beard: THREE.MeshStandardMaterial;
  /** Black anodised parts: post, cranks, calipers, mount, bottles. */
  black: THREE.MeshStandardMaterial;
  /** Bar tape and hoods. */
  tape: THREE.MeshStandardMaterial;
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
    jerseyBody: new THREE.MeshStandardMaterial({
      color: hex(profile.jersey),
      roughness: 0.62,
      metalness: 0.03,
    }),
    jerseySleeve: new THREE.MeshStandardMaterial({
      color: hex(profile.jersey),
      roughness: 0.62,
      metalness: 0.03,
    }),
    jerseyDark: new THREE.MeshStandardMaterial({
      color: shade(profile.jersey, 0.5),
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
    helmet: new THREE.MeshStandardMaterial({ color: 0xf7f9fc, roughness: 0.2, metalness: 0.04 }),
    helmetTrim: new THREE.MeshStandardMaterial({ color: 0xc7cfd9, roughness: 0.35, metalness: 0.05 }),
    // Double sided: a vent is a single curved skin, visible from either side of
    // its rim where the shell curves away.
    vent: new THREE.MeshStandardMaterial({
      color: 0x16181c,
      roughness: 0.88,
      metalness: 0.02,
      side: THREE.DoubleSide,
    }),
    glasses: new THREE.MeshStandardMaterial({ color: 0x141a20, roughness: 0.16, metalness: 0.6 }),
    eyewear: new THREE.MeshStandardMaterial({
      color: hex(profile.glassesColour),
      roughness: 0.16,
      metalness: 0.6,
    }),
    hair: new THREE.MeshStandardMaterial({ color: hex(profile.hairColour), roughness: 0.92 }),
    beard: new THREE.MeshStandardMaterial({ color: hex(profile.beardColour), roughness: 0.92 }),
    black: new THREE.MeshStandardMaterial({ color: 0x20242b, roughness: 0.34, metalness: 0.5 }),
    // Bar tape: dark, but with a sheen, or the bar reads as a flat silhouette
    // from the handlebar camera.
    tape: new THREE.MeshStandardMaterial({ color: 0x2b313a, roughness: 0.5, metalness: 0.06 }),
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

/**
 * A vent: a rounded slot laid on the shell, not a rectangular patch of a
 * sphere. Its width falls to nothing at both ends along a circular profile, so
 * the opening ends in round corners like a real intake, and keeps its full
 * width in the middle.
 */
function ventGeometry(
  phiCentre: number,
  phiWidth: number,
  thetaStart: number,
  thetaLength: number,
  radius = 1.004,
  stepsV = 14,
  stepsU = 8,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  const rounded = 0.24;
  for (let iy = 0; iy <= stepsV; iy++) {
    const v = iy / stepsV;
    const theta = thetaStart + v * thetaLength;
    const edge = Math.min(v, 1 - v) / rounded;
    // Quarter circle: 0 at the tip, 1 where the straight part begins.
    const width = edge >= 1 ? 1 : Math.sqrt(Math.max(0, 1 - (1 - edge) ** 2));
    for (let ix = 0; ix <= stepsU; ix++) {
      const phi = phiCentre + (ix / stepsU - 0.5) * phiWidth * width;
      const sin = Math.sin(theta);
      positions.push(
        -radius * Math.cos(phi) * sin,
        radius * Math.cos(theta),
        radius * Math.sin(phi) * sin,
      );
    }
  }
  for (let iy = 0; iy < stepsV; iy++) {
    for (let ix = 0; ix < stepsU; ix++) {
      const a = iy * (stepsU + 1) + ix;
      const b = a + 1;
      const c = a + stepsU + 1;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/** A flat piece of webbing between two points, for the helmet straps. */
function strap(
  a: THREE.Vector3,
  b: THREE.Vector3,
  width: number,
  thickness: number,
  material: THREE.Material,
): THREE.Mesh {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = Math.max(0.001, dir.length());
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, len, thickness), material);
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(UP, dir.normalize());
  return mesh;
}

/** A unit-length tube placed between two moving points (legs, arms). */
function limb(
  radiusA: number,
  radiusB: number,
  material: THREE.Material,
  segments = 12,
): THREE.Mesh {
  return new THREE.Mesh(new THREE.CylinderGeometry(radiusB, radiusA, 1, segments), material);
}

/** Aim a unit limb between two points, `thickness` scaling its section only. */
function setLimb(mesh: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3, thickness = 1): void {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  if (len < 1e-5) return;
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(UP, dir.clone().normalize());
  mesh.scale.set(thickness, len, thickness);
}

function ball(radius: number, material: THREE.Material, segments = 14): THREE.Mesh {
  return new THREE.Mesh(new THREE.SphereGeometry(radius, segments, Math.max(8, segments - 4)), material);
}

function smoothstep(a: number, b: number, x: number): number {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Bends the shell along the spine: the ring centres move back at the lumbar
 * and forward at the chest, so the body has a back and a chest instead of
 * being a straight sausage. Faded out at the collar to keep the neck on axis.
 */
function spineOffset(y: number): number {
  const chest = -0.022 * smoothstep(0.28, 0.72, y) * (1 - smoothstep(0.82, 0.98, y));
  const lumbar = 0.012 * smoothstep(0.02, 0.26, y) * (1 - smoothstep(0.26, 0.58, y));
  return chest + lumbar;
}

/** The shell is bent, so the bands and the pockets must follow the same curve. */
const SHELL_DEPTH = 0.84;

function bendSpine(geometry: THREE.BufferGeometry): void {
  const position = geometry.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < position.count; i++) {
    position.setZ(i, position.getZ(i) + spineOffset(position.getY(i)));
  }
  position.needsUpdate = true;
  geometry.computeVertexNormals();
}

/** One smooth body of revolution from a (radius, height) profile. */
/**
 * Unwrap a downloaded jersey onto the torso: the front picture takes the half
 * of the lathe that faces the road (u 0 → 0,5), the back picture the half that
 * faces the chase camera (0,5 → 1). Each picture wraps round its own half, so
 * its left edge lands on the rider's right side, as a printed panel does.
 *
 * Only the body of the pattern is taken: the sleeves of the picture belong to
 * the arms, so they are not repeated on the flanks of the torso.
 */
function unwrapJersey(geometry: THREE.BufferGeometry): void {
  geometry.computeBoundingBox();
  const box = geometry.boundingBox ?? new THREE.Box3();
  const height = Math.max(1e-5, box.max.y - box.min.y);
  const position = geometry.getAttribute('position') as THREE.BufferAttribute;
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i);
    const y = position.getY(i);
    const z = position.getZ(i);
    const angle = z <= 0 ? Math.atan2(x, -z) : Math.atan2(x, z);
    const u = 0.5 - angle / Math.PI;
    const body = JERSEY_PATTERN.sleeveBand + u * (1 - JERSEY_PATTERN.sleeveBand * 2);
    uv.setXY(i, (z <= 0 ? 0 : 0.5) + body * 0.5, (y - box.min.y) / height);
  }
  uv.needsUpdate = true;
}

/**
 * A sleeve takes the outer band of the picture, turned a quarter turn (the
 * cuff of the drawing at the end of the arm) and folded back round the arm,
 * since the photo only shows the top side of the sleeve.
 */
function unwrapSleeve(geometry: THREE.BufferGeometry, side: number): void {
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute;
  // Image left is the rider's right, as on the torso: the front picture's left
  // edge is sewn to the rider's right side.
  const band = JERSEY_PATTERN.sleeveBand;
  const shoulderEdge = side > 0 ? 1 - band : band;
  const cuffEdge = side > 0 ? 0.98 : 0.02;
  for (let i = 0; i < uv.count; i++) {
    const wrap = uv.getX(i);
    const along = uv.getY(i);
    // Triangular fold: the band is wrapped once round the arm and mirrored, so
    // both sides of the sleeve show the same printed face.
    const across = wrap < 0.5 ? wrap * 2 : (1 - wrap) * 2;
    const panelU = shoulderEdge + (cuffEdge - shoulderEdge) * along;
    const panelV =
      JERSEY_PATTERN.sleeveBottom +
      across * (JERSEY_PATTERN.sleeveTop - JERSEY_PATTERN.sleeveBottom);
    // The atlas holds the front picture on its left half.
    uv.setXY(i, panelU * 0.5, panelV);
  }
  uv.needsUpdate = true;
}

function shell(
  profile: Array<[number, number]>,
  material: THREE.Material,
  length: number,
  grow = 0,
  girth = 1,
): THREE.Mesh {
  const points = profile.map(([radius, y]) => new THREE.Vector2(radius + grow, y));
  const geometry = new THREE.LatheGeometry(points, 24);
  bendSpine(geometry);
  const mesh = new THREE.Mesh(geometry, material);
  // Wider than deep, like a torso; the length comes from the hip→shoulder span.
  // `girth` thickens the section for a heavier rider without lengthening it.
  mesh.scale.set(1.04 * girth, length, SHELL_DEPTH * girth);
  return mesh;
}

/** The silhouette's radius at a fraction of the torso, interpolated. */
function profileRadius(profile: Array<[number, number]>, fraction: number): number {
  if (fraction <= profile[0][1]) return profile[0][0];
  for (let i = 1; i < profile.length; i++) {
    const [radius0, y0] = profile[i - 1];
    const [radius1, y1] = profile[i];
    if (fraction <= y1) {
      const t = (fraction - y0) / Math.max(1e-5, y1 - y0);
      return radius0 + (radius1 - radius0) * t;
    }
  }
  return profile[profile.length - 1][0];
}

/**
 * A band of the jersey itself, not a ring laid over it: the same silhouette,
 * a few millimetres proud. A torus at the shell's radius fought with the shell
 * and the seam came out as a jagged line across the chest.
 */
function bandShell(
  profile: Array<[number, number]>,
  material: THREE.Material,
  length: number,
  from: number,
  to: number,
  grow: number,
  girth: number,
): THREE.Mesh {
  const steps = 6;
  const points = Array.from({ length: steps + 1 }, (_, index) => {
    const fraction = from + ((to - from) * index) / steps;
    return new THREE.Vector2(profileRadius(profile, fraction) + grow, fraction);
  });
  const geometry = new THREE.LatheGeometry(points, 24);
  bendSpine(geometry);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.scale.set(1.04 * girth, length, SHELL_DEPTH * girth);
  return mesh;
}

/**
 * The rim's cross-section as a ring: its radial height is the rim depth, so a
 * 20 mm climbing rim and a 60 mm aero rim are the same wheel with a different
 * fairing.
 */
function rimRingGeometry(radius: number, depth: number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.absarc(0, 0, radius, 0, Math.PI * 2, false);
  const hole = new THREE.Path();
  hole.absarc(0, 0, Math.max(0.02, radius - depth), 0, Math.PI * 2, true);
  shape.holes.push(hole);
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: 0.026,
    bevelEnabled: false,
    curveSegments: 44,
  });
  geometry.translate(0, 0, -0.013);
  geometry.rotateY(Math.PI / 2);
  return geometry;
}

function makeWheel(
  radius: number,
  materials: CyclistMaterials,
  rimDepth: number,
): { spin: THREE.Group; mesh: THREE.Group } {
  const root = new THREE.Group();
  const spin = new THREE.Group();
  root.add(spin);

  const rimRadius = Math.max(0.12, radius - 0.032);
  // The fairing never eats the whole wheel: a 65 mm rim on a 26" wheel keeps
  // room for the spokes and the hub.
  const depth = clamp(rimDepth, 0.012, Math.max(0.012, rimRadius - 0.1));

  const tire = new THREE.Mesh(new THREE.TorusGeometry(radius - 0.023, 0.023, 10, 40), materials.tire);
  tire.rotation.y = Math.PI / 2;
  spin.add(tire);

  const rim = new THREE.Mesh(new THREE.TorusGeometry(rimRadius, 0.011, 6, 40), materials.rim);
  rim.rotation.y = Math.PI / 2;
  spin.add(rim);

  const fairing = new THREE.Mesh(rimRingGeometry(rimRadius - 0.004, depth), materials.rim);
  spin.add(fairing);

  // Twenty spokes in one draw call, cross-laced in pairs so the wheel reads as
  // a real one instead of a flat disc.
  const spokes = 20;
  const spokeMesh = new THREE.InstancedMesh(
    new THREE.BoxGeometry(0.0026, Math.max(0.05, (rimRadius - depth - 0.02) * 2), 0.0026),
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
  valve.position.set(0, rimRadius - depth - 0.012, 0);
  spin.add(valve);

  // Disc: a steel rotor on the non-drive side, turning with the wheel.
  const rotor = new THREE.Mesh(
    new THREE.CylinderGeometry(0.075, 0.075, 0.0025, 30),
    materials.chain,
  );
  rotor.rotation.z = Math.PI / 2;
  rotor.position.x = -0.052;
  spin.add(rotor);
  const spider = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, 0.006, 16), materials.black);
  spider.rotation.z = Math.PI / 2;
  spider.position.x = -0.052;
  spin.add(spider);

  return { spin, mesh: root };
}

/** Drop bar with hoods: the curve is a real tube, not a straight cylinder. */
function makeHandlebar(materials: CyclistMaterials): THREE.Group {
  const bar = new THREE.Group();

  // Black bar tape on the tops, either side of the stem clamp, and on the
  // drops: the bar itself is only bare at the clamp.
  for (const side of [-1, 1]) {
    const top = new THREE.Mesh(new THREE.CylinderGeometry(0.0165, 0.0165, 0.15, 18), materials.tape);
    top.rotation.z = Math.PI / 2;
    top.position.copy(HANDLEBAR).add(new THREE.Vector3(side * 0.095, 0, 0));
    bar.add(top);
  }
  const clamp = new THREE.Mesh(new THREE.CylinderGeometry(0.019, 0.019, 0.07, 18), materials.black);
  clamp.rotation.z = Math.PI / 2;
  clamp.position.copy(HANDLEBAR);
  bar.add(clamp);

  // Out-front GPS mount with its head unit, ahead of the clamp.
  // Out-front GPS mount with its head unit. The head tilts up towards the
  // rider, so its screen reads in the handlebar view.
  const mount = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.012, 0.07), materials.black);
  mount.position.set(0, HANDLEBAR.y + 0.013, HANDLEBAR.z - 0.055);
  const head = new THREE.Group();
  head.position.set(0, HANDLEBAR.y + 0.03, HANDLEBAR.z - 0.115);
  head.rotation.x = 0.32;
  const unit = new THREE.Mesh(new THREE.BoxGeometry(0.062, 0.024, 0.088), materials.black);
  // The screen is a flat picture: the ride paints the numbers on it.
  const screen = new THREE.Mesh(
    new THREE.PlaneGeometry(0.056, 0.08),
    new THREE.MeshBasicMaterial({ color: '#0b0f14', toneMapped: false }),
  );
  screen.name = 'gps-screen';
  screen.position.set(0, 0.0125, 0);
  // Flat on the head, the top of the picture away from the rider: a page on a
  // table reads with its top at the far edge.
  screen.rotation.set(-Math.PI / 2, 0, 0);
  head.add(unit, screen);
  bar.add(mount, head);

  for (const side of [-1, 1]) {
    // The drop starts on the bar's own axis, inside its end: the old start, a
    // little behind, left a hole between the bar and the hood. It also stays
    // inside the hands, so no end sticks out past the gloves.
    const points = [
      new THREE.Vector3(side * 0.168, HANDLEBAR.y, HANDLEBAR.z),
      new THREE.Vector3(side * 0.172, HANDLEBAR.y - 0.005, HANDLEBAR.z - 0.05),
      new THREE.Vector3(side * 0.172, HANDLEBAR.y - 0.06, HANDLEBAR.z - 0.09),
      new THREE.Vector3(side * 0.168, HANDLEBAR.y - 0.12, HANDLEBAR.z - 0.1),
      new THREE.Vector3(side * 0.162, HANDLEBAR.y - 0.17, HANDLEBAR.z - 0.05),
      new THREE.Vector3(side * 0.158, HANDLEBAR.y - 0.185, HANDLEBAR.z + 0.02),
    ];
    const curve = new THREE.CatmullRomCurve3(points);
    // Smooth enough to hold up a few centimetres from the handlebar camera.
    bar.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 40, 0.0135, 14, false), materials.tape));
    // The free end of the drop is capped: an open tube seen end-on shows its
    // rim as a pair of sharp fins. The other end is inside the bar.
    const plug = new THREE.Mesh(new THREE.SphereGeometry(0.0135, 14, 10), materials.tape);
    plug.position.copy(points[points.length - 1]);
    bar.add(plug);

    // Hoods and brake levers, where the hands actually rest. A rounded hood
    // and a curved lever blade: hard boxes read as broken shapes from close by.
    const hood = new THREE.Mesh(new THREE.CapsuleGeometry(0.017, 0.07, 8, 20), materials.tape);
    hood.rotation.x = Math.PI / 2;
    // The hood sits on the bar: a hood raised above it left a hole of daylight
    // between the two, right under the hand.
    hood.scale.set(1.1, 1, 0.9);
    hood.position.set(side * 0.176, HANDLEBAR.y + 0.031, HANDLEBAR.z - 0.05);
    bar.add(hood);
    // The blade starts inside the hood, or a gap would show under the hand.
    const leverCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(side * 0.18, HANDLEBAR.y + 0.045, HANDLEBAR.z - 0.075),
      new THREE.Vector3(side * 0.183, HANDLEBAR.y - 0.02, HANDLEBAR.z - 0.095),
      new THREE.Vector3(side * 0.182, HANDLEBAR.y - 0.085, HANDLEBAR.z - 0.11),
    ]);
    const lever = new THREE.Mesh(
      new THREE.TubeGeometry(leverCurve, 20, 0.0065, 12, false),
      materials.black,
    );
    const leverTip = new THREE.Mesh(new THREE.SphereGeometry(0.0065, 10, 8), materials.black);
    leverTip.position.copy(leverCurve.getPoint(1));
    bar.add(lever, leverTip);


  }
  return bar;
}

/** One arm, kept so it can be re-aimed when the rider stands up. */
interface ArmBone {
  side: number;
  shoulder: THREE.Vector3;
  hand: THREE.Vector3;
  /** Short sleeve: a straight tube, cut square at the bicep. */
  sleeve: THREE.Mesh;
  upper: THREE.Mesh;
  fore: THREE.Mesh;
  joint: THREE.Mesh;
  /** The gloved fist that wraps the hood or the drop. */
  glove: THREE.Mesh;
}

export class Cyclist {
  readonly group = new THREE.Group();
  readonly materials: CyclistMaterials;
  readonly wheelRadius: number;
  private profile: RiderProfile;
  private pitchGroup = new THREE.Group();
  private leanGroup = new THREE.Group();
  /** The bar computer's screen: painted with the ride's numbers, built lazily. */
  private barScreenMaterial: THREE.MeshBasicMaterial | null = null;
  private barScreenCanvas: HTMLCanvasElement | null = null;
  private barScreenTexture: THREE.CanvasTexture | null = null;
  private barScreenAt = 0;
  private rearWheel: THREE.Group;
  private frontWheel: THREE.Group;
  private crank = new THREE.Group();
  private pedals: THREE.Group[] = [];
  /** Upper body, pivoted on the hip so the rider can stand up. */
  private upper = new THREE.Group();
  private arms: ArmBone[] = [];
  private stand = 0;
  /** Seated aero tuck: 0 cruising, 1 folded low over the hoods. */
  private aero = 0;
  /** Hands on the drops: 0 on the hoods, 1 down in the drops. */
  private drops = 0;
  /** Effort: leans the torso further forward as the power grows. */
  private drive = 0;
  /** Foot down: 0 clipped in, 1 stopped with a foot on the road. */
  private planted = 0;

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
  /** Crank angle, kept across coasting so the pedals do not jump. */
  private crankAngle = 0;
  /** Distance at the previous frame, to advance the cranks by the ride. */
  private crankDistance: number | null = null;
  private thighLength = THIGH;
  private shinLength = SHIN;
  /** Section factor: 1 for the reference build, more for a heavier rider. */
  private thickness = 1;
  private girth = 1;
  /** Where the rider's hips sit: rises with the height, the saddle with them. */
  private readonly hip = new THREE.Vector3();
  /** A downloaded jersey painted on the torso, kept across repaints. */
  private jerseyTexture: THREE.Texture | null = null;
  /** A downloaded sock picture wrapped around the socks, kept across repaints. */
  private sockTexture: THREE.Texture | null = null;
  /** The drawn chest band and rear pockets, hidden under a downloaded jersey. */
  private chestBand: THREE.Mesh | null = null;
  private pockets: THREE.Mesh | null = null;
  /** The modelled helmet, hidden while a downloaded one is worn. */
  private proceduralHelmet!: THREE.Group;
  private head!: THREE.Group;
  private hairCap!: THREE.Mesh;
  private hairNape!: THREE.Mesh;
  private beardGroup!: THREE.Group;
  private glassesGroup!: THREE.Group;
  private glassesHolder: THREE.Group | null = null;
  private helmetHolder: THREE.Group | null = null;

  constructor(profile: RiderProfile = DEFAULT_RIDER) {
    this.profile = { ...profile };
    const materials = makeMaterials(profile);
    this.materials = materials;
    const radius = wheelRadiusM(profile);
    this.wheelRadius = radius;
    const scale = bodyScale(profile);
    this.thighLength = THIGH * scale;
    this.shinLength = SHIN * scale;
    // The rider grows from the saddle, and the hips rise with the legs: a
    // taller rider is not left with the same saddle height under longer legs.
    this.hip.set(HIP.x, HIP.y + (scale - 1) * HIP_RISE, HIP.z);
    // Morphology: the height stretches the rider (bodyScale), the weight
    // thickens him. The square root of the BMI ratio is a linear factor: a
    // heavier rider gains girth, not volume, and the bike stays the same size.
    const metres = profile.heightCm / 100;
    const referenceBmi = DEFAULT_RIDER.weightKg / (REFERENCE_HEIGHT_CM / 100) ** 2;
    const girth = clamp(
      Math.sqrt(profile.weightKg / (metres * metres) / referenceBmi),
      0.78,
      1.3,
    );
    this.girth = girth;
    this.thickness = girth * (0.86 + 0.14 * scale);
    const thickness = this.thickness;
    /** Body point scaled about the hip: the rider grows from the saddle. */
    const hip = this.hip;
    const body = (x: number, y: number, z: number) =>
      new THREE.Vector3(x, hip.y + (y - HIP.y) * scale, hip.z + (z - HIP.z) * scale);

    // Hubs sit one wheel radius above the road; the frame hangs from them.
    const rearHub = new THREE.Vector3(0, radius, BOTTOM_BRACKET.z + CHAINSTAY);
    const frontHub = new THREE.Vector3(0, radius, rearHub.z - WHEELBASE);

    this.group.name = 'cyclist';
    this.group.add(this.pitchGroup);
    this.pitchGroup.add(this.leanGroup);

    const rear = makeWheel(radius, materials, profile.rimDepthMm / 1000);
    const front = makeWheel(radius, materials, profile.rimDepthMm / 1000);
    this.rearWheel = rear.spin;
    this.frontWheel = front.spin;
    rear.mesh.position.copy(rearHub);
    front.mesh.position.copy(frontHub);
    this.leanGroup.add(rear.mesh, front.mesh);

    // --- Frame -----------------------------------------------------------
    this.leanGroup.add(
      tube(BOTTOM_BRACKET, SEAT_TOP, 0.026, 0.019, materials.frame),
      tube(BOTTOM_BRACKET, HEAD_TUBE_BOTTOM, 0.03, 0.024, materials.frame),
      tube(SEAT_TOP, HEAD_TUBE_TOP, 0.02, 0.019, materials.frame),
      tube(HEAD_TUBE_BOTTOM, HEAD_TUBE_TOP, 0.027, 0.027, materials.frame),
    );
    // Seat post, in black, with its clamp: the compact frame leaves it visible.
    // The saddle follows the hips, so the post grows with a tall rider and
    // shortens for a small one instead of the frame changing size.
    const saddlePoint = new THREE.Vector3(SADDLE.x, hip.y + (SADDLE.y - HIP.y), SADDLE.z);
    const seatPost = tube(
      new THREE.Vector3(0, 0.762, 0.315),
      saddlePoint,
      0.0145,
      0.0135,
      materials.black,
    );
    const postClamp = new THREE.Mesh(
      new THREE.CylinderGeometry(0.019, 0.019, 0.03, 12),
      materials.black,
    );
    postClamp.position.set(0, 0.808, 0.33);
    this.leanGroup.add(seatPost, postClamp);
    for (const side of [-1, 1]) {
      this.leanGroup.add(
        tube(
          new THREE.Vector3(side * 0.05, BOTTOM_BRACKET.y, BOTTOM_BRACKET.z),
          new THREE.Vector3(side * 0.055, rearHub.y, rearHub.z),
          0.014,
          0.01,
          materials.frame,
        ),
        tube(
          new THREE.Vector3(side * 0.03, 0.773, 0.305),
          new THREE.Vector3(side * 0.05, rearHub.y, rearHub.z),
          0.012,
          0.009,
          materials.frame,
        ),
        tube(
          new THREE.Vector3(side * 0.03, HEAD_TUBE_BOTTOM.y - 0.005, HEAD_TUBE_BOTTOM.z),
          new THREE.Vector3(side * 0.05, frontHub.y, frontHub.z),
          0.015,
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
    // Disc-brake calipers, fixed on the fork blade and on the chainstay.
    for (const [hub, dz] of [
      [frontHub, -0.05],
      [rearHub, 0.03],
    ] as const) {
      const caliper = new THREE.Mesh(
        new THREE.BoxGeometry(0.024, 0.06, 0.04),
        materials.black,
      );
      caliper.position.set(-0.062, hub.y + 0.07, hub.z + dz);
      this.leanGroup.add(caliper);
    }

    // --- Saddle ----------------------------------------------------------
    // Short and set under the seat: a long saddle came out through the top of
    // the buttocks, where only its nose should show.
    const saddle = ball(0.078, materials.black, 16);
    saddle.scale.set(0.9, 0.34, 1.35);
    saddle.position.copy(saddlePoint).add(new THREE.Vector3(0, 0.005, -0.06));
    this.leanGroup.add(saddle);

    // --- Cockpit ---------------------------------------------------------
    const bar = makeHandlebar(materials);
    this.leanGroup.add(bar);
    const screen = bar.getObjectByName('gps-screen') as THREE.Mesh | undefined;
    this.barScreenMaterial = (screen?.material as THREE.MeshBasicMaterial) ?? null;
    this.leanGroup.add(tube(HEAD_TUBE_TOP, HANDLEBAR, 0.015, 0.014, materials.black));

    // --- Drivetrain ------------------------------------------------------
    // Black crankset: a solid ring with only the teeth left in bare steel.
    const chainring = new THREE.Mesh(
      new THREE.CylinderGeometry(0.092, 0.092, 0.004, 26),
      materials.black,
    );
    chainring.rotation.z = Math.PI / 2;
    chainring.position.set(0.048, BOTTOM_BRACKET.y, BOTTOM_BRACKET.z);
    const teeth = new THREE.Mesh(new THREE.TorusGeometry(0.098, 0.005, 5, 30), materials.chain);
    teeth.rotation.y = Math.PI / 2;
    teeth.position.set(0.048, BOTTOM_BRACKET.y, BOTTOM_BRACKET.z);
    this.leanGroup.add(chainring, teeth);

    // Cassette: eight sprockets, the big one inboard, the small one outboard,
    // from a 28 to an 11 — radii from the 12,7 mm chain pitch.
    const sprockets = 8;
    for (let index = 0; index < sprockets; index++) {
      const radius = 0.0566 - index * 0.0048;
      const sprocket = new THREE.Mesh(
        new THREE.CylinderGeometry(radius, radius, 0.0018, 22),
        materials.chain,
      );
      sprocket.rotation.z = Math.PI / 2;
      sprocket.position.set(0.028 + index * 0.0042, rearHub.y, rearHub.z);
      this.leanGroup.add(sprocket);
    }
    // Lockring and hub body behind the smallest sprocket.
    const lockring = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.012, 14), materials.black);
    lockring.rotation.z = Math.PI / 2;
    lockring.position.set(0.064, rearHub.y, rearHub.z);
    this.leanGroup.add(lockring);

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

    // Two black bottles in their cages, on the down tube and the seat tube.
    // Each one lies along its tube, set off along the tube's own normal in the
    // frame plane (towards the rider on the down tube, forward on the seat
    // tube), never sideways: a bottle belongs on the frame, not beside it.
    const bottles: Array<{
      a: THREE.Vector3;
      b: THREE.Vector3;
      t: number;
      side: number;
      off: number;
    }> = [
      // Down tube: the cage sits on top of the tube, towards the rider.
      { a: BOTTOM_BRACKET, b: HEAD_TUBE_BOTTOM, t: 0.52, side: 1, off: 0.066 },
      // Seat tube: on its front face, towards the down tube.
      { a: BOTTOM_BRACKET, b: SEAT_TOP, t: 0.5, side: -1, off: 0.062 },
    ];
    for (const { a, b, t, side, off } of bottles) {
      const dir = new THREE.Vector3().subVectors(b, a).normalize();
      // Normal of the tube in the bike's plane: a quarter turn about x.
      const normal = new THREE.Vector3(0, -dir.z, dir.y).multiplyScalar(side);
      const holder = new THREE.Group();
      holder.position.copy(a).lerp(b, t).addScaledVector(normal, off);
      holder.quaternion.setFromUnitVectors(UP, dir);
      const bottle = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, 0.19, 14), materials.sole);
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.028, 0.03, 12), materials.tape);
      cap.position.y = 0.098;
      const cage = new THREE.Mesh(new THREE.TorusGeometry(0.036, 0.0035, 4, 18), materials.chain);
      cage.rotation.x = Math.PI / 2;
      cage.position.y = -0.02;
      holder.add(bottle, cap, cage);
      this.leanGroup.add(holder);
    }

    // --- Crank and pedals ------------------------------------------------
    // The arms live in the crank group and turn with it; the pedals are set at
    // the arms' ends (local space) and counter-rotated to stay level, so a foot
    // never ends up inside a platform.
    this.crank.position.copy(BOTTOM_BRACKET);
    this.leanGroup.add(this.crank);
    for (const side of [-1, 1]) {
      const sign = side;
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.017, CRANK_RADIUS, 0.026), materials.black);
      arm.position.set(side * 0.085, (sign * CRANK_RADIUS) / 2, 0);
      this.crank.add(arm);

      const pedal = new THREE.Group();
      pedal.position.set(side * 0.085, sign * CRANK_RADIUS, 0);
      const platform = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.013, 0.095), materials.frameDark);
      platform.position.y = 0.0065;
      pedal.add(platform);
      this.crank.add(pedal);
      this.pedals.push(pedal);
    }

    // --- Rider -----------------------------------------------------------
    // The shell runs from the hip up to the base of the neck, the shoulders at
    // 0,8 of it: the head then sits on a short neck, not on a stick.
    const torsoTop = body(0, 1.45, -0.19);
    const torsoLength = hip.distanceTo(torsoTop);
    const torsoDir = new THREE.Vector3().subVectors(torsoTop, hip).normalize();
    const shoulderJoint = body(0, 1.335, -0.1);

    // Everything above the hips is one group pivoted on the hip: standing up is
    // a lift and a rock of this group, the legs staying solved by IK.
    this.upper.position.copy(hip);
    const upperInner = new THREE.Group();
    upperInner.position.copy(hip).multiplyScalar(-1);
    this.upper.add(upperInner);
    this.leanGroup.add(this.upper);

    // One continuous shell for the shorts, one for the jersey: same profile at
    // the hem, so the body has no seam and no tube-and-ball look.
    const shorts = shell(SHORTS_PROFILE, materials.shorts, torsoLength, 0, girth);
    shorts.position.copy(HIP);
    shorts.quaternion.setFromUnitVectors(UP, torsoDir);
    upperInner.add(shorts);

    const torso = shell(TORSO_PROFILE, materials.jerseyBody, torsoLength, 0.002, girth);
    unwrapJersey(torso.geometry);
    torso.position.copy(hip);
    torso.quaternion.setFromUnitVectors(UP, torsoDir);
    upperInner.add(torso);

    // Jersey hem and chest band, both following the oval and the curve of the
    // torso: sitting on the hip axis, they would float off the chest.
    const backAxis = new THREE.Vector3(0, -torsoDir.z, torsoDir.y).normalize();
    const onSpine = (fraction: number) =>
      hip.clone()
        .addScaledVector(torsoDir, torsoLength * fraction)
        .addScaledVector(backAxis, spineOffset(fraction) * SHELL_DEPTH);

    // No hem ring: the shorts are a touch wider than the jersey, so the change
    // of colour already marks the waist, and a ring there stuck out as a flap.

    // The chest band is a slice of the jersey itself, 5 mm proud: laid on the
    // same silhouette, it hugs the chest instead of cutting through it.
    const band = bandShell(
      TORSO_PROFILE,
      materials.jerseyDark,
      torsoLength,
      0.575,
      0.645,
      0.005,
      girth,
    );
    band.position.copy(hip);
    band.quaternion.setFromUnitVectors(UP, torsoDir);
    upperInner.add(band);
    this.chestBand = band;

    // Rear pocket panel: a shallow curved shell on the back of the jersey, the
    // rider being mostly seen from behind in the ride.
    const pockets = new THREE.Mesh(
      new THREE.CylinderGeometry(0.121, 0.121, 0.1, 18, 1, true, -0.6, 1.2),
      materials.jerseyDark,
    );
    pockets.position.copy(onSpine(0.26));
    pockets.quaternion.setFromUnitVectors(UP, torsoDir);
    pockets.scale.set(girth, 1, girth);
    upperInner.add(pockets);
    this.pockets = pockets;

    // Neck, head, helmet, glasses. The face is a few volumes (skull, jaw, chin,
    // cheekbones, nose, ears) rather than one ball, so it holds up in the
    // preview where the camera can come within two metres of the head.
    // The jersey closes at the base of the neck and the head sits higher: a
    // collar level with the jaw swallowed the neck whole, so a hand's width of
    // it now shows between the collar and the chin.
    const neckBase = hip.clone().addScaledVector(torsoDir, torsoLength * 0.86);
    const neckTop = body(0, 1.545, -0.2);
    // A neck is about 11 cm across, not 13: wider than the collar's opening so
    // no ring of jersey interior shows, but no longer a tree trunk. It follows
    // the build, slightly: a heavier rider has a stronger neck, not a wider one.
    const neckGirth = 0.88 + 0.12 * girth;
    upperInner.add(
      tube(neckBase, neckTop, 0.049 * neckGirth, 0.043 * neckGirth, materials.skin, 14),
    );

    const head = new THREE.Group();
    head.position.copy(body(0, 1.565, -0.213));
    upperInner.add(head);
    this.head = head;

    // The skull is longer than it is wide, and taller than wide, so the head
    // has a face and a nape instead of reading as a ball under the helmet.
    const skull = ball(0.1, materials.skin, 20);
    skull.scale.set(0.84, 1.02, 1.06);
    // The jaw recedes from the brow, and the chin closes it without a snout.
    const jaw = ball(0.081, materials.skin, 18);
    jaw.scale.set(0.68, 0.68, 0.74);
    jaw.position.set(0, -0.046, -0.026);
    const chin = ball(0.028, materials.skin, 12);
    chin.scale.set(0.95, 0.6, 0.72);
    chin.position.set(0, -0.078, -0.06);
    head.add(skull, jaw, chin);
    for (const side of [-1, 1]) {
      // One ear per side, tucked under the helmet edge. No cheekbone ball: half
      // sunk in the skull it only showed as a dark seam where the two surfaces
      // met, and the face reads better without it.
      const ear = ball(0.022, materials.skin, 10);
      ear.scale.set(0.22, 0.8, 0.55);
      ear.position.set(side * 0.072, -0.018, 0.014);
      head.add(ear);
    }
    // The nose passes just under the glasses, the mouth is a thin shadow line.
    const nose = ball(0.011, materials.skin, 10);
    nose.scale.set(0.72, 1.2, 1.15);
    nose.position.set(0, -0.036, -0.09);
    const mouth = new THREE.Mesh(new THREE.BoxGeometry(0.024, 0.003, 0.006), materials.glasses);
    mouth.position.set(0, -0.059, -0.094);
    mouth.rotation.x = 0.12;
    head.add(nose, mouth);
    // Hair: a thin cap over the skull, plus the nape the helmet leaves showing
    // from behind. The length slider stretches the nape down towards the neck
    // and hides it when the rider is shaved.
    // The cap covers the back and the sides only: a full cap pushed a band of
    // hair out across the brow, under the helmet's rim.
    const hairCap = new THREE.Mesh(
      new THREE.SphereGeometry(1, 22, 14, 0, Math.PI, 0, Math.PI * 0.62),
      materials.hair,
    );
    hairCap.scale.set(0.088, 0.106, 0.112);
    hairCap.position.set(0, 0.001, 0.007);
    const hairNape = ball(0.055, materials.hair, 12);
    hairNape.scale.set(0.8, 0.32, 0.5);
    hairNape.position.set(0, -0.032, 0.052);
    head.add(hairCap, hairNape);
    this.hairCap = hairCap;
    this.hairNape = hairNape;

    // Helmet: a road shell, longer than it is wide, low over the ears and
    // tapering at the back, with a thin rim along its edge, dark vent slots and
    // the straps — the outline of a cycling helmet, not a bowl.
    const helmet = new THREE.Group();
    this.proceduralHelmet = helmet;
    helmet.position.set(0, 0.03, -0.006);
    // Tipped back a little: the shell rides higher over the brow than over the
    // nape, which is what stops it reading as a hard hat.
    helmet.rotation.x = 0.07;
    head.add(helmet);

    // Ellipsoid radii: width, height, front-to-back. 20 cm wide, 15,8 high and
    // 25,4 long: the long, low road shell of the photo, covering the skull down
    // to just above the ears.
    const HX = 0.099;
    const HY = 0.079;
    const HZ = 0.127;
    const shellGeometry = new THREE.SphereGeometry(1, 36, 20, 0, Math.PI * 2, 0, Math.PI * 0.6);
    const helmetShell = new THREE.Mesh(shellGeometry, materials.helmet);
    helmetShell.scale.set(HX, HY, HZ);
    helmet.add(helmetShell);

    // Rim: the same shell, sliced along its bottom edge and a hair wider, so
    // the helmet ends on a thin seam instead of in mid-air.
    const rim = new THREE.Mesh(
      new THREE.SphereGeometry(1, 36, 3, 0, Math.PI * 2, Math.PI * 0.56, Math.PI * 0.04),
      materials.helmetTrim,
    );
    rim.scale.set(HX * 1.006, HY * 1.006, HZ * 1.006);
    helmet.add(rim);

    // Vents: broad dark channels a couple of millimetres over the shell, along
    // the meridians. Two long ones either side of the crown run from the brow
    // over the top to the back, with a central intake and the big side openings
    // above the ears — the black shapes of the photo on a gloss white shell.
    // Every vent is set apart from its neighbour by a white ridge of at least
    // six degrees, so the black openings never close into a continuous band
    // round the shell: thin at the front, broad at the temples and the sides.
    const vents: Array<[number, number, number, number]> = [
      // The brow: narrow slots.
      [-Math.PI / 2 - 0.26, 0.14, 0.2, 0.34],
      [-Math.PI / 2 + 0.26, 0.14, 0.2, 0.34],
      [-Math.PI / 2, 0.1, 0.24, 0.3],
      // The temples: broad, but kept clear of the brow.
      [-Math.PI / 2 - 0.56, 0.24, 0.36, 0.2],
      [-Math.PI / 2 + 0.56, 0.24, 0.36, 0.2],
      // Above the ears: the widest openings of the shell.
      [0, 0.3, 0.34, 0.22],
      [Math.PI, 0.3, 0.34, 0.22],
      // The rear: broad at the sides, thin towards the centre.
      [Math.PI / 2 - 0.6, 0.28, 0.36, 0.18],
      [Math.PI / 2 + 0.6, 0.28, 0.36, 0.18],
      [Math.PI / 2 - 0.28, 0.14, 0.2, 0.34],
      [Math.PI / 2 + 0.28, 0.14, 0.2, 0.34],
      [Math.PI / 2, 0.1, 0.2, 0.26],
    ];
    for (const [phi, width, thetaStart, thetaLength] of vents) {
      const vent = new THREE.Mesh(
        ventGeometry(phi, width, thetaStart * Math.PI, thetaLength * Math.PI),
        materials.vent,
      );
      vent.scale.set(HX, HY, HZ);
      helmet.add(vent);
    }

    // Chin straps: flat black webbing, as on the photo — down in front of the
    // ear to a small Y junction, then under the jaw to the buckle, with the
    // rear anchor that keeps the junction from floating.
    for (const side of [-1, 1]) {
      const junction = new THREE.Vector3(side * 0.079, -0.072, -0.022);
      helmet.add(
        strap(new THREE.Vector3(side * 0.088, -0.022, -0.046), junction, 0.014, 0.003, materials.tire),
        strap(new THREE.Vector3(side * 0.093, -0.006, 0.04), junction, 0.012, 0.003, materials.tire),
        strap(junction, new THREE.Vector3(side * 0.04, -0.116, -0.052), 0.014, 0.003, materials.tire),
      );
      const clip = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.012, 0.009), materials.tire);
      clip.position.copy(junction);
      helmet.add(clip);
    }
    const buckle = new THREE.Mesh(new THREE.BoxGeometry(0.026, 0.011, 0.016), materials.tire);
    buckle.position.set(0, -0.119, -0.052);
    helmet.add(buckle);

    // Glasses: two lenses wrapped around the face, a bridge and the arms. They
    // hang in their own group, so the rider can take them off.
    const glasses = new THREE.Group();
    this.glassesGroup = glasses;
    head.add(glasses);
    for (const side of [-1, 1]) {
      const lens = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.025, 0.01), materials.eyewear);
      lens.position.set(side * 0.029, -0.002, -0.097);
      lens.rotation.y = -side * 0.38;
      glasses.add(lens);
      glasses.add(
        tube(
          new THREE.Vector3(side * 0.056, 0.001, -0.09),
          new THREE.Vector3(side * 0.086, 0.006, 0.006),
          0.0034,
          0.0028,
          materials.eyewear,
          6,
        ),
      );
    }
    const bridge = new THREE.Mesh(new THREE.BoxGeometry(0.024, 0.007, 0.009), materials.eyewear);
    bridge.position.set(0, 0.004, -0.097);
    glasses.add(bridge);

    // Beard: a chin and two jaw pieces, grown together by scaling the group
    // from the chin down and hidden when the rider is clean shaven.
    const beard = new THREE.Group();
    this.beardGroup = beard;
    head.add(beard);
    // Every piece keeps its position and grows downwards from its own middle,
    // so a full beard follows the jaw instead of hanging under the chin.
    const addBeard = (
      x: number,
      y: number,
      z: number,
      sx: number,
      sy: number,
      sz: number,
    ) => {
      const piece = ball(1, materials.beard, 12);
      piece.scale.set(sx, sy, sz);
      piece.position.set(x, y, z);
      piece.userData.height = sy;
      beard.add(piece);
    };
    addBeard(0, -0.075, -0.05, 0.045, 0.028, 0.038);
    addBeard(-0.047, -0.055, -0.02, 0.024, 0.032, 0.04);
    addBeard(0.047, -0.055, -0.02, 0.024, 0.032, 0.04);
    addBeard(0, -0.058, -0.086, 0.026, 0.008, 0.012);

    // Arms: shoulder -> elbow -> hand resting on the hoods. The bones are unit
    // limbs re-aimed every frame, so the hands stay on the bar when the rider
    // stands up and the shoulders rise above them.
    for (const side of [-1, 1]) {
      const shoulderSide = shoulderJoint
        .clone()
        .add(new THREE.Vector3(side * 0.118 * scale, -0.005, 0.012));
      const hand = new THREE.Vector3(side * 0.172, HANDLEBAR.y + 0.05, HANDLEBAR.z - 0.055);
      const elbow = shoulderSide
        .clone()
        .lerp(hand, 0.52)
        .add(new THREE.Vector3(side * 0.05, -0.055, 0.015));
      // The deltoid blends the arm into the shoulder. The sleeve is a short
      // straight tube cut square above the elbow, the skin shows from there: a
      // jersey sleeve that runs down to the elbow and tapers reads as a shirt.
      // The sleeve starts inside the jersey shell and comes out of it: a ball
      // laid on the shoulder fought with the torso and left a jagged seam, so
      // the torso's own shoulder rounds the arm now.
      const sleeveEnd = shoulderSide.clone().lerp(elbow, 0.55);
      // Narrow shoulders and arms: a 5 cm sleeve over a 4 cm arm reads as a
      // cyclist, where the old 5,5 cm tube rounded the shoulder into a ball.
      const sleeve = limb(0.05 * thickness, 0.05 * thickness, materials.jerseySleeve, 12);
      unwrapSleeve(sleeve.geometry, side);
      const upperArm = limb(0.042 * thickness, 0.036 * thickness, materials.skin, 12);
      const foreArm = limb(0.036 * thickness, 0.03 * thickness, materials.skin, 12);
      setLimb(sleeve, shoulderSide.clone().lerp(elbow, -0.18), sleeveEnd);
      setLimb(upperArm, sleeveEnd, elbow);
      setLimb(foreArm, elbow, hand);
      const joint = ball(0.036 * thickness, materials.skin);
      joint.position.copy(elbow);
      // A fist on the hood, not a ball: a wide glove stuck out past the bar and
      // left a hole of daylight under its outer edge.
      const glove = ball(0.03, materials.shorts);
      glove.scale.set(1, 0.8, 1.25);
      glove.position.copy(hand);
      this.leanGroup.add(sleeve, upperArm, foreArm, joint, glove);
      this.arms.push({
        side,
        shoulder: shoulderSide,
        hand,
        sleeve,
        upper: upperArm,
        fore: foreArm,
        joint,
        glove,
      });
    }

    // Legs: shorts down to mid-thigh, then skin, socks and shoes on the pedals.
    for (let side = 0; side < 2; side++) {
      const thigh = limb(0.077, 0.063, materials.shorts);
      const thighLow = limb(0.063, 0.046, materials.skin);
      const shin = limb(0.047, 0.033, materials.skin);
      // A knee, not a kneecap ball: 4,3 cm across, slightly longer than wide.
      const knee = ball(0.043, materials.skin);
      knee.scale.set(1, 0.94, 1.02);
      // The sock is a shade wider than the shin: at the same radius the skin
      // came through its top in white zigzags.
      const sock = limb(0.037, 0.042, materials.socks);
      const band2 = limb(0.044, 0.045, materials.sockBand);
      this.leanGroup.add(thigh, thighLow, shin, knee, sock, band2);
      this.thighs.push(thigh);
      this.thighLows.push(thighLow);
      this.shins.push(shin);
      this.knees.push(knee);
      this.socks.push(sock);
      this.sockBands.push(band2);

      // The shoe is built on the pedal platform: sole on the plate, upper
      // above it, ankle at the top of the upper. Nothing sinks any more.
      // The shoe is built around the ankle, not around the pedal axle: the
      // heel has to reach behind the ankle, where the sock goes in, otherwise a
      // hole opens at the back of the foot.
      const shoe = new THREE.Group();
      const upper = ball(1, materials.shoe, 16);
      upper.scale.set(0.038, 0.032, 0.095);
      upper.position.set(0, 0.04, -0.05);
      const sole = new THREE.Mesh(new THREE.BoxGeometry(0.074, 0.012, 0.235), materials.sole);
      sole.position.set(0, 0.012, -0.03);
      const heel = ball(1, materials.shoe, 12);
      heel.scale.set(0.036, 0.042, 0.038);
      heel.position.set(0, 0.048, 0.052);
      // Collar around the ankle: the sock enters here, so no skin shows
      // between the shoe and the leg.
      const collar = ball(1, materials.shoe, 12);
      collar.scale.set(0.04, 0.035, 0.045);
      collar.position.set(0, 0.07, 0.03);
      shoe.add(upper, sole, heel, collar);
      this.leanGroup.add(shoe);
      this.shoes.push(shoe);
    }

    this.leanGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh) obj.castShadow = true;
    });
    this.paintHead(this.profile);
  }

  /** Hair, beard and glasses: colour and length, repainted without a rebuild. */
  private paintHead(profile: RiderProfile): void {
    const hair = clamp(profile.hairLength / 100, 0, 1);
    this.materials.hair.color.set(profile.hairColour);
    this.hairCap.visible = hair > 0.02;
    const nape = this.hairNape;
    nape.visible = hair > 0.02;
    nape.scale.set(0.8, 0.3 + 1.5 * hair, 0.5);
    nape.position.set(0, -0.032 - 0.028 * hair, 0.052);

    const beard = clamp(profile.beardLength / 100, 0, 1);
    this.materials.beard.color.set(profile.beardColour);
    this.beardGroup.visible = beard > 0.02;
    // Each piece grows from its own top edge, not from the middle of the head.
    const grow = 0.5 + 1.1 * beard;
    for (const piece of this.beardGroup.children) {
      const height = typeof piece.userData.height === 'number' ? piece.userData.height : 0.03;
      piece.scale.y = height * grow;
    }

    this.materials.eyewear.color.set(profile.glassesColour);
    // The drawn pair steps aside when a downloaded one is worn; the switch
    // hides either of them.
    this.glassesGroup.visible = profile.glasses && this.glassesHolder === null;
    if (this.glassesHolder) this.glassesHolder.visible = profile.glasses;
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
    // A downloaded jersey keeps its own image: only the plain shell follows the
    // colour picker, and the image is rebuilt with its base colour elsewhere.
    if (!this.jerseyTexture) {
      m.jerseyBody.color.set(profile.jersey);
      m.jerseySleeve.color.set(profile.jersey);
    }
    m.jerseyDark.color.copy(shade(profile.jersey, 0.5));
    m.shorts.color.set(profile.shorts);
    // Same for the socks: a downloaded picture keeps its own colours.
    if (!this.sockTexture) m.socks.color.set(profile.socks);
    m.sockBand.color.copy(shade(profile.socks, 0.4));
    m.shoe.color.set(profile.shoes);
    this.paintHead(profile);
  }

  /**
   * Wear a downloaded helmet instead of the modelled one. The model is scaled
   * from its own bounding box to the size of a road helmet on this head, then
   * centred on the same spot and turned with the head.
   */
  setCustomHelmet(model: THREE.Object3D | null): void {
    if (this.helmetHolder) {
      this.helmetHolder.removeFromParent();
      this.helmetHolder = null;
    }
    this.proceduralHelmet.visible = model === null;
    if (!model) return;
    const holder = new THREE.Group();
    const copy = model.clone(true);
    copy.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.castShadow = true;
        // The clone shares its geometry with the loaded model: a rebuild must
        // not dispose it, or the next cyclist would have nothing to draw.
        object.userData.downloaded = true;
      }
    });
    const box = new THREE.Box3().setFromObject(copy);
    const size = box.getSize(new THREE.Vector3());
    const centre = box.getCenter(new THREE.Vector3());
    copy.position.sub(centre);
    // One ratio for the three axes: the longest horizontal side becomes the
    // 0,235 m length of a road helmet, whatever unit the file was drawn in.
    holder.add(copy);
    holder.scale.setScalar(0.235 / Math.max(0.001, size.x, size.z));
    holder.position.set(0, 0.032, -0.004);
    holder.rotation.x = 0.07;
    this.head.add(holder);
    this.helmetHolder = holder;
  }

  /**
   * Wear downloaded glasses instead of the drawn pair. The model is scaled to
   * the width of cycling glasses and set in front of the eyes, the temples
   * running back along the head.
   */
  setCustomGlasses(model: THREE.Object3D | null): void {
    if (this.glassesHolder) {
      this.glassesHolder.removeFromParent();
      this.glassesHolder = null;
    }
    if (!model) {
      this.paintHead(this.profile);
      return;
    }
    const holder = new THREE.Group();
    const copy = model.clone(true);
    copy.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.castShadow = true;
        // Shared geometry: a rebuild must not dispose the downloaded model.
        object.userData.downloaded = true;
      }
    });
    const box = new THREE.Box3().setFromObject(copy);
    const size = box.getSize(new THREE.Vector3());
    const centre = box.getCenter(new THREE.Vector3());
    copy.position.sub(centre);
    holder.add(copy);
    // A photo is a flat panel, not a model: it goes on the face instead of
    // round the head, and faces the road.
    const flat = size.z < Math.max(0.001, size.x) * 0.15;
    if (flat) copy.rotation.y = Math.PI;
    // One ratio for the three axes: a 15 cm wide pair, whatever unit the file
    // was drawn in.
    holder.scale.setScalar((flat ? 0.135 : 0.15) / Math.max(0.001, size.x, size.z));
    holder.position.set(0, flat ? -0.001 : 0.002, flat ? -0.105 : -0.045);
    this.head.add(holder);
    this.glassesHolder = holder;
    this.paintHead(this.profile);
  }

  /**
   * The bar computer's screen: speed, power, cadence and distance, painted on a
   * canvas twice a second. The canvas is built on the first call, so the model
   * itself still builds without a document (headless checks, preview).
   */
  setBarData(speedKmh: number, power: number, cadence: number, distanceKm: number): void {
    const material = this.barScreenMaterial;
    if (!material) return;
    const now = performance.now();
    if (this.barScreenTexture && now - this.barScreenAt < 500) return;
    this.barScreenAt = now;
    if (!this.barScreenCanvas) {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 384;
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = 4;
      this.barScreenCanvas = canvas;
      this.barScreenTexture = texture;
      material.map = texture;
      material.color.set('#ffffff');
      material.needsUpdate = true;
    }
    const ctx = this.barScreenCanvas.getContext('2d');
    if (!ctx || !this.barScreenTexture) return;
    ctx.fillStyle = '#0b0f14';
    ctx.fillRect(0, 0, 256, 384);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#8ba0b4';
    ctx.font = '600 28px system-ui, sans-serif';
    ctx.fillText(`${distanceKm.toFixed(2).replace('.', ',')} km`, 128, 38);
    ctx.fillStyle = '#c6ff5f';
    ctx.font = 'bold 140px system-ui, sans-serif';
    ctx.fillText(String(Math.round(speedKmh)), 128, 162);
    ctx.fillStyle = '#eaf3ea';
    ctx.font = '600 32px system-ui, sans-serif';
    ctx.fillText('km/h', 128, 250);
    ctx.font = 'bold 38px system-ui, sans-serif';
    ctx.fillText(`${Math.round(power)} W`, 64, 328);
    ctx.fillText(`${Math.round(cadence)} rpm`, 190, 328);
    this.barScreenTexture.needsUpdate = true;
  }

  /**
   * Paint downloaded front and back pictures on the torso and the sleeves. The
   * texture is an atlas built elsewhere (the same picture for the ride and the
   * preview); the chest band keeps the plain jersey colour.
   */
  setJerseyTexture(texture: THREE.Texture | null): void {
    this.jerseyTexture = texture;
    for (const material of [this.materials.jerseyBody, this.materials.jerseySleeve]) {
      material.map = texture;
      material.color.set(texture ? '#ffffff' : this.profile.jersey);
      material.needsUpdate = true;
    }
    // The drawn band and pockets are part of the plain jersey: over a
    // downloaded design they would cut across the picture.
    if (this.chestBand) this.chestBand.visible = texture === null;
    if (this.pockets) this.pockets.visible = texture === null;
  }

  /**
   * A downloaded sock picture, wrapped around the sock. The material takes the
   * picture as it is (a white tint), so the chosen colour only comes back when
   * the picture is taken off.
   */
  setSockTexture(texture: THREE.Texture | null): void {
    this.sockTexture = texture;
    const sock = this.materials.socks;
    sock.map = texture;
    sock.color.set(texture ? '#ffffff' : this.profile.socks);
    sock.needsUpdate = true;
  }

  /** True when only the colours changed: the model can be repainted in place. */
  matchesGeometry(profile: RiderProfile): boolean {
    return (
      this.profile.weightKg === profile.weightKg &&
      this.profile.heightCm === profile.heightCm &&
      this.profile.wheelSize === profile.wheelSize &&
      this.profile.rimDepthMm === profile.rimDepthMm
    );
  }

  /**
   * @param distance total distance ridden (m) — drives the wheels, and the
   *   cranks too while the rider pedals
   * @param leanTarget positive = leaning right
   * @param standTarget 0 sitting, 1 out of the saddle
   * @param pedalling false when coasting: the cranks stand still while the
   *   wheels keep turning, as a freewheel does
   * @param footDown true when the rider is stopped: a foot comes off the pedal
   *   and stands on the road, the other one stays clipped in
   * @param cadenceRpm real crank speed (trainer or crank sensor); the legs then
   *   turn at that speed instead of following the wheel through a fixed gear
   * @param power rider power in watts: the harder he pushes, the lower he tucks
   *   on the hoods, the more his elbows bend in the tuck and the sprint, and the
   *   further forward he leans in the saddle or standing
   */
  update(
    dt: number,
    speed: number,
    distance: number,
    leanTarget: number,
    pitch: number,
    standTarget = 0,
    pedalling = true,
    footDown = false,
    cadenceRpm: number | null = null,
    power = 0,
  ): void {
    this.distance = distance;

    const wheelAngle = -distance / this.wheelRadius;
    this.rearWheel.rotation.x = wheelAngle;
    this.frontWheel.rotation.x = wheelAngle;

    // The cranks follow the wheel through the gear ratio — but only while the
    // rider turns them; freewheeling, they keep the angle they stopped at.
    const previous = this.crankDistance ?? distance;
    this.crankDistance = distance;
    if (pedalling) {
      if (cadenceRpm !== null) {
        this.crankAngle -= (Math.max(0, cadenceRpm) / 60) * Math.PI * 2 * dt;
      } else {
        this.crankAngle -= (distance - previous) / (this.wheelRadius * GEAR_RATIO);
      }
    }
    this.crank.rotation.x = this.crankAngle;
    const crankAngle = this.crankAngle;

    // Effort, read against the rider's FTP: the harder he pushes, the lower he
    // tucks over the bar, the further forward he leans and the closer his hands
    // come to the drops of the bar.
    const ratio = power / Math.max(1, this.profile.ftpW);
    this.aero = damp(this.aero, clamp((ratio - 0.95) / 0.75, 0, 1), 3, dt);
    this.drops = damp(this.drops, clamp((ratio - 1.45) / 0.6, 0, 1), 3, dt);
    this.drive = damp(this.drive, clamp((ratio - 0.65) / 1.25, 0, 1), 3, dt);

    // Out of the saddle: the hips lift clear of the saddle and come forward
    // over the bottom bracket. The bike swings under the rider with each pedal
    // stroke while the torso counter-rocks so the shoulders stay over the
    // frame; the pelvis shifts slightly with the stroke and rises on every
    // push. The legs stay solved onto the pedals and the hands on the bar.
    this.stand = damp(this.stand, clamp(standTarget, 0, 1), 3.5, dt);
    this.planted = damp(this.planted, footDown ? 1 : 0, 3.2, dt);
    const rock = Math.sin(crankAngle) * this.stand;
    // Bike sway grows with the effort: about 4° on a climb, 6° in a sprint.
    const sway = 0.065 + 0.035 * this.drive;
    // The torso counter-rocks a little less than the bike, so the shoulders
    // stay nearly upright while the frame swings beneath them.
    const counter = 0.055 + 0.025 * this.drive;
    // A short rise and dip twice per crank turn, one for each downstroke.
    const bob = (0.008 + 0.006 * this.drive) * Math.cos(crankAngle * 2) * this.stand;
    // At full drive the hips rise a little less, so the shoulders come down
    // towards the drops and the elbows can bend instead of locking out.
    const lift = (0.16 - 0.06 * this.drive) * this.stand + bob;
    const forward = (0.15 + 0.05 * this.drive) * this.stand;
    // The pelvis follows the stroke slightly inside the frame.
    const sideShift = rock * 0.03;
    // Seated and pushing hard: the torso folds low over the hoods (aero).
    // Standing: the back holds just off the seated angle and dives forward as
    // the effort grows; the shoulders come down to the bar as the effort
    // grows, the arms bent, while the hips stay clear of the saddle.
    const tilt =
      -0.34 * this.aero * (1 - this.stand) + (0.07 - 0.55 * this.drive) * this.stand;
    this.upper.position.set(
      this.hip.x + sideShift,
      this.hip.y + lift,
      this.hip.z - forward,
    );
    this.upper.rotation.set(tilt, 0, rock * counter);
    // The face stays up towards the road while the torso folds forward.
    this.head.rotation.x = Math.max(0, -tilt) * 0.5;
    const shape = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(tilt, 0, rock * counter),
    );
    const shift = new THREE.Vector3(sideShift, lift, -forward);
    /** A body point once the rider has stood up: the hip is the pivot. */
    const bodyPoint = (point: THREE.Vector3) =>
      point.clone().sub(this.hip).applyQuaternion(shape).add(this.hip).add(shift);

    this.lean = damp(this.lean, clamp(leanTarget, -0.45, 0.45), 6, dt);
    // The bike frame swings under the rider; seated, `rock` is zero and only
    // the road lean banks the bike.
    this.leanGroup.rotation.z = -this.lean - rock * sway;
    this.roadPitch = damp(this.roadPitch, pitch, 5, dt);
    this.pitchGroup.rotation.x = this.roadPitch;

    // The hands rest on the hoods, or down on the drops for the sprints, and
    // stay there whatever the shoulders do. The elbows bend more as the effort
    // grows: tucked down and back in the seated aero tuck, pushed out and back
    // in the standing sprint.
    const aeroBend = this.aero * (1 - this.stand);
    const sprintBend = this.drive * this.stand;
    for (const arm of this.arms) {
      const hand = handSpot(arm.side, this.drops);
      arm.hand.copy(hand);
      arm.glove.position.copy(hand);
      const shoulder = bodyPoint(arm.shoulder);
      const elbow = shoulder
        .clone()
        .lerp(hand, 0.52)
        .add(
          new THREE.Vector3(
            arm.side * (0.05 + 0.02 * aeroBend + 0.045 * sprintBend),
            -0.055 - 0.064 * aeroBend + 0.09 * sprintBend,
            0.015 + 0.07 * aeroBend + 0.085 * sprintBend,
          ),
        );
      setLimb(arm.sleeve, shoulder.clone().lerp(elbow, -0.18), shoulder.clone().lerp(elbow, 0.55));
      setLimb(arm.upper, shoulder.clone().lerp(elbow, 0.55), elbow);
      setLimb(arm.fore, elbow, hand);
      arm.joint.position.copy(elbow);
    }

    this.animateLegs(crankAngle, bodyPoint);
    void speed;
  }

  private animateLegs(
    crankAngle: number,
    bodyPoint: (point: THREE.Vector3) => THREE.Vector3,
  ): void {
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -1 : 1;
      const phase = crankAngle + (side > 0 ? 0 : Math.PI);
      // Pedal position in world terms: the arm turned by the crank angle.
      const pedalX = side * 0.085;
      const pedalY = BOTTOM_BRACKET.y + Math.cos(phase) * CRANK_RADIUS;
      const pedalZ = BOTTOM_BRACKET.z + Math.sin(phase) * CRANK_RADIUS;

      const pedal = this.pedals[i];
      // Counter-rotate the platform so the foot always stands level on it.
      pedal.rotation.x = -crankAngle;

      // Ankle above the pedal axle, the ball of the foot over it.
      const foot = new THREE.Vector3(pedalX, pedalY + 0.077, pedalZ + 0.035);
      // Stopped: the right foot leaves its pedal and reaches for the road, the
      // left one stays clipped in on its crank.
      const planted = i === 1 ? this.planted : 0;
      if (planted > 0.001) foot.lerp(new THREE.Vector3(side * 0.17, 0.09, 0.07), planted);
      const hip = bodyPoint(
        new THREE.Vector3(side * 0.092, this.hip.y - 0.02, this.hip.z - 0.02),
      );
      const knee = solveKnee(hip, foot, this.thighLength, this.shinLength);

      // Bib shorts end at mid-thigh, the rest of the leg is bare skin.
      const shortsEnd = hip.clone().lerp(knee, 0.58);
      setLimb(this.thighs[i], hip, shortsEnd, this.thickness);
      setLimb(this.thighLows[i], shortsEnd, knee, this.thickness);
      setLimb(this.shins[i], knee, foot, this.thickness);
      this.knees[i].position.copy(knee);

      // Sock from the ankle up to mid-calf, with its band at the top.
      const sockTop = foot.clone().lerp(knee, 0.35);
      const bandTop = foot.clone().lerp(knee, 0.41);
      setLimb(this.socks[i], foot, sockTop, this.thickness);
      setLimb(this.sockBands[i], sockTop, bandTop, this.thickness);

      if (planted > 0.001) {
        this.shoes[i].position.lerpVectors(
          new THREE.Vector3(pedalX, pedalY, pedalZ),
          new THREE.Vector3(side * 0.17, 0.012, 0.06),
          planted,
        );
        // Toe down on the road, heel a little up, like a rider at a red light.
        this.shoes[i].rotation.x = -0.18 * planted;
      } else {
        this.shoes[i].position.set(pedalX, pedalY, pedalZ);
        this.shoes[i].rotation.x = 0;
      }
    }
  }

  /** Total wheel turns for a distance, exposed for the HUD. */
  get wheelRotations(): number {
    return this.distance / (2 * Math.PI * this.wheelRadius);
  }

  /** Roll of the frame around its forward axis (rad), followed by the bar camera. */
  get barRoll(): number {
    return this.leanGroup.rotation.z;
  }

  /** Pitch of the frame on the slope (rad), followed by the bar camera. */
  get barPitch(): number {
    return this.pitchGroup.rotation.x;
  }

  /** Free the GPU resources: a new profile builds a new cyclist. */
  dispose(): void {
    this.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh && !obj.userData.downloaded) obj.geometry.dispose();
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
