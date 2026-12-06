// Road ribbons that follow the real road geometry and the real terrain.
// Each edge is resampled every few metres and draped on the DEM.

import * as THREE from 'three';
import { HeightField, RoadShelf } from './height';
import { RoadGraph, GraphEdge } from './graph';
import { WorldPoint } from './geo';
import { resamplePolyline } from './polyline';

/**
 * Height of the road ribbon above the terrain. The terrain mesh is built from
 * the DEM as-is and the ribbon is lifted to stop it z-fighting; the bike has to
 * stand on this surface, not on the raw DEM, or its wheels sink into the road.
 */
export const ROAD_LIFT = 0.22;

const PAVED = new Set([
  'motorway',
  'trunk',
  'primary',
  'secondary',
  'tertiary',
  'residential',
  'unclassified',
  'living_street',
  'service',
  'road',
  'cycleway',
  'primary_link',
  'secondary_link',
  'tertiary_link',
  'trunk_link',
]);

export class RoadLayer {
  readonly group = new THREE.Group();
  private geometry: THREE.BufferGeometry | null = null;
  private material: THREE.MeshStandardMaterial;
  private mesh: THREE.Mesh | null = null;

  constructor() {
    this.group.name = 'roads';
    this.material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.93,
      metalness: 0.02,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
  }

  /**
   * Build the road ribbons and junction discs.
   *
   * `breathe` is awaited every few hundred edges: rebuilding a region in one
   * go froze the image while the rider kept pedalling.
   */
  async build(
    graph: RoadGraph,
    hf: HeightField,
    breathe?: () => Promise<void>,
  ): Promise<void> {
    this.dispose();
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];

    // First pass: read every edge once, then cut each road's own level into the
    // terrain. The ribbons are drawn on that shelf, so the carriageway is level
    // across and the hillside follows the road cut instead of crossing it.
    // Keyed by `edge.id`, which is what `continuation` and `planRamps` walk
    // with: an index into `graph.edges` happens to match today, but it is not
    // an id and must not be used as one.
    const profiles = new Map<number, EdgeProfile>();
    let read = 0;
    for (const edge of graph.edges) {
      const profile = profileOf(edge, hf);
      if (profile) profiles.set(edge.id, profile);
      if (breathe && ++read % 200 === 0) await breathe();
    }
    const shelves: RoadShelf[] = [];
    // Ways whose mapper wrote `incline` get a straight profile at that grade:
    // the DEM cannot resolve a switchback (see `planRamps`).
    const ramps = planRamps(graph, profiles);
    for (const edge of graph.edges) {
      const profile = profiles.get(edge.id);
      if (profile) planShelf(edge.id, edge, profile, graph, profiles, shelves, ramps.get(edge.id));
    }
    hf.setShelf(shelves);
    if (breathe) await breathe();

    let drawn = 0;
    for (const edge of graph.edges) {
      this.addEdge(edge, hf, positions, colors, indices);
      if (breathe && ++drawn % 80 === 0) await breathe();
    }
    if (breathe) await breathe();
    // Junction discs make intersections read as real crossings.
    for (const node of graph.nodes) {
      if (node.edges.length < 3) continue;
      const h = hf.at(node.x, node.z);
      if (h === null) continue;
      let radius = 0;
      for (const id of node.edges) radius = Math.max(radius, graph.edges[id].width * 0.62);
      radius = Math.max(radius, 2.4);
      this.addDisc(node.x, node.z, h + ROAD_LIFT - 0.02, radius, positions, colors, indices);
    }

    if (positions.length === 0) return;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();

    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.name = 'road-network';
    mesh.receiveShadow = true;
    this.group.add(mesh);
    this.geometry = geometry;
    this.mesh = mesh;
  }

  private addEdge(
    edge: GraphEdge,
    hf: HeightField,
    positions: number[],
    colors: number[],
    indices: number[],
  ): void {
    const pts = resamplePolyline(edge.pts, 3);
    if (pts.length < 2) return;

    const paved = PAVED.has(edge.highway);
    const tone = paved
      ? 0.2 + ((edge.wayId * 37) % 7) * 0.006
      : 0.34 + ((edge.wayId * 53) % 5) * 0.01;
    const r = paved ? tone : tone + 0.06;
    const g = paved ? tone : tone - 0.02;
    const b = paved ? tone * 1.06 : tone - 0.08;

    const half = edge.width / 2;

    // Keep only the stations whose height is known, before writing anything:
    // skipping one in the middle of the loop shifted every index after it and
    // folded the ribbon across the gap.
    const stations: Array<{ x: number; z: number; h: number }> = [];
    for (const p of pts) {
      const h = hf.at(p.x, p.z);
      if (h !== null) stations.push({ x: p.x, z: p.z, h });
    }
    if (stations.length < 2) return;

    const base = positions.length / 3;
    for (let i = 0; i < stations.length; i++) {
      const prev = stations[Math.max(0, i - 1)];
      const next = stations[Math.min(stations.length - 1, i + 1)];
      let tx = next.x - prev.x;
      let tz = next.z - prev.z;
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl;
      tz /= tl;
      const nx = -tz;
      const nz = tx;
      const { x, z, h } = stations[i];

      // Level across the width: a mountain road is a bench cut into the
      // hillside, not a sheet draped over it. Reading the DEM either side of
      // the centreline tilted the road with the slope (up to 40° on the Alpe).
      positions.push(x + nx * half, h + ROAD_LIFT, z + nz * half);
      colors.push(r, g, b);
      positions.push(x - nx * half, h + ROAD_LIFT, z - nz * half);
      colors.push(r * 0.97, g * 0.97, b * 0.97);

      if (i > 0) {
        const a = base + (i - 1) * 2;
        indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    }
  }

  private addDisc(
    x: number,
    z: number,
    y: number,
    radius: number,
    positions: number[],
    colors: number[],
    indices: number[],
  ): void {
    const base = positions.length / 3;
    const segments = 14;
    positions.push(x, y, z);
    colors.push(0.2, 0.2, 0.22);
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      positions.push(x + Math.cos(a) * radius, y, z + Math.sin(a) * radius);
      colors.push(0.2, 0.2, 0.22);
    }
    for (let i = 1; i <= segments; i++) {
      indices.push(base, base + i, base + i + 1);
    }
  }

  dispose(): void {
    if (this.mesh) {
      this.group.remove(this.mesh);
      this.mesh = null;
    }
    this.geometry?.dispose();
    this.geometry = null;
  }

  destroy(): void {
    this.dispose();
    this.material.dispose();
  }
}

/**
 * Smoothing half-window along a road, in 3 m stations (±45 m). The DEM is a
 * 30 m model resampled at 15: at the apex of a hairpin it climbs the hillside
 * instead of following the bench (50-60 % along the road there), so the road
 * level is read over the length of the bend, not at the apex. Measured on the
 * Alpe d'Huez switchbacks: ±30 m still climbed at 20 % where the road is 12 %.
 */
const SHELF_SMOOTHING = 15;

/** One edge read from the DEM: its centreline every 3 m, and the raw heights. */
interface EdgeProfile {
  pts: WorldPoint[];
  raw: number[];
}

/**
 * Resample an edge every 3 m and read the DEM along it. Null when it is a
 * bridge (it keeps its deck: a shelf would lift the valley underneath) or when
 * the DEM is not there yet (the next rebuild cuts its shelf).
 */
function profileOf(edge: GraphEdge, hf: HeightField): EdgeProfile | null {
  if (edge.bridge) return null;
  const pts = resamplePolyline(edge.pts, 3);
  if (pts.length < 2) return null;
  const raw: number[] = [];
  for (const p of pts) {
    const h = hf.rawGroundAt(p.x, p.z);
    if (h === null) return null;
    raw.push(h);
  }
  return { pts, raw };
}

/**
 * Plan one edge's flat shelf: the road's own level, smoothed along the road it
 * belongs to. Mountain roads are cut into short edges by every driveway and
 * side track, so the smoothing runs on into the edges the road continues into:
 * read edge by edge, a bend shorter than the window got no smoothing at all and
 * kept the 20 % its apex climbs in the DEM.
 */
function planShelf(
  index: number,
  edge: GraphEdge,
  profile: EdgeProfile,
  graph: RoadGraph,
  profiles: Map<number, EdgeProfile>,
  out: RoadShelf[],
  ramp?: number[],
): void {
  let level: number[];
  if (ramp) {
    // Already continuous along the whole way, short segments included.
    level = ramp;
  } else {
    const before = continuation(index, edge, graph, profiles, false);
    const after = continuation(index, edge, graph, profiles, true);
    const chain = [...before.reverse(), ...profile.raw, ...after];
    level = smoothAlong(chain, SHELF_SMOOTHING).slice(before.length, before.length + profile.raw.length);
  }
  // Kerb included: the shelf is as wide as the blacktop, no wider.
  const halfWidth = edge.width / 2 + 0.3;
  for (let i = 0; i < profile.pts.length - 1; i++) {
    out.push({
      ax: profile.pts[i].x,
      az: profile.pts[i].z,
      bx: profile.pts[i + 1].x,
      bz: profile.pts[i + 1].z,
      y0: level[i],
      y1: level[i + 1],
      halfWidth,
    });
  }
}

/**
 * Heights of the road continuing past one end of `edge`, nearest station
 * first, up to the smoothing radius. The walk stops at a junction: past it the
 * road is another road, and the junction disc hides the seam.
 */
function continuation(
  index: number,
  edge: GraphEdge,
  graph: RoadGraph,
  profiles: Map<number, EdgeProfile>,
  forward: boolean,
): number[] {
  const out: number[] = [];
  let node = forward ? edge.b : edge.a;
  let from = index;
  for (let guard = 0; guard < 8 && out.length < SHELF_SMOOTHING; guard++) {
    const ids = graph.nodes[node]?.edges ?? [];
    if (ids.length !== 2) break;
    const nextId = ids[0] === from ? ids[1] : ids[0];
    const nextEdge = graph.edges[nextId];
    const nextProfile = profiles.get(nextId);
    if (nextId === undefined || nextId === from || !nextEdge || !nextProfile) break;
    const startsHere = nextEdge.a === node;
    const raw = startsHere ? nextProfile.raw : [...nextProfile.raw].reverse();
    out.push(...raw.slice(1));
    node = startsHere ? nextEdge.b : nextEdge.a;
    from = nextId;
  }
  return out;
}

/** Gradients below this are not worth imposing on a shelf, in percent. */
const RAMP_MIN_PERCENT = 3;
/** Length over which an imposed ramp meets the DEM level at each end of a way. */
const RAMP_FADE = 20;
/**
 * A tag this far (in points) from the grade the DEM itself climbs is a mis-tag,
 * not a correction: imposing it would bend the carriageway, and the exported
 * ascent reads the same shelf. The slack is wide on purpose — a 30 m model runs
 * 10-13 points high at the apex of a D211 switchback.
 */
const RAMP_MAX_DEM_GAP = 20;
/**
 * The furthest a tag's own climb (grade × length) may sit from the climb the
 * DEM shows between the two ends of the way, in metres. A 30 m model misstates
 * a way's total climb by tens of metres — measured on the ways around the
 * Aspin: 18 m over 700 m, 33 m over 2.5 km, 54 m over 2.4 km — but past this it
 * is not correcting the DEM any more, it is contradicting it: the 11 km "Route
 * du Col" is tagged 8 % (883 m of climb) where its two ends sit 738 m apart.
 */
const RAMP_MAX_DEM_LIFT = 100;
/** Below this DEM grade the sign is noise, and saying nothing about it. */
const RAMP_SIGN_GAP = 2;

/**
 * Road levels for the ways whose mapper wrote an `incline` tag.
 *
 * The DEM is a 30 m model and a mountain road is a bench cut into the hillside,
 * so at the apex of a hairpin it reads the slope above the road instead of the
 * road: measured on the D211 switchbacks, the grade showed 17-23 % where the
 * road is 12 %. Smoothing cannot remove it — the error has a slope of its own
 * at the scale of the bend, and a wider window only smears it further along the
 * climb. The mapper's `incline` says how steep the road really is, so those
 * ways get a straight profile at that grade, fitted to the smoothed DEM (it
 * sits in the middle of it rather than drifting off one end) and faded back
 * into the DEM at both ends, where the road meets other ways.
 */
function planRamps(graph: RoadGraph, profiles: Map<number, EdgeProfile>): Map<number, number[]> {
  // Group the edges by way. The graph builds a way's edges in the order of its
  // coordinates, so that order is the way's own chain, short segments and all.
  const ways = new Map<number, { ids: number[]; whole: boolean }>();
  for (const edge of graph.edges) {
    let way = ways.get(edge.wayId);
    if (!way) ways.set(edge.wayId, (way = { ids: [], whole: true }));
    if (profiles.has(edge.id)) way.ids.push(edge.id);
    // A bridge, or a chunk of DEM missing, leaves a hole in the chain: that
    // way's level stays as read, edge by edge.
    else way.whole = false;
  }

  const out = new Map<number, number[]>();
  for (const { ids, whole } of ways.values()) {
    // `ids` is empty when every edge of the way was skipped (bridge, DEM still
    // missing): guard before reading the first one, not after.
    if (!whole || ids.length === 0) continue;
    const incline = graph.edges[ids[0]].incline;
    if (incline === null || Math.abs(incline) < RAMP_MIN_PERCENT) continue;

    // The chain, station after station. Consecutive edges share their joint
    // station, so each one starts on the last of the one before it.
    const pts: WorldPoint[] = [];
    const raw: number[] = [];
    const starts: number[] = [];
    for (const id of ids) {
      const profile = profiles.get(id)!;
      const skip = pts.length === 0 ? 0 : 1;
      starts.push(pts.length - skip);
      pts.push(...profile.pts.slice(skip));
      raw.push(...profile.raw.slice(skip));
    }
    if (pts.length < 3) continue;

    const arc = [0];
    for (let i = 1; i < pts.length; i++) {
      arc.push(arc[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
    }
    const length = arc[arc.length - 1];
    if (length < 1) continue;

    // The straight ramp is fitted to the smoothed DEM (it sits in the middle of
    // it rather than drifting off one end) and faded back into it at both ends.
    const level = smoothAlong(raw, SHELF_SMOOTHING);

    // Only the road the DEM is really climbing: a tag twenty points away, or
    // climbing where the DEM falls, is a mis-tag, and the shelf it would impose
    // is the carriageway the rider sees and the ascent the FIT/TCX export.
    const dem = demGrade(level, arc);
    if (Math.abs(incline - dem) > RAMP_MAX_DEM_GAP) continue;
    if (Math.sign(incline) !== Math.sign(dem) && Math.abs(dem) > RAMP_SIGN_GAP) continue;

    // The grade can match point by point and still be wrong over the whole way.
    // The ramp is fitted through every station, so a total that the way's own
    // ends contradict has to surface somewhere: on the 11 km "Route du Col" the
    // 8 % tag asks for 883 m where the DEM falls 738 m, the ramp's ends stand
    // 40 and 104 m off the DEM, and the 20 m fade back into it is a wall the
    // rider could not pedal (6.2 km/h after a 40 m climb in 20 m at the col).
    const drop = level[level.length - 1] - level[0];
    if (Math.abs((incline / 100) * length - drop) > RAMP_MAX_DEM_LIFT) continue;

    const grade = incline / 100;
    const offset = level.reduce((sum, h, i) => sum + h - grade * arc[i], 0) / level.length;
    const fade = Math.min(RAMP_FADE, length / 4);
    const final = level.map((h, i) => {
      const t = Math.min(1, Math.min(arc[i], length - arc[i]) / fade);
      return h + (offset + grade * arc[i] - h) * (t * t * (3 - 2 * t));
    });

    ids.forEach((id, k) => out.set(id, final.slice(starts[k], starts[k] + profiles.get(id)!.pts.length)));
  }
  return out;
}

/** Least-squares grade of a road level, in percent, positive along the arc. */
function demGrade(level: number[], arc: number[]): number {
  const n = level.length;
  let meanArc = 0;
  let meanLevel = 0;
  for (let i = 0; i < n; i++) {
    meanArc += arc[i];
    meanLevel += level[i];
  }
  meanArc /= n;
  meanLevel /= n;
  let above = 0;
  let spread = 0;
  for (let i = 0; i < n; i++) {
    const da = arc[i] - meanArc;
    above += da * (level[i] - meanLevel);
    spread += da * da;
  }
  return spread > 0 ? (100 * above) / spread : 0;
}

function smoothAlong(values: readonly number[], radius: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < values.length; i++) {
    let sum = 0;
    let count = 0;
    for (let k = Math.max(0, i - radius); k <= Math.min(values.length - 1, i + radius); k++) {
      sum += values[k];
      count++;
    }
    out.push(sum / count);
  }
  return out;
}
