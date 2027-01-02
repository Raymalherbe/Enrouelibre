// Street furniture from OSM nodes: priority signs, street lamps, gates and
// point barriers, plus the small solid pieces (posts, bars, lamp heads) that
// close the gap a mapped gate leaves in a wall.
//
// Pure geometry, no Three.js: the headless test checks the shapes, and the
// detail layer turns them into meshes. Sign faces are textured separately (see
// `details.ts`); here their back plate and post are part of the solid mesh.

import { clampToRoadside, RGB, RoadIndex, roadOffset } from './barriers';
import type { WorldPoint } from './geo';

export type SignKind = 'stop' | 'give_way' | 'priority';

export type FurnitureKind =
  | SignKind
  | 'traffic_signal'
  | 'street_name'
  | 'street_lamp'
  | 'gate'
  | 'lift_gate'
  | 'swing_gate'
  | 'kissing_gate'
  | 'stile'
  | 'bollard'
  | 'cycle_barrier'
  | 'block'
  | 'height_restrictor';

/** A mapped point obstacle or sign, ready to sit in a detail cell. */
export interface FurnitureItem {
  kind: FurnitureKind;
  x: number;
  z: number;
  /** Unit direction the item spans: gate leaves, barrier bars. */
  tx: number;
  tz: number;
  /** Unit direction the sign faces, or the lamp arm reaches toward. */
  nx: number;
  nz: number;
  /** Span of a gate or barrier, or the arm reach of a lamp, in metres. */
  width: number;
  /** Height above the ground, in metres. */
  height: number;
  /** Text of a street-name plate. */
  label?: string;
  /** Sign read from the road markings of the photo, replaced on each scan. */
  marking?: boolean;
}

export interface SignPanel {
  kind: SignKind;
  x: number;
  y: number;
  z: number;
  nx: number;
  nz: number;
  width: number;
  height: number;
}

/** Face of a street-name plate on its post, beside the road it names. */
export interface NamePanel {
  label: string;
  x: number;
  y: number;
  z: number;
  nx: number;
  nz: number;
  width: number;
  height: number;
}

export interface FurnitureMesh {
  positions: number[];
  colors: number[];
}

const SIGN_KINDS = new Set<FurnitureKind>(['stop', 'give_way', 'priority']);

const GATE_KINDS = new Set<FurnitureKind>([
  'gate',
  'lift_gate',
  'swing_gate',
  'kissing_gate',
  'stile',
]);

/** The furniture kind an OSM node carries, or null when it is something else. */
export function furnitureKindOf(tags: Record<string, string>): FurnitureKind | null {
  if (tags.highway === 'stop') return 'stop';
  if (tags.highway === 'give_way') return 'give_way';
  if (tags.highway === 'priority') return 'priority';
  if (tags.highway === 'street_lamp') return 'street_lamp';
  if (tags.highway === 'traffic_signals') return 'traffic_signal';
  switch (tags.barrier) {
    case 'gate':
      return 'gate';
    case 'lift_gate':
      return 'lift_gate';
    case 'swing_gate':
      return 'swing_gate';
    case 'kissing_gate':
      return 'kissing_gate';
    case 'stile':
      return 'stile';
    case 'bollard':
      return 'bollard';
    case 'cycle_barrier':
      return 'cycle_barrier';
    case 'block':
      return 'block';
    case 'height_restrictor':
      return 'height_restrictor';
    default:
      return null;
  }
}

export function isSignKind(kind: FurnitureKind): kind is SignKind {
  return SIGN_KINDS.has(kind);
}

export function isGateKind(kind: FurnitureKind): boolean {
  return GATE_KINDS.has(kind);
}

/** Point barriers that close the way: a gate or a block set on the blacktop. */
const ROAD_BLOCKERS = new Set<FurnitureKind>([
  'gate',
  'lift_gate',
  'swing_gate',
  'kissing_gate',
  'stile',
  'cycle_barrier',
  'block',
]);

/**
 * True when a point barrier stands on the carriageway of a road. Such a gate
 * or block would close the lane the rider follows, so the detail layer leaves
 * it out: the rider never meets a barrier across the road.
 */
export function barrierOnRoad(
  kind: FurnitureKind,
  dist: number,
  half: number,
  clearance = 0.35,
): boolean {
  if (!ROAD_BLOCKERS.has(kind)) return false;
  return dist < roadOffset(half, clearance) - 0.01;
}

function measure(tags: Record<string, string>, key: string, min: number, max: number): number | null {
  const value = Number.parseFloat(tags[key] ?? '');
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.max(min, Math.min(max, value));
}

/** Span and height of a point item, from its tags or the kind's usual size. */
export function furnitureSize(
  kind: FurnitureKind,
  tags: Record<string, string>,
): { width: number; height: number } {
  switch (kind) {
    case 'stop':
      return { width: 0.78, height: 0.78 };
    case 'give_way':
      return { width: 0.86, height: 0.78 };
    case 'priority':
      return { width: 0.66, height: 0.66 };
    case 'traffic_signal':
      return { width: 0.36, height: 3.2 };
    case 'street_name':
      return { width: 1.2, height: 0.26 };
    case 'street_lamp':
      return { width: 1.15, height: measure(tags, 'height', 3, 12) ?? 7.5 };
    case 'gate':
      return {
        width: measure(tags, 'width', 1.2, 6) ?? 3.4,
        height: measure(tags, 'height', 0.8, 2.6) ?? 1.3,
      };
    case 'lift_gate':
      return {
        width: measure(tags, 'width', 1.6, 7) ?? 4.2,
        height: measure(tags, 'height', 0.7, 1.6) ?? 1.05,
      };
    case 'swing_gate':
      return {
        width: measure(tags, 'width', 1.2, 6) ?? 3.6,
        height: measure(tags, 'height', 0.8, 2.4) ?? 1.35,
      };
    case 'kissing_gate':
      return {
        width: measure(tags, 'width', 0.8, 2.4) ?? 1.25,
        height: measure(tags, 'height', 0.8, 2.2) ?? 1.1,
      };
    case 'stile':
      return {
        width: measure(tags, 'width', 0.6, 2) ?? 0.9,
        height: measure(tags, 'height', 0.8, 2.2) ?? 1.1,
      };
    case 'bollard':
      return { width: 0.22, height: measure(tags, 'height', 0.4, 1.4) ?? 0.95 };
    case 'cycle_barrier':
      return { width: measure(tags, 'width', 1, 2.6) ?? 1.6, height: 1.0 };
    case 'block':
      return { width: 0.55, height: 0.55 };
    case 'height_restrictor':
      return {
        width: measure(tags, 'width', 1.6, 6) ?? 3.2,
        height: measure(tags, 'maxheight', 2, 5) ?? 2.4,
      };
  }
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

interface Point3 {
  x: number;
  y: number;
  z: number;
}

const POST_GREY: RGB = [0.55, 0.57, 0.6];
/** The plate stands this far in front of the post centre, on the road side. */
const FACE_OFFSET = 0.06;
/**
 * Half width of the post each item stands on, in metres. A plate fixed in
 * front of a wider post (traffic light, lamp) must clear it, or the post shows
 * through the text.
 */
const POST_HALF: Partial<Record<FurnitureKind, number>> = {
  stop: 0.045,
  give_way: 0.045,
  priority: 0.045,
  street_name: 0.045,
  traffic_signal: 0.07,
  street_lamp: 0.075,
  bollard: 0.085,
};
const WOOD: RGB = [0.43, 0.31, 0.2];
const WOOD_LIGHT: RGB = [0.52, 0.39, 0.25];
const METAL: RGB = [0.5, 0.52, 0.55];
const DARK_METAL: RGB = [0.24, 0.27, 0.26];
const WARM_LAMP: RGB = [0.96, 0.93, 0.82];
const STONE: RGB = [0.52, 0.5, 0.46];
const RED: RGB = [0.8, 0.17, 0.14];
const WHITE: RGB = [0.93, 0.93, 0.9];
const BOLLARD: RGB = [0.3, 0.32, 0.34];
const SIGNAL_HEAD: RGB = [0.09, 0.1, 0.11];
const SIGNAL_RED: RGB = [0.95, 0.12, 0.09];
const SIGNAL_AMBER: RGB = [0.98, 0.72, 0.12];
const SIGNAL_GREEN: RGB = [0.16, 0.82, 0.34];

function tri(
  positions: number[],
  colors: number[],
  a: Point3,
  b: Point3,
  c: Point3,
  color: RGB,
): void {
  for (const p of [a, b, c]) {
    positions.push(p.x, p.y, p.z);
    colors.push(color[0], color[1], color[2]);
  }
}

function quad(
  positions: number[],
  colors: number[],
  a: Point3,
  b: Point3,
  c: Point3,
  d: Point3,
  color: RGB,
): void {
  tri(positions, colors, a, b, c, color);
  tri(positions, colors, a, c, d, color);
}

/**
 * An oriented box. `u` is the horizontal axis of its width, `v` the
 * horizontal axis of its depth; the faces are wound outward.
 */
function box(
  positions: number[],
  colors: number[],
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
  ux: number,
  uz: number,
  vx: number,
  vz: number,
  color: RGB,
): void {
  const at = (su: number, sy: number, sv: number): Point3 => ({
    x: cx + ux * su * hx + vx * sv * hz,
    y: cy + sy * hy,
    z: cz + uz * su * hx + vz * sv * hz,
  });
  quad(positions, colors, at(1, -1, -1), at(1, 1, -1), at(1, 1, 1), at(1, -1, 1), color);
  quad(positions, colors, at(-1, 1, -1), at(-1, -1, -1), at(-1, -1, 1), at(-1, 1, 1), color);
  quad(positions, colors, at(-1, -1, 1), at(1, -1, 1), at(1, 1, 1), at(-1, 1, 1), color);
  quad(positions, colors, at(1, -1, -1), at(-1, -1, -1), at(-1, 1, -1), at(1, 1, -1), color);
  quad(positions, colors, at(-1, 1, 1), at(1, 1, 1), at(1, 1, -1), at(-1, 1, -1), color);
  quad(positions, colors, at(-1, -1, -1), at(1, -1, -1), at(1, -1, 1), at(-1, -1, 1), color);
}

/** Vertical box: `u` is the span axis on the ground. */
function post(
  positions: number[],
  colors: number[],
  x: number,
  z: number,
  base: number,
  top: number,
  half: number,
  ux: number,
  uz: number,
  color: RGB,
): void {
  box(
    positions,
    colors,
    x,
    (base + top) / 2,
    z,
    half,
    (top - base) / 2,
    half,
    ux,
    uz,
    -uz,
    ux,
    color,
  );
}

/**
 * Solid parts of the furniture: sign posts and back plates, lamp poles and
 * heads, gates, bollards and blocks. Each base is buried a little so a slope
 * never opens a gap under a post.
 */
export function furnitureGeometry(
  items: readonly FurnitureItem[],
  groundAt: (x: number, z: number) => number | null,
): FurnitureMesh {
  const positions: number[] = [];
  const colors: number[] = [];

  for (const item of items) {
    const ground = groundAt(item.x, item.z);
    if (ground === null) continue;
    const base = ground - 0.25;
    const { x, z, tx, tz, nx, nz, width, height } = item;
    // Perpendicular of the span on the ground.
    const px = -tz;
    const pz = tx;

    if (isSignKind(item.kind)) {
      // The post stops just under the top edge of the plate. The plate itself
      // is a textured face in front of the post (see `details.ts`): its back
      // shows the same silhouette in plain grey, so the post never crosses the
      // sign face and no square plate sticks out around a round or triangular
      // sign.
      const top = ground + 2.15 + height / 2 - 0.02;
      post(positions, colors, x, z, base, top, 0.045, 1, 0, POST_GREY);
      continue;
    }

    if (item.kind === 'street_name') {
      // The plate itself is a textured face in front of the post (details.ts).
      const top = ground + 2.15 + height / 2 - 0.02;
      post(positions, colors, x, z, base, top, 0.045, 1, 0, POST_GREY);
      continue;
    }

    if (item.kind === 'traffic_signal') {
      // Dark pole, signal head at the top, three lenses facing the traffic.
      const headH = 1.05;
      const headY = ground + height - headH / 2;
      post(positions, colors, x, z, base, ground + height - headH + 0.12, 0.07, 1, 0, DARK_METAL);
      box(positions, colors, x, headY, z, width / 2, headH / 2, 0.1, tx, tz, nx, nz, SIGNAL_HEAD);
      const lensHalf = width * 0.3;
      const lensT = 0.025;
      const lensOff = 0.1 + lensT;
      const lenses: Array<[number, RGB]> = [
        [0.31, SIGNAL_RED],
        [0, SIGNAL_AMBER],
        [-0.31, SIGNAL_GREEN],
      ];
      for (const [dy, color] of lenses) {
        box(
          positions,
          colors,
          x + nx * lensOff,
          headY + dy,
          z + nz * lensOff,
          lensHalf,
          0.105,
          lensT,
          tx,
          tz,
          nx,
          nz,
          color,
        );
      }
      continue;
    }

    if (item.kind === 'street_lamp') {
      post(positions, colors, x, z, base, ground + height, 0.075, 1, 0, DARK_METAL);
      // Arm toward the road, then the lantern at its end.
      const arm = width;
      const top = ground + height - 0.06;
      box(
        positions,
        colors,
        x + nx * (arm / 2),
        top,
        z + nz * (arm / 2),
        arm / 2,
        0.055,
        0.055,
        nx,
        nz,
        -nz,
        nx,
        DARK_METAL,
      );
      box(
        positions,
        colors,
        x + nx * (arm + 0.16),
        top - 0.02,
        z + nz * (arm + 0.16),
        0.3,
        0.075,
        0.14,
        nx,
        nz,
        -nz,
        nx,
        WARM_LAMP,
      );
      continue;
    }

    if (item.kind === 'lift_gate') {
      const hw = width / 2;
      const boomY = ground + height;
      // The pivot post at one end, the rest post at the other.
      post(positions, colors, x - tx * (hw + 0.1), z - tz * (hw + 0.1), base, ground + 1.2, 0.09, tx, tz, METAL);
      post(positions, colors, x + tx * (hw + 0.1), z + tz * (hw + 0.1), base, ground + 0.78, 0.07, tx, tz, METAL);
      // Striped boom across the opening.
      const segments = 4;
      const seg = width / segments;
      for (let i = 0; i < segments; i++) {
        const offset = -hw + seg * (i + 0.5);
        box(
          positions,
          colors,
          x + tx * offset,
          boomY,
          z + tz * offset,
          seg / 2,
          0.065,
          0.045,
          tx,
          tz,
          px,
          pz,
          i % 2 === 0 ? RED : WHITE,
        );
      }
      continue;
    }

    if (item.kind === 'height_restrictor') {
      const hw = width / 2;
      const barY = ground + height;
      post(positions, colors, x - tx * (hw + 0.09), z - tz * (hw + 0.09), base, barY + 0.12, 0.085, tx, tz, METAL);
      post(positions, colors, x + tx * (hw + 0.09), z + tz * (hw + 0.09), base, barY + 0.12, 0.085, tx, tz, METAL);
      const segments = 4;
      const seg = width / segments;
      for (let i = 0; i < segments; i++) {
        const offset = -hw + seg * (i + 0.5);
        box(
          positions,
          colors,
          x + tx * offset,
          barY,
          z + tz * offset,
          seg / 2,
          0.07,
          0.05,
          tx,
          tz,
          px,
          pz,
          i % 2 === 0 ? RED : WHITE,
        );
      }
      continue;
    }

    if (isGateKind(item.kind)) {
      const hw = width / 2;
      const wood = item.kind === 'gate' || item.kind === 'swing_gate';
      const frame = wood ? WOOD : METAL;
      const bars = wood ? WOOD_LIGHT : METAL;
      const postHalf = 0.09;
      post(positions, colors, x - tx * (hw + postHalf), z - tz * (hw + postHalf), base, ground + height + 0.22, postHalf, tx, tz, frame);
      post(positions, colors, x + tx * (hw + postHalf), z + tz * (hw + postHalf), base, ground + height + 0.22, postHalf, tx, tz, frame);
      // Rails between the posts.
      for (const frac of [0.3, 0.7, 1]) {
        box(
          positions,
          colors,
          x,
          ground + height * frac,
          z,
          hw,
          0.055,
          0.04,
          tx,
          tz,
          px,
          pz,
          bars,
        );
      }
      // Pickets close the opening: no see-through hole in the wall line.
      if (item.kind !== 'stile') {
        const count = Math.max(3, Math.round(width / 0.28));
        for (let i = 0; i < count; i++) {
          const offset = -hw + (width * (i + 0.5)) / count;
          box(
            positions,
            colors,
            x + tx * offset,
            ground + height * 0.52,
            z + tz * offset,
            0.035,
            height * 0.42,
            0.035,
            tx,
            tz,
            px,
            pz,
            bars,
          );
        }
      }
      continue;
    }

    if (item.kind === 'bollard') {
      const top = ground + height;
      post(positions, colors, x, z, base, top, 0.085, tx, tz, BOLLARD);
      // Reflective white band near the top.
      post(positions, colors, x, z, top - 0.2, top - 0.08, 0.092, tx, tz, WHITE);
      continue;
    }

    if (item.kind === 'cycle_barrier') {
      const hw = width / 2;
      for (const frac of [-0.72, 0, 0.72]) {
        const offset = hw * frac;
        post(
          positions,
          colors,
          x + tx * offset,
          z + tz * offset,
          base,
          ground + height,
          0.07,
          tx,
          tz,
          METAL,
        );
      }
      for (const frac of [0.4, 0.82]) {
        box(
          positions,
          colors,
          x,
          ground + height * frac,
          z,
          hw,
          0.05,
          0.05,
          tx,
          tz,
          px,
          pz,
          METAL,
        );
      }
      continue;
    }

    // Stone block.
    const half = width / 2;
    box(
      positions,
      colors,
      x,
      ground + height / 2 - 0.125,
      z,
      half,
      (height + 0.25) / 2,
      half,
      tx,
      tz,
      px,
      pz,
      STONE,
    );
  }

  return { positions, colors };
}

/** Textured face of every priority sign, in front of the solid back plate. */
export function signPanels(
  items: readonly FurnitureItem[],
  groundAt: (x: number, z: number) => number | null,
): SignPanel[] {
  const panels: SignPanel[] = [];
  for (const item of items) {
    if (!isSignKind(item.kind)) continue;
    if (groundAt(item.x, item.z) === null) continue;
    panels.push({
      kind: item.kind,
      x: item.x + item.nx * FACE_OFFSET,
      y: (groundAt(item.x, item.z) as number) + 2.15,
      z: item.z + item.nz * FACE_OFFSET,
      nx: item.nx,
      nz: item.nz,
      width: item.width,
      height: item.height,
    });
  }
  return panels;
}

/** Width of a street-name plate, from the length of the name, in metres. */
export function streetNamePlateWidth(label: string): number {
  return Math.max(0.9, Math.min(1.9, 0.22 + label.length * 0.105));
}

/** How far inside the street a plate stands from the junction it ends at. */
export const STREET_PLATE_SETBACK = 5;

/**
 * Where a street-name plate stands: beside the street it names, at the kerb,
 * on the right of the traffic that reads it, a few metres in from the junction
 * (or dead end) where the street way ends. `p` is that end and `q` the next
 * point inside the street. A way usually ends in the middle of a junction
 * apron: clamped from there, the post would stay on the blacktop, so the post
 * is first set back along the street, then put at the kerb, then pushed clear
 * of the crossing road if the corner is still on it.
 */
export function streetNameSpot(
  p: WorldPoint,
  q: WorldPoint,
  atStart: boolean,
  roads: RoadIndex,
  clearance: number,
): WorldPoint {
  const dx = q.x - p.x;
  const dz = q.z - p.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-3) return p;
  const ux = dx / len;
  const uz = dz / len;
  // The reader comes along the street: into it at its start, out of it at its
  // end. Its right-hand kerb is `right(d) = (-dz, dx)`.
  const travel = atStart ? 1 : -1;
  const rx = -uz * travel;
  const rz = ux * travel;
  const setback = Math.min(STREET_PLATE_SETBACK, len * 0.5);
  const anchor = { x: p.x + ux * setback, z: p.z + uz * setback };
  const hit = roads.nearestAxis(anchor.x, anchor.z);
  let spot: WorldPoint = anchor;
  if (hit) {
    const off = roadOffset(hit.half, clearance);
    spot = { x: hit.x + rx * off, z: hit.z + rz * off };
  }
  return clampToRoadside([spot], roads, clearance)[0];
}

/** Textured face of every street-name plate, in front of its post. */
export function streetNamePanels(
  items: readonly FurnitureItem[],
  groundAt: (x: number, z: number) => number | null,
): NamePanel[] {
  const panels: NamePanel[] = [];
  for (const item of items) {
    if (item.kind !== 'street_name' || !item.label) continue;
    const ground = groundAt(item.x, item.z);
    if (ground === null) continue;
    // A plate posted on the same kerb spot as a traffic light, a lamp or a
    // sign goes in front of the wider post, never through it. The posts are
    // boxes aligned on the world axes: a diagonal normal makes their corner
    // reach `half * (|nx| + |nz|)` toward the road.
    const reach = Math.abs(item.nx) + Math.abs(item.nz);
    let offset = Math.max(FACE_OFFSET, 0.045 * reach + 0.008);
    for (const other of items) {
      if (other === item) continue;
      const half = POST_HALF[other.kind];
      if (half === undefined) continue;
      if (Math.hypot(other.x - item.x, other.z - item.z) > 0.5) continue;
      offset = Math.max(offset, half * reach + 0.022);
    }
    panels.push({
      label: item.label,
      x: item.x + item.nx * offset,
      y: ground + 2.15,
      z: item.z + item.nz * offset,
      nx: item.nx,
      nz: item.nz,
      width: item.width,
      height: item.height,
    });
  }
  return panels;
}

/**
 * True when a sign or a traffic light applies to the traffic running against
 * the way order. OSM uses `direction=backward` for signs and
 * `traffic_signals:direction=backward` for traffic lights.
 */
export function signAgainst(tags: Record<string, string>): boolean {
  return tags.direction === 'backward' || tags['traffic_signals:direction'] === 'backward';
}

/**
 * Which way a sign faces: toward the traffic it applies to. A node on the
 * road axis looks back along the way tangent (`tx, tz`); a node tagged
 * `direction=backward` applies to traffic running against the way order, so
 * its face points along the tangent instead. Without a direction the face
 * keeps the usual way: toward the traffic coming along the way.
 */
export function signFacing(
  tags: Record<string, string>,
  tx: number,
  tz: number,
): { nx: number; nz: number } {
  const against = signAgainst(tags);
  return { nx: against ? tx : -tx, nz: against ? tz : -tz };
}
