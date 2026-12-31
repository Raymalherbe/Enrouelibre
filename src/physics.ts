// Rider physics: power / gravity / drag model, virtual-gear cadence.
// Designed so a real BLE FTMS trainer can feed power and cadence later while
// keeping the same telemetry surface.

import { clamp } from './geo';

export interface Telemetry {
  speed: number; // m/s
  power: number; // W
  cadence: number; // rpm
  distance: number; // m
  time: number; // s
  altitude: number; // m
  grade: number; // %
  elevationGain: number; // m
  gradeOverride: number; // %
  // Time-weighted averages since the ride started.
  avgSpeed: number; // m/s
  avgPower: number; // W
  avgCadence: number; // rpm
  avgGrade: number; // %
  avgAltitude: number; // m
}

const GRAVITY = 9.81;
const CRR = 0.0058;
const CDA = 0.4;
const RHO = 1.225;
const DRIVE_EFFICIENCY = 0.97;
/** Crr sent to a home trainer: the same rolling resistance as the model. */
export const ROLLING_RESISTANCE = CRR;
/** FTMS Cw (kg/m): the drag force is Cw·v², i.e. ½·ρ·CdA of the model. */
export const WIND_RESISTANCE_CW = 0.5 * RHO * CDA;
/** Small slope offset (%) per unit of gear factor, so shifting is felt on the flat. */
const VIRTUAL_SHIFT_FLAT_GRADE = 2;
/**
 * Virtual drivetrain: twelve ratios from a 1:1 climbing gear to a 4.5 top gear.
 * The eighth (2.54) is the reference, so a ride that never shifts keeps the same
 * felt effort as before while the seven lower gears open the cols.
 */
const GEAR_RATIOS = [1, 1.14, 1.31, 1.49, 1.7, 1.95, 2.22, 2.54, 2.93, 3.38, 3.9, 4.5];
const DEFAULT_GEAR = 7;
/** Braquet de départ par défaut, à partir de 1 : le huitième, le braquet de référence. */
export const DEFAULT_START_GEAR = DEFAULT_GEAR + 1;

/**
 * Virtual watts from a crank alone, in W: a fit rider's curve (about 235 W at
 * 90 rpm, 104 W at 60), so faster legs really do move the bike further.
 */
export function cadenceWatts(rpm: number): number {
  const cadence = clamp(rpm, 0, 200);
  return clamp(235 * (cadence / 90) ** 2, 0, 650);
}

/**
 * Whether the cranks alone turn the ride: a crank sensor is connected, no
 * trainer holds the brake, and nothing else asks for a given power. A block
 * built on the heart asks for no watts, so the sensor drives there too, as in
 * free ride; a block in watts keeps the program in charge.
 */
export function cadenceDrivesRide(
  trainerLive: boolean,
  sensorRpm: number | null,
  workoutPower: number | null,
): boolean {
  return !trainerLive && sensorRpm !== null && workoutPower === null;
}

/** Plain numbers of a ride in progress, kept on the phone to resume it. */
export interface RidePhysicsSnapshot {
  power: number;
  targetSpeedKmh: number;
  targetMode: boolean;
  gradeOverride: number;
  speed: number;
  distance: number;
  time: number;
  elevationGain: number;
  cadence: number;
  altitude: number;
  grade: number;
  avgSpeed: number;
  avgPower: number;
  avgCadence: number;
  avgGrade: number;
  avgAltitude: number;
  maxSpeed: number;
  maxPower: number;
  maxCadence: number;
  sampled: number;
  gearIndex: number;
  cadenceSmooth: number;
  powerSmooth: number;
}

export class RidePhysics {
  power = 160;
  targetSpeedKmh = 25;
  targetMode = false;
  gradeOverride = 0;
  running = false;
  /** Rider + bike + gear, in kilograms: comes from the rider profile. */
  mass = 82;
  /** Rolling circumference in metres: the wheel size of the rider profile. */
  wheelCirc = 2.134;

  speed = 0;
  distance = 0;
  time = 0;
  elevationGain = 0;
  cadence = 0;
  altitude = 0;
  grade = 0;
  /**
   * Cadence reported by the bike's hardware, in rpm: the connected trainer
   * first, a crank sensor otherwise. Null when neither gives a figure.
   */
  cadenceSource: number | null = null;
  /** Watts come from a connected home trainer: they are used and shown as read. */
  powerFromHardware = false;
  /**
   * The watts come from the cranks — a crank sensor alone, no trainer — so a
   * rider without a power meter still moves the bike by pedalling.
   */
  cadenceDrives = false;

  // Time-weighted averages of the ride, for the HUD.
  avgSpeed = 0;
  avgPower = 0;
  avgCadence = 0;
  avgGrade = 0;
  avgAltitude = 0;
  // Peaks of the ride, for the summary.
  maxSpeed = 0;
  maxPower = 0;
  maxCadence = 0;
  private sampled = 0;
  private gearIndex = DEFAULT_GEAR;
  /** Braquet choisi pour le départ de chaque nouvelle balade. */
  private startGearIndex = DEFAULT_GEAR;
  private cadenceSmooth = 0;
  private powerSmooth = 160;

  /**
   * The rider is not turning the pedals: the bike freewheels, with no drive
   * force — only gravity, the rider's weight and the air do the rest. Zero
   * power, or cranks standing still, both let it roll.
   */
  get coasting(): boolean {
    // A trainer's measured power is the truth: a missing cadence packet, or a
    // cadence of 0 while watts are still produced, must not stop the bike.
    if (this.powerFromHardware) return this.power <= 0;
    if (this.cadenceSource !== null) return this.cadenceSource < 1;
    return this.power <= 0;
  }

  /** Everything needed to continue the ride after a reload or a quit. */
  snapshot(): RidePhysicsSnapshot {
    return {
      power: this.power,
      targetSpeedKmh: this.targetSpeedKmh,
      targetMode: this.targetMode,
      gradeOverride: this.gradeOverride,
      speed: this.speed,
      distance: this.distance,
      time: this.time,
      elevationGain: this.elevationGain,
      cadence: this.cadence,
      altitude: this.altitude,
      grade: this.grade,
      avgSpeed: this.avgSpeed,
      avgPower: this.avgPower,
      avgCadence: this.avgCadence,
      avgGrade: this.avgGrade,
      avgAltitude: this.avgAltitude,
      maxSpeed: this.maxSpeed,
      maxPower: this.maxPower,
      maxCadence: this.maxCadence,
      sampled: this.sampled,
      gearIndex: this.gearIndex,
      cadenceSmooth: this.cadenceSmooth,
      powerSmooth: this.powerSmooth,
    };
  }

  /** Put the ride back where the snapshot left it; bad numbers keep defaults. */
  restore(snapshot: RidePhysicsSnapshot): void {
    this.reset();
    const num = (value: unknown, fallback: number): number =>
      typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    this.power = clamp(num(snapshot.power, 160), 0, 2000);
    this.targetSpeedKmh = clamp(num(snapshot.targetSpeedKmh, 25), 0, 120);
    this.targetMode = snapshot.targetMode === true;
    this.gradeOverride = clamp(num(snapshot.gradeOverride, 0), -25, 25);
    this.speed = clamp(num(snapshot.speed, 0), 0, 22);
    this.distance = Math.max(0, num(snapshot.distance, 0));
    this.time = Math.max(0, num(snapshot.time, 0));
    this.elevationGain = Math.max(0, num(snapshot.elevationGain, 0));
    this.cadence = Math.max(0, num(snapshot.cadence, 0));
    this.altitude = num(snapshot.altitude, 0);
    this.grade = num(snapshot.grade, 0);
    this.avgSpeed = Math.max(0, num(snapshot.avgSpeed, 0));
    this.avgPower = Math.max(0, num(snapshot.avgPower, 0));
    this.avgCadence = Math.max(0, num(snapshot.avgCadence, 0));
    this.avgGrade = num(snapshot.avgGrade, 0);
    this.avgAltitude = num(snapshot.avgAltitude, 0);
    this.maxSpeed = Math.max(0, num(snapshot.maxSpeed, 0));
    this.maxPower = Math.max(0, num(snapshot.maxPower, 0));
    this.maxCadence = Math.max(0, num(snapshot.maxCadence, 0));
    this.sampled = Math.max(0, num(snapshot.sampled, 0));
    this.gearIndex = Math.round(clamp(num(snapshot.gearIndex, DEFAULT_GEAR), 0, GEAR_RATIOS.length - 1));
    this.cadenceSmooth = Math.max(0, num(snapshot.cadenceSmooth, 0));
    this.powerSmooth = num(snapshot.powerSmooth, this.power);
  }

  reset(): void {
    this.speed = 0;
    this.distance = 0;
    this.gearIndex = this.startGearIndex;
    this.time = 0;
    this.elevationGain = 0;
    this.cadence = 0;
    this.altitude = 0;
    this.grade = 0;
    this.cadenceSmooth = 0;
    this.powerSmooth = this.power;
    this.avgSpeed = 0;
    this.avgPower = 0;
    this.avgCadence = 0;
    this.avgGrade = 0;
    this.avgAltitude = 0;
    this.maxSpeed = 0;
    this.maxPower = 0;
    this.maxCadence = 0;
    this.sampled = 0;
  }

  adjustPower(delta: number): void {
    this.power = clamp(this.power + delta, 0, 600);
    this.powerSmooth = this.power;
  }

  /** Measured power of a connected trainer: shown and averaged as it is. */
  setMeasuredPower(watts: number): void {
    this.power = clamp(watts, 0, 2000);
    this.powerSmooth = this.power;
  }

  /** Braquet virtuel choisi, de 1 (le plus souple) à `gearCount`. */
  get gear(): number {
    return this.gearIndex + 1;
  }

  get gearCount(): number {
    return GEAR_RATIOS.length;
  }

  /** Rapport du braquet : tours de roue par tour de manivelle. */
  get gearRatio(): number {
    return GEAR_RATIOS[this.gearIndex];
  }

  /**
   * Change de braquet virtuel : `+1` durcit, `-1` assouplit. Le braquet reste
   * borné à la cassette ; la méthode renvoie le nouveau numéro (à partir de 1).
   */
  shiftGear(delta: number): number {
    this.gearIndex = Math.round(clamp(this.gearIndex + delta, 0, GEAR_RATIOS.length - 1));
    return this.gear;
  }

  /**
   * Braquet (de 1 à `gearCount`) engagé au départ de chaque nouvelle balade.
   * Les balades reprises gardent le braquet de leur sauvegarde.
   */
  setStartGear(gear: number): number {
    this.startGearIndex = Math.round(clamp(gear, 1, GEAR_RATIOS.length)) - 1;
    return this.startGearIndex + 1;
  }

  /** Le braquet de référence ne change pas l'effort d'une sortie sans braquet. */
  private get gearFactor(): number {
    return this.gearRatio / GEAR_RATIOS[DEFAULT_GEAR];
  }

  /**
   * Facteur appliqué au frein du home trainer : 1 au braquet de référence,
   * 0,39 au plus souple et 1,77 au plus dur. La pente simulée et les résistances
   * de roulement et d'air suivent ce facteur : monter de braquet durcit le frein.
   */
  get trainerResistanceFactor(): number {
    return this.gearFactor;
  }

  /**
   * Slope sent to a home trainer for the current gear: the real slope scaled
   * by the gear, plus a small offset so a shift is felt on the flat too (some
   * trainers ignore Crr and Cw). The reference gear sends the true slope.
   */
  trainerGrade(gradePercent: number): number {
    const factor = this.gearFactor;
    return gradePercent * factor + (factor - 1) * VIRTUAL_SHIFT_FLAT_GRADE;
  }

  /** `gradePercent` is the real slope under the wheels; simulation adds an offset. */
  update(dt: number, gradePercent: number, altitude: number): Telemetry {
    const effectiveGrade = clamp(gradePercent + this.gradeOverride, -22, 26);
    this.grade = effectiveGrade;
    this.altitude = altitude;

    if (!this.running) {
      this.speed = Math.max(0, this.speed - 6 * dt);
      this.cadence = Math.max(0, this.cadence - 200 * dt);
      return this.telemetry();
    }

    this.time += dt;
    const grade = effectiveGrade / 100;
    const theta = Math.atan(grade);
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    const v = Math.max(this.speed, 0.05);

    const dragForce = 0.5 * RHO * CDA * v * v;
    const rollForce = CRR * this.mass * GRAVITY * cosT;
    const gravityForce = this.mass * GRAVITY * sinT;
    // A trainer reports power at the flywheel, after the drivetrain: the whole
    // of it reaches the road. A simulated rider loses a little in the chain.
    const driveEfficiency = this.powerFromHardware ? 1 : DRIVE_EFFICIENCY;

    let acceleration: number;
    let powerUsed = this.power;
    // In target-speed mode the rider holds the speed, so the cranks turn.
    const pedalling = this.targetMode || !this.coasting;
    const cadence = this.cadenceSource;
    // A crank sensor alone measures no watts: the drive comes from how fast the
    // legs turn. A trainer's power reading, when there is one, stays king.
    if (cadence !== null && this.cadenceDrives) {
      powerUsed = Math.min(650, cadenceWatts(cadence) * this.gearFactor);
    }

    if (this.targetMode) {
      const target = this.targetSpeedKmh / 3.6;
      const diff = target - this.speed;
      acceleration = clamp(diff * 1.6, -2.6, 2.2);
      // Watts actually needed at that speed (what a smart trainer would report).
      powerUsed =
        ((dragForce + rollForce + gravityForce) * Math.max(this.speed, 0)) / driveEfficiency;
    } else if (!pedalling) {
      // Freewheel: no watts, the slope and the rider's weight do the rest — it
      // runs away downhill, dies out uphill, and coasts to a stop on the flat.
      acceleration = clamp(-(dragForce + rollForce + gravityForce) / this.mass, -3.2, 0.9);
      powerUsed = 0;
    } else {
      if (this.speed < 0.4) {
        acceleration =
          (powerUsed * driveEfficiency) / (this.mass * 0.6) -
          (gravityForce + rollForce) / this.mass;
      } else {
        const driveForce = (powerUsed * driveEfficiency) / this.speed;
        acceleration = (driveForce - dragForce - rollForce - gravityForce) / this.mass;
      }
      acceleration = clamp(acceleration, -3.2, 3.2);
    }

    this.speed = clamp(this.speed + acceleration * dt, 0, 22);
    this.distance += this.speed * dt;

    if (pedalling) {
      if (cadence !== null) {
        // The hardware knows the real crank speed: the legs and the HUD follow
        // it, whatever the wheel is doing.
        this.cadenceSmooth +=
          (Math.max(0, cadence) - this.cadenceSmooth) * Math.min(1, dt * 8);
      } else {
        // The chosen gear sets how fast the legs turn for a given speed:
        // shift up and they slow down, shift down and they spin.
        const rawCadence =
          this.speed < 0.5 ? 0 : (this.speed * 60) / (this.wheelCirc * this.gearRatio);
        this.cadenceSmooth =
          this.cadenceSmooth + (rawCadence - this.cadenceSmooth) * Math.min(1, dt * 6);
      }
    } else {
      // The legs stop turning: the freewheel lets the cranks stand still while
      // the wheels keep rolling.
      this.cadenceSmooth += (0 - this.cadenceSmooth) * Math.min(1, dt * 7);
    }
    this.cadence = this.cadenceSmooth;
    if (this.powerFromHardware) {
      this.powerSmooth = powerUsed;
    } else {
      this.powerSmooth += (powerUsed - this.powerSmooth) * Math.min(1, dt * 4);
    }

    // Averages are weighted by time, so a long climb counts like a long climb.
    // They use the power really produced, never a delayed copy of it.
    this.sampled += dt;
    const weight = dt / this.sampled;
    this.avgSpeed += (this.speed - this.avgSpeed) * weight;
    this.avgPower += (powerUsed - this.avgPower) * weight;
    this.avgCadence += (this.cadence - this.avgCadence) * weight;
    this.avgGrade += (effectiveGrade - this.avgGrade) * weight;
    this.avgAltitude += (altitude - this.avgAltitude) * weight;
    this.maxSpeed = Math.max(this.maxSpeed, this.speed);
    this.maxPower = Math.max(this.maxPower, powerUsed);
    this.maxCadence = Math.max(this.maxCadence, this.cadence);

    return this.telemetry();
  }

  /** Track elevation gain as the rider climbs. */
  addElevationDelta(delta: number): void {
    if (delta > 0) this.elevationGain += delta;
  }

  telemetry(): Telemetry {
    return {
      speed: this.speed,
      power: this.powerSmooth,
      cadence: this.cadence,
      distance: this.distance,
      time: this.time,
      altitude: this.altitude,
      grade: this.grade,
      elevationGain: this.elevationGain,
      gradeOverride: this.gradeOverride,
      avgSpeed: this.avgSpeed,
      avgPower: this.avgPower,
      avgCadence: this.avgCadence,
      avgGrade: this.avgGrade,
      avgAltitude: this.avgAltitude,
    };
  }
}
