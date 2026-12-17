// Checks for the two faults the Alpe d'Huez ride exposed:
//   1. the grade of a hairpin came out doubled, because it was a centred
//      difference taken 6 m ahead and 6 m behind along the heading: on a
//      hairpin those two samples land on the leg below and on the leg above;
//   2. the road was banked with the hillside, because the ribbon took its two
//      edges from the DEM either side of the centreline.
//
// No browser and no renderer: plain maths, a synthetic DEM and a real
// HeightField. Run with `npm run test:headless`.

import * as THREE from 'three';
import { LocalProjection } from '../src/geo';
import { parseIncline, RoadGraph } from '../src/graph';
import { HeightField } from '../src/height';
import type { RawWay } from '../src/osm';
import { RidePhysics } from '../src/physics';
import { RideController } from '../src/ride';
import { RoadLayer, ROAD_LIFT } from '../src/roads3d';
import { GpxElevation, type SavedGpxTrack } from '../src/gpxelev';
import { SlopeTrail } from '../src/slope';

const PROJ = new LocalProjection(6.0303, 45.0553);
const DT = 1 / 60;

/** A HeightField whose DEM is a plain function of the world point. */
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

/** 8 % climb with the DEM's jitter and one fold in it. */
const CLIMB = 8;
function climb(x: number, z: number): number {
  const noise = 2 * Math.sin((2 * Math.PI * z) / 28);
  const fold = 1.5 * Math.exp(-(((z - 300) / 6) ** 2));
  return 100 + (CLIMB / 100) * z + noise + fold;
}

function checkTrail(): void {
  // A steady 10 % ramp is reported as 10 %, not as its local wobble.
  const trail = new SlopeTrail();
  for (let s = 0; s <= 120; s += 2) trail.add(s, 0.1 * s);
  const grade = trail.percent();
  if (grade === null || Math.abs(grade - 10) > 0.2) {
    throw new Error(`pente : ${grade} % sur une rampe à 10 %`);
  }
  // Too short a track: no value yet (the caller keeps the local slope).
  const fresh = new SlopeTrail();
  fresh.add(0, 0);
  fresh.add(3, 0.3);
  if (fresh.percent() !== null) {
    throw new Error('pente : une valeur sortie de 3 m de trace');
  }
}

function checkGradeOnClimb(): void {
  const graph = RoadGraph.build(straightWay(1, 600), PROJ);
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
  ride.startAt(graph.edges[0].id, 5, 1);

  let rawMax = 0;
  let shownMax = -Infinity;
  let shownMin = Infinity;
  let shownSum = 0;
  let shownCount = 0;
  let worst = { grade: Infinity, i: 0, x: 0, z: 0, alt: 0 };
  const frames = Math.round(85 / DT);
  for (let i = 0; i < frames; i++) {
    physics.update(DT, 0, 100);
    const pose = ride.update(DT);
    rawMax = Math.max(rawMax, Math.abs(hf.slope(pose.x, pose.z, pose.bearing)));
    if (pose.z < 60) continue; // let the 40 m window fill up first
    shownMax = Math.max(shownMax, pose.grade);
    if (pose.grade < worst.grade) {
      worst = { grade: pose.grade, i, x: pose.x, z: pose.z, alt: pose.altitude };
    }
    shownMin = Math.min(shownMin, pose.grade);
    shownSum += pose.grade;
    shownCount++;
  }

  // The fixture really is nasty: the old centred difference swings hard.
  if (rawMax < 30) throw new Error(`pente : le terrain de test n'est pas assez irrégulier (${rawMax.toFixed(1)} %)`);
  // What the rider sees now stays around the real grade of the climb, where the
  // old centred difference swung by more than 30 points around it.
  const spread = 12;
  if (shownMin < CLIMB - spread || shownMax > CLIMB + spread) {
    throw new Error(
      `pente : ${shownMin.toFixed(1)}…${shownMax.toFixed(1)} % sur une montée à ${CLIMB} % ` +
        `(pire à x=${worst.x.toFixed(2)} z=${worst.z.toFixed(2)} alt=${worst.alt.toFixed(2)} image ${worst.i})`,
    );
  }
  const mean = shownSum / shownCount;
  if (Math.abs(mean - CLIMB) > 1.5) {
    throw new Error(`pente : moyenne ${mean.toFixed(1)} % au lieu de ${CLIMB} %`);
  }
}

function checkLevelRibbon(): void {
  // A 35 % hillside crossed by a road running north: the DEM is 2.1 m higher on
  // one edge of the carriageway than on the other.
  const hillside = (x: number, _z: number) => 100 + 0.35 * x;
  const hf = fieldOf(hillside);
  const graph = RoadGraph.build(straightWay(2, 200, 20), PROJ);
  const edge = graph.edges[0];
  const half = edge.width / 2;
  if (Math.abs(hillside(half, 100) - hillside(-half, 100)) < 1.5) {
    throw new Error('devers : le terrain de test ne penche pas assez');
  }

  const layer = new RoadLayer();
  // No `breathe` callback: the body runs straight through, so the geometry is
  // built by the time the call returns.
  void layer.build(graph, hf);
  const mesh = layer.group.children[0] as THREE.Mesh | undefined;
  if (!mesh) throw new Error('devers : aucune chaussée construite');
  const pos = mesh.geometry.getAttribute('position');
  if (pos.count < 4) throw new Error('devers : chaussée trop courte');
  let tilt = 0;
  for (let i = 0; i + 1 < pos.count; i += 2) {
    tilt = Math.max(tilt, Math.abs(pos.getY(i) - pos.getY(i + 1)));
  }
  if (tilt > 0.01) throw new Error(`devers : la chaussée penche de ${tilt.toFixed(2)} m sur sa largeur`);
  layer.destroy();

  // The terrain follows the road instead of crossing it: on the carriageway it
  // is the road level, and 30 m away it is the untouched hillside.
  const level = hf.at(0, 100);
  const onRoad = hf.groundAt(half * 0.9, 100);
  if (level === null || onRoad === null) throw new Error('replat : hauteur inconnue');
  if (Math.abs(onRoad - level) > 0.05) {
    throw new Error(`replat : le terrain traverse la chaussée (${(onRoad - level).toFixed(2)} m)`);
  }
  if (Math.abs(level - (100 + ROAD_LIFT)) > 0.6) {
    throw new Error(`replat : chaussée posée à ${level.toFixed(2)} m au lieu de 100 m`);
  }
  const offRoad = hf.groundAt(30, 100);
  if (offRoad === null || Math.abs(offRoad - hillside(30, 100)) > 0.05) {
    throw new Error('replat : le versant a été nivelé trop loin de la route');
  }
}

// ---------------------------------------------------------------------------
// A tagged climb cut into short segments (the D211 switchbacks)
// ---------------------------------------------------------------------------

const SHORT_GRADE = 8;
/** The way is cut every 40 m, the way every driveway and side track cuts a climb. */
const SHORT_JOINTS = [40, 80, 120, 160, 200, 240, 280];

/**
 * A climb at 8 % whose DEM climbs 40 % into every junction and falls back after
 * it: that is a 30 m model over a switchback, and the reason the app showed
 * 17-23 % on a road at 12 %.
 */
function benchDem(_x: number, z: number): number {
  let h = 100 + (SHORT_GRADE / 100) * z;
  for (const joint of SHORT_JOINTS) h += 5 * Math.exp(-(((z - joint) / 15) ** 2));
  return h;
}

/** The climb, split into short edges by six side tracks. */
function benchWays(tagged: boolean): RawWay[] {
  const coords = [];
  for (let z = 0; z <= 300; z += 10) coords.push(PROJ.toGeo(0, z));
  const tags: Record<string, string> = { highway: 'unclassified' };
  if (tagged) tags.incline = `${SHORT_GRADE}%`;
  const main: RawWay = { id: 150, tags, coords };
  const joins: RawWay[] = SHORT_JOINTS.map((z, i) => ({
    id: 200 + i,
    tags: { highway: 'track' },
    coords: [PROJ.toGeo(0, z), PROJ.toGeo(45, z)],
  }));
  return [main, ...joins];
}

/** The grades the HUD shows while riding the whole climb, northwards. */
function shownGrades(graph: RoadGraph, hf: HeightField): number[] {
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
  // The side tracks must not be taken: keep going straight at each of them.
  ride.setAutoSide('straight');
  const start = graph.nearest({ x: 0, z: 5 });
  if (!start) throw new Error('tronçons : aucune route au départ');
  ride.startAt(start.edgeId, start.s, 1);

  const grades: number[] = [];
  for (let i = 0; i < Math.round(60 / DT); i++) {
    physics.update(DT, 0, 100);
    const pose = ride.update(DT);
    // Stop at the top: the dead end turns the rider round and the way back
    // down would be measured as a descent.
    if (pose.z > 290) break;
    // Keep the 40 m grade window well clear of the 20 m fade at each end of
    // the way, where the shelf meets the DEM again.
    if (pose.z > 60 && pose.z < 240) grades.push(pose.grade);
  }
  return grades;
}

function checkShortSegments(): void {
  const graph = RoadGraph.build(benchWays(true), PROJ);
  const way = graph.edges.filter((e) => e.wayId === 150);
  const longest = Math.max(...way.map((e) => e.length));
  if (way.length < 5 || longest > 50) {
    throw new Error(
      `tronçons : ${way.length} morceaux de ${longest.toFixed(0)} m au plus — les tronçons courts ne sont pas testés`,
    );
  }

  const hf = fieldOf(benchDem);
  const layer = new RoadLayer();
  void layer.build(graph, hf);

  // One profile for the whole way: no step where two short edges meet, which
  // is what a shelf built edge by edge left behind.
  let step = 0;
  let previous = hf.at(0, 30);
  for (let z = 31; z <= 270; z++) {
    const h = hf.at(0, z);
    if (h === null || previous === null) throw new Error('tronçons : hauteur inconnue');
    step = Math.max(step, Math.abs(h - previous));
    previous = h;
  }
  if (step > 0.25) {
    throw new Error(`tronçons : marche de ${step.toFixed(2)} m entre deux tronçons`);
  }

  const tagged = shownGrades(graph, hf);
  layer.destroy();

  // The same road without the tag, to prove the fixture is nasty enough.
  const plainGraph = RoadGraph.build(benchWays(false), PROJ);
  const plainHf = fieldOf(benchDem);
  const plainLayer = new RoadLayer();
  void plainLayer.build(plainGraph, plainHf);
  const plain = shownGrades(plainGraph, plainHf);
  plainLayer.destroy();

  if (tagged.length < 20 || plain.length < 20) {
    throw new Error(`tronçons : ${tagged.length} mesures seulement`);
  }
  const worstTagged = Math.max(...tagged.map((g) => Math.abs(g - SHORT_GRADE)));
  const worstPlain = Math.max(...plain.map((g) => Math.abs(g - SHORT_GRADE)));
  if (worstPlain < 5) {
    throw new Error(
      `tronçons : le cas de test ne prouve rien (sans incline, ${worstPlain.toFixed(1)} point(s) d’écart seulement)`,
    );
  }
  if (worstTagged > 1.5) {
    throw new Error(
      `tronçons : ${worstTagged.toFixed(1)} point(s) d’écart avec les ${SHORT_GRADE} % du tag ` +
        `(sans le tag : ${worstPlain.toFixed(1)})`,
    );
  }

  console.log(
    `tronçons courts : OK (${way.length} morceaux de ${longest.toFixed(0)} m au plus, ` +
      `pente ${SHORT_GRADE} % ± ${worstTagged.toFixed(1)} point(s) contre ± ${worstPlain.toFixed(1)} sans le tag, ` +
      `aucune marche au raccord)`,
  );
}

/** The tag is read when it means something, and ignored when it does not. */
function checkInclineTag(): void {
  const read = (value: string | undefined) => parseIncline(value ? { incline: value } : {});
  const cases: [string | undefined, number | null][] = [
    ['12%', 12],
    ['-10%', -10],
    ['-10 %', -10],
    ['8', 8],
    ['7,5%', 7.5],
    ['up', null],
    ['down', null],
    ['steep', null],
    ['', null],
    [undefined, null],
    ['85%', null],
  ];
  for (const [value, expected] of cases) {
    const got = read(value);
    if (got !== expected) {
      throw new Error(`incline : « ${String(value)} » lu ${String(got)}, attendu ${String(expected)}`);
    }
  }
  const edge = RoadGraph.build(
    [
      {
        id: 300,
        tags: { highway: 'unclassified', incline: '-10%' },
        coords: [PROJ.toGeo(0, 0), PROJ.toGeo(0, 100)],
      },
    ],
    PROJ,
  ).edges[0];
  if (edge.incline !== -10) {
    throw new Error(`incline : la route porte ${String(edge.incline)} %, attendu -10 %`);
  }
}

// ---------------------------------------------------------------------------
// The tag has to match the hill the DEM shows
// ---------------------------------------------------------------------------

/** A clean 8 % climb: only the tag's plausibility is on trial here. */
function straightDem(_x: number, z: number): number {
  return 100 + (SHORT_GRADE / 100) * z;
}

/** How far the shelf departs from the DEM, and the grade the HUD shows. */
function shelfOf(incline: string): { off: number; grade: number } {
  const graph = RoadGraph.build(
    [
      {
        id: 410,
        tags: { highway: 'unclassified', incline },
        coords: [0, 60, 120, 180, 240, 300].map((z) => PROJ.toGeo(0, z)),
      },
    ],
    PROJ,
  );
  const hf = fieldOf(straightDem);
  const layer = new RoadLayer();
  void layer.build(graph, hf);
  let off = 0;
  for (let z = 20; z <= 280; z += 2) {
    const h = hf.at(0, z);
    if (h === null) throw new Error('plausibilité : hauteur inconnue');
    off = Math.max(off, Math.abs(h - straightDem(0, z)));
  }
  const grades = shownGrades(graph, hf);
  layer.destroy();
  if (grades.length < 20) throw new Error(`plausibilité : ${grades.length} mesures seulement`);
  return { off, grade: grades.reduce((a, b) => a + b, 0) / grades.length };
}

function checkTagPlausibility(): void {
  // 35 % on a road the DEM climbs at 8 %: the tag is ignored, so the road stays
  // on the DEM and the ascent it exports stays real.
  const wrong = shelfOf('35%');
  if (wrong.off > 3) {
    throw new Error(`plausibilité : le tag à 35 % a déplacé la chaussée de ${wrong.off.toFixed(1)} m`);
  }
  if (Math.abs(wrong.grade - SHORT_GRADE) > 1.5) {
    throw new Error(
      `plausibilité : ${wrong.grade.toFixed(1)} % affichés au lieu des ${SHORT_GRADE} % du MNT`,
    );
  }

  // 5 % downhill on the same climb: the DEM says the way climbs, the tag says
  // it falls. A flipped sign is the worst case, and it is refused too.
  const flipped = shelfOf('-5%');
  if (Math.abs(flipped.grade - SHORT_GRADE) > 1.5) {
    throw new Error(
      `plausibilité : le tag à -5 % est passé (${flipped.grade.toFixed(1)} % affichés)`,
    );
  }

  // 14 % where the DEM climbs at 8 %: that is the correction the tag is for
  // (the D211 reads 17-23 % on a road at 12 %), so it must go through.
  const fix = shelfOf('14%');
  if (Math.abs(fix.grade - 14) > 1.5) {
    throw new Error(`plausibilité : ${fix.grade.toFixed(1)} % affichés au lieu des 14 % du tag`);
  }
  if (fix.off < 4) throw new Error('plausibilité : le tag plausible n’a pas été appliqué');

  console.log(
    `tag douteux : OK (35 % et -5 % ignorés, 14 % appliqué à ${fix.off.toFixed(1)} m du MNT)`,
  );
}

// ---------------------------------------------------------------------------
// A tag that matches the DEM's grade but is wrong over the whole way
// ---------------------------------------------------------------------------

/** The 11 km "Route du Col": an 8 % tag over a DEM that climbs at 6.7 %. */
const COL_LENGTH = 11_000;
const COL_GRADE = 6.7;
function colDem(_x: number, z: number): number {
  return 300 + (COL_GRADE / 100) * z;
}

/** How far the shelf leaves the DEM, its steepest step, and the grade shown. */
function colShelf(incline: string, ride = false): { off: number; step: number; grade: number | null } {
  const way = straightWay(420, COL_LENGTH, 100);
  way[0].tags.incline = incline;
  const graph = RoadGraph.build(way, PROJ);
  const hf = fieldOf(colDem);
  const layer = new RoadLayer();
  void layer.build(graph, hf);

  let off = 0;
  let step = 0;
  let previous: number | null = null;
  for (let z = 0; z <= COL_LENGTH; z++) {
    const h = hf.at(0, z);
    if (h === null) throw new Error('dénivelé : hauteur inconnue');
    off = Math.max(off, Math.abs(h - colDem(0, z)));
    if (previous !== null) step = Math.max(step, Math.abs(h - previous));
    previous = h;
  }

  const grades = ride ? shownGrades(graph, hf) : [];
  layer.destroy();
  if (ride && grades.length < 20) throw new Error(`dénivelé : ${grades.length} mesures seulement`);
  return {
    off,
    step,
    grade: ride ? grades.reduce((a, b) => a + b, 0) / grades.length : null,
  };
}

function checkTagDrop(): void {
  // 8 % over 11 km is 880 m where the DEM climbs 737 m: 143 m of tag that the
  // way's own ends contradict. Refused, so the carriageway stays on the DEM and
  // there is no 40 m wall at the col to pedal into.
  const refused = colShelf('8%', true);
  if (refused.off > 2) {
    throw new Error(`dénivelé : le tag a déplacé la chaussée de ${refused.off.toFixed(1)} m`);
  }
  if (refused.step > 0.25) {
    throw new Error(`dénivelé : marche de ${refused.step.toFixed(2)} m dans la chaussée`);
  }
  if (refused.grade === null || Math.abs(refused.grade - COL_GRADE) > 1.5) {
    const shown = refused.grade === null ? 'aucune' : refused.grade.toFixed(1);
    throw new Error(`dénivelé : ${shown} % affichés au lieu des ${COL_GRADE} % du MNT`);
  }

  // 7 % is 33 m out over the whole way, the DEM's own error (the Aspin way is
  // 33 m out), so it goes through: the guard refuses the contradiction, not
  // every long way.
  const kept = colShelf('7%');
  if (kept.off < 10) {
    throw new Error(`dénivelé : le tag à 7 % n’a pas été appliqué (${kept.off.toFixed(1)} m)`);
  }

  console.log(
    `dénivelé du tag : OK (8 % sur 11 km refusé, chaussée à ${refused.off.toFixed(1)} m du MNT, ` +
      `${refused.grade === null ? 'aucune' : refused.grade.toFixed(1)} % affichés, ` +
      `7 % conservé à ${kept.off.toFixed(1)} m)`,
  );
}

/**
 * Three ways of one climb meet at nodes: the shelf has to be one surface
 * across each junction. A resampled way ends on a 1 m segment where the rest
 * are 3 m; averaged station by station, the window at that end reached further
 * back than forward and lifted the last metre by 20 cm. That is the step the
 * bike dropped off at every junction of a col.
 */
function checkJunctionStep(): void {
  const dem = (_x: number, z: number) => 300 + 0.1 * z + 1.5 * Math.sin(z / 37);
  const ways: RawWay[] = [0, 400, 800].map((z0, i) => {
    const coords = [];
    for (let z = z0; z <= z0 + 400; z += 40) coords.push(PROJ.toGeo(0, z));
    return { id: 700 + i, tags: { highway: 'unclassified' }, coords };
  });
  const graph = RoadGraph.build(ways, PROJ);
  const hf = fieldOf(dem);
  const layer = new RoadLayer();
  void layer.build(graph, hf);
  let step = 0;
  let at = 0;
  let a = hf.at(0, 0);
  let b = hf.at(0, 1);
  for (let z = 2; z <= 1200; z++) {
    const c = hf.at(0, z);
    if (a === null || b === null || c === null) throw new Error('raccord : hauteur inconnue');
    const jump = Math.abs(c - 2 * b + a);
    if (jump > step) {
      step = jump;
      at = z - 1;
    }
    a = b;
    b = c;
  }
  layer.destroy();
  if (step > 0.05) {
    throw new Error(`raccord : ressaut de ${(step * 100).toFixed(1)} cm à z=${at} m`);
  }
  console.log('raccords de chaussée : OK (aucun ressaut de plus de 5 cm sur 1,2 km de côte)');
}

// ---------------------------------------------------------------------------
// A GPX trace replaces the DEM on the road it follows
// ---------------------------------------------------------------------------

/** A road level follows the GPX altitudes, and the grade shown with them. */
function checkGpxProfile(): void {
  const DEM_GRADE = 3;
  const GPX_GRADE = 12;
  const dem = (_x: number, z: number) => 100 + (DEM_GRADE / 100) * z;
  const points = [0, 100, 200, 300, 400, 500, 600].map((z) => {
    const geo = PROJ.toGeo(0, z);
    return [geo.lon, geo.lat, 100 + (GPX_GRADE / 100) * z] as [number, number, number];
  });
  const track: SavedGpxTrack = { name: 'Montée GPX', points };
  const elev = new GpxElevation([track], PROJ, (lon, lat) => {
    const p = PROJ.toWorld(lon, lat);
    return dem(p.x, p.z);
  });

  const shelfWithGpx = (withGpx: boolean, tag?: string) => {
    const way = straightWay(500, 600, 100);
    if (tag) way[0].tags.incline = tag;
    const graph = RoadGraph.build(way, PROJ);
    const hf = fieldOf(dem);
    const layer = new RoadLayer();
    void layer.build(graph, hf, undefined, false, withGpx ? elev : null);
    let off = 0;
    for (let z = 20; z <= 580; z += 2) {
      const h = hf.at(0, z);
      if (h === null) throw new Error('altitudes GPX : hauteur inconnue');
      off = Math.max(off, Math.abs(h - (100 + (GPX_GRADE / 100) * z)));
    }
    const grades = shownGrades(graph, hf);
    layer.destroy();
    if (grades.length < 20) throw new Error(`altitudes GPX : ${grades.length} mesures seulement`);
    return { off, grade: grades.reduce((a, b) => a + b, 0) / grades.length };
  };

  // With the trace: the road and the HUD follow the file, not the 3 % DEM.
  const traced = shelfWithGpx(true);
  if (traced.off > 1) {
    throw new Error(
      `altitudes GPX : la chaussée reste à ${traced.off.toFixed(1)} m des altitudes du fichier`,
    );
  }
  if (Math.abs(traced.grade - GPX_GRADE) > 1.5) {
    throw new Error(
      `altitudes GPX : ${traced.grade.toFixed(1)} % affichés au lieu des ${GPX_GRADE} % du fichier`,
    );
  }
  // Without the trace the same road keeps the DEM's 3 %.
  const plain = shelfWithGpx(false);
  if (Math.abs(plain.grade - DEM_GRADE) > 1.5) {
    throw new Error(
      `altitudes GPX : sans GPX, ${plain.grade.toFixed(1)} % affichés au lieu des ${DEM_GRADE} % du MNT`,
    );
  }
  // An OSM incline tag does not lay its ramp over the GPX altitudes.
  const tagged = shelfWithGpx(true, '5%');
  if (Math.abs(tagged.grade - GPX_GRADE) > 1.5 || tagged.off > 1) {
    throw new Error(
      `altitudes GPX : le tag incline a repris le dessus (${tagged.grade.toFixed(1)} % affichés, ` +
        `chaussée à ${tagged.off.toFixed(1)} m du fichier)`,
    );
  }

  // The land around the trace takes the GPX datum too: 30 m from the road the
  // ground follows the same climb instead of the DEM 27 m below it, and far
  // away it keeps the DEM.
  const way = straightWay(500, 600, 100);
  const graph = RoadGraph.build(way, PROJ);
  const hf = fieldOf(dem);
  hf.setGpxElevation(elev);
  const layer = new RoadLayer();
  void layer.build(graph, hf, undefined, false, elev);
  const near = hf.groundAt(30, 300);
  const far = hf.groundAt(500, 300);
  layer.destroy();
  const expected = 100 + (GPX_GRADE / 100) * 300;
  if (near === null || Math.abs(near - expected) > 0.5) {
    throw new Error(
      `altitudes GPX : le terrain à 30 m de la route reste à ${String(near)} m au lieu de ${expected} m`,
    );
  }
  if (far === null || Math.abs(far - dem(500, 300)) > 0.05) {
    throw new Error(`altitudes GPX : le terrain lointain a été déplacé (${String(far)} m)`);
  }

  console.log(
    `altitudes GPX : OK (chaussée et pente à ${traced.grade.toFixed(1)} % d’après le fichier ` +
      `contre ${plain.grade.toFixed(1)} % sur le MNT, terrain voisin au datum du GPX, tag incline ignoré)`,
  );
}

/** A side road read from the DEM meets the GPX-backed road at a junction. */
function checkGpxJunction(): void {
  const gpxEle = (z: number) => 100 + 0.12 * z;
  // Cross slope 20 %: the trace runs 18 m to the east, so the ground under the
  // main road sits 3.6 m above the file and the side road, not matched by the
  // trace (it leaves at a right angle), reads that ground and has to lean onto
  // the junction height.
  const dem = (x: number, z: number) => 100 + 0.03 * z - 0.2 * Math.max(0, x);
  // Main road north along x = 0, side road leaving east at z = 300.
  const side: RawWay[] = [
    {
      id: 502,
      tags: { highway: 'residential' },
      coords: [0, 100, 200, 300].map((x) => PROJ.toGeo(x, 300)),
    },
  ];
  const graph = RoadGraph.build([...straightWay(501, 600, 100), ...side], PROJ);
  const points = [0, 100, 200, 300, 400, 500, 600].map((z) => {
    const geo = PROJ.toGeo(18, z);
    return [geo.lon, geo.lat, gpxEle(z)] as [number, number, number];
  });
  const elev = new GpxElevation([{ name: 'Montée GPX', points }], PROJ, (lon, lat) => {
    const p = PROJ.toWorld(lon, lat);
    return dem(p.x, p.z);
  });
  const hf = fieldOf(dem);
  hf.setGpxElevation(elev);
  const layer = new RoadLayer();
  void layer.build(graph, hf, undefined, false, elev);
  let worst = 0;
  for (let z = 260; z <= 340; z++) {
    const h = hf.at(0, z);
    if (h === null) throw new Error('carrefour GPX : hauteur inconnue');
    worst = Math.max(worst, Math.abs(h - gpxEle(z)));
  }
  // The DEM side road leans onto the junction height, at a ridable grade.
  const atNode = hf.at(2, 300);
  let step = 0;
  let prev: number | null = null;
  for (let x = 2; x <= 80; x += 2) {
    const h = hf.at(x, 300);
    if (h === null) throw new Error('carrefour GPX : hauteur inconnue sur le chemin');
    if (prev !== null) step = Math.max(step, Math.abs(h - prev));
    prev = h;
  }
  layer.destroy();
  if (worst > 0.5) {
    throw new Error(
      `carrefour GPX : la route du col est tirée à ${worst.toFixed(1)} m du fichier au carrefour`,
    );
  }
  if (atNode === null || Math.abs(atNode - gpxEle(300)) > 0.6) {
    throw new Error(
      `carrefour GPX : le chemin démarre à ${String(atNode)} m au lieu de ${gpxEle(300).toFixed(1)} m`,
    );
  }
  // Its own 20 % grade plus at most 12 points for the lean onto the junction.
  if (step > 2 * (0.2 + 0.12)) {
    throw new Error(`carrefour GPX : marche de ${step.toFixed(2)} m sur le chemin`);
  }
  console.log(
    `carrefour GPX : OK (route du col à ${worst.toFixed(2)} m du fichier au carrefour, ` +
      `chemin ramené à ${atNode.toFixed(1)} m, pas de plus de ${step.toFixed(2)} m)`,
  );
}

export function runGradeChecks(): void {
  checkInclineTag();
  checkTrail();
  checkGradeOnClimb();
  checkLevelRibbon();
  checkShortSegments();
  checkTagPlausibility();
  checkTagDrop();
  checkJunctionStep();
  checkGpxProfile();
  checkGpxJunction();
  console.log('pente et devers : ok');
}
