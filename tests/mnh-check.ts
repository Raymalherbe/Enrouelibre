// Checks for the LiDAR HD height model (MNH): raw float decoding, tile
// sampling, building and tree heights, and the wall height that gives a house
// its measured height. Pure maths: no browser and no network here.

import { LocalProjection } from '../src/geo';
import {
  decodeMnh,
  MNH_HEIGHT,
  MNH_TILE_DEG,
  MNH_WIDTH,
  mnhBuildingHeight,
  mnhTileUrl,
  mnhTreeHeight,
  sampleMnhTile,
  wallHeightForTotal,
  type MnhSampler,
} from '../src/mnh';
import { roofRise } from '../src/roof';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`MNH : ${message}`);
}

export function runMnhChecks(): void {
  // --- Decoding the raw WMS-R body (float32 little endian, nodata -9999) ---
  const source = new Float32Array([0, 3.5, -0.05, -9999, 150, Number.NaN]);
  const decoded = decodeMnh(source.buffer.slice(0), 3, 2);
  check(decoded !== null, 'grille de 3 × 2 refusée');
  if (decoded) {
    check(decoded[0] === 0, 'sol à 0 m mal décodé');
    check(Math.abs(decoded[1] - 3.5) < 1e-5, 'hauteur 3,5 m mal décodée');
    check(decoded[2] === 0, 'petite valeur négative non ramenée au sol');
    check(Number.isNaN(decoded[3]), 'nodata -9999 accepté comme hauteur');
    check(Number.isNaN(decoded[4]), 'hauteur absurde 150 m acceptée');
    check(Number.isNaN(decoded[5]), 'NaN source accepté');
  }
  check(decodeMnh(new ArrayBuffer(8), 3, 2) === null, 'grille de mauvaise taille acceptée');

  // --- Tile URL: EPSG:4326 latitude-first bounding box, raw float format ---
  const ti = Math.floor(-1.53 / MNH_TILE_DEG);
  const tj = Math.floor(49.47 / MNH_TILE_DEG);
  const url = mnhTileUrl(ti, tj);
  check(url.includes('LAYERS=IGNF_LIDAR-HD_MNH_ELEVATION.ELEVATIONGRIDCOVERAGE.WGS84G'), 'couche MNH absente');
  check(url.includes('CRS=EPSG:4326'), 'CRS 4326 absent');
  check(
    url.includes('BBOX=49.47,-1.53,49.48,-1.52'),
    `emprise de dalle fausse (${url.match(/BBOX=[^&]*/)?.[0]})`,
  );
  check(url.includes(`WIDTH=${MNH_WIDTH}&HEIGHT=${MNH_HEIGHT}`), 'taille de grille fausse');
  check(url.includes('FORMAT=image%2Fx-bil%3Bbits%3D32'), 'format brut 32 bits absent');

  // --- Tile sampling: row 0 is north, column 0 west, NaN is no data ---
  const grid = new Float32Array(MNH_WIDTH * MNH_HEIGHT).fill(Number.NaN);
  const north = 49.48;
  const west = -1.53;
  // Point at lat 49.475, lon -1.525: row 186, column 128.
  const row = Math.floor(((north - 49.475) / MNH_TILE_DEG) * MNH_HEIGHT);
  const col = Math.floor(((-1.525 - west) / MNH_TILE_DEG) * MNH_WIDTH);
  grid[row * MNH_WIDTH + col] = 7.25;
  grid[0] = 2.5;
  check(Math.abs(row - 186) <= 1 && Math.abs(col - 128) <= 1, `pixel de test inattendu (${row}, ${col})`);
  check(sampleMnhTile(grid, north, west, -1.525, 49.475) === 7.25, 'hauteur du pixel lue au mauvais endroit');
  check(sampleMnhTile(grid, north, west, -1.529999, 49.479999) === 2.5, 'coin nord-ouest mal lu');
  check(sampleMnhTile(grid, north, west, -1.52, 49.47) === null, 'pixel vide non signalé');

  // An empty field answers null everywhere: callers keep their own heights.
  const empty = { sample: () => null } as MnhSampler;
  const proj = new LocalProjection(-1.52265, 49.47712);

  // --- Synthetic heights around the origin of Morville (world metres) ---
  // A 12 × 8 m house with a flat 6 m top, a 12 m tree at (20, 10), bare ground
  // elsewhere, and a 4 m shed whose footprint is narrower than the inset.
  const inHouse = (x: number, z: number): boolean => x > -6 && x < 6 && z > -4 && z < 4;
  const inTree = (x: number, z: number): boolean => Math.hypot(x - 20, z - 10) < 2.5;
  const model: MnhSampler = {
    sample: (lon, lat) => {
      const p = proj.toWorld(lon, lat);
      if (inHouse(p.x, p.z)) return 6;
      if (inTree(p.x, p.z)) return 12;
      return 0;
    },
  };
  const houseRing = [
    { x: -6, z: -4 },
    { x: 6, z: -4 },
    { x: 6, z: 4 },
    { x: -6, z: 4 },
  ];
  const house = mnhBuildingHeight(model, proj, houseRing);
  check(house !== null && Math.abs(house - 6) < 0.01, `hauteur de maison lue ${house} au lieu de 6 m`);
  check(mnhBuildingHeight(empty, proj, houseRing) === null, 'maison sans données MNH non ignorée');

  // Ground only under a footprint (no building there): no height to take.
  const lawnRing = [
    { x: 40, z: -20 },
    { x: 52, z: -20 },
    { x: 52, z: -12 },
    { x: 40, z: -12 },
  ];
  check(mnhBuildingHeight(model, proj, lawnRing) === null, 'pelouse prise pour un bâtiment');
  // A tiny shed: the 0.8 m inset leaves nothing to sample, keep OSM height.
  const shedRing = [
    { x: 30, z: 30 },
    { x: 32.4, z: 30 },
    { x: 32.4, z: 31.4 },
    { x: 30, z: 31.4 },
  ];
  check(mnhBuildingHeight(model, proj, shedRing) === null, 'remise trop étroite mesurée quand même');

  const tree = mnhTreeHeight(model, proj, 20, 10, 2);
  check(tree === 12, `arbre lu à ${tree} m au lieu de 12 m`);
  check(mnhTreeHeight(model, proj, 70, 70, 2) === null, 'sol nu pris pour un arbre');
  check(mnhTreeHeight(empty, proj, 20, 10, 2) === null, 'arbre sans données MNH non ignoré');

  // --- Wall height for a measured total height ---
  // Rectangular house 13.4 × 8.2 m (number 22 at Morville): 5.23 m at the top
  // of its hipped roof on the 0.5 m model. The wall top sits 0.5 m under the
  // lowest ground point, the roof plan adds its rise, so the ridge lands at
  // 5.23 m above ground.
  const rect = [
    { x: 0, z: 0 },
    { x: 13.4, z: 0 },
    { x: 13.4, z: 8.2 },
    { x: 0, z: 8.2 },
  ];
  const rise = roofRise(8.2);
  const wall = wallHeightForTotal(rect, 5.23, true);
  check(Math.abs(wall - (5.23 + 0.5 - rise)) < 0.01, `hauteur de mur ${wall} au lieu de ${5.23 + 0.5 - rise}`);
  check(Math.abs(wall - 0.5 + rise - 5.23) < 0.01, 'faîtage pas à la hauteur mesurée');
  // A tall block with a non-rectangular footprint gets the flat cap.
  const block = [
    { x: 0, z: 0 },
    { x: 20, z: 0 },
    { x: 20, z: 10 },
    { x: 10, z: 10 },
    { x: 10, z: 18 },
    { x: 0, z: 18 },
  ];
  check(Math.abs(wallHeightForTotal(block, 15) - 15.5) < 0.01, 'toit plat de grand bâtiment mal calé');
  // A church would keep its own height: checked through the guards in
  // details.ts; here only the pure function range is verified.
  check(wallHeightForTotal(rect, 100) <= 45, 'hauteur de mur non plafonnée');

  console.log(
    `MNH : OK (dalle ${MNH_TILE_DEG}° × ${MNH_TILE_DEG}° ${MNH_WIDTH}×${MNH_HEIGHT} px, maison 6 m, arbre 12 m, maison n° 22 : mur ${wall.toFixed(2)} m pour 5,23 m au faîtage)`,
  );
}
