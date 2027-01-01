// Headless checks for the tiled road-network loading: the tile grid must cover
// the requested disc, merged tiles must share a road once and connect across a
// tile seam, the cache must reuse tiles and prefetch the next ring, and a
// failed tile must not lose the others.

import { ElevationService } from '../src/elevation';
import { DEG, GeoPoint, LocalProjection } from '../src/geo';
import { RoadGraph } from '../src/graph';
import { LandCover, SURFACE } from '../src/landcover';
import { oldestKeys, type DemStorage, type TileStorage } from '../src/offline';
import { buildBboxQuery, type BBox, type RawWay, type WorldData } from '../src/osm';
import {
  mergeTileWorlds,
  tileAt,
  tileKeyAt,
  tileRef,
  tilesForCircle,
  TILE_ZOOM,
  TileWorldLoader,
  WorldAccumulator,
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
    furniture: [],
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

function checkAccumulationAndGraph(): Promise<void> {
  let seq = 100;
  const sharedTree = geoAt(0, 0);
  const fake: TileFetcher = async (bbox: BBox) => {
    const lon = (bbox.west + bbox.east) / 2;
    const lat = (bbox.south + bbox.north) / 2;
    const world = emptyWorld('API OSM', { lon, lat });
    // Every tile returns the same through-road and a road of its own.
    world.roads.push(way(100, [geoAt(-300, 0), geoAt(300, 0)]));
    const id = ++seq;
    world.roads.push(way(id, [geoAt(-100, 120 + id), geoAt(100, 120 + id)]));
    world.trees.push({ lon: sharedTree.lon, lat: sharedTree.lat });
    const ownTree = geoAt(120 + (id % 7), 160);
    world.trees.push(ownTree);
    world.areas.push(
      way(
        500 + id,
        [
          geoAt(-40, 80),
          geoAt(40, 80),
          geoAt(40, 160),
          geoAt(-40, 160),
          geoAt(-40, 80),
        ],
        { natural: 'wood' },
      ),
    );
    return world;
  };
  return checkAccumulationAndGraphAsync(fake);
}

async function checkAccumulationAndGraphAsync(fake: TileFetcher): Promise<void> {
  const loader = new TileWorldLoader(fake, { maxCached: 60, maxConcurrent: 4 });
  const radius = 500;
  const needed1 = tilesForCircle(CENTER, radius);
  const first = await loader.claimAround(CENTER, radius);
  if (first.fresh.length !== needed1.length) {
    throw new Error(
      `tuiles : premier chargement, ${first.fresh.length} tuiles fraîches au lieu de ${needed1.length}`,
    );
  }
  const acc = new WorldAccumulator(CENTER, radius);
  const r1 = acc.addSamples(CENTER, radius, first.samples);
  // Each tile brings one shared road, one road of its own and one wood.
  const expectedWays = needed1.length * 2 + 1;
  if (r1.addedWays !== expectedWays || acc.world.roads.length !== needed1.length + 1) {
    throw new Error(
      `tuiles : accumulation initiale ${r1.addedWays} objets / ${acc.world.roads.length} routes au lieu de ${expectedWays} / ${needed1.length + 1} (route partagée dédoublonnée)`,
    );
  }
  if (acc.world.areas.length !== needed1.length) {
    throw new Error(`tuiles : ${acc.world.areas.length} forêts au lieu de ${needed1.length}`);
  }
  if (r1.addedTrees !== needed1.length + 1) {
    throw new Error(
      `tuiles : ${r1.addedTrees} arbres ajoutés au lieu de ${needed1.length + 1} (arbre partagé dédoublonné)`,
    );
  }
  const deltaSum = r1.tiles.reduce((n, item) => n + item.delta.roads.length, 0);
  if (deltaSum !== needed1.length + 1) {
    throw new Error(`tuiles : somme des deltas de routes ${deltaSum} ≠ ${needed1.length + 1}`);
  }
  if (r1.totalTiles !== needed1.length || !acc.world.source.includes(`${needed1.length} tuiles`)) {
    throw new Error(`tuiles : provenance cumulée inattendue « ${acc.world.source} »`);
  }

  // Claiming the same place again brings no fresh tile and no new decor.
  const again = await loader.claimAround(CENTER, radius);
  if (again.fresh.length !== 0) {
    throw new Error(`tuiles : ${again.fresh.length} tuile(s) fraîche(s) au second passage`);
  }
  const r2 = acc.addSamples(CENTER, radius, again.samples);
  if (r2.addedWays !== 0 || r2.addedTrees !== 0 || r2.totalTiles !== needed1.length) {
    throw new Error('tuiles : un second passage a réajouté du décor ou recompté les tuiles');
  }

  // Move away: only the fresh tiles add content, the shared road stays once.
  const moved = geoAt(2000, 0);
  const needed2 = tilesForCircle(moved, radius);
  const freshKeys = needed2
    .filter((tile) => !needed1.some((old) => old.key === tile.key))
    .map((tile) => tile.key);
  const second = await loader.claimAround(moved, radius);
  const gotFresh = second.fresh.map((sample) => sample.tile.key).sort();
  if (gotFresh.join() !== [...freshKeys].sort().join()) {
    throw new Error('tuiles : les tuiles fraîches du déplacement ne correspondent pas au nouveau disque');
  }
  const r3 = acc.addSamples(moved, radius, second.samples);
  if (r3.addedWays !== freshKeys.length * 2 || acc.world.roads.length !== needed1.length + freshKeys.length + 1) {
    throw new Error(
      `tuiles : le déplacement a ajouté ${r3.addedWays} objets au lieu de ${freshKeys.length * 2} (la route partagée reste unique)`,
    );
  }
  const nonEmptyTiles = r3.tiles.filter((item) => item.delta.roads.length > 0).length;
  if (nonEmptyTiles !== freshKeys.length) {
    throw new Error(`tuiles : ${nonEmptyTiles} tuiles avec décor au lieu de ${freshKeys.length}`);
  }
  const totalTiles = needed1.length + freshKeys.length;
  if (r3.totalTiles !== totalTiles || !acc.world.source.includes(`${totalTiles} tuiles`)) {
    throw new Error(`tuiles : total cumulé ${r3.totalTiles} au lieu de ${totalTiles}`);
  }

  // A new ride clears the claims while keeping the cache; every tile is fresh.
  loader.resetClaims();
  const reset = await loader.claimAround(moved, radius);
  if (reset.fresh.length !== needed2.length) {
    throw new Error(
      `tuiles : après remise à zéro, ${reset.fresh.length} tuiles fraîches au lieu de ${needed2.length}`,
    );
  }
  const acc2 = new WorldAccumulator(moved, radius);
  const r4 = acc2.addSamples(moved, radius, reset.samples);
  if (r4.totalTiles !== needed2.length || r4.addedWays !== needed2.length * 2 + 1) {
    throw new Error('tuiles : une nouvelle balade ne reconstruit pas son monde depuis les tuiles');
  }

  // The graph and the land cover grow in place: holders keep the same object.
  const proj = new LocalProjection(CENTER.lon, CENTER.lat);
  const base = way(1, [geoAt(-100, 0), geoAt(0, 0), geoAt(100, 0)]);
  const branch = way(2, [geoAt(0, 0), geoAt(0, 100)]);
  const graph = RoadGraph.build([base], proj);
  const graphRef = graph;
  if (graph.edges.length !== 1) throw new Error('graphe : une route de base doit donner une arête');
  graph.rebuild([base, branch], proj);
  const rebuiltEdges = graph.edges.length as number;
  if (graph !== graphRef || rebuiltEdges !== 3) {
    throw new Error(
      `graphe : reconstruction en place attendue (3 arêtes avec le carrefour), obtenu ${rebuiltEdges}`,
    );
  }
  const area = way(
    3,
    [geoAt(-40, -40), geoAt(40, -40), geoAt(40, 40), geoAt(-40, 40), geoAt(-40, -40)],
    { natural: 'wood' },
  );
  const secondArea = way(
    4,
    [geoAt(80, 80), geoAt(160, 80), geoAt(160, 160), geoAt(80, 160), geoAt(80, 80)],
    { natural: 'wood' },
  );
  const cover = LandCover.build([area], proj);
  if (cover.areas.length !== 1) throw new Error('couvert : la forêt initiale manque');
  const added = cover.addRawAreas([secondArea], proj);
  const areaCount = cover.areas.length as number;
  if (added !== 1 || areaCount !== 2) {
    throw new Error('couvert : la forêt de la nouvelle tuile n’est pas ajoutée en place');
  }

  console.log(
    `tuiles : accumulation incrémentale OK (${needed1.length} puis +${freshKeys.length} tuiles, route et arbre partagés uniques, deltas par tuile, graphe et couvert mutés en place)`,
  );
}

class MapTileStorage implements TileStorage {
  items = new Map<string, WorldData>();

  async get(key: string): Promise<WorldData | null> {
    return this.items.get(key) ?? null;
  }

  async put(key: string, data: WorldData): Promise<void> {
    this.items.set(key, data);
  }
}

class MapDemStorage implements DemStorage {
  items = new Map<string, Float32Array>();

  async get(key: string): Promise<Float32Array | null> {
    const data = this.items.get(key);
    return data ? data.slice() : null;
  }

  async put(key: string, data: Float32Array): Promise<void> {
    this.items.set(key, data.slice());
  }
}

function tileFetcher(onCall: () => void): TileFetcher {
  let id = 1000;
  return async (bbox) => {
    onCall();
    const center = { lon: (bbox.west + bbox.east) / 2, lat: (bbox.south + bbox.north) / 2 };
    const data = emptyWorld('Test', center);
    // Every tile returns its own road through the disc centre, so merged roads
    // stay inside the disc whatever corner tile it is.
    data.roads.push(way(++id, [CENTER, { lon: CENTER.lon + 0.0005, lat: CENTER.lat }]));
    return data;
  };
}

function checkCacheEvictionOrder(): void {
  const drop = oldestKeys(['a', 'b', 'c', 'd'], [30, 10, 40, 20], 2);
  if (drop.join(',') !== 'b,d') {
    throw new Error(`cache local : ordre d’éviction faux (${drop.join(',') || 'vide'} au lieu de b,d)`);
  }
  if (oldestKeys(['a', 'b'], [1, 2], 2).length !== 0) {
    throw new Error('cache local : aucune tuile ne doit être retirée sous la limite');
  }
  console.log('cache local : éviction LRU OK (les plus anciennes tuiles sont retirées en premier)');
}

async function checkOfflineTileCache(): Promise<void> {
  const storage = new MapTileStorage();
  let calls = 0;
  const first = new TileWorldLoader(tileFetcher(() => calls++), {
    maxCached: 40,
    maxConcurrent: 2,
    storage,
  });
  const claim1 = await first.claimAround(CENTER, 300);
  if (calls === 0 || storage.items.size !== claim1.samples.length) {
    throw new Error(
      `cache local : les tuiles téléchargées doivent être enregistrées (${storage.items.size}/${claim1.samples.length})`,
    );
  }

  // Nouvelle page, même appareil : aucune requête réseau, tout vient du stockage.
  let offlineCalls = 0;
  const second = new TileWorldLoader(
    async () => {
      offlineCalls++;
      throw new Error('hors ligne');
    },
    { maxCached: 40, maxConcurrent: 2, storage },
  );
  const claim2 = await second.claimAround(CENTER, 300);
  if (offlineCalls !== 0) {
    throw new Error(`cache local : ${offlineCalls} requête(s) réseau alors que les tuiles sont enregistrées`);
  }
  if (claim2.world.roads.length !== claim1.world.roads.length) {
    throw new Error('cache local : les routes relues ne correspondent pas aux tuiles enregistrées');
  }
  if (claim2.fresh.length !== claim2.samples.length) {
    throw new Error('cache local : les tuiles relues doivent entrer dans le décor d’une nouvelle balade');
  }

  // Un stockage en panne ne doit jamais bloquer le chargement réseau.
  const broken: TileStorage = {
    get: async () => {
      throw new Error('stockage indisponible');
    },
    put: async () => {
      throw new Error('stockage indisponible');
    },
  };
  let netCalls = 0;
  const fallback = new TileWorldLoader(tileFetcher(() => netCalls++), {
    maxCached: 40,
    maxConcurrent: 2,
    storage: broken,
  });
  const claim3 = await fallback.claimAround(CENTER, 300);
  if (netCalls === 0 || claim3.samples.length === 0 || claim3.world.roads.length === 0) {
    throw new Error('cache local : un stockage en panne doit laisser le réseau charger les tuiles');
  }

  console.log(
    `tuiles : cache local OK (${storage.items.size} tuiles gardées, 2e chargement hors ligne sans réseau, stockage en panne contourné)`,
  );
}

class FakeElevation extends ElevationService {
  downloads = 0;

  constructor(
    store: DemStorage | null,
    private readonly height = 420,
  ) {
    super(15, store);
  }

  protected override async downloadTile(): Promise<Float32Array> {
    this.downloads++;
    return new Float32Array(256 * 256).fill(this.height);
  }
}

async function checkOfflineElevationCache(): Promise<void> {
  const tile = tileAt(CENTER.lon, CENTER.lat, 15);
  const middle = {
    lon: (tile.bbox.west + tile.bbox.east) / 2,
    lat: (tile.bbox.south + tile.bbox.north) / 2,
  };
  const store = new MapDemStorage();
  const cold = new FakeElevation(store, 420);
  await cold.loadArea(middle.lon, middle.lat, 0, undefined, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  if (cold.downloads !== 1 || store.items.size !== 1) {
    throw new Error(
      `relief : la tuile téléchargée doit être enregistrée (${cold.downloads} téléchargement(s), ${store.items.size} enregistrée(s))`,
    );
  }
  if (!cold.hasTile(middle.lon, middle.lat) || Math.abs((cold.sample(middle.lon, middle.lat) ?? -1) - 420) > 0.01) {
    throw new Error('relief : la tuile téléchargée doit être lisible');
  }

  // Nouvelle page, même appareil : le relief vient du stockage, sans réseau.
  const warm = new FakeElevation(store, 999);
  await warm.loadArea(middle.lon, middle.lat, 0, undefined, 0);
  if (warm.downloads !== 0) {
    throw new Error(`relief : ${warm.downloads} téléchargement(s) alors que la tuile est enregistrée`);
  }
  const height = warm.sample(middle.lon, middle.lat);
  if (height === null || Math.abs(height - 420) > 0.01) {
    throw new Error(`relief : hauteur relue ${height} au lieu de 420`);
  }

  // Sans cache ou avec un stockage en panne, le téléchargement reste la voie normale.
  const plain = new FakeElevation(null, 300);
  await plain.loadArea(middle.lon, middle.lat, 0, undefined, 0);
  if (plain.downloads !== 1 || Math.abs((plain.sample(middle.lon, middle.lat) ?? -1) - 300) > 0.01) {
    throw new Error('relief : sans cache, la tuile doit venir du téléchargement');
  }
  const broken: DemStorage = {
    get: async () => {
      throw new Error('stockage indisponible');
    },
    put: async () => {
      throw new Error('stockage indisponible');
    },
  };
  const fallback = new FakeElevation(broken, 350);
  await fallback.loadArea(middle.lon, middle.lat, 0, undefined, 0);
  if (fallback.downloads !== 1 || Math.abs((fallback.sample(middle.lon, middle.lat) ?? -1) - 350) > 0.01) {
    throw new Error('relief : un stockage en panne doit laisser le réseau fournir la tuile');
  }

  console.log(
    'relief : cache local OK (1 tuile enregistrée puis relue hors ligne sans téléchargement, stockage en panne contourné)',
  );
}

/**
 * A long ride must not keep the roads and decor of the whole trace: once the
 * rider has left the start far behind, pruning drops them and releases their
 * tiles, so coming back claims and adds them again without doubling anything.
 */
async function checkPruneOldGround(): Promise<void> {
  const nearTile = tileAt(CENTER.lon, CENTER.lat);
  const farPoint = geoAt(8000, 0);
  const farTile = tileAt(farPoint.lon, farPoint.lat);
  if (nearTile.key === farTile.key) throw new Error('élagage : les deux lieux doivent être dans deux tuiles');
  const nearRoad = way(1, [geoAt(-50, 0), geoAt(50, 0)]);
  const nearTree = geoAt(20, 20);
  const farRoad = way(2, [geoAt(7950, 0), geoAt(8050, 0)]);
  const farTree = geoAt(8000, 10);
  // A road spanning both places: it still reaches the rider, so it stays whole.
  const longRoad = way(3, [geoAt(-50, 30), geoAt(8050, 30)]);
  const nearData = emptyWorld('Test', CENTER);
  nearData.roads = [nearRoad, longRoad];
  nearData.trees = [nearTree];
  const farData = emptyWorld('Test', farPoint);
  farData.roads = [farRoad];
  farData.trees = [farTree];

  const acc = new WorldAccumulator(CENTER, 1000);
  acc.addSamples(CENTER, 1000, [
    { tile: nearTile, data: nearData },
    { tile: farTile, data: farData },
  ]);
  const initialRoads = acc.world.roads.length;
  const initialTrees = acc.world.trees.length;
  if (initialRoads !== 3 || initialTrees !== 2) {
    throw new Error('élagage : le monde initial doit contenir 3 routes et 2 arbres');
  }

  // The rider is now 8 km east: the start is far behind and leaves the world.
  const keep = 1500;
  const pruned = acc.prune(farPoint, keep);
  if (pruned.droppedWays !== 1 || pruned.droppedTrees !== 1) {
    throw new Error(
      `élagage : ${pruned.droppedWays} route(s) et ${pruned.droppedTrees} arbre(s) retirés au lieu de 1 et 1`,
    );
  }
  const keptIds = acc.world.roads.map((item) => item.id).sort();
  if (keptIds.join() !== '2,3') {
    throw new Error(`élagage : routes gardées ${keptIds.join()} au lieu de 2,3 (la longue route reste entière)`);
  }
  const remainingTrees = acc.world.trees.length;
  if (remainingTrees !== 1 || acc.world.trees[0].lat !== farTree.lat) {
    throw new Error('élagage : seul l’arbre proche du coureur doit rester');
  }
  if (!pruned.released.includes(nearTile.key) || pruned.released.includes(farTile.key)) {
    throw new Error(
      `élagage : tuiles relâchées ${pruned.released.join() || 'aucune'} (la tuile de départ doit l’être, pas celle du coureur)`,
    );
  }

  // Back at the start: the same tiles come again and add only what left.
  const back = acc.prune(CENTER, keep);
  if (!back.released.includes(farTile.key)) throw new Error('élagage : retour au départ, la tuile lointaine doit être relâchée');
  const again = acc.addSamples(CENTER, 1000, [
    { tile: nearTile, data: nearData },
    { tile: farTile, data: farData },
  ]);
  if (again.addedWays !== 2 || again.addedTrees !== 2) {
    throw new Error(
      `élagage : au retour, ${again.addedWays} route(s) et ${again.addedTrees} arbre(s) ajoutés au lieu de 2 et 2 (la route longue n’est pas doublée)`,
    );
  }
  const backRoads = acc.world.roads.length;
  const backTrees = acc.world.trees.length;
  if (backRoads !== 3 || backTrees !== 2) {
    throw new Error('élagage : au retour, le monde doit retrouver ses 3 routes et 2 arbres sans doublon');
  }

  // The loader releases the tiles with the ground, so a return claims them again.
  const loader = new TileWorldLoader(tileFetcher(() => {}), { maxCached: 40, maxConcurrent: 2, storage: null });
  const radius = 400;
  const claimed = await loader.claimAround(CENTER, radius);
  const keys = claimed.samples.map((sample) => sample.tile.key);
  loader.release(keys);
  const reclaimed = await loader.claimAround(CENTER, radius);
  if (reclaimed.fresh.length !== keys.length) {
    throw new Error(
      `élagage : ${reclaimed.fresh.length} tuile(s) fraîches après libération au lieu de ${keys.length}`,
    );
  }

  // The land cover drops the woods far behind and keeps those around the rider.
  const proj = new LocalProjection(CENTER.lon, CENTER.lat);
  const nearWood = way(
    10,
    [geoAt(-60, -60), geoAt(60, -60), geoAt(60, 60), geoAt(-60, 60), geoAt(-60, -60)],
    { natural: 'wood' },
  );
  const farWood = way(
    11,
    [geoAt(7940, -60), geoAt(8060, -60), geoAt(8060, 60), geoAt(7940, 60), geoAt(7940, -60)],
    { natural: 'wood' },
  );
  const cover = LandCover.build([nearWood, farWood], proj);
  if (cover.at(0, 0) !== SURFACE.Forest || cover.at(8000, 0) !== SURFACE.Forest) {
    throw new Error('élagage : le couvert doit connaître les deux forêts avant le nettoyage');
  }
  const dropped = cover.retain(0, 0, 2000);
  if (dropped !== 1 || cover.areas.length !== 1) {
    throw new Error(`élagage : ${dropped} forêt(s) retirée(s) au lieu de 1`);
  }
  if (cover.at(0, 0) !== SURFACE.Forest || cover.at(8000, 0) !== -1) {
    throw new Error('élagage : la forêt proche doit rester et la lointaine disparaître');
  }

  console.log(
    'élagage : vieux sol retiré OK (routes, arbres et tuiles relâchées, retour sans doublon, forêts lointaines retirées)',
  );
}

export async function runTileChecks(): Promise<void> {
  checkGrid();
  checkMergeAndSeam();
  await checkCacheAndPrefetch();
  await checkAccumulationAndGraph();
  checkCacheEvictionOrder();
  await checkOfflineTileCache();
  await checkOfflineElevationCache();
  await checkPruneOldGround();
}
