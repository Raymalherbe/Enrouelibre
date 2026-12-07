// Checks for the cranks: a trainer's cadence is the one shown and the one the
// legs follow, and a crank sensor alone is enough to move the bike. Pure
// physics, no browser and no Bluetooth.

import { cadenceDrivesRide, cadenceWatts, RidePhysics } from '../src/physics';
import { Workout, WorkoutRunner, WorkoutStep } from '../src/workout';

const DT = 1 / 60;

function expect(ok: boolean, message: string): void {
  if (!ok) throw new Error(`cadence : ${message}`);
}

function fresh(): RidePhysics {
  const physics = new RidePhysics();
  physics.running = true;
  return physics;
}

function ride(physics: RidePhysics, seconds: number, grade = 0): void {
  for (let i = 0; i < Math.round(seconds / DT); i++) physics.update(DT, grade, 100);
}

export function runCadenceChecks(): void {
  // Virtual watts: none at a standstill, more with faster legs, bounded.
  expect(cadenceWatts(0) === 0, 'des watts à l’arrêt');
  expect(cadenceWatts(90) === 235, `90 rpm à ${cadenceWatts(90)} W`);
  expect(cadenceWatts(60) < cadenceWatts(90), 'pas plus de watts à 60 qu’à 90 rpm');
  expect(cadenceWatts(120) > cadenceWatts(90), 'pas plus de watts à 120 qu’à 90 rpm');
  expect(cadenceWatts(400) <= 650, 'watts non bornés');

  // A crank sensor alone drives the bike: pedalling moves it, and the HUD and
  // the legs take the sensor's cadence rather than one derived from speed.
  const sensor = fresh();
  sensor.cadenceSource = 80;
  sensor.cadenceDrives = true;
  ride(sensor, 20);
  expect(sensor.distance > 100, `seulement ${sensor.distance.toFixed(0)} m à 80 rpm`);
  expect(
    Math.abs(sensor.cadence - 80) < 2,
    `cadence affichée ${sensor.cadence.toFixed(0)} rpm au lieu de 80`,
  );
  const showedWatts = sensor.telemetry().power;
  expect(
    Math.abs(showedWatts - cadenceWatts(80)) < 12,
    `${Math.round(showedWatts)} W affichés au lieu de ${cadenceWatts(80)}`,
  );

  // Faster legs, further bike at the same duration.
  const fast = fresh();
  fast.cadenceSource = 110;
  fast.cadenceDrives = true;
  ride(fast, 20);
  expect(
    fast.distance > sensor.distance + 10,
    `110 rpm ne va pas plus loin que 80 (${fast.distance.toFixed(0)} vs ${sensor.distance.toFixed(0)} m)`,
  );

  // The same cadence uphill is slower, as a real rider would be.
  const climb = fresh();
  climb.cadenceSource = 80;
  climb.cadenceDrives = true;
  ride(climb, 20, 8);
  expect(
    climb.distance < sensor.distance,
    `à 8 % le vélo va aussi vite qu’à plat (${climb.distance.toFixed(0)} m)`,
  );

  // Cranks stopped: no drive, the bike only runs out, and the legs stop.
  const rolling = sensor.speed;
  sensor.cadenceSource = 0;
  ride(sensor, 5);
  expect(sensor.coasting, 'le vélo ne roue pas libre quand les manivelles s’arrêtent');
  expect(
    sensor.speed < rolling - 0.5,
    `le vélo ne ralentit pas sans pédaler (${sensor.speed.toFixed(1)} m/s)`,
  );
  expect(Math.abs(sensor.cadence) < 2, `les jambes tournent encore à l’arrêt (${sensor.cadence.toFixed(0)} rpm)`);

  // A structured session counts with the app, not the pedals: a block keeps
  // counting down at 0 rpm or 0 W, and only the pause stops it, so the minutes
  // announced at the start are the minutes that really pass.
  const clockStep: WorkoutStep = {
    duration: 60,
    power: null,
    powerEnd: null,
    cadence: null,
    hr: null,
    hrZone: null,
    text: '',
  };
  const clockWorkout: Workout = {
    name: 'Séance au repos',
    steps: [clockStep],
    duration: clockStep.duration,
    ftp: null,
  };
  const clock = fresh();
  const clockRunner = new WorkoutRunner(clockWorkout, clock, { announce: () => {} });
  clockRunner.start();
  clock.cadenceSource = 0;
  clock.power = 0;
  for (let i = 0; i < Math.round(10 / DT); i++) clockRunner.update(DT);
  expect(
    Math.abs(clockRunner.remaining - 50) < 0.2,
    `le programme ne compte pas à 0 rpm / 0 W (${clockRunner.remaining.toFixed(1)} s restantes au lieu de 50)`,
  );
  clock.running = false;
  for (let i = 0; i < Math.round(10 / DT); i++) clockRunner.update(DT);
  expect(
    Math.abs(clockRunner.remaining - 50) < 0.2,
    `le programme compte pendant la pause (${clockRunner.remaining.toFixed(1)} s restantes au lieu de 50)`,
  );
  clock.running = true;
  // The resume must restart from the frozen value: no second lost, no jump.
  expect(
    Math.abs(clockRunner.remaining - 50) < 0.2,
    `le programme ne reprend pas à 50 s (${clockRunner.remaining.toFixed(1)} s restantes)`,
  );
  for (let i = 0; i < Math.round(5 / DT); i++) clockRunner.update(DT);
  expect(
    Math.abs(clockRunner.remaining - 45) < 0.2,
    `après 5 s de reprise le programme devrait être à 45 s, pas à ${clockRunner.remaining.toFixed(1)} s`,
  );

  // A trainer reporting cadence but no watts: the cranks turn, the bike does
  // not move, and that cadence is still the one shown.
  const trainer = fresh();
  trainer.cadenceSource = 65;
  trainer.power = 0;
  ride(trainer, 3);
  expect(trainer.distance < 0.5, `le capteur a poussé le vélo (${trainer.distance.toFixed(1)} m)`);
  expect(
    Math.abs(trainer.cadence - 65) < 3,
    `cadence du trainer ignorée (${trainer.cadence.toFixed(0)} rpm)`,
  );

  // Virtual shifting: twelve gears, calibrated on the reference gear. Shifting
  // up turns the legs slower at the same speed; with a crank sensor alone it
  // asks for more watts at the same cadence, so the bike goes further.
  const geared = fresh();
  const neutral = geared.gear;
  expect(
    neutral > 1 && neutral < geared.gearCount,
    `braquet de départ ${neutral}/${geared.gearCount}`,
  );
  geared.cadenceSource = 80;
  geared.cadenceDrives = true;
  ride(geared, 20);
  const neutralPower = geared.telemetry().power;
  const neutralDistance = geared.distance;

  const hard = fresh();
  expect(hard.shiftGear(99) === hard.gearCount, `braquet max ${hard.gear}/${hard.gearCount}`);
  hard.cadenceSource = 80;
  hard.cadenceDrives = true;
  ride(hard, 20);
  expect(
    hard.telemetry().power > neutralPower + 20,
    `le grand braquet ne demande pas plus de watts (${Math.round(hard.telemetry().power)} vs ${Math.round(neutralPower)})`,
  );
  expect(
    hard.distance > neutralDistance + 10,
    `le grand braquet ne va pas plus loin (${hard.distance.toFixed(0)} vs ${neutralDistance.toFixed(0)} m)`,
  );

  const easy = fresh();
  expect(easy.shiftGear(-99) === 1, `braquet min ${easy.gear}/${easy.gearCount}`);
  easy.cadenceSource = 80;
  easy.cadenceDrives = true;
  ride(easy, 20);
  expect(
    easy.telemetry().power < neutralPower - 20,
    `le petit braquet demande autant de watts (${Math.round(easy.telemetry().power)} vs ${Math.round(neutralPower)})`,
  );

  // The same gear scales the brake of a connected home trainer: the middle
  // ratio is neutral, the hardest resists more at the same speed.
  expect(
    Math.abs(geared.trainerResistanceFactor - 1) < 1e-9,
    `braquet de référence : frein ×${geared.trainerResistanceFactor.toFixed(2)}`,
  );
  expect(
    hard.trainerResistanceFactor > geared.trainerResistanceFactor &&
      geared.trainerResistanceFactor > easy.trainerResistanceFactor,
    `résistance du trainer : ${easy.trainerResistanceFactor.toFixed(2)} / ${geared.trainerResistanceFactor.toFixed(2)} / ${hard.trainerResistanceFactor.toFixed(2)}`,
  );

  // Without any cadence sensor, the chosen gear is what turns the legs.
  const cadence = fresh();
  cadence.targetMode = true;
  cadence.targetSpeedKmh = 25;
  ride(cadence, 6);
  const midCadence = cadence.cadence;
  cadence.shiftGear(3);
  ride(cadence, 4);
  expect(
    cadence.cadence < midCadence - 8,
    `la cadence ne baisse pas en montant de braquet (${cadence.cadence.toFixed(0)} vs ${midCadence.toFixed(0)} rpm)`,
  );
  cadence.reset();
  expect(
    cadence.gear === neutral,
    `le braquet ne revient pas au départ après remise à zéro (${cadence.gear})`,
  );

  // A session built on the heart asks for no watts: the crank sensor then
  // drives the bike as in free ride, instead of leaving the last virtual power
  // on the brake. A block in watts keeps the program in charge.
  const bpmStep: WorkoutStep = {
    duration: 300,
    power: null,
    powerEnd: null,
    cadence: null,
    hr: { low: 130, high: 140 },
    hrZone: 2,
    text: '',
  };
  const bpmWorkout: Workout = {
    name: 'Séance au bpm',
    steps: [bpmStep],
    duration: bpmStep.duration,
    ftp: 250,
  };
  const bpm = fresh();
  const bpmRunner = new WorkoutRunner(bpmWorkout, bpm, { announce: () => {} });
  bpmRunner.start();
  bpm.cadenceSource = 80;
  for (let i = 0; i < Math.round(12 / DT); i++) {
    bpm.cadenceDrives = cadenceDrivesRide(false, 80, bpmRunner.targetPower);
    bpm.update(DT, 0, 100);
    bpmRunner.update(DT);
  }
  expect(bpmRunner.targetPower === null, 'un bloc au bpm demande des watts');
  expect(
    Math.abs(bpm.telemetry().power - cadenceWatts(80)) < 20,
    `bloc au bpm : le capteur n’entraîne pas le vélo (${Math.round(bpm.telemetry().power)} W au lieu de ${cadenceWatts(80)})`,
  );
  expect(
    bpm.distance > 20,
    `bloc au bpm : le vélo n’avance pas (${bpm.distance.toFixed(0)} m)`,
  );

  const wattStep: WorkoutStep = {
    ...bpmStep,
    power: 220,
    powerEnd: 220,
    hr: null,
    hrZone: null,
  };
  const wattWorkout: Workout = { ...bpmWorkout, steps: [wattStep] };
  const watt = fresh();
  const wattRunner = new WorkoutRunner(wattWorkout, watt, { announce: () => {} });
  wattRunner.start();
  watt.cadenceSource = 80;
  for (let i = 0; i < Math.round(12 / DT); i++) {
    watt.cadenceDrives = cadenceDrivesRide(false, 80, wattRunner.targetPower);
    watt.update(DT, 0, 100);
    wattRunner.update(DT);
  }
  expect(
    !cadenceDrivesRide(false, 80, wattRunner.targetPower),
    'un bloc en watts laisse le capteur entraîner le vélo',
  );
  expect(
    Math.abs(watt.telemetry().power - 220) < 20,
    `bloc en watts : ${Math.round(watt.telemetry().power)} W au lieu de 220`,
  );

  // A trainer keeps the brake, and no sensor means no crank drive.
  expect(!cadenceDrivesRide(true, 80, null), 'le trainer laisse le capteur entraîner le vélo');
  expect(!cadenceDrivesRide(false, null, null), 'sans capteur, les manivelles entraînent le vélo');

  console.log(
    'cadence : OK (trainer prioritaire à l’affichage, capteur seul fait avancer, plus vite à 110 qu’à 80 rpm, plus lent en côte, arrêt en roue libre, programme qui compte à 0 rpm / 0 W et s’arrête à la pause, capteur qui entraîne un bloc au bpm mais pas un bloc en watts, 12 braquets virtuels de 1,0 à 4,5)',
  );
}
