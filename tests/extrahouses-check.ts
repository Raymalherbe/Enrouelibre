// Checks for the houses measured on the orthophoto: the neighbours' house at
// 22 route de Négreville, Le Poiré (Morville), which neither OSM nor BD TOPO
// maps. Pure maths: no browser and no network here.

import { NEIGHBOUR_FOOTPRINT, PHOTO_HOUSE_ID, photoHouseWays } from '../src/extrahouses';
import { LocalProjection } from '../src/geo';
import type { BBox, WorldData } from '../src/osm';
import { TileWorldLoader } from '../src/tiles';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`maison des voisins : ${message}`);
}

export async function runExtraHouseChecks(): Promise<void> {
  // The map tile around Morville (lat 49.46–49.49, lon -1.54 to -1.50).
  const tile = { south: 49.46, west: -1.54, north: 49.49, east: -1.5 };
  const ways = photoHouseWays(tile);
  check(ways.length === 1, `${ways.length} maison(s) ajoutée(s)`);
  const way = ways[0];
  check(way.id === PHOTO_HOUSE_ID, 'identifiant de la maison faux');
  check(way.tags.building === 'house' && Number(way.tags.height) === 3, 'étiquettes de la maison fausses');
  check(way.coords.length === NEIGHBOUR_FOOTPRINT.length, 'nombre de sommets faux');

  // The ring must land back on the metres measured on the photo around the
  // owner's house (origin of SITE_19).
  const proj = new LocalProjection(-1.52265, 49.47712);
  for (let i = 0; i < way.coords.length; i++) {
    const c = way.coords[i];
    const p = proj.toWorld(c.lon, c.lat);
    const [ex, ez] = NEIGHBOUR_FOOTPRINT[i];
    check(Math.hypot(p.x - ex, p.z - ez) < 0.05, `sommet ${i} décalé (${(p.x - ex).toFixed(2)}, ${(p.z - ez).toFixed(2)}) m`);
  }

  // The house stands right next to number 19 (origin), within the yard area,
  // and not on a distant tile.
  const xs = NEIGHBOUR_FOOTPRINT.map((p) => p[0]);
  const zs = NEIGHBOUR_FOOTPRINT.map((p) => p[1]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cz = (Math.min(...zs) + Math.max(...zs)) / 2;
  check(cx > 25 && cx < 40 && cz > 15 && cz < 27, `centre hors du terrain voisin (${cx.toFixed(1)}, ${cz.toFixed(1)})`);
  check(photoHouseWays({ south: 45, west: 6, north: 45.1, east: 6.1 }).length === 0, 'maison ajoutée hors de Morville');

  // The tiled loader hands the house to the world even when the tile itself
  // is empty or comes from the on-device cache: this is how the 3D scene gets it.
  const emptyTile = (): WorldData => ({
    roads: [],
    buildings: [],
    areas: [],
    waterways: [],
    coastlines: [],
    railways: [],
    barriers: [],
    furniture: [],
    trees: [],
    center: { lon: 0, lat: 0 },
    radius: 0,
    source: 'tuile de test',
  });
  const loader = new TileWorldLoader(async (_bounds: BBox) => emptyTile(), { storage: null, maxConcurrent: 1 });
  const world = await loader.loadAround({ lat: 49.47712, lon: -1.52265 }, 250);
  const found = world.buildings.some((w) => w.id === PHOTO_HOUSE_ID && w.coords.length === NEIGHBOUR_FOOTPRINT.length);
  check(found, 'la maison n’arrive pas dans le monde chargé par tuiles');

  console.log('maison des voisins : OK (22 route de Négreville, empreinte mesurée sur la photo, ajoutée à la tuile de Morville et au monde chargé)');
}
