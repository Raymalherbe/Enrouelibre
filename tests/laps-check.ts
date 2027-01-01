// Checks for the training laps: manual intervals and workout blocks cut the
// ride into consecutive laps, measured on the track and kept for the history.

import {
  averagePowerInSpan,
  buildRideLaps,
  hasTrainingLaps,
  intervalSummaries,
  measureLaps,
  readRideLaps,
} from '../src/laps';
import type { TrackPoint } from '../src/gpx';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`intervalles : ${message}`);
}

export function runLapChecks(): void {
  const t0 = Date.UTC(2026, 11, 4, 10, 0, 0);
  const points: TrackPoint[] = [
    { lon: 0, lat: 0, ele: 100, time: t0, power: 150, cadence: 80, heartRate: 120 },
    { lon: 0.000045, lat: 0, ele: 104, time: t0 + 5000, power: 300, cadence: 95, heartRate: 160 },
    { lon: 0.00009, lat: 0, ele: 108, time: t0 + 10000, power: 300, cadence: 95, heartRate: 165 },
    { lon: 0.000135, lat: 0, ele: 110, time: t0 + 15000, power: 200, cadence: 88, heartRate: 150 },
    { lon: 0.00018, lat: 0, ele: 112, time: t0 + 20000, power: 150, cadence: 80, heartRate: 130 },
  ];

  // An interval in the middle: before, interval, after.
  const laps = buildRideLaps(points[0].time, points[4].time, [
    { start: t0 + 5000, end: t0 + 15000 },
  ]);
  check(laps.length === 3, `${laps.length} tours au lieu de 3`);
  check(laps[0].kind === 'lap' && laps[2].kind === 'lap', 'tours de repos mal marqués');
  check(
    laps[1].kind === 'interval' &&
      laps[1].number === 1 &&
      laps[1].start === t0 + 5000 &&
      laps[1].end === t0 + 15000,
    'intervalle mal placé ou mal numéroté',
  );
  check(laps[0].start === t0 && laps[2].end === t0 + 20000, 'les tours ne couvrent pas la sortie');
  check(hasTrainingLaps(laps), 'intervalle non détecté comme tour de séance');
  check(
    buildRideLaps(t0, t0 + 20000).length === 0 && !hasTrainingLaps(buildRideLaps(t0, t0 + 20000)),
    'sortie sans intervalle découpée en tours',
  );

  // A manual interval inside a workout block wins over the block.
  const mixed = buildRideLaps(
    t0,
    t0 + 20000,
    [{ start: t0 + 5000, end: t0 + 10000 }],
    [{ start: t0, end: t0 + 15000 }],
  );
  check(
    mixed.some((lap) => lap.kind === 'interval' && lap.number === 1),
    'intervalle manuel perdu dans un bloc de séance',
  );
  check(
    mixed.filter((lap) => lap.kind === 'block').length === 2,
    'bloc de séance mal découpé autour de l’intervalle',
  );
  check(
    mixed[0].start === t0 && mixed[mixed.length - 1].end === t0 + 20000,
    'tours du bloc de séance incomplets',
  );

  // Overlapping intervals are trimmed, not dropped.
  const trimmed = buildRideLaps(t0, t0 + 20000, [
    { start: t0 + 5000, end: t0 + 12000 },
    { start: t0 + 9000, end: t0 + 15000 },
  ]);
  const intervals = trimmed.filter((lap) => lap.kind === 'interval');
  check(intervals.length === 2, 'intervalles qui se chevauchent mal gardés');
  check(
    intervals[0].end === t0 + 12000 && intervals[1].start === t0 + 12000,
    'chevauchement mal coupé',
  );

  // Figures of each lap.
  const measured = measureLaps(points, laps);
  check(measured.length === 3, 'tours non mesurés');
  check(Math.abs(measured[1].duration - 10) < 1e-6, 'durée de l’intervalle fausse');
  check(measured[1].distance > 9 && measured[1].distance < 11, 'distance de l’intervalle fausse');
  check(
    measured[1].avgPower !== null && Math.abs(measured[1].avgPower - 300) < 1e-6,
    'puissance moyenne de l’intervalle fausse',
  );
  check(
    measured[1].avgHeartRate !== null && Math.abs(measured[1].avgHeartRate - 162.5) < 1e-6,
    'cœur moyen de l’intervalle faux',
  );
  check(measured[1].maxHeartRate === 165, 'cœur maximal de l’intervalle faux');
  check(measured[1].elevationGain > 3.5, 'D+ de l’intervalle faux');

  const summary = intervalSummaries(points, laps);
  check(summary.length === 1, 'intervalle absent du résumé');
  check(summary[0].number === 1 && Math.abs(summary[0].duration - 10) < 1e-6, 'résumé d’intervalle faux');
  check(
    summary[0].avgPower !== null && Math.round(summary[0].avgPower) === 300,
    'puissance de l’intervalle dans le résumé fausse',
  );
  check(intervalSummaries(points, []).length === 0, 'intervalle inventé sans tour');

  // Live average of an interval: same time weighting as the summary, and
  // the last known value holds after the last tracked point.
  const live = averagePowerInSpan(points, t0 + 5000, t0 + 15000);
  check(live !== null && Math.abs(live - 300) < 1e-6, 'puissance moyenne en direct fausse');
  const partial = averagePowerInSpan(points, t0 + 5000, t0 + 10000);
  check(partial !== null && Math.abs(partial - 300) < 1e-6, 'puissance moyenne à mi-intervalle fausse');
  const tail = averagePowerInSpan(points, t0 + 20000, t0 + 30000);
  check(tail !== null && Math.abs(tail - 150) < 1e-6, 'puissance moyenne après le dernier point fausse');
  const spanAvg = averagePowerInSpan(points, t0 + 5000, t0 + 20000);
  check(
    spanAvg !== null && Math.abs(spanAvg - (300 * 5 + 300 * 5 + 200 * 5) / 15) < 1e-6,
    'puissance moyenne sur plusieurs points fausse',
  );
  check(averagePowerInSpan([], t0, t0 + 1000) === null, 'puissance inventée sans point');
  check(averagePowerInSpan(points, t0 + 10000, t0 + 5000) === null, 'intervalle à l’envers accepté');

  // Stored laps: a good list is read back, damaged ones are refused.
  check(readRideLaps(JSON.parse(JSON.stringify(laps)) as unknown) !== null, 'tours valides refusés');
  check(readRideLaps('x') === null, 'tours non tableau acceptés');
  check(
    readRideLaps([{ start: 10, end: 5, kind: 'interval' }]) === null,
    'tour à l’envers accepté',
  );
  check(readRideLaps([{ start: 0, end: 10, kind: 'autre' }]) === null, 'genre de tour inconnu accepté');
  check(readRideLaps([{ start: 0, end: 10, kind: 'interval', number: 'x' }]) === null, 'numéro abîmé accepté');

  console.log(
    'intervalles : OK (découpage, blocs de séance, mesures, résumé et relecture des tours)',
  );
}
