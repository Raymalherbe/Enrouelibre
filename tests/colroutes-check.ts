// Checks for the built-in GPX routes of the best-known cols: each one is
// present under public/parcours/, parses as a long climb with altitudes and
// has the length and average grade written in the start screen menu.

import { COL_ROUTES } from '../src/colroutes';
import { parseGpx, routeLength } from '../src/gpx';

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
  }

  for (const path of Object.keys(GPX_FILES)) {
    const file = path.split('/').pop() as string;
    if (!listed.has(file)) {
      throw new Error(`cols connus : public/parcours/${file} n'est pas dans la liste du menu`);
    }
  }
  console.log(`cols connus : ${COL_ROUTES.length} parcours GPX OK`);
}
