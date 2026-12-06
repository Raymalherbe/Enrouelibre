// Checks for the U-turn button: the bike must turn round where it is, end up
// facing back down the road (not into the bank) and show the opposite gradient,
// measured in the new direction. No browser: plain maths and a fake DEM.

import { angleDiffDeg, LocalProjection } from '../src/geo';
import { RoadGraph } from '../src/graph';
import { HeightField } from '../src/height';
import type { RawWay } from '../src/osm';
import { RidePhysics } from '../src/physics';
import { RideController } from '../src/ride';

const PROJ = new LocalProjection(6.0303, 45.0553);
const DT = 1 / 60;
const GRADE = 8;

function fieldOf(height: (x: number, z: number) => number): HeightField {
  const elev = {
    sample: (lon: number, lat: number) => {
      const p = PROJ.toWorld(lon, lat);
      return height(p.x, p.z);
    },
  };
  return new HeightField(
    elev as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
}

function straightWay(id: number, length: number, step = 100): RawWay[] {
  const coords = [];
  for (let z = 0; z <= length; z += step) coords.push(PROJ.toGeo(0, z));
  return [{ id, tags: { highway: 'unclassified' }, coords }];
}

/**
 * An 8 % climb with a steep bank on both sides, like a road cut into a slope:
 * reading the height field across the road during the turn would find the
 * bank (hundreds of percent) instead of the tarmac.
 */
const climb = (x: number, z: number) => {
  const bank = Math.max(0, Math.abs(x) - 3.2);
  return 100 + (GRADE / 100) * z + bank * 3;
};

export function runUturnChecks(): void {
  const graph = RoadGraph.build(straightWay(800, 600), PROJ);
  const hf = fieldOf(climb);
  const physics = new RidePhysics();
  physics.running = true;
  physics.targetMode = true;
  physics.targetSpeedKmh = 24;
  physics.speed = 6.5;
  const ride = new RideController(graph, hf, physics, {
    onIntersection: () => {},
    onIntersectionCleared: () => {},
    onRoadChanged: () => {},
  });
  ride.startAt(graph.edges[0].id, 100, 1);

  const frame = () => {
    physics.update(DT, 0, 100);
    return ride.update(DT);
  };

  let pose = frame();
  for (let i = 0; i < 300; i++) pose = frame();
  if (Math.abs(pose.grade - GRADE) > 1.2) {
    throw new Error(
      `demi-tour : ${pose.grade.toFixed(1)} % au lieu de +${GRADE} % avant de tourner`,
    );
  }
  const before = pose;
  const zTurn = before.z;

  if (!ride.uTurn()) throw new Error('demi-tour : refusé alors que le vélo roule');
  if (ride.uTurn()) throw new Error('demi-tour : deux demi-tours en même temps');

  // The bike turns where it is: no teleport, and the heading eases round.
  pose = frame();
  const jump = Math.hypot(pose.x - before.x, pose.z - before.z);
  if (jump > 0.35) throw new Error(`demi-tour : saut de ${jump.toFixed(2)} m au départ`);
  if (Math.abs(angleDiffDeg(pose.bearing, before.bearing)) > 12) {
    throw new Error('demi-tour : le cap part d’un coup');
  }

  let step = 0;
  let side = 0;
  let worst = -Infinity;
  let lowest = Infinity;
  let previous = pose;
  for (let i = 0; i < 300; i++) {
    pose = frame();
    step = Math.max(step, Math.abs(angleDiffDeg(pose.bearing, previous.bearing)));
    side = Math.max(side, Math.abs(pose.x));
    worst = Math.max(worst, pose.grade);
    lowest = Math.min(lowest, pose.grade);
    previous = pose;
  }
  const swept = Math.abs(angleDiffDeg(pose.bearing, before.bearing));
  if (step > 12) {
    throw new Error(`demi-tour : le cap saute de ${step.toFixed(0)}° en une image`);
  }
  if (Math.abs(swept - 180) > 6) {
    throw new Error(`demi-tour : ${swept.toFixed(0)}° au lieu de 180°`);
  }
  if (side > 2.5) {
    throw new Error(`demi-tour : le vélo sort de la chaussée (${side.toFixed(1)} m)`);
  }
  if (Math.abs(pose.x) > 0.2) {
    throw new Error(`demi-tour : le vélo ne revient pas sur sa ligne (${pose.x.toFixed(2)} m)`);
  }
  // Not facing the bank: the heading is the reverse of the road, a few degrees.
  const back = (before.bearing + 180) % 360;
  if (Math.abs(angleDiffDeg(pose.bearing, back)) > 4) {
    throw new Error(
      `demi-tour : cap ${pose.bearing.toFixed(0)}° au lieu de ${back.toFixed(0)}° (mur)`,
    );
  }
  if (worst > GRADE + 3 || lowest < -(GRADE + 3)) {
    throw new Error(
      `demi-tour : pente ${lowest.toFixed(1)} % / ${worst.toFixed(1)} % pendant le virage ` +
        '(talus lu en travers de la route)',
    );
  }

  // Riding back down: the road falls away, the slope changes sign.
  for (let i = 0; i < 360; i++) pose = frame();
  if (pose.z > zTurn - 10) {
    throw new Error('demi-tour : le vélo ne repart pas dans l’autre sens');
  }
  if (Math.abs(pose.grade + GRADE) > 1.5) {
    throw new Error(`demi-tour : ${pose.grade.toFixed(1)} % au retour au lieu de -${GRADE} %`);
  }

  // A second U-turn brings the climb back.
  if (!ride.uTurn()) throw new Error('demi-tour : refusé au retour');
  for (let i = 0; i < 360; i++) pose = frame();
  if (Math.abs(pose.grade - GRADE) > 1.5) {
    throw new Error(`demi-tour : ${pose.grade.toFixed(1)} % après le second demi-tour`);
  }

  console.log(
    `demi-tour : OK (cap ${swept.toFixed(0)}° en ${(300 * DT).toFixed(1)} s, ` +
      `écart de ligne ${side.toFixed(1)} m, pente +${GRADE} % -> -${GRADE} % -> +${GRADE} %)`,
  );
}
