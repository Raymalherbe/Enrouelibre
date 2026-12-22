// Checks for the hedge layer read from the IGN orthophoto: the pixel rule must
// reject a shadowed shoulder and accept a hedge, and the full scan must place
// the hedge band at the right distance, survive missing tiles and leave OSM in
// charge wherever a barrier is already mapped.
//
// No browser: the tile loader is synthesised here from a known ground truth, so
// the whole pipeline (sampling, per-tile grouping, smoothing, way building)
// runs in Node.

import {
  BOCAGE_TILE_SIZE,
  hedgeSourceAt,
  isHedgePixel,
  mercatorPixel,
  metresPerPixel,
  scanFieldBoundaries,
  scanHedges,
  TileLoader,
  TilePixels,
} from '../src/bocage';
import { LocalProjection } from '../src/geo';
import { RawWay } from '../src/osm';

// A projection origin off the tile grid, like any real place.
const PROJ = new LocalProjection(0.0012345, 48.0007654);
const MPP = metresPerPixel(PROJ.lat0);
const ORIGIN = mercatorPixel(PROJ.lon0, PROJ.lat0);

/** Road along the x axis, hedge on the south side only. */
const ROAD_HALF = 140;

function hash(i: number, j: number): number {
  const s = Math.sin(i * 12.9898 + j * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

/**
 * Ground truth of the synthetic orthophoto:
 *   |z| ≤ 3 m           carriageway, neutral
 *   north 3–6 m         shadowed shoulder, neutral grey (the old false positive)
 *   south 3.6–6.2 m     hedge, broken dark green
 *   elsewhere           sunlit grass, bright green
 */
function colourAt(gx: number, gy: number): [number, number, number] {
  const z = (gy - ORIGIN.y) * MPP;
  const n = hash(Math.floor(gx * 3), Math.floor(gy * 3));
  if (Math.abs(z) <= 3) return [104 + n * 8, 104 + n * 8, 106 + n * 8];
  if (z < 0) {
    if (-z < 6) return [42 + n * 6, 43 + n * 6, 44 + n * 6];
    return [120 + n * 10, 150 + n * 8, 104 + n * 10];
  }
  if (z > 3.6 && z < 6.2) {
    return [58 + n * 20, 84 + n * 26, 40 + n * 16];
  }
  return [120 + n * 10, 150 + n * 8, 104 + n * 10];
}

function makeLoader(skip?: (tx: number, ty: number) => boolean): TileLoader {
  return async (tx, ty) => {
    if (skip?.(tx, ty)) return null;
    const data = new Uint8ClampedArray(BOCAGE_TILE_SIZE * BOCAGE_TILE_SIZE * 4);
    for (let j = 0; j < BOCAGE_TILE_SIZE; j++) {
      for (let i = 0; i < BOCAGE_TILE_SIZE; i++) {
        const [r, g, b] = colourAt(tx * BOCAGE_TILE_SIZE + i, ty * BOCAGE_TILE_SIZE + j);
        const k = (j * BOCAGE_TILE_SIZE + i) * 4;
        data[k] = r;
        data[k + 1] = g;
        data[k + 2] = b;
        data[k + 3] = 255;
      }
    }
    const tile: TilePixels = { width: BOCAGE_TILE_SIZE, height: BOCAGE_TILE_SIZE, data };
    return tile;
  };
}

function way(id: number, tags: Record<string, string>, z: number, from: number, to: number): RawWay {
  return {
    id,
    tags,
    coords: [PROJ.toGeo(from, z), PROJ.toGeo(to, z)],
  };
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`bocage : ${message}`);
}

export async function runBocageChecks(): Promise<void> {
  // --- Pixel rule ---------------------------------------------------------
  check(isHedgePixel({ lum: 78, green: 22, contrast: 24 }), 'une haie sombre est refusée');
  check(
    isHedgePixel({ lum: 40, green: 14, contrast: 2 }),
    'une haie très sombre et lisse est refusée',
  );
  check(
    !isHedgePixel({ lum: 46, green: 1, contrast: 30 }),
    "une ombre neutre sur l'accotement est prise pour une haie",
  );
  check(
    !isHedgePixel({ lum: 150, green: 32, contrast: 18 }),
    'une prairie ensoleillée est prise pour une haie',
  );
  check(
    !isHedgePixel({ lum: 92, green: 8, contrast: 3 }),
    'une pelouse tondue (verte et lisse) est prise pour une haie',
  );
  check(
    !isHedgePixel({ lum: 18, green: 6, contrast: 12 }),
    'un fossé très sombre et peu vert est pris pour une haie',
  );

  const roads: RawWay[] = [way(1, { highway: 'residential' }, 0, -ROAD_HALF, ROAD_HALF)];
  const clean = await scanHedges({
    center: PROJ.toGeo(0, 0),
    radius: 200,
    roads,
    osmBarriers: [],
    proj: PROJ,
    loadTile: makeLoader(),
  });

  check(clean.ways.length > 0, 'aucune haie détectée sur une orthophoto qui en contient une');
  check(
    clean.metres > ROAD_HALF * 2 * 0.6,
    `${clean.metres.toFixed(0)} m de haie détectés sur ${ROAD_HALF * 2} m de bord de route`,
  );
  check(clean.failedTiles === 0, `${clean.failedTiles} tuiles en échec sur un chargement propre`);

  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const hedge of clean.ways) {
    for (const point of hedge.coords) {
      const world = PROJ.toWorld(point.lon, point.lat);
      minZ = Math.min(minZ, world.z);
      maxZ = Math.max(maxZ, world.z);
    }
  }
  check(
    minZ > 2.5,
    `une haie détectée à ${minZ.toFixed(2)} m de l’axe, sur la chaussée`,
  );
  check(
    maxZ < 8,
    `une haie détectée à ${maxZ.toFixed(2)} m de l’axe, au-delà de la bande analysée`,
  );
  check(
    minZ > 0,
    "la haie a été posée sur l'accotement ombragé, du mauvais côté de la route",
  );

  // --- Missing tiles ------------------------------------------------------
  const missing = await scanHedges({
    center: PROJ.toGeo(0, 0),
    radius: 200,
    roads,
    osmBarriers: [],
    proj: PROJ,
    loadTile: makeLoader((tx, ty) => (tx + ty) % 2 === 0),
  });
  check(missing.missingTiles > 0, 'les tuiles absentes ne sont pas comptées');
  check(
    missing.ways.length > 0 && missing.metres > clean.metres * 0.5,
    `tuiles absentes : ${missing.metres.toFixed(0)} m contre ${clean.metres.toFixed(0)} m sans tuile absente`,
  );

  // --- Downloads that fail ------------------------------------------------
  const failed = await scanHedges({
    center: PROJ.toGeo(0, 0),
    radius: 200,
    roads,
    osmBarriers: [],
    proj: PROJ,
    loadTile: async () => {
      throw new Error('réseau');
    },
  });
  check(failed.ways.length === 0, 'des haies ont été inventées à partir de tuiles injoignables');
  check(failed.failedTiles > 0, 'les tuiles injoignables ne sont pas signalées');

  // --- OSM first ----------------------------------------------------------
  const osmFirst = await scanHedges({
    center: PROJ.toGeo(0, 0),
    radius: 200,
    roads,
    // A hedge already mapped 6 m from the axis, on the detected side.
    osmBarriers: [way(2, { barrier: 'hedge' }, 6, -ROAD_HALF, ROAD_HALF)],
    proj: PROJ,
    loadTile: makeLoader(),
  });
  check(
    osmFirst.ways.length === 0,
    `${osmFirst.ways.length} haies photo ajoutées là où OSM en cartographie déjà une`,
  );

  // --- Abort --------------------------------------------------------------
  const controller = new AbortController();
  controller.abort();
  const aborted = await scanHedges({
    center: PROJ.toGeo(0, 0),
    radius: 200,
    roads,
    osmBarriers: [],
    proj: PROJ,
    loadTile: makeLoader(),
    signal: controller.signal,
  });
  check(aborted.aborted, 'une lecture annulée continue quand même');

  // --- Field and garden boundaries ----------------------------------------
  // Away from the road: a hedge line closes the field, a second one runs north
  // from it, and a copse (thick block of trees) is not a boundary.
  function fieldColourAt(gx: number, gy: number): [number, number, number] {
    const x = (gx - ORIGIN.x) * MPP;
    const z = (gy - ORIGIN.y) * MPP;
    const n = hash(Math.floor(gx * 3), Math.floor(gy * 3));
    if (z >= 40 && z <= 42.4 && x >= -80 && x <= 80) return [58 + n * 20, 84 + n * 26, 40 + n * 16];
    if (x >= 60 && x <= 62.4 && z >= 40 && z <= 90) return [58 + n * 20, 84 + n * 26, 40 + n * 16];
    if (x >= -60 && x <= -12 && z >= 54 && z <= 84) return [54 + n * 18, 80 + n * 22, 38 + n * 14];
    return colourAt(gx, gy);
  }
  const fieldLoader: TileLoader = async (tx, ty) => {
    const data = new Uint8ClampedArray(BOCAGE_TILE_SIZE * BOCAGE_TILE_SIZE * 4);
    for (let j = 0; j < BOCAGE_TILE_SIZE; j++) {
      for (let i = 0; i < BOCAGE_TILE_SIZE; i++) {
        const [r, g, b] = fieldColourAt(tx * BOCAGE_TILE_SIZE + i, ty * BOCAGE_TILE_SIZE + j);
        const k = (j * BOCAGE_TILE_SIZE + i) * 4;
        data[k] = r;
        data[k + 1] = g;
        data[k + 2] = b;
        data[k + 3] = 255;
      }
    }
    return { width: BOCAGE_TILE_SIZE, height: BOCAGE_TILE_SIZE, data };
  };
  const fields = await scanFieldBoundaries({
    center: PROJ.toGeo(0, 0),
    radius: 150,
    roads,
    osmBarriers: [],
    proj: PROJ,
    loadTile: fieldLoader,
  });
  check(fields.ways.length >= 2, `${fields.ways.length} limite(s) de parcelle au lieu de 2`);
  check(fields.metres > 120, `${fields.metres.toFixed(0)} m de limites de parcelles sur 200 m`);
  for (const limit of fields.ways) {
    check(
      limit.tags.barrier === 'hedge' && limit.tags.bocage === 'photo',
      'limite de parcelle sans tag de haie photo',
    );
    for (const point of limit.coords) {
      const world = PROJ.toWorld(point.lon, point.lat);
      check(Math.abs(world.z) > 10.5, `limite de parcelle à ${Math.abs(world.z).toFixed(1)} m de l’axe`);
      check(
        !(world.x > -58 && world.x < -14 && world.z > 53 && world.z < 86),
        `limite de parcelle dessinée dans le bosquet (${world.x.toFixed(0)}, ${world.z.toFixed(0)})`,
      );
    }
  }
  // OSM wins here too: a mapped hedge along the field edge removes it.
  const fieldOsm = await scanFieldBoundaries({
    center: PROJ.toGeo(0, 0),
    radius: 150,
    roads,
    osmBarriers: [way(9, { barrier: 'hedge', height: '1.8' }, 41, -80, 80)],
    proj: PROJ,
    loadTile: fieldLoader,
  });
  for (const limit of fieldOsm.ways) {
    for (const point of limit.coords) {
      const world = PROJ.toWorld(point.lon, point.lat);
      check(
        Math.abs(world.z - 41) > 4,
        `limite de parcelle ajoutée à ${world.z.toFixed(1)} m d’une haie OSM`,
      );
    }
  }
  check(fieldOsm.metres < fields.metres * 0.75, 'la haie OSM ne retire pas la limite photo');
  const fieldMissing = await scanFieldBoundaries({
    center: PROJ.toGeo(0, 0),
    radius: 150,
    roads,
    osmBarriers: [],
    proj: PROJ,
    loadTile: async (tx, ty) => ((tx + ty) % 2 === 0 ? null : fieldLoader(tx, ty)),
  });
  check(fieldMissing.missingTiles > 0, 'limites : les tuiles absentes ne sont pas comptées');
  const fieldFailed = await scanFieldBoundaries({
    center: PROJ.toGeo(0, 0),
    radius: 150,
    roads,
    osmBarriers: [],
    proj: PROJ,
    loadTile: async () => {
      throw new Error('réseau');
    },
  });
  check(fieldFailed.ways.length === 0, 'des limites de parcelles inventées depuis des tuiles en échec');
  check(fieldFailed.failedTiles > 0, 'limites : les tuiles en échec ne sont pas signalées');

  // --- Imagery sources by country ------------------------------------------
  // France, then four neighbours with their own open aerial photos, and
  // nothing outside: the scan must pick the right service or stay on OSM.
  const cases: Array<[string, number, number, string | null, string]> = [
    ['France', 49.47, -1.52, 'fr', 'data.geopf.fr'],
    ['Suisse', 46.52, 6.63, 'ch', 'wmts.geo.admin.ch'],
    ['Pays-Bas', 52.09, 5.12, 'nl', 'service.pdok.nl'],
    ['Espagne', 40.42, -3.7, 'es', 'www.ign.es'],
    ['Autriche', 48.21, 16.37, 'at', 'mapsneu.wien.gv.at'],
    ['Hors zone', 40.71, -74.01, null, ''],
  ];
  for (const [place, lat, lon, id, host] of cases) {
    const source = hedgeSourceAt(lat, lon);
    check((source?.id ?? null) === id, `${place} : source « ${source?.id ?? 'aucune'} » au lieu de « ${id ?? 'aucune'} »`);
    if (source && host) {
      const url = source.tileUrl(1000, 1000);
      check(url.startsWith('https://' + host), `${place} : adresse de tuile inattendue (${url.slice(0, 40)})`);
      check(source.attribution.length > 0, `${place} : attribution manquante`);
      const mpp = metresPerPixel(lat, source.zoom);
      check(mpp > 0.3 && mpp < 1, `${place} : résolution ${mpp.toFixed(2)} m/pixel hors cible`);
    }
  }
  // A scan on another source grid still runs in Web-Mercator pixels.
  const sourceZoom = hedgeSourceAt(46.52, 6.63)!.zoom;
  check(
    Math.abs(metresPerPixel(46.52, sourceZoom) - (156543.03392804097 * Math.cos((46.52 * Math.PI) / 180)) / 2 ** sourceZoom) < 1e-9,
    'bocage : résolution au zoom de la source mal calculée',
  );

  console.log(
    `bocage : OK (${clean.ways.length} tronçons, ${clean.metres.toFixed(0)} m de haie, ` +
      `${fields.ways.length} limites de parcelles (${fields.metres.toFixed(0)} m), bosquet ignoré, ` +
      `accotement ombragé ignoré, ${missing.missingTiles} tuiles absentes tolérées, OSM prioritaire, ` +
      'sources France/Suisse/Pays-Bas/Espagne/Autriche)',
  );
}
