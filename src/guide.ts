// Route guidance for an imported GPX track: at every junction the ride takes
// the branch whose road stays closest to the track for the next few hundred
// metres, instead of asking the rider. Pure geometry, no Three.js.

import { GeoPoint, LocalProjection } from './geo';
import { DirectionOption, RoadGraph } from './graph';

export interface RoutePoint {
  x: number;
  z: number;
}

/** Road compared beyond each junction, in metres. */
export const ROUTE_LOOKAHEAD = 180;
/** Track kept as the target ahead of the rider, in metres. */
export const ROUTE_WINDOW = 400;
/** Beyond this distance the track is considered left behind, in metres. */
export const OFF_ROUTE = 40;
/** Closer than this to the last point, the route is over, in metres. */
export const ROUTE_END = 30;

const SAMPLE_STEP = 10;
const SEEK_AHEAD = 250;

export function routeToWorld(points: readonly GeoPoint[], proj: LocalProjection): RoutePoint[] {
  return points.map((point) => proj.toWorld(point.lon, point.lat));
}

/** Distance from (x, z) to the track between two point indices, in metres. */
export function distanceToRoute(
  route: readonly RoutePoint[],
  x: number,
  z: number,
  from = 0,
  to = route.length - 1,
): number {
  if (route.length === 0) return Infinity;
  if (route.length === 1) return Math.hypot(route[0].x - x, route[0].z - z);
  let best = Infinity;
  for (let i = Math.max(0, from); i < Math.min(to, route.length - 1); i++) {
    const a = route[i];
    const b = route[i + 1];
    const vx = b.x - a.x;
    const vz = b.z - a.z;
    const length2 = vx * vx + vz * vz;
    let t = length2 > 1e-9 ? ((x - a.x) * vx + (z - a.z) * vz) / length2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const distance = Math.hypot(x - (a.x + vx * t), z - (a.z + vz * t));
    if (distance < best) best = distance;
  }
  return best;
}

export class RouteGuide {
  readonly route: RoutePoint[];
  /** Index of the track point the rider is heading for. */
  cursor = 0;
  /** True while the rider is away from the track (left it and not back yet). */
  offRoute = false;

  constructor(route: RoutePoint[]) {
    this.route = route;
  }

  /** First position of the ride: nearest point on the whole track. */
  seek(x: number, z: number): void {
    let best = 0;
    let bestDistance = Infinity;
    for (let i = 0; i < this.route.length; i++) {
      const distance = Math.hypot(this.route[i].x - x, this.route[i].z - z);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    this.cursor = best;
  }

  /**
   * Move the cursor forward as the rider advances. Never jumps backwards, and
   * stays put when the rider is far from the track, so a wrong turn does not
   * throw the guidance to the end of the ride.
   *
   * The nearest point is looked for SEEK_AHEAD metres further along the track,
   * not over the whole remaining track: a leg that passes back near the rider
   * (hairpin, switchback) must not capture the cursor. A segment distance is
   * always smaller than the distance to its ends, so only point distances are
   * compared here: comparing them to the track distance kept the cursor frozen
   * at the start, and the junction choices read the track from there.
   */
  advance(x: number, z: number): void {
    let limit = this.cursor;
    let metres = 0;
    while (limit < this.route.length - 1 && metres < SEEK_AHEAD) {
      metres += Math.hypot(
        this.route[limit + 1].x - this.route[limit].x,
        this.route[limit + 1].z - this.route[limit].z,
      );
      limit++;
    }
    let best = this.cursor;
    let bestDistance = Math.hypot(this.route[this.cursor].x - x, this.route[this.cursor].z - z);
    for (let i = this.cursor + 1; i <= limit; i++) {
      const distance = Math.hypot(this.route[i].x - x, this.route[i].z - z);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    if (bestDistance <= OFF_ROUTE * 2) this.cursor = best;
  }

  /**
   * Watch the rider against the whole track, not only the window ahead: a
   * detour is noticed, and the guidance locks back on the track the moment he
   * returns to it — even behind the cursor, after a loop or a wrong turn.
   * Returns what just changed, or null when nothing did.
   */
  follow(x: number, z: number): 'left' | 'rejoined' | null {
    const distance = distanceToRoute(this.route, x, z);
    if (!this.offRoute) {
      if (distance > OFF_ROUTE) {
        this.offRoute = true;
        return 'left';
      }
      return null;
    }
    // Back on the track: re-anchor the cursor on the nearest point, wherever it
    // is, so the next junctions follow the imported route again.
    if (distance > OFF_ROUTE / 2) return null;
    this.offRoute = false;
    this.seek(x, z);
    this.advance(x, z);
    return 'rejoined';
  }

  /** Distance from the rider to the track, in metres. */
  distance(x: number, z: number): number {
    return distanceToRoute(this.route, x, z, this.cursor, this.windowEnd(this.cursor));
  }

  /** True when the rider has reached the end of the imported track. */
  finishedAt(x: number, z: number): boolean {
    const last = this.route[this.route.length - 1];
    return (
      this.cursor >= this.route.length - 3 &&
      Math.hypot(last.x - x, last.z - z) <= ROUTE_END
    );
  }

  /** Length left on the track from the cursor, in metres. */
  get remainingMetres(): number {
    let total = 0;
    for (let i = this.cursor; i < this.route.length - 1; i++) {
      total += Math.hypot(this.route[i + 1].x - this.route[i].x, this.route[i + 1].z - this.route[i].z);
    }
    return total;
  }

  /**
   * Index of the junction option that follows the track, or -1 when no branch
   * comes close enough (the rider has left the route).
   */
  choose(options: readonly DirectionOption[], graph: RoadGraph): number {
    if (this.route.length < 2 || options.length === 0) return -1;
    const to = this.windowEnd(this.cursor);
    // Compare the branches only over the part of the track that is still to
    // ride after the junction: past the finish, the right road kept straight
    // on would drift away from the track and lose to a wrong branch near the
    // junction (a finish 77 m after a junction, road continuing beyond).
    const startEdge = graph.edge(options[0].edgeId);
    const start = graph.pose(startEdge, 0, options[0].dir);
    const left = this.trackLeftFrom(start.x, start.z);
    let bestIndex = -1;
    let bestScore = Infinity;
    options.forEach((option, index) => {
      const edge = graph.edge(option.edgeId);
      const limit = Math.min(edge.length, ROUTE_LOOKAHEAD, Math.max(1, left));
      let total = 0;
      let samples = 0;
      for (let s = SAMPLE_STEP; s <= limit + 1e-6; s += SAMPLE_STEP) {
        const pose = graph.pose(edge, s, option.dir);
        total += distanceToRoute(this.route, pose.x, pose.z, this.cursor, to);
        samples++;
      }
      if (samples === 0) {
        const pose = graph.pose(edge, Math.min(edge.length, limit), option.dir);
        total += distanceToRoute(this.route, pose.x, pose.z, this.cursor, to);
        samples = 1;
      }
      const score = total / samples;
      if (score < bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    });
    return bestScore <= OFF_ROUTE ? bestIndex : -1;
  }

  /**
   * Length of track left from the track point nearest (x, z) in the guidance
   * window, in metres.
   */
  private trackLeftFrom(x: number, z: number): number {
    const first = Math.max(0, this.cursor);
    const last = Math.min(this.windowEnd(this.cursor), this.route.length - 1);
    if (first >= last) {
      const end = this.route[this.route.length - 1];
      return Math.hypot(end.x - x, end.z - z);
    }
    let bestDistance = Infinity;
    let bestSegment = first;
    let bestT = 0;
    for (let i = first; i < last; i++) {
      const a = this.route[i];
      const b = this.route[i + 1];
      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const length2 = vx * vx + vz * vz;
      let t = length2 > 1e-9 ? ((x - a.x) * vx + (z - a.z) * vz) / length2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const distance = Math.hypot(x - (a.x + vx * t), z - (a.z + vz * t));
      if (distance < bestDistance) {
        bestDistance = distance;
        bestSegment = i;
        bestT = t;
      }
    }
    const a = this.route[bestSegment];
    const b = this.route[bestSegment + 1];
    let metres = Math.hypot(b.x - a.x, b.z - a.z) * (1 - bestT);
    for (let i = bestSegment + 1; i < this.route.length - 1; i++) {
      metres += Math.hypot(
        this.route[i + 1].x - this.route[i].x,
        this.route[i + 1].z - this.route[i].z,
      );
    }
    return metres;
  }

  /** Track index reached after `ROUTE_WINDOW` metres, for the target window. */
  private windowEnd(from: number): number {
    let metres = 0;
    let index = Math.max(0, from);
    while (index < this.route.length - 1 && metres < ROUTE_WINDOW) {
      metres += Math.hypot(
        this.route[index + 1].x - this.route[index].x,
        this.route[index + 1].z - this.route[index].z,
      );
      index++;
    }
    return index;
  }
}
