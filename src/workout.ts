// intervals.icu structured workouts: the blocks of a planned session, read into
// the ride and played back block by block.
//
// A session arrives as `workout_doc.steps`: plain blocks, ramps (`power.start`
// / `power.end`) and repeat groups (`reps` + nested `steps`). Power is given in
// % of FTP (or a zone, or already in watts); intervals.icu also sends the same
// target in watts in `_power` when the request asks to resolve them, which is
// what we prefer: the athlete's exact targets, not a re-computation.

import { clamp } from './geo';
import { eventTitle, IcuEvent, IcuWorkoutStep } from './intervals';
import { RidePhysics } from './physics';
import { hrZones } from './rider';

/** One block of the session, ready to ride. */
export interface WorkoutStep {
  /** Seconds. */
  duration: number;
  /** Target watts at the start of the block; null = free. */
  power: number | null;
  /** Target watts at the end: a ramp moves the resistance during the block. */
  powerEnd: number | null;
  cadence: number | null;
  /** Heart-rate target of the block, in bpm; null when it asks for none. */
  hr: { low: number; high: number } | null;
  /** Heart-rate zone requested by the block (1–7), when it names one. */
  hrZone: number | null;
  /** The block's own note from intervals.icu, when it has one. */
  text: string;
}

export interface Workout {
  name: string;
  steps: WorkoutStep[];
  /** Sum of the blocks, in seconds. */
  duration: number;
  ftp: number | null;
}

/** Mid-point of each power zone, in % of FTP (fallback when only a zone is given). */
const ZONE_PERCENT = [45, 65, 83, 98, 113, 135, 160];

function percentToWatts(percent: number, ftp: number | null): number | null {
  return ftp ? Math.round((percent * ftp) / 100) : null;
}

/** Watts of one raw step target, preferring the resolved `_power` field. */
function stepWatts(
  step: IcuWorkoutStep,
  ftp: number | null,
): { start: number | null; end: number | null } {
  const fixed = step._power;
  if (fixed && (fixed.value !== undefined || fixed.start !== undefined)) {
    const start = fixed.start ?? fixed.value ?? null;
    const end = fixed.end ?? fixed.value ?? start;
    return { start, end };
  }
  const power = step.power;
  if (!power) return { start: null, end: null };
  const units = (power.units ?? '%ftp').toLowerCase();
  const convert = (value: number | undefined): number | null => {
    if (value === undefined) return null;
    if (units === 'power_zone') {
      const zone = clamp(Math.round(value), 1, ZONE_PERCENT.length);
      return percentToWatts(ZONE_PERCENT[zone - 1], ftp);
    }
    if (units.includes('ftp') || units === '%') return percentToWatts(value, ftp);
    return Math.round(value);
  };
  const start = convert(power.start ?? power.value);
  const end = convert(power.end ?? power.value) ?? start;
  return { start, end };
}

/**
 * Heart-rate target of one raw step. A session built on the heart carries its
 * zones there (`hr` in zone or percent) and intervals.icu resolves them to bpm
 * in `_hr` when the request asks for it; without that, a zone step still shows
 * its zone number.
 */
function stepHeart(step: IcuWorkoutStep): {
  hr: { low: number; high: number } | null;
  hrZone: number | null;
} {
  const fixed = step._hr;
  let hr: { low: number; high: number } | null = null;
  if (fixed) {
    const low = Math.round(fixed.start ?? fixed.value ?? fixed.end ?? 0);
    const high = Math.round(fixed.end ?? fixed.value ?? low);
    if (low > 0) hr = { low: Math.min(low, high), high: Math.max(low, high) };
  }
  const target = step.hr;
  const units = (target?.units ?? '').trim().toLowerCase();
  let hrZone: number | null = null;
  if (units === 'hr_zone' || units === 'zone') {
    const value = target?.value ?? target?.start;
    if (value !== undefined) hrZone = clamp(Math.round(value), 1, 7);
  } else if (!hr && target && !units.includes('%')) {
    // Already in bpm, with no resolved copy beside it.
    const low = Math.round(target.start ?? target.value ?? 0);
    const high = Math.round(target.end ?? target.value ?? low);
    if (low > 0) hr = { low: Math.min(low, high), high: Math.max(low, high) };
  }
  return { hr, hrZone };
}

function pushSteps(raw: readonly IcuWorkoutStep[], ftp: number | null, out: WorkoutStep[]): void {
  for (const step of raw) {
    if (step.steps && step.steps.length > 0) {
      // A repeat group: its blocks are played `reps` times in a row.
      const reps = clamp(Math.round(step.reps ?? 1), 1, 60);
      for (let rep = 0; rep < reps; rep++) pushSteps(step.steps, ftp, out);
      continue;
    }
    const duration = Math.round(step.duration ?? 0);
    if (duration <= 0) continue;
    const { start, end } = stepWatts(step, ftp);
    const cadence = step.cadence?.value ?? step.cadence?.start ?? null;
    out.push({
      duration,
      power: start,
      powerEnd: end,
      cadence,
      ...stepHeart(step),
      text: (step.text ?? '').trim(),
    });
  }
}

/** The rideable session of a planned workout, or null when it has no blocks. */
export function buildWorkout(event: IcuEvent): Workout | null {
  const doc = event.workout_doc;
  if (!doc?.steps || doc.steps.length === 0) return null;
  const ftp = doc.ftp ?? event.icu_ftp ?? null;
  const steps: WorkoutStep[] = [];
  pushSteps(doc.steps, ftp, steps);
  if (steps.length === 0) return null;
  return {
    name: eventTitle(event),
    steps,
    duration: steps.reduce((sum, step) => sum + step.duration, 0),
    ftp,
  };
}

/** `8 min`, `1 min 30`, `45 s`: the step length as shown in lists. */
export function formatStepDuration(seconds: number): string {
  const total = Math.round(seconds);
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${String(rest).padStart(2, '0')}`;
}

/** `250 W`, `180–260 W`, or `libre` when the block asks for no power. */
export function formatStepPower(step: WorkoutStep): string {
  if (step.power === null) return 'libre';
  const end = step.powerEnd ?? step.power;
  if (Math.abs(end - step.power) < 5) return `${Math.round(step.power)} W`;
  return `${Math.round(step.power)}–${Math.round(end)} W`;
}

/** `Z3 · 145–160 bpm`, `Z3`, `145–160 bpm`, or null when the block asks none. */
export function formatStepHeart(step: WorkoutStep): string | null {
  const zone = step.hrZone !== null ? `Z${step.hrZone}` : null;
  if (zone && step.hr) return `${zone} · ${step.hr.low}–${step.hr.high} bpm`;
  if (zone) return zone;
  if (!step.hr) return null;
  return step.hr.low === step.hr.high
    ? `${step.hr.low} bpm`
    : `${step.hr.low}–${step.hr.high} bpm`;
}

/**
 * Heart-rate band estimated from a block's power, for a rider without a heart
 * belt: the block's power zone (Coggan) is mapped onto the five 50–100 % FC max
 * bands. Heat, fatigue and cadence move the real heart, so this is an estimate
 * and the panel says so.
 */
export function estimatedHeart(
  step: WorkoutStep,
  ftp: number | null,
  fcMax: number | null,
): string | null {
  if (step.power === null || ftp === null || fcMax === null || ftp <= 0) return null;
  const end = step.powerEnd ?? step.power;
  const percent = (((step.power + end) / 2) / ftp) * 100;
  const zone =
    percent <= 55 ? 1 : percent <= 75 ? 2 : percent <= 90 ? 3 : percent <= 105 ? 4 : 5;
  const band = hrZones(fcMax)[zone - 1];
  if (!band) return null;
  return `≈ Z${zone} · ${band.low}–${band.high} bpm estimé`;
}

/**
 * The block's target as the ride panel shows it: watts when it asks for power,
 * the heart-rate zone when it asks only for the heart.
 */
export function formatStepTarget(step: WorkoutStep): string {
  if (step.power !== null) return formatStepPower(step);
  const heart = formatStepHeart(step);
  if (!heart) return 'libre';
  return step.hrZone !== null ? `Z${step.hrZone}` : heart;
}

/** Spoken heart-rate target: `zone 3, 145 à 160 battements`. */
export function spokenHeart(step: WorkoutStep): string | null {
  if (!step.hr && step.hrZone === null) return null;
  const head = step.hrZone !== null ? `zone ${step.hrZone}` : '';
  if (!step.hr) return head;
  const beats =
    step.hr.low === step.hr.high
      ? `${step.hr.low} battements`
      : `${step.hr.low} à ${step.hr.high} battements`;
  return head ? `${head}, ${beats}` : beats;
}

/** Spoken lengths: short words the phone's French voice reads naturally. */
export function spokenDuration(seconds: number): string {
  const total = Math.round(seconds);
  if (total < 60) return `${total} secondes`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  const head = `${minutes} minute${minutes > 1 ? 's' : ''}`;
  return rest === 0 ? head : `${head} ${rest} seconde${rest > 1 ? 's' : ''}`;
}

export function spokenPower(step: WorkoutStep): string {
  // A session built on the heart: the zone is the target, and it is said.
  if (step.power === null) return spokenHeart(step) ?? 'puissance libre';
  const end = step.powerEnd ?? step.power;
  if (Math.abs(end - step.power) < 5) return `${Math.round(step.power)} watts`;
  const mean = Math.round((step.power + end) / 2);
  return `de ${Math.round(step.power)} à ${Math.round(end)} watts, moyenne ${mean} watts`;
}

/** What the voice says when a block starts. */
export function describeStep(step: WorkoutStep, index: number, total: number): string {
  const head = `Bloc ${index + 1} sur ${total} : ${spokenDuration(step.duration)}`;
  const cadence = step.cadence ? `, cadence ${Math.round(step.cadence)}` : '';
  return `${head}, ${spokenPower(step)}${cadence}.`;
}

export interface WorkoutListener {
  /** A sentence to say out loud; the caller decides whether voice is on. */
  announce(text: string): void;
}

/**
 * Plays a workout against the ride: the clock runs with the ride and only a
 * pause stops it, even at 0 rpm or 0 W; the target power of the current block
 * drives the resistance, and the next block is announced 10 seconds before the
 * change, with a 3-2-1 countdown.
 */
export class WorkoutRunner {
  index = -1;
  remaining = 0;
  active = false;
  finished = false;
  /**
   * Mode ERG : la cible du bloc impose la puissance. Retiré, la cible reste
   * affichée mais ne règle plus la résistance (pente et braquet pilotent).
   */
  erg = true;
  /** The 10-second warning has been said for this block. */
  private warned = false;
  /** Last countdown number said (4 = none yet). */
  private counted = 4;

  constructor(
    readonly workout: Workout,
    private physics: RidePhysics,
    private listener: WorkoutListener,
  ) {}

  get step(): WorkoutStep | null {
    return this.workout.steps[this.index] ?? null;
  }

  get nextStep(): WorkoutStep | null {
    return this.workout.steps[this.index + 1] ?? null;
  }

  /** Watts the program asks for right now (a ramp moves it during the block). */
  get targetPower(): number | null {
    const step = this.step;
    if (!step || step.power === null) return null;
    const end = step.powerEnd ?? step.power;
    if (end === step.power) return Math.round(step.power);
    const progress =
      step.duration > 0 ? clamp(1 - this.remaining / step.duration, 0, 1) : 1;
    return Math.round(step.power + (end - step.power) * progress);
  }

  /** Part of the current block already ridden, 0..1. */
  get progress(): number {
    const step = this.step;
    if (!step || step.duration <= 0) return 0;
    return clamp(1 - this.remaining / step.duration, 0, 1);
  }

  start(): void {
    this.active = true;
    this.finished = false;
    this.begin(0);
  }

  /** Block and time left, kept on the phone to resume the session as it was. */
  snapshot(): { index: number; remaining: number } {
    return { index: this.index, remaining: this.remaining };
  }

  /** Resume at the saved block without announcing it again. */
  restore(index: number, remaining: number): void {
    const step = this.workout.steps[index];
    if (!step) {
      this.start();
      return;
    }
    this.active = true;
    this.finished = false;
    this.index = index;
    this.remaining = Number.isFinite(remaining)
      ? clamp(remaining, 0.1, step.duration)
      : step.duration;
    this.warned = true;
    this.counted = 4;
    this.applyTarget();
  }

  stop(): void {
    this.active = false;
  }

  /**
   * Passer tout de suite au bloc suivant ; sur le dernier bloc, la séance se
   * termine. Le bloc sauté reste dans le journal avec le temps réellement
   * roulé, que le résumé affichera comme incomplet.
   */
  skip(): void {
    if (!this.active || this.finished) return;
    if (this.index + 1 < this.workout.steps.length) this.begin(this.index + 1);
    else this.finish();
  }

  /** Called every frame: the clock runs with the ride, and a pause stops it. */
  update(dt: number): void {
    if (!this.active || this.finished) return;
    const step = this.step;
    if (!step) return;

    if (this.physics.running) {
      this.remaining -= dt;
      this.applyTarget();
      // The next block is announced 10 s ahead; a very short block would only
      // repeat the announcement just made for the current one.
      if (!this.warned && this.nextStep && step.duration > 12 && this.remaining <= 10 && this.remaining > 0) {
        this.warned = true;
        const next = this.nextStep;
        const words = describeStep(next, this.index + 1, this.workout.steps.length);
        this.listener.announce(`Dans 10 secondes, ${lowerFirst(words)}`);
      }
      const left = Math.ceil(this.remaining);
      if (this.nextStep && left <= 3 && left >= 1 && left < this.counted) {
        this.counted = left;
        this.listener.announce(String(left));
      }
    }

    if (this.remaining <= 0) {
      if (this.index + 1 < this.workout.steps.length) this.begin(this.index + 1);
      else this.finish();
    }
  }

  private begin(index: number): void {
    const step = this.workout.steps[index];
    if (!step) {
      this.finish();
      return;
    }
    this.index = index;
    this.remaining = step.duration;
    this.warned = false;
    this.counted = 4;
    this.applyTarget();
    this.listener.announce(describeStep(step, index, this.workout.steps.length));
  }

  private finish(): void {
    this.active = false;
    this.finished = true;
    this.remaining = 0;
    this.listener.announce('Entraînement terminé. Bravo.');
  }

  private applyTarget(): void {
    const power = this.targetPower;
    // On a home trainer the measured watts stay the truth: the block's target
    // goes to the trainer as ERG (0x05) and must not replace what the rider
    // really produces in the HUD and the averages. When ERG is off, the block
    // only shows its target: the slope and the gear drive the resistance.
    if (power !== null && this.erg && !this.physics.powerFromHardware) {
      this.physics.power = clamp(power, 0, 600);
    }
  }
}

function lowerFirst(text: string): string {
  return text.length === 0 ? text : text[0].toLowerCase() + text.slice(1);
}
