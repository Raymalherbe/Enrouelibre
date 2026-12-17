// Headless checks for the tiled road-network loading: the tile grid must cover
// the requested disc, merged tiles must share a road once and connect across a
// tile seam, the cache must reuse tiles and prefetch the next ring, and a
// failed tile must not lose the others.

import { DEG, GeoPoint, LocalProjection } from '../src/geo';
import { RoadGraph } from '../src/graph';
import { buildBboxQuery, type BBox, type RawWay, type WorldData } from '../src/osm';
import {
  mergeTileWorlds,
  tileAt,
  tileKeyAt,
  tileRef,
  tilesForCircle,
  TILE_ZOOM,
  TileWorldLoader,
  type TileFetcher,
} from '../src/tiles';

const CENTER: GeoPoint = { lon: 6.0303, lat: 45.0553 };
const KX = 111_320 * Math.cos(CENTER.lat * DEG);
const KZ = 111_320;

function geoAt(dx: number, dy: number): GeoPoint {
  return { lon: CENTER.lon + dx / KX, lat: CENTER.lat + dy / KZ };
}

function emptyWorld(source = 'Test', center: GeoPoint = CENTER): WorldData {
  return {
    roads: [],
    buildings: [],
    areas: [],
    waterways: [],
    coastlines: [],
    railways: [],
    barriers: [],
    trees: [],
    center,
    radius: 0,
    source,
  };
}

function way(id: number, coords: GeoPoint[], tags: Record<string, string> = { highway: 'residential' }): RawWay {
  return { id, tags, coords };
}

function checkGrid(): void {
  const radius = 1200;
  const tiles = tilesForCircle(CENTER, radius);
  if (tiles.length === 0) throw new Error('tuiles : aucun carreau pour le disque');
  const keys = new Set(tiles.map((tile) => tile.key));
  if (keys.size !== tiles.length) throw new Error('tuiles : carreau en double dans le disque');
  if (!keys.has(tileKeyAt(CENTER.lon, CENTER.lat))) {
    throw new Error('tuiles : le carreau du centre manque');
  }

  // The four cardinal points and the centre must fall in a returned tile.
  const probes: Array<[number, number]> = [
    [0, 0],
    [radius, 0],
    [-radius, 0],
    [0, radius],
    [0, -radius],
    [800, 800],
  ];
  for (const [dx, dy] of probes) {
    const p = geoAt(dx, dy);
    if (!keys.has(tileKeyAt(p.lon, p.lat))) {
      throw new Error(`tuiles : le point (${dx}, ${dy}) n'est couvert par aucun carreau`);
    }
  }
  const far = geoAt(6000, 0);
  if (keys.has(tileKeyAt(far.lon, far.lat))) {
    throw new Error('tuiles : un carreau à 6 km est chargé pour un rayon de 1,2 km');
  }

  const small = tilesForCircle(CENTER, 300).map((tile) => tile.key);
  for (const key of small) {
    if (!keys.has(key)) throw new Error('tuiles : un petit disque utilise un carreau hors du grand');
  }
  const tile = tileAt(CENTER.lon, CENTER.lat);
  if (tile.bbox.west >= tile.bbox.east || tile.bbox.south >= tile.bbox.north) {
    throw new Error('tuiles : bbox de carreau invalide');
  }
  if (!tile.key.startsWith(`${TILE_ZOOM}/`)) throw new Error('tuiles : clé sans zoom');

  const query = buildBboxQuery({ west: 6, south: 45, east: 6.1, north: 45.1 });
  if (!query.includes('(45.000000,6.000000,45.100000,6.100000)')) {
    throw new Error('tuiles : requête Overpass sans l’emprise (sud,ouest,nord,est)');
  }
  if (!query.includes('out geom;')) throw new Error('tuiles : requête Overpass sans géométrie');
  console.log(
    `tuiles : grille OK (${tiles.length} carreaux pour 1,2 km, centre et bords couverts, petits disques inclus)`,
  );
}

function checkMergeAndSeam(): void {
  const ct = tileAt(CENTER.lon, CENTER.lat);
  // Work around the centre of the centre tile so the seam stays within the disc.
  const tc: GeoPoint = {
    lon: (ct.bbox.west + ct.bbox.east) / 2,
    lat: (ct.bbox.south + ct.bbox.north) / 2,
  };
  const kx = 111_320 * Math.cos(tc.lat * DEG);
  const kz = 111_320;
  const at = (dx: number, dy: number): GeoPoint => ({
    lon: tc.lon + dx / kx,
    lat: tc.lat + dy / kz,
  });
  const eastRef = tileRef(ct.x + 1, ct.y);
  const seamDx = (ct.bbox.east - tc.lon) * kx;

  // A road crossing the seam: both tiles return the complete way.
  const across = way(100, [at(seamDx - 120, 50), at(seamDx, 50), at(seamDx + 120, 50)]);
  // Two roads from two different tiles meet at P: the junction must survive.
  const p = at(seamDx, 300);
  const fromWest = way(101, [at(seamDx - 180, 300), p]);
  const fromEast = way(102, [p, at(seamDx + 160, 520)]);
  // A way and a tree far outside the requested disc, in the extra tile corner.
  const farWay = way(103, [at(0, 1500), at(200, 1550)]);
  // A large wood whose vertices are all outside the disc but which encloses it.
  const bigWood = way(
    104,
    [
      at(-1500, -1500),
      at(1500, -1500),
      at(1500, 1500),
      at(-1500, 1500),
      at(-1500, -1500),
    ],
    { natural: 'wood' },
  );
  const treeNear = at(100, 100);
  const treeOther = at(100, 120);
  const treeFar = at(0, 2200);

  const west = emptyWorld('Test', tc);
  west.roads = [across, fromWest, farWay];
  west.areas = [bigWood];
  west.trees = [treeNear, treeOther, treeFar];
  const east = emptyWorld('Test', tc);
  east.roads = [across, fromEast];
  east.trees = [treeNear];

  const merged = mergeTileWorlds(
    [
      { tile: ct, data: west },
      { tile: eastRef, data: east },
    ],
    tc,
    1000,
  );

  const ids = merged.roads.map((item) => item.id).sort((a, b) => a - b);
  if (ids.length !== 3 || ids[0] !== 100 || ids[1] !== 101 || ids[2] !== 102) {
    throw new Error(`tuiles : routes fusionnées ${ids.join(',')} au lieu de 100,101,102`);
  }
  if (merged.areas.length !== 1 || merged.areas[0].id !== 104) {
    throw new Error('tuiles : la grande forêt qui entoure le centre a été perdue');
  }
  if (merged.trees.length !== 2) {
    throw new Error(`tuiles : ${merged.trees.length} arbres au lieu de 2 (doublon ou hors disque)`);
  }
  if (merged.radius !== 1000 || merged.center.lon !== tc.lon || merged.center.lat !== tc.lat) {
    throw new Error('tuiles : centre ou rayon du monde fusionné incorrect');
  }
  if (!merged.source.includes('Test') || !merged.source.includes('2 tuiles')) {
    throw new Error(`tuiles : provenance inattendue « ${merged.source} »`);
  }
  const withFailure = mergeTileWorlds([{ tile: ct, data: west }], tc, 1000, 1);
  if (!withFailure.source.includes('1 tuile indisponible')) {
    throw new Error(`tuiles : la tuile en échec n'est pas signalée (« ${withFailure.source} »)`);
  }

  const proj = new LocalProjection(tc.lon, tc.lat);
  const graph = RoadGraph.build(merged.roads, proj);
  const duplicates = graph.edges.filter((edge) => edge.wayId === 100).length;
  if (duplicates !== 1) {
    throw new Error(`tuiles : la route partagée par deux carreaux donne ${duplicates} arêtes`);
  }
  const pWorld = proj.toWorld(p.lon, p.lat);
  const junction = graph.nodes.find(
    (node) => Math.hypot(node.x - pWorld.x, node.z - pWorld.z) < 0.05,
  );
  if (!junction) throw new Error('tuiles : le carrefour à la couture des carreaux n’existe pas');
  const waysAtJunction = new Set(junction.edges.map((id) => graph.edges[id].wayId));
  if (!waysAtJunction.has(101) || !waysAtJunction.has(102)) {
    throw new Error('tuiles : les routes des deux carreaux ne se rejoignent pas au carrefour');
  }
  const acrossGeo = at(seamDx, 50);
  const acrossMid = proj.toWorld(acrossGeo.lon, acrossGeo.lat);
  const nearAcross = graph.nearest(acrossMid);
  if (!nearAcross || nearAcross.dist > 0.2 || graph.edge(nearAcross.edgeId).wayId !== 100) {
    throw new Error('tuiles : la route à cheval sur la couture est introuvable sur le graphe');
  }

  console.log(
    `tuiles : fusion OK (route à cheval dédoublonnée, carrefour à la couture relié, forêt englobante gardée, coins hors disque écartés)`,
  );
}

function checkCacheAndPrefetch(): Promise<void> {
  return (async () => {
    const calls = new Map<string, number>();
    const fake: TileFetcher = async (bbox: BBox) => {
      const lon = (bbox.west + bbox.east) / 2;
      const lat = (bbox.south + bbox.north) / 2;
      const key = tileKeyAt(lon, lat);
      calls.set(key, (calls.get(key) ?? 0) + 1);
      return emptyWorld('Test', { lon, lat });
    };
    const totalCalls = (): number => {
      let n = 0;
      for (const count of calls.values()) n += count;
      return n;
    };
    const loader = new TileWorldLoader(fake, { maxCached: 40, maxConcurrent: 2 });

    const statuses: string[] = [];
    const progress: Array<number | 'unknown'> = [];
    const needed1 = tilesForCircle(CENTER, 500);
    const first = await loader.loadAround(
      CENTER,
      500,
      (message) => statuses.push(message),
      (value) => progress.push(value),
    );
    if (totalCalls() !== needed1.length) {
      throw new Error(`tuiles : ${totalCalls()} requêtes pour ${needed1.length} carreaux au départ`);
    }
    if (!first.source.includes(needed1.length > 1 ? 'tuiles' : 'tuile')) {
      throw new Error(`tuiles : provenance sans nombre de carreaux (« ${first.source} »)`);
    }
    const numeric = progress.filter((value): value is number => typeof value === 'number');
    if (numeric.length === 0 || numeric[numeric.length - 1] !== 1) {
      throw new Error('tuiles : la progression ne se termine pas à 1');
    }
    for (let i = 1; i < numeric.length; i++) {
      if (numeric[i] < numeric[i - 1]) throw new Error('tuiles : la progression recule');
    }
    if (!statuses.some((message) => message.includes('tuile'))) {
      throw new Error('tuiles : aucun statut de chargement de tuile');
    }

    // Same place again: the cache answers, no network request.
    calls.clear();
    const before = totalCalls();
    await loader.loadAround(CENTER, 500);
    if (totalCalls() !== before) throw new Error('tuiles : les carreaux en cache sont rechargés');
    if (loader.stats().cached !== needed1.length) {
      throw new Error(`tuiles : ${loader.stats().cached} carreaux en cache au lieu de ${needed1.length}`);
    }

    // Move 2 km away: prefetch warms the new tiles, then the load is silent.
    const movedCenter = geoAt(2000, 0);
    const needed2 = tilesForCircle(movedCenter, 500);
    const fresh = needed2.filter((tile) => !needed1.some((old) => old.key === tile.key));
    if (fresh.length === 0) throw new Error('tuiles : le déplacement de test ne change aucun carreau');
    calls.clear();
    const warmed = await loader.prefetch(movedCenter, 500);
    if (warmed !== fresh.length) {
      throw new Error(`tuiles : le préchargement a chargé ${warmed} carreaux au lieu de ${fresh.length}`);
    }
    calls.clear();
    const second = await loader.loadAround(movedCenter, 500);
    if (totalCalls() !== 0) {
      throw new Error('tuiles : le chargement redemande un carreau déjà préchargé');
    }
    if (!second.source.includes('tuile')) {
      throw new Error(`tuiles : provenance du chargement en cache inattendue (« ${second.source} »)`);
    }

    // A failed tile must not drop the others; the next load retries only it.
    const attempts = new Map<string, number>();
    const neededFail = tilesForCircle(CENTER, 1500);
    if (neededFail.length < 2) {
      throw new Error('tuiles : le disque de test du cas d’échec ne couvre qu’un carreau');
    }
    const failKey = neededFail[neededFail.length - 1].key;
    let failing = true;
    const flaky: TileFetcher = async (bbox: BBox) => {
      const lon = (bbox.west + bbox.east) / 2;
      const lat = (bbox.south + bbox.north) / 2;
      const key = tileKeyAt(lon, lat);
      attempts.set(key, (attempts.get(key) ?? 0) + 1);
      if (failing && key === failKey) throw new Error('panne simulée');
      return emptyWorld('Flaky', { lon, lat });
    };
    const flakyLoader = new TileWorldLoader(flaky, { maxCached: 40, maxConcurrent: 1 });
    const partial = await flakyLoader.loadAround(CENTER, 1500);
    if (!partial.source.includes('indisponible')) {
      throw new Error(`tuiles : l'échec partiel n'est pas signalé (« ${partial.source} »)`);
    }
    failing = false;
    const complete = await flakyLoader.loadAround(CENTER, 1500);
    if (complete.source.includes('indisponible')) {
      throw new Error('tuiles : la tuile réessayée reste en échec');
    }
    for (const tile of neededFail) {
      const count = attempts.get(tile.key) ?? 0;
      const expected = tile.key === failKey ? 2 : 1;
      if (count !== expected) {
        throw new Error(
          `tuiles : carreau ${tile.key} demandé ${count} fois, attendu ${expected} (échec puis reprise)`,
        );
      }
    }

    // Least-recently-used eviction keeps the cache bounded.
    const lruCalls = new Map<string, number>();
    const lruFake: TileFetcher = async (bbox: BBox) => {
      const lon = (bbox.west + bbox.east) / 2;
      const lat = (bbox.south + bbox.north) / 2;
      const key = tileKeyAt(lon, lat);
      lruCalls.set(key, (lruCalls.get(key) ?? 0) + 1);
      return emptyWorld('LRU', { lon, lat });
    };
    const lru = new TileWorldLoader(lruFake, { maxCached: 2, maxConcurrent: 1 });
    const base = tileAt(CENTER.lon, CENTER.lat);
    const centers: GeoPoint[] = [];
    const keys: string[] = [];
    for (let i = 0; i < 3; i++) {
      const tile = tileRef(base.x + i, base.y);
      const c = {
        lon: (tile.bbox.west + tile.bbox.east) / 2,
        lat: (tile.bbox.south + tile.bbox.north) / 2,
      };
      const around = tilesForCircle(c, 30);
      if (around.length !== 1 || around[0].key !== tile.key) {
        throw new Error(`tuiles : le disque de 30 m autour de ${tile.key} touche ${around.length} carreau(x)`);
      }
      centers.push(c);
      keys.push(tile.key);
    }
    for (const c of centers) await lru.loadAround(c, 30);
    if (lru.stats().cached !== 2) {
      throw new Error(`tuiles : ${lru.stats().cached} carreaux en cache, attendu 2 après éviction`);
    }
    await lru.loadAround(centers[0], 30);
    if ((lruCalls.get(keys[0]) ?? 0) !== 2) {
      throw new Error('tuiles : le carreau le plus ancien n’a pas été évincé');
    }
    if (lru.stats().cached !== 2) {
      throw new Error('tuiles : le cache dépasse sa taille après éviction');
    }

    console.log(
      `tuiles : cache OK (${needed1.length} carreaux au départ, réutilisés sans requête, ${fresh.length} préchargés à l’avance, échec partiel repris, cache borné à 2)`,
    );
  })();
}

export async function runTileChecks(): Promise<void> {
  checkGrid();
  checkMergeAndSeam();
  await checkCacheAndPrefetch();
}
