// Checks for resuming a ride: the saved ride must give back the counters, the
// session block and its time left, and refuse an unreadable record.

import { RidePhysics, RidePhysicsSnapshot } from '../src/physics';
import { readStoredRide, SavedRide } from '../src/ridestore';
import { Workout, WorkoutRunner } from '../src/workout';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`reprise : ${message}`);
}

function step(duration: number, power: number) {
  return {
    duration,
    power,
    powerEnd: null,
    cadence: null,
    hr: null,
    hrZone: null,
    text: '',
  };
}

const workout: Workout = {
  name: 'Fractionné test',
  duration: 90,
  ftp: 250,
  steps: [step(60, 200), step(30, 300)],
};

export function runResumeChecks(): void {
  // --- Physics counters survive a snapshot and restore ---------------------
  const before = new RidePhysics();
  before.running = true;
  before.power = 240;
  before.shiftGear(2);
  for (let i = 0; i < 120; i++) before.update(0.5, 3, 500 + i * 0.1);
  before.addElevationDelta(25);
  const snapshot: RidePhysicsSnapshot = before.snapshot();
  const after = new RidePhysics();
  after.restore(JSON.parse(JSON.stringify(snapshot)) as RidePhysicsSnapshot);
  check(Math.abs(after.distance - before.distance) < 1e-6, 'distance perdue');
  check(Math.abs(after.time - before.time) < 1e-6, 'minuterie perdue');
  check(Math.abs(after.elevationGain - before.elevationGain) < 1e-6, 'D+ perdu');
  check(after.gear === before.gear, 'braquet perdu');
  check(after.maxPower === before.maxPower, 'puissance max perdue');
  check(Math.abs(after.avgPower - before.avgPower) < 1e-6, 'puissance moyenne perdue');
  const broken = new RidePhysics();
  broken.restore({ ...snapshot, distance: Number.NaN, gearIndex: 999 } as RidePhysicsSnapshot);
  check(broken.distance === 0 && broken.gear === broken.gearCount, 'valeurs abîmées mal gardées');

  // --- Session: same block and time left, without starting over -----------
  const physics = new RidePhysics();
  physics.running = true;
  const runner = new WorkoutRunner(workout, physics, { announce: () => {} });
  runner.start();
  runner.update(20);
  const state = runner.snapshot();
  check(state.index === 0 && Math.abs(state.remaining - 40) < 1e-6, 'bloc ou temps restant faux');
  const resumed = new WorkoutRunner(workout, physics, { announce: () => {} });
  resumed.restore(state.index, state.remaining);
  check(resumed.active && !resumed.finished, 'séance reprise inactive');
  check(resumed.index === 0 && Math.abs(resumed.remaining - 40) < 1e-6, 'reprise au mauvais endroit');
  check(resumed.targetPower === 200, 'cible du bloc perdue');
  resumed.update(40);
  check(resumed.index === 1 && resumed.targetPower === 300, 'bloc suivant non atteint');
  resumed.update(30);
  check(resumed.finished, 'fin de séance non détectée');

  // --- Saved record: good one read, damaged ones refused -------------------
  const good: SavedRide = {
    version: 1,
    savedAt: Date.now(),
    lon: 6.63,
    lat: 46.52,
    bearing: 120,
    radius: 1200,
    physics: snapshot,
    track: [{ lon: 6.63, lat: 46.52, ele: 500, time: Date.now() }],
    workout: {
      workout,
      index: 0,
      remaining: 40,
      log: [{ duration: 60, power: 200, powerEnd: null, done: 20, watts: 4800 }],
      name: workout.name,
      duration: 90,
      blocks: 2,
      pending: null,
    },
    destination: null,
    route: null,
    laps: {
      intervals: [{ start: Date.now() - 60_000, end: Date.now() - 30_000 }],
      openStart: null,
    },
  };
  check(readStoredRide(JSON.parse(JSON.stringify(good))) !== null, 'balade valide refusée');
  check(
    readStoredRide({ ...good, laps: { intervals: 'x', openStart: null } }) === null,
    'intervalles abîmés acceptés',
  );
  check(
    readStoredRide({ ...good, laps: { intervals: [{ start: 2, end: 1 }], openStart: null } }) === null,
    'intervalle à l’envers accepté',
  );
  check(readStoredRide({ ...good, version: 2 }) === null, 'version inconnue acceptée');
  check(readStoredRide({ ...good, lat: Number.NaN }) === null, 'latitude abîmée acceptée');
  check(readStoredRide({ ...good, track: 'x' }) === null, 'trace abîmée acceptée');
  check(readStoredRide(null) === null, 'enregistrement vide accepté');

  console.log('reprise : OK (compteurs, séance au bloc près, enregistrement vérifié)');
}
