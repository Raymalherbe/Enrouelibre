// Checks for the climb panel: synthetic climbs running north from 45°N. A
// rider on the road going up gets the climb with what is left and the grade
// ahead; going down, off the road, at the wrong altitude or past the top gets
// nothing. A côte of 500 m is a climb, and so is a shorter steep one.

import {
  findClimb,
  findColDescent,
  findRoadClimb,
  findRoadDescent,
  gradeColor,
  gradeHue,
} from '../src/climb';
import { ColInfo, ColPoint, ColSide, isClimbSide, isColSide } from '../src/cols';
import { ElevationService } from '../src/elevation';
import { GeoPoint, LocalProjection } from '../src/geo';
import { RoadGraph } from '../src/graph';
import { HeightField } from '../src/height';
import type { RawWay } from '../src/osm';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`montée : ${message}`);
}

const LAT0 = 45;
const LON0 = 6;
const M_PER_DEG = 111_320;
/** Metres on the ground for one degree of longitude at 45°N. */
const KX = M_PER_DEG * Math.cos((LAT0 * Math.PI) / 180);

/** A climb running north from `(LAT0, LON0)` at `gradePct` percent. */
function climb(id: number, name: string, length: number, gradePct: number): ColInfo {
  const points: ColPoint[] = [];
  for (let d = 0; d <= length; d += 10) {
    points.push({
      lat: LAT0 + d / M_PER_DEG,
      lon: LON0,
      d,
      ele: 500 + (d * gradePct) / 100,
      drop: 0,
      dropSide: 1,
    });
  }
  const gain = (length * gradePct) / 100;
  const side: ColSide = {
    footName: 'Vallée',
    roadRef: 'D 1',
    roadName: 'Route du col',
    halfWidth: 3,
    length,
    gain,
    avg: gradePct,
    max: gradePct + 0.4,
    points,
  };
  return {
    id,
    name,
    ele: 500 + gain,
    lat: points[points.length - 1].lat,
    lon: LON0,
    since: null,
    sides: [side],
  };
}

/** Rider at `d` metres up the climb, `east` metres right of the road. */
function rideAt(d: number, gradePct: number, east = 0): { at: GeoPoint; altitude: number } {
  return {
    at: { lat: LAT0 + d / M_PER_DEG, lon: LON0 + east / KX },
    altitude: 500 + (d * gradePct) / 100,
  };
}

/**
 * A road climbing north from y = 0 at `gradePct` percent over `length`
 * metres, flat in the valley before and downhill after the summit. Returns
 * the graph, the height field and the station of the foot on the road.
 */
function roadHill(length: number, gradePct: number, split = false): {
  graph: RoadGraph;
  hf: HeightField;
  edgeId: number;
  footS: number;
} {
  const proj = new LocalProjection(LON0, LAT0);
  const top = (length * gradePct) / 100;
  const heightAt = (y: number): number => {
    if (y <= 0) return 100;
    if (y <= length) return 100 + (y * gradePct) / 100;
    return Math.max(60, 100 + top - 5 * (y - length));
  };
  const geoAt = (y: number): GeoPoint => proj.toGeo(0, -y);
  const tags = { highway: 'tertiary', name: 'Route du Test' };
  const ways: RawWay[] = split && length > 250
    ? [
        { id: 1, tags, coords: [-700, -100, 0, 250].map(geoAt) },
        { id: 2, tags, coords: [250, length, length + 600, length + 900].map(geoAt) },
      ]
    : [{ id: 1, tags, coords: [-700, 0, length, length + 900].map(geoAt) }];
  const graph = RoadGraph.build(ways, proj);
  const hf = new HeightField(
    {
      sample: (lon: number, lat: number) => heightAt(-proj.toWorld(lon, lat).z),
    } as unknown as ElevationService,
    proj,
  );
  const near = graph.nearest({ x: 0, z: 0 });
  if (!near) throw new Error('montée routière : route de test introuvable');
  return { graph, hf, edgeId: near.edgeId, footS: near.s };
}

export function runClimbChecks(): void {
  const col = climb(7, 'Col de Test', 2000, 8);
  // Up the climb, 8 m right of its axis, 500 m from the foot.
  const up = rideAt(500, 8, 8);
  const going = findClimb([col], up.at, 0, up.altitude);
  if (!going) throw new Error('montée : montée non reconnue');
  check(going.name === 'Col de Test', 'nom du col faux');
  check(Math.abs(going.done - 500) < 1.5, `distance parcourue fausse (${going.done})`);
  check(Math.abs(going.remaining - 1500) < 1.5, `distance restante fausse (${going.remaining})`);
  check(Math.abs(going.avgLeft - 8) < 0.05, `pente restante fausse (${going.avgLeft})`);
  check(Math.abs(going.gainLeft - 120) < 1.5, `D+ restant faux (${going.gainLeft})`);
  check(Math.abs(going.grade - 8) < 0.05, `pente devant le cycliste fausse (${going.grade})`);
  const profile = going.profile;
  check(
    profile.length >= 2 &&
      profile[0].d === 0 &&
      Math.abs(profile[profile.length - 1].d - 2000) < 1e-6,
    'profil mal borné',
  );
  check(profile[profile.length - 1].ele > profile[0].ele + 150, 'profil sans montée');

  // The dot follows the rider: higher up, more distance done and less left.
  const further = rideAt(900, 8);
  const later = findClimb([col], further.at, 0, further.altitude);
  if (!later) throw new Error('montée : montée non reconnue plus haut');
  check(later.done > going.done + 390 && later.remaining < going.remaining - 390, 'position du point fausse');

  // The colour follows the grade: green when gentle, red when steep.
  check(gradeHue(1) === 105 && gradeHue(2) === 105, 'teinte trop dure pour une pente douce');
  check(gradeHue(11) === 0 && gradeHue(15) === 0, 'teinte trop dure pour une pente raide');
  check(gradeHue(4) > gradeHue(7) && gradeHue(7) > 0, 'teinte non décroissante avec la pente');
  check(gradeColor(8).startsWith('hsl('), 'couleur de pente illisible');

  // Going down: the same road is not the climb anymore, but the descent
  // that follows it keeps the panel, with the col's name, until the foot.
  check(findClimb([col], up.at, 180, up.altitude) === null, 'descente prise pour une montée');
  const downAt = rideAt(1500, 8);
  const down = findColDescent([col], downAt.at, 180, downAt.altitude);
  if (!down) throw new Error('montée : descente non reconnue après le col');
  check(down.descent && !going.descent, 'sens de la montée ou de la descente faux');
  check(down.name === 'Col de Test', 'nom du col faux en descente');
  check(Math.abs(down.done - 500) < 1.5, `distance descendue fausse (${down.done})`);
  check(Math.abs(down.remaining - 1500) < 1.5, `descente restante fausse (${down.remaining})`);
  check(Math.abs(down.gainLeft - 120) < 1.5, `D− restant faux (${down.gainLeft})`);
  check(Math.abs(down.avgLeft + 8) < 0.05, `pente de descente fausse (${down.avgLeft})`);
  check(Math.abs(down.grade + 8) < 0.05, `pente devant le cycliste en descente fausse (${down.grade})`);
  check(
    down.profile.length >= 2 &&
      down.profile[0].ele > down.profile[down.profile.length - 1].ele + 150,
    'profil de descente non inversé',
  );
  // A steep descent takes the same warm colour as the same grade uphill.
  check(gradeHue(-8) === gradeHue(8), 'pente négative mal colorée');
  check(gradeColor(-8).startsWith('hsl('), 'couleur de descente illisible');
  // Going up is not a descent; at the foot the descent is over.
  check(
    findColDescent([col], downAt.at, 0, downAt.altitude) === null,
    'montée prise pour une descente',
  );
  const downFoot = rideAt(0.5, 8);
  check(
    findColDescent([col], downFoot.at, 180, downFoot.altitude) === null,
    'descente encore annoncée au pied',
  );
  // Far from the road, wrong altitude, or past the summit.
  check(findClimb([col], rideAt(500, 8, 120).at, 0, up.altitude) === null, 'rider hors de la route accepté');
  check(findClimb([col], up.at, 0, up.altitude + 200) === null, 'altitude incohérente acceptée');
  // The panel stays up to the summit: 5 m before the top the dot is still on
  // the profile, and at the top the climb is over.
  const lastMetres = findClimb([col], rideAt(1995, 8).at, 0, 500 + 1995 * 0.08);
  if (!lastMetres) throw new Error('montée : panneau caché avant le sommet');
  check(
    Math.abs(lastMetres.remaining - 5) < 0.05,
    `reste faux à 5 m du sommet (${lastMetres.remaining})`,
  );
  check(
    findClimb([col], rideAt(2000, 8).at, 0, 500 + 2000 * 0.08) === null,
    'sommet atteint mais montée encore annoncée',
  );
  // A flat finish is still part of the climb: the panel must stay up to the
  // end of the profile instead of vanishing when the gain runs out.
  const flatPoints: ColPoint[] = [];
  for (let d = 0; d <= 2000; d += 10) {
    flatPoints.push({
      lat: LAT0 + d / M_PER_DEG,
      lon: LON0,
      d,
      ele: 500 + Math.min(d, 1700) * 0.08,
      drop: 0,
      dropSide: 1,
    });
  }
  const flatCol: ColInfo = {
    id: 10,
    name: 'Col au sommet plat',
    ele: 636,
    lat: flatPoints[flatPoints.length - 1].lat,
    lon: LON0,
    since: null,
    sides: [
      {
        footName: 'Vallée',
        roadRef: 'D 1',
        roadName: 'Route du col',
        halfWidth: 3,
        length: 2000,
        gain: 136,
        avg: 6.8,
        max: 8,
        points: flatPoints,
      },
    ],
  };
  const onFlat = findClimb([flatCol], { lat: LAT0 + 1850 / M_PER_DEG, lon: LON0 }, 0, 636);
  if (!onFlat) throw new Error('montée : panneau caché sur un sommet plat');
  check(
    Math.abs(onFlat.remaining - 150) < 1 && onFlat.gainLeft === 0,
    `sommet plat mal lu (reste ${onFlat.remaining}, D+ ${onFlat.gainLeft})`,
  );
  // Near the foot, the climb is already announced.
  const foot = rideAt(12, 8);
  const start = findClimb([col], foot.at, 0, foot.altitude);
  if (!start) throw new Error('montée : pied de la montée non reconnu');
  check(start.remaining > 1980, 'distance restante fausse au pied');
  // No col at all.
  check(findClimb([], up.at, 0, up.altitude) === null, 'montée sans col acceptée');

  // A côte of 500 m with its 30 m of gain is kept and announced from its foot.
  const short = climb(8, 'Côte de Test', 500, 6);
  const low = rideAt(100, 6);
  const cote = findClimb([short], low.at, 0, low.altitude);
  if (!cote) throw new Error('montée : côte de 500 m non reconnue');
  check(cote.name === 'Côte de Test' && Math.abs(cote.remaining - 400) < 1.5, 'côte de 500 m mal lue');
  check(Math.abs(cote.grade - 6) < 0.05 && Math.abs(cote.avgLeft - 6) < 0.05, 'pente de la côte fausse');
  check(isClimbSide(500, 30), 'côte de 500 m refusée');
  check(isClimbSide(500, 15), 'côte de 500 m à 3 % refusée');
  check(isClimbSide(350, 21), 'côte de 350 m refusée');
  check(!isClimbSide(500, 12), 'trop faible montée acceptée');
  check(!isClimbSide(250, 40), 'côte trop courte acceptée');
  // Named cols keep the stricter threshold: the new côte threshold (300 m,
  // 15 m) must not add a foot panel, posts or rails to a small named pass.
  check(isColSide(400, 20), 'col nommé de 400 m refusé');
  check(!isColSide(350, 21), 'petit col de 350 m accepté (panneaux et bornes parasites)');
  check(!isColSide(500, 15), 'col nommé à 3 % accepté (panneaux parasites)');
  const smallCol = climb(9, 'Petit col', 350, 6);
  const smallColRide = rideAt(100, 6);
  check(
    findClimb([smallCol], smallColRide.at, 0, smallColRide.altitude) === null,
    'petit col nommé : panneau de col et bornes parasites',
  );

  // --- A climb read from the road itself, with no named col -----------------
  // The rider is 100 m up a 500 m côte at 6 %, heading north on the road.
  const hill = roadHill(500, 6);
  const located = hill.graph.nearest({ x: 0, z: -100 });
  if (!located) throw new Error('montée routière : point de départ introuvable');
  const roadUp = findRoadClimb(hill.graph, hill.hf, located.edgeId, 1, located.s);
  if (!roadUp) throw new Error('montée routière : côte de 500 m non reconnue sans col');
  check(roadUp.name === 'Route du Test', `nom de la route faux (${roadUp.name})`);
  check(!roadUp.partial, 'côte complète annoncée comme partielle');
  check(Math.abs(roadUp.length - 500) < 1, `longueur de la côte fausse (${roadUp.length})`);
  check(Math.abs(roadUp.done - 100) < 1, `pied de la côte faux (${roadUp.done})`);
  check(Math.abs(roadUp.remaining - 400) < 1, `distance restante fausse (${roadUp.remaining})`);
  check(Math.abs(roadUp.gainLeft - 24) < 0.01, `D+ restant faux (${roadUp.gainLeft})`);
  check(Math.abs(roadUp.avgLeft - 6) < 0.01, `pente restante fausse (${roadUp.avgLeft})`);
  check(Math.abs(roadUp.grade - 6) < 0.01, `pente devant le cycliste fausse (${roadUp.grade})`);
  check(Math.abs(roadUp.nextKm - 6) < 0.01, `pente du kilomètre fausse (${roadUp.nextKm})`);
  check(
    roadUp.profile.length >= 2 &&
      Math.abs(roadUp.profile[0].ele - 100) < 0.01 &&
      Math.abs(roadUp.profile[roadUp.profile.length - 1].ele - 130) < 0.01,
    'profil de la route faux',
  );
  // The climb stays the same while the rider goes up it.
  const higherAt = hill.graph.nearest({ x: 0, z: -300 });
  const roadHigher = higherAt
    ? findRoadClimb(hill.graph, hill.hf, higherAt.edgeId, 1, higherAt.s)
    : null;
  if (!roadHigher) throw new Error('montée routière : côte perdue plus haut');
  check(roadHigher.key === roadUp.key, 'la côte change de clé en montant');
  check(
    Math.abs(roadHigher.remaining - 200) < 1 && roadHigher.remaining < roadUp.remaining,
    `distance restante fausse plus haut (${roadHigher.remaining})`,
  );
  // At the foot, the whole côte is announced.
  const roadFoot = findRoadClimb(hill.graph, hill.hf, hill.edgeId, 1, hill.footS + 5);
  if (!roadFoot) throw new Error('montée routière : pied de la côte non reconnu');
  check(Math.abs(roadFoot.remaining - 495) < 1, `côte mal annoncée au pied (${roadFoot.remaining})`);
  // Going down, at the summit, on a côte too short or too gentle: nothing.
  check(
    findRoadClimb(hill.graph, hill.hf, located.edgeId, -1, hill.graph.edge(located.edgeId).length - located.s) === null,
    'descente prise pour une montée',
  );
  const summitAt = hill.graph.nearest({ x: 0, z: -500 });
  check(
    !summitAt || findRoadClimb(hill.graph, hill.hf, summitAt.edgeId, 1, summitAt.s) === null,
    'côte annoncée au sommet',
  );
  // Four metres before the top the panel is still up: it used to vanish 25 m
  // before the summit, with the dot short of the end of the profile.
  const beforeTopAt = hill.graph.nearest({ x: 0, z: -496 });
  const beforeTop = beforeTopAt
    ? findRoadClimb(hill.graph, hill.hf, beforeTopAt.edgeId, 1, beforeTopAt.s)
    : null;
  if (!beforeTop) throw new Error('montée routière : panneau caché à 4 m du sommet');
  check(
    Math.abs(beforeTop.remaining - 4) < 1 && beforeTop.gainLeft > 0.2,
    `reste faux à 4 m du sommet (${beforeTop.remaining}, D+ ${beforeTop.gainLeft})`,
  );
  // Downhill after a road climb: the same côte read backwards, shown as a
  // descent from the summit to the foot until the foot is reached.
  const downAtHill = hill.graph.nearest({ x: 0, z: -300 });
  if (!downAtHill) throw new Error('montée routière : point de descente introuvable');
  const edgeLen = hill.graph.edge(downAtHill.edgeId).length;
  const roadDown = findRoadDescent(
    hill.graph,
    hill.hf,
    downAtHill.edgeId,
    -1,
    edgeLen - downAtHill.s,
  );
  if (!roadDown) throw new Error('montée routière : descente non reconnue après le sommet');
  check(roadDown.descent && !roadDown.partial, 'descente routière mal marquée');
  check(roadDown.name === 'Route du Test', `nom de la descente faux (${roadDown.name})`);
  check(Math.abs(roadDown.length - 500) < 1, `longueur de la descente fausse (${roadDown.length})`);
  check(Math.abs(roadDown.done - 200) < 1, `descente déjà faite fausse (${roadDown.done})`);
  check(Math.abs(roadDown.remaining - 300) < 1, `descente restante fausse (${roadDown.remaining})`);
  check(Math.abs(roadDown.gainLeft - 18) < 0.05, `D− restant faux (${roadDown.gainLeft})`);
  check(Math.abs(roadDown.avgLeft + 6) < 0.05, `pente de descente routière fausse (${roadDown.avgLeft})`);
  check(Math.abs(roadDown.grade + 6) < 0.05, `pente devant le cycliste en descente routière fausse (${roadDown.grade})`);
  check(
    Math.abs(roadDown.profile[0].ele - 130) < 0.05 &&
      Math.abs(roadDown.profile[roadDown.profile.length - 1].ele - 100) < 0.05,
    'profil de descente routière faux',
  );
  // Going uphill is not a descent; at the foot the descent is over.
  check(
    findRoadDescent(hill.graph, hill.hf, located.edgeId, 1, located.s) === null,
    'montée prise pour une descente routière',
  );
  const roadFootDown = hill.graph.nearest({ x: 0, z: 1 });
  check(
    !roadFootDown ||
      findRoadDescent(
        hill.graph,
        hill.hf,
        roadFootDown.edgeId,
        -1,
        hill.graph.edge(roadFootDown.edgeId).length - roadFootDown.s,
      ) === null,
    'descente routière encore annoncée au pied',
  );
  const shortHill = roadHill(250, 10);
  const shortAt = shortHill.graph.nearest({ x: 0, z: -100 });
  check(
    !shortAt || findRoadClimb(shortHill.graph, shortHill.hf, shortAt.edgeId, 1, shortAt.s) === null,
    'côte de 250 m acceptée',
  );
  const gentleHill = roadHill(500, 2);
  const gentleAt = gentleHill.graph.nearest({ x: 0, z: -100 });
  check(
    !gentleAt || findRoadClimb(gentleHill.graph, gentleHill.hf, gentleAt.edgeId, 1, gentleAt.s) === null,
    'côte trop faible acceptée',
  );
  // A real short côte, 350 m at 6 % (21 m of gain), is a climb from its foot.
  const realShort = roadHill(350, 6);
  const realShortAt = realShort.graph.nearest({ x: 0, z: -100 });
  const realShortClimb = realShortAt
    ? findRoadClimb(realShort.graph, realShort.hf, realShortAt.edgeId, 1, realShortAt.s)
    : null;
  if (!realShortClimb) throw new Error('montée routière : côte de 350 m à 6 % non reconnue');
  check(
    Math.abs(realShortClimb.length - 350) < 1,
    `longueur de la côte de 350 m fausse (${realShortClimb.length})`,
  );
  check(
    Math.abs(realShortClimb.gainLeft - 15) < 0.05,
    `D+ restant de la côte de 350 m faux (${realShortClimb.gainLeft})`,
  );
  // A climb that goes on across a junction is found as one climb.
  const splitHill = roadHill(500, 6, true);
  const splitAt = splitHill.graph.nearest({ x: 0, z: -100 });
  const splitClimb = splitAt
    ? findRoadClimb(splitHill.graph, splitHill.hf, splitAt.edgeId, 1, splitAt.s)
    : null;
  if (!splitClimb) throw new Error('montée routière : côte coupée par un carrefour non reconnue');
  check(
    Math.abs(splitClimb.length - 500) < 1 && Math.abs(splitClimb.remaining - 400) < 1,
    `côte en deux routes mal lue (${splitClimb.length} m, reste ${splitClimb.remaining})`,
  );

  // At a bend where a lane goes straight and the road turns, the walk keeps to
  // the same numbered road even when its name changes, as on the D 211.
  {
    const proj = new LocalProjection(LON0, LAT0);
    const geo = (x: number, z: number): GeoPoint => proj.toGeo(x, z);
    const bendGraph = RoadGraph.build(
      [
        {
          id: 1,
          tags: { highway: 'secondary', ref: 'D 1', name: 'Route du Test' },
          coords: [geo(0, 200), geo(0, 100), geo(0, 0)],
        },
        {
          id: 2,
          tags: { highway: 'secondary', ref: 'D 1', name: 'Route du Col' },
          coords: [geo(0, 0), geo(-150, 0), geo(-500, 0)],
        },
        {
          id: 3,
          tags: { highway: 'residential', name: 'Chemin du Pré' },
          coords: [geo(0, 0), geo(0, -300)],
        },
        {
          id: 4,
          tags: { highway: 'secondary', ref: 'D 1', name: 'Route du Col' },
          coords: [geo(-500, 0), geo(-500, -400)],
        },
      ],
      proj,
    );
    const bendHf = new HeightField(
      {
        sample: (lon: number, lat: number) => {
          const w = proj.toWorld(lon, lat);
          // South of the junction: the first road climbs north. West of it:
          // the second road climbs west (flat further north, where the lane goes).
          if (w.z > 0.5) return 100 + 0.06 * (200 - w.z);
          if (w.x < -0.5) return 112 - 0.06 * w.x;
          return 112;
        },
      } as unknown as ElevationService,
      proj,
    );
    const nearBend = bendGraph.nearest({ x: 0, z: 100 });
    const bent = nearBend ? findRoadClimb(bendGraph, bendHf, nearBend.edgeId, 1, nearBend.s) : null;
    if (!bent) throw new Error('montée routière : virage quitté pour une ruelle, côte perdue');
    check(Math.abs(bent.length - 700) < 1, `longueur fausse au virage (${bent.length})`);
    check(Math.abs(bent.remaining - 600) < 1, `reste faux au virage (${bent.remaining})`);
    check(Math.abs(bent.gainLeft - 36) < 0.01, `D+ faux au virage (${bent.gainLeft})`);
    check(bent.name === 'Route du Col', `nom de la route du virage faux (${bent.name})`);
  }

  // A climb still rising at the edge of the loaded map: no summit was seen,
  // so it is announced as partial and its figures are minimums.
  {
    const proj = new LocalProjection(LON0, LAT0);
    const geoAt = (y: number): GeoPoint => proj.toGeo(0, -y);
    const openGraph = RoadGraph.build(
      [
        {
          id: 1,
          tags: { highway: 'tertiary', name: 'Route du Test' },
          coords: [-100, 0, 900].map(geoAt),
        },
      ],
      proj,
    );
    const openHf = new HeightField(
      {
        sample: (lon: number, lat: number) => {
          const w = proj.toWorld(lon, lat);
          // Relief loaded up to about 700 m north; the road climbs on past it.
          if (-w.z > 705) return null;
          return 100 + 0.06 * Math.max(0, -w.z);
        },
      } as unknown as ElevationService,
      proj,
    );
    const upOpen = openGraph.nearest({ x: 0, z: -100 });
    if (!upOpen) throw new Error('montée coupée : point de départ introuvable');
    const cut = findRoadClimb(openGraph, openHf, upOpen.edgeId, 1, upOpen.s);
    if (!cut) throw new Error('montée coupée : montée partielle non reconnue');
    check(cut.partial, 'montée coupée au bord de la carte annoncée comme complète');
    check(Math.abs(cut.done - 100) < 2, `pied de la montée coupée faux (${cut.done})`);
    check(Math.abs(cut.remaining - 600) < 2, `reste de la montée coupée faux (${cut.remaining})`);
    check(Math.abs(cut.gainLeft - 36) < 0.1, `D+ de la montée coupée faux (${cut.gainLeft})`);
    check(Math.abs(cut.length - 700) < 2, `longueur de la montée coupée fausse (${cut.length})`);
    check(
      cut.profile.length >= 2 && Math.abs(cut.profile[cut.profile.length - 1].ele - 142) < 0.1,
      'profil de la montée coupée faux',
    );
  }

  // A côte above a long gentle road: the foot must not run kilometres back
  // along the flat. The walk used to take the far end of the road as the foot,
  // which drove the average under 2 % and hid the côte.
  {
    const proj = new LocalProjection(LON0, LAT0);
    const geoAt = (y: number): GeoPoint => proj.toGeo(0, -y);
    const flatGraph = RoadGraph.build(
      [
        {
          id: 1,
          tags: { highway: 'tertiary', name: 'Route du Test' },
          coords: [-2500, 0, 500, 1400].map(geoAt),
        },
      ],
      proj,
    );
    const flatHf = new HeightField(
      {
        sample: (lon: number, lat: number) => {
          const y = -proj.toWorld(lon, lat).z;
          // Behind the côte the road goes down 0.3 % for 2.5 km; the côte is
          // 500 m at 6 %; past its top the road falls away.
          if (y <= 0) return 100 + 0.003 * y;
          if (y <= 500) return 100 + 0.06 * y;
          return 130 - 5 * (y - 500);
        },
      } as unknown as ElevationService,
      proj,
    );
    const aboveAt = flatGraph.nearest({ x: 0, z: -100 });
    if (!aboveAt) throw new Error('côte au-dessus du plat : point de départ introuvable');
    const above = findRoadClimb(flatGraph, flatHf, aboveAt.edgeId, 1, aboveAt.s);
    if (!above) throw new Error('montée au-dessus du plat : côte non reconnue');
    check(!above.partial, 'côte au-dessus du plat annoncée partielle');
    check(
      Math.abs(above.remaining - 400) < 1,
      `reste faux au-dessus du plat (${above.remaining})`,
    );
    check(above.length < 1800, `pied trop loin derrière le plat (${above.length} m)`);
  }

  // A 25 m côte whose crest is followed by a shallow dip and a rolling plateau,
  // then a higher bump 900 m further (the shape of the Rue du Hameau Brisset
  // in Négreville). The climb must stop at its own crest. Stretched to the
  // higher bump, its average fell under 2 % and the panel vanished mid-climb,
  // and it appeared or disappeared again when a region reload brought the rest
  // of the road into the graph.
  {
    const proj = new LocalProjection(LON0, LAT0);
    const geoAt = (y: number): GeoPoint => proj.toGeo(0, -y);
    const h = (y: number): number => {
      if (y <= 0) return 100;
      if (y <= 700) return 100 + 0.035 * y;
      if (y <= 870) return 124.5 - (2 * (y - 700)) / 170;
      if (y <= 1300) return 122.5 + (1.5 * (y - 870)) / 430;
      if (y <= 1550) return 124 + (4.5 * (y - 1300)) / 250;
      return 128.5 - 0.05 * (y - 1550);
    };
    const tags = { highway: 'tertiary', name: 'Côte du Test' };
    const make = (lastY: number): { graph: RoadGraph; hf: HeightField } => {
      const ys = [-600, 0, 300, 700, 870, 1300, 1550, 1800].filter((y) => y <= lastY);
      if (ys[ys.length - 1] !== lastY) ys.push(lastY);
      const graph = RoadGraph.build([{ id: 1, tags, coords: ys.map(geoAt) }], proj);
      const hf = new HeightField(
        {
          sample: (lon: number, lat: number) => h(-proj.toWorld(lon, lat).z),
        } as unknown as ElevationService,
        proj,
      );
      return { graph, hf };
    };
    const at = (g: RoadGraph, f: HeightField, y: number) => {
      const near = g.nearest({ x: 0, z: -y });
      if (!near) throw new Error('côte à plateau : point introuvable');
      return findRoadClimb(g, f, near.edgeId, 1, near.s);
    };
    const full = make(1800);
    const cut = make(1300); // graph reloaded before the higher bump
    const early = make(900); // graph ending before the plateau is seen
    const low = at(full.graph, full.hf, 100);
    const lowCut = at(cut.graph, cut.hf, 100);
    const lowEarly = at(early.graph, early.hf, 100);
    if (!low || !lowCut || !lowEarly) throw new Error('côte à plateau : côte perdue');
    check(!low.partial && !lowCut.partial, 'côte à plateau annoncée partielle');
    check(lowEarly.partial, 'côte coupée avant le plateau annoncée complète');
    check(low.name === 'Côte du Test', `nom de la côte à plateau faux (${low.name})`);
    for (const c of [low, lowCut, lowEarly]) {
      check(
        Math.abs(c.length - 700) < 1 && Math.abs(c.remaining - 600) < 1,
        `côte à plateau mal bornée (longueur ${c.length}, reste ${c.remaining})`,
      );
    }
    check(low.key === lowCut.key, 'la côte change de clé quand la carte s’étend');
    check(low.key.startsWith(lowEarly.key.replace(/:p$/, '')), 'sommet de la côte à plateau changé');
    const mid = at(full.graph, full.hf, 400);
    const nearTop = at(full.graph, full.hf, 680);
    if (!mid || !nearTop) throw new Error('côte à plateau : côte perdue en montant');
    check(mid.key === low.key && nearTop.key === low.key, 'la côte à plateau change de clé en montant');
    check(
      Math.abs(mid.remaining - 300) < 1 && Math.abs(nearTop.remaining - 20) < 1,
      `reste faux sur la côte à plateau (${mid.remaining}, ${nearTop.remaining})`,
    );
    check(at(full.graph, full.hf, 700) === null, 'côte à plateau encore annoncée au sommet');
    check(at(full.graph, full.hf, 870) === null, 'creux après le sommet pris pour une montée');
  }

  // A côte that eases off near its summit: 400 m at 6 %, then 400 m at 0.8 %.
  // The last 400 m average under 2 %. The walk behind the rider used to stop
  // at once on that remaining average (or on the 1 % plateau test), so the
  // panel vanished 400 m before the top. Once the steep part behind is found,
  // the climb keeps its foot and its panel up to the summit.
  {
    const proj = new LocalProjection(LON0, LAT0);
    const geoAt = (y: number): GeoPoint => proj.toGeo(0, -y);
    const h = (y: number): number => {
      if (y <= 0) return 100;
      if (y <= 400) return 100 + 0.06 * y;
      if (y <= 800) return 124 + 0.008 * (y - 400);
      return 127.2 - 0.05 * (y - 800);
    };
    const graph = RoadGraph.build(
      [
        {
          id: 1,
          tags: { highway: 'tertiary', name: 'Côte adoucie' },
          coords: [-300, 0, 200, 400, 800, 1400].map(geoAt),
        },
      ],
      proj,
    );
    const hf = new HeightField(
      {
        sample: (lon: number, lat: number) => h(-proj.toWorld(lon, lat).z),
      } as unknown as ElevationService,
      proj,
    );
    const at = (y: number) => {
      const near = graph.nearest({ x: 0, z: -y });
      if (!near) throw new Error('côte adoucie : point introuvable');
      return findRoadClimb(graph, hf, near.edgeId, 1, near.s);
    };
    const base = at(100);
    if (!base) throw new Error('côte adoucie : côte non reconnue au pied');
    check(
      !base.partial && Math.abs(base.length - 800) < 1 && Math.abs(base.remaining - 700) < 1,
      `côte adoucie mal lue (longueur ${base.length}, reste ${base.remaining})`,
    );
    check(base.name === 'Côte adoucie', `nom de la côte adoucie faux (${base.name})`);
    for (const y of [450, 500, 600, 750, 795]) {
      const c = at(y);
      if (!c) throw new Error(`côte adoucie : panneau perdu à ${y} m`);
      check(c.key === base.key, `côte adoucie : clé changée à ${y} m`);
      check(
        Math.abs(c.length - 800) < 1 &&
          Math.abs(c.done - y) < 1 &&
          Math.abs(c.remaining - (800 - y)) < 1,
        `côte adoucie : bornes fausses à ${y} m (reste ${c.remaining})`,
      );
      const gain = 0.008 * (800 - y);
      check(
        Math.abs(c.gainLeft - gain) < 0.01,
        `côte adoucie : D+ faux à ${y} m (${c.gainLeft} au lieu de ${gain})`,
      );
    }
    check(at(800) === null, 'côte adoucie encore annoncée au sommet');
    check(at(850) === null, 'côte adoucie encore annoncée après le sommet');
  }

  // A track (Chemin du Test) climbing from the south at 6 % merges into a
  // wider road (Route du Test) that climbs north to its summit; the same
  // road's other arm leaves east and rises, and is read first when walking
  // back. On the route, the climb must keep its foot on the track (the road
  // the rider came from) and must not vanish while the rider goes up.
  {
    const proj = new LocalProjection(LON0, LAT0);
    const geo = (x: number, y: number): GeoPoint => proj.toGeo(x, -y);
    const h = (x: number, y: number): number => {
      if (x > 1) return 100 + 0.06 * x;
      if (y <= -500) return 70;
      if (y <= 0) return 100 + 0.06 * y;
      if (y <= 400) return 100 + 0.05 * y;
      return 120 - 0.05 * (y - 400);
    };
    const graph = RoadGraph.build(
      [
        {
          id: 1,
          tags: { highway: 'track', name: 'Chemin du Test' },
          coords: [-800, -500, 0].map((y) => geo(0, y)),
        },
        {
          id: 2,
          tags: { highway: 'tertiary', name: 'Route du Test' },
          coords: [0, 400, 800].map((y) => geo(0, y)),
        },
        {
          id: 3,
          tags: { highway: 'tertiary', name: 'Route du Test' },
          coords: [geo(0, 0), geo(300, 0)],
        },
      ],
      proj,
    );
    const hf = new HeightField(
      {
        sample: (lon: number, lat: number) => {
          const w = proj.toWorld(lon, lat);
          return h(w.x, -w.z);
        },
      } as unknown as ElevationService,
      proj,
    );
    const at = (y: number) => {
      const near = graph.nearest({ x: 0, z: -y });
      if (!near) throw new Error(`rameau : point introuvable à ${y} m`);
      return findRoadClimb(graph, hf, near.edgeId, 1, near.s);
    };
    for (const y of [10, 100, 150, 250, 350, 390]) {
      const c = at(y);
      if (!c) throw new Error(`rameau : panneau perdu à ${y} m sur la route`);
      check(Math.abs(c.remaining - (400 - y)) < 2, `rameau : reste faux à ${y} m (${c.remaining})`);
      check(Math.abs(c.length - 900) < 2, `rameau : pied hors du chemin à ${y} m (longueur ${c.length})`);
      check(
        Math.abs(c.gainLeft - 0.05 * (400 - y)) < 0.05,
        `rameau : D+ faux à ${y} m (${c.gainLeft})`,
      );
    }
  }

  // A short côte of 286 m at 6.9 % (under 300 m) comes after 120 m of flat
  // road. From the flat to the summit the panel must stay up, with the foot
  // at the base of the slope once the rider is on it.
  {
    const proj = new LocalProjection(LON0, LAT0);
    const geoAt = (y: number): GeoPoint => proj.toGeo(0, -y);
    const base = 120;
    const crest = base + 286;
    const top = 100 + 0.069 * 286;
    const h = (y: number): number => {
      if (y < 0) return 100 - 0.03 * y;
      if (y <= base) return 100;
      if (y <= crest) return 100 + 0.069 * (y - base);
      return top - 0.05 * (y - crest);
    };
    const tag = { highway: 'tertiary', name: 'Côte du Test' };
    const graph = RoadGraph.build(
      [
        { id: 1, tags: tag, coords: [-64, 0, base].map(geoAt) },
        { id: 2, tags: tag, coords: [base, crest].map(geoAt) },
        { id: 3, tags: tag, coords: [crest, 900].map(geoAt) },
      ],
      proj,
    );
    const hf = new HeightField(
      {
        sample: (lon: number, lat: number) => h(-proj.toWorld(lon, lat).z),
      } as unknown as ElevationService,
      proj,
    );
    const at = (y: number) => {
      const near = graph.nearest({ x: 0, z: -y });
      if (!near) throw new Error(`côte courte : point introuvable à ${y} m`);
      return findRoadClimb(graph, hf, near.edgeId, 1, near.s);
    };
    for (const y of [5, 60, 110, 121, 150, 250, 350, 400]) {
      const c = at(y);
      if (!c) throw new Error(`côte courte : panneau perdu à ${y} m`);
      check(Math.abs(c.remaining - (crest - y)) < 2, `côte courte : reste faux à ${y} m (${c.remaining})`);
      if (y >= 121) {
        check(c.length >= 284 && c.length <= 298, `côte courte : longueur fausse à ${y} m (${c.length})`);
        check(
          Math.abs(c.gainLeft - 0.069 * (crest - y)) < 0.05,
          `côte courte : D+ faux à ${y} m (${c.gainLeft})`,
        );
      }
    }
  }

  // A climb that tops out at a known pass takes the pass's name; a pass
  // farther off, or at another altitude, leaves the road's own name.
  {
    const hill = roadHill(500, 6);
    const onRoad = hill.graph.nearest({ x: 0, z: -100 });
    if (!onRoad) throw new Error('nom du col : point introuvable sur la route');
    const summitAt = (y: number): GeoPoint => hill.hf.geoAt(0, -y);
    const sideAt = (topY: number, ele: number): ColSide => ({
      footName: null,
      roadRef: null,
      roadName: 'Route du Test',
      halfWidth: 3,
      length: 500,
      gain: ele - 100,
      avg: 6,
      max: 7,
      points: [
        { ...summitAt(0), d: 0, ele: 100, drop: 0, dropSide: 1 },
        { ...summitAt(topY), d: 500, ele, drop: 0, dropSide: 1 },
      ],
    });
    const colAt = (id: number, name: string, topY: number, ele: number): ColInfo => ({
      id,
      name,
      ele,
      lat: summitAt(topY).lat,
      lon: summitAt(topY).lon,
      since: null,
      sides: [sideAt(topY, ele)],
    });
    const col = colAt(1, 'Col du Test', 500, 130);
    const named = findRoadClimb(hill.graph, hill.hf, onRoad.edgeId, 1, onRoad.s, [col]);
    check(named !== null, 'nom du col : montée perdue avec un col connu');
    check(named!.name === 'Col du Test', `nom du col : « Col du Test » attendu, trouvé « ${named!.name} »`);
    check(Math.abs(named!.length - 500) < 2, `nom du col : longueur fausse (${named!.length})`);
    const road = findRoadClimb(hill.graph, hill.hf, onRoad.edgeId, 1, onRoad.s);
    check(road !== null && road.name === 'Route du Test', 'nom du col : sans col, le nom de la route est attendu');
    const far = findRoadClimb(hill.graph, hill.hf, onRoad.edgeId, 1, onRoad.s, [
      colAt(2, 'Col voisin', 800, 130),
    ]);
    check(far !== null && far.name === 'Route du Test', 'nom du col : un col à 300 m ne donne pas son nom');
    const off = findRoadClimb(hill.graph, hill.hf, onRoad.edgeId, 1, onRoad.s, [
      colAt(3, 'Col mal coté', 500, 180),
    ]);
    check(off !== null && off.name === 'Route du Test', 'nom du col : un col 50 m plus haut ne donne pas son nom');
  }

  console.log(
    'montée : OK (col ou côte de 500 m reconnu en montée, côte de 350 m à 6 % reconnue, ' +
      'petit col nommé sans panneau ni borne, ' +
      'côte lue sur la route sans col, pied tenu près de la côte malgré un long plat derrière, ' +
      'côte arrêtée à son propre sommet malgré un plateau roulant et une bosse plus haute plus loin, ' +
      'côte adoucie près du sommet tenue jusqu’en haut, ' +
      'rameau qui rejoint la route : pied gardé sur le chemin, côte courte de 286 m tenue après un plat, ' +
      'nom du col au sommet, ' +
      'montée coupée par le bord de la carte annoncée partielle, virage suivi sur la même route, ' +
      'panneau tenu jusqu’au sommet (sommet plat et derniers mètres compris), ' +
      'puis tenu pendant la descente jusqu’au pied, ' +
      'point et couleur suivent le cycliste, caché sinon)',
  );
}
