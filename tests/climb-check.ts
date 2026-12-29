// Checks for the climb panel: synthetic climbs running north from 45°N. A
// rider on the road going up gets the climb with what is left and the grade
// ahead; going down, off the road, at the wrong altitude or past the top gets
// nothing. A short côte of 500 m is a climb too.

import { findClimb, gradeColor, gradeHue } from '../src/climb';
import { ColInfo, ColPoint, ColSide, isClimbSide } from '../src/cols';
import { GeoPoint } from '../src/geo';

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

  // Going down: the same road is not the climb anymore.
  check(findClimb([col], up.at, 180, up.altitude) === null, 'descente prise pour une montée');
  // Far from the road, wrong altitude, or past the summit.
  check(findClimb([col], rideAt(500, 8, 120).at, 0, up.altitude) === null, 'rider hors de la route accepté');
  check(findClimb([col], up.at, 0, up.altitude + 200) === null, 'altitude incohérente acceptée');
  check(findClimb([col], rideAt(1990, 8).at, 0, 500 + 1990 * 0.08) === null, 'sommet déjà atteint');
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
  check(!isClimbSide(500, 15), 'trop faible montée acceptée');
  check(!isClimbSide(300, 40), 'côte trop courte acceptée');

  console.log(
    'montée : OK (col ou côte de 500 m reconnu en montée, point et couleur suivent le cycliste, caché sinon)',
  );
}
