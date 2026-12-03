// Rider physics: power / gravity / drag model, gear-driven cadence.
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
}

const GRAVITY = 9.81;
const CRR = 0.0058;
const CDA = 0.4;
const RHO = 1.225;
const DRIVE_EFFICIENCY = 0.97;
const GEARS = [2.15, 2.45, 2.75, 3.05, 3.4, 3.75, 4.1];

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
  private gear = 3;
  private cadenceSmooth = 0;
  private powerSmooth = 160;

  reset(): void {
    this.speed = 0;
    this.distance = 0;
    this.time = 0;
    this.elevationGain = 0;
    this.cadence = 0;
    this.altitude = 0;
    this.grade = 0;
    this.cadenceSmooth = 0;
    this.powerSmooth = this.power;
  }

  adjustPower(delta: number): void {
    this.power = clamp(this.power + delta, 0, 600);
    this.powerSmooth = this.power;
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

    let acceleration: number;
    let powerUsed = this.power;

    if (this.targetMode) {
      const target = this.targetSpeedKmh / 3.6;
      const diff = target - this.speed;
      acceleration = clamp(diff * 1.6, -2.6, 2.2);
      // Watts actually needed at that speed (what a smart trainer would report).
      powerUsed = ((dragForce + rollForce + gravityForce) * Math.max(this.speed, 0)) / DRIVE_EFFICIENCY;
    } else {
      if (this.speed < 0.4) {
        acceleration =
          (this.power * DRIVE_EFFICIENCY) / (this.mass * 0.6) - (gravityForce + rollForce) / this.mass;
      } else {
        const driveForce = (this.power * DRIVE_EFFICIENCY) / this.speed;
        acceleration = (driveForce - dragForce - rollForce - gravityForce) / this.mass;
      }
      acceleration = clamp(acceleration, -3.2, 3.2);
    }

    this.speed = clamp(this.speed + acceleration * dt, 0, 22);
    this.distance += this.speed * dt;

    // Gear choice keeps cadence in a plausible range.
    const cadenceFor = (ratio: number) => (this.speed * 60) / (this.wheelCirc * ratio);
    let gear = this.gear;
    if (cadenceFor(GEARS[gear]) > 104 && gear < GEARS.length - 1) gear++;
    else if (cadenceFor(GEARS[gear]) < 68 && gear > 0) gear--;
    this.gear = gear;
    const rawCadence = this.speed < 0.5 ? 0 : cadenceFor(GEARS[gear]);
    this.cadenceSmooth = this.cadenceSmooth + (rawCadence - this.cadenceSmooth) * Math.min(1, dt * 6);
    this.cadence = this.cadenceSmooth;
    this.powerSmooth += (powerUsed - this.powerSmooth) * Math.min(1, dt * 4);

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
    };
  }
}
