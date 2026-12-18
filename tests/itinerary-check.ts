// Headless checks for the destination itinerary: shortest path on the loaded
// road graph, one-way tags, snapping and the frontier fallback. The RouteGuide
// is then allowed to follow the planned polyline through a junction.

import { LocalProjection } from '../src/geo';
import { parseOneway, RoadGraph } from '../src/graph';
import { RouteGuide } from '../src/guide';
import { canTravel, DESTINATION_SNAP, planRoute } from '../src/itinerary';
import type { RawWay } from '../src/osm';

const PROJ = new LocalProjection(6.0303, 45.0553);

interface WayDef {
  id: number;
  pts: Array<[number, number]>;
  tags?: Record<string, string>;
}

function graphOf(defs: WayDef[]): RoadGraph {
  const raws: RawWay[] = defs.map((def) => ({
    id: def.id,
    tags: def.tags ?? { highway: 'residential' },
    coords: def.pts.map(([x, z]) => PROJ.toGeo(x, z)),
  }));
  return RoadGraph.build(raws, PROJ);
}

function near(a: { x: number; z: number }, x: number, z: number, tolerance: number): boolean {
  return Math.hypot(a.x - x, a.z - z) <= tolerance;
}

function lastPoint(plan: { points: Array<{ x: number; z: number }> }): { x: number; z: number } {
  return plan.points[plan.points.length - 1];
}

export function runItineraryChecks(): void {
  // --- one-way tag parsing ---------------------------------------------------
  if (parseOneway({ oneway: 'yes' }) !== 1 || parseOneway({ oneway: 'true' }) !== 1) {
    throw new Error('itinéraire : oneway=yes/true doit être un sens unique a -> b');
  }
  if (parseOneway({ oneway: '1' }) !== 1) {
    throw new Error('itinéraire : oneway=1 doit être un sens unique a -> b');
  }
  if (parseOneway({ oneway: '-1' }) !== -1 || parseOneway({ oneway: 'reverse' }) !== -1) {
    throw new Error('itinéraire : oneway=-1/reverse doit être un sens unique b -> a');
  }
  if (parseOneway({ oneway: 'no' }) !== 0 || parseOneway({}) !== 0) {
    throw new Error('itinéraire : une route sans oneway doit rester à double sens');
  }

  // --- shortest path and junction choice ------------------------------------
  // W(-100,0) -> J(0,0), then J -> N(0,-150) directly or J -> E(150,0) -> N.
  const diamond = graphOf([
    { id: 10, pts: [[-100, 0], [0, 0]] },
    { id: 11, pts: [[0, 0], [0, -150]] },
    { id: 12, pts: [[0, 0], [150, 0]] },
    { id: 13, pts: [[150, 0], [0, -150]] },
  ]);
  const destinationN = PROJ.toWorld(...lonLatOf(0, -150));
  const shortest = planRoute(diamond, { edgeId: 0, s: 0, dir: 1 }, destinationN);
  if (!shortest || !shortest.reached) {
    throw new Error('itinéraire : la destination au carrefour n’est pas atteinte');
  }
  if (Math.abs(shortest.length - 250) > 1.5) {
    throw new Error(
      `itinéraire : longueur ${shortest.length.toFixed(1)} m au lieu de 250 m par le plus court chemin`,
    );
  }
  if (!near(shortest.points[0], -100, 0, 0.5)) {
    throw new Error('itinéraire : la trace ne part pas de la position du cycliste');
  }
  if (!near(lastPoint(shortest), 0, -150, 1)) {
    throw new Error('itinéraire : la trace ne finit pas sur la destination');
  }
  if (shortest.points.some((point) => point.x > 10)) {
    throw new Error('itinéraire : le détour par l’est a été pris au lieu du chemin direct');
  }

  // The existing RouteGuide must pick the planned branch at the junction.
  const guide = new RouteGuide(shortest.points);
  guide.cursor = 0;
  for (let x = -100; x <= 0; x += 10) guide.advance(x, 0);
  const nodeJ = diamond.nodes.find((node) => Math.abs(node.x) < 1e-3 && Math.abs(node.z) < 1e-3);
  if (!nodeJ) throw new Error('itinéraire : carrefour J introuvable');
  const options = diamond.optionsAt(nodeJ.id, 0, 90);
  const picked = guide.choose(options, diamond);
  if (picked < 0) {
    throw new Error('itinéraire : le guidage ne reconnaît aucune branche de l’itinéraire');
  }
  const chosenEdge = diamond.edge(options[picked].edgeId);
  if (!chosenEdge.pts.some((point) => point.z < -140)) {
    throw new Error('itinéraire : le guidage n’a pas pris la branche vers le nord');
  }

  // Finish 77 m after a junction, on a road that continues far beyond it,
  // while a wrong branch leaves the junction sideways: the guidance must take
  // the road toward the finish, not the wrong branch that stays closer to the
  // short remaining track.
  const finishDefs: WayDef[] = [
    { id: 40, pts: [[-100, 0], [0, 0]] },
    { id: 41, pts: [[0, 0], [0, -20]] },
    { id: 42, pts: [[0, 0], [300, 150]] },
  ];
  const finishGraph = graphOf(finishDefs);
  const finishDest = PROJ.toWorld(...lonLatOf(68.9, 34.45));
  const finishPlan = planRoute(finishGraph, { edgeId: 0, s: 0, dir: 1 }, finishDest, {
    destinationInArea: true,
  });
  if (!finishPlan || !finishPlan.reached || Math.abs(finishPlan.length - 177) > 2) {
    throw new Error('itinéraire : itinéraire court après carrefour mal calculé');
  }
  const finishGuide = new RouteGuide(finishPlan.points);
  finishGuide.cursor = 0;
  for (let x = -100; x <= 0; x += 10) finishGuide.advance(x, 0);
  const finishNode = finishGraph.nodes.find(
    (node) => Math.abs(node.x) < 1e-3 && Math.abs(node.z) < 1e-3,
  );
  if (!finishNode) throw new Error('itinéraire : carrefour de fin d’itinéraire introuvable');
  const finishOptions = finishGraph.optionsAt(finishNode.id, 0, 90);
  const finishPicked = finishGuide.choose(finishOptions, finishGraph);
  if (finishPicked < 0) {
    throw new Error('itinéraire : aucune branche reconnue près de la destination');
  }
  const finishEdge = finishGraph.edge(finishOptions[finishPicked].edgeId);
  if (finishEdge.wayId !== 42) {
    throw new Error('itinéraire : près de la destination, le guidage a pris la mauvaise branche');
  }

  // --- snapping and frontier fallback --------------------------------------
  const line = graphOf([{ id: 20, pts: [[0, 0], [300, 0]] }]);
  const lineOrigin = { edgeId: 0, s: 0, dir: 1 as const };
  const offRoad = PROJ.toWorld(...lonLatOf(150, 200));
  const snapped = planRoute(line, lineOrigin, offRoad, { destinationInArea: true });
  if (!snapped || !snapped.reached) {
    throw new Error('itinéraire : une destination dans la zone chargée doit être atteinte');
  }
  if (!near(lastPoint(snapped), 150, 0, 1)) {
    throw new Error('itinéraire : la destination hors route n’est pas ramenée sur la route la plus proche');
  }
  if (Math.abs(snapped.length - 150) > 1) {
    throw new Error(`itinéraire : longueur ${snapped.length.toFixed(1)} m au lieu de 150 m`);
  }
  // Same point outside the loaded area and 200 m from any road: not reached.
  const frontier = planRoute(line, lineOrigin, offRoad);
  if (!frontier || frontier.reached) {
    throw new Error('itinéraire : une destination à 200 m de la route chargée ne doit pas être annoncée atteinte');
  }
  if (!near(lastPoint(frontier), 150, 0, 1)) {
    throw new Error('itinéraire : le point atteignable le plus proche de la destination est mal choisi');
  }
  // Far beyond the loaded road: stop at the loaded frontier, not at the horizon.
  const far = planRoute(line, lineOrigin, PROJ.toWorld(...lonLatOf(5000, 1000)));
  if (!far || far.reached) {
    throw new Error('itinéraire : une destination lointaine doit s’arrêter à la frontière chargée');
  }
  if (!near(lastPoint(far), 300, 0, 1)) {
    throw new Error('itinéraire : la frontière atteinte devrait être l’extrémité est de la route');
  }
  if (DESTINATION_SNAP < 100) {
    throw new Error('itinéraire : le seuil de rattachement à une route est trop petit');
  }

  // --- one-way road: the legal loop replaces the forbidden shortcut --------
  const oneWayDefs: WayDef[] = [
    { id: 30, pts: [[-100, 0], [0, 0]] },
    { id: 31, pts: [[0, 0], [0, 100]], tags: { highway: 'residential', oneway: '-1' } },
    { id: 32, pts: [[0, 0], [100, 0]] },
    { id: 33, pts: [[100, 0], [100, 100]] },
    { id: 34, pts: [[100, 100], [0, 100]] },
  ];
  const oneWay = graphOf(oneWayDefs);
  const oneWayEdge = oneWay.edges.find((edge) => edge.wayId === 31);
  if (!oneWayEdge || oneWayEdge.oneway !== -1) {
    throw new Error('itinéraire : le tag oneway=-1 n’est pas porté par le graphe');
  }
  if (canTravel(oneWayEdge, 1) || !canTravel(oneWayEdge, -1)) {
    throw new Error('itinéraire : les directions autorisées par oneway=-1 sont fausses');
  }
  const oneWayDest = PROJ.toWorld(...lonLatOf(0, 50));
  const looped = planRoute(oneWay, { edgeId: 0, s: 0, dir: 1 }, oneWayDest, {
    destinationInArea: true,
  });
  if (!looped || !looped.reached) {
    throw new Error('itinéraire : la destination en sens unique n’est pas atteinte par le détour');
  }
  if (Math.abs(looped.length - 450) > 2) {
    throw new Error(
      `itinéraire : longueur ${looped.length.toFixed(1)} m au lieu de 450 m par le contournement légal`,
    );
  }
  if (!looped.points.some((point) => point.x > 90 && point.z > 90)) {
    throw new Error('itinéraire : le contournement par l’est n’est pas emprunté');
  }

  // Same road tagged oneway=yes: the direct climb is now legal and chosen.
  const forwardDefs = oneWayDefs.map((def) =>
    def.id === 31 ? { ...def, tags: { highway: 'residential', oneway: 'yes' } } : def,
  );
  const forward = graphOf(forwardDefs);
  const direct = planRoute(forward, { edgeId: 0, s: 0, dir: 1 }, oneWayDest, {
    destinationInArea: true,
  });
  if (!direct || !direct.reached) {
    throw new Error('itinéraire : le sens unique dans le bon sens n’est pas suivi');
  }
  if (Math.abs(direct.length - 150) > 1.5) {
    throw new Error(
      `itinéraire : longueur ${direct.length.toFixed(1)} m au lieu de 150 m dans le bon sens`,
    );
  }
  if (direct.points.some((point) => point.x > 10)) {
    throw new Error('itinéraire : un détour inutile est fait alors que le sens unique est ouvert');
  }

  // --- destination on the road being ridden ---------------------------------
  const start = PROJ.toWorld(...lonLatOf(100, 0));
  const ahead = planRoute(line, { edgeId: 0, s: 100, dir: 1 }, PROJ.toWorld(...lonLatOf(220, 5)));
  if (!ahead || !ahead.reached || Math.abs(ahead.length - 120) > 1) {
    throw new Error(
      `itinéraire : destination devant sur la même route, longueur ${ahead?.length.toFixed(1)} m au lieu de 120 m`,
    );
  }
  if (!near(ahead.points[0], 100, 0, 0.5) || !near(lastPoint(ahead), 220, 0, 1)) {
    throw new Error('itinéraire : la destination devant sur la même route est mal cadrée');
  }
  const here = planRoute(line, { edgeId: 0, s: 100, dir: 1 }, start);
  if (!here || !here.reached || here.length > 0.5) {
    throw new Error('itinéraire : une destination sous la roue doit donner un itinéraire nul');
  }
  // Heading the other way (s is measured from the end the rider travels from).
  const west = planRoute(line, { edgeId: 0, s: 200, dir: -1 }, PROJ.toWorld(...lonLatOf(20, 0)));
  if (!west || !west.reached || Math.abs(west.length - 80) > 1) {
    throw new Error(
      `itinéraire : destination en sens inverse, longueur ${west?.length.toFixed(1)} m au lieu de 80 m`,
    );
  }
  if (!near(lastPoint(west), 20, 0, 1)) {
    throw new Error('itinéraire : la destination en sens inverse n’est pas atteinte');
  }

  console.log(
    'itinéraire : OK (plus court chemin, guidage au carrefour, rattachement, frontière chargée, ' +
      'sens uniques, destination sur la route du cycliste)',
  );
}

/** Local world point as lon/lat through the test projection. */
function lonLatOf(x: number, z: number): [number, number] {
  const geo = PROJ.toGeo(x, z);
  return [geo.lon, geo.lat];
}
