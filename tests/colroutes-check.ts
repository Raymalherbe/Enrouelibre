// Checks for the built-in GPX routes of the best-known cols: each one is
// present under public/parcours/, parses as a long climb with altitudes and
// has the length and average grade written in the start screen menu.

import { colFromRoute, nextKmGrade } from '../src/cols';
import { BUILTIN_COL_TRACKS } from '../src/coltracks';
import { COL_ROUTES } from '../src/colroutes';
import { bearingXZ, LocalProjection } from '../src/geo';
import { parseGpx, routeLength } from '../src/gpx';
import { GpxElevation } from '../src/gpxelev';

const GPX_FILES = import.meta.glob('../public/parcours/*.gpx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** Decimal written with a French comma, e.g. `13,7`. */
function french(value: number): string {
  return value.toFixed(1).replace('.', ',');
}

export function runColRouteChecks(): void {
  const listed = new Set<string>();
  const names = new Set<string>();
  for (const col of COL_ROUTES) {
    if (listed.has(col.file)) throw new Error(`cols connus : « ${col.file} » listé deux fois`);
    listed.add(col.file);
    if (names.has(col.name)) throw new Error(`cols connus : « ${col.name} » listé deux fois`);
    names.add(col.name);

    const xml = GPX_FILES[`../public/parcours/${col.file}`];
    if (!xml) throw new Error(`cols connus : public/parcours/${col.file} est introuvable`);
    if (!xml.includes('creator="Enrouelibre"')) {
      throw new Error(`cols connus : ${col.file} n'est pas un GPX d'Enrouelibre`);
    }
    const route = parseGpx(xml);
    if (route.name !== col.name) {
      throw new Error(`cols connus : ${col.file} s'appelle « ${route.name} » au lieu de « ${col.name} »`);
    }
    if (route.points.length < 500) {
      throw new Error(`cols connus : ${col.file} n'a que ${route.points.length} points`);
    }
    const missing = route.points.some((point) => point.ele === null);
    if (missing) throw new Error(`cols connus : ${col.file} a des points sans altitude`);

    const length = routeLength(route.points);
    const start = route.points[0].ele as number;
    const end = route.points[route.points.length - 1].ele as number;
    if (end - start < 500) {
      throw new Error(`cols connus : ${col.file} ne monte que de ${(end - start).toFixed(0)} m`);
    }
    const km = length / 1000;
    const avg = (100 * (end - start)) / length;

    if (!col.label.startsWith(`${col.name} — `)) {
      throw new Error(`cols connus : « ${col.label} » ne commence pas par le nom du col`);
    }
    const match = /— ([\d,]+) km · ([\d,]+) %$/.exec(col.label);
    if (!match) throw new Error(`cols connus : « ${col.label} » n'a pas la forme nom — km · %`);
    const shownKm = Number.parseFloat(match[1].replace(',', '.'));
    const shownAvg = Number.parseFloat(match[2].replace(',', '.'));
    if (Math.abs(shownKm - km) > 0.06) {
      throw new Error(
        `cols connus : ${col.file} annoncé ${french(km)} km, mesuré ${km.toFixed(2)} km`,
      );
    }
    if (Math.abs(shownAvg - avg) > 0.06) {
      throw new Error(
        `cols connus : ${col.file} annoncé ${french(avg)} %, mesuré ${avg.toFixed(2)} %`,
      );
    }

    // Every built-in col carries its own road furniture: foot panel with the
    // total distance and one kilometre sign per remaining kilometre, each with
    // the grade of the next kilometre from the GPX altitudes.
    const furniture = colFromRoute(route);
    const furnitureSide = furniture?.sides[0];
    if (!furniture || !furnitureSide) {
      throw new Error(`cols connus : ${col.file} ne donne pas de panneaux de col`);
    }
    if (Math.abs(furnitureSide.length - length) > 0.01) {
      throw new Error(
        `cols connus : ${col.file} panneaux sur ${furnitureSide.length.toFixed(2)} m au lieu de ${length.toFixed(2)} m`,
      );
    }
    const kmSigns = Math.floor((furnitureSide.length - 150) / 1000);
    if (kmSigns < 1) throw new Error(`cols connus : ${col.file} n'a aucun panneau kilométrique`);
    for (let k = 1; k <= kmSigns; k++) {
      const grade = nextKmGrade(furnitureSide, furnitureSide.length - k * 1000);
      if (!Number.isFinite(grade) || Math.abs(grade) > 30) {
        throw new Error(
          `cols connus : ${col.file} pente du prochain km à ${k} km invalide (${grade.toFixed(2)} %)`,
        );
      }
    }
  }

  for (const path of Object.keys(GPX_FILES)) {
    const file = path.split('/').pop() as string;
    if (!listed.has(file)) {
      throw new Error(`cols connus : public/parcours/${file} n'est pas dans la liste du menu`);
    }
  }

  // Every built-in GPX is applied to its roads on every ride without loading
  // the col route: the app carries one altitude track per col, and each one
  // must give the trace altitude back at its own points.
  if (BUILTIN_COL_TRACKS.length !== COL_ROUTES.length) {
    throw new Error(
      `cols connus : ${BUILTIN_COL_TRACKS.length} traces d'altitude intégrées pour ${COL_ROUTES.length} cols`,
    );
  }
  for (const col of COL_ROUTES) {
    const track = BUILTIN_COL_TRACKS.find((item) => item.name === col.name);
    if (!track) throw new Error(`cols connus : aucune trace d'altitude intégrée pour ${col.file}`);
    if (track.points.length < 100) {
      throw new Error(`cols connus : ${col.file} n'a que ${track.points.length} points d'altitude`);
    }
    const mid = Math.floor(track.points.length / 2);
    const a = track.points[mid - 1];
    const b = track.points[mid];
    const proj = new LocalProjection(b[0], b[1]);
    const wa = proj.toWorld(a[0], a[1]);
    const wb = proj.toWorld(b[0], b[1]);
    const elev = new GpxElevation([track], proj);
    const x = (wa.x + wb.x) / 2;
    const z = (wa.z + wb.z) / 2;
    const heading = bearingXZ(wb.x - wa.x, wb.z - wa.z);
    const got = elev.at(x, z, heading);
    if (a[2] === null || b[2] === null) {
      throw new Error(`cols connus : ${col.file} n'a pas d'altitude sur sa trace`);
    }
    const want = (a[2] + b[2]) / 2;
    if (got === null || Math.abs(got - want) > 0.5) {
      throw new Error(
        `cols connus : ${col.file} altitude intégrée ${got === null ? 'absente' : got.toFixed(1)} au lieu de ${want.toFixed(1)} m`,
      );
    }
  }
  console.log(`cols connus : ${COL_ROUTES.length} parcours GPX OK (altitudes des ${BUILTIN_COL_TRACKS.length} cols intégrées)`);
}
