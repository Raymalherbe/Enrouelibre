// The Eiffel Tower and the Arc de Triomphe, built from iron beams and stone
// blocks at their real coordinates. They are landmarks, not OSM buildings: the
// geometry is procedural, sized in metres on the real monuments.
//
// The iron lattice of the tower is one instanced mesh of stretched unit cubes:
// a few hundred beams, one draw call. The Arc is an extruded stone block with a
// real arch opening, plus its cornices, attic, sculptures and the tomb.

import * as THREE from 'three';
import { HeightField } from './height';
import { LocalProjection } from './geo';

const EIFFEL = { lon: 2.294481, lat: 48.85837 };
const ARC = { lon: 2.295028, lat: 48.873792 };
/** The TDF tower and the DGAC radome, the two marks of the Ventoux summit. */
const VENTOUX = { lon: 5.277775, lat: 44.173758 };
const VENTOUX_RADOME = { lon: 5.268368, lat: 44.174214 };

/**
 * True inside the footprint of a monument. OSM often maps the Arc as a plain
 * building: the generated block would hide the real stone arch, so it is left
 * out. The tower's outline is kept clear too.
 */
export function inLandmarkFootprint(x: number, z: number, proj: LocalProjection): boolean {
  const arc = proj.toWorld(ARC.lon, ARC.lat);
  if (Math.hypot(x - arc.x, z - arc.z) < 42) return true;
  const eiffel = proj.toWorld(EIFFEL.lon, EIFFEL.lat);
  if (Math.hypot(x - eiffel.x, z - eiffel.z) < 95) return true;
  const ventoux = proj.toWorld(VENTOUX.lon, VENTOUX.lat);
  if (Math.hypot(x - ventoux.x, z - ventoux.z) < 24) return true;
  const radome = proj.toWorld(VENTOUX_RADOME.lon, VENTOUX_RADOME.lat);
  return Math.hypot(x - radome.x, z - radome.z) < 22;
}
/** Heading of the Champs-Élysées axis: the Arc faces down the avenue. */
const ARC_FACING = (65 * Math.PI) / 180;

const IRON_BASE = 0x6b563f;
const IRON_MID = 0x7c674c;
const IRON_TOP = 0x8e7859;
const IRON_TRIM = 0x9a8462;
const STONE = 0xc3b79e;
const STONE_LIGHT = 0xd0c5ad;
const STONE_DARK = 0xa99b81;
const STONE_SHADE = 0x7d715c;
const GLASS = 0x2b3d49;

/** One instanced batch of boxes; every beam and every block lands here. */
class Batch {
  private matrices: THREE.Matrix4[] = [];
  private colors: THREE.Color[] = [];
  private readonly up = new THREE.Vector3(0, 1, 0);

  get count(): number {
    return this.matrices.length;
  }

  /** A square beam from a to b, thickness in metres. */
  beam(a: THREE.Vector3, b: THREE.Vector3, thickness: number, color: number): void {
    const dir = new THREE.Vector3().subVectors(b, a);
    const length = dir.length();
    if (length < 0.01) return;
    dir.divideScalar(length);
    const quat = new THREE.Quaternion().setFromUnitVectors(this.up, dir);
    const mid = new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);
    this.matrices.push(
      new THREE.Matrix4().compose(mid, quat, new THREE.Vector3(thickness, length, thickness)),
    );
    this.colors.push(new THREE.Color(color));
  }

  box(
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    color: number,
    rotY = 0,
  ): void {
    const quat = new THREE.Quaternion().setFromAxisAngle(this.up, rotY);
    this.matrices.push(
      new THREE.Matrix4().compose(
        new THREE.Vector3(cx, cy, cz),
        quat,
        new THREE.Vector3(sx, sy, sz),
      ),
    );
    this.colors.push(new THREE.Color(color));
  }

  mesh(geometry: THREE.BufferGeometry, material: THREE.Material): THREE.InstancedMesh | null {
    if (this.matrices.length === 0) return null;
    const mesh = new THREE.InstancedMesh(geometry, material, this.matrices.length);
    for (let i = 0; i < this.matrices.length; i++) {
      mesh.setMatrixAt(i, this.matrices[i]);
      mesh.setColorAt(i, this.colors[i]);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.computeBoundingSphere();
    return mesh;
  }
}

const unitBox = new THREE.BoxGeometry(1, 1, 1);

/** Outer half width of the tower at a height, in metres (125 m at the base). */
function towerHalf(y: number): number {
  if (y <= 57.6) return 62.5 - (27.5 * y) / 57.6;
  if (y <= 115.7) return 35 - (14.5 * (y - 57.6)) / 58.1;
  return 20.5 - (12.5 * (y - 115.7)) / 160.4;
}

/** Half size of the square section of one leg. */
function legHalf(y: number): number {
  return 7.2 - 0.035 * y;
}

/** The four levels of the legs, then the shaft, then the top platform. */
const LOWER_LEVELS = [0, 14.4, 28.8, 43.2, 57.6];
const MID_LEVELS = [57.6, 69.2, 80.8, 92.4, 104, 115.7];
const TOP_LEVELS = [115.7, 132, 150, 170, 192, 216, 240, 260, 276.1];

export class LandmarkLayer {
  readonly group = new THREE.Group();
  private night = 0;
  private built = new Set<string>();

  private iron = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    metalness: 0.45,
    roughness: 0.55,
  });
  private glass = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    metalness: 0.55,
    roughness: 0.18,
  });
  private stone = new THREE.MeshStandardMaterial({
    color: 0xfff4e6,
    metalness: 0.02,
    roughness: 0.92,
  });
  /** The Arc block: one colour, no per-instance tint. */
  private arcStone = new THREE.MeshStandardMaterial({
    color: 0xd8cbb2,
    metalness: 0.02,
    roughness: 0.9,
  });
  private apronSand = new THREE.MeshStandardMaterial({ color: 0xc6b798, roughness: 1 });
  private apronStone = new THREE.MeshStandardMaterial({ color: 0xb8b1a2, roughness: 0.96 });
  private beacon = new THREE.MeshBasicMaterial({ color: 0xff3a1e });
  private flame = new THREE.MeshStandardMaterial({
    color: 0xffc04a,
    emissive: 0xff8a1e,
    emissiveIntensity: 2.2,
    roughness: 0.4,
  });

  /** Rebuild the monuments for the loaded region. */
  build(hf: HeightField, proj: LocalProjection, radius: number, centerX = 0, centerZ = 0): void {
    this.dispose();
    this.ensureAround(hf, proj, radius, centerX, centerZ);
  }

  /**
   * Add the monuments now in reach of the rider, without touching those
   * already built: the layer grows with the tiles as the ride goes on.
   */
  ensureAround(
    hf: HeightField,
    proj: LocalProjection,
    radius: number,
    centerX = 0,
    centerZ = 0,
  ): void {
    const reach = radius + 400;
    const place = (key: string, lon: number, lat: number, make: (x: number, z: number, ground: number) => void): void => {
      if (this.built.has(key)) return;
      const p = proj.toWorld(lon, lat);
      if (Math.hypot(p.x - centerX, p.z - centerZ) > reach) return;
      const ground = this.groundAt(hf, p.x, p.z);
      if (ground === null) return;
      make(p.x, p.z, ground);
      this.built.add(key);
    };
    place('eiffel', EIFFEL.lon, EIFFEL.lat, (x, z, g) => this.buildEiffel(x, g, z));
    place('arc', ARC.lon, ARC.lat, (x, z, g) => this.buildArc(x, g, z));
    place('ventoux', VENTOUX.lon, VENTOUX.lat, (x, z, g) => this.buildVentoux(x, g, z));
    place('radome', VENTOUX_RADOME.lon, VENTOUX_RADOME.lat, (x, z, g) =>
      this.buildRadome(x, g, z),
    );
    this.setNight(this.night);
  }

  /**
   * The ground under a monument. The centre of the plaza decides: the highest
   * corner would lift the Arc onto the raised avenue and leave it floating.
   */
  private groundAt(hf: HeightField, x: number, z: number): number | null {
    const center = hf.groundAt(x, z);
    if (center !== null) return center;
    const probe = 55;
    const heights = [
      hf.groundAt(x - probe, z - probe),
      hf.groundAt(x + probe, z - probe),
      hf.groundAt(x - probe, z + probe),
      hf.groundAt(x + probe, z + probe),
    ].filter((h): h is number => h !== null);
    if (heights.length === 0) return null;
    return heights.reduce((a, b) => a + b, 0) / heights.length;
  }

  /** Antenna and floodlights after dark. */
  setNight(night: number): void {
    this.night = night;
    this.iron.emissive.setHex(0xff9d42);
    this.iron.emissiveIntensity = night * 0.55;
    this.stone.emissive.setHex(0xffcf8a);
    this.stone.emissiveIntensity = night * 0.2;
    this.arcStone.emissive.setHex(0xffd79a);
    this.arcStone.emissiveIntensity = night * 0.28;
  }

  private add(mesh: THREE.Object3D | null, parent: THREE.Object3D = this.group): void {
    if (mesh) parent.add(mesh);
  }

  // --- Eiffel Tower --------------------------------------------------------

  private buildEiffel(x: number, ground: number, z: number): void {
    const root = new THREE.Group();
    root.position.set(x, ground - 0.15, z);

    // The esplanade under the tower: gravel, not the park lawn.
    const apron = new THREE.Mesh(new THREE.PlaneGeometry(150, 150), this.apronSand);
    apron.rotation.x = -Math.PI / 2;
    apron.position.y = 0.07;
    apron.receiveShadow = true;
    root.add(apron);

    const iron = new Batch();
    const pavilion = new Batch();
    const stone = new Batch();

    // Four legs, each a square lattice column that leans toward the centre.
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        for (let i = 0; i < LOWER_LEVELS.length - 1; i++) {
          const y0 = LOWER_LEVELS[i];
          const y1 = LOWER_LEVELS[i + 1];
          const h0 = legHalf(y0);
          const h1 = legHalf(y1);
          const c0 = towerHalf(y0) - h0;
          const c1 = towerHalf(y1) - h1;
          const corner = (y: number, c: number, h: number, dx: number, dz: number) =>
            new THREE.Vector3(sx * (c + dx * h), y, sz * (c + dz * h));
          const corners0 = [
            [-1, -1],
            [1, -1],
            [1, 1],
            [-1, 1],
          ];
          // The four corner posts of the leg.
          for (const [dx, dz] of corners0) {
            iron.beam(
              corner(y0, c0, h0, dx, dz),
              corner(y1, c1, h1, dx, dz),
              i === 0 ? 1.7 : 1.1,
              i < 2 ? IRON_BASE : IRON_MID,
            );
          }
          // One X brace and one horizontal per face and per storey.
          for (let f = 0; f < 4; f++) {
            const a = corners0[f];
            const b = corners0[(f + 1) % 4];
            const a0 = corner(y0, c0, h0, a[0], a[1]);
            const b0 = corner(y0, c0, h0, b[0], b[1]);
            const a1 = corner(y1, c1, h1, a[0], a[1]);
            const b1 = corner(y1, c1, h1, b[0], b[1]);
            iron.beam(a0, b1, i === 0 ? 0.95 : 0.7, IRON_BASE);
            iron.beam(b0, a1, i === 0 ? 0.95 : 0.7, IRON_BASE);
            iron.beam(a1, b1, i === 0 ? 1.2 : 0.8, IRON_BASE);
            if (i === 0) iron.beam(a0, b0, 1.3, IRON_BASE);
          }
        }
      }
    }

    // The four great arches, drawn on the sloped faces between the legs.
    const archSegments = 16;
    for (let f = 0; f < 4; f++) {
      const previous = new THREE.Vector3();
      for (let s = 0; s <= archSegments; s++) {
        const t = (s / archSegments) * Math.PI;
        // z runs from -54 to +54, the top rises to 46 m.
        const along = 54 * Math.cos(t);
        const y = 46 * Math.sin(t);
        const face = towerHalf(y) + 0.6;
        let point: THREE.Vector3;
        if (f === 0) point = new THREE.Vector3(face, y, along);
        else if (f === 1) point = new THREE.Vector3(-face, y, -along);
        else if (f === 2) point = new THREE.Vector3(along, y, face);
        else point = new THREE.Vector3(-along, y, -face);
        if (s > 0) iron.beam(previous, point, 1.15, IRON_BASE);
        previous.copy(point);
      }
    }

    // Shaft above the first platform: faces braced with X's, corners posted.
    const shaft = (
      levels: number[],
      color: number,
      post: number,
      brace: number,
      horizontal: number,
    ) => {
      for (let i = 0; i < levels.length - 1; i++) {
        const y0 = levels[i];
        const y1 = levels[i + 1];
        const w0 = towerHalf(y0);
        const w1 = towerHalf(y1);
        const corner = (y: number, w: number, dx: number, dz: number) =>
          new THREE.Vector3(dx * w, y, dz * w);
        const signs = [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ];
        for (const [dx, dz] of signs) {
          iron.beam(corner(y0, w0, dx, dz), corner(y1, w1, dx, dz), post, color);
        }
        for (let f = 0; f < 4; f++) {
          const a = signs[f];
          const b = signs[(f + 1) % 4];
          iron.beam(corner(y0, w0, a[0], a[1]), corner(y1, w1, b[0], b[1]), brace, color);
          iron.beam(corner(y0, w0, b[0], b[1]), corner(y1, w1, a[0], a[1]), brace, color);
          iron.beam(
            corner(y1, w1, a[0], a[1]),
            corner(y1, w1, b[0], b[1]),
            horizontal,
            color,
          );
        }
      }
    };
    shaft(MID_LEVELS, IRON_MID, 0.9, 0.6, 0.7);
    shaft(TOP_LEVELS, IRON_TOP, 0.55, 0.38, 0.45);

    // First platform, with its frieze, pavilions and railing.
    this.ring(iron, 57.6, 70, 24, 1.8, IRON_TRIM);
    this.railing(iron, 57.6 + 1.8, 70, 4.2, IRON_TRIM);
    for (let f = 0; f < 4; f++) {
      const ang = (f * Math.PI) / 2;
      const r = 26;
      const px = Math.sin(ang) * r;
      const pz = Math.cos(ang) * r;
      pavilion.box(px, 60.4, pz, f % 2 === 0 ? 11 : 5, 3.6, f % 2 === 0 ? 5 : 11, GLASS);
      iron.box(px, 62.4, pz, f % 2 === 0 ? 12 : 6, 0.5, f % 2 === 0 ? 6 : 12, IRON_TOP);
    }

    // Second platform.
    this.ring(iron, 115.7, 41, 20, 1.4, IRON_TRIM);
    this.railing(iron, 115.7 + 1.4, 41, 3, IRON_TRIM);
    for (let f = 0; f < 4; f++) {
      const ang = (f * Math.PI) / 2;
      pavilion.box(Math.sin(ang) * 14, 117.9, Math.cos(ang) * 14, 5, 2.8, 5, GLASS);
    }

    // Top floor, the glass campanile and the antenna.
    iron.box(0, 276.9, 0, 16, 1.6, 16, IRON_TRIM);
    this.railing(iron, 277.7, 16, 2.2, IRON_TOP);
    pavilion.box(0, 280, 0, 7.2, 4.4, 7.2, GLASS);
    iron.box(0, 282.4, 0, 8.2, 0.6, 8.2, IRON_TOP);
    stone.box(0, 275.8, 0, 18, 1.2, 18, STONE_DARK);

    // Four stone piers under the legs, and the gravel edge.
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        stone.box(sx * 62, 0.8, sz * 62, 17, 1.6, 17, STONE_DARK);
      }
    }

    this.add(iron.mesh(unitBox, this.iron), root);
    if (pavilion.count > 0) {
      const glassMesh = pavilion.mesh(unitBox, this.glass);
      this.add(glassMesh, root);
    }
    this.add(stone.mesh(unitBox, this.stone), root);

    const antennaMat = new THREE.MeshStandardMaterial({ color: 0xd9d8d0, roughness: 0.5 });
    const antenna = new THREE.Group();
    const mast1 = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 1.5, 26, 10), antennaMat);
    mast1.position.y = 276 + 13;
    const mast2 = new THREE.Mesh(new THREE.CylinderGeometry(0.65, 1, 20, 8), antennaMat);
    mast2.position.y = 302 + 10;
    const mast3 = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.6, 8, 8), antennaMat);
    mast3.position.y = 322 + 4;
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(1.1, 12, 8), this.beacon);
    lamp.position.y = 330.6;
    antenna.add(mast1, mast2, mast3, lamp);
    antenna.traverse((child) => {
      if (child instanceof THREE.Mesh) {
        child.castShadow = true;
      }
    });
    root.add(antenna);

    root.name = 'tour-eiffel';
    this.group.add(root);
  }

  /** A square platform ring: four slabs around a central opening. */
  private ring(
    batch: Batch,
    y: number,
    outer: number,
    inner: number,
    thick: number,
    color: number,
  ): void {
    const side = (outer - inner) / 2;
    const mid = (outer + inner) / 4;
    for (const sign of [-1, 1]) {
      batch.box(0, y, sign * mid, outer, thick, side, color);
      batch.box(sign * mid, y, 0, side, thick, inner, color);
    }
  }

  /** Posts and two rails around a platform edge. */
  private railing(batch: Batch, y: number, width: number, height: number, color: number): void {
    const half = width / 2;
    const posts = Math.max(6, Math.round(width / 5));
    for (let s = 0; s < 4; s++) {
      // North, west, south and east edges, each with its posts and rail.
      const horizontal = s % 2 === 0;
      const fixed = s < 2 ? -half : half;
      for (let i = 0; i <= posts; i++) {
        const t = -half + (i / posts) * width;
        const px = horizontal ? t : fixed;
        const pz = horizontal ? fixed : t;
        batch.box(px, y + height / 2, pz, 0.16, height, 0.16, color);
      }
      batch.box(
        horizontal ? 0 : fixed,
        y + height,
        horizontal ? fixed : 0,
        horizontal ? width : 0.16,
        0.12,
        horizontal ? 0.16 : width,
        color,
      );
    }
  }

  // --- Arc de Triomphe -----------------------------------------------------

  private buildArc(x: number, ground: number, z: number): void {
    const root = new THREE.Group();
    root.position.set(x, ground - 0.1, z);
    root.rotation.y = ARC_FACING;

    // Stone plaza of the roundabout island.
    const plaza = new THREE.Mesh(new THREE.CircleGeometry(1, 48), this.apronStone);
    plaza.rotation.x = -Math.PI / 2;
    plaza.scale.set(40, 26, 1);
    plaza.position.y = 0.05;
    plaza.receiveShadow = true;
    root.add(plaza);

    // Main block, 45 m wide, 50 m high, 22 m deep, with the arch cut through.
    const shape = new THREE.Shape();
    shape.moveTo(-22.5, 0);
    shape.lineTo(22.5, 0);
    shape.lineTo(22.5, 50);
    shape.lineTo(-22.5, 50);
    shape.closePath();
    const opening = new THREE.Path();
    opening.moveTo(-7.31, 0);
    opening.lineTo(-7.31, 21.9);
    opening.absarc(0, 21.9, 7.31, Math.PI, 0, true);
    opening.lineTo(7.31, 0);
    opening.closePath();
    shape.holes.push(opening);
    const block = new THREE.ExtrudeGeometry(shape, {
      depth: 22,
      bevelEnabled: false,
      curveSegments: 20,
    });
    block.translate(0, 0, -11);
    block.computeVertexNormals();
    const monument = new THREE.Mesh(block, this.arcStone);
    monument.castShadow = true;
    monument.receiveShadow = true;
    root.add(monument);

    const stone = new Batch();
    const iron = new Batch();

    // Plinth and cornices.
    stone.box(0, 0.55, 0, 48, 1.1, 25, STONE_LIGHT);
    stone.box(0, 49.4, 0, 47.2, 1.6, 24, STONE_LIGHT);
    stone.box(0, 38, 0, 46, 0.9, 23.4, STONE_LIGHT);
    // Attic step above the main frieze.
    stone.box(0, 44.2, 0, 45.6, 10.4, 23.2, STONE_LIGHT);

    // The sculpted groups on the two main façades: a frame and a crowd of
    // figures, at the foot of each pier.
    for (const face of [-1, 1]) {
      for (const side of [-1, 1]) {
        const fx = side * 13.2;
        const fz = face * 11.25;
        stone.box(fx, 8.2, fz, 9.4, 14.4, 0.5, STONE_DARK);
        for (let i = 0; i < 7; i++) {
          const ox = fx - 3.4 + i * 1.15;
          const tall = 2.1 + ((i * 7) % 5) * 0.28;
          const lift = 1.1 + tall / 2;
          stone.box(ox, lift, fz + face * 0.3, 0.72, tall, 0.45, STONE);
          stone.box(ox, lift + tall / 2 + 0.24, fz + face * 0.3, 0.42, 0.42, 0.4, STONE);
        }
      }
      // Frieze of shields across the attic.
      for (let i = 0; i < 11; i++) {
        const ox = -20 + i * 4;
        stone.box(ox, 43.6, face * 11.65, 1.7, 2.1, 0.5, STONE_DARK);
      }
      // A thin band under the arch crown, like the frieze of the months.
      stone.box(0, 33.4, face * 11.2, 28, 1.2, 0.45, STONE_DARK);
    }

    // The small transverse arches: dark recesses on the narrow sides.
    for (const side of [-1, 1]) {
      stone.box(side * 22.45, 4.6, 0, 0.7, 9.2, 9.4, STONE_SHADE);
      stone.box(side * 22.4, 9.4, 0, 0.8, 0.9, 9.8, STONE_LIGHT);
    }

    // Parapet on the terrace.
    for (const face of [-1, 1]) {
      stone.box(0, 51, face * 10.6, 45.6, 1.6, 0.8, STONE_LIGHT);
    }
    for (const side of [-1, 1]) {
      stone.box(side * 22.2, 51, 0, 0.8, 1.6, 21.2, STONE_LIGHT);
    }

    // The tomb, the slab and the eternal flame under the arch.
    stone.box(0, 0.75, 0, 3.2, 0.5, 1.5, STONE_DARK);
    stone.box(0, 0.35, 0, 4.4, 0.3, 2.6, STONE_LIGHT);
    const flame = new THREE.Mesh(new THREE.OctahedronGeometry(0.65, 0), this.flame);
    flame.position.set(0, 1.55, 0);
    flame.scale.y = 1.5;
    root.add(flame);

    // Bronze rosettes on the attic, one draw call.
    for (let i = 0; i < 8; i++) {
      iron.box(-17.5 + i * 5, 46.9, 11.7, 0.9, 0.9, 0.35, 0x7c6236);
    }

    this.add(stone.mesh(unitBox, this.stone), root);
    this.add(iron.mesh(unitBox, this.iron), root);

    root.name = 'arc-de-triomphe';
    this.group.add(root);
  }

  // --- Mont Ventoux: the TDF tower and the DGAC radome ---------------------

  /**
   * The summit seen from the whole climb: a white concrete shaft, a drum
   * banded in wine red and a red-and-white mast. OSM maps it as a 78 m
   * building with thirteen floors; the real tower has no floors at all.
   */
  private buildVentoux(x: number, ground: number, z: number): void {
    const root = new THREE.Group();
    root.position.set(x, ground - 0.1, z);

    const concrete = new THREE.MeshStandardMaterial({ color: 0xe9e6de, roughness: 0.9 });
    const trim = new THREE.MeshStandardMaterial({ color: 0xd6d2c8, roughness: 0.88 });
    const white = new THREE.MeshStandardMaterial({ color: 0xf3f0e9, roughness: 0.7 });
    const red = new THREE.MeshStandardMaterial({ color: 0x7d2f37, roughness: 0.65 });
    const steel = new THREE.MeshStandardMaterial({ color: 0x92979a, roughness: 0.5, metalness: 0.5 });

    // Concrete esplanade: the summit terrace under the tower.
    const plinth = new THREE.Mesh(new THREE.BoxGeometry(34, 1.4, 28), trim);
    plinth.position.y = 0.5;
    plinth.receiveShadow = true;
    root.add(plinth);

    // Tower: a wider foot, a 36 m shaft and the crown under the drum.
    const foot = new THREE.Mesh(new THREE.BoxGeometry(15.4, 6, 15.4), concrete);
    foot.position.y = 4.2;
    const shaft = new THREE.Mesh(new THREE.BoxGeometry(13, 36, 13), concrete);
    shaft.position.y = 24;
    const crown = new THREE.Mesh(new THREE.BoxGeometry(14.2, 1.4, 14.2), white);
    crown.position.y = 42.7;
    for (const mesh of [foot, shaft, crown]) {
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      root.add(mesh);
    }

    // Vertical ribs, panels, door and the crown railing: one instanced batch.
    const detail = new Batch();
    for (const side of [-1, 1]) {
      for (let i = -2; i <= 2; i++) {
        const off = i * 2.6;
        detail.box(off, 24, side * 6.55, 0.5, 36, 0.4, 0xf3f0e9);
        detail.box(side * 6.55, 24, off, 0.4, 36, 0.5, 0xf3f0e9);
      }
      detail.box(0, 43.65, side * 6.95, 13.6, 0.14, 0.14, 0x8f9598);
      detail.box(side * 6.95, 43.65, 0, 0.14, 0.14, 13.6, 0x8f9598);
      for (let i = -3; i <= 3; i++) {
        detail.box(i * 2, 43.25, side * 6.95, 0.1, 1, 0.1, 0x8f9598);
        detail.box(side * 6.95, 43.25, i * 2, 0.1, 1, 0.1, 0x8f9598);
      }
    }
    // Service panels and the door face the summit.
    for (const [y, h] of [
      [10, 5.4],
      [20, 5.4],
      [31, 6.4],
    ]) {
      detail.box(-1.8, y, 6.72, 4.4, h, 0.3, 0xd9d5cb);
    }
    detail.box(3.2, 3.6, 6.72, 2.2, 4.4, 0.3, 0x2c3236);
    this.add(detail.mesh(unitBox, white), root);

    // Drum: white, with the wide wine-red band of the real tower.
    const drum = new THREE.Mesh(new THREE.CylinderGeometry(5.2, 5.4, 8, 24), white);
    drum.position.y = 47.4;
    const band = new THREE.Mesh(new THREE.CylinderGeometry(5.45, 5.45, 3.8, 24), red);
    band.position.y = 45.3;
    drum.castShadow = true;
    band.castShadow = true;
    root.add(drum, band);

    // Mast: red and white bands up to 78 m above the terrace.
    const bands = 7;
    const mastBase = 51.4;
    const mastHeight = 26.6;
    for (let i = 0; i < bands; i++) {
      const h = mastHeight / bands;
      const radius = 0.55 - (i * 0.3) / bands;
      const piece = new THREE.Mesh(
        new THREE.CylinderGeometry(radius, radius + 0.05, h, 8),
        i % 2 === 0 ? red : white,
      );
      piece.position.y = mastBase + h * (i + 0.5);
      root.add(piece);
    }
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.34, 10, 8), this.beacon);
    beacon.position.y = mastBase + mastHeight + 0.4;
    root.add(beacon);

    // The low annex on the east side, with its roof masts.
    const annex = new THREE.Mesh(new THREE.BoxGeometry(15, 6.4, 11), concrete);
    annex.position.set(14.4, 4.4, 0);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(15.8, 0.4, 11.8), trim);
    roof.position.set(14.4, 7.8, 0);
    annex.castShadow = true;
    annex.receiveShadow = true;
    roof.receiveShadow = true;
    root.add(annex, roof);
    for (let i = 0; i < 3; i++) {
      const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.16, 5.4, 6), steel);
      mast.position.set(10.6 + i * 2.6, 10.7, 2.4);
      const tip = new THREE.Mesh(new THREE.SphereGeometry(0.26, 8, 6), this.beacon);
      tip.position.set(10.6 + i * 2.6, 13.5, 2.4);
      root.add(mast, tip);
    }

    root.name = 'emetteur-mont-ventoux';
    this.group.add(root);
  }

  /**
   * The white radome on the western ridge: an 11.6 m sphere on its twelve-sided
   * concrete base, the second mark of the summit seen from the climb.
   */
  private buildRadome(x: number, ground: number, z: number): void {
    const root = new THREE.Group();
    root.position.set(x, ground - 0.1, z);

    const concrete = new THREE.MeshStandardMaterial({ color: 0xd8ccb8, roughness: 0.9 });
    const white = new THREE.MeshStandardMaterial({ color: 0xf0efe9, roughness: 0.55 });
    const glass = new THREE.MeshStandardMaterial({ color: 0x20262b, roughness: 0.3, metalness: 0.3 });

    const plinth = new THREE.Mesh(new THREE.CylinderGeometry(8.4, 9.6, 1.4, 12), concrete);
    plinth.position.y = 0.6;
    const base = new THREE.Mesh(new THREE.CylinderGeometry(6.4, 8.6, 6, 12), concrete);
    base.position.y = 4.3;
    const band = new THREE.Mesh(new THREE.CylinderGeometry(5.9, 5.9, 1.6, 24), glass);
    band.position.y = 8;
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(5.8, 28, 18), white);
    sphere.position.y = 13;
    const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.12, 2.4, 6), white);
    rod.position.y = 19.4;

    for (const mesh of [plinth, base, sphere]) {
      mesh.castShadow = true;
      mesh.receiveShadow = true;
    }
    root.add(plinth, base, band, sphere, rod);
    root.name = 'radome-mont-ventoux';
    this.group.add(root);
  }

  dispose(): void {
    this.built.clear();
    // The materials are shared between builds and survive; only the geometry
    // and the few one-off materials of this build are released.
    const shared: THREE.Material[] = [
      this.iron,
      this.glass,
      this.stone,
      this.arcStone,
      this.apronSand,
      this.apronStone,
      this.beacon,
      this.flame,
    ];
    for (const child of [...this.group.children]) {
      child.traverse((node) => {
        if (!(node instanceof THREE.Mesh)) return;
        if (node.geometry !== unitBox) node.geometry.dispose();
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        for (const material of materials) {
          if (!shared.includes(material)) material.dispose();
        }
      });
      this.group.remove(child);
    }
  }
}
