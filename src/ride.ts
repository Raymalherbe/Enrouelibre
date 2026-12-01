// Ride controller: moves the rider along real road edges, detects junctions,
// offers the available directions (default: keep going straight) and blends the
// turn smoothly instead of teleporting onto the new road.

import { bearingXZ, clamp, dampAngle } from './geo';
import { DirectionOption, EdgePose, GraphEdge, RoadGraph } from './graph';
import { HeightField } from './height';
import { RidePhysics } from './physics';

export interface RidePose {
  x: number;
  z: number;
  bearing: number;
  altitude: number;
  grade: number;
  lean: number;
}

export interface RideListener {
  onIntersection(options: DirectionOption[], autoTakeIn: number): void;
  onIntersectionCleared(): void;
  onRoadChanged(name: string): void;
  onBoundaryReached?(): void;
}

interface Transition {
  fromX: number;
  fromZ: number;
  nodeX: number;
  nodeZ: number;
  fromBearing: number;
  t: number;
  duration: number;
}

const AUTO_CONTINUE_SECONDS = 3.2;

export class RideController {
  edge: GraphEdge;
  dir: 1 | -1 = 1;
  s = 0;
  bearing = 0;
  lean = 0;
  /** Options currently offered at a junction (empty when rolling). */
  options: DirectionOption[] = [];
  private transition: Transition | null = null;
  private countdown = 0;
  private lastX = 0;
  private lastZ = 0;
  private bearingRate = 0;
  private grade = 0;
  private altitude = 0;
  private boundaryHandler: (() => void) | null = null;

  constructor(
    private graph: RoadGraph,
    private hf: HeightField,
    private physics: RidePhysics,
    private listener: RideListener,
  ) {
    this.edge = graph.edges[0];
    this.startAt(this.edge.id, 0, 1);
  }

  startAt(edgeId: number, s: number, dir: 1 | -1): void {
    this.edge = this.graph.edge(edgeId);
    this.dir = dir;
    this.s = clamp(s, 0.5, Math.max(1, this.edge.length - 0.5));
    const pose = this.graph.pose(this.edge, this.s, this.dir);
    this.bearing = pose.bearing;
    this.lastX = pose.x;
    this.lastZ = pose.z;
    this.transition = null;
    this.clearOptions();
    this.listener.onRoadChanged(this.roadLabel);
  }

  setBoundaryHandler(fn: () => void): void {
    this.boundaryHandler = fn;
  }

  get roadLabel(): string {
    return this.edge.name;
  }

  get position(): { x: number; z: number } {
    return { x: this.lastX, z: this.lastZ };
  }

  get altitudeM(): number {
    return this.altitude;
  }

  /** Current junction options, or null when riding normally. */
  get awaitingChoice(): boolean {
    return this.options.length > 0;
  }

  /** Seconds left before "keep going straight" is taken automatically. */
  get countdownRemaining(): number {
    return this.countdown;
  }

  update(dt: number): RidePose {
    if (this.awaitingChoice) {
      this.countdown -= dt;
      if (this.countdown <= 0) {
        this.take(0);
      }
    } else if (this.physics.running) {
      this.s += this.physics.speed * dt;
      if (this.s >= this.edge.length) {
        this.arrive();
      }
    }

    const logical = this.graph.pose(this.edge, this.s, this.dir);
    const prevX = this.lastX;
    const prevZ = this.lastZ;

    let x = logical.x;
    let z = logical.z;

    if (this.transition) {
      const tr = this.transition;
      tr.t = Math.min(1, tr.t + dt / tr.duration);
      const u = easeInOut(tr.t);
      // Quadratic Bézier through the junction node: a real curved turn.
      const p0x = tr.fromX;
      const p0z = tr.fromZ;
      const p1x = tr.nodeX;
      const p1z = tr.nodeZ;
      const p2x = logical.x;
      const p2z = logical.z;
      x = (1 - u) * (1 - u) * p0x + 2 * (1 - u) * u * p1x + u * u * p2x;
      z = (1 - u) * (1 - u) * p0z + 2 * (1 - u) * u * p1z + u * u * p2z;
      if (tr.t >= 1) this.transition = null;
    }

    // The rider faces the direction it actually travels in. Steering the visual
    // heading towards the smoothed road tangent made the bike slide sideways
    // through sharp turns and junction arcs, where the two directions differ.
    const dx = x - prevX;
    const dz = z - prevZ;
    const prevBearing = this.bearing;
    if (Math.hypot(dx, dz) > 1e-4) {
      this.bearing = dampAngle(this.bearing, bearingXZ(dx, dz), 18, dt);
    }
    // Lean out of the heading change rate.
    this.bearingRate +=
      ((this.bearing - prevBearing) / Math.max(dt, 1e-3) - this.bearingRate) * Math.min(1, dt * 5);

    this.lastX = x;
    this.lastZ = z;

    const ground = this.hf.at(x, z);
    if (ground !== null) {
      this.altitude = ground;
      this.physics.addElevationDelta(
        Math.max(0, ground - (this.lastAlt ?? ground)),
      );
      this.lastAlt = ground;
    }
    this.grade = this.hf.slope(x, z, this.bearing);
    this.lean = clamp(this.bearingRate * this.physics.speed * 0.045, -0.42, 0.42);

    return {
      x,
      z,
      bearing: this.bearing,
      altitude: this.altitude,
      grade: this.grade,
      lean: this.lean,
    };
  }

  private lastAlt: number | null = null;

  /** Pick one of the offered directions. */
  take(index: number): void {
    const opt = this.options[index];
    if (!opt) {
      this.clearOptions();
      return;
    }
    const nodePose = this.graph.pose(this.edge, this.edge.length, this.dir);
    const fromX = this.lastX;
    const fromZ = this.lastZ;

    this.edge = this.graph.edge(opt.edgeId);
    this.dir = opt.dir;
    this.s = Math.min(1.5, this.edge.length * 0.1);

    // Slower through sharp turns.
    const sharp = Math.min(1, Math.abs(opt.delta) / 100);
    this.physics.speed *= 1 - 0.55 * sharp;

    this.transition = {
      fromX,
      fromZ,
      nodeX: nodePose.x,
      nodeZ: nodePose.z,
      fromBearing: this.bearing,
      t: 0,
      duration: 0.45 + 0.5 * sharp,
    };

    this.clearOptions();
    this.listener.onRoadChanged(this.roadLabel);
  }

  private arrive(): void {
    const node = this.dir === 1 ? this.edge.b : this.edge.a;
    const options = this.graph.optionsAt(node, this.edge.id, this.bearing);

    if (options.length === 0) {
      // Dead end: turn around on the same road.
      this.dir = this.dir === 1 ? -1 : 1;
      this.s = Math.max(0.5, this.edge.length - 0.5);
      this.bearing = this.graph.pose(this.edge, this.s, this.dir).bearing;
      return;
    }

    if (options.length === 1) {
      this.options = options;
      this.countdown = 0.05;
      this.s = this.edge.length;
      return;
    }

    this.s = this.edge.length;
    this.options = options;
    this.countdown = AUTO_CONTINUE_SECONDS;
    this.listener.onIntersection(options, AUTO_CONTINUE_SECONDS);
    this.speedDropForJunction();
    if (this.boundaryHandler) this.boundaryHandler();
  }

  private speedDropForJunction(): void {
    // Riders naturally ease off into a junction; keep it gentle.
    this.physics.speed *= 0.9;
  }

  private clearOptions(): void {
    if (this.options.length > 0) {
      this.options = [];
      this.listener.onIntersectionCleared();
    }
  }

  /** Direction hint for the HUD arrows: -1 left, 0 straight, +1 right. */
  static sideOf(option: DirectionOption): 'left' | 'straight' | 'right' | 'uturn' {
    const d = option.delta;
    if (Math.abs(d) < 30) return 'straight';
    if (Math.abs(d) > 150) return 'uturn';
    return d < 0 ? 'left' : 'right';
  }

  /** Full 3D pose including ground height, for the camera and cyclist. */
  get pose(): RidePose {
    return {
      x: this.lastX,
      z: this.lastZ,
      bearing: this.bearing,
      altitude: this.altitude,
      grade: this.grade,
      lean: this.lean,
    };
  }

  static poseOfEdge(graph: RoadGraph, edge: GraphEdge, s: number, dir: 1 | -1): EdgePose {
    return graph.pose(edge, s, dir);
  }
}

function easeInOut(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
}
