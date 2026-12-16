// Headless checks for the imported GPX track: file parsing and the junction
// choice that makes the cyclist follow it.

import { parseGpx, routeLength } from '../src/gpx';
import { GpxElevation, trackWithElevation } from '../src/gpxelev';
import { LocalProjection } from '../src/geo';
import { RoadGraph } from '../src/graph';
import { RouteGuide } from '../src/guide';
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

  // --- Junction choices -----------------------------------------------------
  const graph = tJunction();
  const node = graph.nodes.find((n) => Math.abs(n.x - 100) < 1e-6 && Math.abs(n.z) < 1e-6);
  if (!node) throw new Error('guide : carrefour de test introuvable');
  const options = graph.optionsAt(node.id, 0, 90);
  if (options.length !== 2) {
    throw new Error(`guide : ${options.length} directions au carrefour au lieu de 2`);
  }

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
  if (end.finishedAt(50, 0)) {
    throw new Error('guide : le parcours est annoncé terminé à mi-chemin');
  }

  console.log(
    'parcours GPX : OK (nom, doublons, rtept, altitudes, fichier vide refusé, carrefour nord/sud, ' +
      'hors trace, détour puis retour sur la trace, fin)',
  );
}
