// The climb the rider is on: which side of a nearby col he is riding up, how
// much is left, the profile ahead and the grade under his wheels.

import {
  altitudeAtDistance,
  ColInfo,
  ColPoint,
  ColSide,
  ElevationPoint,
  isClimbSide,
  isColSide,
  nextKmGrade,
} from './cols';
import { angleDiffDeg, bearing, clamp, GeoPoint, haversine } from './geo';
import { GraphEdge, labelFor, RoadGraph } from './graph';
import { HeightField } from './height';

export interface ClimbProfilePoint extends ElevationPoint {}

/** The climb under the rider, ready for the HUD. */
export interface ClimbState {
  /** Stable key of the climb: col, side and length. */
  key: string;
  name: string;
  /** Total length of the climb, in metres. */
  length: number;
  /** Distance covered from the foot, in metres. */
  done: number;
  /** Distance left to the summit, in metres. */
  remaining: number;
  /** Height left to climb, in metres. */
  gainLeft: number;
  /** Average grade of what is left, in percent. */
  avgLeft: number;
  /** Average grade of the next kilometre, in percent. */
  nextKm: number;
  /** Grade of the next hundred metres ahead of the rider, in percent. */
  grade: number;
  /** Altitude of the rider on the profile, in metres. */
  ele: number;
  /** Sampled profile from foot to summit. */
  profile: ClimbProfilePoint[];
  /**
   * True when the walk stopped before a real summit: the road still climbs at
   * the edge of the loaded map, or ran out of loaded roads. What is left is
   * then a minimum, never a distance to a summit that was not seen.
   */
  partial: boolean;
  /**
   * True when the rider is going down the descent that follows a climb: the
   * profile runs from the summit to the foot, `remaining` is the distance to
   * the foot and `gainLeft` the drop left.
   */
  descent: boolean;
}

const METRES_PER_DEG = 111_320;
/** Widest gap between the rider and the climb road, in metres. */
const MATCH_RADIUS = 35;
/** Largest gap between the rider's altitude and the profile altitude, in metres. */
const ELE_TOLERANCE = 40;
/** Heading gap allowed between the rider and the uphill road, in degrees. */
const HEADING_TOLERANCE = 60;
/** Distance ahead used to read the uphill direction, in metres. */
const LOOK_AHEAD = 40;
/** Closer than this to the summit the climb is over. */
const MIN_LEFT = 1;
/** Most points drawn in the profile. */
const PROFILE_SAMPLE = 64;
/** Length of the stretch ahead whose grade colours the rider's dot, in metres. */
const GRADE_SPAN = 100;
/** Grade range of the colour scale: green up to GRADE_GREEN, red from GRADE_RED. */
const GRADE_GREEN = 2;
const GRADE_RED = 11;
/** Station spacing of a climb read from the road, in metres. */
const ROAD_STEP = 10;
/** Longest road walked each way to find the foot and the summit, in metres. */
const ROAD_WALK = 20_000;
/** Most stations read each way: a dense town cannot stall the ride. */
const ROAD_MAX_STATIONS = 3000;
/** Drop under the highest point ahead that marks the summit, in metres. */
const ROAD_SUMMIT_DROP = 20;
/** Rise over the lowest point behind that marks the foot, in metres. */
const ROAD_FOOT_RISE = 20;
/**
 * How far behind the rider the steep part of the climb is searched for, in
 * metres, when the road under the rider is too gentle to average 2 % by
 * itself: a côte that eases off near its summit keeps its panel and its foot.
 */
const ROAD_FOOT_LOOK = 2000;
/** Average grade under which a road is not called a climb, in percent. */
const ROAD_MIN_AVG = 2;
/**
 * Stretch ahead with no higher ground (or, downhill, with no lower ground) that
 * marks the end of a climb (or a descent), in metres. It also bounds the walk
 * on a flat road so a flat ride does not read kilometres twice a second.
 */
const ROAD_FLAT_LOOK = 500;
/** Rise above the rider before its foot that proves a road is a climb, not a descent, in metres. */
const ROAD_DESCENT_MAX_RISE = 5;
/**
 * A climb whose summit lies this close to the top of a known col, at the same
 * altitude, is that col: the panel shows the col's name instead of the road's.
 */
const COL_SUMMIT_RADIUS = 250;
const COL_SUMMIT_ELE = 30;

/** One station of the road profile picked along the way. */
interface RoadSample {
  /** Distance from the rider, in metres; 0 is the rider. */
  d: number;
  ele: number;
  x: number;
  z: number;
  edgeId: number;
  name: string;
}

/** Direction of the climb ahead of profile point `i`, or null when unknown. */
function uphillHeading(points: readonly ColPoint[], i: number): number | null {
  const here = points[i];
  for (let k = i + 1; k < points.length; k++) {
    if (points[k].d - here.d >= LOOK_AHEAD) return bearing(here, points[k]);
  }
  for (let k = i - 1; k >= 0; k--) {
    if (here.d - points[k].d >= LOOK_AHEAD) return bearing(points[k], here);
  }
  // Short climb: use the whole profile.
  if (i + 1 < points.length) return bearing(here, points[points.length - 1]);
  return i > 0 ? bearing(points[0], here) : null;
}

/** Evenly spaced foot-to-summit sample of the profile, for the chart. */
function sampleProfile(points: readonly ElevationPoint[], length: number): ClimbProfilePoint[] {
  const count = Math.min(PROFILE_SAMPLE, Math.max(2, points.length));
  const profile: ClimbProfilePoint[] = [];
  for (let k = 0; k < count; k++) {
    const d = (length * k) / (count - 1);
    profile.push({ d, ele: altitudeAtDistance(points, d) });
  }
  return profile;
}

/** Grade of the next hundred metres (or what is left) at `d`, in percent. */
function gradeAhead(points: readonly ElevationPoint[], d: number, length: number): number {
  const from = clamp(d, 0, length);
  const to = Math.min(length, from + GRADE_SPAN);
  const span = to - from;
  if (span < 1) return 0;
  return (100 * (altitudeAtDistance(points, to) - altitudeAtDistance(points, from))) / span;
}

/**
 * Colour hue of a grade: 105 (green) at 2 % and below, 0 (red) at 11 % and
 * above, yellow and orange in between. The sign is ignored: a steep descent
 * is as hard as the same grade uphill.
 */
export function gradeHue(grade: number): number {
  const steep = Math.abs(grade);
  return 105 * (1 - clamp((steep - GRADE_GREEN) / (GRADE_RED - GRADE_GREEN), 0, 1));
}

/** CSS colour of a grade, from green (gentle) to red (very steep). */
export function gradeColor(grade: number): string {
  return `hsl(${Math.round(gradeHue(grade))} 85% 58%)`;
}

/** A col side met under the rider, read uphill or downhill. */
interface ColMatch {
  col: ColInfo;
  sideIndex: number;
  side: ColSide;
  /** Distance from the foot, in metres. */
  d: number;
  ele: number;
}

/**
 * Col side under the rider: his position lies on the profile road, his
 * altitude matches the profile and he heads along it, up or down. Up, the
 * match ends at the summit; down, it ends at the foot.
 */
function matchCol(
  cols: readonly ColInfo[],
  at: GeoPoint,
  heading: number,
  altitude: number | null,
  descent: boolean,
): ColMatch | null {
  const kx = METRES_PER_DEG * Math.cos((at.lat * Math.PI) / 180);
  const kz = METRES_PER_DEG;
  const near = MATCH_RADIUS + 15;
  let best: ColMatch | null = null;
  let bestOffset = MATCH_RADIUS;
  for (const col of cols) {
    for (let si = 0; si < col.sides.length; si++) {
      const side = col.sides[si];
      const pts = side.points;
      // Named cols keep their own, stricter threshold: the lowered côte
      // threshold must not turn a small pass into a panel with col furniture.
      if (pts.length < 2 || !isColSide(side.length, side.gain)) continue;
      for (let i = 0; i + 1 < pts.length; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const ax = (a.lon - at.lon) * kx;
        const az = -(a.lat - at.lat) * kz;
        if (Math.abs(ax) > near || Math.abs(az) > near) continue;
        const vx = (b.lon - a.lon) * kx;
        const vz = -(b.lat - a.lat) * kz;
        const len2 = vx * vx + vz * vz;
        const raw = len2 > 1e-9 ? -(ax * vx + az * vz) / len2 : 0;
        // Only the piece under the rider matches: before its start or past
        // its end, the next piece handles him. Without this a point behind
        // him stays matched after the gate below refuses the road under his
        // wheels, and a rider off the foot still matches the side's start.
        if (raw < 0 || raw > 1) continue;
        const t = clamp(raw, 0, 1);
        const off = Math.hypot(ax + vx * t, az + vz * t);
        if (off > bestOffset) continue;
        const d = a.d + (b.d - a.d) * t;
        // Up, the panel holds until the summit; down, until the foot.
        if ((descent ? d : side.length - d) < MIN_LEFT) continue;
        const ele = a.ele + (b.ele - a.ele) * t;
        if (altitude !== null && Math.abs(altitude - ele) > ELE_TOLERANCE) continue;
        const up = uphillHeading(pts, t >= 0.5 ? i + 1 : i);
        if (up === null) continue;
        const along = descent ? up + 180 : up;
        if (Math.abs(angleDiffDeg(heading, along)) > HEADING_TOLERANCE) continue;
        bestOffset = off;
        best = { col, sideIndex: si, side, d, ele };
      }
    }
  }
  return best;
}

/** Grade of the kilometre ahead from `from`, in percent. */
function nextGrade(points: readonly ElevationPoint[], from: number, length: number): number {
  const to = Math.min(length, from + 1000);
  const span = to - from;
  if (span < 50) return 0;
  return (100 * (altitudeAtDistance(points, to) - altitudeAtDistance(points, from))) / span;
}

/**
 * The climb the rider is on, or null when he is off the climbs, going down,
 * or close enough to the summit that the climb is done. A rider is on a climb
 * when his position lies on the profile road, his altitude matches the
 * profile and he heads uphill along it.
 */
export function findClimb(
  cols: readonly ColInfo[],
  at: GeoPoint,
  heading: number,
  altitude: number | null,
): ClimbState | null {
  const match = matchCol(cols, at, heading, altitude, false);
  if (!match) return null;
  const { col, sideIndex, side, d, ele } = match;
  const pts = side.points;
  const summit = pts[pts.length - 1].ele;
  const remaining = side.length - d;
  // The panel stays up until the top is reached: a flat or gently
  // sloping finish is still part of the climb, and the dot must be able
  // to reach the end of the profile.
  const gainLeft = Math.max(0, summit - ele);
  return {
    key: `${col.id}:${sideIndex}:${Math.round(side.length)}`,
    name: col.name,
    length: side.length,
    done: d,
    remaining,
    gainLeft,
    avgLeft: (100 * gainLeft) / Math.max(1, remaining),
    nextKm: nextKmGrade(side, d),
    grade: gradeAhead(pts, d, side.length),
    ele,
    profile: sampleProfile(pts, side.length),
    partial: false,
    descent: false,
  };
}

/**
 * The descent of a col side under the rider, once the summit is passed: the
 * same side read downhill, from the summit to its foot. The panel keeps the
 * col's name and profile, with the distance and the drop left to the foot.
 */
export function findColDescent(
  cols: readonly ColInfo[],
  at: GeoPoint,
  heading: number,
  altitude: number | null,
): ClimbState | null {
  const match = matchCol(cols, at, heading, altitude, true);
  if (!match) return null;
  const { col, sideIndex, side, d, ele } = match;
  const length = side.length;
  const remaining = d;
  if (remaining < MIN_LEFT) return null;
  const done = length - d;
  // Summit to foot: the climb profile read the other way round.
  const profile = sampleProfile(side.points, length)
    .map((point) => ({ d: length - point.d, ele: point.ele }))
    .reverse();
  const gainLeft = Math.max(0, ele - profile[profile.length - 1].ele);
  return {
    key: `${col.id}:${sideIndex}:${Math.round(length)}:d`,
    name: col.name,
    length,
    done,
    remaining,
    gainLeft,
    avgLeft: -(100 * gainLeft) / Math.max(1, remaining),
    nextKm: nextGrade(profile, done, length),
    grade: gradeAhead(profile, done, length),
    ele,
    profile,
    partial: false,
    descent: true,
  };
}

/** Road classes from the widest to the smallest, to follow the main road. */
const ROAD_RANK: Record<string, number> = {
  motorway: 9,
  motorway_link: 8,
  trunk: 8,
  trunk_link: 7,
  primary: 7,
  primary_link: 6,
  secondary: 6,
  secondary_link: 5,
  tertiary: 5,
  tertiary_link: 4,
  unclassified: 4,
  residential: 3,
  living_street: 2,
  service: 1,
};

function roadRank(highway: string): number {
  return ROAD_RANK[highway] ?? 0;
}

/** Edge and direction to take at a junction when reading a road. */
interface RoadStep {
  edgeId: number;
  dir: 1 | -1;
}

/**
 * The road to follow at the end of an edge: the same named road first, then
 * the same numbered road (the D 211 stays the D 211 when its name changes),
 * then the widest road, and the straightest of those. A plain "straightest"
 * rule left the D 211 at an Alpe d'Huez junction for a side lane and cut the
 * climb at 4.7 km.
 */
function nextOnRoad(
  graph: RoadGraph,
  edge: GraphEdge,
  endNode: number,
  incoming: number,
): RoadStep | null {
  const node = graph.node(endNode);
  if (!node) return null;
  const candidates: Array<{ edge: GraphEdge; dir: 1 | -1; delta: number; rank: number }> = [];
  for (const id of node.edges) {
    if (id === edge.id) continue;
    const cand = graph.edge(id);
    if (!cand || cand.length < 0.6 || cand.a === cand.b) continue;
    const dir: 1 | -1 = cand.a === endNode ? 1 : -1;
    const delta = Math.abs(angleDiffDeg(graph.outgoingBearing(cand, endNode), incoming));
    candidates.push({ edge: cand, dir, delta, rank: roadRank(cand.highway) });
  }
  if (candidates.length === 0) return null;
  const straightest = (list: typeof candidates): RoadStep => {
    let best = list[0];
    for (const cand of list) if (cand.delta < best.delta) best = cand;
    return { edgeId: best.edge.id, dir: best.dir };
  };
  // Only a real name counts: unnamed roads all share the same generic label.
  if (edge.name !== labelFor(edge.highway)) {
    const sameName = candidates.filter((cand) => cand.edge.name === edge.name);
    if (sameName.length > 0) return straightest(sameName);
  }
  if (edge.ref) {
    const sameRef = candidates.filter((cand) => cand.edge.ref === edge.ref);
    if (sameRef.length > 0) return straightest(sameRef);
  }
  const top = Math.max(...candidates.map((cand) => cand.rank));
  return straightest(candidates.filter((cand) => cand.rank === top));
}

/**
 * Edges that read forward into `edge` at this junction, best first: their own
 * forward reading, arriving here, continues onto `edge` in the climb's
 * direction. A road that merges into the one under the rider has several:
 * nextOnRoad is not symmetric, so its preferred arm may not be the one the
 * rider came from. Every such arm is returned, ordered as nextOnRoad would
 * pick (same name, same ref, widest road, straightest). Empty when the rider
 * turned onto `edge` from a road whose own reading goes elsewhere.
 */
function inverseOnRoad(
  graph: RoadGraph,
  edge: GraphEdge,
  curDir: 1 | -1,
  endNode: number,
  incoming: number,
): RoadStep[] {
  const node = graph.node(endNode);
  if (!node) return [];
  const forwardDir: 1 | -1 = curDir === 1 ? -1 : 1;
  const candidates: Array<{ edge: GraphEdge; dir: 1 | -1; delta: number; rank: number }> = [];
  for (const id of node.edges) {
    if (id === edge.id) continue;
    const cand = graph.edge(id);
    if (!cand || cand.length < 0.6) continue;
    const dir: 1 | -1 = cand.a === endNode ? 1 : -1;
    // Read forward along cand: it arrives at the junction in the other
    // direction, and its own choice here must be `edge`, up the climb.
    const arrival = graph.pose(cand, cand.length, dir === 1 ? -1 : 1).bearing;
    const next = nextOnRoad(graph, cand, endNode, arrival);
    if (!next) continue;
    if (next.edgeId !== edge.id || next.dir !== forwardDir) continue;
    const delta = Math.abs(angleDiffDeg(graph.outgoingBearing(cand, endNode), incoming));
    candidates.push({ edge: cand, dir, delta, rank: roadRank(cand.highway) });
  }
  if (candidates.length === 0) return [];
  // Every arm is kept, ordered as nextOnRoad would pick: same name, then same
  // number, then widest, and straightest within each group. The walk behind
  // explores all of them; prevOnRoad takes the first.
  const named = edge.name !== labelFor(edge.highway);
  const top = Math.max(...candidates.map((cand) => cand.rank));
  const group = (cand: (typeof candidates)[number]): number => {
    if (named && cand.edge.name === edge.name) return 0;
    if (edge.ref && cand.edge.ref === edge.ref) return 1;
    return cand.rank === top ? 2 : 3;
  };
  candidates.sort((a, b) => group(a) - group(b) || a.delta - b.delta);
  return candidates.map((cand) => ({ edgeId: cand.edge.id, dir: cand.dir }));
}

/**
 * The single road to follow behind, for the descent's summit: the best edge
 * that reads forward into `edge`, or nextOnRoad read backwards when none
 * does (the rider turned onto this road).
 */
function prevOnRoad(
  graph: RoadGraph,
  edge: GraphEdge,
  curDir: 1 | -1,
  endNode: number,
  incoming: number,
): RoadStep | null {
  const inverse = inverseOnRoad(graph, edge, curDir, endNode, incoming);
  if (inverse.length > 0) return inverse[0];
  return nextOnRoad(graph, edge, endNode, incoming);
}

/**
 * Stations of the road from (edge, dir, s), walking on across junctions along
 * the same road. The rider's point comes first at d = 0, then fixed stations
 * every ROAD_STEP along each edge, so the foot and the summit stay the same
 * points while the rider moves.
 */
function walkRoad(
  graph: RoadGraph,
  hf: HeightField,
  edgeId: number,
  dir: 1 | -1,
  s: number,
  maxMetres: number,
  stop?: (samples: RoadSample[]) => boolean,
  behind = false,
): RoadSample[] {
  const out: RoadSample[] = [];
  let edge = graph.edge(edgeId);
  let curDir = dir;
  let base = 0;
  let first = true;
  let stationsRead = 0;
  const seen = new Set<string>([`${edgeId}:${dir}`]);
  while (base < maxMetres && stationsRead < ROAD_MAX_STATIONS) {
    const startS = first ? s : 0;
    const stations: number[] = [];
    if (first) stations.push(startS);
    for (let g = Math.floor(startS / ROAD_STEP + 1e-9) * ROAD_STEP + ROAD_STEP; g < edge.length - 0.5; g += ROAD_STEP) {
      stations.push(g);
    }
    stations.push(edge.length);
    for (const t of stations) {
      if (t < startS - 1e-6) continue;
      const lastT = out.length > 0 ? out[out.length - 1].d - base + startS : -Infinity;
      if (t <= lastT + 0.5) continue;
      const pose = graph.pose(edge, t, curDir);
      const ele = hf.at(pose.x, pose.z, edge.id);
      if (ele === null) return out;
      const d = base + (t - startS);
      out.push({ d, ele, x: pose.x, z: pose.z, edgeId: edge.id, name: edge.name });
      stationsRead++;
      if (stop?.(out)) return out;
      if (d >= maxMetres) return out;
    }
    base += edge.length - startS;
    if (base >= maxMetres) break;
    const endNode = curDir === 1 ? edge.b : edge.a;
    const endPose = graph.pose(edge, edge.length, curDir);
    const next = behind
      ? prevOnRoad(graph, edge, curDir, endNode, endPose.bearing)
      : nextOnRoad(graph, edge, endNode, endPose.bearing);
    if (!next) break;
    const key = `${next.edgeId}:${next.dir}`;
    if (seen.has(key)) break;
    seen.add(key);
    edge = graph.edge(next.edgeId);
    curDir = next.dir;
    first = false;
  }
  return out;
}

/**
 * The climb of the road under the rider, read from the road's own altitudes
 * when no named col covers it: the foot, the summit and the profile come from
 * the roads and the terrain. A côte of 500 m makes a climb, as a pass does,
 * and so does a shorter steep one.
 */
export function findRoadClimb(
  graph: RoadGraph,
  hf: HeightField,
  edgeId: number,
  dir: 1 | -1,
  s: number,
  cols: readonly ColInfo[] = [],
): ClimbState | null {
  const edge = graph.edge(edgeId);
  if (!edge || s < 0 || s > edge.length) return null;
  // Walk ahead until the summit is passed, or until a long stretch with no
  // higher ground shows the rider is on a plateau or a flat ride: a flat ride
  // must not read twenty kilometres of road twice a second on a phone.
  let highest = -Infinity;
  let highestAt = 0;
  let dropSeen = false;
  let plateauSeen = false;
  const forward = walkRoad(graph, hf, edgeId, dir, s, ROAD_WALK, (samples) => {
    const last = samples[samples.length - 1];
    if (last.ele > highest) {
      highest = last.ele;
      highestAt = last.d;
    }
    if (highest - last.ele >= ROAD_SUMMIT_DROP) {
      dropSeen = true;
      return true;
    }
    // The road climbed to a crest and now rolls or goes down for 500 m: the
    // climb ends at that crest. Without this a 25 m côte was stretched to a
    // higher bump a kilometre further, and its average fell under 2 %.
    if (last.d - highestAt >= ROAD_FLAT_LOOK) {
      plateauSeen = true;
      return true;
    }
    return false;
  });
  if (forward.length < 2) return null;
  const rider = forward[0];
  // Summit: the highest point ahead before the road drops again or settles on
  // a plateau for 500 m. Without either, the walk stopped at the edge of the
  // loaded map (or ran out): the highest point seen is no summit, only what is
  // known.
  let top = 0;
  let high = rider.ele;
  let summitFound = dropSeen || plateauSeen;
  for (let i = 1; i < forward.length; i++) {
    const ele = forward[i].ele;
    if (ele > high) {
      high = ele;
      top = i;
    } else if (high - ele >= ROAD_SUMMIT_DROP) {
      summitFound = true;
      break;
    }
  }
  const summit = forward[top];
  const remaining = summit.d;
  const gainLeft = Math.max(0, summit.ele - rider.ele);
  if (remaining < MIN_LEFT) return null;

  // Foot: the lowest point behind that still makes the climb average
  // ROAD_MIN_AVG to the summit. Walking back from the rider, the average can
  // start under 2 % on a gentle finish, before the steep part of the côte is
  // reached: those samples are skipped, so a côte that eases off near its
  // summit keeps its panel and its foot until the top. It can also dip under
  // 2 % for a stretch of a gentle landing before a lower pitch brings it
  // back over 2 %, or when the rider is barely at 2 % and a flat follows.
  // The lowest sample that averages 2 % to the summit is the foot, and the
  // walk stops early only when the road rises ROAD_FOOT_RISE above it (a
  // hill or a town behind is not part of the climb). The sample that broke
  // the grade is not kept as the foot.
  let lowest = Infinity;
  let footIndex = -1;
  let backward: RoadSample[] = [];
  // Best-first from the rider along the 2 % line to the summit: an arm is
  // read first when its junction lies lowest under the line ele = summit -
  // 2 % of the distance left (the road's own arm first on a tie), then the
  // nearest. The foot is the lowest accepted point under that line: a lane
  // that climbs away, or the wrong arm of a merge, waits behind, and the rise
  // bound cuts the arms that climb ROAD_FOOT_RISE above the foot.
  interface Branch {
    edgeId: number;
    dir: 1 | -1;
    s: number;
    d: number;
    e: number;
    path: RoadSample[];
    seen: Set<string>;
    own: boolean;
    seq: number;
  }
  const backDir: 1 | -1 = dir === 1 ? -1 : 1;
  const EDGE_BUDGET = 160;
  const STATION_BUDGET = 1600;
  const ROAD_FOOT_FAR = 6000;
  let stationsRead = 0;
  let edgesWalked = 0;
  let chainD = 0;
  let chainLookEle = Infinity;
  let minEle = rider.ele;
  let seq = 0;
  const fringe: Branch[] = [];
  // Walk one edge of a branch, then pick its best arm at the junction: the
  // other arms that read into this one are queued as forks for later.
  const advance = (branch: Branch, limit: number): Branch | null => {
    const e = graph.edge(branch.edgeId);
    const path = branch.path;
    const first = path.length === 0;
    const startS = first ? branch.s : 0;
    const stations: number[] = [];
    if (first) stations.push(startS);
    for (let g = Math.floor(startS / ROAD_STEP + 1e-9) * ROAD_STEP + ROAD_STEP; g < e.length - 0.5; g += ROAD_STEP) {
      stations.push(g);
    }
    stations.push(e.length);
    for (const t of stations) {
      if (t < startS - 1e-6) continue;
      const lastT = path.length > 0 ? path[path.length - 1].d - branch.d + startS : -Infinity;
      if (t <= lastT + 0.5) continue;
      const at = graph.pose(e, t, branch.dir);
      const ele = hf.at(at.x, at.z, e.id);
      if (ele === null) return null;
      const d = branch.d + (t - startS);
      path.push({ d, ele, x: at.x, z: at.z, edgeId: e.id, name: e.name });
      stationsRead++;
      if (ele < minEle) minEle = ele;
      if (branch.own) {
        if (d > chainD) chainD = d;
        if (d <= ROAD_FOOT_LOOK) chainLookEle = ele;
      }
      if ((summit.ele - ele) * 100 >= ROAD_MIN_AVG * (d + remaining) && ele < lowest) {
        lowest = ele;
        footIndex = path.length - 1;
        backward = path;
      } else if (footIndex >= 0 && ele - lowest >= ROAD_FOOT_RISE) {
        return null;
      }
      if (stationsRead >= STATION_BUDGET) return null;
      if (d >= limit) return null;
    }
    const endNode = branch.dir === 1 ? e.b : e.a;
    const endPose = graph.pose(e, e.length, branch.dir);
    const inverse = inverseOnRoad(graph, e, branch.dir, endNode, endPose.bearing);
    const fallback = inverse.length === 0 ? nextOnRoad(graph, e, endNode, endPose.bearing) : null;
    const steps: RoadStep[] = inverse.length > 0 ? inverse : fallback ? [fallback] : [];
    const dEnd = branch.d + (e.length - startS);
    const jEle = path.length > 0 ? path[path.length - 1].ele : Infinity;
    for (let i = 1; i < steps.length; i++) {
      const step = steps[i];
      const key = `${step.edgeId}:${step.dir}`;
      if (branch.seen.has(key)) continue;
      const seen = new Set(branch.seen);
      seen.add(key);
      fringe.push({ edgeId: step.edgeId, dir: step.dir, s: 0, d: dEnd, e: jEle, path: path.slice(), seen, own: false, seq: seq++ });
    }
    const step = steps[0];
    if (!step) return null;
    const key = `${step.edgeId}:${step.dir}`;
    if (branch.seen.has(key)) return null;
    const seen = new Set(branch.seen);
    seen.add(key);
    return { edgeId: step.edgeId, dir: step.dir, s: 0, d: dEnd, e: jEle, path, seen, own: branch.own, seq: seq++ };
  };
  const validFoot = (): boolean =>
    footIndex >= 0 &&
    isClimbSide(backward[footIndex].d + remaining, summit.ele - backward[footIndex].ele);
  // First pass: the road's own chain behind the rider (its best arm at each
  // junction), up to ROAD_FOOT_LOOK metres. The other arms met on the way are
  // queued in the fringe for the second pass.
  let chain: Branch | null = {
    edgeId,
    dir: backDir,
    s: edge.length - s,
    d: 0,
    e: rider.ele,
    path: [],
    seen: new Set([`${edgeId}:${backDir}`]),
    own: true,
    seq: seq++,
  };
  while (chain && edgesWalked < EDGE_BUDGET && stationsRead < STATION_BUDGET) {
    edgesWalked++;
    chain = advance(chain, ROAD_FOOT_LOOK);
  }
  // A long gentle climb whose road keeps dropping well behind the rider has
  // its foot beyond ROAD_FOOT_LOOK (and no foot found nearby may be too short
  // to count, the true foot lying further back): the road's own chain is read
  // on up to ROAD_FOOT_FAR metres.
  if (chainD >= ROAD_FOOT_LOOK - 1e-6 && chainLookEle < rider.ele - 10 && !validFoot()) {
    let far: Branch | null = {
      edgeId,
      dir: backDir,
      s: edge.length - s,
      d: 0,
      e: rider.ele,
      path: [],
      seen: new Set([`${edgeId}:${backDir}`]),
      own: true,
      seq: seq++,
    };
    while (far && edgesWalked < EDGE_BUDGET && stationsRead < STATION_BUDGET) {
      edgesWalked++;
      far = advance(far, ROAD_FOOT_FAR);
    }
  }
  // Second pass, only when the chain gave no climb: the other arms met on the
  // way are read, lowest first. A flat or gentle road gets a small budget
  // (nothing met there lies 8 m under the summit, so no foot behind can carry
  // a climb): the full budget opens as soon as a road dropping 8 m is read.
  const full = (): boolean => summit.ele - minEle >= 8;
  const edgeRoom = (): number => (full() ? EDGE_BUDGET : 40);
  const stationRoom = (): number => (full() ? STATION_BUDGET : 400);
  // The other arms are read as well: an arm read first on the chain (a flat
  // or rising one) must not hide a lower foot on the road the rider came
  // from. The arms are taken lowest first under the 2 % line to the summit,
  // the same scale as the foot: the lowest score wins.
  const score = (b: Branch): number => b.e + (ROAD_MIN_AVG / 100) * b.d;
  while (fringe.length > 0 && stationsRead < stationRoom() && edgesWalked < edgeRoom()) {
    let best = 0;
    for (let i = 1; i < fringe.length; i++) {
      const a = fringe[i];
      const b = fringe[best];
      const sa = score(a);
      const sb = score(b);
      const better =
        sa < sb - 1e-6 ||
        (Math.abs(sa - sb) <= 1e-6 &&
          (a.d < b.d - 1e-6 ||
            (Math.abs(a.d - b.d) <= 1e-6 && (a.own !== b.own ? a.own : a.seq < b.seq))));
      if (better) best = i;
    }
    const branch = fringe.splice(best, 1)[0];
    if (branch.d >= ROAD_FOOT_LOOK) continue;
    edgesWalked++;
    const next = advance(branch, ROAD_FOOT_LOOK);
    if (next) fringe.push(next);
  }
  if (footIndex < 0) return null;
  const foot = backward[footIndex];
  // No real summit, or the road was still climbing at the edge of the loaded
  // map when the walk ran out: part of the climb is outside the map. The panel
  // says so instead of showing a made-up summit or foot. A foot cut short
  // because the road behind was too flat is complete: the climb starts there.
  const partial = !summitFound || footIndex === backward.length - 1;
  const done = foot.d;
  const length = done + remaining;
  const gain = summit.ele - foot.ele;
  if (!isClimbSide(length, gain)) return null;
  if (gain * 100 < ROAD_MIN_AVG * length) return null;

  // Foot to summit: the way behind the rider in reverse, then the way ahead.
  const points: ElevationPoint[] = [];
  for (let i = footIndex; i >= 0; i--) {
    points.push({ d: done - backward[i].d, ele: backward[i].ele });
  }
  for (let i = 1; i <= top; i++) {
    points.push({ d: done + forward[i].d, ele: forward[i].ele });
  }
  if (points.length < 2) return null;

  const nextKm = nextGrade(points, done, length);

  // The road the climb mostly follows gives its name.
  const names = new Map<string, number>();
  const addName = (name: string, metres: number): void => {
    if (metres > 0) names.set(name, (names.get(name) ?? 0) + metres);
  };
  for (let i = footIndex; i > 0; i--) addName(backward[i].name, backward[i - 1].d - backward[i].d);
  for (let i = 0; i < top; i++) addName(forward[i].name, forward[i + 1].d - forward[i].d);
  let name = rider.name;
  let most = 0;
  for (const [candidate, metres] of names) {
    if (metres > most) {
      most = metres;
      name = candidate;
    }
  }
  // A climb that tops out at a known pass takes the pass's name: the panel
  // shows « Col du Tourmalet » rather than the road it runs on.
  if (!partial && cols.length > 0) {
    const topGeo = hf.geoAt(summit.x, summit.z);
    let best = Infinity;
    for (const col of cols) {
      for (const side of col.sides) {
        const pts = side.points;
        if (pts.length < 2 || !isColSide(side.length, side.gain)) continue;
        const end = pts[pts.length - 1];
        const gap = haversine(topGeo, end);
        if (gap > COL_SUMMIT_RADIUS) continue;
        const de = Math.abs(end.ele - summit.ele);
        if (de > COL_SUMMIT_ELE) continue;
        const cost = gap + de * 3;
        if (cost < best) {
          best = cost;
          name = col.name;
        }
      }
    }
  }

  return {
    key:
      `road:${foot.edgeId}@${Math.round(foot.x)},${Math.round(foot.z)}:` +
      `${summit.edgeId}@${Math.round(summit.x)},${Math.round(summit.z)}` +
      (partial ? ':p' : ''),
    name,
    length,
    done,
    remaining,
    gainLeft,
    avgLeft: (100 * gainLeft) / Math.max(1, remaining),
    nextKm,
    grade: gradeAhead(points, done, length),
    ele: rider.ele,
    profile: sampleProfile(points, length),
    partial,
    descent: false,
  };
}

/**
 * The descent that follows a climb, read from the road ahead when no named
 * col covers it: the highest point behind is the top just left, and the
 * lowest point ahead before the road rises again is the foot. Shown until
 * the foot, like the climb is shown until its summit.
 */
export function findRoadDescent(
  graph: RoadGraph,
  hf: HeightField,
  edgeId: number,
  dir: 1 | -1,
  s: number,
): ClimbState | null {
  const edge = graph.edge(edgeId);
  if (!edge || s < 0 || s > edge.length) return null;
  // Walk down ahead to the foot: the lowest point before the road rises
  // ROAD_FOOT_RISE above it, or before it stays flat for a long stretch.
  let lowest = Infinity;
  let lowestD = 0;
  const forward = walkRoad(graph, hf, edgeId, dir, s, ROAD_WALK, (samples) => {
    const last = samples[samples.length - 1];
    if (last.ele < lowest) {
      lowest = last.ele;
      lowestD = last.d;
    }
    if (last.ele - lowest >= ROAD_FOOT_RISE) return true;
    return last.d - lowestD >= ROAD_FLAT_LOOK;
  });
  if (forward.length < 2) return null;
  const rider = forward[0];
  // Foot: the lowest point ahead. When the road rises ROAD_FOOT_RISE above
  // it, or stays flat for 500 m, the descent is over.
  let footIndex = 0;
  let low = rider.ele;
  let footFound = false;
  for (let i = 1; i < forward.length; i++) {
    const p = forward[i];
    if (p.ele < low) {
      low = p.ele;
      footIndex = i;
    } else if (p.ele - low >= ROAD_FOOT_RISE) {
      footFound = true;
      break;
    } else if (p.d - forward[footIndex].d >= ROAD_FLAT_LOOK) {
      footFound = true;
      break;
    }
  }
  const foot = forward[footIndex];
  const remaining = foot.d;
  if (remaining < MIN_LEFT) return null;
  // A road that climbs above the rider before its foot is a climb ahead,
  // not a descent.
  let aheadMax = rider.ele;
  for (let i = 1; i <= footIndex; i++) {
    if (forward[i].ele > aheadMax) aheadMax = forward[i].ele;
  }
  if (aheadMax - rider.ele > ROAD_DESCENT_MAX_RISE) return null;
  // Summit left behind: the highest point before the road dropped again.
  let highest = -Infinity;
  let highestIndex = 0;
  let highestD = 0;
  const backward = walkRoad(
    graph,
    hf,
    edgeId,
    dir === 1 ? -1 : 1,
    edge.length - s,
    ROAD_WALK,
    (samples) => {
      const last = samples[samples.length - 1];
      if (last.ele > highest) {
        highest = last.ele;
        highestIndex = samples.length - 1;
        highestD = last.d;
      }
      if (highest - last.ele >= ROAD_SUMMIT_DROP) return true;
      return last.d - highestD >= ROAD_FLAT_LOOK;
    },
    true,
  );
  if (backward.length < 2) return null;
  const summit = backward[highestIndex];
  const done = summit.d;
  const length = done + remaining;
  const totalDrop = summit.ele - foot.ele;
  if (!isClimbSide(length, totalDrop)) return null;
  if (totalDrop * 100 < ROAD_MIN_AVG * length) return null;
  const partial = !footFound;
  // Summit to foot: the way behind the rider in reverse, then ahead.
  const points: ElevationPoint[] = [];
  for (let i = highestIndex; i >= 0; i--) {
    points.push({ d: done - backward[i].d, ele: backward[i].ele });
  }
  for (let i = 1; i <= footIndex; i++) {
    points.push({ d: done + forward[i].d, ele: forward[i].ele });
  }
  if (points.length < 2) return null;
  const gainLeft = Math.max(0, rider.ele - foot.ele);
  // The road the descent mostly follows gives its name.
  const names = new Map<string, number>();
  const addName = (name: string, metres: number): void => {
    if (metres > 0) names.set(name, (names.get(name) ?? 0) + metres);
  };
  for (let i = highestIndex; i > 0; i--) addName(backward[i].name, backward[i - 1].d - backward[i].d);
  for (let i = 0; i < footIndex; i++) addName(forward[i].name, forward[i + 1].d - forward[i].d);
  let name = rider.name;
  let most = 0;
  for (const [candidate, metres] of names) {
    if (metres > most) {
      most = metres;
      name = candidate;
    }
  }
  return {
    key:
      `road-d:${summit.edgeId}@${Math.round(summit.x)},${Math.round(summit.z)}:` +
      `${foot.edgeId}@${Math.round(foot.x)},${Math.round(foot.z)}` +
      (partial ? ':p' : ''),
    name,
    length,
    done,
    remaining,
    gainLeft,
    avgLeft: -(100 * gainLeft) / Math.max(1, remaining),
    nextKm: nextGrade(points, done, length),
    grade: gradeAhead(points, done, length),
    ele: rider.ele,
    profile: sampleProfile(points, length),
    partial,
    descent: true,
  };
}
