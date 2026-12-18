// Headless checks for intervals.icu structured workouts: the blocks read from
// `workout_doc` (FTP percentages, resolved watts, ramps, repeat groups), the
// numbers spoken, and the runner that drives the resistance with its 10-second
// and 3-2-1 announcements. No network and no browser.

import type { IcuEvent } from '../src/intervals';
import { RidePhysics } from '../src/physics';
import {
  buildWorkout,
  describeStep,
  estimatedHeart,
  formatStepDuration,
  formatStepHeart,
  formatStepPower,
  formatStepTarget,
  spokenDuration,
  WorkoutRunner,
} from '../src/workout';

export function runWorkoutChecks(): void {
  const event: IcuEvent = {
    name: 'Seuil 3 x 8',
    category: 'WORKOUT',
    type: 'Ride',
    workout_doc: {
      ftp: 250,
      steps: [
        { duration: 600, power: { value: 55, units: '%ftp' } },
        {
          reps: 3,
          steps: [
            { duration: 480, power: { start: 95, end: 100, units: '%ftp' } },
            { duration: 240, power: { value: 50, units: '%ftp' } },
          ],
        },
        // Resolved watts win over the percentage and keep the ramp.
        {
          duration: 300,
          power: { value: 80, units: '%ftp' },
          _power: { value: 200, start: 180, end: 220 },
        },
        { duration: 30, power: { value: 45, units: '%ftp' } },
      ],
    },
  };

  const workout = buildWorkout(event);
  if (!workout) throw new Error('entraînement : la séance structurée n’a pas été lue');
  if (workout.steps.length !== 9) {
    throw new Error(`entraînement : ${workout.steps.length} blocs au lieu de 9 (reps mal dépliées)`);
  }
  if (workout.duration !== 3090) {
    throw new Error(`entraînement : durée ${workout.duration} s au lieu de 3090`);
  }
  if (workout.ftp !== 250) throw new Error('entraînement : FTP non reprise');

  const warmup = workout.steps[0];
  if (warmup.power !== 138) {
    throw new Error(`entraînement : 55 % de 250 W donné à ${warmup.power} W`);
  }
  const ramp = workout.steps[1];
  if (ramp.power !== 238 || ramp.powerEnd !== 250) {
    throw new Error(`entraînement : rampe ${ramp.power}–${ramp.powerEnd} au lieu de 238–250`);
  }
  const resolved = workout.steps[7];
  if (resolved.power !== 180 || resolved.powerEnd !== 220) {
    throw new Error(`entraînement : _power ignoré (${resolved.power}–${resolved.powerEnd})`);
  }

  if (formatStepPower(warmup) !== '138 W' || formatStepPower(resolved) !== '180–220 W') {
    throw new Error('entraînement : puissance cible mal affichée');
  }
  if (formatStepDuration(3090) !== '51 min 30' || formatStepDuration(30) !== '30 s') {
    throw new Error('entraînement : durée de bloc mal affichée');
  }
  if (spokenDuration(600) !== '10 minutes' || spokenDuration(90) !== '1 minute 30 secondes') {
    throw new Error('entraînement : durée annoncée illisible');
  }
  if (describeStep(warmup, 0, 9) !== 'Bloc 1 sur 9 : 10 minutes, 138 watts.') {
    throw new Error(`entraînement : annonce « ${describeStep(warmup, 0, 9)} »`);
  }

  // Without any power target the program leaves the resistance alone.
  const free = buildWorkout({ name: 'Libre', workout_doc: { steps: [{ duration: 60 }] } });
  if (!free || free.steps[0].power !== null) {
    throw new Error('entraînement : un bloc sans cible ne doit pas imposer de watts');
  }

  // A session built on the heart: intervals.icu sends the zone and the bpm, and
  // the zone is what the rider is asked to follow.
  const hrWorkout = buildWorkout({
    name: 'Endurance cardiaque',
    workout_doc: {
      ftp: 250,
      steps: [
        { duration: 600, hr: { value: 3, units: 'hr_zone' }, _hr: { start: 145, end: 160 } },
        {
          duration: 300,
          power: { value: 70, units: '%ftp' },
          hr: { value: 2, units: 'hr_zone' },
          _hr: { start: 130, end: 140 },
        },
      ],
    },
  });
  if (!hrWorkout) throw new Error('entraînement : la séance cardiaque n’a pas été lue');
  const hrStep = hrWorkout.steps[0];
  if (formatStepHeart(hrStep) !== 'Z3 · 145–160 bpm') {
    throw new Error(`entraînement : zone cardiaque « ${formatStepHeart(hrStep)} »`);
  }
  if (formatStepTarget(hrStep) !== 'Z3') {
    throw new Error(`entraînement : cible cardiaque « ${formatStepTarget(hrStep)} »`);
  }
  if (describeStep(hrStep, 0, 2) !== 'Bloc 1 sur 2 : 10 minutes, zone 3, 145 à 160 battements.') {
    throw new Error(`entraînement : annonce cardiaque « ${describeStep(hrStep, 0, 2)} »`);
  }
  const both = hrWorkout.steps[1];
  if (formatStepTarget(both) !== '175 W' || formatStepHeart(both) !== 'Z2 · 130–140 bpm') {
    throw new Error('entraînement : watts et zone cardiaque ensemble mal affichés');
  }

  // A power block, with no belt: its watts become an estimated heart band
  // (80 % of 250 W = power zone 3 = 70–80 % of a 190 bpm max).
  if (estimatedHeart(resolved, 250, 190) !== '≈ Z3 · 133–152 bpm estimé') {
    throw new Error(
      `entraînement : zone de FC estimée « ${estimatedHeart(resolved, 250, 190)} »`,
    );
  }
  if (estimatedHeart(hrStep, 250, 190) !== null) {
    throw new Error('entraînement : un bloc sans watts ne doit pas inventer de zone de FC');
  }
  if (estimatedHeart(warmup, null, 190) !== null || estimatedHeart(warmup, 250, null) !== null) {
    throw new Error('entraînement : la zone de FC estimée exige FTP et FC max');
  }

  // ---- Runner: clock, resistance, announcements ------------------------------
  const physics = new RidePhysics();
  physics.running = true;
  const said: string[] = [];
  const runner = new WorkoutRunner(workout, physics, { announce: (text) => said.push(text) });
  runner.start();

  if (said[0] !== 'Bloc 1 sur 9 : 10 minutes, 138 watts.') {
    throw new Error(`entraînement : premier bloc annoncé « ${said[0]} »`);
  }
  if (physics.power !== 138) {
    throw new Error(`entraînement : résistance à ${physics.power} W au lieu de 138 W`);
  }

  // No watts: the block keeps counting; only the ride's pause stops it.
  physics.power = 0;
  runner.update(5);
  if (Math.abs(runner.remaining - 595) > 1e-6) {
    throw new Error(`entraînement : le programme s’arrête à 0 W (${runner.remaining} s restantes au lieu de 595)`);
  }
  physics.running = false;
  runner.update(5);
  if (Math.abs(runner.remaining - 595) > 1e-6) {
    throw new Error('entraînement : le programme compte pendant la pause');
  }
  physics.running = true;

  // Ride the first block down to its last seconds.
  for (let t = 0; t < 590; t += 0.5) runner.update(0.5);
  const warnIndex = said.findIndex((line) => line.startsWith('Dans 10 secondes, bloc 2 sur 9'));
  if (warnIndex < 0) {
    throw new Error(`entraînement : bloc suivant non annoncé à 10 s (${said.slice(-3).join(' | ')})`);
  }

  for (let t = 0; t < 6; t += 0.5) runner.update(0.5);
  if (runner.index !== 1) {
    throw new Error(`entraînement : bloc ${runner.index + 1} au lieu du 2 après la fin du premier`);
  }
  const counts = ['3', '2', '1'].map((number) => said.indexOf(number, warnIndex));
  if (counts[0] < 0 || counts[1] <= counts[0] || counts[2] <= counts[1]) {
    throw new Error(`entraînement : décompte incomplet ou désordonné (${counts.join(', ')})`);
  }
  if (!said.some((line) => line === 'Bloc 2 sur 9 : 8 minutes, de 238 à 250 watts, moyenne 244 watts.')) {
    throw new Error('entraînement : le bloc suivant n’est pas annoncé à son démarrage');
  }

  // A ramp moves the target during the block.
  for (let t = 0; t < 240; t += 1) runner.update(1);
  const midRamp = runner.targetPower;
  if (midRamp === null || midRamp < 241 || midRamp > 248) {
    throw new Error(`entraînement : rampe à ${midRamp} W au milieu du bloc`);
  }
  if (physics.power !== midRamp) {
    throw new Error('entraînement : la résistance ne suit pas la rampe');
  }

  for (let i = 0; i < 20_000 && !runner.finished; i++) runner.update(1);
  if (!runner.finished) throw new Error('entraînement : la séance ne se termine jamais');
  if (said[said.length - 1] !== 'Entraînement terminé. Bravo.') {
    throw new Error(`entraînement : fin annoncée « ${said[said.length - 1]} »`);
  }

  // On a home trainer the measured power stays the truth: the block's target
  // goes to the trainer as ERG but never replaces the rider's real watts in
  // the HUD and the averages.
  const measuredPhysics = new RidePhysics();
  measuredPhysics.running = true;
  measuredPhysics.powerFromHardware = true;
  measuredPhysics.setMeasuredPower(205);
  const measuredRunner = new WorkoutRunner(workout, measuredPhysics, {
    announce: () => {},
  });
  measuredRunner.start();
  measuredRunner.update(1);
  if (measuredPhysics.power !== 205) {
    throw new Error(
      `entraînement : la cible a écrasé la puissance mesurée (${measuredPhysics.power} W au lieu de 205 W)`,
    );
  }
  if (measuredRunner.targetPower !== 138) {
    throw new Error(`entraînement : la cible ERG reste ${measuredRunner.targetPower} W au lieu de 138 W`);
  }

  // ERG can be turned off: the block target stays displayed (targetPower)
  // but does not impose the power any more (free power drives the bike).
  const freePhysics = new RidePhysics();
  freePhysics.running = true;
  freePhysics.power = 123;
  const freeWatts = (): number => freePhysics.power;
  const freeRunner = new WorkoutRunner(workout, freePhysics, { announce: () => {} });
  freeRunner.erg = false;
  freeRunner.start();
  freeRunner.update(1);
  if (freeWatts() !== 123) {
    throw new Error(
      `entraînement : ERG retiré mais la cible impose encore ${freeWatts()} W au lieu de 123 W`,
    );
  }
  if (freeRunner.targetPower !== 138) {
    throw new Error(`entraînement : la cible affichée tombe à ${freeRunner.targetPower} W sans ERG`);
  }
  freeRunner.erg = true;
  freeRunner.update(1);
  if (freeWatts() !== 138) {
    throw new Error(`entraînement : ERG remis n’impose pas 138 W (${freeWatts()} W)`);
  }

  // Skipping: the next block starts at once, its resistance is applied, and
  // skipping the last block ends the session.
  const skipPhysics = new RidePhysics();
  skipPhysics.running = true;
  const skipSaid: string[] = [];
  const skipper = new WorkoutRunner(workout, skipPhysics, {
    announce: (text) => skipSaid.push(text),
  });
  skipper.start();
  skipper.skip();
  if (skipper.index !== 1 || skipper.remaining !== workout.steps[1].duration) {
    throw new Error(
      `entraînement : saut au bloc ${skipper.index + 1} (${skipper.remaining} s restantes)`,
    );
  }
  if (skipPhysics.power !== 238) {
    throw new Error(`entraînement : résistance ${skipPhysics.power} W après le saut`);
  }
  if (!skipSaid.some((line) => line.startsWith('Bloc 2 sur 9'))) {
    throw new Error(`entraînement : bloc sauté non annoncé (${skipSaid.join(' | ')})`);
  }
  for (let i = 0; i < workout.steps.length && !skipper.finished; i++) skipper.skip();
  if (!skipper.finished || !skipSaid.includes('Entraînement terminé. Bravo.')) {
    throw new Error('entraînement : le dernier bloc sauté ne termine pas la séance');
  }

  console.log(
    'entraînement : OK (blocs, reps, %FTP et watts résolus, rampes, temps qui court à 0 W et s’arrête à la pause, résistance, annonce à 10 s, décompte 3-2-1, fin)',
  );
}
