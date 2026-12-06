// The rider's height must follow the road, not the steps of the DEM and of the
// road shelves: a staircase under the wheels used to shake the bike all the way
// down a descent. Pure controller maths, no browser.

import { LocalProjection } from '../src/geo';
import { RoadGraph } from '../src/graph';
import { HeightField } from '../src/height';
import { RawWay } from '../src/osm';
import { RidePhysics } from '../src/physics';
import { RideController } from '../src/ride';

const PROJ = new LocalProjection(6.0303, 45.0553);
const DT = 1 / 60;
const START_X = -300;
const SPEED = 10; // m/s = 36 km/h

function expect(ok: boolean, message: string): void {
  if (!ok) throw new Error(`altitude : ${message}`);
}

export function runAltitudeChecks(): void {
  const way: RawWay = {
    id: 1,
    tags: { highway: 'residential' },
    coords: [
      [-400, 0],
      [400, 0],
    ].map(([x, z]) => PROJ.toGeo(x, z)),
  };
  const graph = RoadGraph.build([way], PROJ);

  /** A ride on a surface the test itself defines. */
  const makeRide = (height: (x: number) => number) => {
    const hf = new HeightField(
      { sample: () => 100 } as unknown as ConstructorParameters<typeof HeightField>[0],
      PROJ,
    );
    // The point of the check is the rider's own filter, so the surface is a
    // function: no tiles, no network, and steps exactly where we put them.
    (hf as unknown as { at(x: number, z: number): number | null }).at = (x) => height(x);
    (hf as unknown as { slope(x: number, z: number, bearing: number): number }).slope = (x) =>
      (100 * (height(x + 6) - height(x - 6))) / 12;
    const physics = new RidePhysics();
    physics.running = true;
    physics.targetMode = true;
    physics.targetSpeedKmh = SPEED * 3.6;
    physics.speed = SPEED;
    const ride = new RideController(graph, hf, physics, {
      onIntersection: () => {},
      onIntersectionCleared: () => {},
      onRoadChanged: () => {},
    });
    const near = graph.nearest({ x: START_X, z: 0 });
    if (!near) throw new Error('aucune route au départ');
    ride.startAt(near.edgeId, near.s, 1);
    return { ride, physics };
  };

  const rideFor = (surface: (x: number) => number, seconds: number) => {
    const { ride, physics } = makeRide(surface);
    let previous: number | null = null;
    let previousGrade = 0;
    let maxStep = 0;
    let maxError = 0;
    let worst = '';
    for (let i = 0; i < Math.round(seconds / DT); i++) {
      physics.update(DT, 0, 100);
      const pose = ride.update(DT);
      const step = previous === null ? 0 : Math.abs(pose.altitude - previous);
      if (step > maxStep) {
        maxStep = step;
        worst = `image ${i} à x=${pose.x.toFixed(1)} : ${previous?.toFixed(3)} -> ${pose.altitude.toFixed(3)} (sol ${surface(pose.x).toFixed(3)}, pente ${previousGrade.toFixed(2)} -> ${pose.grade.toFixed(2)} %)`;
      }
      previousGrade = pose.grade;
      previous = pose.altitude;
      maxError = Math.max(maxError, Math.abs(pose.altitude - surface(pose.x)));
    }
    return { maxStep, maxError, physics, worst };
  };

  // A staircase: 12 cm every 3 m, with the small zigzag a DEM adds on top.
  const stair = (x: number): number => {
    const index = Math.floor((x + 200) / 3);
    return 100 - 0.12 * index + (index % 2 === 0 ? 0.012 : -0.012);
  };
  let rawStep = 0;
  for (let x = -250; x < -100; x += 0.17) {
    rawStep = Math.max(rawStep, Math.abs(stair(x) - stair(x - 0.17)));
  }
  expect(rawStep > 0.1, `le banc de test ne fait que des marches de ${rawStep.toFixed(2)} m`);

  const bumpy = rideFor(stair, 24);
  expect(
    bumpy.maxStep < 0.03,
    `le vélo saute encore de ${(bumpy.maxStep * 100).toFixed(1)} cm par image (${bumpy.worst})`,
  );
  expect(
    bumpy.maxError < 0.16,
    `le vélo quitte la route de ${bumpy.maxError.toFixed(2)} m`,
  );
  expect(
    bumpy.physics.elevationGain < 1,
    `le bruit de la descente compte ${bumpy.physics.elevationGain.toFixed(1)} m de D+`,
  );

  // A constant 10 % descent must be followed exactly: smoothing a real grade
  // must not leave the bike hovering above the asphalt.
  const straight = (x: number): number => 100 - 0.1 * (x + 300);
  const glide = rideFor(straight, 12);
  expect(
    glide.maxError < 0.01,
    `sur une descente régulière le vélo flotte de ${(glide.maxError * 100).toFixed(1)} cm`,
  );
  // At 10 m/s on a 10 % descent the road really does fall 1.7 cm per frame:
  // the check is that nothing comes on top of that.
  expect(
    glide.maxStep < 0.02,
    `la descente régulière avance par paliers de ${(glide.maxStep * 100).toFixed(1)} cm`,
  );

  console.log(
    'altitude : OK (marches de 12 cm absorbées, descente régulière à 10 % collée à la route, aucun D+ inventé)',
  );
}
