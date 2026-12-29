// Headless checks for the imported GPX track: file parsing and the junction
// choice that makes the cyclist follow it.

import { parseGpx, routeLength } from '../src/gpx';
import {
  elevationPoints,
  GpxElevation,
  MAX_SAVED_TRACKS,
  rememberGpxTrack,
  renameGpxTrack,
  SavedGpxTrack,
  trackFromRoute,
  trackWithElevation,
} from '../src/gpxelev';
import { LocalProjection } from '../src/geo';
import { RoadGraph } from '../src/graph';
import { RouteGuide, routeStart, routeStartDir } from '../src/guide';
import type { RawWay } from '../src/osm';

const PROJ = new LocalProjection(6.0303, 45.0553);

function ways(defs: Array<{ id: number; pts: Array<[number, number]> }>): RawWay[] {
  return defs.map((def) => ({
    id: def.id,
    tags: { highway: 'residential' },
    coords: def.pts.map(([x, z]) => PROJ.toGeo(x, z)),
  }));
}

/** A T junction: a road from the west meeting a road running north–south. */
function tJunction(): RoadGraph {
  return RoadGraph.build(
    ways([
      { id: 1, pts: [[0, 0], [100, 0]] },
      { id: 2, pts: [[100, 0], [100, -100]] },
      { id: 3, pts: [[100, 0], [100, 100]] },
    ]),
    PROJ,
  );
}

function optionLeadsNorth(edge: { pts: Array<{ x: number; z: number }> }): boolean {
  return edge.pts.some((point) => point.z < -50);
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

export function runRouteChecks(): void {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1">
  <metadata><name>Nom des métadonnées</name></metadata>
  <trk>
    <name>Boucle &amp; côte</name>
    <trkseg>
      <trkpt lat="49.477183" lon="-1.522304"><ele>112.4</ele><time>2026-12-03T09:00:00Z</time></trkpt>
      <trkpt lat="49.477183" lon="-1.522304" />
      <trkpt lat="49.477283" lon="-1.522304"><ele>113.2</ele><time>2026-12-03T09:00:04Z</time></trkpt>
    </trkseg>
  </trk>
</gpx>`;
  const parsed = parseGpx(xml);
  if (parsed.name !== 'Boucle & côte') {
    throw new Error(`GPX importé : nom « ${parsed.name} » mal lu`);
  }
  if (parsed.points.length !== 2) {
    throw new Error(`GPX importé : ${parsed.points.length} points au lieu de 2 (doublon ?)`);
  }
  const length = routeLength(parsed.points);
  if (Math.abs(length - 11.1) > 0.6) {
    throw new Error(`GPX importé : longueur ${length.toFixed(1)} m au lieu de ~11,1 m`);
  }
  if (parsed.points[0].ele !== 112.4 || parsed.points[1].ele !== 113.2) {
    throw new Error(
      `GPX importé : altitudes lues ${String(parsed.points[0].ele)} et ` +
        `${String(parsed.points[1].ele)} au lieu de 112,4 et 113,2`,
    );
  }

  const route = parseGpx(
    '<gpx><rte><rtept lat="45.055" lon="6.03"/><rtept lat="45.056" lon="6.03"/></rte></gpx>',
  );
  if (route.points.length !== 2) {
    throw new Error('GPX importé : une route (rtept) doit aussi être lue');
  }
  if (route.points[0].ele !== null || route.points[1].ele !== null) {
    throw new Error('GPX importé : un point sans <ele> doit garder une altitude nulle');
  }

  // --- GPX altitudes ---------------------------------------------------------
  const track = trackWithElevation(parsed);
  if (!track || track.points.length !== 2) {
    throw new Error('altitudes GPX : les altitudes du fichier ne sont pas retenues');
  }
  if (track.points[0][2] !== 112.4 || track.points[1][2] !== 113.2) {
    throw new Error('altitudes GPX : valeurs d’altitude perdues');
  }
  if (trackWithElevation(route) !== null) {
    throw new Error('altitudes GPX : une trace sans altitude ne doit rien imposer');
  }
  // A 12 % climb exactly along the road, going north from the origin.
  const origin = PROJ.toGeo(0, 0);
  const top = PROJ.toGeo(0, -100);
  const elev = new GpxElevation(
    [
      {
        name: 'Rampe',
        points: [
          [origin.lon, origin.lat, 100],
          [top.lon, top.lat, 112],
        ],
      },
    ],
    PROJ,
  );
  const mid = elev.at(0, -50, 0);
  if (mid === null || Math.abs(mid - 106) > 0.05) {
    throw new Error(`altitudes GPX : ${String(mid)} m au milieu au lieu de 106 m`);
  }
  if (elev.at(0, -50, 90) !== null) {
    throw new Error('altitudes GPX : une trace perpendiculaire a été prise pour la route');
  }
  if (elev.at(30, -50, 0) !== null) {
    throw new Error('altitudes GPX : une route à 30 m de la trace est prise pour elle');
  }
  let refused = false;
  try {
    parseGpx('<gpx><metadata><name>Vide</name></metadata></gpx>');
  } catch {
    refused = true;
  }
  if (!refused) throw new Error('GPX importé : un fichier sans trace doit être refusé');

  // --- Saved GPX list -------------------------------------------------------
  // Every route is kept in the list, even without altitude: it can be followed
  // again, it only sets no slope.
  const plain = trackFromRoute(route);
  if (!plain || plain.points.length !== 2 || plain.points[0][2] !== null) {
    throw new Error('liste GPX : un parcours sans altitude doit être gardé');
  }
  if (elevationPoints(plain) !== null) {
    throw new Error('liste GPX : un parcours sans altitude ne doit imposer aucune pente');
  }
  if (new GpxElevation([plain], PROJ).size !== 0) {
    throw new Error('liste GPX : une trace sans altitude a été lue par le moteur de pentes');
  }
  if (!elevationPoints(track) || elevationPoints(plain) !== null) {
    throw new Error('liste GPX : altitudes perdues ou inventées');
  }

  // Two different tours from home that share a name stay side by side; the
  // same file imported again replaces its copy.
  const home = PROJ.toGeo(0, 0);
  const farNorth = PROJ.toGeo(0, -150);
  const farSouth = PROJ.toGeo(0, 200);
  const tourA: SavedGpxTrack = {
    name: 'Tour du bocage',
    points: [
      [home.lon, home.lat, null],
      [farNorth.lon, farNorth.lat, null],
    ],
  };
  const tourB: SavedGpxTrack = {
    name: 'Tour du bocage',
    points: [
      [home.lon, home.lat, null],
      [farSouth.lon, farSouth.lat, null],
    ],
  };
  let list = rememberGpxTrack([], tourA);
  list = rememberGpxTrack(list, tourB);
  if (list.length !== 2) {
    throw new Error('liste GPX : deux parcours différents de même nom ont été confondus');
  }
  list = rememberGpxTrack(list, { ...tourA, points: tourA.points.map((p) => [p[0], p[1], p[2]]) });
  if (list.length !== 2) {
    throw new Error('liste GPX : le même parcours réimporté a été doublé');
  }
  for (let i = 0; i < MAX_SAVED_TRACKS + 2; i++) {
    const end = PROJ.toGeo(i * 400, i * 300);
    const start = PROJ.toGeo(i * 400, i * 300 + 100);
    list = rememberGpxTrack(list, {
      name: `Boucle ${i}`,
      points: [
        [start.lon, start.lat, null],
        [end.lon, end.lat, null],
      ],
    });
  }
  if (list.length !== MAX_SAVED_TRACKS) {
    throw new Error(
      `liste GPX : ${list.length} parcours gardés au lieu de ${MAX_SAVED_TRACKS} au maximum`,
    );
  }
  if (list[0].name !== 'Boucle 2' || list[list.length - 1].name !== `Boucle ${MAX_SAVED_TRACKS + 1}`) {
    throw new Error('liste GPX : les plus anciens ne laissent pas la place aux nouveaux');
  }
  // Renommer un parcours garde ses points et son rang ; un nom vide ne change rien.
  const renamed = renameGpxTrack(list, 0, '  Ma boucle préférée  ');
  if (renamed[0].name !== 'Ma boucle préférée' || renamed[1].name !== list[1].name) {
    throw new Error('liste GPX : le renommage n’a pas touché le bon parcours');
  }
  if (renamed[0].points.length !== list[0].points.length) {
    throw new Error('liste GPX : le renommage a perdu des points');
  }
  if (renameGpxTrack(list, 0, '   ')[0].name !== list[0].name) {
    throw new Error('liste GPX : un nom vide a effacé le nom du parcours');
  }
  console.log(
    `liste GPX : OK (${MAX_SAVED_TRACKS} parcours gardés, réimport remplacé, renommage gardé, parcours sans altitude suivis sans pente)`,
  );

  // --- Junction choices -----------------------------------------------------
  const graph = tJunction();
  const node = graph.nodes.find((n) => Math.abs(n.x - 100) < 1e-6 && Math.abs(n.z) < 1e-6);
  if (!node) throw new Error('guide : carrefour de test introuvable');
  const options = graph.optionsAt(node.id, 0, 90);
  if (options.length !== 2) {
    throw new Error(`guide : ${options.length} directions au carrefour au lieu de 2`);
  }

  // A mountain road runs as one long edge between two junctions: its heading
  // at the first junction must read the road just ahead, not a point far up
  // the bends. A winding continuation stays offered beside a side path.
  const winding = RoadGraph.build(
    ways([
      { id: 1, pts: [[0, 0], [100, 0]] },
      {
        id: 2,
        pts: [
          [100, 0], [180, -20], [200, -120], [60, -160], [-100, -180],
          [0, -420], [120, -600], [80, -800], [160, -1000], [100, -1200],
        ],
      },
      { id: 3, pts: [[100, 0], [100, -80]] },
    ]),
    PROJ,
  );
  const bend = winding.nodes.find((n) => Math.abs(n.x - 100) < 1e-3 && Math.abs(n.z) < 1e-3);
  if (!bend) throw new Error('guide : carrefour de la route sinueuse introuvable');
  const windOptions = winding.optionsAt(bend.id, 0, 90);
  if (windOptions.length !== 2 || !windOptions.some((o) => o.edgeId === 1)) {
    throw new Error(
      `guide : la route du col (longue et sinueuse) disparaît du carrefour (${windOptions.length} direction(s))`,
    );
  }

  // A guided ride faces the way its trace goes, even when the OSM way was
  // drawn the other way: the col route must never start down the hill.
  const drawnBack = RoadGraph.build(ways([{ id: 1, pts: [[100, 0], [0, 0]] }]), PROJ);
  const backEdge = drawnBack.edges[0];
  // The trace leaves the west end heading east (bearing 90°), while the way
  // runs from east to west: dir -1 is the right way to start.
  const eastTrack = Array.from({ length: 11 }, (_, i) => ({ x: i * 10, z: 0 }));
  check(
    routeStartDir(drawnBack, backEdge.id, 100, eastTrack) === -1,
    'guide : départ à contre-sens de la trace vers l’est',
  );
  // At the east end, the same trace going west follows the way as drawn.
  const westTrack = Array.from({ length: 11 }, (_, i) => ({ x: 100 - i * 10, z: 0 }));
  check(
    routeStartDir(drawnBack, backEdge.id, 0, westTrack) === 1,
    'guide : départ à contre-sens de la trace vers l’ouest',
  );

  // Start of a guided ride: a footpath runs closer to the first track point
  // than the road the trace follows (the first point drifted toward it). The
  // ride starts on the road, facing the way the trace goes, not on the path.
  const startGraph = RoadGraph.build(
    ways([
      { id: 1, pts: [[0, 5], [200, 5]] },
      { id: 2, pts: [[0, 0], [200, 0]] },
    ]).map((way, index) => ({
      ...way,
      tags: { highway: index === 0 ? 'secondary' : 'path', name: index === 0 ? 'Route du Col' : 'Sentier' },
    })),
    PROJ,
  );
  // First point 1.5 m from the path and 3.5 m from the road, then the trace
  // joins the road (z = 5) and follows it east.
  const eastAlongRoad = [
    { x: 0, z: 1.5 },
    ...Array.from({ length: 40 }, (_, i) => ({ x: (i + 1) * 5, z: 5 })),
  ];
  const picked = routeStart(startGraph, eastAlongRoad, 0, 1.5);
  if (!picked) throw new Error('guide : départ de parcours introuvable');
  check(
    startGraph.edge(picked.edgeId).name === 'Route du Col',
    'guide : départ sur le sentier au lieu de la route suivie',
  );
  check(picked.dir === 1, 'guide : départ à contre-sens de la trace vers l’est');
  check(Math.abs(picked.s) < 0.01, `guide : départ mal placé (${picked.s})`);
  // Same trace read from its east end, going west: the way is drawn eastwards.
  const westAlongRoad = [
    { x: 200, z: 1.5 },
    ...Array.from({ length: 40 }, (_, i) => ({ x: 200 - (i + 1) * 5, z: 5 })),
  ];
  const pickedWest = routeStart(startGraph, westAlongRoad, 200, 1.5);
  if (!pickedWest) throw new Error('guide : départ vers l’ouest introuvable');
  check(pickedWest.dir === -1, 'guide : départ vers l’ouest à contre-sens de la trace');
  check(Math.abs(pickedWest.s) < 0.01, `guide : départ vers l’ouest mal placé (${pickedWest.s})`);
  // A trace that really runs on the footpath starts on the footpath.
  const alongPath = Array.from({ length: 41 }, (_, i) => ({ x: i * 5, z: 0 }));
  const pickedPath = routeStart(startGraph, alongPath, 0, 0);
  if (!pickedPath) throw new Error('guide : départ sur le sentier introuvable');
  check(
    startGraph.edge(pickedPath.edgeId).name === 'Sentier',
    'guide : trace sur le sentier placée sur la route',
  );

  // Track arriving from the west then turning north.
  const north = new RouteGuide([
    { x: 0, z: 0 },
    { x: 100, z: 0 },
    { x: 100, z: -100 },
  ]);
  north.seek(80, 0);
  const northPick = north.choose(options, graph);
  if (northPick < 0 || !optionLeadsNorth(graph.edge(options[northPick].edgeId))) {
    throw new Error('guide : la trace vers le nord n’a pas été suivie au carrefour');
  }

  // Same junction, track turning south.
  const south = new RouteGuide([
    { x: 0, z: 0 },
    { x: 100, z: 0 },
    { x: 100, z: 100 },
  ]);
  south.seek(80, 0);
  const southPick = south.choose(options, graph);
  if (southPick < 0 || optionLeadsNorth(graph.edge(options[southPick].edgeId))) {
    throw new Error('guide : la trace vers le sud n’a pas été suivie au carrefour');
  }

  // A track far away must not be followed blindly.
  const far = new RouteGuide([
    { x: 0, z: 200 },
    { x: 100, z: 200 },
    { x: 100, z: 300 },
  ]);
  far.seek(100, 200);
  if (far.choose(options, graph) !== -1) {
    throw new Error('guide : un parcours à 200 m a quand même choisi une direction');
  }

  // Leaving the track and coming back: the detour is noticed and the guidance
  // locks back on the track, even when the rider rejoins behind the cursor.
  const detourRoute = [
    ...Array.from({ length: 11 }, (_, i) => ({ x: i * 10, z: 0 })),
    ...Array.from({ length: 10 }, (_, i) => ({ x: 100, z: -(i + 1) * 10 })),
  ];
  const detour = new RouteGuide(detourRoute);
  detour.seek(0, 0);
  if (detour.follow(0, 0) !== null) {
    throw new Error('guide : la trace est annoncée quittée au départ');
  }
  if (detour.follow(220, 60) !== 'left') {
    throw new Error('guide : un détour à 130 m n’a pas été vu');
  }
  if (detour.follow(220, 25) !== null) {
    throw new Error('guide : un retour à 25 m est annoncé trop tôt');
  }
  if (detour.follow(70, 15) !== 'rejoined') {
    throw new Error('guide : le retour sur la trace n’a pas été détecté');
  }
  if (detour.offRoute || detour.cursor < 5 || detour.cursor > 9) {
    throw new Error(`guide : curseur ${detour.cursor} après le retour sur la trace`);
  }

  // The cursor follows the rider: a fork met 450 m into a dense track is
  // judged on the track just ahead, not on the first 400 m. Under a hairpin
  // this was the wrong branch: the window stayed at the start of the ride.
  const late = RoadGraph.build(
    ways([
      { id: 1, pts: [[0, 0], [0, -450]] },
      { id: 2, pts: [[0, -450], [25, -450], [55, -470], [55, -700]] },
      { id: 3, pts: [[0, -450], [-10, -470], [-20, -520], [-20, -650]] },
    ]),
    PROJ,
  );
  const lateRoute = [{ x: 0, z: 0 }];
  for (let z = -5; z >= -450; z -= 5) lateRoute.push({ x: 0, z });
  for (let x = 5; x <= 25; x += 5) lateRoute.push({ x, z: -450 });
  for (let k = 1; k <= 4; k++) lateRoute.push({ x: 25 + 7.5 * k, z: -450 - 5 * k });
  for (let z = -480; z >= -700; z -= 5) lateRoute.push({ x: 55, z });
  const lateFork = late.nodes.find((n) => Math.abs(n.x) < 1e-6 && Math.abs(n.z + 450) < 1e-6);
  if (!lateFork) throw new Error('guide : carrefour tardif introuvable');
  const lateGuide = new RouteGuide(lateRoute);
  lateGuide.seek(0, 0);
  let forkIndex = 0;
  for (let i = 0; i < lateRoute.length; i++) {
    lateGuide.advance(lateRoute[i].x, lateRoute[i].z);
    if (lateRoute[i].x === 0 && lateRoute[i].z === -450) {
      forkIndex = i;
      break;
    }
  }
  if (Math.abs(lateGuide.cursor - forkIndex) > 2) {
    throw new Error(`guide : curseur ${lateGuide.cursor} au lieu de ${forkIndex} au carrefour`);
  }
  const lateOptions = late.optionsAt(lateFork.id, 0, 0);
  const latePick = lateGuide.choose(lateOptions, late);
  if (latePick < 0 || !late.edge(lateOptions[latePick].edgeId).pts.some((p) => p.x > 40)) {
    throw new Error('guide : au carrefour tardif, la trace vers l’est n’a pas été suivie');
  }

  // The end of the track is detected, and the cursor follows the rider.
  const end = new RouteGuide([
    { x: 0, z: 0 },
    { x: 100, z: 0 },
  ]);
  end.seek(10, 0);
  end.advance(95, 0);
  if (!end.finishedAt(98, 0)) {
    throw new Error('guide : la fin du parcours n’a pas été détectée');
  }
  if (end.cursor !== 1) {
    throw new Error(`guide : curseur ${end.cursor} au lieu de 1 en fin de trace`);
  }
  if (end.finishedAt(50, 0)) {
    throw new Error('guide : le parcours est annoncé terminé à mi-chemin');
  }

  // --- Roundabout direction -------------------------------------------------
  // A roundabout drawn in the right-hand-traffic direction (south -> east ->
  // north -> west on the map, the OSM way order) with four arms. `oneway` is
  // not tagged: junction=roundabout implies it.
  const rb = (x: number, z: number) => PROJ.toGeo(x, z);
  const rbGraph = RoadGraph.build(
    [
      {
        id: 50,
        tags: { highway: 'secondary', junction: 'roundabout' },
        coords: [
          [0, 15],
          [15, 0],
          [0, -15],
          [-15, 0],
          [0, 15],
        ].map(([x, z]) => rb(x, z)),
      },
      { id: 51, tags: { highway: 'secondary' }, coords: [rb(-60, 0), rb(-15, 0)] },
      { id: 52, tags: { highway: 'secondary' }, coords: [rb(0, 60), rb(0, 15)] },
      { id: 53, tags: { highway: 'secondary' }, coords: [rb(15, 0), rb(60, 0)] },
      { id: 54, tags: { highway: 'secondary' }, coords: [rb(0, -15), rb(0, -60)] },
    ],
    PROJ,
  );
  const ring = rbGraph.edges.filter((edge) => edge.roundabout);
  if (ring.length !== 4) throw new Error(`rond-point : ${ring.length} arc(s) au lieu de 4`);
  for (const arc of ring) {
    if (arc.oneway !== 1) throw new Error(`rond-point : arc sans sens unique (${arc.oneway})`);
  }
  const rbWest = rbGraph.nodes.find((n) => Math.abs(n.x + 15) < 0.5 && Math.abs(n.z) < 0.5);
  const rbSouth = rbGraph.nodes.find((n) => Math.abs(n.x) < 0.5 && Math.abs(n.z - 15) < 0.5);
  const westArm = rbGraph.edges.find((edge) => Math.abs(edge.pts[0].x + 60) < 1);
  const southArm = rbGraph.edges.find((edge) => edge.pts[0].z > 50);
  if (!rbWest || !rbSouth || !westArm || !southArm) {
    throw new Error('rond-point : carrefour de test introuvable');
  }
  // Entering from the west arm, only the ring arc leaving towards the south
  // is offered; the arc coming the other way is hidden.
  const enter = rbGraph.optionsAt(rbWest.id, westArm.id, 90);
  if (enter.length !== 1 || !enter[0] || enter[0].dir !== 1) {
    throw new Error(
      `rond-point : ${enter.length} entrée(s) offerte(s), attendu le seul sens du rond-point`,
    );
  }
  const enteredEdge = rbGraph.edge(enter[0].edgeId);
  if (
    !enteredEdge.roundabout ||
    enteredEdge.pts[enteredEdge.pts.length - 1].z < 10
  ) {
    throw new Error('rond-point : l’entrée part à contresens');
  }
  // Entering from the south arm, the ring must offer only its own direction
  // (towards the east): both arcs are within the turn tolerance, so without
  // the one-way rule the wrong-way arc would be offered too.
  const fromSouth = rbGraph.optionsAt(rbSouth.id, southArm.id, 0);
  if (
    fromSouth.length !== 1 ||
    fromSouth[0].dir !== 1 ||
    !rbGraph.edge(fromSouth[0].edgeId).pts.some((p) => p.x > 10)
  ) {
    throw new Error(
      `rond-point : ${fromSouth.length} arc(s) offert(s) depuis le sud, attendu le seul sens du rond-point`,
    );
  }
  // On the ring at the south node (arriving along the arc), the exit road and
  // the next legal arc are offered; the arc going back the wrong way round
  // is not.
  const lastPts = enteredEdge.pts;
  const p1 = lastPts[lastPts.length - 2];
  const p2 = lastPts[lastPts.length - 1];
  const inBearing =
    ((Math.atan2(p2.x - p1.x, -(p2.z - p1.z)) * 180) / Math.PI + 360) % 360;
  const after = rbGraph.optionsAt(rbSouth.id, enteredEdge.id, inBearing);
  if (!after.some((o) => o.edgeId === southArm.id)) {
    throw new Error('rond-point : la sortie n’est pas offerte');
  }
  const ringOut = after.filter((o) => rbGraph.edge(o.edgeId).roundabout);
  if (ringOut.length !== 1 || ringOut[0].dir !== 1) {
    throw new Error('rond-point : l’arc à contresens est offert');
  }
  if (!rbGraph.edge(ringOut[0].edgeId).pts.some((p) => p.x > 10)) {
    throw new Error('rond-point : le rond-point repart à contresens');
  }

  console.log(
    'parcours GPX : OK (nom, doublons, rtept, altitudes, fichier vide refusé, carrefour nord/sud, ' +
      'départ sur la route de la trace dans le bon sens, hors trace, détour puis retour sur la trace, fin, ' +
      'rond-point dans le bon sens)',
  );
}
