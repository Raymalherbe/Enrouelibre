// Headless checks for the home trainer: FTMS packet encoding/decoding, and a
// trainer-powered ride whose measured watts drive the HUD, the speed and the
// averages (never a workout target, and a missing cadence packet does not stop
// the bike).

import {
  ROLLING_RESISTANCE,
  WIND_RESISTANCE_CW,
  RidePhysics,
} from '../src/physics';
import { decodeIndoorBikeData, encodeSimulation, encodeTargetPower } from '../src/trainer';

const DT = 1 / 60;

function expect(ok: boolean, message: string): void {
  if (!ok) throw new Error(`home trainer : ${message}`);
}

function ride(physics: RidePhysics, seconds: number, grade = 0): void {
  for (let i = 0; i < Math.round(seconds / DT); i++) physics.update(DT, grade, 100);
}

export function runTrainerChecks(): void {
  // Set Indoor Bike Simulation Parameters (0x11): wind 0, grade 5.00 % in
  // hundredths (little endian), Crr 0.0058 in ten-thousandths, Cw in hundredths.
  const sim = new Uint8Array(encodeSimulation(5, 0.0058, 0.245));
  const view = new DataView(sim.buffer);
  expect(sim[0] === 0x11, `opcode 0x11 attendu, reçu 0x${sim[0].toString(16)}`);
  expect(view.getInt16(1, true) === 0, 'vent non nul');
  expect(view.getInt16(3, true) === 500, `pente ${view.getInt16(3, true)} au lieu de 500`);
  expect(sim[5] === 58, `Crr ${sim[5]} au lieu de 58`);
  expect(sim[6] === 25, `Cw ${sim[6]} au lieu de 25`);

  const descent = new Uint8Array(encodeSimulation(-3.5, 0.0058, 0.245));
  expect(
    new DataView(descent.buffer).getInt16(3, true) === -350,
    'pente négative mal encodée',
  );
  const extreme = new Uint8Array(encodeSimulation(35, 0.1, 5));
  const extremeView = new DataView(extreme.buffer);
  expect(
    extremeView.getInt16(3, true) === 2000,
    `pente non bornée à 20 % (${extremeView.getInt16(3, true)})`,
  );
  expect(extreme[5] === 254 && extreme[6] === 255, 'Crr ou Cw non borné');

  // The parameters sent to the trainer are the physics model's own: the brake
  // then matches the displayed speed and the real slope percentage.
  expect(
    Math.abs(ROLLING_RESISTANCE - 0.0058) < 1e-9,
    `Crr du modèle ${ROLLING_RESISTANCE}`,
  );
  expect(
    Math.abs(WIND_RESISTANCE_CW - 0.245) < 1e-9,
    `Cw du modèle ${WIND_RESISTANCE_CW}`,
  );

  // Virtual shifting on the trainer: the reference gear sends the true slope,
  // a harder gear raises it and an easier gear lowers it, including on the
  // flat where Crr/Cw alone are too subtle on some trainers.
  const geared = new RidePhysics();
  expect(
    Math.abs(geared.trainerGrade(5) - 5) < 1e-9,
    `braquet de référence : pente ${geared.trainerGrade(5)} % au lieu de 5 %`,
  );
  expect(Math.abs(geared.trainerGrade(0)) < 1e-9, 'le braquet de référence ne laisse pas le plat à 0 %');
  geared.shiftGear(4);
  expect(
    geared.trainerGrade(0) > 0.5,
    `le grand braquet n’est pas ressenti à plat (${geared.trainerGrade(0).toFixed(2)} %)`,
  );
  expect(
    geared.trainerGrade(5) > 5,
    `le grand braquet n’augmente pas la pente (${geared.trainerGrade(5).toFixed(2)} %)`,
  );
  geared.reset();
  geared.shiftGear(-7);
  expect(
    geared.trainerGrade(0) < -0.3,
    `le petit braquet n’allège pas le plat (${geared.trainerGrade(0).toFixed(2)} %)`,
  );
  expect(
    geared.trainerGrade(5) < 5,
    `le petit braquet n’allège pas la montée (${geared.trainerGrade(5).toFixed(2)} %)`,
  );

  // Set Target Power (0x05): integer watts, little endian, bounded.
  const erg = new Uint8Array(encodeTargetPower(250));
  expect(erg[0] === 0x05 && erg[1] === 0xfa && erg[2] === 0x00, 'puissance cible 250 W mal encodée');
  const ergMax = new DataView(encodeTargetPower(5000));
  expect(ergMax.getInt16(1, true) === 2000, 'puissance cible non bornée');
  const ergMin = new DataView(encodeTargetPower(-30));
  expect(ergMin.getInt16(1, true) === 0, 'puissance cible négative acceptée');

  // Indoor Bike Data (0x2AD2): speed when bit 0 is clear, cadence at 0.5 rpm,
  // power in watts at bit 6.
  const basic = new ArrayBuffer(8);
  const basicView = new DataView(basic);
  basicView.setUint16(0, 0x0044, true); // speed + cadence + power
  basicView.setUint16(2, 3000, true); // 30.00 km/h
  basicView.setUint16(4, 180, true); // 90 rpm
  basicView.setInt16(6, 220, true);
  const sample = decodeIndoorBikeData(basicView);
  expect(sample !== null, 'paquet vide');
  expect(
    sample!.speedKmh === 30 && sample!.cadence === 90 && sample!.power === 220,
    `paquet simple mal décodé (${JSON.stringify(sample)})`,
  );

  // With distance and resistance before the power, the offsets must still line
  // up (total distance 3 bytes, resistance 2 bytes).
  const full = new ArrayBuffer(19);
  const fullView = new DataView(full);
  fullView.setUint16(0, 0x00f4, true); // speed, cadence, distance, resistance, power, avg power
  fullView.setUint16(2, 2550, true); // 25.5 km/h
  fullView.setUint16(4, 160, true); // 80 rpm
  // total distance: 3 bytes at offset 6
  fullView.setUint8(6, 100);
  fullView.setInt16(9, 0, true); // resistance level
  fullView.setInt16(11, 305, true); // power
  fullView.setInt16(13, 300, true); // average power
  const fullSample = decodeIndoorBikeData(fullView);
  expect(
    fullSample !== null &&
      fullSample.speedKmh === 25.5 &&
      fullSample.cadence === 80 &&
      fullSample.power === 305,
    `paquet complet mal décodé (${JSON.stringify(fullSample)})`,
  );

  // A trainer's measured power is used as it is: the HUD shows it, the speed
  // follows it, and the average is the time-weighted mean of the watts really
  // produced (100 W for 5 s then 300 W for 5 s = 200 W), not a target or a
  // delayed copy.
  const measured = new RidePhysics();
  measured.running = true;
  measured.powerFromHardware = true;
  measured.setMeasuredPower(100);
  ride(measured, 5);
  measured.setMeasuredPower(300);
  ride(measured, 5);
  const t = measured.telemetry();
  expect(Math.abs(t.power - 300) < 1e-6, `HUD ${Math.round(t.power)} W au lieu de 300 W`);
  expect(
    Math.abs(t.avgPower - 200) < 0.5,
    `moyenne ${t.avgPower.toFixed(1)} W au lieu de 200 W`,
  );
  expect(
    Math.abs(t.avgSpeed - t.distance / t.time) < 1e-3,
    `vitesse moyenne ${t.avgSpeed.toFixed(2)} m/s incohérente avec ${t.distance.toFixed(1)} m en ${t.time.toFixed(1)} s`,
  );

  // A trainer's cadence packet at 0 while it still reports watts must not put
  // the bike in freewheel: the measured power keeps it moving.
  const noCadence = new RidePhysics();
  noCadence.running = true;
  noCadence.powerFromHardware = true;
  noCadence.cadenceSource = 0;
  noCadence.setMeasuredPower(200);
  ride(noCadence, 5);
  expect(!noCadence.coasting, 'le vélo est en roue libre malgré 200 W mesurés');
  expect(
    noCadence.distance > 10,
    `le vélo n’avance pas avec 200 W mesurés (${noCadence.distance.toFixed(1)} m)`,
  );
  expect(
    Math.abs(noCadence.avgPower - 200) < 0.5,
    `moyenne ${noCadence.avgPower.toFixed(1)} W au lieu de 200 W`,
  );
  expect(
    noCadence.telemetry().power === 200,
    `HUD ${Math.round(noCadence.telemetry().power)} W au lieu de 200 W`,
  );

  console.log(
    'home trainer : OK (pente 0x11 au pourcentage réel avec Crr/Cw du modèle, ERG 0x05, décodage 0x2AD2, puissance mesurée affichée et moyennée, cadence manquante sans roue libre)',
  );
}
