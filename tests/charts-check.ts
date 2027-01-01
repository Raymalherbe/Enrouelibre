// Checks for the ride charts: samples built from the track, slope, speed,
// power, cadence, heart rate, and the time spent in each power and heart zone.

import { buildRideChart, heartZoneBands, powerZoneBands, rideZoneTimes } from '../src/ridechart';
import { normalizeRider } from '../src/rider';
import type { TrackPoint } from '../src/gpx';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`graphiques : ${message}`);
}

export function runChartChecks(): void {
  const t0 = Date.UTC(2026, 11, 4, 10, 0, 0);
  const points: TrackPoint[] = [
    { lon: 0, lat: 0, ele: 100, time: t0, power: 100, cadence: 80, heartRate: 120 },
    { lon: 0.000045, lat: 0, ele: 101, time: t0 + 10000, power: 250, cadence: 90, heartRate: 150 },
    { lon: 0.00009, lat: 0, ele: 102, time: t0 + 20000, power: 250, cadence: 90, heartRate: 180 },
  ];

  const chart = buildRideChart(points);
  check(chart.samples.length === 3, `${chart.samples.length} points au lieu de 3`);
  check(chart.distance > 9 && chart.distance < 11, 'distance totale fausse');
  check(chart.samples[1].t === 10, 'temps du deuxième point faux');
  check(chart.samples[0].speed > 1 && chart.samples[0].speed < 3, 'vitesse du premier point fausse');
  check(chart.samples[1].grade > 2 && chart.samples[1].grade < 30, 'pente du profil fausse');
  check(chart.hasPower && chart.hasCadence && chart.hasHeart, 'capteurs non détectés');
  check(chart.minEle === 100 && chart.maxEle === 102, 'bornes d’altitude fausses');
  check(buildRideChart([points[0]]).samples.length === 0, 'un seul point ne doit pas faire de graphique');

  const profile = normalizeRider({ ftpW: 250, fcMax: 190 });
  const bands = powerZoneBands(250);
  check(bands.length === 7, `${bands.length} zones de puissance au lieu de 7`);
  check(bands[0].high === 138, 'première borne de puissance fausse');
  check(bands[3].range === '225–263 W', `libellé de la zone 4 faux (${bands[3].range})`);
  check(bands[6].high === null, 'dernière zone de puissance bornée');
  const heartBands = heartZoneBands(190);
  check(heartBands.length === 6 && heartBands[0].name === 'Sous Z1', 'zones de cœur incomplètes');
  check(heartBands[0].high === 95, 'borne basse du cœur fausse');

  // 10 s at 100 W (40 % FTP, Z1), then 10 s at 250 W (100 % FTP, Z4).
  const zones = rideZoneTimes(chart, profile);
  check(zones.power.length === 7, 'zones de puissance absentes');
  check(Math.abs(zones.power[0].seconds - 10) < 1e-6, 'temps en Z1 de puissance faux');
  check(Math.abs(zones.power[3].seconds - 10) < 1e-6, 'temps en Z4 de puissance faux');
  check(Math.abs(zones.power[0].share - 50) < 1e-6, 'part de la Z1 fausse');
  check(zones.heart !== null, 'zones de cœur absentes');
  // 120 bpm is Z2 (114–133), 150 bpm is Z3 (133–152) for a 190 bpm max.
  check(
    zones.heart !== null && Math.abs(zones.heart[2].seconds - 10) < 1e-6,
    'temps en zone 2 de cœur faux',
  );
  check(
    zones.heart !== null && Math.abs(zones.heart[3].seconds - 10) < 1e-6,
    'temps en zone 3 de cœur faux',
  );

  // No heart belt: no heart curve and no heart zones, never invented.
  const bare = buildRideChart(points.map((point) => ({ ...point, heartRate: undefined })));
  check(!bare.hasHeart, 'cœur détecté sans valeurs');
  check(rideZoneTimes(bare, profile).heart === null, 'zones de cœur inventées sans capteur');
  check(rideZoneTimes(bare, profile).power.length === 7, 'zones de puissance perdues sans cœur');

  console.log(
    'graphiques : OK (profil, vitesse, puissance, cadence, cœur et temps par zones)',
  );
}
