// Regression checks for the lean: a bicycle banks by atan(v·ω/g), so a gentle
// bend leans a few degrees. The old model multiplied the heading rate by the
// speed alone and reached its 24° stop on any curve, which is what threw the
// bike over for the smallest offset.
//
// No browser: a circular road, a flat fake DEM and the ride controller.

import { LocalProjection } from '../src/geo';
import { RoadGraph } from '../src/graph';
import { HeightField } from '../src/height';
import type { RawWay } from '../src/osm';
import { RidePhysics } from '../src/physics';
import { RideController } from '../src/ride';

const PROJ = new LocalProjection(6.0303, 45.0553);
const DT = 1 / 60;

function flatField(): HeightField {
  const elev = { sample: () => 100 };
  return new HeightField(
    elev as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
}

export function runLeanChecks(): void {
  // A quarter circle of 60 m radius, drawn with a point every 1,5 m like an
  // OSM way: a country-road bend taken at 26 km/h.
  const radius = 60;
  const steps = 60;
  const coords = [];
  for (let i = 0; i <= steps; i++) {
    const angle = (i / steps) * (Math.PI / 2);
    coords.push(PROJ.toGeo(-radius * (1 - Math.cos(angle)), -radius * Math.sin(angle)));
  }
  const way: RawWay[] = [{ id: 900, tags: { highway: 'unclassified' }, coords }];
  const graph = RoadGraph.build(way, PROJ);
  const physics = new RidePhysics();
  physics.running = true;
  physics.targetMode = true;
  physics.targetSpeedKmh = 26;
  physics.speed = 7.2;
  const ride = new RideController(graph, flatField(), physics, {
    onIntersection: () => {},
    onIntersectionCleared: () => {},
    onRoadChanged: () => {},
  });
  ride.startAt(graph.edges[0].id, 2, 1);

  let maxLean = 0;
  let maxStep = 0;
  let lean = 0;
  let settled = 0;
  const frames = Math.round(9 / DT);
  for (let i = 0; i < frames; i++) {
    physics.update(DT, 0, 100);
    const pose = ride.update(DT);
    maxStep = Math.max(maxStep, Math.abs(pose.lean - lean));
    lean = pose.lean;
    // Let the bank settle before reading it: the first frames are the entry.
    if (i > Math.round(0.5 / DT)) maxLean = Math.max(maxLean, Math.abs(pose.lean));
    if (i === frames - 1) settled = pose.lean;
  }

  // atan(v² / (r·g)) = atan(7,2² / (60 × 9,81)) ≈ 5°. A little margin either
  // side: the bank follows a filtered heading, not an ideal circle.
  if (maxLean > 0.14) {
    throw new Error(
      `inclinaison : ${(maxLean * (180 / Math.PI)).toFixed(1)}° dans une courbe de 60 m`,
    );
  }
  if (maxLean < 0.03) {
    throw new Error(
      `inclinaison : ${(maxLean * (180 / Math.PI)).toFixed(1)}°, le vélo ne se penche pas`,
    );
  }
  // Turning left: the bank must go left (negative), and the other way round.
  if (settled > -0.02) {
    throw new Error(
      `inclinaison : ${(settled * (180 / Math.PI)).toFixed(1)}° au lieu de pencher à gauche`,
    );
  }
  if (maxStep > 0.02) {
    throw new Error(
      `inclinaison : saut de ${(maxStep * (180 / Math.PI)).toFixed(1)}° en une image`,
    );
  }

  console.log(
    `inclinaison : OK (${(maxLean * (180 / Math.PI)).toFixed(1)}° max dans une courbe de 60 m, ` +
      `${(maxStep * (180 / Math.PI)).toFixed(2)}° par image)`,
  );
}
