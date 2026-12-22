// Headless checks for the street furniture: mapped signs, lamps, gates and
// point barriers become real geometry, gates close the gap left in a wall, and
// walls are capped at their ends. Also checks that OSM nodes and Overpass
// queries carry these points.

import {
  BarrierLineIndex,
  buildRoadIndex,
  clampToRoadside,
  roadOffset,
  wallGeometry,
} from '../src/barriers';
import { LocalProjection } from '../src/geo';
import { buildBboxQuery, buildQuery, parseOsmXml, type RawWay } from '../src/osm';
import {
  barrierOnRoad,
  furnitureGeometry,
  furnitureKindOf,
  furnitureSize,
  signAgainst,
  signFacing,
  signPanels,
  streetNamePanels,
  streetNamePlateWidth,
  streetNameSpot,
  type FurnitureItem,
} from '../src/streetfurniture';

const PROJ = new LocalProjection(6.0303, 45.0553);
const GROUND = 100;
const flat = () => GROUND;

function item(partial: Partial<FurnitureItem> & Pick<FurnitureItem, 'kind'>): FurnitureItem {
  const size = furnitureSize(partial.kind, {});
  return {
    x: 0,
    z: 0,
    tx: 1,
    tz: 0,
    nx: 0,
    nz: 1,
    width: size.width,
    height: size.height,
    ...partial,
  };
}

export function runFurnitureChecks(): void {
  function fail(message: string): never {
    throw new Error(`mobilier : ${message}`);
  }

  // --- Mapped kinds ------------------------------------------------------
  if (furnitureKindOf({ highway: 'stop' }) !== 'stop') fail('panneau stop non reconnu');
  if (furnitureKindOf({ highway: 'give_way' }) !== 'give_way') fail('cédez-le-passage non reconnu');
  if (furnitureKindOf({ highway: 'priority' }) !== 'priority') fail('priorité non reconnue');
  if (furnitureKindOf({ highway: 'street_lamp' }) !== 'street_lamp') fail('lampadaire non reconnu');
  if (furnitureKindOf({ highway: 'traffic_signals' }) !== 'traffic_signal') {
    fail('feu tricolore non reconnu');
  }
  for (const value of ['gate', 'lift_gate', 'swing_gate', 'bollard', 'cycle_barrier', 'block']) {
    if (furnitureKindOf({ barrier: value }) !== value) fail(`barrier=${value} non reconnu`);
  }
  if (furnitureKindOf({ highway: 'residential' }) !== null) fail('une route est devenue du mobilier');
  if (furnitureKindOf({ barrier: 'hedge' }) !== null) fail('une haie est devenue du mobilier');

  const lampSize = furnitureSize('street_lamp', { height: '9' });
  if (Math.abs(lampSize.height - 9) > 1e-6) fail('la hauteur du lampadaire tagué est ignorée');
  const tallGate = furnitureSize('gate', { width: '4.5', height: '1.8' });
  if (Math.abs(tallGate.width - 4.5) > 1e-6 || Math.abs(tallGate.height - 1.8) > 1e-6) {
    fail('les dimensions du portail tagué sont ignorées');
  }
  const wildLamp = furnitureSize('street_lamp', { height: '120' });
  if (wildLamp.height > 12) fail('un lampadaire de 120 m n’est pas plafonné');
  const signalSize = furnitureSize('traffic_signal', {});
  if (signalSize.height < 2.8 || signalSize.height > 3.6) fail('feu tricolore à la mauvaise hauteur');
  if (streetNamePlateWidth('Rue A') < 0.899 || streetNamePlateWidth('Rue A') > 0.901) {
    fail('plaque de nom de rue trop courte');
  }
  if (streetNamePlateWidth('Avenue du 8 Mai 1945') > 1.901 || streetNamePlateWidth('Avenue du 8 Mai 1945') < 1.2) {
    fail('plaque de nom de rue mal dimensionnée');
  }
  if (streetNamePlateWidth('x'.repeat(40)) > 1.9) fail('plaque de nom de rue non plafonnée');

  // --- Shapes ------------------------------------------------------------
  const items: FurnitureItem[] = [
    item({ kind: 'stop', x: 0, z: 0 }),
    item({ kind: 'give_way', x: 10, z: 0 }),
    item({ kind: 'priority', x: -10, z: 0 }),
    item({ kind: 'street_lamp', x: 20, z: 0, nx: -1, nz: 0, tx: 0, tz: -1 }),
    item({ kind: 'gate', x: 30, z: 0, width: 3.4, height: 1.3 }),
    item({ kind: 'lift_gate', x: 40, z: 0, width: 4.2, height: 1.05 }),
    item({ kind: 'swing_gate', x: 50, z: 0, width: 3.6, height: 1.35 }),
    item({ kind: 'bollard', x: 60, z: 0 }),
    item({ kind: 'cycle_barrier', x: 70, z: 0 }),
    item({ kind: 'block', x: 80, z: 0 }),
    item({ kind: 'traffic_signal', x: 90, z: 0 }),
    item({
      kind: 'street_name',
      x: 100,
      z: 0,
      label: 'Rue Burnouf',
      width: streetNamePlateWidth('Rue Burnouf'),
      height: 0.26,
    }),
  ];
  const mesh = furnitureGeometry(items, flat);
  if (mesh.positions.length === 0 || mesh.positions.length % 9 !== 0) {
    fail('géométrie vide ou incomplète');
  }
  if (mesh.positions.length !== mesh.colors.length) fail('couleurs et positions désynchronisées');
  for (let i = 0; i < mesh.positions.length; i += 3) {
    if (!Number.isFinite(mesh.positions[i] + mesh.positions[i + 1] + mesh.positions[i + 2])) {
      fail('NaN dans la géométrie');
    }
  }
  const range = (x0: number, x1: number) => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i];
      const y = mesh.positions[i + 1];
      if (x < x0 || x > x1) continue;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    return { minX, maxX, minY, maxY };
  };

  // Sign: a post buried under the ground, a back plate at face height.
  const stop = range(-1, 1);
  if (stop.minY > GROUND - 0.2 || stop.maxY < GROUND + 2.2) fail('panneau stop sans poteau enterré');
  if (stop.maxY > GROUND + 2.7) fail('panneau stop trop haut');
  const giveWay = range(9, 11);
  if (giveWay.minY > GROUND - 0.2 || giveWay.maxY < GROUND + 2.2) fail('cédez-le-passage sans poteau');

  // Lamps: a tall pole and an arm reaching over the road.
  const lamp = range(15, 21);
  if (lamp.maxY < GROUND + 7.4 || lamp.maxY > GROUND + 7.6) fail('lampadaire à la mauvaise hauteur');
  if (lamp.minX > 19.5) fail('le bras du lampadaire ne va pas vers la route');
  if (lamp.minX < 18) fail('le bras du lampadaire est trop long');

  // Gate: the leaves fill the gap between the posts, at the tagged width.
  const gate = range(27, 33);
  if (gate.maxX - gate.minX < 3.4) fail(`portail de ${(gate.maxX - gate.minX).toFixed(2)} m pour 3,4 m`);
  if (gate.maxX - gate.minX > 4.2) fail('portail démesuré');
  if (gate.minY > GROUND - 0.2 || gate.maxY < GROUND + 1.3) fail('portail mal planté');

  // Lift gate: the striped boom spans the whole opening.
  const lift = range(37, 43);
  if (lift.maxX - lift.minX < 4.2) fail('barrière levante trop courte pour fermer le trou');

  // Bollard: a post under 1.2 m, buried base.
  const bollard = range(59, 61);
  if (bollard.maxY > GROUND + 1.2 || bollard.minY > GROUND - 0.2) fail('borne mal plantée');

  // Traffic light: a tall pole, a head and three coloured lenses facing the
  // traffic, from red at the top to green at the bottom.
  const signal = range(89, 91);
  if (signal.maxY < GROUND + 3.1 || signal.maxY > GROUND + 3.3) fail('feu tricolore à la mauvaise hauteur');
  if (signal.minY > GROUND - 0.2) fail('feu tricolore sans poteau enterré');
  const signalColors: Array<[number, number, number, number]> = [];
  for (let i = 0; i < mesh.positions.length; i += 3) {
    const x = mesh.positions[i];
    if (x < 89 || x > 91) continue;
    signalColors.push([mesh.positions[i + 1], mesh.colors[i], mesh.colors[i + 1], mesh.colors[i + 2]]);
  }
  const lensAt = (top: boolean) =>
    signalColors.filter((c) => (top ? c[0] > GROUND + 2.8 : c[0] < GROUND + 2.5));
  if (!lensAt(true).some((c) => c[1] > 0.9 && c[2] < 0.2)) fail('feu tricolore sans lentille rouge en haut');
  if (!lensAt(false).some((c) => c[2] > 0.7 && c[1] < 0.3)) fail('feu tricolore sans lentille verte en bas');

  // Street-name plate: a post at plate height, the text facing the traffic.
  const namePost = range(99, 101);
  if (namePost.maxY < GROUND + 2.2 || namePost.minY > GROUND - 0.2) fail('panneau de rue mal planté');

  const panels = signPanels(items, flat);
  if (panels.length !== 3) fail(`${panels.length} faces de panneau, attendu 3`);
  const stopPanel = panels.find((p) => p.kind === 'stop');
  if (!stopPanel || Math.abs(stopPanel.y - (GROUND + 2.15)) > 1e-6) fail('face stop mal placée');
  if (!stopPanel || Math.abs(stopPanel.width - 0.78) > 1e-6) fail('face stop mal dimensionnée');
  // The plate stands in front of its post: the post must not cross the face.
  if (!stopPanel || Math.abs(stopPanel.z - 0.06) > 1e-6 || Math.abs(stopPanel.x) > 1e-6) {
    fail('la face du panneau n’est pas devant son poteau');
  }
  if (signPanels(items, () => null).length !== 0) fail('panneau dessiné hors du terrain');
  const namePanels = streetNamePanels(items, flat);
  if (namePanels.length !== 1) fail(`${namePanels.length} plaque(s) de rue, attendu 1`);
  const namePanel = namePanels[0];
  if (namePanel.label !== 'Rue Burnouf') fail('nom de rue perdu sur la plaque');
  if (Math.abs(namePanel.y - (GROUND + 2.15)) > 1e-6) fail('plaque de rue mal placée');
  if (Math.abs(namePanel.width - streetNamePlateWidth('Rue Burnouf')) > 1e-6) fail('plaque de rue mal dimensionnée');
  if (Math.abs(namePanel.z - 0.06) > 1e-6 || Math.abs(namePanel.x - 100) > 1e-6) {
    fail('la face du nom de rue n’est pas devant son poteau');
  }
  if (streetNamePanels(items, () => null).length !== 0) fail('plaque de rue dessinée hors du terrain');

  // A sign looks back at the traffic it applies to; `direction=backward` flips
  // it toward the traffic running against the way order.
  const toward = signFacing({}, 1, 0);
  if (Math.abs(toward.nx + 1) > 1e-9 || Math.abs(toward.nz) > 1e-9) fail('panneau non tourné vers le trafic');
  const forward = signFacing({ direction: 'forward' }, 0, 1);
  if (Math.abs(forward.nx) > 1e-9 || Math.abs(forward.nz + 1) > 1e-9) fail('direction=forward mal orientée');
  const backward = signFacing({ direction: 'backward' }, 1, 0);
  if (Math.abs(backward.nx - 1) > 1e-9 || Math.abs(backward.nz) > 1e-9) fail('direction=backward mal orientée');
  const radar = signFacing({ highway: 'traffic_signals', 'traffic_signals:direction': 'backward' }, 1, 0);
  if (Math.abs(radar.nx - 1) > 1e-9 || Math.abs(radar.nz) > 1e-9) {
    fail('traffic_signals:direction=backward mal orienté');
  }
  const radarForward = signFacing({ highway: 'traffic_signals', 'traffic_signals:direction': 'forward' }, 1, 0);
  if (Math.abs(radarForward.nx + 1) > 1e-9 || Math.abs(radarForward.nz) > 1e-9) {
    fail('traffic_signals:direction=forward mal orienté');
  }
  if (!signAgainst({ 'traffic_signals:direction': 'backward' }) || signAgainst({ direction: 'forward' })) {
    fail('sens du feu tricolore mal lu');
  }

  // A plate posted on a traffic light pole goes in front of the wider pole so
  // the pole never cuts the name in the middle. The post is a box on the world
  // axes: a diagonal plate normal makes its corner reach farther out.
  const shared = streetNamePanels(
    [
      item({ kind: 'traffic_signal', x: 0, z: 0, nx: 0.72, nz: 0.7 }),
      item({
        kind: 'street_name',
        x: 0,
        z: 0,
        nx: 0.72,
        nz: 0.7,
        label: 'Rue Saint-Malo',
        width: streetNamePlateWidth('Rue Saint-Malo'),
        height: 0.26,
      }),
    ],
    flat,
  );
  const sharedOffset = shared.length === 1 ? Math.hypot(shared[0].x, shared[0].z) : 0;
  if (sharedOffset < 0.11) {
    fail(`plaque de rue derrière le poteau du feu (${sharedOffset.toFixed(3)} m)`);
  }

  // A barrier mapped on the carriageway would close the lane: gates, blocks
  // and cycle barriers are left out, while signs, lamps and bollards stay and
  // are pushed to the kerb.
  if (!barrierOnRoad('gate', 0, 3)) fail('un portail au milieu de la route est gardé');
  if (!barrierOnRoad('lift_gate', 1.5, 3)) fail('une barrière levante sur la route est gardée');
  if (!barrierOnRoad('block', 0.2, 2.5)) fail('un bloc au milieu de la route est gardé');
  if (barrierOnRoad('gate', 3 + 0.8 + 0.35, 3)) fail('un portail au bord de la route est retiré');
  if (barrierOnRoad('gate', 10, 3)) fail('un portail loin de la route est retiré');
  if (barrierOnRoad('stop', 0, 3)) fail('un panneau sur la route est retiré au lieu d’être décalé');
  if (barrierOnRoad('street_lamp', 0, 3)) fail('un lampadaire sur la route est retiré au lieu d’être décalé');
  if (barrierOnRoad('bollard', 0, 3)) fail('une borne sur la route est retirée au lieu d’être décalée');

  // Beside a junction, the apron must not lend its centre-to-point direction
  // to a sign or a gate: the road tangent still comes from the carriageway.
  const roadWays: RawWay[] = [
    { id: 7, tags: { highway: 'tertiary' }, coords: [PROJ.toGeo(-20, 0), PROJ.toGeo(20, 0)] },
  ];
  const junctionIndex = buildRoadIndex(roadWays, PROJ, [{ x: 0, z: 0, radius: 5 }]);
  const apron = junctionIndex.nearest(3, 3);
  if (!apron || Math.abs(apron.tz) < 0.5) fail('le terre-plein ne rend plus sa direction radiale');
  const besideJunction = junctionIndex.nearestAxis(3, 3);
  if (!besideJunction || Math.abs(besideJunction.tz) > 1e-6 || Math.abs(Math.abs(besideJunction.tx) - 1) > 1e-6) {
    fail('la tangente de la route est perdue près d’un carrefour');
  }
  // A street-name plate stands at the kerb, never on the junction apron: the
  // way ends at the centre of the junction, so the post is set back inside
  // the street, put at the right-hand kerb of the traffic that reads it, and
  // pushed clear of the crossing road when the corner is still on it.
  const streetWays: RawWay[] = [
    { id: 11, tags: { highway: 'tertiary' }, coords: [PROJ.toGeo(-40, 0), PROJ.toGeo(40, 0)] },
    { id: 12, tags: { highway: 'tertiary' }, coords: [PROJ.toGeo(0, 0), PROJ.toGeo(0, 60)] },
  ];
  const apronRadius = 7;
  const streetRoads = buildRoadIndex(streetWays, PROJ, [{ x: 0, z: 0, radius: apronRadius }]);
  const streetHalf = streetRoads.nearestAxis(0, 10)?.half ?? 0;
  const streetLimit = roadOffset(streetHalf, 0.35);
  const W = (x: number, z: number) => {
    const g = PROJ.toGeo(x, z);
    return PROJ.toWorld(g.lon, g.lat);
  };
  const offParking = (p: { x: number; z: number }, what: string) => {
    const hit = streetRoads.nearest(p.x, p.z);
    if (hit && hit.dist < roadOffset(hit.half, 0.35) - 0.02) {
      fail(`${what} reste sur la chaussée (${hit.dist.toFixed(2)} m de l’axe)`);
    }
  };
  // Start of the street: the reader enters it going +z, its right kerb is -x.
  const plateStart = streetNameSpot(
    W(0, 0),
    W(0, 5),
    true,
    streetRoads,
    0.35,
  );
  offParking(plateStart, 'plaque de rue (début)');
  if (plateStart.x > -streetLimit + 0.05 || plateStart.z < 1) {
    fail(
      `plaque de rue au mauvais endroit au départ (${plateStart.x.toFixed(2)}, ${plateStart.z.toFixed(2)})`,
    );
  }
  if (Math.hypot(plateStart.x, plateStart.z) < apronRadius + 0.3) {
    fail(`plaque de rue sur le terre-plein du carrefour (${Math.hypot(plateStart.x, plateStart.z).toFixed(2)} m)`);
  }
  // End of the street: the reader leaves it going +z, its right kerb is -x.
  const plateEnd = streetNameSpot(
    W(0, 60),
    W(0, 50),
    false,
    streetRoads,
    0.35,
  );
  offParking(plateEnd, 'plaque de rue (fin)');
  if (Math.abs(plateEnd.x + streetLimit) > 0.05 || Math.abs(plateEnd.z - 55) > 0.05) {
    fail(`plaque de rue au mauvais endroit à la fin (${plateEnd.x.toFixed(2)}, ${plateEnd.z.toFixed(2)})`);
  }
  // A plain street, no junction: the plate still leaves the road axis of its
  // way end and stands at the kerb on the right of the reader.
  const plainWays: RawWay[] = [
    { id: 13, tags: { highway: 'residential' }, coords: [PROJ.toGeo(-40, 0), PROJ.toGeo(40, 0)] },
  ];
  const plainRoads = buildRoadIndex(plainWays, PROJ);
  const plainHalf = plainRoads.nearestAxis(-38, 0)?.half ?? 0;
  const plainLimit = roadOffset(plainHalf, 0.35);
  const plainPlate = streetNameSpot(
    W(-40, 0),
    W(-30, 0),
    true,
    plainRoads,
    0.35,
  );
  if (Math.abs(plainPlate.x + 35) > 0.05 || Math.abs(plainPlate.z - plainLimit) > 0.05) {
    fail(`plaque de rue mal posée le long d’une rue droite (${plainPlate.x.toFixed(2)}, ${plainPlate.z.toFixed(2)})`);
  }
  // A sign node mapped at the junction centre must leave the blacktop too.
  const centred = clampToRoadside([{ x: 0, z: 0 }], streetRoads, 0.35)[0];
  const centredHit = streetRoads.nearest(centred.x, centred.z);
  if (centredHit && centredHit.dist < roadOffset(centredHit.half, 0.35) - 0.02) {
    fail('un panneau au centre du carrefour reste sur la chaussée');
  }
  if (furnitureGeometry(items, () => null).positions.length !== 0) {
    fail('mobilier dessiné hors du terrain');
  }

  // --- Barrier lines and the holes they leave ---------------------------
  const wallWays: RawWay[] = [
    {
      id: 1,
      tags: { barrier: 'wall' },
      coords: [
        PROJ.toGeo(-10, 5),
        PROJ.toGeo(0, 5),
        PROJ.toGeo(10, 5),
      ],
    },
    {
      id: 2,
      tags: { barrier: 'gate' },
      coords: [PROJ.toGeo(0, 0), PROJ.toGeo(3, 0)],
    },
  ];
  const lines = BarrierLineIndex.build(wallWays, PROJ);
  const near = lines.nearest(0, 5.2, 6);
  if (!near || Math.abs(near.dist - 0.2) > 1e-6) fail('la ligne de mur la plus proche est mal trouvée');
  if (Math.abs(Math.abs(near.tx) - 1) > 1e-6 || Math.abs(near.tz) > 1e-6) {
    fail('la direction du mur est fausse');
  }
  if (lines.nearest(0, 20, 6) !== null) fail('un mur est trouvé à 15 m');
  const gateOnly = BarrierLineIndex.build([wallWays[1]], PROJ);
  if (gateOnly.nearest(1.5, 0, 6) !== null) fail('un portail way est compté comme un mur');

  // Wall ends are capped: the two side faces and the top no longer leave a
  // hollow section visible from the end of the wall.
  const style = {
    kind: 'wall' as const,
    height: 1.8,
    thickness: 0.45,
    color: [0.56, 0.54, 0.5] as [number, number, number],
  };
  const capped = wallGeometry([{ x: -5, z: 0 }, { x: 5, z: 0 }], style, flat);
  if (capped.positions.length !== 90) {
    fail(`mur sans extrémités fermées (${capped.positions.length / 3} sommets au lieu de 30)`);
  }
  let startVerts = 0;
  let endVerts = 0;
  for (let i = 0; i < capped.positions.length; i += 3) {
    if (Math.abs(capped.positions[i] + 5) < 1e-6) startVerts++;
    if (Math.abs(capped.positions[i] - 5) < 1e-6) endVerts++;
  }
  // Nine vertices per end already came from the side and top faces; the end
  // cap adds its two triangles (six vertices) to each.
  if (startVerts !== 15 || endVerts !== 15) {
    fail(`extrémités de mur non fermées (${startVerts} et ${endVerts} sommets, attendu 15)`);
  }

  // --- OSM source --------------------------------------------------------
  const xml = `<?xml version="1.0"?>
  <osm version="0.6">
    <node id="1" lat="45.0553" lon="6.0303"/>
    <node id="2" lat="45.0554" lon="6.0304"><tag k="natural" v="tree"/></node>
    <node id="3" lat="45.0555" lon="6.0305"><tag k="highway" v="stop"/></node>
    <node id="4" lat="45.0556" lon="6.0306"><tag k="highway" v="street_lamp"/><tag k="height" v="8"/></node>
    <node id="5" lat="45.0557" lon="6.0307"><tag k="barrier" v="gate"/><tag k="width" v="3"/></node>
    <node id="6" lat="45.0558" lon="6.0308"><tag k="barrier" v="hedge"/></node>
    <node id="7" lat="45.0559" lon="6.0309"><tag k="highway" v="traffic_signals"/></node>
    <way id="10">
      <nd ref="1"/><nd ref="2"/>
      <tag k="highway" v="residential"/>
    </way>
  </osm>`;
  const parsed = parseOsmXml(xml);
  if (parsed.trees.length !== 1) fail(`${parsed.trees.length} arbre(s) lus, attendu 1`);
  if (parsed.furniture.length !== 4) {
    fail(`${parsed.furniture.length} points de mobilier lus, attendu 4 (stop, lampadaire, portail, feu)`);
  }
  const kinds = parsed.furniture.map((point) => furnitureKindOf(point.tags)).sort().join(',');
  if (kinds !== 'gate,stop,street_lamp,traffic_signal') fail(`mobilier lu : ${kinds}`);
  const lampPoint = parsed.furniture.find((point) => point.tags.highway === 'street_lamp');
  if (!lampPoint || lampPoint.tags.height !== '8') fail('les tags du lampadaire sont perdus');
  if (parsed.ways.length !== 1 || parsed.ways[0].coords.length !== 2) fail('les ways ne sont plus lues');

  const around = buildQuery(45.0553, 6.0303, 1200);
  const bbox = buildBboxQuery({ west: 6, south: 45, east: 6.1, north: 45.1 });
  for (const [name, query] of [['disque', around], ['emprise', bbox]] as const) {
    for (const needle of [
      'node(around:1200,45.0553,6.0303)[highway~"^(stop|give_way|priority|street_lamp|traffic_signals)$"]',
      'node(around:1200,45.0553,6.0303)[barrier]',
    ]) {
      if (name === 'disque' && !query.includes(needle)) fail(`requête disque sans ${needle}`);
    }
    if (name === 'emprise') {
      if (!query.includes('[highway~"^(stop|give_way|priority|street_lamp|traffic_signals)$"]')) {
        fail('requête emprise sans les panneaux, lampadaires et feux');
      }
      if (!query.includes('node(45.000000,6.000000,45.100000,6.100000)[barrier]')) {
        fail('requête emprise sans les barrières ponctuelles');
      }
    }
  }

  console.log(
    'mobilier : OK (panneaux stop, cédez-le-passage et priorité, feux tricolores, panneaux de noms de rue, lampadaires, ' +
      'portails et barrières levantes, bornes et blocs, trous de murs fermés par les portails et les extrémités des murs, ' +
      'points OSM et requêtes Overpass)',
  );
}
