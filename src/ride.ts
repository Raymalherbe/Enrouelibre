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

interface Transition {
  fromX: number;
  fromZ: number;
  /** Control point of the quadratic sweep: the junction, moved to the inside. */
  cx: number;
  cz: number;
  /** Old heading and ground speed, used by the guided sweep. */
  ux: number;
  uz: number;
  speed: number;
  /** Guided rides keep their speed through the corner (no easing stop). */
  linear: boolean;
  t: number;
  duration: number;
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
const JUNCTION_WINDOW = JUNCTION_WALK_SPEED * AUTO_CONTINUE_SECONDS; // ≈ 5.4 m
/**
 * Guided ride (imported GPX track or destination itinerary): the junction is
 * taken along the route, so the bike only eases off there instead of crawling
 * at walking pace. It keeps this share of its cruise speed at the junction,
 * and a sharp turn slows it a little more.
 */
const GUIDED_JUNCTION_FACTOR = 0.9;
const GUIDED_TURN_SLOW = 0.08;
/** A guided ride only eases off this close to the junction, then holds its floor. */
const GUIDED_APPROACH = 14; // m
const GUIDED_APPROACH_END = 6; // m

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
      this.s = Math.min(this.edge.length, this.s + this.travelSpeed * dt);
      if (this.s >= this.edge.length && !this.awaitingChoice && !this.uturn) {
        this.arrive();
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
      tr.t = Math.min(1, tr.t + dt / tr.duration);
      if (tr.linear) {
        // Guided ride: keep the bike moving at speed through the corner.
        // Continue along the old road while blending smoothly onto the new
        // one, so the speed never drops to zero at either end of the sweep.
        const v = tr.t;
        const k = v * v * (3 - 2 * v);
        const along = tr.speed * v * tr.duration;
        const ox = tr.fromX + tr.ux * along;
        const oz = tr.fromZ + tr.uz * along;
        x = ox + (logical.x - ox) * k;
        z = oz + (logical.z - oz) * k;
      } else {
        const u = easeInOut(tr.t);
        // Quadratic sweep from the road being left to the one being taken,
        // through a control point at the junction shifted to the inside of the
        // turn. The old cubic went past the junction and swung back from the
        // outside: a right turn overshot across the road before turning.
        const w = 1 - u;
        x = w * w * tr.fromX + 2 * w * u * tr.cx + u * u * logical.x;
        z = w * w * tr.fromZ + 2 * w * u * tr.cz + u * u * logical.z;
      }
      if (tr.t >= 1) this.transition = null;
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

    // Control point of the turn: the junction itself, moved towards the
    // inside of the corner so the bike cuts the apex (a right turn used to
    // swing wide past the junction). A straight continuation keeps it on the
    // node, which gives a plain line.
    const a0 = (fromBearing * Math.PI) / 180;
    const u0x = Math.sin(a0);
    const u0z = -Math.cos(a0);
    const a1 = (opt.bearing * Math.PI) / 180;
    const u1x = Math.sin(a1);
    const u1z = -Math.cos(a1);
    const turn = angleDiffDeg(opt.bearing, fromBearing);
    const side = turn > 0 ? 1 : -1;
    const inside0x = side * -u0z;
    const inside0z = side * u0x;
    const inside1x = side * -u1z;
    const inside1z = side * u1x;
    const sumX = inside0x + inside1x;
    const sumZ = inside0z + inside1z;
    const sum = Math.hypot(sumX, sumZ);
    const turnAmount = clamp((Math.abs(turn) - 12) / 45, 0, 1);
    const inset =
      sum > 0.1
        ? Math.min(1.25, 0.22 * Math.min(oldEdge.width, nextEdge.width)) * turnAmount
        : 0;
    let cx = node.x + (sum > 0.1 ? (sumX / sum) * inset : 0);
    let cz = node.z + (sum > 0.1 ? (sumZ / sum) * inset : 0);
    // Taken on the node itself (locked arrow): give the sweep a short lead
    // along the old heading so the bike rounds the corner from where it is.
    if (Math.hypot(fromX - node.x, fromZ - node.z) < 1.2) {
      cx += u0x * 0.5;
      cz += u0z * 0.5;
    }

    // Slower through sharp turns — the bike, not the displayed power/speed.
    // A locked arrow is followed at speed: no junction or turn slowdown at all.
    // A guided ride (GPX or itinerary) eases off less: it follows the trace,
    // but still slows a little for a sharp turn.
    const sharp = Math.min(1, Math.abs(opt.delta) / 100);
    if (!this.autoSide) {
      const slow = (this.guided ? GUIDED_TURN_SLOW : 0.55) * sharp;
      this.turnFactor = Math.min(this.turnFactor, 1 - slow);
      this.travelSpeed *= 1 - slow;
    }

    // A guided ride sweeps across the corner at its own speed: the old road
    // is followed for the time it takes to clear the junction, then the bike
    // is blended onto the new one. Free rides keep the short eased curve.
    const guidedSweep = this.guided && !this.autoSide;
    const nextPose = this.graph.pose(this.edge, this.s, this.dir);
    const chord = Math.hypot(nextPose.x - fromX, nextPose.z - fromZ);
    const duration = guidedSweep
      ? clamp(chord / Math.max(1.5, this.travelSpeed), 0.4, 1.6)
      : 0.45 + 0.5 * sharp;

    this.transition = {
      fromX,
      fromZ,
      cx,
      cz,
      ux: u0x,
      uz: u0z,
      speed: this.travelSpeed,
      linear: guidedSweep,
      t: 0,
      duration,
    };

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

    // Ease off over the approach, then hold walking pace through the junction.
    // A guided ride (GPX track or itinerary) takes the junction along the
    // route: it eases off only over a few metres, to a tenth below its cruise
    // speed, so it barely slows at all.
    const approach = this.guided ? GUIDED_APPROACH : JUNCTION_APPROACH;
    const approachEnd = this.guided ? GUIDED_APPROACH_END : JUNCTION_APPROACH_END;
    const t = clamp((remaining - approachEnd) / (approach - approachEnd), 0, 1);
    const floor = this.guided
      ? Math.max(JUNCTION_WALK_SPEED, this.cruiseSpeed * GUIDED_JUNCTION_FACTOR)
      : JUNCTION_WALK_SPEED;
    const cap = floor + Math.max(0, this.cruiseSpeed - floor) * t;
    this.travelSpeed = Math.min(this.travelSpeed, Math.max(floor, cap));

    if (remaining <= JUNCTION_WINDOW && !this.awaitingChoice) {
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
      // Dead end: turn around on the same road.
      this.dir = this.dir === 1 ? -1 : 1;
      this.s = Math.max(0.5, this.edge.length - 0.5);
      this.bearing = this.graph.pose(this.edge, this.s, this.dir).bearing;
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
