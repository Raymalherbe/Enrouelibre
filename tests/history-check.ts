// Checks for the finished-ride history: a valid entry is read back whole and
// damaged records are refused.

import { readHistoryEntry, RideHistoryEntry } from '../src/history';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`historique : ${message}`);
}

export function runHistoryChecks(): void {
  const now = Date.now();
  const good: RideHistoryEntry = {
    version: 1,
    id: '1',
    stats: [
      { label: 'Durée', value: '10:00' },
      { label: 'Distance', value: '4,20 km' },
    ],
    workout: null,
    metrics: {
      start: now - 600_000,
      duration: 600,
      distance: 4200,
      elevationGain: 85,
      avgPower: 180,
      maxPower: 320,
      avgCadence: 82,
      maxCadence: 104,
      maxSpeed: 11.5,
    },
    track: [{ lon: 6.03, lat: 45.05, ele: 720, time: now - 600_000, heartRate: 138 }],
    place: 'Bourg-d’Oisans',
    laps: [
      { start: now - 300_000, end: now - 200_000, kind: 'interval', number: 1 },
      { start: now - 200_000, end: now - 100_000, kind: 'lap' },
    ],
  };
  check(readHistoryEntry(JSON.parse(JSON.stringify(good)) as unknown) !== null, 'sortie valide refusée');
  check(readHistoryEntry({ ...good, version: 2 }) === null, 'version inconnue acceptée');
  check(readHistoryEntry({ ...good, id: '' }) === null, 'identifiant vide accepté');
  check(
    readHistoryEntry({ ...good, metrics: { ...good.metrics, distance: Number.NaN } }) === null,
    'distance abîmée acceptée',
  );
  check(readHistoryEntry({ ...good, metrics: { ...good.metrics, start: 'hier' } }) === null, 'date abîmée acceptée');
  check(readHistoryEntry({ ...good, track: 'x' }) === null, 'trace abîmée acceptée');
  check(readHistoryEntry({ ...good, stats: null }) === null, 'statistiques abîmées acceptées');
  check(readHistoryEntry({ ...good, place: 42 }) === null, 'lieu abîmé accepté');
  check(readHistoryEntry({ ...good, laps: 'x' }) === null, 'tours abîmés acceptés');
  check(
    readHistoryEntry({ ...good, laps: [{ start: 10, end: 5, kind: 'interval' }] }) === null,
    'tour à l’envers accepté',
  );
  const relu = readHistoryEntry(JSON.parse(JSON.stringify(good)) as unknown);
  check(relu?.laps?.length === 2 && relu.laps[0].number === 1, 'tours relus faux');
  check(readHistoryEntry(null) === null, 'enregistrement vide accepté');

  console.log('historique : OK (sortie valide relue, tours relus, enregistrements abîmés refusés)');
}
