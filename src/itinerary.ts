// Road itinerary to a chosen destination: shortest path on the loaded road
// graph, respecting OSM one-way tags, turned into the polyline the existing
// RouteGuide follows. Pure geometry, no Three.js.

import { WorldPoint } from './geo';
import { GraphEdge, RoadGraph } from './graph';
import { RoutePoint } from './guide';

/** A road within this distance of the destination is that destination's road. */
export const DESTINATION_SNAP = 120;
/** Radius around the end of the itinerary where the destination is reached. */
export const DESTINATION_ARRIVAL = 25;
/** Smaller pieces are merged, to keep the polyline free of doubled points. */
const MIN_STEP = 0.05;

/** Where the rider stands, with the same edge/s/dir meaning as RideController. */
export interface RouteOrigin {
  edgeId: number;
  /** Metres from the edge end the rider travels from. */
  s: number;
  dir: 1 | -1;
}

/** An itinerary on the loaded graph, in world coordinates. */
export interface RoutePlan {
  /** Polyline from the rider to the target, in travel order. */
  points: RoutePoint[];
  /** Length of that polyline, in metres. */
  length: number;
  /** True when the target is the destination; false at the loaded frontier. */
  reached: boolean;
}

export interface PlanOptions {
  /**
   * True when the destination lies inside the loaded area. Its nearest road is
   * then the destination's road, however far the chosen point sits from it
   * (summit, field). Outside, only a road within DESTINATION_SNAP metres
   * counts as reaching the destination: further away the route stops at the
   * loaded frontier closest to it, and is replanned when new tiles arrive.
   */
  destinationInArea?: boolean;
}

/** An edge may be ridden in `dir` when its one-way tag allows it. */
export function canTravel(edge: GraphEdge, dir: 1 | -1): boolean {
  return edge.oneway === 0 || edge.oneway === dir;
}

/** Binary min-heap of (cost, node), enough for the graph sizes of a ride. */
class MinHeap {
  private costs: number[] = [];
  private nodes: number[] = [];

  get size(): number {
    return this.costs.length;
  }

  push(cost: number, node: number): void {
    const costs = this.costs;
    const nodes = this.nodes;
    let i = costs.length;
    costs.push(cost);
    nodes.push(node);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (costs[parent] <= costs[i]) break;
      [costs[parent], costs[i]] = [costs[i], costs[parent]];
      [nodes[parent], nodes[i]] = [nodes[i], nodes[parent]];
      i = parent;
    }
  }

  pop(): [number, number] | null {
    const costs = this.costs;
    const nodes = this.nodes;
    if (costs.length === 0) return null;
    const topCost = costs[0];
    const topNode = nodes[0];
    const lastCost = costs.pop()!;
    const lastNode = nodes.pop()!;
    if (costs.length > 0) {
      costs[0] = lastCost;
      nodes[0] = lastNode;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < costs.length && costs[left] < costs[smallest]) smallest = left;
        if (right < costs.length && costs[right] < costs[smallest]) smallest = right;
        if (smallest === i) break;
        [costs[i], costs[smallest]] = [costs[smallest], costs[i]];
        [nodes[i], nodes[smallest]] = [nodes[smallest], nodes[i]];
        i = smallest;
      }
    }
    return [topCost, topNode];
  }
}

interface Step {
  edge: GraphEdge;
  dir: 1 | -1;
}

/** Shape of a route after the origin edge: graph steps, then a partial edge. */
interface Shape {
  /** True when the route simply follows the origin edge ahead, without a node. */
  direct: boolean;
  steps: Step[];
  finalEdge: GraphEdge | null;
  finalFromS: number;
  finalToS: number;
}

/** Point on an edge at arc length `sFromA` measured from its a end. */
function edgePointAt(edge: GraphEdge, sFromA: number): RoutePoint {
  const target = Math.max(0, Math.min(edge.length, sFromA));
  const pts = edge.pts;
  let i = 0;
  while (i < pts.length - 2 && edge.cum[i + 1] < target) i++;
  const t0 = edge.cum[i];
  const t1 = edge.cum[i + 1];
  const f = t1 > t0 ? (target - t0) / (t1 - t0) : 0;
  return {
    x: pts[i].x + (pts[i + 1].x - pts[i].x) * f,
    z: pts[i].z + (pts[i + 1].z - pts[i].z) * f,
  };
}

interface EdgeSnap {
  /** Arc length from the a end, in metres. */
  s: number;
  x: number;
  z: number;
  dist: number;
}

/** Closest point of one edge to a world position. */
function snapEdge(edge: GraphEdge, target: WorldPoint): EdgeSnap {
  const pts = edge.pts;
  let best: EdgeSnap = { s: 0, x: pts[0].x, z: pts[0].z, dist: Infinity };
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const vx = p1.x - p0.x;
    const vz = p1.z - p0.z;
    const len2 = vx * vx + vz * vz;
    if (len2 < 1e-9) continue;
    let t = ((target.x - p0.x) * vx + (target.z - p0.z) * vz) / len2;
    t = Math.max(0, Math.min(1, t));
    const x = p0.x + vx * t;
    const z = p0.z + vz * t;
    const dist = Math.hypot(target.x - x, target.z - z);
    if (dist < best.dist) {
      best = { s: edge.cum[i] + Math.sqrt(len2) * t, x, z, dist };
    }
  }
  return best;
}

function pushPoint(points: RoutePoint[], x: number, z: number): void {
  const last = points[points.length - 1];
  if (last && Math.hypot(last.x - x, last.z - z) < MIN_STEP) return;
  points.push({ x, z });
}

/**
 * Append the road between two arc lengths, from `fromS` to `toS` (either way),
 * to a polyline that already starts at `fromS`. The intermediate OSM vertices
 * are kept so the route follows the bends.
 */
function appendLeg(points: RoutePoint[], edge: GraphEdge, fromS: number, toS: number): void {
  const from = Math.max(0, Math.min(edge.length, fromS));
  const to = Math.max(0, Math.min(edge.length, toS));
  if (Math.abs(to - from) > 1e-9) {
    const pts = edge.pts;
    const cum = edge.cum;
    if (to > from) {
      for (let i = 1; i < pts.length - 1; i++) {
        if (cum[i] > from + 1e-9 && cum[i] < to - 1e-9) pushPoint(points, pts[i].x, pts[i].z);
      }
    } else {
      for (let i = pts.length - 2; i >= 1; i--) {
        if (cum[i] < from - 1e-9 && cum[i] > to + 1e-9) pushPoint(points, pts[i].x, pts[i].z);
      }
    }
  }
  const end = edgePointAt(edge, to);
  pushPoint(points, end.x, end.z);
}

function polylineLength(points: readonly RoutePoint[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z);
  }
  return total;
}

/** Edges walked from `startNode` to `node`, in travel order. */
function pathTo(
  graph: RoadGraph,
  startNode: number,
  node: number,
  prevNode: Int32Array,
  prevEdge: Int32Array,
): Step[] | null {
  const steps: Step[] = [];
  let cur = node;
  while (cur !== startNode) {
    const edgeId = prevEdge[cur];
    const from = prevNode[cur];
    if (edgeId < 0 || from < 0 || steps.length > graph.nodes.length) return null;
    const edge = graph.edges[edgeId];
    steps.push({ edge, dir: edge.a === from ? 1 : -1 });
    cur = from;
  }
  steps.reverse();
  return steps;
}

function buildPoints(
  originPose: { x: number; z: number },
  originEdge: GraphEdge,
  sFromA: number,
  dir: 1 | -1,
  shape: Shape,
): RoutePoint[] {
  const points: RoutePoint[] = [{ x: originPose.x, z: originPose.z }];
  if (shape.direct) {
    appendLeg(points, originEdge, sFromA, shape.finalToS);
    return points;
  }
  appendLeg(points, originEdge, sFromA, dir === 1 ? originEdge.length : 0);
  for (const step of shape.steps) {
    const length = step.edge.length;
    appendLeg(points, step.edge, step.dir === 1 ? 0 : length, step.dir === 1 ? length : 0);
  }
  if (shape.finalEdge) appendLeg(points, shape.finalEdge, shape.finalFromS, shape.finalToS);
  return points;
}

/**
 * Shortest itinerary from where the rider stands to `destination`, on the road
 * graph currently loaded.
 *
 * The rider first reaches the node ahead on its edge; the origin edge is never
 * taken backwards (a U-turn is not offered at a junction). The destination is
 * snapped on its nearest road. When that road is not loaded yet, or lies
 * further than DESTINATION_SNAP from the chosen point, the route stops at the
 * reachable point closest to the destination (`reached: false`): the ride loop
 * replans as tiles extend the graph, so a far destination is approached step
 * by step. One-way tags are respected while planning; a road with no path
 * toward the destination still yields the frontier plan.
 */
export function planRoute(
  graph: RoadGraph,
  origin: RouteOrigin,
  destination: WorldPoint,
  options: PlanOptions = {},
): RoutePlan | null {
  const originEdge = graph.edges[origin.edgeId];
  if (!originEdge) return null;
  const dir = origin.dir;
  const originLength = originEdge.length;
  const originS = Math.max(0, Math.min(originLength, origin.s));
  const sFromA = dir === 1 ? originS : originLength - originS;
  const originPose = graph.pose(originEdge, originS, dir);
  const startNode = dir === 1 ? originEdge.b : originEdge.a;
  const remaining = originLength - originS;

  // Dijkstra from the node ahead. The origin edge is left out: at this junction
  // the rider arrives by it, so turning straight back on it is not an option.
  const nodeCount = graph.nodes.length;
  const dist = new Float64Array(nodeCount).fill(Infinity);
  const prevNode = new Int32Array(nodeCount).fill(-1);
  const prevEdge = new Int32Array(nodeCount).fill(-1);
  dist[startNode] = remaining;
  const heap = new MinHeap();
  heap.push(remaining, startNode);
  while (heap.size > 0) {
    const top = heap.pop()!;
    const cost = top[0];
    const u = top[1];
    if (cost > dist[u]) continue;
    for (const edgeId of graph.nodes[u].edges) {
      if (edgeId === originEdge.id) continue;
      const edge = graph.edges[edgeId];
      const forward = edge.a === u;
      const stepDir: 1 | -1 = forward ? 1 : -1;
      if (!canTravel(edge, stepDir)) continue;
      const v = forward ? edge.b : edge.a;
      const next = cost + edge.length;
      if (next < dist[v]) {
        dist[v] = next;
        prevNode[v] = u;
        prevEdge[v] = edgeId;
        heap.push(next, v);
      }
    }
  }

  // 1. Destination reached: its nearest road is loaded and can be approached,
  // or the chosen point lies inside the loaded area and snaps to that road.
  let reachedPlan: { cost: number; shape: Shape } | null = null;
  const offerReached = (cost: number, shape: Shape): void => {
    if (!reachedPlan || cost < reachedPlan.cost) reachedPlan = { cost, shape };
  };
  const near = graph.nearest(destination);
  if (near && (options.destinationInArea === true || near.dist <= DESTINATION_SNAP)) {
    const edge = graph.edges[near.edgeId];
    const targetS = near.s;
    if (edge.id === originEdge.id) {
      // The destination is on the road being ridden: straight ahead without a
      // junction, or coming back to the other end through the network.
      const ahead = dir === 1 ? targetS >= sFromA - 1e-6 : targetS <= sFromA + 1e-6;
      if (ahead) {
        offerReached(Math.abs(targetS - sFromA), {
          direct: true,
          steps: [],
          finalEdge: originEdge,
          finalFromS: sFromA,
          finalToS: targetS,
        });
      }
      const farNode = dir === 1 ? originEdge.a : originEdge.b;
      const farS = dir === 1 ? 0 : originLength;
      const legDir: 1 | -1 = dir === 1 ? 1 : -1;
      if (
        dist[farNode] < Infinity &&
        (Math.abs(targetS - farS) < 1e-6 || canTravel(originEdge, legDir))
      ) {
        const steps = pathTo(graph, startNode, farNode, prevNode, prevEdge);
        if (steps) {
          offerReached(dist[farNode] + Math.abs(targetS - farS), {
            direct: false,
            steps,
            finalEdge: originEdge,
            finalFromS: farS,
            finalToS: targetS,
          });
        }
      }
    } else {
      // Arrive by the a end, then ride a -> target along the destination road.
      if (dist[edge.a] < Infinity && (targetS <= 1e-6 || canTravel(edge, 1))) {
        const steps = pathTo(graph, startNode, edge.a, prevNode, prevEdge);
        if (steps) {
          offerReached(dist[edge.a] + targetS, {
            direct: false,
            steps,
            finalEdge: edge,
            finalFromS: 0,
            finalToS: targetS,
          });
        }
      }
      // Or arrive by the b end, then ride b -> target.
      const back = edge.length - targetS;
      if (dist[edge.b] < Infinity && (back <= 1e-6 || canTravel(edge, -1))) {
        const steps = pathTo(graph, startNode, edge.b, prevNode, prevEdge);
        if (steps) {
          offerReached(dist[edge.b] + back, {
            direct: false,
            steps,
            finalEdge: edge,
            finalFromS: edge.length,
            finalToS: targetS,
          });
        }
      }
    }
  }

  if (reachedPlan) {
    const plan: { cost: number; shape: Shape } = reachedPlan;
    const points = buildPoints(originPose, originEdge, sFromA, dir, plan.shape);
    return { points, length: polylineLength(points), reached: true };
  }

  // 2. Outside the loaded network: reach the closest point to the destination
  // among all road points the rider can get to, then let new tiles extend it.
  let frontier: { cost: number; away: number; shape: Shape } | null = null;
  const offerFrontier = (cost: number, shape: Shape, x: number, z: number): void => {
    const away = Math.hypot(x - destination.x, z - destination.z);
    if (
      !frontier ||
      away < frontier.away - 1e-6 ||
      (Math.abs(away - frontier.away) <= 1e-6 && cost < frontier.cost)
    ) {
      frontier = { cost, away, shape };
    }
  };
  for (const edge of graph.edges) {
    const snap = snapEdge(edge, destination);
    if (dist[edge.a] < Infinity && (snap.s <= 1e-6 || canTravel(edge, 1))) {
      const blocked = edge.id === originEdge.id && edge.a === startNode;
      if (!blocked) {
        const steps = pathTo(graph, startNode, edge.a, prevNode, prevEdge);
        if (steps) {
          offerFrontier(
            dist[edge.a] + snap.s,
            { direct: false, steps, finalEdge: edge, finalFromS: 0, finalToS: snap.s },
            snap.x,
            snap.z,
          );
        }
      }
    }
    const back = edge.length - snap.s;
    if (dist[edge.b] < Infinity && (back <= 1e-6 || canTravel(edge, -1))) {
      const blocked = edge.id === originEdge.id && edge.b === startNode;
      if (!blocked) {
        const steps = pathTo(graph, startNode, edge.b, prevNode, prevEdge);
        if (steps) {
          offerFrontier(
            dist[edge.b] + back,
            { direct: false, steps, finalEdge: edge, finalFromS: edge.length, finalToS: snap.s },
            snap.x,
            snap.z,
          );
        }
      }
    }
    if (edge.id === originEdge.id) {
      const ahead = dir === 1 ? snap.s >= sFromA - 1e-6 : snap.s <= sFromA + 1e-6;
      if (ahead) {
        offerFrontier(
          Math.abs(snap.s - sFromA),
          { direct: true, steps: [], finalEdge: edge, finalFromS: sFromA, finalToS: snap.s },
          snap.x,
          snap.z,
        );
      }
    }
  }

  if (frontier) {
    const plan: { cost: number; away: number; shape: Shape } = frontier;
    const points = buildPoints(originPose, originEdge, sFromA, dir, plan.shape);
    return { points, length: polylineLength(points), reached: false };
  }
  return null;
}
