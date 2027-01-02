// Headless regression test for the two reported problems:
//   1. the cyclist must keep facing the direction it actually travels, even in
//      sharp bends inside a road and when crossing a junction (it used to slide
//      sideways there);
//   2. the chase camera must never end up inside a building.
//
// No browser and no Three.js: the ride controller, the road graph and the
// camera clamp maths are pure TypeScript. Run with `npm run test:headless`.

import {
  barrierStyleOf,
  buildRoadIndex,
  clampToRoadside,
  cutAtRoadCrossings,
  ROAD_CLEARANCE,
  treeOverRoad,
  wallGeometry,
} from '../src/barriers';
import { bridgeWorks, deckFor } from '../src/decks';
import { angleDiffDeg, bearingXZ, LocalProjection } from '../src/geo';
import { gpxFileName, RideTrack, toGpx } from '../src/gpx';
import {
  directionSignSpots,
  RoadGraph,
  ROAD_EDGE,
  SIGN_PANEL_WIDTH,
  type DirectionOption,
} from '../src/graph';
import { HeightField } from '../src/height';
import { lowerUnderpasses } from '../src/under';
import { RidePhysics } from '../src/physics';
import { RideController } from '../src/ride';
import { classify, type RawWay } from '../src/osm';
import { BuildingBox, cameraPoint, firstBlocked } from '../src/occluders';
import { runBocageChecks } from './bocage-check';
import { runRouteChecks } from './guide-check';
import { runItineraryChecks } from './itinerary-check';
import { runIntervalsChecks } from './intervals-check';
import { runWorkoutChecks } from './workout-check';
import { runResumeChecks } from './resume-check';
import { runClimbChecks } from './climb-check';
import { runHistoryChecks } from './history-check';
import { runExportChecks } from './export-check';
import { runLapChecks } from './laps-check';
import { runChartChecks } from './charts-check';
import { runGroundPhotoChecks } from './groundphoto-check';
import { runTreePhotoChecks } from './treephoto-check';
import { runExtraHouseChecks } from './extrahouses-check';
import { runMnhChecks } from './mnh-check';
import { runRoadSignChecks } from './roadsigns-check';
import { runRiderChecks } from './rider-check';
import { runBackupChecks } from './backup-check';
import { runGradeChecks } from './grade-check';
import { runUturnChecks } from './uturn-check';
import { runEnvironmentChecks } from './environment-check';
import { runCadenceChecks } from './cadence-check';
import { runTrainerChecks } from './trainer-check';
import { runFtmsChecks } from './ftms-check';
import { runAltitudeChecks } from './altitude-check';
import { runLeanChecks } from './lean-check';
import { runFacadeChecks } from './facade-check';
import { runHedgeChecks } from './hedge-check';
import { runRoofChecks } from './roof-check';
import { runColRouteChecks } from './colroutes-check';
import { runPerfChecks } from './perf-check';
import { runTileChecks } from './tiles-check';
import { runTunnelChecks } from './tunnel-check';
import { runFurnitureChecks } from './furniture-check';
import { waterHalfWidth } from '../src/water';
import { SEA_LEVEL, SeaMask } from '../src/seamask';

const PROJ = new LocalProjection(6.0303, 45.0553);
const DT = 1 / 60;
const GROUND = 100;

type WayDef = { id: number; pts: [number, number][]; tags?: Record<string, string> };

function ways(defs: WayDef[]): RawWay[] {
  return defs.map((def) => ({
    id: def.id,
    tags: def.tags ?? { highway: 'residential' },
    coords: def.pts.map(([x, z]) => PROJ.toGeo(x, z)),
  }));
}

interface CaseDef {
  name: string;
  defs: WayDef[];
  /** World point to start near. */
  start: [number, number];
  /** Heading the rider should start with, degrees. */
  heading: number;
  /** 'sharpest' takes the sharpest offered turn, 'straight' keeps going straight. */
  steer: 'sharpest' | 'straight';
  seconds: number;
}

interface CaseResult {
  name: string;
  frames: number;
  distance: number;
  junctions: number;
  sharpTurns: number;
  maxError: number;
  meanError: number;
  maxSlip: number;
  /** Metres ridden while more than 15° away from the travel direction. */
  misaligned: number;
  /** Metres covered while the junction choice was open (must not be 0). */
  choiceDistance: number;
  /** Fastest ground speed while the junction choice was open (walking pace). */
  maxChoosingTravel: number;
  /** Slowest simulated speed while the choice was open (must stay at target). */
  minChoosingPhysics: number;
}

function runCase(def: CaseDef): CaseResult {
  const graph = RoadGraph.build(ways(def.defs), PROJ);
  const hf = new HeightField(
    { sample: () => GROUND } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  const physics = new RidePhysics();
  physics.running = true;
  physics.targetMode = true;
  physics.targetSpeedKmh = 24;
  physics.speed = 6;

  let junctions = 0;
  const ride = new RideController(graph, hf, physics, {
    onIntersection: () => {
      junctions++;
    },
    onIntersectionCleared: () => {},
    onRoadChanged: () => {},
  });

  const near = graph.nearest({ x: def.start[0], z: def.start[1] });
  if (!near) throw new Error(`${def.name}: no road near the start point`);
  const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, def.heading)) < 90 ? 1 : -1;
  ride.startAt(near.edgeId, near.s, dir);

  let prevX = ride.position.x;
  let prevZ = ride.position.z;
  let maxError = 0;
  let sumError = 0;
  let sumStep = 0;
  let maxSlip = 0;
  let misaligned = 0;
  let distance = 0;
  let sharpTurns = 0;
  let choiceDistance = 0;
  let maxChoosingTravel = 0;
  let minChoosingPhysics = Infinity;

  const frames = Math.round(def.seconds / DT);
  // Decide only after a moment, like a rider reading the junction: the choice
  // window must be rolled through at walking pace, not frozen on the spot.
  const decisionDelay = Math.round(1.8 / DT);
  let waiting = 0;
  for (let i = 0; i < frames; i++) {
    const choosing = ride.awaitingChoice;
    if (choosing) {
      waiting++;
      // The simulation keeps its speed; only the bike crawls to the junction.
      minChoosingPhysics = Math.min(minChoosingPhysics, physics.speed);
      if (waiting > decisionDelay) {
        const options = ride.options;
        let index = 0;
        let sharpest = 0;
        options.forEach((option, k) => {
          if (Math.abs(option.delta) > Math.abs(options[sharpest].delta)) sharpest = k;
        });
        if (def.steer === 'sharpest' && Math.abs(options[sharpest].delta) >= 45) {
          index = sharpest;
          sharpTurns++;
        }
        ride.take(index);
        waiting = 0;
      }
    }

    physics.update(DT, 0, GROUND);
    const pose = ride.update(DT);

    const dx = pose.x - prevX;
    const dz = pose.z - prevZ;
    const step = Math.hypot(dx, dz);
    if (step > 0.02) {
      // The bike's forward axis must point along the distance actually covered.
      const travel = bearingXZ(dx, dz);
      const error = Math.abs(angleDiffDeg(pose.bearing, travel));
      maxError = Math.max(maxError, error);
      maxSlip = Math.max(maxSlip, Math.sin((error * Math.PI) / 180));
      if (error > 15) misaligned += step;
      sumError += error * step;
      sumStep += step;
      distance += step;
      if (choosing) {
        choiceDistance += step;
        maxChoosingTravel = Math.max(maxChoosingTravel, step / DT);
      }
    }
    prevX = pose.x;
    prevZ = pose.z;
  }

  return {
    name: def.name,
    frames,
    distance,
    junctions,
    sharpTurns,
    maxError,
    meanError: sumStep > 0 ? sumError / sumStep : 0,
    maxSlip,
    misaligned,
    choiceDistance,
    maxChoosingTravel,
    minChoosingPhysics: Number.isFinite(minChoosingPhysics) ? minChoosingPhysics : 0,
  };
}

const cases: CaseDef[] = [
  {
    // A single OSM way with a right-angle kink: no junction, just a sharp bend.
    name: 'virage 90° dans une route',
    defs: [{ id: 1, pts: [[-60, 0], [60, 0], [60, -70]] }],
    start: [-50, 0],
    heading: 90,
    steer: 'straight',
    seconds: 22,
  },
  {
    // Hairpin inside one way (tight radius, ~150° direction change).
    name: 'épingle serrée',
    defs: [{ id: 2, pts: [[-60, 20], [40, 20], [62, 26], [58, 38], [30, 36], [-20, 34]] }],
    start: [-50, 20],
    heading: 90,
    steer: 'straight',
    seconds: 24,
  },
  {
    // T junction: the rider turns left onto the branch.
    name: 'carrefour en T (virage)',
    defs: [
      { id: 3, pts: [[-80, 0], [0, 0], [80, 0]] },
      { id: 4, pts: [[0, 0], [0, 80]] },
    ],
    start: [-60, 0],
    heading: 90,
    steer: 'sharpest',
    seconds: 20,
  },
  {
    // Cross junction: sharpest option is a 90° turn across oncoming traffic.
    name: 'croisement en croix (90°)',
    defs: [
      { id: 5, pts: [[-80, 0], [0, 0], [80, 0]] },
      { id: 6, pts: [[0, -80], [0, 0], [0, 80]] },
    ],
    start: [-60, 0],
    heading: 90,
    steer: 'sharpest',
    seconds: 20,
  },
  {
    // Oblique crossing: gentler than 90°, so the blend is exercised too.
    name: 'croisement oblique (~55°)',
    defs: [
      { id: 7, pts: [[-80, 0], [0, 0], [80, 0]] },
      { id: 8, pts: [[-55, -78], [0, 0], [55, 78]] },
    ],
    start: [-60, 0],
    heading: 90,
    steer: 'sharpest',
    seconds: 20,
  },
  {
    // Crossing straight on, then the next junction, 25 s of rolling.
    name: 'traversée tout droit',
    defs: [
      { id: 9, pts: [[-60, 0], [0, 0], [60, 0], [120, 0]] },
      { id: 10, pts: [[0, -60], [0, 0], [0, 60]] },
      { id: 11, pts: [[60, -60], [60, 0], [60, 60]] },
    ],
    start: [-50, 0],
    heading: 90,
    steer: 'straight',
    seconds: 26,
  },
];

/**
 * A locked arrow must be followed at every junction, with no choice shown and
 * no walking-pace slowdown: the bike keeps the simulated speed.
 */
function runLockedDirectionCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 20, pts: [[-80, 0], [0, 0], [80, 0]] },
      { id: 21, pts: [[0, -80], [0, 0], [0, 80]] },
    ]),
    PROJ,
  );
  const hf = new HeightField(
    { sample: () => GROUND } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  const physics = new RidePhysics();
  physics.running = true;
  physics.targetMode = true;
  physics.targetSpeedKmh = 24;
  physics.speed = 6;

  let asked = 0;
  let frame = 0;
  let changedAt = -999;
  const ride = new RideController(graph, hf, physics, {
    onIntersection: () => {
      asked++;
    },
    onIntersectionCleared: () => {},
    onRoadChanged: () => {
      changedAt = frame;
    },
  });
  const near = graph.nearest({ x: -30, z: 0 });
  if (!near) throw new Error('flèche verrouillée : aucune route au départ');
  const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, 90)) < 90 ? 1 : -1;
  ride.startAt(near.edgeId, near.s, dir);
  // The branch at x=0 heads north (-z), i.e. to the left when riding east.
  ride.setAutoSide('left');

  let minTravel = Infinity;
  let minPhysics = Infinity;
  let z = 0;
  let prev = ride.position;
  for (let i = 0; i < Math.round(13 / DT); i++) {
    frame = i;
    physics.update(DT, 0, GROUND);
    const pose = ride.update(DT);
    const step = Math.hypot(pose.x - prev.x, pose.z - prev.z);
    // The curved turn itself briefly compresses the distance covered, so the
    // junction approach is measured outside the second that follows it.
    const inTurn = i - changedAt < Math.round(1.8 / DT);
    if (i > 30 && !inTurn && step > 0.02) {
      minTravel = Math.min(minTravel, step / DT);
      minPhysics = Math.min(minPhysics, physics.speed);
    }
    prev = { x: pose.x, z: pose.z };
    z = pose.z;
  }

  if (asked !== 0) {
    throw new Error(`flèche verrouillée : ${asked} choix demandés malgré la direction verrouillée`);
  }
  if (z > -20) {
    throw new Error(`flèche verrouillée : direction non suivie (z=${z.toFixed(1)}, attendu < -20)`);
  }
  if (minTravel < 2.5) {
    throw new Error(
      `flèche verrouillée : ralentissement à ${(minTravel * 3.6).toFixed(1)} km/h au carrefour`,
    );
  }
  if (minPhysics < 5) {
    throw new Error(
      `flèche verrouillée : vitesse simulée tombée à ${(minPhysics * 3.6).toFixed(1)} km/h`,
    );
  }
  console.log(
    `flèche verrouillée : OK (virage suivi, z=${z.toFixed(0)} m, ${(minTravel * 3.6).toFixed(0)} km/h mini, aucun choix demandé)`,
  );
}

/**
 * Right turns take the inside line: the bike cuts the apex of the corner
 * instead of sweeping past the junction and swinging back from the outside
 * (it used to cross the incoming road before turning).
 */
function runApexCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 200, pts: [[-80, 0], [0, 0], [80, 0]], tags: { highway: 'tertiary' } },
      { id: 201, pts: [[0, 0], [0, 80]], tags: { highway: 'tertiary' } },
    ]),
    PROJ,
  );
  const hf = new HeightField(
    { sample: () => GROUND } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  const physics = new RidePhysics();
  physics.running = true;
  physics.targetMode = true;
  physics.targetSpeedKmh = 24;
  physics.speed = 6;
  const ride = new RideController(graph, hf, physics, {
    onIntersection: () => {},
    onIntersectionCleared: () => {},
    onRoadChanged: () => {},
  });
  const near = graph.nearest({ x: -50, z: 0 });
  if (!near) throw new Error('corde : aucune route au départ');
  const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, 90)) < 90 ? 1 : -1;
  ride.startAt(near.edgeId, near.s, dir);

  let took = false;
  let minZ = Infinity;
  let inside = false;
  let endZ = 0;
  let previous = ride.position;
  for (let i = 0; i < Math.round(16 / DT); i++) {
    if (ride.awaitingChoice && !took) {
      const index = ride.options.findIndex((option) =>
        graph.edge(option.edgeId).pts.some((point) => point.z > 40),
      );
      if (index < 0) throw new Error('corde : la branche à droite n’est pas offerte');
      ride.take(index);
      took = true;
    }
    physics.update(DT, 0, GROUND);
    const pose = ride.update(DT);
    if (took) {
      if (Math.hypot(pose.x - previous.x, pose.z - previous.z) > 1e-4) {
        minZ = Math.min(minZ, pose.z);
        // Before the junction axis and already on the right side: the apex.
        if (pose.x < -0.4 && pose.z > 0.15) inside = true;
      }
      endZ = pose.z;
      if (pose.z > 25) break;
    }
    previous = { x: pose.x, z: pose.z };
  }
  if (!took) throw new Error('corde : le virage à droite n’a jamais été pris');
  if (minZ < -0.05) {
    throw new Error(
      `corde : le vélo sort du virage par l’extérieur (z=${minZ.toFixed(2)} m avant la branche)`,
    );
  }
  if (!inside) throw new Error('corde : le virage à droite ne coupe pas l’intérieur');
  if (endZ < 20) {
    throw new Error(`corde : la branche à droite n’est pas suivie (z=${endZ.toFixed(1)} m)`);
  }
  console.log(
    `virage à la corde : OK (aucun débordement extérieur, z mini ${minZ.toFixed(2)} m, branche suivie)`,
  );
}

/**
 * A GPX-guided ride still slows at a junction, but only eases off: it follows
 * its trace, so it must not crawl at walking pace. The free ride keeps the
 * walking-pace roll-through checked above.
 */
function runGuidedJunctionCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 210, pts: [[-120, 0], [0, 0], [120, 0]], tags: { highway: 'tertiary' } },
      { id: 211, pts: [[0, -80], [0, 0], [0, 80]], tags: { highway: 'tertiary' } },
    ]),
    PROJ,
  );
  const hf = new HeightField(
    { sample: () => GROUND } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  const physics = new RidePhysics();
  physics.running = true;
  physics.targetMode = true;
  physics.targetSpeedKmh = 24;
  physics.speed = 6;
  let taken = 0;
  let frame = 0;
  let changedAt = -999;
  const ride = new RideController(graph, hf, physics, {
    onIntersection: (options) => {
      const index = options.findIndex((option) => Math.abs(option.delta) < 30);
      ride.take(index >= 0 ? index : 0);
      taken++;
      changedAt = frame;
    },
    onIntersectionCleared: () => {},
    onRoadChanged: () => {},
  });
  const near = graph.nearest({ x: -100, z: 0 });
  if (!near) throw new Error('carrefour guidé : aucune route au départ');
  const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, 90)) < 90 ? 1 : -1;
  ride.startAt(near.edgeId, near.s, dir);
  ride.setGuided(true);

  let minTravel = Infinity;
  let minPhysics = Infinity;
  let minSweep = Infinity;
  let previous = ride.position;
  let endX = ride.position.x;
  for (let i = 0; i < Math.round(24 / DT); i++) {
    frame = i;
    physics.update(DT, 0, GROUND);
    const pose = ride.update(DT);
    const step = Math.hypot(pose.x - previous.x, pose.z - previous.z);
    // The junction approach is measured outside the corner sweep; inside the
    // sweep the speed must stay close to cruising instead of dropping to a
    // crawl, which is what the eased curve of free rides used to do.
    const since = i - changedAt;
    const inTurn = since < Math.round(1.5 / DT);
    if (i > 60 && !inTurn && step > 0.02) minTravel = Math.min(minTravel, step / DT);
    if (since > 2 && since < Math.round(0.9 / DT) && step > 0.02) {
      minSweep = Math.min(minSweep, step / DT);
    }
    minPhysics = Math.min(minPhysics, physics.speed);
    previous = { x: pose.x, z: pose.z };
    endX = pose.x;
    if (endX > 25) break;
  }
  if (taken === 0) throw new Error('carrefour guidé : le carrefour n’a pas été pris');
  if (endX < 20) {
    throw new Error(`carrefour guidé : carrefour non franchi (x=${endX.toFixed(1)} m)`);
  }
  if (minTravel < 5.2) {
    throw new Error(
      `carrefour guidé : ralenti à ${(minTravel * 3.6).toFixed(1)} km/h, attendu au moins 18,7 km/h`,
    );
  }
  if (minTravel > 6.4) {
    throw new Error(
      `carrefour guidé : aucun ralentissement (${(minTravel * 3.6).toFixed(1)} km/h mini)`,
    );
  }
  if (minSweep < 4.8) {
    throw new Error(
      `carrefour guidé : le virage ralentit à ${(minSweep * 3.6).toFixed(1)} km/h`,
    );
  }
  if (minPhysics < 5) {
    throw new Error(
      `carrefour guidé : vitesse simulée tombée à ${(minPhysics * 3.6).toFixed(1)} km/h`,
    );
  }
  console.log(
    `carrefour guidé : OK (${(minTravel * 3.6).toFixed(0)} km/h mini au lieu du pas, ` +
      `${(minSweep * 3.6).toFixed(0)} km/h mini dans le virage, simulation à ${(minPhysics * 3.6).toFixed(0)} km/h)`,
  );
}

/**
 * A guided (GPX / itinerary) right turn must stay smooth: the bike used to
 * shoot forward mid-corner — up to 57 km/h for a 24 km/h cruise — then fall
 * back, a lurch at every junction. The sweep now keeps the ground speed and
 * turns in progressively from the approach.
 */
function runGuidedCornerCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 220, pts: [[-120, 0], [0, 0], [120, 0]], tags: { highway: 'tertiary' } },
      { id: 221, pts: [[0, -80], [0, 0], [0, 80]], tags: { highway: 'tertiary' } },
    ]),
    PROJ,
  );
  const hf = new HeightField(
    { sample: () => GROUND } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  const physics = new RidePhysics();
  physics.running = true;
  physics.targetMode = true;
  physics.targetSpeedKmh = 24;
  physics.speed = 6;
  let takenAt = -1;
  let frame = 0;
  let maxSpeed = 0;
  let minSpeed = Infinity;
  let maxAccel = 0;
  let maxYaw = 0;
  const ride = new RideController(graph, hf, physics, {
    onIntersection: (options) => {
      if (takenAt >= 0) return;
      const index = options.findIndex((option) => option.delta > 30 && option.delta < 150);
      if (index < 0) throw new Error('virage guidé : la branche à droite n’est pas offerte');
      ride.take(index);
      takenAt = frame;
    },
    onIntersectionCleared: () => {},
    onRoadChanged: () => {},
  });
  const near = graph.nearest({ x: -100, z: 0 });
  if (!near) throw new Error('virage guidé : aucune route au départ');
  const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, 90)) < 90 ? 1 : -1;
  ride.startAt(near.edgeId, near.s, dir);
  ride.setGuided(true);

  const window = Math.round(3.2 / DT);
  let previous = ride.position;
  let previousSpeed = 0;
  let previousBearing = ride.bearing;
  let endZ = 0;
  for (let i = 0; i < Math.round(45 / DT); i++) {
    frame = i;
    physics.update(DT, 0, GROUND);
    const pose = ride.update(DT);
    const step = Math.hypot(pose.x - previous.x, pose.z - previous.z);
    const speed = step / DT;
    if (takenAt >= 0) {
      const since = i - takenAt;
      if (since < window) {
        maxSpeed = Math.max(maxSpeed, speed);
        minSpeed = Math.min(minSpeed, speed);
        if (previousSpeed > 0) {
          maxAccel = Math.max(maxAccel, Math.abs(speed - previousSpeed) / DT);
        }
        previousSpeed = speed;
        maxYaw = Math.max(
          maxYaw,
          Math.abs(angleDiffDeg(pose.bearing, previousBearing)) / DT,
        );
      }
      endZ = pose.z;
      if (since > window && pose.z > 20) break;
    }
    previous = { x: pose.x, z: pose.z };
    previousBearing = pose.bearing;
  }
  if (takenAt < 0) throw new Error('virage guidé : le virage à droite n’a jamais été pris');
  if (endZ < 20) {
    throw new Error(`virage guidé : la branche à droite n’est pas suivie (z=${endZ.toFixed(1)} m)`);
  }
  const cruise = physics.targetSpeedKmh / 3.6;
  if (minSpeed < cruise * 0.8) {
    throw new Error(
      `virage guidé : ralenti à ${(minSpeed * 3.6).toFixed(1)} km/h dans le virage`,
    );
  }
  if (maxSpeed > cruise * 1.08) {
    throw new Error(
      `virage guidé : pointe à ${(maxSpeed * 3.6).toFixed(1)} km/h pour 24 km/h de croisière`,
    );
  }
  if (maxAccel > 12) {
    throw new Error(`virage guidé : à-coup de ${maxAccel.toFixed(1)} m/s² dans le virage`);
  }
  if (maxYaw > 150) {
    throw new Error(`virage guidé : braquage brusque à ${maxYaw.toFixed(0)}°/s`);
  }
  console.log(
    `virage guidé : OK (${(minSpeed * 3.6).toFixed(0)}–${(maxSpeed * 3.6).toFixed(0)} km/h, ` +
      `${maxAccel.toFixed(1)} m/s², ${maxYaw.toFixed(0)}°/s de rotation au plus)`,
  );
}

/**
 * At a dead end the bike turns round and rides back the way it came. It used
 * to jump to the other end of the road when it turned (a teleport across the
 * whole edge) instead of turning around where it stood.
 */
function runDeadEndCheck(): void {
  const graph = RoadGraph.build(
    ways([{ id: 230, pts: [[0, 0], [0, 60]], tags: { highway: 'residential' } }]),
    PROJ,
  );
  const hf = new HeightField(
    { sample: () => GROUND } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  const physics = new RidePhysics();
  physics.running = true;
  physics.targetMode = true;
  physics.targetSpeedKmh = 24;
  physics.speed = 6;
  const ride = new RideController(graph, hf, physics, {
    onIntersection: () => {},
    onIntersectionCleared: () => {},
    onRoadChanged: () => {},
  });
  const near = graph.nearest({ x: 0, z: 5 });
  if (!near) throw new Error('impasse : aucune route au départ');
  const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, 180)) < 90 ? 1 : -1;
  ride.startAt(near.edgeId, near.s, dir);

  let previous = ride.position;
  let maxStep = 0;
  let turned = false;
  let backAt = Infinity;
  const startBearing = ride.bearing;
  for (let i = 0; i < Math.round(16 / DT); i++) {
    physics.update(DT, 0, GROUND);
    const pose = ride.update(DT);
    const step = Math.hypot(pose.x - previous.x, pose.z - previous.z);
    if (i > 2) maxStep = Math.max(maxStep, step);
    if (!turned && Math.abs(angleDiffDeg(pose.bearing, startBearing)) > 150) turned = true;
    if (turned) backAt = Math.min(backAt, Math.hypot(pose.x, pose.z - 60) < 10 ? Infinity : pose.z);
    previous = { x: pose.x, z: pose.z };
  }
  if (!turned) throw new Error('impasse : le vélo ne fait pas demi-tour au bout de la route');
  if (maxStep > 0.3) {
    throw new Error(`impasse : saut de ${maxStep.toFixed(2)} m en une image au demi-tour`);
  }
  if (backAt > 35) {
    throw new Error(`impasse : le vélo ne revient pas par où il est venu (z=${backAt.toFixed(1)} m)`);
  }
  console.log(
    `impasse : OK (demi-tour sur place, pas de plus de ${maxStep.toFixed(2)} m par image, retour à z=${backAt.toFixed(1)} m)`,
  );
}

/**
 * The 3D direction signs must stand well before the junction. They used to be
 * raised with the choice window, about 5 m from the node: too late to be read.
 */
function runSignDistanceCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 70, pts: [[-120, 0], [0, 0], [120, 0]] },
      { id: 71, pts: [[0, -80], [0, 0], [0, 80]] },
    ]),
    PROJ,
  );
  const hf = new HeightField(
    { sample: () => GROUND } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  const physics = new RidePhysics();
  physics.running = true;
  physics.targetMode = true;
  physics.targetSpeedKmh = 24;
  physics.speed = 6;

  // The junction node sits at the world origin, so the distance to it is the
  // distance from the origin.
  const seen: { signs: number | null; choice: number | null } = { signs: null, choice: null };
  const ride = new RideController(graph, hf, physics, {
    onJunctionAhead: () => {
      if (seen.signs === null) seen.signs = Math.hypot(ride.position.x, ride.position.z);
    },
    onIntersection: () => {
      if (seen.choice === null) seen.choice = Math.hypot(ride.position.x, ride.position.z);
    },
    onIntersectionCleared: () => {},
    onRoadChanged: () => {},
  });
  const near = graph.nearest({ x: -100, z: 0 });
  if (!near) throw new Error('panneaux : aucune route au départ');
  const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, 90)) < 90 ? 1 : -1;
  ride.startAt(near.edgeId, near.s, dir);

  for (let i = 0; i < Math.round(30 / DT) && !ride.awaitingChoice; i++) {
    physics.update(DT, 0, GROUND);
    ride.update(DT);
  }

  const signsAt = seen.signs;
  const choiceAt = seen.choice;
  if (signsAt === null) throw new Error('panneaux : aucun panneau levé avant le carrefour');
  if (choiceAt === null) throw new Error('panneaux : aucune fenêtre de choix ouverte');
  if (signsAt < 30) {
    throw new Error(
      `panneaux : levés à ${signsAt.toFixed(1)} m du carrefour, attendu au moins 30 m`,
    );
  }
  if (signsAt - choiceAt < 20) {
    throw new Error(
      `panneaux : levés à ${signsAt.toFixed(1)} m, choix ouvert à ${choiceAt.toFixed(1)} m : trop peu d'avance`,
    );
  }

  console.log(
    `panneaux : OK (levés à ${signsAt.toFixed(0)} m du carrefour, choix ouvert à ${choiceAt.toFixed(1)} m)`,
  );
}

/**
 * A tapped direction panel decides the junction, even before the choice window
 * opens: the bike follows that road and no choice overlay is ever opened.
 */
function runSignChoiceCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 80, pts: [[-120, 0], [0, 0], [120, 0]] },
      { id: 81, pts: [[0, -80], [0, 0], [0, 80]] },
    ]),
    PROJ,
  );
  const hf = new HeightField(
    { sample: () => GROUND } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  const physics = new RidePhysics();
  physics.running = true;
  physics.targetMode = true;
  physics.targetSpeedKmh = 24;
  physics.speed = 6;

  let choices = 0;
  const ride = new RideController(graph, hf, physics, {
    onIntersection: () => {
      choices++;
    },
    onIntersectionCleared: () => {},
    onRoadChanged: () => {},
  });
  const near = graph.nearest({ x: -100, z: 0 });
  if (!near) throw new Error('panneaux cliqués : aucune route au départ');
  const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, 90)) < 90 ? 1 : -1;
  const startEdge = near.edgeId;
  ride.startAt(startEdge, near.s, dir);

  // Roll up to the signs, then tap the branch that heads north.
  let tapped = -1;
  for (let i = 0; i < Math.round(40 / DT) && tapped < 0; i++) {
    physics.update(DT, 0, GROUND);
    ride.update(DT);
    const offered = ride.offeredOptions;
    if (!ride.awaitingChoice && offered.length > 0) {
      const index = offered.findIndex((option) =>
        graph.edge(option.edgeId).pts.some((point) => point.z < -40),
      );
      if (index >= 0 && ride.requestChoice(index)) tapped = index;
    }
  }
  if (tapped < 0) throw new Error('panneaux cliqués : aucun panneau à toucher avant le carrefour');

  for (let i = 0; i < Math.round(20 / DT) && ride.edge.id === startEdge; i++) {
    physics.update(DT, 0, GROUND);
    ride.update(DT);
  }

  const north = graph.edge(ride.edge.id).pts.some((point) => point.z < -40);
  if (choices !== 0) {
    throw new Error(`panneaux cliqués : ${choices} panneau(x) de carrefour affiché(s)`);
  }
  if (!north) throw new Error('panneaux cliqués : le panneau touché n’a pas été suivi');
  console.log(
    'panneaux cliqués : OK (direction prise avant la fenêtre de choix, sans grand panneau)',
  );
}

/**
 * The region reload rebuilds the graph under the rider every few hundred
 * metres. It used to resume the nearest edge a->b whatever the heading, which
 * turned the rider around on the spot: an unexplained U-turn mid-ride.
 */
function runResumeCheck(): void {
  const defs: WayDef[] = [
    { id: 80, pts: [[-200, 0], [200, 0]], tags: { highway: 'residential' } },
  ];
  const raw = ways(defs);
  const graphA = RoadGraph.build(raw, PROJ);
  const distances: number[] = [];

  for (const heading of [90, 270]) {
    const hf = new HeightField(
      { sample: () => GROUND } as unknown as ConstructorParameters<typeof HeightField>[0],
      PROJ,
    );
    const physics = new RidePhysics();
    physics.running = true;
    physics.targetMode = true;
    physics.targetSpeedKmh = 24;
    physics.speed = 6;
    const ride = new RideController(graphA, hf, physics, {
      onIntersection: () => {},
      onIntersectionCleared: () => {},
      onRoadChanged: () => {},
    });
    const start = graphA.nearest({ x: heading === 90 ? -150 : 150, z: 0 });
    if (!start) throw new Error('reprise : aucune route au départ');
    const startDir: 1 | -1 = Math.abs(angleDiffDeg(start.pose.bearing, heading)) < 90 ? 1 : -1;
    ride.startAt(start.edgeId, startDir === 1 ? start.s : graphA.edge(start.edgeId).length - start.s, startDir);

    for (let i = 0; i < Math.round(8 / DT); i++) {
      physics.update(DT, 0, GROUND);
      ride.update(DT);
    }

    const before = { x: ride.position.x, z: ride.position.z, bearing: ride.bearing };
    // The reload centres a new projection on the rider and rebuilds the graph.
    const geo = PROJ.toGeo(before.x, before.z);
    const projB = new LocalProjection(geo.lon, geo.lat);
    const graphB = RoadGraph.build(raw, projB);
    const resumed = graphB.resumeOnNearest({ x: 0, z: 0 }, before.bearing);
    if (!resumed) throw new Error('reprise : aucune route après rechargement');

    const pose = graphB.pose(graphB.edge(resumed.edgeId), resumed.s, resumed.dir);
    const shift = Math.hypot(pose.x, pose.z);
    const flipped = Math.abs(angleDiffDeg(pose.bearing, before.bearing));
    distances.push(shift);
    if (shift > 1) {
      throw new Error(`reprise (cap ${heading}°) : cycliste replacé à ${shift.toFixed(2)} m du point de reprise`);
    }
    if (flipped > 5) {
      throw new Error(`reprise (cap ${heading}°) : cap retourné de ${flipped.toFixed(0)}° après rechargement`);
    }

    // The old behaviour must stay detectable, otherwise this check proves
    // nothing: forcing a->b is harmless when riding that way and a U-turn when
    // riding the other.
    const naive = graphB.pose(
      graphB.edge(resumed.edgeId),
      graphB.nearest({ x: 0, z: 0 })!.s,
      1,
    );
    const naiveFlip = Math.abs(angleDiffDeg(naive.bearing, before.bearing));
    if (resumed.dir === -1 && naiveFlip < 150) {
      throw new Error(`reprise (cap ${heading}°) : la reprise a->b ne retournait que de ${naiveFlip.toFixed(0)}°`);
    }
    if (resumed.dir === 1 && naiveFlip > 5) {
      throw new Error(`reprise (cap ${heading}°) : la reprise a->b ne donnait pas le même cap`);
    }
  }

  console.log(`reprise de zone : OK (cap et position conservés dans les deux sens, écart max ${Math.max(...distances).toFixed(2)} m)`);
}

/**
 * A bridge (`bridge=yes`) must be ridden on its deck, not draped into the river
 * the DEM says is underneath, while the terrain keeps the river bed.
 */
function runBridgeDeckCheck(): void {
  const channel = (lon: number, lat: number): number => {
    const w = PROJ.toWorld(lon, lat);
    return Math.abs(w.x) < 22 ? 90 : 100;
  };
  const makeHf = () =>
    new HeightField(
      { sample: channel } as unknown as ConstructorParameters<typeof HeightField>[0],
      PROJ,
    );

  const graph = RoadGraph.build(
    ways([
      { id: 30, pts: [[-70, 0], [70, 0]], tags: { highway: 'residential', bridge: 'yes' } },
    ]),
    PROJ,
  );
  const edge = graph.edges.find((e) => e.bridge);
  if (!edge) throw new Error('pont : la route bridge=yes n’est pas marquée comme pont');

  const hf = makeHf();
  const deck = deckFor(edge, (x, z) => hf.groundAt(x, z));
  if (!deck) throw new Error('pont : aucun tablier calculé');
  hf.setDecks([deck]);

  if (hf.groundAt(0, 0) !== 90) throw new Error('pont : le MNT ne descend pas sous le pont');
  const onDeck = hf.at(0, 0);
  if (onDeck === null || Math.abs(onDeck - 100) > 0.05) {
    throw new Error(`pont : tablier à ${String(onDeck)} m au-dessus de la rivière, attendu 100 m`);
  }
  if (hf.at(0, 12) !== 90) {
    throw new Error(`pont : le tablier déborde (${String(hf.at(0, 12))} m à 12 m de l’axe)`);
  }

  // A road passing under the bridge reads its own edge: the deck overhead must
  // not lift it onto the bridge.
  if (hf.at(0, 0, 999) !== 90) {
    throw new Error(`pont : une route sous le pont est montée à ${String(hf.at(0, 0, 999))} m`);
  }

  // A bridge over another road is lifted to a real clearance, not left at the
  // level of the road it crosses.
  const lifted = deckFor(edge, (x, z) => hf.groundAt(x, z), undefined, (x) =>
    Math.abs(x) < 18 ? 104 : null,
  );
  if (!lifted) throw new Error('pont : aucun tablier surélevé calculé');
  const liftedHf = makeHf();
  liftedHf.setDecks([lifted]);
  const cleared = liftedHf.at(0, 0);
  if (cleared === null || cleared < 103.5) {
    throw new Error(`pont : tablier à ${String(cleared)} m, le passage en dessous est trop bas`);
  }
  if (Math.abs(lifted.ys[0] - 100) > 0.01 || Math.abs(lifted.ys[lifted.ys.length - 1] - 100) > 0.01) {
    throw new Error('pont : la surélévation a décollé les culées du sol');
  }

  const crossing = (heightField: HeightField): number => {
    const physics = new RidePhysics();
    physics.running = true;
    physics.targetMode = true;
    physics.targetSpeedKmh = 20;
    physics.speed = 6;
    const ride = new RideController(graph, heightField, physics, {
      onIntersection: () => {},
      onIntersectionCleared: () => {},
      onRoadChanged: () => {},
    });
    const near = graph.nearest({ x: -60, z: 0 });
    if (!near) throw new Error('pont : aucune route au départ');
    const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, 90)) < 90 ? 1 : -1;
    ride.startAt(near.edgeId, near.s, dir);
    let lowest = Infinity;
    for (let i = 0; i < Math.round(14 / DT); i++) {
      physics.update(DT, 0, 100);
      const pose = ride.update(DT);
      if (Math.abs(pose.x) < 20) lowest = Math.min(lowest, pose.altitude);
    }
    return lowest;
  };

  const withDeck = crossing(hf);
  const withoutDeck = crossing(makeHf());
  if (withDeck < 99.5) {
    throw new Error(`pont : le vélo descend à ${withDeck.toFixed(1)} m sur le tablier`);
  }
  if (withoutDeck > 91) {
    throw new Error(
      `pont : référence sans tablier à ${withoutDeck.toFixed(1)} m, le banc de test ne prouve rien`,
    );
  }

  // A railway way reaches the rail bucket, so a bridge over a railway can be
  // lifted and the track itself is drawn.
  const railBuckets = classify(
    ways([{ id: 31, pts: [[-40, -20], [40, -20]], tags: { railway: 'rail' } }]),
  );
  if (railBuckets.railways.length !== 1) {
    throw new Error(`rail : ${railBuckets.railways.length} voie classée, attendu 1`);
  }

  console.log(
    `pont : OK (tablier à 100 m au-dessus d’une rivière à 90 m, vélo à ${withDeck.toFixed(1)} m mini, ${withoutDeck.toFixed(1)} m sans tablier, passage surélevé à ${cleared.toFixed(1)} m)`,
  );
}

/**
 * A bridge shorter than the ramp it needs must not climb at 30 %. The deck
 * keeps its straight span and the clearance spreads onto the approach roads at
 * a gentle, capped grade; the deck ends meet the ramps without a step.
 */
function runBridgeRampCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 90, pts: [[-160, 0], [-30, 0]] },
      { id: 91, pts: [[-30, 0], [30, 0]], tags: { highway: 'secondary', bridge: 'yes' } },
      { id: 92, pts: [[30, 0], [160, 0]] },
    ]),
    PROJ,
  );
  const edge = graph.edges.find((e) => e.bridge);
  if (!edge) throw new Error('rampe de pont : aucune route pont');
  const flat = () => 100;
  // A low underpass needs 4.2 m of clearance over an 8 m corridor, but the two
  // abutments sit at 100 m: inside a 60 m span that is a 30 % wall without a
  // ramp.
  const required = (x: number) => (Math.abs(x) <= 8 ? 104.2 : null);
  const works = bridgeWorks(edge, graph, flat, required);
  if (!works) throw new Error('rampe de pont : aucun tablier');

  const maxGrade = (pts: Array<{ x: number; z: number }>, ys: number[]): number => {
    let best = 0;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const ds = Math.hypot(pts[j].x - pts[i].x, pts[j].z - pts[i].z);
        if (ds < 10) continue;
        best = Math.max(best, Math.abs((100 * (ys[j] - ys[i])) / ds));
      }
    }
    return best;
  };

  const deckGrade = maxGrade(works.deck.pts, works.deck.ys);
  const top = Math.max(...works.deck.ys);
  if (top < 104.15) {
    throw new Error(`rampe de pont : tablier à ${top.toFixed(2)} m, le passage est trop bas`);
  }
  if (deckGrade > 7.5) {
    throw new Error(`rampe de pont : tablier à ${deckGrade.toFixed(1)} %, trop raide`);
  }
  if (works.ramps.length !== 2) {
    throw new Error(`rampe de pont : ${works.ramps.length} rampe(s), attendu 2`);
  }
  const deckStart = works.deck.pts[0];
  const deckEnd = works.deck.pts[works.deck.pts.length - 1];
  for (const ramp of works.ramps) {
    const grade = maxGrade(ramp.pts, ramp.ys);
    if (grade > 7.5) {
      throw new Error(`rampe de pont : approche à ${grade.toFixed(1)} %, trop raide`);
    }
    const atStart = Math.hypot(ramp.pts[0].x - deckStart.x, ramp.pts[0].z - deckStart.z);
    const atEnd = Math.hypot(
      ramp.pts[ramp.pts.length - 1].x - deckEnd.x,
      ramp.pts[ramp.pts.length - 1].z - deckEnd.z,
    );
    if (atStart < 0.01 && Math.abs(ramp.ys[0] - works.deck.ys[0]) > 1e-6) {
      throw new Error(
        `rampe de pont : marche de ${((ramp.ys[0] - works.deck.ys[0]) * 100).toFixed(1)} cm au début du tablier`,
      );
    }
    if (
      atEnd < 0.01 &&
      Math.abs(ramp.ys[ramp.ys.length - 1] - works.deck.ys[works.deck.ys.length - 1]) > 1e-6
    ) {
      throw new Error(
        `rampe de pont : marche de ${((ramp.ys[ramp.ys.length - 1] - works.deck.ys[works.deck.ys.length - 1]) * 100).toFixed(1)} cm à la fin du tablier`,
      );
    }
  }
  console.log(
    `rampes de pont : OK (tablier ${works.deck.length.toFixed(0)} m, ${deckGrade.toFixed(1)} % max, ` +
      `approches ${works.ramps.map((r) => `${r.pts.length} pts`).join(' + ')}, sommet ${top.toFixed(1)} m)`,
  );
}

/**
 * A road passing under a bridge approach must keep its own level. The approach
 * ramp used to lift the lower road with the embankment: the D2 under the RN13
 * at Valognes climbed about 4 m and the rider hit a 37 % wall. The shelf of the
 * lower road now wins over a ramp that belongs to another road.
 */
function runUnderpassShelfCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 94, pts: [[-160, 0], [-30, 0]] },
      { id: 95, pts: [[-30, 0], [30, 0]], tags: { highway: 'secondary', bridge: 'yes' } },
      { id: 96, pts: [[30, 0], [160, 0]] },
      // The lower road crosses the approach 4 m past the abutment and shares no
      // node with the bridge, like the D2 under the RN13.
      { id: 97, pts: [[32, -120], [32, 120]] },
    ]),
    PROJ,
  );
  const bridge = graph.edges.find((e) => e.bridge);
  if (!bridge) throw new Error('passage inférieur : aucune route pont');
  const under = graph.edges.find((e) => e.pts.some((p) => p.z < -100));
  if (!under) throw new Error('passage inférieur : aucune route en dessous');
  const approach = graph.edges.find(
    (e) =>
      e.id !== bridge.id &&
      e.pts.some((p) => p.x > 100) &&
      e.pts.every((p) => Math.abs(p.z) < 1e-9),
  );
  if (!approach) throw new Error('passage inférieur : aucune route d’approche');

  const flat = () => 100;
  const works = bridgeWorks(bridge, graph, flat, (x) =>
    Math.abs(x) <= 6 ? 104.2 : null,
  );
  if (!works) throw new Error('passage inférieur : aucun tablier');
  const top = Math.max(...works.deck.ys);
  if (top < 104.15) {
    throw new Error(`passage inférieur : tablier à ${top.toFixed(2)} m, le passage est trop bas`);
  }

  const hf = new HeightField(
    { sample: () => 100 } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  hf.setRamps(works.ramps);

  // The ramp really rises over the lower road: with no deck registered, the
  // lane at the passage climbs the embankment. This is the control: the checks
  // below cannot pass by accident.
  const lifted = hf.groundAt(32, 0);
  if (lifted === null || lifted < 102.3) {
    throw new Error(
      `passage inférieur : la rampe ne monte pas au-dessus de la route (${String(lifted)} m, attendu > 102,3 m)`,
    );
  }

  // Under the deck, the apron must not fill the opening, even before the lower
  // shelf exists; the carriageway of the road on top keeps its ramp up to the
  // abutment instead of diving to the ground under the deck end.
  hf.setDecks([works.deck]);
  const apron = hf.groundAt(30, 4.2);
  if (apron === null || Math.abs(apron - 100) > 0.05) {
    throw new Error(
      `passage inférieur : le tablier remplit le passage (${String(apron)} m, attendu 100 m)`,
    );
  }
  const underFoot = hf.groundAt(32, 0);
  if (underFoot === null || underFoot < 102.3) {
    throw new Error(
      `passage inférieur : l’approche du pont plonge sous le tablier (${String(underFoot)} m, attendu > 102,3 m)`,
    );
  }

  const shelfFor = (edge: typeof under, y: number) =>
    edge.pts.slice(1).map((b, i) => ({
      edgeId: edge.id,
      ax: edge.pts[i].x,
      az: edge.pts[i].z,
      bx: b.x,
      bz: b.z,
      y0: y,
      y1: y,
      halfWidth: edge.width / 2 + ROAD_EDGE,
    }));
  hf.setShelf([...shelfFor(under, 100), ...shelfFor(approach, 100)]);

  const underHeight = hf.groundAt(32, 0);
  if (underHeight === null || Math.abs(underHeight - 100) > 0.05) {
    throw new Error(
      `passage inférieur : la route sous la rampe monte à ${String(underHeight)} m, attendu 100 m`,
    );
  }
  for (let z = -8; z <= 8; z += 1) {
    const h = hf.groundAt(32, z);
    if (h === null || Math.abs(h - 100) > 0.05) {
      throw new Error(
        `passage inférieur : la route est soulevée à z=${z} (${String(h)} m, attendu 100 m)`,
      );
    }
  }
  const wheels = hf.at(32, 0, under.id);
  if (wheels === null || Math.abs(wheels - 100) > 0.05) {
    throw new Error(`passage inférieur : le vélo roule à ${String(wheels)} m au lieu de 100 m`);
  }

  // The bridge's own approach still follows its ramp: the shelf rule must not
  // flatten the embankment that carries the deck.
  const own = hf.groundAt(36, 0);
  if (own === null || own < 102) {
    throw new Error(
      `passage inférieur : l’approche du pont reste à ${String(own)} m, la rampe ne la soulève plus`,
    );
  }

  console.log(
    `passage inférieur : OK (route sous la rampe à 100 m, rampe voisine à ${lifted.toFixed(1)} m, ` +
      `approche du pont à ${own.toFixed(1)} m, tablier à ${top.toFixed(1)} m)`,
  );
}

/**
 * The ramp of an approach must meet the deck with no dip at the joint. The
 * carriageway used to lose its ramp on the last metres before the abutment
 * (the deck's end cap read as an underpass overhead) and a slip road merging
 * into the approach cancelled it as well: the road dived to the ground under
 * the deck end, then climbed back onto the deck. The cyclist passed under the
 * bridge and came up the other side (D902 over the N13 at Valognes).
 */
function runBridgeJointCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 104, pts: [[-160, 0], [-30, 0]] },
      { id: 105, pts: [[-30, 0], [30, 0]], tags: { highway: 'secondary', bridge: 'yes' } },
      { id: 106, pts: [[30, 0], [48, 0], [190, 0]] },
      // The lower road passes under the middle of the span, like the N13.
      { id: 108, pts: [[0, -120], [0, 120]] },
      // A slip road joins the approach at a junction, like the N13 slip road.
      { id: 109, pts: [[48, 0], [48, 60]] },
    ]),
    PROJ,
  );
  const bridge = graph.edges.find((e) => e.bridge);
  if (!bridge) throw new Error('joint de pont : aucune route pont');
  const works = bridgeWorks(bridge, graph, () => 100, (x) =>
    Math.abs(x) <= 6 ? 104.2 : null,
  );
  if (!works) throw new Error('joint de pont : aucun tablier');
  const deckEnd = works.deck.ys[works.deck.ys.length - 1];
  const top = Math.max(...works.deck.ys);
  if (top < 104.15) {
    throw new Error(`joint de pont : tablier à ${top.toFixed(2)} m, le passage est trop bas`);
  }

  const hf = new HeightField(
    { sample: () => 100 } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  hf.setDecks([works.deck]);
  hf.setRamps(works.ramps);
  // Planned shelves: the lower road under the span, the approach and the slip
  // road, all at their own ground level.
  const shelfFor = (edge: (typeof graph.edges)[number]) =>
    edge.pts.slice(1).map((b, i) => ({
      edgeId: edge.id,
      ax: edge.pts[i].x,
      az: edge.pts[i].z,
      bx: b.x,
      bz: b.z,
      y0: 100,
      y1: 100,
      halfWidth: edge.width / 2 + ROAD_EDGE,
    }));
  hf.setShelf(graph.edges.flatMap((e) => (e.bridge ? [] : shelfFor(e))));

  // The approach keeps its ramp right up to the abutment and meets the deck.
  const joint = hf.groundAt(30.5, 0);
  if (joint === null || Math.abs(joint - deckEnd) > 0.2) {
    throw new Error(
      `joint de pont : l’approche est à ${String(joint)} m contre ${deckEnd.toFixed(2)} m au tablier`,
    );
  }
  let lowest = Infinity;
  for (let x = 30.5; x <= 45; x += 0.5) {
    const h = hf.at(x, 0, graph.edges.find((e) => e.pts.some((p) => p.x > 150))!.id);
    if (h === null) continue;
    lowest = Math.min(lowest, h);
    if (x <= 31 && h < deckEnd - 0.3) {
      throw new Error(`joint de pont : l’approche plonge à ${h.toFixed(2)} m à x=${x} m`);
    }
  }
  // A 6 % ramp drops at most 0.9 m over the 15 m read here: anything lower is
  // the dip under the deck end coming back.
  if (lowest < deckEnd - 1.2) {
    throw new Error(
      `joint de pont : l’approche du pont redescend à ${lowest.toFixed(2)} m (tablier à ${deckEnd.toFixed(2)} m)`,
    );
  }
  // A slip road sharing the approach junction must not cancel the ramp there.
  const slip = hf.groundAt(46, 0);
  if (slip === null || slip < 101.1) {
    throw new Error(`joint de pont : la bretelle voisine écrase la rampe (${String(slip)} m, attendu > 101,1 m)`);
  }
  // The road under the span keeps its own level, on the lane and its apron.
  const under = graph.edges.find((e) => e.pts.some((p) => p.z < -100));
  if (!under) throw new Error('joint de pont : aucune route sous le tablier');
  for (const z of [0, 4, 8]) {
    const h = hf.at(0, z, under.id);
    if (h === null || Math.abs(h - 100) > 0.05) {
      throw new Error(`joint de pont : la route sous le tablier monte à ${String(h)} m (z=${z})`);
    }
  }

  console.log(
    `joint de pont : OK (approche à ${joint.toFixed(1)} m au tablier ${deckEnd.toFixed(1)} m, ` +
      `minimum ${lowest.toFixed(1)} m, bretelle à ${slip.toFixed(1)} m, passage à 100 m)`,
  );
}

/**
 * The shoulder of the road under a bridge can still reach the approach just
 * past the abutment. It must not cancel the ramp there: the road on top used
 * to dive to the lower road's level for half a metre at the joint (N13 over
 * the unclassified at Valognes, way 4397839). Under the span itself, the road
 * underneath keeps its own level.
 */
function runAbutmentShelfTrimCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 140, pts: [[-160, 0], [-30, 0]] },
      { id: 141, pts: [[-30, 0], [30, 0]], tags: { highway: 'secondary', bridge: 'yes' } },
      { id: 142, pts: [[30, 0], [190, 0]] },
      // The lower road passes 1.5 m inside the abutment; its 2.9 m shoulder
      // reaches 1.4 m past the joint, onto the approach carriageway.
      { id: 143, pts: [[28.5, -120], [28.5, 120]], tags: { highway: 'unclassified' } },
    ]),
    PROJ,
  );
  const bridge = graph.edges.find((e) => e.bridge);
  const under = graph.edges.find((e) => e.wayId === 143);
  if (!bridge || !under) throw new Error('rampe à la culée : réseau de test incomplet');
  const works = bridgeWorks(bridge, graph, () => 100, (x) =>
    Math.abs(x) <= 6 ? 104.2 : null,
  );
  if (!works) throw new Error('rampe à la culée : aucun tablier');
  const deckEnd = works.deck.ys[works.deck.ys.length - 1];
  if (Math.max(...works.deck.ys) < 104.15) {
    throw new Error('rampe à la culée : le tablier ne monte pas au-dessus du passage');
  }

  const hf = new HeightField(
    { sample: () => 100 } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  hf.setDecks([works.deck]);
  hf.setRamps(works.ramps);
  const shelfFor = (edge: (typeof graph.edges)[number]) =>
    edge.pts.slice(1).map((b, i) => ({
      edgeId: edge.id,
      ax: edge.pts[i].x,
      az: edge.pts[i].z,
      bx: b.x,
      bz: b.z,
      y0: 100,
      y1: 100,
      halfWidth: edge.width / 2 + ROAD_EDGE,
    }));
  hf.setShelf(graph.edges.flatMap((e) => (e.bridge ? [] : shelfFor(e))));

  for (let x = 30.1; x <= 31.6; x += 0.1) {
    const h = hf.groundAt(x, 0);
    if (h === null || h < deckEnd - 0.3) {
      throw new Error(
        `rampe à la culée : l’approche plonge à ${String(h)} m à x=${x.toFixed(1)} m (tablier à ${deckEnd.toFixed(2)} m)`,
      );
    }
  }
  // The lower road keeps its level right up to the abutment face.
  for (const [x, z] of [[28.5, 0], [28.5, 4], [30, 4]] as const) {
    const h = hf.at(x, z, under.id);
    if (h === null || Math.abs(h - 100) > 0.05) {
      throw new Error(
        `rampe à la culée : la route du dessous monte à ${String(h)} m (x=${x}, z=${z})`,
      );
    }
  }
  console.log(
    `rampe à la culée : OK (approche à ${(hf.groundAt(30.5, 0) ?? NaN).toFixed(2)} m contre ${deckEnd.toFixed(2)} m au tablier, route du dessous à 100 m)`,
  );
}

/**
 * Two bridges can share the same approach road. Their ramps then overlap on
 * that road, and the flat ramp of the neighbouring bridge must not lower the
 * raised one: the N13 over the Route de la Ferme lost 0.8 m in the middle of
 * its climb (ways 69588220 and 69588238).
 */
function runSharedApproachRampCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 150, pts: [[-160, 0], [-40, 0]] },
      { id: 151, pts: [[-40, 0], [-10, 0]], tags: { highway: 'secondary', bridge: 'yes' } },
      { id: 152, pts: [[-40, 0], [-10, 20]], tags: { highway: 'secondary', bridge: 'yes' } },
    ]),
    PROJ,
  );
  const high = graph.edges.find((e) => e.wayId === 151);
  const low = graph.edges.find((e) => e.wayId === 152);
  const approach = graph.edges.find((e) => e.wayId === 150);
  if (!high || !low || !approach) throw new Error('rampes superposées : réseau de test incomplet');

  const worksHigh = bridgeWorks(high, graph, () => 100, (x) =>
    x > -28 && x < -22 ? 104.2 : null,
  );
  const worksLow = bridgeWorks(low, graph, () => 100, () => null);
  if (!worksHigh || !worksLow) throw new Error('rampes superposées : aucun tablier');
  const highRamp = worksHigh.ramps.find((r) => r.edgeId === approach.id);
  const lowRamp = worksLow.ramps.find((r) => r.edgeId === approach.id);
  if (!highRamp || !lowRamp) throw new Error('rampes superposées : aucune rampe sur l’approche');

  const levelOf = (ramp: typeof highRamp, x: number): number => {
    for (let i = 1; i < ramp.pts.length; i++) {
      const a = ramp.pts[i - 1];
      const b = ramp.pts[i];
      if ((x <= a.x && x >= b.x) || (x >= a.x && x <= b.x)) {
        const span = b.x - a.x;
        const t = Math.abs(span) > 1e-9 ? (x - a.x) / span : 0;
        return ramp.ys[i - 1] + (ramp.ys[i] - ramp.ys[i - 1]) * t;
      }
    }
    return ramp.ys[ramp.ys.length - 1];
  };
  if (levelOf(highRamp, -70) < 101) {
    throw new Error(
      `rampes superposées : la rampe haute ne monte pas assez (${levelOf(highRamp, -70).toFixed(2)} m à x=-70)`,
    );
  }

  const hf = new HeightField(
    { sample: () => 100 } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  // Flat ramp first: the old tie-break kept the first ramp at equal distance.
  hf.setRamps([...worksLow.ramps, ...worksHigh.ramps]);
  let worst = 0;
  let worstAt = -40;
  for (let x = -45; x >= -105; x -= 1) {
    const want = levelOf(highRamp, x);
    if (want < 100.2) continue;
    const got = hf.groundAt(x, 0);
    const drop = want - (got ?? 0);
    if (drop > worst) {
      worst = drop;
      worstAt = x;
    }
  }
  if (worst > 0.05) {
    throw new Error(
      `rampes superposées : l’approche perd ${worst.toFixed(2)} m à x=${worstAt} m sous la rampe haute`,
    );
  }
  const at = hf.at(-70, 0, approach.id);
  if (at === null || at < 101) {
    throw new Error(`rampes superposées : le vélo roule à ${String(at)} m à x=-70 m`);
  }
  console.log(
    `rampes superposées : OK (rampe haute conservée à ${(hf.groundAt(-70, 0) ?? NaN).toFixed(2)} m à x=-70 m, écart max ${worst.toFixed(2)} m)`,
  );
}

/**
 * The terrain mesh must never cover the road of an underpass. At medium quality
 * the mesh reads `groundAt` every 8 m: when the flat bottom of the cut was only
 * as wide as the carriageway, the first vertex stood above the ribbon and the
 * triangles bridged over the passage. Build the same 8 m mesh from the height
 * field and walk the road under the bridge.
 *
 * `ROAD_LIFT` is copied from `src/roads3d.ts`: that module owns Three.js, and
 * this check stays free of it.
 */
function runUnderpassTerrainCheck(): void {
  const DEM = 100;
  const DEPTH = 5.2;
  const GRID = 8;
  const ROAD_LIFT = 0.22;
  // A short, skewed bridge: its abutment sits a few metres from the crossing,
  // as at the N13 underpasses, and the upper road keeps its shelf and ramp
  // right beside the cut.
  const graph = RoadGraph.build(
    ways([
      { id: 120, pts: [[-30, 0], [2, 0]], tags: { highway: 'trunk', bridge: 'yes' } },
      { id: 122, pts: [[2, 0], [120, 0]], tags: { highway: 'trunk' } },
      { id: 121, pts: [[0, -120], [0, 120]] },
    ]),
    PROJ,
  );
  const bridge = graph.edges.find((e) => e.bridge);
  const under = graph.edges.find((e) => e.wayId === 121);
  const upper = graph.edges.find((e) => e.wayId === 122);
  if (!bridge || !under || !upper) throw new Error('terrain du passage : réseau de test incomplet');

  const hf = new HeightField(
    { sample: () => DEM } as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
  // The shelves `plan` would push under the bridge: none for the bridge edge,
  // one every 3 m for the road below. Registered before the cut, as in the app.
  const shelves: Parameters<HeightField['setShelf']>[0] = [];
  for (let z = -120; z < 120; z += 3) {
    shelves.push({
      edgeId: under.id,
      ax: 0,
      az: z,
      bx: 0,
      bz: Math.min(120, z + 3),
      y0: DEM,
      y1: DEM,
      halfWidth: under.width / 2 + ROAD_EDGE,
    });
  }
  for (let x = 2; x < 120; x += 3) {
    shelves.push({
      edgeId: upper.id,
      ax: x,
      az: 0,
      bx: Math.min(120, x + 3),
      bz: 0,
      y0: DEM,
      y1: DEM,
      halfWidth: upper.width / 2 + ROAD_EDGE,
    });
  }
  hf.setShelf(shelves);
  lowerUnderpasses(graph, hf);
  // The bridge approach spreads its lift onto the upper road: this is the
  // shelf that used to win near the abutment and bridge the terrain over the
  // passage.
  hf.setRamps([
    {
      edgeId: upper.id,
      edgeIds: [upper.id],
      pts: [
        { x: 2, z: 0 },
        { x: 120, z: 0 },
      ],
      ys: [DEM + 3, DEM + 3],
      halfWidth: upper.width / 2 + ROAD_EDGE,
    },
  ]);
  const lifted = hf.groundAt(8, 0);
  if (lifted === null || lifted < DEM + 2.5) {
    throw new Error(`terrain du passage : la route du dessus ne monte plus (${String(lifted)} m)`);
  }

  const roadAt = (z: number): number => hf.groundAt(0, z) ?? NaN;
  const level = roadAt(3);
  if (!(Math.abs(level - (DEM - DEPTH)) < 0.1)) {
    throw new Error(
      `terrain du passage : la route descend à ${level.toFixed(1)} m, attendu ${(DEM - DEPTH).toFixed(1)} m`,
    );
  }

  // The medium preset samples a 320 m chunk with 40 segments: one vertex every
  // 8 m. Read the vertices through `terrainAt` (what the mesh uses), then
  // interpolate on the two triangles the terrain layer builds (a-c-b and b-c-d).
  const vertex = (ix: number, iz: number): number => hf.terrainAt(ix * GRID, iz * GRID) ?? NaN;
  const meshAt = (x: number, z: number): number => {
    const ix = Math.floor(x / GRID);
    const iz = Math.floor(z / GRID);
    const u = x / GRID - ix;
    const v = z / GRID - iz;
    const ha = vertex(ix, iz);
    const hb = vertex(ix + 1, iz);
    const hc = vertex(ix, iz + 1);
    const hd = vertex(ix + 1, iz + 1);
    return u + v <= 1
      ? ha + u * (hb - ha) + v * (hc - ha)
      : hd + (1 - u) * (hc - hd) + (1 - v) * (hb - hd);
  };

  // The check covers the road where it passes under the deck: that is where
  // the mesh used to bridge over the passage. The open cutting either side is
  // left to the shelf apron.
  const half = under.width / 2;
  const span = bridge.width / 2 + 2;
  let worst = Infinity;
  let worstAt = '';
  for (let z = -span; z <= span; z += 0.5) {
    const ribbon = roadAt(z) + ROAD_LIFT;
    for (let x = -half; x <= half; x += 0.5) {
      const margin = ribbon - meshAt(x, z);
      if (margin < worst) {
        worst = margin;
        worstAt = `x=${x.toFixed(1)} m, z=${z} m`;
      }
    }
  }
  if (worst < 0.05) {
    throw new Error(
      `terrain du passage : le terrain monte à ${(-worst).toFixed(2)} m au-dessus de la route (${worstAt})`,
    );
  }
  // Without the cut the natural ground would sit above the road: the bench
  // would pass even if the terrain did not follow it.
  if (DEM - level < DEPTH / 2) {
    throw new Error('terrain du passage : le terrain naturel ne domine pas la route, le test ne prouve rien');
  }
  console.log(
    `terrain du passage : OK (maille de ${GRID} m, ${worst.toFixed(2)} m de marge sous la route, route ${(DEM - level).toFixed(1)} m sous le terrain naturel, approche voisine à ${lifted.toFixed(1)} m)`,
  );
}

/**
 * Walls, hedges and fences: only real barrier types get a volume, and every
 * volume is pushed off the carriageway and stays on the ground.
 */
function runBarrierChecks(): void {
  const hedge = barrierStyleOf({ barrier: 'hedge' });
  if (!hedge || hedge.kind !== 'hedge') throw new Error('clôture : haie non reconnue');
  const wall = barrierStyleOf({ barrier: 'wall', height: '2.6' });
  if (!wall || wall.kind !== 'wall' || Math.abs(wall.height - 2.6) > 1e-6) {
    throw new Error(`clôture : muret mal interprété (${JSON.stringify(wall)})`);
  }
  const fence = barrierStyleOf({ barrier: 'fence' });
  if (!fence || fence.kind !== 'fence' || fence.thickness > 0.3) {
    throw new Error('clôture : barrière non reconnue ou trop épaisse');
  }
  for (const value of ['gate', 'bollard', 'no', 'entrance']) {
    if (barrierStyleOf({ barrier: value }) !== null) {
      throw new Error(`clôture : « ${value} » ne devrait pas produire de mur`);
    }
  }
  if (barrierStyleOf({ highway: 'residential' }) !== null) {
    throw new Error('clôture : une route sans barrier a produit un mur');
  }

  // A line of trees (`natural=tree_row`) is the other way mappers draw a
  // roadside hedge: it must render, as a lower and narrower hedge, and it must
  // reach the barrier bucket instead of the ground-cover areas.
  const row = barrierStyleOf({ natural: 'tree_row' });
  if (!row || row.kind !== 'hedge' || !row.treeRow) {
    throw new Error('clôture : un alignement natural=tree_row n’est pas rendu en haie');
  }
  if (row.height >= hedge.height || row.thickness >= hedge.thickness) {
    throw new Error(
      `clôture : haie d’arbres de ${row.height} m, pas plus basse que la haie taillée (${hedge.height} m)`,
    );
  }
  const taggedRow = barrierStyleOf({ natural: 'tree_row', height: '2.4' });
  if (!taggedRow || Math.abs(taggedRow.height - 2.4) > 1e-6) {
    throw new Error('clôture : la hauteur taguée d’un alignement d’arbres est ignorée');
  }
  if (barrierStyleOf({ natural: 'tree_row', barrier: 'gate' }) !== null) {
    throw new Error('clôture : un portail natural=tree_row a produit une haie');
  }
  const buckets = classify(
    ways([
      { id: 50, pts: [[-40, 20], [40, 20]], tags: { natural: 'tree_row' } },
      { id: 51, pts: [[-40, -20], [40, -20]], tags: { barrier: 'wall' } },
      { id: 52, pts: [[-40, 40], [40, 40], [40, 60], [-40, 40]], tags: { natural: 'wood' } },
    ]),
  );
  if (buckets.barriers.length !== 2) {
    throw new Error(
      `clôture : ${buckets.barriers.length} barrières classées, attendu 2 (tree_row + wall)`,
    );
  }
  if (buckets.areas.length !== 1) {
    throw new Error(`clôture : ${buckets.areas.length} zones, attendu 1 (le bois)`);
  }

  // A barrier mapped on the road axis must end up outside the carriageway.
  const roads = buildRoadIndex(
    ways([{ id: 40, pts: [[-80, 0], [80, 0]], tags: { highway: 'residential' } }]),
    PROJ,
  );
  const hit = roads.nearest(0, 0);
  if (!hit) throw new Error('clôture : aucune route indexée');
  const limit = hit.half + ROAD_EDGE + ROAD_CLEARANCE;
  const onAxis = clampToRoadside(
    [{ x: -20, z: 0 }, { x: 0, z: 0 }, { x: 20, z: 0 }],
    roads,
  );
  for (const p of onAxis) {
    if (Math.abs(p.z) < limit - 1e-3) {
      throw new Error(`clôture : point resté à ${p.z.toFixed(2)} m de l’axe (minimum ${limit})`);
    }
  }
  const inside = clampToRoadside([{ x: 0, z: 1.2 }], roads);
  if (Math.abs(inside[0].z) < limit - 1e-3) {
    throw new Error('clôture : une haie tracée dans la voie n’a pas été repoussée');
  }
  const kept = clampToRoadside([{ x: 0, z: 12 }], roads);
  if (kept[0].z !== 12) {
    throw new Error(`clôture : un mur déjà hors chaussée a bougé (z=${kept[0].z})`);
  }

  // At a crossing, a sample pushed off one road must not stay on the other.
  const cross = buildRoadIndex(
    ways([
      { id: 60, pts: [[-80, 0], [80, 0]], tags: { highway: 'residential' } },
      { id: 61, pts: [[0, -80], [0, 80]], tags: { highway: 'residential' } },
    ]),
    PROJ,
  );
  const corner = clampToRoadside([{ x: 1, z: 1 }], cross)[0];
  for (const value of [corner.x, corner.z]) {
    if (Math.abs(value) < limit - 1e-3) {
      throw new Error(
        `clôture : au carrefour, un point reste à ${Math.abs(value).toFixed(2)} m d’un axe (minimum ${limit.toFixed(2)})`,
      );
    }
  }

  // The extruded volume must start under the ground, stop at the style height
  // and never reach the carriageway. The blacktop reaches `half + ROAD_EDGE`:
  // a volume clamped to the nominal width would sit on the painted kerb.
  const flat = () => 100;
  const line = onAxis;
  const blacktop = hit.half + ROAD_EDGE;
  for (const style of [wall, hedge]) {
    const built = wallGeometry(line, style, flat);
    for (let i = 0; i < built.positions.length; i += 3) {
      const z = Math.abs(built.positions[i + 2]);
      if (z < blacktop - 1e-3) {
        throw new Error(
          `clôture : ${style.kind} à ${z.toFixed(2)} m de l’axe, sur la chaussée (${blacktop.toFixed(2)} m de demi-largeur)`,
        );
      }
    }
  }
  const mesh = wallGeometry(line, wall, flat);
  if (mesh.positions.length === 0 || mesh.positions.length % 9 !== 0) {
    throw new Error('clôture : géométrie vide ou incomplète');
  }
  if (mesh.positions.length !== mesh.colors.length) {
    throw new Error('clôture : couleurs et positions désynchronisées');
  }
  for (let i = 0; i < mesh.positions.length; i += 3) {
    const y = mesh.positions[i + 1];
    const z = mesh.positions[i + 2];
    if (!Number.isFinite(y) || !Number.isFinite(z)) throw new Error('clôture : NaN dans la géométrie');
    if (Math.abs(z) < blacktop - 1e-3) {
      throw new Error(
        `clôture : un sommet empiète sur la chaussée (z=${Math.abs(z).toFixed(2)} m, bord à ${blacktop.toFixed(2)} m)`,
      );
    }
    if (y < 100 - 0.55) throw new Error(`clôture : base à ${y.toFixed(2)} m, non enterrée`);
    if (y > 100 + wall.height + 0.05) {
      throw new Error(`clôture : sommet à ${y.toFixed(2)} m, au-dessus de la hauteur du muret`);
    }
  }

  // Trees and buildings follow the same edge: a crown over the lane and a
  // façade left on the blacktop are both refused.
  const treeAt = (z: number) => treeOverRoad(roads, 0, z, 1);
  if (!treeAt(blacktop + 0.5)) {
    throw new Error('clôture : un arbre dont le houppier déborde sur la chaussée est accepté');
  }
  const farTree = blacktop + ROAD_CLEARANCE + 2.1 + 0.5;
  if (treeAt(farTree)) {
    throw new Error(`clôture : un arbre à ${farTree.toFixed(2)} m de l’axe est refusé`);
  }
  const house = clampToRoadside(
    [{ x: -6, z: 2 }, { x: 6, z: 2 }, { x: 6, z: 5 }, { x: -6, z: 5 }],
    roads,
    0.1,
  );
  for (const p of house) {
    if (Math.abs(p.z) < blacktop - 1e-3) {
      throw new Error(`habitation : une façade reste à ${p.z.toFixed(2)} m de l’axe, sur la chaussée`);
    }
  }

  // A junction apron is painted wider than the ribbons: a hedge crossing it
  // must be pushed out of the apron, not only off the two axes.
  const apronRadius = 8 * 0.62;
  const apron = buildRoadIndex(
    ways([{ id: 70, pts: [[-80, 0], [80, 0]], tags: { highway: 'primary' } }]),
    PROJ,
    [{ x: 0, z: 0, radius: apronRadius }],
  );
  const beside = clampToRoadside([{ x: 0, z: 1 }], apron)[0];
  if (Math.hypot(beside.x, beside.z) < apronRadius + ROAD_CLEARANCE - 1e-3) {
    throw new Error(
      `clôture : une haie reste sur l’apron du carrefour (${Math.hypot(beside.x, beside.z).toFixed(2)} m du centre, minimum ${(apronRadius + ROAD_CLEARANCE).toFixed(2)})`,
    );
  }
  if (!treeOverRoad(apron, 0, 3, 1) || treeOverRoad(apron, 0, apronRadius + ROAD_CLEARANCE + 2.1 + 0.5, 1)) {
    throw new Error('clôture : un arbre est mal écarté de l’apron du carrefour');
  }

  // A hedge carried across the carriageway must be cut at the kerbs instead of
  // being pushed point by point into a green wall over the blacktop.
  const junctionRoads = buildRoadIndex(
    ways([
      { id: 80, pts: [[-80, 0], [80, 0]], tags: { highway: 'tertiary' } },
      { id: 81, pts: [[0, 0], [0, 80]], tags: { highway: 'unclassified' } },
    ]),
    PROJ,
  );
  const alongLine: { x: number; z: number }[] = [];
  for (let x = -30; x <= 30; x += 3) alongLine.push({ x, z: 3 });
  const mouth = cutAtRoadCrossings(clampToRoadside(alongLine, junctionRoads), junctionRoads);
  if (mouth.length !== 2) {
    throw new Error(`clôture : haie de rue coupée en ${mouth.length} morceaux, attendu 2`);
  }
  for (const piece of mouth) {
    if (piece.some((p) => p.x < 0) && piece.some((p) => p.x > 0)) {
      throw new Error('clôture : une haie barre encore l’entrée de la rue');
    }
  }

  const acrossLine: { x: number; z: number }[] = [];
  for (let z = -20; z <= 20; z += 3) acrossLine.push({ x: 10, z });
  const acrossPieces = cutAtRoadCrossings(clampToRoadside(acrossLine, junctionRoads), junctionRoads);
  if (acrossPieces.length !== 2) {
    throw new Error(`clôture : haie en travers coupée en ${acrossPieces.length} morceaux, attendu 2`);
  }
  for (const piece of acrossPieces) {
    const above = piece.every((p) => p.z > 3);
    const below = piece.every((p) => p.z < -3);
    if (!above && !below) throw new Error('clôture : une haie en travers reste sur la chaussée');
  }

  // A narrow track is only 3,4 m wide: the cut must not rely on the road width.
  const trackRoads = buildRoadIndex(
    ways([{ id: 83, pts: [[-80, 0], [80, 0]], tags: { highway: 'track' } }]),
    PROJ,
  );
  const trackPieces = cutAtRoadCrossings(
    clampToRoadside(
      [{ x: 10, z: -8 }, { x: 10, z: -2 }, { x: 10, z: 1 }, { x: 10, z: 7 }],
      trackRoads,
    ),
    trackRoads,
  );
  if (trackPieces.length !== 2) {
    throw new Error(`clôture : haie en travers d’un chemin coupée en ${trackPieces.length} morceaux`);
  }
  for (const piece of trackPieces) {
    if (piece.some((p) => Math.abs(p.z) < 1.7)) {
      throw new Error('clôture : une haie reste sur un chemin de 3,4 m');
    }
  }

  // A hedge that runs beside the road must stay in one piece: no false cut.
  const straight = buildRoadIndex(
    ways([{ id: 82, pts: [[-80, 0], [80, 0]], tags: { highway: 'tertiary' } }]),
    PROJ,
  );
  const besideLine = cutAtRoadCrossings(clampToRoadside(alongLine, straight), straight);
  if (besideLine.length !== 1) {
    throw new Error(`clôture : une haie le long de la route est coupée en ${besideLine.length} morceaux`);
  }

  // On a slope the wall must still hug the ground at both of its ends.
  const slope = (x: number) => 100 + x * 0.2;
  const sloped = wallGeometry([{ x: 0, z: 0 }, { x: 10, z: 0 }], wall, slope);
  for (let i = 0; i < sloped.positions.length; i += 3) {
    const x = sloped.positions[i];
    const y = sloped.positions[i + 1];
    const ground = slope(x);
    if (y < ground - 0.55 || y > ground + wall.height + 0.05) {
      throw new Error(`clôture : mur décollé du terrain en pente (y=${y.toFixed(2)} pour ${ground.toFixed(2)})`);
    }
  }

  console.log(
    `clôtures : OK (haie, muret 2,6 m, barrière, alignement d’arbres en haie basse, portails rendus en mobilier, haie et muret hors chaussée à ${limit.toFixed(2)} m de l’axe, arbre et façade écartés, apron de carrefour dégagé, haies en travers coupées aux trottoirs, volume enterré et collé à la pente)`,
  );
}

/**
 * Water: a river is not a stream, and a riverbank mapped as an area is water,
 * not a centreline that the renderer silently dropped.
 */
function runWaterChecks(): void {
  const river = waterHalfWidth({ waterway: 'river' });
  const stream = waterHalfWidth({ waterway: 'stream' });
  const ditch = waterHalfWidth({ waterway: 'ditch' });
  if (!(river > stream && stream > ditch)) {
    throw new Error(
      `eau : demi-largeurs incohérentes (rivière ${river} m, ruisseau ${stream} m, fossé ${ditch} m)`,
    );
  }
  if (Math.abs(waterHalfWidth({ waterway: 'stream', width: '12' }) - 6) > 1e-6) {
    throw new Error('eau : la largeur taguée n’est pas lue');
  }
  if (waterHalfWidth({ waterway: 'river', width: '1000' }) > 40) {
    throw new Error('eau : une largeur aberrante n’est pas plafonnée');
  }

  const banks = classify(
    ways([
      {
        id: 99,
        pts: [[-30, 0], [30, 0], [30, 20], [-30, 20]],
        tags: { waterway: 'riverbank' },
      },
    ]),
  );
  if (banks.areas.length !== 1 || banks.waterways.length !== 0) {
    throw new Error(
      `eau : berge classée en ${banks.waterways.length} cours d’eau et ${banks.areas.length} surface, attendu 0 et 1`,
    );
  }

  console.log(
    `eau : OK (demi-largeurs rivière ${river} m, ruisseau ${stream} m, fossé ${ditch} m, ` +
      'largeur taguée lue, berge en surface)',
  );
}

/**
 * The sea is cut by natural=coastline. Low land behind the coast stays dry even
 * below sea level (a polder), and an estuary fills up to its head without
 * flooding the banks.
 */
function runSeaChecks(): void {
  if (SEA_LEVEL !== 0) throw new Error(`mer : niveau ${SEA_LEVEL} m, attendu 0 m`);

  const low = (): number => -2;
  // Land on the left, water on the right: heading north with the sea east.
  const coast = [[{ x: 0, z: 200 }, { x: 0, z: -200 }]];
  const polder = SeaMask.build(coast, low, 200, 80);
  if (!polder.isSea(100, 0)) throw new Error('mer : la côte n’a pas rempli la mer');
  if (polder.isSea(-100, 0)) {
    throw new Error('mer : la terre basse derrière la côte est inondée');
  }

  // A shallow shelf is sea, the low cliff behind it is land.
  const shallow = (x: number): number => (x > 0 ? (x > 50 ? 1.2 : 0.2) : 2);
  const shelf = SeaMask.build(coast, shallow, 200, 80);
  if (!shelf.isSea(30, 0) || shelf.isSea(80, 0)) {
    throw new Error('mer : le niveau de la mer ne sépare pas le haut-fond de la côte');
  }

  // Estuary: two banks open to the east and a head upstream, low land outside.
  const estuary = [
    [{ x: 0, z: -20 }, { x: 200, z: -20 }],
    [{ x: 200, z: 20 }, { x: 0, z: 20 }],
    [{ x: 0, z: 20 }, { x: 0, z: -20 }],
  ];
  const mouth = SeaMask.build(estuary, low, 200, 80);
  if (!mouth.isSea(90, 0)) throw new Error('mer : l’estuaire n’est pas rempli');
  if (mouth.isSea(90, 60) || mouth.isSea(90, -60)) {
    throw new Error('mer : l’eau passe derrière les berges de l’estuaire');
  }
  if (mouth.isSea(-60, 0)) throw new Error('mer : l’eau passe derrière la tête de l’estuaire');

  const inland = SeaMask.build([], low, 200, 80);
  if (inland.seaCells !== 0) throw new Error('mer : un bassin sans littoral est devenu une mer');

  console.log(
    `mer : OK (niveau ${SEA_LEVEL} m, terre basse à -2 m laissée sèche, haut-fond à 0,2 m en eau, ` +
      `estuaire rempli, berges et tête sèches, aucun littoral sans mer)`,
  );
}

function runOcclusionChecks(): void {
  const boxes: BuildingBox[] = [
    { minX: 2, maxX: 9, minY: 0, maxY: 12, minZ: -4, maxZ: 4 },
    { minX: 20, maxX: 28, minY: 0, maxY: 9, minZ: -4, maxZ: 4 },
  ];

  // Line of sight straight into the first façade: the camera must stop before it.
  const hit = firstBlocked(boxes, 0, 1.4, 0, 6, 2.1, 0, 0.5);
  if (hit === null) throw new Error('occlusion: the wall between rider and camera was missed');
  const camX = 0 + (6 - 0) * hit;
  if (camX > 2) {
    throw new Error(`occlusion: camera ends at x=${camX.toFixed(2)}, inside the wall at x=2`);
  }

  // Same segment raised above the roof: the view is clear.
  if (firstBlocked(boxes, 0, 30, 0, 6, 32, 0, 0.5) !== null) {
    throw new Error('occlusion: a segment above the roofs was flagged as blocked');
  }

  // Looking away from the building: clear.
  if (firstBlocked(boxes, 0, 1.4, 0, -6, 2.1, 0, 0.5) !== null) {
    throw new Error('occlusion: a segment looking away from the building was blocked');
  }

  // Nearest of two aligned boxes wins.
  // Array order must not win: the nearest façade along the ray is the one at x=2.
  const nearest = firstBlocked(
    [{ minX: 10, maxX: 12, minY: 0, maxY: 20, minZ: -2, maxZ: 2 }, ...boxes],
    0,
    1.4,
    0,
    30,
    2.1,
    0,
    0.2,
  );
  if (nearest === null || nearest < 0.05 || nearest > 0.07) {
    throw new Error(`occlusion: expected the nearest façade (t≈0.06), got ${String(nearest)}`);
  }

  // The function actually used by the scene: the final camera point must sit on
  // the rider's side of the wall, never inside the building.
  const pulled = cameraPoint(boxes, 0, 1.4, 0, 8, 2.1, 0);
  if (pulled.x > 2) {
    throw new Error(`occlusion: camera kept at x=${pulled.x.toFixed(2)}, behind the façade (x=2)`);
  }
  const free = cameraPoint(boxes, 0, 30, 0, 8, 32, 0);
  if (free.x !== 8) {
    throw new Error(`occlusion: a clear view was shortened to x=${free.x.toFixed(2)}`);
  }

  // Tight alley at the longest pull-back: the façade is closer than the 20 %
  // minimum. Backing up to that minimum would bury the camera in the wall, so
  // it must stay in front of the façade and rise above the rider's head.
  const tight: BuildingBox[] = [{ minX: 1, maxX: 30, minY: 90, maxY: 130, minZ: -8, maxZ: 8 }];
  const squeezed = cameraPoint(tight, 0, 101.35, 0, 12, 102.7, 0);
  if (squeezed.x > 1) {
    throw new Error(
      `occlusion: camera kept at x=${squeezed.x.toFixed(2)}, inside the façade (x=1)`,
    );
  }
  if (squeezed.y < 101.35 + 1.5) {
    throw new Error(
      `occlusion: camera only lifted to y=${squeezed.y.toFixed(2)}, at the rider's head`,
    );
  }
  const reach = Math.hypot(squeezed.x, squeezed.y - 101.35, squeezed.z);
  if (Math.abs(reach - 2.4) > 0.05) {
    throw new Error(`occlusion: camera settled ${reach.toFixed(2)} m from the rider, not 2.4 m`);
  }

  console.log(
    'occlusion caméra : OK (mur, toit, dos tourné, deux murs alignés, recul, ruelle étroite)',
  );
}

/**
 * GPX export: the trace keeps one point every 5 m (so a slow ride does not pad
 * the file), never loses its start when the cap is reached, and writes a GPX
 * 1.1 file with altitude and timestamp on every point.
 */
function runGpxChecks(): void {
  const track = new RideTrack();
  const t0 = Date.UTC(2026, 11, 3, 9, 0, 0);
  if (!track.add(-1.522304, 49.477183, 112.4, t0)) {
    throw new Error('gpx: le premier point doit toujours être gardé');
  }
  // 2 m away: below the 5 m spacing, so it must be dropped.
  if (track.add(-1.522304, 49.4772, 112.6, t0 + 2000)) {
    throw new Error('gpx: un point à 2 m a été gardé');
  }
  // 11 m away: kept, with its altitude and timestamp.
  if (!track.add(-1.522304, 49.477283, 113.2, t0 + 4000)) {
    throw new Error('gpx: un point à 11 m a été écarté');
  }
  if (track.points.length !== 2) {
    throw new Error(`gpx: ${track.points.length} points au lieu de 2`);
  }

  const gpx = toGpx(track.points, { name: 'Col & côte <test>', time: t0 });
  const points = gpx.match(/<trkpt /g)?.length ?? 0;
  if (points !== 2) {
    throw new Error(`gpx: ${points} balises <trkpt> au lieu de 2`);
  }
  if ((gpx.match(/<\/trkpt>/g)?.length ?? 0) !== points) {
    throw new Error('gpx: balises <trkpt> non fermées');
  }
  for (const needle of [
    '<gpx version="1.1"',
    'lat="49.477183"',
    'lon="-1.522304"',
    '<ele>112.4</ele>',
    '<time>2026-12-03T09:00:00.000Z</time>',
    'Col &amp; côte &lt;test&gt;',
  ]) {
    if (!gpx.includes(needle)) throw new Error(`gpx: « ${needle} » absent du fichier`);
  }
  if (gpxFileName(t0) !== 'enrouelibre-2026-12-03-0900.gpx') {
    throw new Error(`gpx: nom de fichier inattendu « ${gpxFileName(t0)} »`);
  }

  // A very long ride is decimated instead of losing its first kilometres.
  const long = new RideTrack();
  for (let i = 0; i < 20050; i++) long.add(i * 0.01, 0, 100, t0 + i * 1000);
  if (long.points.length > 20000) {
    throw new Error(`gpx: ${long.points.length} points, plafond dépassé`);
  }
  if (long.points.length < 10000) {
    throw new Error(`gpx: ${long.points.length} points, trace trop amputée`);
  }
  if (long.points[0].lon !== 0) {
    throw new Error('gpx: le début de la sortie a été perdu');
  }
  if (Math.abs(long.points[long.points.length - 1].lon - 200.49) > 1e-9) {
    throw new Error('gpx: la fin de la sortie a été perdue');
  }

  console.log(
    'GPX : OK (1 point/5 m, altitude, horodatage, échappement XML, décimation sans perdre le début)',
  );
}

const results = cases.map(runCase);

console.log(
  '\nCas                        distance  carrefours  virages  erreur max  erreur moy  glisse max  décalé  au carrefour',
);
for (const r of results) {
  console.log(
    `${r.name.padEnd(26)} ${r.distance.toFixed(0).padStart(6)} m ${String(r.junctions).padStart(10)} ` +
      `${String(r.sharpTurns).padStart(8)} ${(r.maxError.toFixed(1) + '°').padStart(11)} ` +
      `${(r.meanError.toFixed(2) + '°').padStart(11)} ${(r.maxSlip * 100).toFixed(1).padStart(9)} % ` +
      `${r.misaligned.toFixed(2).padStart(6)} m ` +
      `${r.choiceDistance.toFixed(1).padStart(5)} m · ${(r.maxChoosingTravel * 3.6).toFixed(1)} km/h · ` +
      `sim ${(r.minChoosingPhysics * 3.6).toFixed(1)} km/h`,
  );
}

runOcclusionChecks();
await runBocageChecks();
runLockedDirectionCheck();
runApexCheck();
runGuidedJunctionCheck();
runGuidedCornerCheck();
runDeadEndCheck();
runResumeCheck();
runSignDistanceCheck();
runSignChoiceCheck();
runSignSpotCheck();
runBridgeDeckCheck();
runBridgeRampCheck();
runTunnelChecks();
runUnderpassShelfCheck();
runBridgeJointCheck();
runAbutmentShelfTrimCheck();
runSharedApproachRampCheck();
runUnderpassTerrainCheck();
runBarrierChecks();
runFurnitureChecks();
runGpxChecks();
runExportChecks();
runLapChecks();
runChartChecks();
runGroundPhotoChecks();
runTreePhotoChecks();
runRoadSignChecks();
await runExtraHouseChecks();
runMnhChecks();
runWaterChecks();
runSeaChecks();
runRouteChecks();
runItineraryChecks();
runIntervalsChecks();
runWorkoutChecks();
runResumeChecks();
runClimbChecks();
runHistoryChecks();
runRiderChecks();
runBackupChecks();
runGradeChecks();
runUturnChecks();
runEnvironmentChecks();
runCadenceChecks();
runTrainerChecks();
await runFtmsChecks();
runAltitudeChecks();
runLeanChecks();
runHedgeChecks();
runFacadeChecks();
runRoofChecks();
runColRouteChecks();
runPerfChecks();
await runTileChecks();

// A 90° corner drawn as a single OSM vertex makes the tangent jump in one
// frame, so a couple of frames of lag is unavoidable there. What must never
// happen again is the bike sliding sideways for metres: the mean error and the
// distance ridden while badly misaligned are the meaningful guards, plus a
// hard ceiling that catches a 180° flip.
const MEAN_ERROR_DEG = 1.5;
const MAX_ERROR_DEG = 100;
const MAX_MISALIGNED_M = 1.5;

let failures = 0;
for (const r of results) {
  const problems: string[] = [];
  if (r.distance < 50) problems.push(`only ${r.distance.toFixed(0)} m ridden`);
  if (r.maxError > MAX_ERROR_DEG) {
    problems.push(`heading flipped ${r.maxError.toFixed(1)}° away from the travel direction`);
  }
  if (r.meanError > MEAN_ERROR_DEG) {
    problems.push(`mean heading error ${r.meanError.toFixed(2)}° > ${MEAN_ERROR_DEG}°`);
  }
  if (r.misaligned > MAX_MISALIGNED_M) {
    problems.push(`${r.misaligned.toFixed(2)} m ridden more than 15° off the travel direction`);
  }
  // A junction must slow the bike to walking pace without stopping it, while
  // the telemetry keeps the simulated speed.
  if (r.junctions > 0 && r.choiceDistance < 1) {
    problems.push(`rider stood still at the junction (${r.choiceDistance.toFixed(2)} m covered)`);
  }
  if (r.junctions > 0 && r.maxChoosingTravel > 2.2) {
    problems.push(
      `junction entered at ${(r.maxChoosingTravel * 3.6).toFixed(1)} km/h, not at walking pace`,
    );
  }
  if (r.junctions > 0 && r.minChoosingPhysics < 5) {
    problems.push(
      `simulated speed fell to ${(r.minChoosingPhysics * 3.6).toFixed(1)} km/h at a junction`,
    );
  }
  if (problems.length > 0) {
    failures++;
    console.error(`ÉCHEC — ${r.name} : ${problems.join(' ; ')}`);
  }
}

const junctionCases = results.filter((r) => r.junctions > 0).length;
const sharpCases = results.filter((r) => r.sharpTurns > 0).length;
if (junctionCases < 3) {
  failures++;
  console.error(`ÉCHEC — seulement ${junctionCases} cas ont traversé un carrefour`);
}
if (sharpCases < 2) {
  failures++;
  console.error(`ÉCHEC — seulement ${sharpCases} cas ont pris un virage serré`);
}

if (failures > 0) {
  throw new Error(`${failures} vérification(s) en échec.`);
}
console.log(
  `\nAlignement OK sur ${results.length} cas (${sharpCases} avec virage serré, ${junctionCases} avec carrefour).`,
);

/**
 * The direction panels of a junction stand beside the road each one
 * announces, on the right-hand kerb, fully off the blacktop: none hangs over
 * the lane the rider follows.
 */
function runSignSpotCheck(): void {
  const graph = RoadGraph.build(
    ways([
      { id: 90, pts: [[-100, 0], [0, 0], [100, 0]], tags: { highway: 'tertiary' } },
      { id: 91, pts: [[0, -100], [0, 0]], tags: { highway: 'residential' } },
    ]),
    PROJ,
  );
  const node = graph.junctionNodes()[0];
  if (!node) throw new Error('panneaux : carrefour absent du graphe');
  const options: DirectionOption[] = node.edges.map((edgeId) => {
    const edge = graph.edge(edgeId);
    return {
      edgeId,
      dir: edge.a === node.id ? 1 : -1,
      bearing: 0,
      delta: 0,
      name: 'Rue',
      highway: edge.highway,
      width: edge.width,
    };
  });
  const spots = directionSignSpots(graph, options, node.x, node.z, GROUND);
  if (spots.length !== options.length || options.length !== 3) {
    throw new Error(`panneaux : ${spots.length} panneau(x) pour ${options.length} routes`);
  }
  for (let i = 0; i < options.length; i++) {
    const edge = graph.edge(options[i].edgeId);
    const spot = spots[i];
    // Nearest point of the announced road, and its tangent there.
    let best = { dist: Infinity, tx: 0, tz: 0, px: 0, pz: 0 };
    for (let k = 1; k < edge.pts.length; k++) {
      const a = edge.pts[k - 1];
      const b = edge.pts[k];
      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const len2 = vx * vx + vz * vz || 1;
      let t = ((spot.x - a.x) * vx + (spot.z - a.z) * vz) / len2;
      t = Math.max(0, Math.min(1, t));
      const px = a.x + vx * t;
      const pz = a.z + vz * t;
      const dist = Math.hypot(spot.x - px, spot.z - pz);
      if (dist < best.dist) {
        const len = Math.sqrt(len2);
        // Tangent in the direction the rider leaves the junction.
        best = { dist, tx: (vx / len) * options[i].dir, tz: (vz / len) * options[i].dir, px, pz };
      }
    }
    const clearance = edge.width / 2 + ROAD_EDGE + SIGN_PANEL_WIDTH / 2 + 0.3;
    if (best.dist < clearance) {
      throw new Error(
        `panneaux : panneau à ${best.dist.toFixed(2)} m de l’axe (minimum ${clearance.toFixed(2)} m, bord de chaussée dégagé)`,
      );
    }
    // Right-hand kerb of the traffic leaving the junction: right(d) = (-dz, dx).
    const lateral = (spot.x - best.px) * -best.tz + (spot.z - best.pz) * best.tx;
    if (lateral <= 0) {
      throw new Error(`panneaux : panneau du mauvais côté de la route (${lateral.toFixed(2)} m)`);
    }
  }
  console.log(`panneaux sur les côtés : OK (${spots.length} panneaux, chacun au bord droit de sa route, hors chaussée)`);
}
