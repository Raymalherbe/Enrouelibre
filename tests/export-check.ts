// Checks for the Garmin downloads (FIT and TCX): the heart rate and the cadence
// are written point by point and in the lap and session totals, and the title
// « EnRoueLibre sortie virtuelle — lieu » is complete in both files.

import { fitFileName, GARMIN_TITLE, garminTitle, toFit } from '../src/fit';
import { heartRateStats, RideTrack, TrackPoint } from '../src/gpx';
import { buildRideLaps } from '../src/laps';
import { shortPlaceName } from '../src/osm';
import { tcxFileName, toTcx } from '../src/tcx';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`export Garmin : ${message}`);
}

interface FitMessage {
  num: number;
  values: Map<number, number | string>;
}

/** Minimal FIT reader: definitions and data messages, enough to read our own file. */
function readFit(bytes: Uint8Array): FitMessage[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = new TextDecoder();
  const definitions = new Map<
    number,
    { num: number; fields: { num: number; size: number; type: number }[] }
  >();
  const messages: FitMessage[] = [];
  let pos = bytes[0];
  const end = bytes.length - 2;
  while (pos < end) {
    const head = bytes[pos++];
    if (head & 0x40) {
      const local = head & 0x0f;
      pos += 1; // reserved
      const big = bytes[pos++] === 1;
      const num = view.getUint16(pos, !big);
      pos += 2;
      const count = bytes[pos++];
      const fields = [];
      for (let i = 0; i < count; i++) {
        fields.push({ num: bytes[pos], size: bytes[pos + 1], type: bytes[pos + 2] });
        pos += 3;
      }
      definitions.set(local, { num, fields });
      continue;
    }
    const def = definitions.get(head & 0x0f);
    check(def !== undefined, 'définition FIT absente');
    const values = new Map<number, number | string>();
    for (const field of def!.fields) {
      let value: number | string;
      if (field.type === 0x07) {
        let n = 0;
        while (n < field.size && bytes[pos + n] !== 0) n++;
        value = text.decode(bytes.subarray(pos, pos + n));
      } else if (field.size === 1) value = bytes[pos];
      else if (field.size === 2) value = view.getUint16(pos, true);
      else value = view.getUint32(pos, true);
      values.set(field.num, value);
      pos += field.size;
    }
    messages.push({ num: def!.num, values });
  }
  return messages;
}

export function runExportChecks(): void {
  const t0 = Date.UTC(2026, 11, 4, 10, 30, 0);
  const points: TrackPoint[] = [
    { lon: -1.5223, lat: 49.4772, ele: 112.4, time: t0, power: 180, cadence: 82, heartRate: 132 },
    { lon: -1.522, lat: 49.4775, ele: 114, time: t0 + 5000, power: 205, cadence: 88, heartRate: 148 },
    { lon: -1.5217, lat: 49.4778, ele: 115.5, time: t0 + 10000, power: 190, cadence: 85, heartRate: 141 },
  ];

  // The trace keeps the heart rate of each point, and the stats average it.
  const track = new RideTrack();
  track.add(-1.5223, 49.4772, 112.4, t0, { power: 180, cadence: 82, heartRate: 132 });
  check(track.points[0].heartRate === 132, 'fréquence cardiaque non gardée sur la trace');
  const heart = heartRateStats(points);
  check(heart !== null && heart.avg === 140 && heart.max === 148, 'moyenne ou maximum cardiaque faux');
  check(heartRateStats([{ lon: 0, lat: 0, ele: 0, time: t0 }]) === null, 'cœur inventé sans capteur');

  // Title with the place of the ride.
  check(GARMIN_TITLE === 'EnRoueLibre sortie virtuelle', 'titre Garmin inattendu');
  const title = garminTitle('Le Poiré');
  check(title === 'EnRoueLibre sortie virtuelle — Le Poiré', 'lieu absent du titre');
  check(garminTitle('') === GARMIN_TITLE && garminTitle() === GARMIN_TITLE, 'titre seul faux');
  check(shortPlaceName('Le Poiré, Morville, Manche') === 'Le Poiré', 'lieu mal raccourci');
  check(
    shortPlaceName("Bourg-d'Oisans — pied de l'Alpe d'Huez") === "Bourg-d'Oisans",
    'lieu du départ par défaut mal raccourci',
  );
  check(shortPlaceName('Ma position') === '', '« Ma position » pris pour un lieu');
  check(shortPlaceName('49.47718, -1.52230') === '', 'coordonnées prises pour un lieu');
  check(
    fitFileName(t0, 'Le Poiré') === 'EnRoueLibre sortie virtuelle — Le Poiré 2026-12-04 1030.fit',
    'nom de fichier FIT inattendu',
  );
  check(
    tcxFileName(t0, 'Le Poiré') === 'EnRoueLibre sortie virtuelle — Le Poiré 2026-12-04 1030.tcx',
    'nom de fichier TCX inattendu',
  );

  const ride = {
    points,
    start: t0,
    duration: 10,
    distance: 80,
    elevationGain: 3,
    avgPower: 190,
    maxPower: 205,
    avgCadence: 85,
    maxCadence: 88,
    maxSpeed: 6,
    place: 'Le Poiré',
  };

  // --- FIT: heart rate and cadence on every record, lap and session, title ---
  const fit = readFit(toFit(ride));
  const records = fit.filter((m) => m.num === 20);
  check(records.length === 3, `${records.length} enregistrements FIT au lieu de 3`);
  check(
    records[0].values.get(3) === 132 && records[1].values.get(3) === 148 && records[2].values.get(3) === 141,
    'fréquence cardiaque FIT absente ou fausse',
  );
  check(records[0].values.get(4) === 82 && records[1].values.get(4) === 88, 'cadence FIT absente ou fausse');
  const lap = fit.find((m) => m.num === 19);
  check(lap !== undefined, 'tour FIT absent');
  check(lap!.values.get(15) === 140 && lap!.values.get(16) === 148, 'cœur du tour FIT faux');
  check(lap!.values.get(17) === 85 && lap!.values.get(18) === 88, 'cadence du tour FIT fausse');
  const session = fit.find((m) => m.num === 18);
  check(session !== undefined, 'session FIT absente');
  check(session!.values.get(15) === 6000, 'vitesse maximale FIT décalée (champs décalés ?)');
  check(session!.values.get(16) === 140 && session!.values.get(17) === 148, 'cœur de la session FIT faux');
  check(session!.values.get(18) === 85 && session!.values.get(19) === 88, 'cadence de la session FIT fausse');
  check(session!.values.get(110) === title, 'titre de session FIT incomplet ou tronqué');
  const sport = fit.find((m) => m.num === 12);
  check(sport?.values.get(3) === title, 'titre du sport FIT incomplet ou tronqué');

  // Without a heart belt: FIT's « no value » (0xff), never a fake pulse.
  const noHr = points.map((point) => ({ ...point, heartRate: undefined }));
  const bareFit = readFit(toFit({ ...ride, points: noHr, place: undefined }));
  check(
    bareFit.filter((m) => m.num === 20).every((m) => m.values.get(3) === 0xff),
    'pouls inventé sans capteur dans le FIT',
  );
  const bareSession = bareFit.find((m) => m.num === 18);
  check(
    bareSession?.values.get(16) === 0xff && bareSession?.values.get(17) === 0xff,
    'cœur de session inventé sans capteur',
  );
  check(bareSession?.values.get(110) === GARMIN_TITLE, 'titre FIT sans lieu faux');

  // --- TCX: heart rate and cadence tags, schema order, title in Notes ---------
  const tcxRideBase = {
    name: title,
    points,
    start: t0,
    duration: 10,
    distance: 80,
    elevationGain: 3,
    avgPower: 190,
    avgCadence: 85,
    maxSpeed: 6,
  };
  const tcx = toTcx(tcxRideBase);
  check(tcx.includes(`<Notes>${title}</Notes>`), 'titre TCX absent des notes');
  check((tcx.match(/<HeartRateBpm>/g) ?? []).length === 3, 'fréquence cardiaque TCX absente');
  check(tcx.includes('<Value>132</Value>') && tcx.includes('<Value>148</Value>'), 'valeur cardiaque TCX fausse');
  const lapXml = tcx.slice(tcx.indexOf('<Lap '), tcx.indexOf('<Track>'));
  const order = [
    '<Calories>',
    '<AverageHeartRateBpm>',
    '<MaximumHeartRateBpm>',
    '<Intensity>',
    '<Cadence>85</Cadence>',
    '<TriggerMethod>',
  ].map((tag) => lapXml.indexOf(tag));
  check(order.every((index) => index >= 0), 'balise TCX du tour manquante');
  check(
    order.every((index, i) => i === 0 || index > order[i - 1]),
    'ordre du schéma TCX non respecté dans le tour',
  );
  const firstPoint = tcx.slice(tcx.indexOf('<Trackpoint>'), tcx.indexOf('</Trackpoint>'));
  check(
    firstPoint.includes('<HeartRateBpm>') &&
      firstPoint.indexOf('<HeartRateBpm>') < firstPoint.indexOf('<Cadence>'),
    'ordre du schéma TCX non respecté dans un point',
  );
  const plain = toTcx({
    name: GARMIN_TITLE,
    points: noHr,
    start: t0,
    duration: 10,
    distance: 80,
    elevationGain: 3,
    avgPower: 190,
    maxSpeed: 6,
  });
  check(!plain.includes('HeartRateBpm'), 'cœur inventé sans capteur dans le TCX');

  // --- training laps: an interval becomes its own lap in FIT and TCX -------
  const laps = buildRideLaps(t0, t0 + 10000, [{ start: t0 + 2500, end: t0 + 7500 }]);
  check(laps.length === 3, 'intervalle non découpé en trois tours');
  const lapFit = readFit(toFit({ ...ride, laps }));
  const fitLaps = lapFit.filter((m) => m.num === 19);
  check(fitLaps.length === 3, `${fitLaps.length} tours FIT au lieu de 3`);
  check(fitLaps[1].values.get(23) === 5, 'intervalle FIT non marqué comme intervalle');
  check(
    fitLaps[0].values.get(23) === 1 && fitLaps[2].values.get(23) === 1,
    'tours de repos FIT mal marqués',
  );
  const lapSession = lapFit.find((m) => m.num === 18);
  check(lapSession?.values.get(26) === 3, 'nombre de tours de session FIT faux');
  check(lapSession?.values.get(25) === 0, 'premier tour de session FIT faux');
  check(lapFit.filter((m) => m.num === 20).length === 3, 'points FIT perdus avec les tours');

  const lapTcx = toTcx({ ...tcxRideBase, laps });
  check((lapTcx.match(/<Lap StartTime=/g) ?? []).length === 3, 'tours TCX absents');
  check(
    (lapTcx.match(/<Intensity>Active<\/Intensity>/g) ?? []).length === 1,
    'intensité TCX de l’intervalle fausse',
  );
  check(
    (lapTcx.match(/<Intensity>Resting<\/Intensity>/g) ?? []).length === 2,
    'intensité TCX des tours de repos fausse',
  );
  check((lapTcx.match(/<Track>/g) ?? []).length === 3, 'pistes TCX des tours absentes');
  check(lapTcx.includes(`<Notes>${title}</Notes>`), 'notes TCX perdues avec les tours');

  // Workout blocks also become their own laps.
  const blockLaps = buildRideLaps(
    t0,
    t0 + 10000,
    [],
    [{ start: t0, end: t0 + 5000 }, { start: t0 + 5000, end: t0 + 10000 }],
  );
  const blockFit = readFit(toFit({ ...ride, laps: blockLaps }));
  check(blockFit.filter((m) => m.num === 19).length === 2, 'tours FIT des blocs de séance absents');
  check(
    blockFit.filter((m) => m.num === 19).every((m) => m.values.get(23) === 0),
    'blocs FIT non marqués actifs',
  );

  console.log(
    'export Garmin : OK (cœur et cadence dans FIT et TCX, titres avec lieu, tours d’intervalle et de séance, champ « aucune valeur » sans capteur)',
  );
}
