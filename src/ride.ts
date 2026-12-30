// Ride controller: moves the rider along real road edges, detects junctions,
// offers the available directions (default: keep going straight) and blends the
// turn smoothly instead of teleporting onto the new road.

import { angleDiffDeg, bearingXZ, clamp, damp, dampAngle, normDeg } from './geo';
import { DirectionOption, EdgePose, GraphEdge, RoadGraph } from './graph';
import { HeightField } from './height';
import { RidePhysics } from './physics';
import { SlopeTrail } from './slope';

export interface RidePose {
  x: number;
  z: number;
  bearing: number;
  altitude: number;
  grade: number;
  lean: number;
  /** Power being produced, in W: the rider stands up for the hard efforts. */
  power: number;
  /** Cadence of the cranks, in rpm: from the hardware when it reports one. */
  cadence: number;
  /** Cranks not turning: the bike freewheels and the legs stand still. */
  coasting: boolean;
}

export interface RideListener {
  onIntersection(options: DirectionOption[], autoTakeIn: number): void;
  /** A junction that offers a choice is ahead: the 3D direction signs go up. */
  onJunctionAhead?(options: DirectionOption[]): void;
  onIntersectionCleared(): void;
  onRoadChanged(name: string): void;
  onBoundaryReached?(): void;
}

/**
 * A junction sweep: a cubic curve that leaves along the old road and arrives
 * along the new one, sampled and followed by arc length so the bike keeps its
 * ground speed through the corner instead of speeding up or stopping mid-turn.
 */
interface Transition {
  xs: number[];
  zs: number[];
  /** Cumulative length along the curve at each sample, in metres. */
  lens: number[];
  total: number;
  /** Metres already ridden along the curve. */
  moved: number;
  /** Position reached on the new edge once the sweep is over. */
  sEnd: number;
}

/** Samples of the cubic sweep: enough for a smooth arc-length lookup. */
const SWEEP_SAMPLES = 32;

function buildSweep(
  fromX: number,
  fromZ: number,
  c0x: number,
  c0z: number,
  c1x: number,
  c1z: number,
  toX: number,
  toZ: number,
  sEnd: number,
): Transition {
  const xs: number[] = [];
  const zs: number[] = [];
  const lens: number[] = [0];
  for (let i = 0; i <= SWEEP_SAMPLES; i++) {
    const u = i / SWEEP_SAMPLES;
    const w = 1 - u;
    const b0 = w * w * w;
    const b1 = 3 * w * w * u;
    const b2 = 3 * w * u * u;
    const b3 = u * u * u;
    xs.push(b0 * fromX + b1 * c0x + b2 * c1x + b3 * toX);
    zs.push(b0 * fromZ + b1 * c0z + b2 * c1z + b3 * toZ);
    if (i > 0) {
      lens.push(lens[i - 1] + Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]));
    }
  }
  return { xs, zs, lens, total: lens[lens.length - 1], moved: 0, sEnd };
}

const AUTO_CONTINUE_SECONDS = 2;

/**
 * A U-turn: how long it takes, the pace it is ridden at and how far the bike
 * swings across the road (capped on narrow ways so it stays on the blacktop).
 */
const UTURN_SECONDS = 1.8;
const UTURN_SPEED = 2.2; // m/s ≈ 8 km/h
const UTURN_SWING = 2.2; // m

/**
 * How fast the rider's height absorbs what the road adds to the measured grade,
 * per second. A wheel does not drop down every seam between road segments: the
 * small steps the DEM and the shelves leave are spread into a gentle ramp
 * instead of shaking the bike on a descent.
 */
const ALTITUDE_SMOOTHING = 6; // 1/s

/**
 * Junction behaviour: the rider eases off and crosses the junction at walking
 * pace while the direction choices are shown. It never comes to a standstill.
 * Only the distance covered slows down: the telemetry keeps the simulated
 * speed (power / target speed / home trainer), never the junction crawl.
 */
const JUNCTION_WALK_SPEED = 1.7; // m/s ≈ 6 km/h, travel only
/**
 * The 3D direction signs are raised this far before a junction that offers a
 * choice, so they are read while approaching instead of right at the corner.
 */
const JUNCTION_SIGN_DISTANCE = 45; // m
/** Braking starts this far before a junction that offers a choice. */
const JUNCTION_APPROACH = 30; // m
/** Walking pace is reached here, before the choice window opens. */
const JUNCTION_APPROACH_END = 9; // m
/** The choice window opens this early: it is exactly the walking-pace roll-through. */
const JUNCTION_WINDOW = JUNCTION_WALK_SPEED * AUTO_CONTINUE_SECONDS; // ≈ 3.4 m
/**
 * Guided ride (imported GPX track or destination itinerary): the junction is
 * taken along the route, so the bike only eases off there instead of crawling
 * at walking pace. It keeps this share of its cruise speed at the junction.
 */
const GUIDED_JUNCTION_FACTOR = 0.9;
/** How fast the guided ease-off settles, before and after the junction. */
const GUIDED_EASE_RATE = 3.5; // 1/s
/** A guided ride only eases off this close to the junction. */
const GUIDED_APPROACH = 14; // m
/**
 * A guided ride picks its road this early: the bike then turns in over the
 * whole approach instead of snapping round the corner right at the junction.
 */
const GUIDED_OPEN_DISTANCE = 12; // m

/**
 * Lean: a bicycle banks by atan(v·ω/g), so a gentle bend leans a few degrees
 * and only a fast, tight turn reaches the stop. Measuring the heading rate on
 * its own and multiplying it by the speed (the old model) put the bike on its
 * 24° stop for the smallest wrinkle of the centreline.
 */
const GRAVITY = 9.81; // m/s²
/** A heading change slower than this does not bank the bike: ≈ 1,2°/s. */
const LEAN_DEADBAND = 0.02; // rad/s
/** Hard limit on the visual lean: 23°, a fast bend, never a fall. */
const MAX_LEAN = 0.4; // rad
/** The bank's heading follows the road this fast; slower than the visible one,
 *  which steps with every polyline vertex. */
const LEAN_HEADING_RATE = 3.5; // 1/s
/** The measured yaw rate is filtered again before it becomes a bank. */
const LEAN_YAW_RATE = 6; // 1/s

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
  /** Heading used only to measure the lean, smoother than the visible one. */
  private leanBearing = 0;
  /** Filtered yaw rate, rad/s, positive to the right. */
  private leanRate = 0;
  private grade = 0;
  private altitude = 0;
  /** Height carried from the grade, the correction being absorbed, and the
   * distance of the last sample. Kept apart so the correction is never added
   * to itself from one frame to the next. */
  private altBase = 0;
  private altResidual = 0;
  private altDistance = 0;
  private altReady = false;
  /** Metres ridden since the start, and the heights collected on the way. */
  private travelled = 0;
  private slope = new SlopeTrail();
  private boundaryHandler: (() => void) | null = null;
  /** Options of the junction being approached (null when none offers a choice). */
  private junctionOptions: DirectionOption[] | null = null;
  /** The junction ahead has already been read on this edge (signs raised). */
  private junctionScanned = false;
  /**
   * Direction picked by tapping its floating panel before the choice window
   * opened: the junction is taken that way as soon as it is reached.
   */
  private requested: number | null = null;
  /** Travel speed used before easing off for a junction. */
  private cruiseSpeed = 0;
  /**
   * Ground speed of the bike, independent from `physics.speed`: junctions and
   * sharp turns slow the ride down, but the HUD keeps the simulation.
   */
  private travelSpeed = 0;
  /** Recovers to 1 after a sharp turn. */
  private turnFactor = 1;
  /** Direction locked with the HUD arrows: followed at every junction. */
  private autoSide: 'left' | 'straight' | 'right' | null = null;
  /** True while a route guides the ride: junctions are taken with a light ease-off. */
  private guided = false;
  /** Smooth share of the speed kept around a guided junction (1 = full speed). */
  private guidedEase = 1;
  /**
   * A U-turn in progress: the bike swings left across the road and turns
   * through 180°, then heads back down the way it came. The heading is driven
   * from the start tangent, so the arc ends facing exactly back along the road
   * instead of into the bank.
   */
  private uturn: {
    t: number;
    fromBearing: number;
    leftX: number;
    leftZ: number;
    swing: number;
  } | null = null;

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
    this.leanBearing = this.bearing;
    this.leanRate = 0;
    this.lean = 0;
    this.lastX = pose.x;
    this.lastZ = pose.z;
    this.transition = null;
    this.junctionOptions = null;
    this.junctionScanned = false;
    this.requested = null;
    this.turnFactor = 1;
    this.guidedEase = 1;
    this.travelSpeed = this.physics.speed;
    this.cruiseSpeed = this.physics.speed;
    this.travelled = 0;
    this.uturn = null;
    this.slope.clear();
    this.altReady = false;
    // A new start is a new altitude: keeping the last one credited the whole
    // difference to the ascent as soon as the ride resumed.
    this.lastAlt = null;
    this.clearOptions();
    this.listener.onRoadChanged(this.roadLabel);
  }

  setBoundaryHandler(fn: () => void): void {
    this.boundaryHandler = fn;
  }

  /**
   * Follow the rebuilt graph without restarting the ride: the bike stays on
   * the same road at the same place, only its edge reference is refreshed.
   */
  retarget(edgeId: number, s: number, dir: 1 | -1): void {
    this.edge = this.graph.edge(edgeId);
    this.dir = dir;
    this.s = clamp(s, 0.5, Math.max(1, this.edge.length - 0.5));
    this.transition = null;
    this.junctionOptions = null;
    this.junctionScanned = false;
    this.requested = null;
  }

  /**
   * Turn round and ride back the way the rider came. The slope window counted
   * the road the other way round, so it starts again: the HUD then reads the
   * same gradient with the opposite sign, measured in the new direction.
   */
  uTurn(): boolean {
    if (this.uturn || this.transition || this.edge.length < 2) return false;
    const rad = (this.bearing * Math.PI) / 180;
    this.uturn = {
      t: 0,
      fromBearing: this.bearing,
      leftX: -Math.cos(rad),
      leftZ: -Math.sin(rad),
      swing: Math.min(UTURN_SWING, Math.max(0.8, this.edge.width * 0.4)),
    };
    // The same point on the road, now travelled from the other end of the edge.
    this.s = Math.min(this.edge.length, Math.max(0, this.edge.length - this.s));
    this.dir = this.dir === 1 ? -1 : 1;
    this.slope.clear();
    this.lastAlt = null;
    this.leanBearing = this.bearing;
    this.leanRate = 0;
    this.turnFactor = Math.min(this.turnFactor, 0.3);
    this.travelSpeed = Math.min(this.travelSpeed, UTURN_SPEED);
    this.clearOptions();
    this.junctionOptions = null;
    this.junctionScanned = false;
    this.requested = null;
    this.countdown = 0;
    return true;
  }

  /**
   * Gradient of the road under the wheels, taken along the edge and projected
   * on the heading. Used while turning round: the height field just across the
   * road is the bank or the wall beside it, not the slope the bike rides.
   */
  private roadGradeAlong(): number {
    const d = 8;
    const a = this.graph.pose(this.edge, Math.max(0, this.s - d), this.dir);
    const b = this.graph.pose(this.edge, Math.min(this.edge.length, this.s + d), this.dir);
    const run = Math.hypot(b.x - a.x, b.z - a.z);
    const aAlt = this.hf.at(a.x, a.z, this.edge.id);
    const bAlt = this.hf.at(b.x, b.z, this.edge.id);
    if (run < 0.5 || aAlt === null || bAlt === null) return this.grade;
    const along = ((bAlt - aAlt) / run) * 100;
    const cos = Math.cos(
      (angleDiffDeg(this.bearing, bearingXZ(b.x - a.x, b.z - a.z)) * Math.PI) / 180,
    );
    return along * cos;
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

  /**
   * Directions standing on the road right now: the ones of the junction being
   * approached, or of the open choice window.
   */
  get offeredOptions(): DirectionOption[] {
    return this.options.length > 0 ? this.options : (this.junctionOptions ?? []);
  }

  /**
   * A floating direction panel has been tapped. Inside the choice window the
   * direction is taken at once; before it, the choice is remembered and applied
   * when the junction is reached, so the bike never jumps across the approach.
   */
  requestChoice(index: number): boolean {
    const offered = this.awaitingChoice ? this.options : this.junctionOptions;
    if (!offered || !offered[index]) return false;
    if (this.awaitingChoice) {
      this.take(index);
      return true;
    }
    this.requested = index;
    return true;
  }

  update(dt: number): RidePose {
    if (this.physics.running) {
      this.turnFactor = Math.min(1, this.turnFactor + dt * 0.8);
      this.travelSpeed = this.physics.speed * this.turnFactor;
      if (this.uturn) {
        // A U-turn is ridden at walking pace; the junction logic waits for it.
        this.travelSpeed = Math.min(this.travelSpeed, UTURN_SPEED);
      } else {
        this.prepareJunction();
      }
      // Guided rides ease off smoothly before a junction and pick up smoothly
      // after it, instead of jumping between two speeds.
      this.updateGuidedEase(dt);
      this.travelSpeed *= this.guidedEase;
      // The edge progress waits while a sweep runs: the bike is on the curve
      // between the two roads and lands on the new edge at its end.
      if (!this.transition) {
        this.s = Math.min(this.edge.length, this.s + this.travelSpeed * dt);
        if (this.s >= this.edge.length && !this.awaitingChoice && !this.uturn) {
          this.arrive();
        }
      }
    } else {
      this.travelSpeed = 0;
    }

    if (this.awaitingChoice) {
      this.countdown -= dt;
      if (this.countdown <= 0) {
        this.take(0);
      }
    }

    const logical = this.graph.pose(this.edge, this.s, this.dir);
    const prevX = this.lastX;
    const prevZ = this.lastZ;

    let x = logical.x;
    let z = logical.z;

    if (this.transition) {
      const tr = this.transition;
      // Follow the curve by arc length at the ground speed: no jump, no
      // speeding up mid-corner, whatever the shape of the turn. The old
      // moving target mixed the two roads' speeds and shot forward at the
      // apex; the eased curve stalled instead.
      tr.moved += this.travelSpeed * dt;
      if (tr.moved >= tr.total) {
        // Carry the leftover of this frame onto the new road so the step
        // across the landing frame stays as long as any other.
        this.s = Math.min(this.edge.length, tr.sEnd + (tr.moved - tr.total));
        const landed = this.graph.pose(this.edge, this.s, this.dir);
        x = landed.x;
        z = landed.z;
        this.transition = null;
      } else {
        let lo = 0;
        let hi = tr.lens.length - 1;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (tr.lens[mid] <= tr.moved) lo = mid;
          else hi = mid;
        }
        const span = tr.lens[hi] - tr.lens[lo];
        const f = span > 1e-9 ? (tr.moved - tr.lens[lo]) / span : 0;
        x = tr.xs[lo] + (tr.xs[hi] - tr.xs[lo]) * f;
        z = tr.zs[lo] + (tr.zs[hi] - tr.zs[lo]) * f;
      }
    }

    // The rider faces the direction it actually travels in. Steering the visual
    // heading towards the smoothed road tangent made the bike slide sideways
    // through sharp turns and junction arcs, where the two directions differ.
    let turning = 0;
    if (this.uturn) {
      this.uturn.t += dt;
      turning = clamp(this.uturn.t / UTURN_SECONDS, 0, 1);
      const eased = easeInOut(turning);
      // Turned by hand, not by the position delta: the bike sweeps a half
      // circle and ends heading exactly back down the road it came up.
      this.bearing = normDeg(this.uturn.fromBearing - 180 * eased);
      // Swing before measuring the step: the arc is part of the distance
      // ridden, and counting it twice per frame inflated the slope window.
      const off = Math.sin(Math.PI * eased) * this.uturn.swing;
      x += this.uturn.leftX * off;
      z += this.uturn.leftZ * off;
      if (turning >= 1) {
        this.uturn = null;
        // Pick the speed up again instead of jumping back to cruise.
        this.turnFactor = Math.min(this.turnFactor, 0.45);
      }
    }

    const dx = x - prevX;
    const dz = z - prevZ;
    if (!this.uturn && Math.hypot(dx, dz) > 1e-4) {
      this.bearing = dampAngle(this.bearing, bearingXZ(dx, dz), 18, dt);
    }
    // The bank reads its own heading, much slower than the visible one: the
    // visible heading follows the centreline point by point, and its rate
    // spikes on the smallest lateral offset. Filtered twice, a wrinkle of the
    // road never reaches the bike as a lean.
    const prevLean = this.leanBearing;
    this.leanBearing = dampAngle(this.leanBearing, this.bearing, LEAN_HEADING_RATE, dt);
    const yaw =
      (angleDiffDeg(this.leanBearing, prevLean) * Math.PI) / (180 * Math.max(dt, 1e-3));
    this.leanRate = damp(this.leanRate, yaw, LEAN_YAW_RATE, dt);

    this.lastX = x;
    this.lastZ = z;
    this.travelled += Math.hypot(dx, dz);

    // Own deck only: riding a road under a bridge must not lift the bike.
    const ground = this.hf.at(x, z, this.edge.id);
    if (ground !== null) {
      if (!this.altReady) {
        this.altBase = ground;
        this.altResidual = 0;
        this.altitude = ground;
        this.altReady = true;
      } else {
        // Follow the grade measured over 40 m, then absorb what the road adds
        // on top of it: a step becomes a ramp, a constant descent stays exact.
        const step = Math.max(0, this.travelled - this.altDistance);
        this.altBase += (this.grade / 100) * step;
        const residual = ground - this.altBase;
        this.altResidual += (residual - this.altResidual) * Math.min(1, dt * ALTITUDE_SMOOTHING);
        this.altitude = this.altBase + this.altResidual;
      }
      this.altDistance = this.travelled;
      this.physics.addElevationDelta(
        Math.max(0, this.altitude - (this.lastAlt ?? this.altitude)),
      );
      this.lastAlt = this.altitude;
      this.slope.add(this.travelled, ground);
    }
    // Grade of the road actually covered over the last 40 m. A centred
    // difference 6 m ahead and 6 m behind along the heading sampled the other
    // leg of a hairpin (which doubles the gradient) and the DEM's jitter.
    this.grade =
      this.slope.percent() ??
      (this.uturn ? this.roadGradeAlong() : this.hf.slope(x, z, this.bearing));
    if (turning > 0) {
      // A U-turn is a tight half-circle: keep its own progressive bank.
      this.lean = -0.34 * Math.sin(Math.PI * easeInOut(turning));
    } else {
      const rate =
        Math.abs(this.leanRate) > LEAN_DEADBAND
          ? this.leanRate - Math.sign(this.leanRate) * LEAN_DEADBAND
          : 0;
      const speed = Math.max(0, this.travelSpeed);
      this.lean = clamp(Math.atan((speed * rate) / GRAVITY), -MAX_LEAN, MAX_LEAN);
    }

    return {
      x,
      z,
      bearing: this.bearing,
      altitude: this.altitude,
      grade: this.grade,
      lean: this.lean,
      power: this.physics.power,
      cadence: this.physics.cadence,
      coasting: this.physics.coasting,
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
    const fromX = this.lastX;
    const fromZ = this.lastZ;
    const fromBearing = this.bearing;
    const oldEdge = this.edge;
    const node = this.graph.node(this.dir === 1 ? oldEdge.b : oldEdge.a);
    const nextEdge = this.graph.edge(opt.edgeId);

    this.edge = nextEdge;
    this.dir = opt.dir;
    this.s = Math.min(1.5, this.edge.length * 0.1);

    // Heading vectors of the road being left and of the road being taken.
    // (fromBearing is the visible heading, close to the old road's tangent.)
    const a0 = (fromBearing * Math.PI) / 180;
    const u0x = Math.sin(a0);
    const u0z = -Math.cos(a0);
    const a1 = (opt.bearing * Math.PI) / 180;
    const u1x = Math.sin(a1);
    const u1z = -Math.cos(a1);

    // A free ride comes out of the junction at walking pace: keep that speed
    // (no sudden extra brake at the corner) so the ground speed grows smoothly
    // from there as the turn factor recovers. A locked arrow keeps full speed;
    // a guided ride already eased off smoothly on the approach.
    if (!this.autoSide && !this.guided) {
      const base = Math.max(0.5, this.physics.speed);
      this.turnFactor = Math.min(this.turnFactor, this.travelSpeed / base);
    }

    // Sweep across the corner: a cubic curve that leaves along the road being
    // left and arrives along the road being taken, so the heading turns in
    // smoothly with no jolt at either end. Short handles against the junction
    // make the bike cut the apex instead of swinging wide (a right turn used
    // to overshoot past the junction); a straight continuation stays a line.
    const ahead = clamp(this.travelSpeed * 1.1, 3.5, 9);
    const sEnd = Math.max(this.s, Math.min(this.edge.length - 0.5, this.s + ahead));
    const endPose = this.graph.pose(this.edge, sEnd, this.dir);
    const before = Math.hypot(node.x - fromX, node.z - fromZ);
    const after = Math.hypot(endPose.x - node.x, endPose.z - node.z);
    const h0 = Math.max(0.8, before * 0.55);
    const h1 = Math.max(0.8, after * 0.55);
    const c0x = fromX + u0x * h0;
    const c0z = fromZ + u0z * h0;
    const c1x = endPose.x - u1x * h1;
    const c1z = endPose.z - u1z * h1;
    this.transition = buildSweep(fromX, fromZ, c0x, c0z, c1x, c1z, endPose.x, endPose.z, sEnd);

    this.junctionOptions = null;
    this.junctionScanned = false;
    this.requested = null;
    this.clearOptions();
    this.listener.onRoadChanged(this.roadLabel);
  }

  /**
   * Slow down on the approach to a junction that really offers a choice, then
   * open the choice window while the rider is already rolling at walking pace.
   */
  private prepareJunction(): void {
    // With a locked arrow the rider keeps his speed and just follows it.
    if (this.autoSide) {
      this.junctionOptions = null;
      this.junctionScanned = false;
      this.requested = null;
      this.cruiseSpeed = this.travelSpeed;
      return;
    }

    // While a sweep carries the bike across a corner, the next junction waits
    // until the bike has landed on its new road.
    if (this.transition) return;

    const remaining = this.edge.length - this.s;
    if (remaining > JUNCTION_SIGN_DISTANCE) {
      this.junctionOptions = null;
      this.junctionScanned = false;
      this.requested = null;
      this.cruiseSpeed = this.travelSpeed;
      return;
    }

    if (!this.junctionScanned) {
      this.junctionScanned = true;
      const node = this.dir === 1 ? this.edge.b : this.edge.a;
      const options = this.graph.optionsAt(node, this.edge.id, this.bearing);
      // A dead end or a single continuation needs no sign and no slowing down:
      // arrive() handles it as before.
      if (options.length > 1) {
        this.junctionOptions = options;
        this.cruiseSpeed = Math.max(this.travelSpeed, JUNCTION_WALK_SPEED);
        // Signs first, choice window later: they stand at the junction and must
        // already be readable when the rider is still rolling up to it.
        this.listener.onJunctionAhead?.(options);
      }
    }

    if (!this.junctionOptions) return;

    // Free rides ease off over the approach and hold walking pace through the
    // junction. Guided rides (GPX track or itinerary) take the junction along
    // the route: their light ease-off is applied smoothly by updateGuidedEase
    // so the speed never steps down or back up.
    if (!this.guided) {
      const t = clamp(
        (remaining - JUNCTION_APPROACH_END) / (JUNCTION_APPROACH - JUNCTION_APPROACH_END),
        0,
        1,
      );
      const cap = JUNCTION_WALK_SPEED + Math.max(0, this.cruiseSpeed - JUNCTION_WALK_SPEED) * t;
      this.travelSpeed = Math.min(this.travelSpeed, Math.max(JUNCTION_WALK_SPEED, cap));
    }

    const window = this.guided ? GUIDED_OPEN_DISTANCE : JUNCTION_WINDOW;
    if (remaining <= window && !this.awaitingChoice) {
      this.openChoice(this.junctionOptions);
    }
  }

  private openChoice(options: DirectionOption[]): void {
    // A panel tapped on the approach decides this junction without asking.
    if (this.requested !== null && options[this.requested]) {
      const index = this.requested;
      this.requested = null;
      this.options = options;
      this.take(index);
      return;
    }
    this.requested = null;
    this.options = options;
    this.countdown = AUTO_CONTINUE_SECONDS;
    this.listener.onIntersection(options, AUTO_CONTINUE_SECONDS);
    if (this.boundaryHandler) this.boundaryHandler();
  }

  private arrive(): void {
    const node = this.dir === 1 ? this.edge.b : this.edge.a;
    const options = this.graph.optionsAt(node, this.edge.id, this.bearing);

    if (options.length === 0) {
      // Dead end: turn around on the same road, at the end it just reached.
      // `s` counts from the entry of the edge in the riding direction, so the
      // other way starts again at the start of that count: the old
      // `length - 0.5` teleported the bike to the other end of the road.
      this.dir = this.dir === 1 ? -1 : 1;
      this.s = 0;
      this.bearing = normDeg(this.bearing + 180);
      return;
    }

    if (this.autoSide) {
      // Locked arrow: take that direction without asking, at full speed.
      this.s = this.edge.length;
      this.options = options;
      this.take(bestIndexFor(this.autoSide, options));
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
    if (this.boundaryHandler) this.boundaryHandler();
  }

  /**
   * A route (imported GPX track or destination itinerary) guides the ride:
   * junctions are taken along it with a light ease-off instead of walking pace.
   */
  setGuided(on: boolean): void {
    this.guided = on;
  }

  /**
   * Light guided ease-off before a junction, and back up to full speed after
   * it. A slow filter instead of a hard cap: the ground speed reaches the
   * junction eased without ever stepping, then recovers through the corner.
   */
  private updateGuidedEase(dt: number): void {
    let target = 1;
    if (this.guided && !this.autoSide && !this.uturn) {
      const approaching =
        (this.junctionOptions !== null || this.awaitingChoice) &&
        this.edge.length - this.s <= GUIDED_APPROACH;
      if (approaching) target = GUIDED_JUNCTION_FACTOR;
    }
    this.guidedEase = damp(this.guidedEase, target, GUIDED_EASE_RATE, dt);
  }

  /** Lock a direction from the HUD arrows (null = ask at every junction). */
  setAutoSide(side: 'left' | 'straight' | 'right' | null): void {
    this.autoSide = side;
    this.junctionOptions = null;
    this.junctionScanned = false;
    this.requested = null;
    if (side && this.awaitingChoice) this.take(bestIndexFor(side, this.options));
  }

  get lockedSide(): 'left' | 'straight' | 'right' | null {
    return this.autoSide;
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
      power: this.physics.power,
      cadence: this.physics.cadence,
      coasting: this.physics.coasting,
    };
  }

  static poseOfEdge(graph: RoadGraph, edge: GraphEdge, s: number, dir: 1 | -1): EdgePose {
    return graph.pose(edge, s, dir);
  }
}

function easeInOut(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
}

/** Index of the option that best matches a locked arrow (default: straightest). */
function bestIndexFor(
  side: 'left' | 'straight' | 'right',
  options: DirectionOption[],
): number {
  let best = 0;
  let bestScore = Infinity;
  options.forEach((option, index) => {
    const actual = RideController.sideOf(option);
    const score = actual === side ? 0 : actual === 'straight' ? 1 : 2;
    if (score < bestScore) {
      bestScore = score;
      best = index;
    }
  });
  return best;
}
