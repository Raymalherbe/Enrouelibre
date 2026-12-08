// Procedural detail layer built from real OSM data: houses with façades,
// windows, doors and pitched roofs, trees / forests, water bodies and rivers.
// Details are bucketed into cells and streamed in/out with distance.

import * as THREE from 'three';
import {
  BarrierStyle,
  barrierStyleOf,
  buildRoadIndex,
  clampToRoadside,
  cutAtRoadCrossings,
  JunctionDisc,
  RoadIndex,
  treeOverRoad,
  varyHedgeStyle,
  wallGeometry,
} from './barriers';
import { QualityPreset } from './config';
import { ROAD_EDGE } from './graph';
import { HeightField } from './height';
import { isOutbuilding, WindowPane, windowPlan } from './facade';
import { AreaPoly, LandCover, SURFACE } from './landcover';
import { LocalProjection, WorldPoint } from './geo';
import { buildHedgeDetail, HedgePiece, LeafClump } from './hedgedetail';
import { RawWay, WorldData } from './osm';
import { resamplePolyline } from './polyline';
import { BuildingBox, cameraPoint, CAMERA_MARGIN, Point3 } from './occluders';

const CELL = 300;
/** Detail cells built per frame, so a region change never stalls the ride. */
const CELLS_PER_FRAME = 4;
/** Length of a barrier piece attached to one detail cell, in metres. */
const BARRIER_CHUNK = 72;

/**
 * Five faceted greens, from deep shade to sunlit leaf. The clumps take the
 * darker tones at the foot of the hedge and the lighter ones on the crown, so
 * the volume reads as a mass lit from above instead of a flat wall.
 */
const HEDGE_TONES: RGB[] = [
  [0.11, 0.2, 0.09],
  [0.16, 0.29, 0.11],
  [0.22, 0.38, 0.14],
  [0.29, 0.46, 0.18],
  [0.36, 0.53, 0.22],
];

interface BuildingItem {
  ring: WorldPoint[];
  height: number;
  wall: [number, number, number];
  roof: [number, number, number];
  /** OSM `building` value: sheds and garages keep blank walls. */
  kind: string;
  /** Stable seed for the chimney and the tone of the door. */
  seed: number;
}

interface TreeItem {
  x: number;
  z: number;
  scale: number;
  conifer: boolean;
  /** Planted by the photo hedge layer, removed with it. */
  photo?: boolean;
  /** A hedgerow tree: a clear trunk and a crown lifted above the lane. */
  hedgerow?: boolean;
}

interface BarrierItem {
  pts: WorldPoint[];
  style: BarrierStyle;
  /** Added from the orthophoto rather than from OSM; removable as a layer. */
  photo?: boolean;
}

interface CellData {
  buildings: BuildingItem[];
  trees: TreeItem[];
  waters: AreaPoly[];
  rivers: WorldPoint[][];
  barriers: BarrierItem[];
}

interface Cell {
  group: THREE.Group;
  geometries: THREE.BufferGeometry[];
}

type RGB = [number, number, number];

/** Tiny triangle accumulator with per-vertex colour and a wall/roof flag. */
class Builder {
  pos: number[] = [];
  nor: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  wall: number[] = [];

  tri(
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    uvs: [number, number][],
    color: RGB,
    wallFlag: number,
    upFacing = false,
  ): void {
    let n = normalOf(a, b, c);
    if (upFacing && n.y < 0) {
      const t = b;
      b = c;
      c = t;
      n = normalOf(a, b, c);
      const u = uvs[1];
      uvs[1] = uvs[2];
      uvs[2] = u;
    }
    for (const [v, uv] of [
      [a, uvs[0]],
      [b, uvs[1]],
      [c, uvs[2]],
    ] as [THREE.Vector3, [number, number]][]) {
      this.pos.push(v.x, v.y, v.z);
      this.nor.push(n.x, n.y, n.z);
      this.uv.push(uv[0], uv[1]);
      this.col.push(color[0], color[1], color[2]);
      this.wall.push(wallFlag);
    }
  }

  quad(
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    d: THREE.Vector3,
    uvs: [number, number][],
    color: RGB,
    wallFlag: number,
    upFacing = false,
  ): void {
    this.tri(a, b, c, [uvs[0], uvs[1], uvs[2]], color, wallFlag, upFacing);
    this.tri(a, c, d, [uvs[0], uvs[2], uvs[3]], color, wallFlag, upFacing);
  }

  bounds(): { minY: number; maxY: number } {
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 1; i < this.pos.length; i += 3) {
      minY = Math.min(minY, this.pos[i]);
      maxY = Math.max(maxY, this.pos[i]);
    }
    return { minY, maxY };
  }

  toGeometry(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geometry.setAttribute('aWall', new THREE.Float32BufferAttribute(this.wall, 1));
    geometry.computeBoundingSphere();
    return geometry;
  }
}

function normalOf(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): THREE.Vector3 {
  const ab = new THREE.Vector3().subVectors(b, a);
  const ac = new THREE.Vector3().subVectors(c, a);
  return new THREE.Vector3().crossVectors(ab, ac).normalize();
}

function hash(x: number, z: number, seed = 0): number {
  const s = Math.sin(x * 12.9898 + z * 78.233 + seed * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

const WALL_COLORS: RGB[] = [
  [0.93, 0.9, 0.84],
  [0.86, 0.79, 0.68],
  [0.8, 0.72, 0.62],
  [0.9, 0.86, 0.78],
  [0.76, 0.72, 0.7],
  [0.82, 0.74, 0.72],
];

const ROOF_COLORS: RGB[] = [
  [0.42, 0.24, 0.2],
  [0.32, 0.26, 0.26],
  [0.5, 0.32, 0.24],
  [0.28, 0.3, 0.33],
  [0.45, 0.36, 0.3],
];

/** Pale surrounds and sills, and the glass itself, for every window. */
const TRIM: RGB = [0.95, 0.93, 0.87];
const STONE: RGB = [0.8, 0.78, 0.72];
const GLASS: RGB = [0.14, 0.18, 0.22];

/**
 * Plaster walls and glass panes. The `aWall` attribute is 2 on the panes, so
 * they take a low roughness in the shader and catch the sky without a second
 * material for the whole detail layer.
 */
function createBuildingMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.02,
  });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aWall;\nvarying float vWall;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWall = aWall;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vWall;')
      .replace(
        '#include <roughnessmap_fragment>',
        '#include <roughnessmap_fragment>\nif (vWall > 1.5) roughnessFactor = 0.18;',
      )
      .replace(
        '#include <metalnessmap_fragment>',
        '#include <metalnessmap_fragment>\nif (vWall > 1.5) metalnessFactor = 0.12;',
      );
  };
  material.customProgramCacheKey = () => 'facade-glass-v1';
  material.side = THREE.FrontSide;
  return material;
}

export class DetailLayer {
  readonly group = new THREE.Group();
  private cells = new Map<string, Cell>();
  private building = new Set<string>();
  /** Cells to build, a few per frame: see CELLS_PER_FRAME. */
  private pending: string[] = [];
  private queued = new Set<string>();
  private data = new Map<string, CellData>();
  /** Building volumes of the streamed cells, for the camera collision. */
  private boxesByCell = new Map<string, BuildingBox[]>();
  private boxCache: BuildingBox[] | null = null;
  private quality: QualityPreset;
  private roads: RawWay[] = [];
  /** Painted aprons of the crossings, to keep details off them too. */
  private junctions: JunctionDisc[] = [];
  /** Carriageway axes, so a door faces the lane rather than the back garden. */
  private roadIndex: RoadIndex | null = null;
  private proj: LocalProjection | null = null;
  /** Cells that received at least one hedge read from the orthophoto. */
  private photoCells = new Set<string>();

  private buildingMaterial = createBuildingMaterial();
  private barrierMaterial = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.95,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });
  /**
   * Leaf tufts and woody stems, only around the rider (see hedgeLod). The
   * tufts are thin leaf blades, so the material renders both faces and takes
   * the per-leaf tint baked into the geometry.
   */
  private hedgeLeafMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.94,
    metalness: 0,
    vertexColors: true,
    side: THREE.DoubleSide,
  });
  private stemMaterial = new THREE.MeshStandardMaterial({
    color: 0x5f4735,
    roughness: 1,
    flatShading: true,
  });
  private stemGeometry = new THREE.CylinderGeometry(0.55, 1, 1, 4).translate(0, 0.5, 0);
  private hedgeDetailGroup: THREE.Group | null = null;
  private hedgeDetailX = Number.POSITIVE_INFINITY;
  private hedgeDetailZ = Number.POSITIVE_INFINITY;
  private hedgeDetailDirty = true;
  private waterMaterial = new THREE.MeshStandardMaterial({
    color: 0x2d5f76,
    roughness: 0.12,
    metalness: 0.45,
    transparent: true,
    opacity: 0.86,
  });
  private trunkGeometry = new THREE.CylinderGeometry(0.11, 0.19, 1.7, 5).translate(0, 0.85, 0);
  private leafGeometry = new THREE.IcosahedronGeometry(1, 0);
  /**
   * Three tufts of small leaves, so a hedge does not repeat one sprig, plus a
   * leaf spray for the tips of the untrimmed hedges' shoots (variant 3).
   */
  private clumpGeometries = [
    ...[1, 2, 3].map((seed) => leafClumpGeometry(seed)),
    leafSprayGeometry(41),
  ];
  /** Branches and leaf tufts for the hedgerow tree crowns. */
  private hedgeCrown = hedgeCrownGeometry(37);
  private coniferGeometry = new THREE.ConeGeometry(1, 3, 6).translate(0, 1.5, 0);
  private trunkMaterial = new THREE.MeshStandardMaterial({ color: 0x4a3628, roughness: 1 });
  private leafMaterial = new THREE.MeshStandardMaterial({ color: 0x2f4a24, roughness: 0.95 });
  private coniferMaterial = new THREE.MeshStandardMaterial({ color: 0x243c22, roughness: 0.95 });
  /** Hedgerow crowns: bark and leaf colours are baked into the geometry. */
  private hedgeTreeMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.95,
    vertexColors: true,
    side: THREE.DoubleSide,
    emissive: 0x0d1408,
    emissiveIntensity: 0.7,
  });

  constructor(
    private hf: HeightField,
    private land: LandCover,
    quality: QualityPreset,
  ) {
    this.quality = quality;
    this.group.name = 'details';
  }

  setQuality(quality: QualityPreset): void {
    this.quality = quality;
    // The foliage radius and density change with the preset: rebuild it.
    this.hedgeDetailDirty = true;
  }

  /**
   * Autumn leaves and snow on the trees. The materials are shared by every
   * tree, so the whole layer changes colour without rebuilding a cell.
   */
  setSeason(leaf: number, snow: number): void {
    const autumn = new THREE.Color(0xb0662a);
    const snowy = new THREE.Color(0x8f9ea6);
    this.leafMaterial.color.set(0x2f4a24).lerp(autumn, Math.min(1, leaf));
    this.hedgeTreeMaterial.color.set(0xffffff).lerp(autumn, Math.min(0.6, leaf));
    this.coniferMaterial.color.set(0x243c22).lerp(snowy, Math.min(1, snow * 0.45));
  }

  /**
   * Bucket all OSM details into cells once, at load time.
   *
   * `breathe` is awaited between the sections and every few hundred items, so
   * a region rebuild never blocks the ride for a noticeable stretch.
   */
  async prepare(
    world: WorldData,
    proj: LocalProjection,
    breathe?: () => Promise<void>,
    junctions: JunctionDisc[] = [],
  ): Promise<void> {
    this.junctions = junctions;
    this.data.clear();
    this.boxesByCell.clear();
    this.boxCache = null;
    this.clearHedgeDetail();
    this.hedgeDetailDirty = true;

    const cellOf = (x: number, z: number) => `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
    const ensure = (key: string): CellData => {
      let d = this.data.get(key);
      if (!d) {
        d = { buildings: [], trees: [], waters: [], rivers: [], barriers: [] };
        this.data.set(key, d);
      }
      return d;
    };

    // One road index for the whole load: buildings, hedges and trees all have
    // to clear the blacktop, and rebuilding it per section is wasted work.
    const roads = buildRoadIndex(world.roads, proj, junctions);
    this.roadIndex = roads;

    // --- Buildings -------------------------------------------------------
    let built = 0;
    for (const way of world.buildings) {
      if (breathe && ++built % 150 === 0) await breathe();
      const ring = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      if (ring.length < 4) continue;
      if (isClosed(ring)) ring.pop();
      if (ring.length < 3) continue;

      // A façade mapped onto the blacktop (narrow old street, or a building
      // drawn over the axis) would stand in the lane: push its corners back to
      // the kerb, and drop the footprint when it still spans the road.
      const safe = clampToRoadside(ring, roads, 0.1);

      let cx = 0;
      let cz = 0;
      for (const p of safe) {
        cx += p.x;
        cz += p.z;
      }
      cx /= safe.length;
      cz /= safe.length;
      const road = roads.nearest(cx, cz);
      if (road && road.dist < road.half + ROAD_EDGE) continue;

      const seed = hash(Math.round(cx), Math.round(cz), way.id);
      const levels = Number.parseFloat(way.tags['building:levels'] ?? '');
      const taggedHeight = Number.parseFloat(way.tags.height ?? '');
      // Untagged village houses are a two-storey cottage, not a nine-metre
      // block: the old 6–10 m range stacked three window rows on every façade.
      let height = Number.isFinite(taggedHeight) ? taggedHeight : Number.isFinite(levels) ? levels * 3.2 : 5.2 + seed * 1.6;
      height = Math.max(3, Math.min(45, height));

      const wall = WALL_COLORS[Math.floor(seed * WALL_COLORS.length) % WALL_COLORS.length];
      const roof = ROOF_COLORS[Math.floor(hash(cx, cz, 7) * ROOF_COLORS.length) % ROOF_COLORS.length];

      ensure(cellOf(cx, cz)).buildings.push({
        ring: safe,
        height,
        wall: [wall[0] * (0.95 + seed * 0.1), wall[1] * (0.95 + seed * 0.1), wall[2] * (0.95 + seed * 0.1)],
        roof,
        kind: (way.tags.building ?? way.tags['building:part'] ?? '').toLowerCase(),
        seed,
      });
    }
    if (breathe) await breathe();

    // --- Water areas -----------------------------------------------------
    for (const area of this.land.waterAreas()) {
      const cx = (area.bbox[0] + area.bbox[2]) / 2;
      const cz = (area.bbox[1] + area.bbox[3]) / 2;
      ensure(cellOf(cx, cz)).waters.push(area);
    }

    // --- Rivers / streams ------------------------------------------------
    for (const way of world.waterways) {
      if (way.tags.waterway === 'riverbank') continue;
      const pts = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      if (pts.length < 2) continue;
      const mid = pts[Math.floor(pts.length / 2)];
      ensure(cellOf(mid.x, mid.z)).rivers.push(pts);
    }

    // --- Walls, hedges and fences ------------------------------------------
    this.roads = world.roads;
    this.proj = proj;
    this.photoCells.clear();
    this.bucketBarriers(world.barriers ?? [], proj, false, roads);
    if (breathe) await breathe();

    // --- Trees: OSM nodes + procedural forests ---------------------------
    let planted = 0;
    for (const tree of world.trees) {
      if (breathe && ++planted % 400 === 0) await breathe();
      const p = proj.toWorld(tree.lon, tree.lat);
      const seed = hash(p.x, p.z, 3);
      const scale = 0.8 + seed * 0.7;
      if (treeOverRoad(roads, p.x, p.z, scale)) continue;
      ensure(cellOf(p.x, p.z)).trees.push({
        x: p.x,
        z: p.z,
        scale,
        conifer: seed > 0.55,
      });
    }

    const forestAreas = [
      ...this.land.withSurface(SURFACE.Forest),
      ...this.land.withSurface(SURFACE.Grass).slice(0, 60),
    ];
    let budget = 26000;
    let wooded = 0;
    for (const area of forestAreas) {
      if (breathe && ++wooded % 10 === 0) await breathe();
      const step = 9 / Math.max(0.35, this.quality.treeDensity);
      const [minX, minZ, maxX, maxZ] = area.bbox;
      let row = 0;
      for (let z = minZ; z < maxZ; z += step) {
        // A single large wood can hold thousands of trees: the rows are spread
        // too, otherwise one area still blocked the main thread by itself.
        if (breathe && ++row % 25 === 0) await breathe();
        for (let x = minX; x < maxX; x += step) {
          if (budget <= 0) break;
          const jx = x + hash(x, z, 11) * step;
          const jz = z + hash(x, z, 17) * step;
          const seed = hash(Math.round(jx), Math.round(jz), 23);
          // Thin out grass so only woods read as dense forest.
          const chance = area.surface === SURFACE.Forest ? 0.72 : 0.08;
          if (seed > chance) continue;
          if (!insideRing(jx, jz, area.ring)) continue;
          const scale = 0.75 + seed * 0.9;
          // A forest edge stops at the kerb: no crown over the lane.
          if (treeOverRoad(roads, jx, jz, scale)) continue;
          const cell = ensure(cellOf(jx, jz));
          cell.trees.push({
            x: jx,
            z: jz,
            scale,
            conifer: hash(jx, jz, 29) > 0.45,
          });
          budget--;
        }
      }
    }
  }

  private cellData(key: string): CellData {
    let data = this.data.get(key);
    if (!data) {
      data = { buildings: [], trees: [], waters: [], rivers: [], barriers: [] };
      this.data.set(key, data);
    }
    return data;
  }

  /**
   * Bucket barrier ways into detail cells. The road index keeps them off the
   * carriageway: an OSM barrier mapped on the road axis (or a hedge drawn into
   * the lane) is pushed to the kerb. Long ways are split so each piece streams
   * with its own cell. Returns the cells that received at least one piece.
   */
  private bucketBarriers(
    ways: RawWay[],
    proj: LocalProjection,
    photo: boolean,
    roads = buildRoadIndex(this.roads, proj, this.junctions),
  ): Set<string> {
    const touched = new Set<string>();
    if (ways.length === 0) return touched;

    for (const way of ways) {
      const base = barrierStyleOf(way.tags);
      if (!base) continue;
      if (way.coords.length < 2) continue;
      const raw = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      // Hedgerows are not all one size: a young low hedge runs into an old
      // two-metre bramble. A surveyed height tag wins; the photo layer's 1.8 m
      // is only a nominal default.
      const surveyed =
        Number.isFinite(Number.parseFloat(way.tags.height ?? '')) &&
        way.tags.bocage !== 'photo';
      const style = surveyed ? base : varyHedgeStyle(base, raw[0].x, raw[0].z);
      const line = clampToRoadside(resamplePolyline(raw, 3), roads);
      if (line.length < 2) continue;

      // A hedge that crosses the road is cut at the kerbs: one run per side.
      for (const piece of cutAtRoadCrossings(line, roads)) {
        let start = 0;
        let run = 0;
        for (let i = 1; i < piece.length; i++) {
          run += Math.hypot(piece[i].x - piece[i - 1].x, piece[i].z - piece[i - 1].z);
          const last = i === piece.length - 1;
          if (run < BARRIER_CHUNK && !last) continue;
          const chunk = piece.slice(start, i + 1);
          if (chunk.length >= 2) {
            const mid = chunk[Math.floor(chunk.length / 2)];
            const key = `${Math.floor(mid.x / CELL)},${Math.floor(mid.z / CELL)}`;
            const data = this.cellData(key);
            // A re-scan covers part of the previous one: do not double a hedge
            // that is already there.
            const duplicate =
              photo &&
              data.barriers.some((item) => {
                if (!item.photo) return false;
                const other = item.pts[Math.floor(item.pts.length / 2)];
                return Math.hypot(other.x - mid.x, other.z - mid.z) < 3;
              });
            if (!duplicate) {
              const item: BarrierItem = { pts: chunk, style };
              if (photo) item.photo = true;
              data.barriers.push(item);
              touched.add(key);
              this.plantHedgeTrees(data, chunk, photo, touched, roads);
            }
          }
          start = i;
          run = 0;
        }
      }
    }
    return touched;
  }

  /**
   * Occasionally a tree rises out of a hedge: the bocage is not a clipped box,
   * it is a line of shrubs with oaks and ashes in it. The trunk stands in the
   * hedge line and the crown is lifted (see `addTrees`), so a tree beside the
   * lane overhangs it high above the rider instead of blocking the view.
   */
  private plantHedgeTrees(
    data: CellData,
    chunk: WorldPoint[],
    photo: boolean,
    touched: Set<string>,
    roads: ReturnType<typeof buildRoadIndex>,
  ): void {
    if (chunk.length < 2) return;
    let run = 0;
    for (let i = 1; i < chunk.length; i++) {
      const a = chunk[i - 1];
      const b = chunk[i];
      run += Math.hypot(b.x - a.x, b.z - a.z);
      if (run < 60) continue;
      run = 0;
      // Not every stretch grows one: a hedge is mostly shrubs.
      if (hash(b.x, b.z, 61) > 0.62) continue;
      // Stand the trunk on the field side of the hedge, never in the lane.
      let x = b.x;
      let z = b.z;
      const road = roads.nearest(x, z);
      if (road && road.dist < 12) {
        const dx = x - road.x;
        const dz = z - road.z;
        const len = Math.hypot(dx, dz) || 1;
        x += (dx / len) * 0.8;
        z += (dz / len) * 0.8;
      }
      const key = `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
      const item: TreeItem = {
        x,
        z,
        scale: 1.5 + hash(b.x, b.z, 67) * 0.6,
        conifer: false,
        hedgerow: true,
      };
      if (photo) item.photo = true;
      this.cellData(key).trees.push(item);
      // The tree may land in the next cell: rebuild that one too.
      touched.add(key);
    }
  }

  /**
   * Add hedges read from the IGN orthophoto. Cells already on screen are
   * dropped so `update` rebuilds them with the new volumes.
   */
  addPhotoBarriers(ways: RawWay[], proj: LocalProjection | null = this.proj): number {
    if (!proj || ways.length === 0) return 0;
    const touched = this.bucketBarriers(ways, proj, true);
    for (const key of touched) {
      this.photoCells.add(key);
      const cell = this.cells.get(key);
      if (cell) this.removeCell(key, cell);
    }
    this.hedgeDetailDirty = true;
    return touched.size;
  }

  /** Remove every photo hedge; the OSM barriers stay exactly as they were. */
  clearPhotoBarriers(): void {
    if (this.photoCells.size === 0) return;
    for (const key of this.photoCells) {
      const data = this.data.get(key);
      if (!data) continue;
      data.barriers = data.barriers.filter((item) => !item.photo);
      data.trees = data.trees.filter((item) => !item.photo);
      const cell = this.cells.get(key);
      if (cell) this.removeCell(key, cell);
    }
    this.photoCells.clear();
    this.hedgeDetailDirty = true;
  }

  update(px: number, pz: number): void {
    const radius = this.quality.detailRadius;
    const cells = Math.ceil(radius / CELL);
    const cx0 = Math.floor(px / CELL);
    const cz0 = Math.floor(pz / CELL);
    const needed = new Set<string>();

    for (let dz = -cells; dz <= cells; dz++) {
      for (let dx = -cells; dx <= cells; dx++) {
        if (Math.hypot(dx * CELL, dz * CELL) > radius + CELL * 0.7) continue;
        const key = `${cx0 + dx},${cz0 + dz}`;
        if (!this.data.has(key)) continue;
        needed.add(key);
        if (!this.cells.has(key) && !this.building.has(key) && !this.queued.has(key)) {
          this.queued.add(key);
          this.pending.push(key);
        }
      }
    }

    for (const [key, cell] of this.cells) {
      if (needed.has(key)) continue;
      this.removeCell(key, cell);
    }

    // A few cells per frame. Every cell of the new region used to be built in
    // the same frame after a swap, freezing the image; they now stream in over
    // the next frames.
    let started = 0;
    while (this.pending.length > 0 && started < CELLS_PER_FRAME) {
      const key = this.pending.shift()!;
      this.queued.delete(key);
      if (this.cells.has(key) || this.building.has(key) || !needed.has(key)) continue;
      this.building.add(key);
      started++;
      void this.buildCell(key);
    }

    this.updateHedgeDetail(px, pz);
  }

  /**
   * Foliage LOD: leaf clumps and stems are only built within a radius around
   * the rider, with a density and a budget per quality preset. The prismatic
   * hedge volumes stay in the streamed cells and carry the view beyond.
   */
  private hedgeLod(): { radius: number; spacing: number; maxClumps: number } {
    if (this.quality.id === 'low') return { radius: 250, spacing: 1.5, maxClumps: 12000 };
    if (this.quality.id === 'medium') return { radius: 330, spacing: 1.05, maxClumps: 18000 };
    return { radius: 420, spacing: 0.8, maxClumps: 26000 };
  }

  private updateHedgeDetail(px: number, pz: number): void {
    const lod = this.hedgeLod();
    const move = lod.radius * 0.4;
    if (
      !this.hedgeDetailDirty &&
      Math.hypot(px - this.hedgeDetailX, pz - this.hedgeDetailZ) < move
    ) {
      return;
    }
    this.hedgeDetailDirty = false;
    this.hedgeDetailX = px;
    this.hedgeDetailZ = pz;
    this.clearHedgeDetail();

    const pieces: HedgePiece[] = [];
    for (const data of this.data.values()) {
      for (const item of data.barriers) {
        if (item.style.kind !== 'hedge') continue;
        const mid = item.pts[Math.floor(item.pts.length / 2)];
        if (Math.hypot(mid.x - px, mid.z - pz) > lod.radius + BARRIER_CHUNK) continue;
        pieces.push(item);
      }
    }
    if (pieces.length === 0) return;

    const detail = buildHedgeDetail(
      pieces,
      { x: px, z: pz },
      lod.radius,
      lod.spacing,
      (x, z) => this.hf.groundAt(x, z),
      lod.maxClumps,
      Math.round(lod.maxClumps / 3),
    );
    if (detail.clumps.length === 0 && detail.stems.length === 0) return;

    const group = new THREE.Group();
    group.name = 'hedge-detail';

    if (detail.clumps.length > 0) {
      const groups: LeafClump[][] = this.clumpGeometries.map(() => []);
      for (const clump of detail.clumps) {
        groups[clump.variant % groups.length].push(clump);
      }
      const matrix = new THREE.Matrix4();
      const quaternion = new THREE.Quaternion();
      const position = new THREE.Vector3();
      const scale = new THREE.Vector3();
      const colour = new THREE.Color();
      groups.forEach((items, variant) => {
        if (items.length === 0) return;
        const clumps = new THREE.InstancedMesh(
          this.clumpGeometries[variant],
          this.hedgeLeafMaterial,
          items.length,
        );
        items.forEach((clump, index) => {
          position.set(clump.x, clump.y, clump.z);
          quaternion.setFromEuler(
            new THREE.Euler(clump.tiltX, clump.yaw, clump.tiltZ, 'YXZ'),
          );
          scale.set(clump.sx, clump.sy, clump.sz);
          matrix.compose(position, quaternion, scale);
          clumps.setMatrixAt(index, matrix);
          const tone = HEDGE_TONES[clump.tone % HEDGE_TONES.length];
          colour.setRGB(tone[0], tone[1], tone[2]);
          clumps.setColorAt(index, colour);
        });
        clumps.instanceMatrix.needsUpdate = true;
        if (clumps.instanceColor) clumps.instanceColor.needsUpdate = true;
        clumps.castShadow = this.quality.shadows;
        clumps.name = `hedge-leaves-${variant}`;
        group.add(clumps);
      });
    }

    if (detail.stems.length > 0) {
      const stems = new THREE.InstancedMesh(
        this.stemGeometry,
        this.stemMaterial,
        detail.stems.length,
      );
      const matrix = new THREE.Matrix4();
      const quaternion = new THREE.Quaternion();
      const position = new THREE.Vector3();
      const scale = new THREE.Vector3();
      const up = new THREE.Vector3(0, 1, 0);
      const direction = new THREE.Vector3();
      detail.stems.forEach((stem, index) => {
        direction.set(stem.dx, stem.dy, stem.dz).normalize();
        quaternion.setFromUnitVectors(up, direction);
        position.set(stem.x, stem.y, stem.z);
        scale.set(stem.radius, stem.height, stem.radius);
        matrix.compose(position, quaternion, scale);
        stems.setMatrixAt(index, matrix);
      });
      stems.instanceMatrix.needsUpdate = true;
      stems.castShadow = this.quality.shadows;
      stems.name = 'hedge-stems';
      group.add(stems);
    }

    this.group.add(group);
    this.hedgeDetailGroup = group;
  }

  private clearHedgeDetail(): void {
    if (!this.hedgeDetailGroup) return;
    this.group.remove(this.hedgeDetailGroup);
    this.hedgeDetailGroup.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) obj.dispose();
    });
    this.hedgeDetailGroup = null;
  }

  private async buildCell(key: string): Promise<void> {
    const data = this.data.get(key);
    if (!data) {
      this.building.delete(key);
      return;
    }
    const [cxs, czs] = key.split(',').map(Number);
    await this.hf.ensure((cxs + 0.5) * CELL, (czs + 0.5) * CELL, CELL);

    const group = new THREE.Group();
    const geometries: THREE.BufferGeometry[] = [];
    const builder = new Builder();
    const water = new Builder();
    const boxes: BuildingBox[] = [];

    this.addBuildings(builder, data.buildings, boxes);
    this.addWater(water, data.waters, data.rivers);
    this.addBarriers(group, data.barriers, geometries);

    if (builder.pos.length > 0) {
      const geometry = builder.toGeometry();
      geometries.push(geometry);
      const mesh = new THREE.Mesh(geometry, this.buildingMaterial);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
    }
    if (water.pos.length > 0) {
      const geometry = water.toGeometry();
      geometries.push(geometry);
      const mesh = new THREE.Mesh(geometry, this.waterMaterial);
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
    }

    this.addTrees(group, data.trees);

    this.group.add(group);
    this.cells.set(key, { group, geometries });
    this.boxesByCell.set(key, boxes);
    this.boxCache = null;
    this.building.delete(key);
  }

  private addBuildings(builder: Builder, items: BuildingItem[], boxes: BuildingBox[]): void {
    for (const b of items) {
      const ring = ensureCCW(b.ring);
      const heights: number[] = [];
      let missing = false;
      for (const p of ring) {
        const h = this.hf.groundAt(p.x, p.z);
        if (h === null) {
          missing = true;
          break;
        }
        heights.push(h);
      }
      if (missing) continue;

      let minH = Infinity;
      for (const h of heights) minH = Math.min(minH, h);
      const base = minH - 0.5;
      const top = base + b.height;
      const wall = b.wall;

      // Walls
      let perimeter = 0;
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i];
        const q = ring[(i + 1) % ring.length];
        const segLen = Math.hypot(q.x - p.x, q.z - p.z);
        if (segLen < 0.2) continue;
        // CCW ring: (bottom_i, top_i, top_j, bottom_j) faces outward.
        const vb0 = new THREE.Vector3(p.x, base, p.z);
        const vt0 = new THREE.Vector3(p.x, top, p.z);
        const vb1 = new THREE.Vector3(q.x, base, q.z);
        const vt1 = new THREE.Vector3(q.x, top, q.z);
        const uv0: [number, number] = [perimeter, 0];
        const uv1: [number, number] = [perimeter, b.height];
        const uv2: [number, number] = [perimeter + segLen, b.height];
        const uv3: [number, number] = [perimeter + segLen, 0];
        builder.quad(vb0, vt0, vt1, vb1, [uv0, uv1, uv2, uv3], wall, 1);
        perimeter += segLen;
      }

      // Openings. The door sits in the middle of the longest wall; windows are
      // laid out wall by wall and the ground floor clears the door. Sheds and
      // garages stay blank on purpose.
      const door = doorOf(ring, this.roadIndex);
      if (!isOutbuilding(b.kind)) {
        this.addWindows(builder, ring, base, b.height, door);
      }
      if (door) this.addDoor(builder, ring, base, wall, door);

      // Roof: pitched over the long axis for quadrilateral footprints (most
      // village houses), flat cap otherwise (blocks, barns, lean-tos). The
      // pitch follows the span, so a cottage gets a steep Normandy roof and a
      // wide barn stays shallow.
      if (ring.length === 4) {
        const span = Math.min(
          Math.hypot(ring[1].x - ring[0].x, ring[1].z - ring[0].z),
          Math.hypot(ring[2].x - ring[1].x, ring[2].z - ring[1].z),
        );
        const roofH = roofHeight(span);
        this.addGableRoof(builder, ring, top, roofH, b.roof, wall);
        const ridge = ridgeOf(ring);
        this.addChimney(builder, ridge.m0, ridge.m1, top, roofH, b.seed);
      } else if (b.height <= 10) {
        // Footprints drawn with five points or more used to get a flat cap and
        // read as white blocks from the lane: give them a hipped roof over
        // their long side. Tall blocks keep the flat cap they really have.
        const ridge = hipRidge(ring);
        const roofH = roofHeight(spanOf(ring));
        this.addHipRoof(builder, ring, ridge.m0, ridge.m1, top, roofH, b.roof);
        this.addChimney(builder, ridge.m0, ridge.m1, top, roofH, b.seed);
      } else {
        this.addFlatRoof(builder, ring, top, b.roof);
      }

      // Volume for the chase-camera collision (roof included).
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of ring) {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
      }
      boxes.push({ minX, maxX, minZ, maxZ, minY: base, maxY: top + 3.8 });
    }
  }

  private addFlatRoof(builder: Builder, ring: WorldPoint[], top: number, color: RGB): void {
    const pts = ring.map((p) => new THREE.Vector2(p.x, -p.z));
    const faces = THREE.ShapeUtils.triangulateShape(pts, []);
    for (const [i0, i1, i2] of faces) {
      const a = new THREE.Vector3(ring[i0].x, top, ring[i0].z);
      const b = new THREE.Vector3(ring[i1].x, top, ring[i1].z);
      const c = new THREE.Vector3(ring[i2].x, top, ring[i2].z);
      builder.tri(a, b, c, [[0, 0], [1, 0], [1, 1]], color, 0, true);
    }
  }

  private addGableRoof(
    builder: Builder,
    ring: WorldPoint[],
    top: number,
    roofH: number,
    color: RGB,
    wall: RGB,
  ): void {
    const { m0, m1 } = ridgeOf(ring);
    const p0 = ring[0];
    const p1 = ring[1];
    const p2 = ring[2];
    const p3 = ring[3];
    const r0 = new THREE.Vector3(m0.x, top + roofH, m0.z);
    const r1 = new THREE.Vector3(m1.x, top + roofH, m1.z);

    const at = (p: WorldPoint, y = top) => new THREE.Vector3(p.x, y, p.z);

    // Two roof planes
    builder.quad(at(p0), r0, r1, at(p3), [[0, 0], [1, 0], [1, 1], [0, 1]], color, 0, true);
    builder.quad(at(p1), at(p2), r1, r0, [[0, 0], [1, 0], [1, 1], [0, 1]], color, 0, true);
    // Gable ends in plaster: a roof-coloured gable read as a second roof.
    builder.tri(at(p1), at(p0), r0, [[0, 0], [1, 0], [0.5, 1]], wall, 0, true);
    builder.tri(at(p2), at(p3), r1, [[0, 0], [1, 0], [0.5, 1]], wall, 0, true);

    this.addEaves(builder, ring, top, color);
  }

  /**
   * Hipped roof over any footprint: the eaves follow the ring and every corner
   * slopes up to the ridge, which is shortened by half the short side at each
   * end. Works for the chamfered and five-pointed footprints of the village
   * that have no gable ends.
   */
  private addHipRoof(
    builder: Builder,
    ring: WorldPoint[],
    m0: WorldPoint,
    m1: WorldPoint,
    top: number,
    roofH: number,
    color: RGB,
  ): void {
    const dx = m1.x - m0.x;
    const dz = m1.z - m0.z;
    const len2 = dx * dx + dz * dz;
    const eave = (p: WorldPoint) => new THREE.Vector3(p.x, top, p.z);
    const ridgeAt = (t: number) =>
      new THREE.Vector3(m0.x + dx * t, top + roofH, m0.z + dz * t);
    const project = (p: WorldPoint): number => {
      if (len2 < 1e-6) return 0;
      return Math.max(0, Math.min(1, ((p.x - m0.x) * dx + (p.z - m0.z) * dz) / len2));
    };

    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      if (Math.hypot(q.x - p.x, q.z - p.z) < 0.05) continue;
      const tp = project(p);
      const tq = project(q);
      if (Math.abs(tp - tq) < 1e-6) {
        builder.tri(
          eave(p),
          eave(q),
          ridgeAt(tp),
          [[0, 0], [1, 0], [0.5, 1]],
          color,
          0,
          true,
        );
      } else {
        builder.quad(
          eave(p),
          eave(q),
          ridgeAt(tq),
          ridgeAt(tp),
          [[0, 0], [1, 0], [1, 1], [0, 1]],
          color,
          0,
          true,
        );
      }
    }
    this.addEaves(builder, ring, top, color);
  }

  /** Dark band under the roof line, so the roof sits on the house. */
  private addEaves(builder: Builder, ring: WorldPoint[], top: number, color: RGB): void {
    const eave: RGB = [color[0] * 0.68, color[1] * 0.68, color[2] * 0.68];
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const len = Math.hypot(q.x - p.x, q.z - p.z);
      if (len < 0.2) continue;
      const ox = ((q.z - p.z) / len) * 0.03;
      const oz = (-(q.x - p.x) / len) * 0.03;
      builder.quad(
        new THREE.Vector3(p.x + ox, top - 0.22, p.z + oz),
        new THREE.Vector3(p.x + ox, top, p.z + oz),
        new THREE.Vector3(q.x + ox, top, q.z + oz),
        new THREE.Vector3(q.x + ox, top - 0.22, q.z + oz),
        [[0, 0], [0, 1], [1, 1], [1, 0]],
        eave,
        0,
      );
    }
  }

  /**
   * A chimney on the ridge: the one silhouette detail that makes a village
   * roofline read as houses rather than as a row of prisms. It is sunk into
   * the roof and only built where the ridge is long enough to carry it.
   */
  private addChimney(
    builder: Builder,
    m0: WorldPoint,
    m1: WorldPoint,
    top: number,
    roofH: number,
    seed: number,
  ): void {
    if (roofH < 1) return;
    const span = Math.hypot(m1.x - m0.x, m1.z - m0.z);
    if (span < 2.4) return;
    const t = 0.34 + seed * 0.22;
    const cx = m0.x + (m1.x - m0.x) * t;
    const cz = m0.z + (m1.z - m0.z) * t;
    const dx = (m1.x - m0.x) / span;
    const dz = (m1.z - m0.z) / span;
    const px = -dz;
    const pz = dx;
    const hw = 0.28;
    const hd = 0.26;
    const foot = top + roofH - 0.7;
    const head = top + roofH + 0.32 + seed * 0.35;
    const brick: RGB = [0.5, 0.31, 0.25];
    const corner = (sx: number, sz: number, y: number) =>
      new THREE.Vector3(cx + dx * sx + px * sz, y, cz + dz * sx + pz * sz);

    // Four sides, wound like the walls (outward normal on the wall's right).
    const sides: [[number, number], [number, number]][] = [
      [[-hw, -hd], [hw, -hd]],
      [[hw, -hd], [hw, hd]],
      [[hw, hd], [-hw, hd]],
      [[-hw, hd], [-hw, -hd]],
    ];
    for (const [a, b] of sides) {
      builder.quad(
        corner(a[0], a[1], foot),
        corner(a[0], a[1], head),
        corner(b[0], b[1], head),
        corner(b[0], b[1], foot),
        [[0, 0], [0, 1], [1, 1], [1, 0]],
        brick,
        0,
      );
    }
    builder.quad(
      corner(-hw, -hd, head),
      corner(hw, -hd, head),
      corner(hw, hd, head),
      corner(-hw, hd, head),
      [[0, 0], [1, 0], [1, 1], [0, 1]],
      brick,
      0,
      true,
    );
  }

  /**
   * Windows on every wall of the building. The rhythm comes from the wall's own
   * length and height (`windowPlan`), so a cottage gets two or three panes per
   * storey and a barn keeps its blank plaster.
   */
  private addWindows(
    builder: Builder,
    ring: WorldPoint[],
    base: number,
    height: number,
    door: { wall: number; center: number } | null,
  ): void {
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const length = Math.hypot(q.x - p.x, q.z - p.z);
      if (length < 1) continue;
      const dirX = (q.x - p.x) / length;
      const dirZ = (q.z - p.z) / length;
      const plan = windowPlan(length, height, door && door.wall === i ? door.center : undefined);
      for (const pane of plan) {
        this.addPane(builder, p.x, p.z, dirX, dirZ, pane, base);
      }
    }
  }

  /** One pane: surround, glass, mullion and sill, each a hair in front of the last. */
  private addPane(
    builder: Builder,
    px: number,
    pz: number,
    dirX: number,
    dirZ: number,
    pane: WindowPane,
    base: number,
  ): void {
    const y = base + pane.y;
    this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along, y - 0.06, pane.width + 0.2, pane.height + 0.2, 0.03, TRIM);
    this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along, y, pane.width, pane.height, 0.055, GLASS, 2);
    this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along, y + 0.02, 0.05, pane.height - 0.04, 0.072, TRIM);
    this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along, y - 0.14, pane.width + 0.24, 0.09, 0.09, STONE);
  }

  /**
   * A flat panel lying on a wall, a few centimetres outside it. `along` is the
   * centre measured from the wall's start, `y` the bottom edge.
   */
  private facadeQuad(
    builder: Builder,
    px: number,
    pz: number,
    dirX: number,
    dirZ: number,
    along: number,
    y: number,
    width: number,
    height: number,
    offset: number,
    color: RGB,
    wallFlag = 0,
  ): void {
    // Same outward side as the wall quads: the wall's right in the ring order.
    const nx = dirZ;
    const nz = -dirX;
    const cx = px + dirX * along;
    const cz = pz + dirZ * along;
    const half = width / 2;
    const ax = cx - dirX * half + nx * offset;
    const az = cz - dirZ * half + nz * offset;
    const bx = cx + dirX * half + nx * offset;
    const bz = cz + dirZ * half + nz * offset;
    builder.quad(
      new THREE.Vector3(ax, y, az),
      new THREE.Vector3(ax, y + height, az),
      new THREE.Vector3(bx, y + height, bz),
      new THREE.Vector3(bx, y, bz),
      [[0, 0], [0, 1], [1, 1], [1, 0]],
      color,
      wallFlag,
    );
  }

  /**
   * Door on the longest wall: a stone step, a pale surround and a dark timber
   * leaf. The old door was one dark quad floating on the plaster.
   */
  private addDoor(
    builder: Builder,
    ring: WorldPoint[],
    base: number,
    wall: RGB,
    door: { wall: number; center: number; length: number },
  ): void {
    const p = ring[door.wall];
    const q = ring[(door.wall + 1) % ring.length];
    const dirX = (q.x - p.x) / door.length;
    const dirZ = (q.z - p.z) / door.length;
    const nx = dirZ;
    const nz = -dirX;
    const cx = p.x + dirX * door.center;
    const cz = p.z + dirZ * door.center;
    const width = 1.0;
    const height = 2.12;
    // The wall starts half a metre under the lowest corner; the leaf stands on
    // the ground at its own threshold instead.
    const ground = this.hf.groundAt(cx, cz);
    const sill = ground === null ? base + 0.02 : Math.max(base + 0.02, ground);

    // Stone step: slab top and front face.
    const hw = width / 2 + 0.14;
    const depth = 0.34;
    const top = sill + 0.07;
    const at = (d: number, o: number, y: number) =>
      new THREE.Vector3(cx + dirX * d + nx * o, y, cz + dirZ * d + nz * o);
    builder.quad(
      at(-hw, 0, top),
      at(hw, 0, top),
      at(hw, depth, top),
      at(-hw, depth, top),
      [[0, 0], [1, 0], [1, 1], [0, 1]],
      STONE,
      0,
      true,
    );
    builder.quad(
      at(-hw, depth, sill - 0.08),
      at(-hw, depth, top),
      at(hw, depth, top),
      at(hw, depth, sill - 0.08),
      [[0, 0], [0, 1], [1, 1], [1, 0]],
      STONE,
      0,
    );

    // Surround, then the timber leaf inset in it.
    this.facadeQuad(builder, p.x, p.z, dirX, dirZ, door.center, sill - 0.02, width + 0.22, height + 0.14, 0.03, STONE);
    const timber: RGB = [wall[0] * 0.32, wall[1] * 0.26, wall[2] * 0.2];
    this.facadeQuad(builder, p.x, p.z, dirX, dirZ, door.center, sill + 0.02, width, height, 0.055, timber);
  }

  private addBarriers(
    group: THREE.Group,
    items: BarrierItem[],
    geometries: THREE.BufferGeometry[],
  ): void {
    if (items.length === 0) return;
    const positions: number[] = [];
    const colors: number[] = [];
    for (const item of items) {
      const mesh = wallGeometry(item.pts, item.style, (x, z) => this.hf.groundAt(x, z));
      for (let i = 0; i < mesh.positions.length; i++) {
        positions.push(mesh.positions[i]);
        colors.push(mesh.colors[i]);
      }
    }
    if (positions.length === 0) return;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    geometries.push(geometry);

    const mesh = new THREE.Mesh(geometry, this.barrierMaterial);
    mesh.name = 'barriers';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    group.add(mesh);
  }

  private addWater(builder: Builder, areas: AreaPoly[], rivers: WorldPoint[][]): void {
    for (const area of areas) {
      const heights = area.ring.map((p) => this.hf.groundAt(p.x, p.z));
      if (heights.some((h) => h === null)) continue;
      let level = Infinity;
      for (const h of heights) level = Math.min(level, h as number);
      const waterY = level + 0.25;
      const pts = area.ring.map((p) => new THREE.Vector2(p.x, -p.z));
      const faces = THREE.ShapeUtils.triangulateShape(pts, []);
      for (const [i0, i1, i2] of faces) {
        builder.tri(
          new THREE.Vector3(area.ring[i0].x, waterY, area.ring[i0].z),
          new THREE.Vector3(area.ring[i1].x, waterY, area.ring[i1].z),
          new THREE.Vector3(area.ring[i2].x, waterY, area.ring[i2].z),
          [[0, 0], [1, 0], [1, 1]],
          [1, 1, 1],
          0,
          true,
        );
      }
    }

    for (const river of rivers) {
      if (river.length < 2) continue;
      const half = 2.2;
      let prevL: THREE.Vector3 | null = null;
      let prevR: THREE.Vector3 | null = null;
      for (let i = 0; i < river.length; i++) {
        const h = this.hf.groundAt(river[i].x, river[i].z);
        if (h === null) continue;
        const prevP = river[Math.max(0, i - 1)];
        const nextP = river[Math.min(river.length - 1, i + 1)];
        let tx = nextP.x - prevP.x;
        let tz = nextP.z - prevP.z;
        const tl = Math.hypot(tx, tz) || 1;
        tx /= tl;
        tz /= tl;
        const left = new THREE.Vector3(river[i].x - tz * half, h + 0.18, river[i].z + tx * half);
        const right = new THREE.Vector3(river[i].x + tz * half, h + 0.18, river[i].z - tx * half);
        if (prevL && prevR) {
          builder.quad(prevL, left, right, prevR, [[0, 0], [1, 0], [1, 1], [0, 1]], [1, 1, 1], 0, true);
        }
        prevL = left;
        prevR = right;
      }
    }
  }

  private addTrees(group: THREE.Group, trees: TreeItem[]): void {
    if (trees.length === 0) return;
    const broadleaf: Array<{ item: TreeItem; y: number }> = [];
    const hedgerow: Array<{ item: TreeItem; y: number }> = [];
    const conifer: Array<{ item: TreeItem; y: number }> = [];
    for (const t of trees) {
      const h = this.hf.groundAt(t.x, t.z);
      if (h === null) continue;
      if (t.hedgerow) hedgerow.push({ item: t, y: h });
      else (t.conifer ? conifer : broadleaf).push({ item: t, y: h });
    }

    const make = (
      items: Array<{ item: TreeItem; y: number }>,
      canopyGeometry: THREE.BufferGeometry,
      canopyMaterial: THREE.Material,
    ) => {
      if (items.length === 0) return;
      const trunk = new THREE.InstancedMesh(this.trunkGeometry, this.trunkMaterial, items.length);
      const canopy = new THREE.InstancedMesh(canopyGeometry, canopyMaterial, items.length);
      const matrix = new THREE.Matrix4();
      const color = new THREE.Color();
      items.forEach(({ item: t, y }, i) => {
        const rot = hash(t.x, t.z, 5) * Math.PI * 2;
        const quaternion = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rot, 0));
        const s = t.scale;
        if (t.hedgerow) {
          // A hedgerow tree: a clear trunk out of the hedge, and a crown high
          // enough that its overhang clears the rider's head over the lane.
          const thick = 0.8 + s * 0.06;
          matrix.compose(
            new THREE.Vector3(t.x, y, t.z),
            quaternion,
            new THREE.Vector3(thick, (2.4 * s) / 1.7, thick),
          );
          trunk.setMatrixAt(i, matrix);
          const crown = 1.15 * s;
          matrix.compose(
            new THREE.Vector3(t.x, y + 2.4 * s, t.z),
            quaternion,
            new THREE.Vector3(crown, crown, crown),
          );
          canopy.setMatrixAt(i, matrix);
        } else {
          matrix.compose(
            new THREE.Vector3(t.x, y, t.z),
            quaternion,
            new THREE.Vector3(s, s, s),
          );
          trunk.setMatrixAt(i, matrix);
          const cScale = new THREE.Vector3(s * 2.1, s * (t.conifer ? 2.6 : 2.0), s * 2.1);
          matrix.compose(
            new THREE.Vector3(t.x, y + (t.conifer ? 1.1 * s : 2.2 * s), t.z),
            quaternion,
            cScale,
          );
          canopy.setMatrixAt(i, matrix);
        }
        // A hedgerow crown keeps its lighter material green instead of being
        // multiplied down to near-black; the tint stays a subtle variation.
        color.setHSL(
          0.26 + hash(t.x, t.z, 31) * 0.08,
          t.hedgerow ? 0.25 : 0.35,
          t.hedgerow ? 0.86 + hash(t.x, t.z, 41) * 0.1 : 0.16 + hash(t.x, t.z, 41) * 0.1,
        );
        canopy.setColorAt(i, color);
      });
      trunk.instanceMatrix.needsUpdate = true;
      canopy.instanceMatrix.needsUpdate = true;
      if (canopy.instanceColor) canopy.instanceColor.needsUpdate = true;
      trunk.castShadow = true;
      canopy.castShadow = true;
      group.add(trunk, canopy);
    };

    make(broadleaf, this.leafGeometry, this.leafMaterial);
    make(hedgerow, this.hedgeCrown, this.hedgeTreeMaterial);
    make(conifer, this.coniferGeometry, this.coniferMaterial);
  }

  private removeCell(key: string, cell: Cell): void {
    this.group.remove(cell.group);
    for (const g of cell.geometries) g.dispose();
    cell.group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) obj.dispose();
    });
    this.cells.delete(key);
    if (this.boxesByCell.delete(key)) this.boxCache = null;
  }

  clear(): void {
    this.clearHedgeDetail();
    this.hedgeDetailDirty = true;
    for (const [key, cell] of this.cells) this.removeCell(key, cell);
    this.cells.clear();
    this.building.clear();
    this.pending.length = 0;
    this.queued.clear();
    this.photoCells.clear();
    this.boxesByCell.clear();
    this.boxCache = null;
  }

  /**
   * Wanted camera position, pulled in front of the first building between the
   * rider and that position: the chase camera slides along the façade instead of
   * ending up inside a house.
   */
  clampView(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    margin = CAMERA_MARGIN,
  ): Point3 {
    return cameraPoint(this.buildingBoxes(), ax, ay, az, bx, by, bz, margin);
  }

  private buildingBoxes(): BuildingBox[] {
    if (!this.boxCache) {
      const flat: BuildingBox[] = [];
      for (const boxes of this.boxesByCell.values()) flat.push(...boxes);
      this.boxCache = flat;
    }
    return this.boxCache;
  }

  dispose(): void {
    this.clear();
    this.buildingMaterial.dispose();
    this.barrierMaterial.dispose();
    this.waterMaterial.dispose();
    this.trunkGeometry.dispose();
    this.leafGeometry.dispose();
    this.coniferGeometry.dispose();
    this.trunkMaterial.dispose();
    this.leafMaterial.dispose();
    this.hedgeTreeMaterial.dispose();
    this.hedgeCrown.dispose();
    this.coniferMaterial.dispose();
    this.hedgeLeafMaterial.dispose();
    this.stemMaterial.dispose();
    this.stemGeometry.dispose();
    for (const geometry of this.clumpGeometries) geometry.dispose();
  }

  get loadedCells(): number {
    return this.cells.size;
  }
}

function isClosed(ring: WorldPoint[]): boolean {
  const a = ring[0];
  const b = ring[ring.length - 1];
  return Math.abs(a.x - b.x) < 0.01 && Math.abs(a.z - b.z) < 0.01;
}

function insideRing(x: number, z: number, ring: WorldPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x;
    const zi = ring[i].z;
    const xj = ring[j].x;
    const zj = ring[j].z;
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * A tuft of small leaves rather than a ball: a small dark core fills the mass,
 * then twenty single-triangle blades grow out of it in mixed directions, each
 * with its own roll, length and width. The core stops the hedge volume showing
 * between the leaves; one triangle per blade buys twice as many leaves as the
 * old folded leaf for two thirds of its triangles.
 */
function leafClumpGeometry(seed: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colours: number[] = [];

  // Core: a crumpled octahedron, shaded from its centre so it reads as the
  // inside of the tuft; it fills the mass that a pure leaf spray left empty.
  const core = new THREE.OctahedronGeometry(0.76, 0);
  const coreAttr = core.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < coreAttr.count; i++) {
    const x = coreAttr.getX(i);
    const y = coreAttr.getY(i);
    const z = coreAttr.getZ(i);
    const k = 0.82 + hash(x * 7.1, z * 5.3, seed) * 0.3;
    const ky = 0.8 + hash(y * 3.7 + seed, x * 4.1 - seed) * 0.4;
    positions.push(x * k, y * ky, z * k);
    // The core sits in its own shade: the surface then reads as leaves over a
    // dark inside, not as a pale ball glimpsed between them.
    const tint = 0.64 + hash(x * 2.7 + seed, z * 6.1, 17) * 0.12;
    colours.push(tint, tint, tint);
  }
  const coreCount = coreAttr.count;
  core.dispose();

  const leaves = 20;
  for (let i = 0; i < leaves; i++) {
    // A point on the core, then an unrelated direction: blending the two makes
    // some blades stand out and others lie across the mass, instead of every
    // tip pointing away from the centre like a flower head.
    const ua = hash(i * 3.17 + seed * 1.7, i * 7.31 - seed, seed);
    const ub = hash(i * 5.71 - seed, i * 2.93 + seed * 2.3, seed + 3);
    const uc = hash(i * 1.37 + seed, i * 4.19 + seed, seed + 7);
    const uy = ua * 2 - 1;
    const ur = Math.sqrt(Math.max(0, 1 - uy * uy));
    const uphi = ub * Math.PI * 2;
    const ax = ur * Math.cos(uphi);
    const ay = uy;
    const az = ur * Math.sin(uphi);

    const va = hash(i * 8.41 + seed * 1.3, i * 3.73 - seed, seed + 11);
    const vb = hash(i * 2.27 - seed, i * 6.13 + seed, seed + 13);
    const vy = va * 2 - 1;
    const vr = Math.sqrt(Math.max(0, 1 - vy * vy));
    const vphi = vb * Math.PI * 2;
    const vx = vr * Math.cos(vphi);
    const vz = vr * Math.sin(vphi);

    const mix = 0.3 + uc * 0.5;
    let dirX = ax * (1 - mix) + vx * mix;
    let dirY = ay * (1 - mix) + vy * mix;
    let dirZ = az * (1 - mix) + vz * mix;
    const dirLen = Math.hypot(dirX, dirY, dirZ) || 1;
    dirX /= dirLen;
    dirY /= dirLen;
    dirZ /= dirLen;

    // A free roll around the blade: crossing the blade with a reference axis
    // gives its side, and the bend then curves the tip to one side or the other.
    const refY = Math.abs(dirY) > 0.92 ? 0 : 1;
    const refX = refY === 0 ? 1 : 0;
    let sideX = -dirZ * refY;
    let sideY = dirZ * refX;
    let sideZ = dirX * refY - dirY * refX;
    const sideLen = Math.hypot(sideX, sideY, sideZ) || 1;
    sideX /= sideLen;
    sideY /= sideLen;
    sideZ /= sideLen;

    // Small blades, many of them: the root sits just inside the core and the tip
    // always clears it, so every triangle spends its area on visible foliage.
    const root = 0.52 + uc * 0.18;
    const len = 0.26 + ua * 0.22;
    const width = 0.045 + ub * 0.055;
    const bend = (hash(i * 4.7 + seed, i * 9.1 - seed, seed + 17) - 0.5) * width * 0.9;
    const bx = dirX * root;
    const by = dirY * root;
    const bz = dirZ * root;
    const tx = bx + dirX * len + sideX * bend;
    const ty = by + dirY * len + sideY * bend;
    const tz = bz + dirZ * len + sideZ * bend;
    const mx = bx + dirX * len * 0.42;
    const my = by + dirY * len * 0.42;
    const mz = bz + dirZ * len * 0.42;
    const wx = mx + sideX * width;
    const wy = my + sideY * width;
    const wz = mz + sideZ * width;
    // One triangle per blade, two faces through the material: half the
    // triangles of the old folded leaf, for a finer and denser tuft.
    positions.push(bx, by, bz, wx, wy, wz, tx, ty, tz);
    // Leaf-level tint: a tuft of identical greens reads plastic.
    const tint = 0.8 + hash(i * 9.7 + seed, i * 3.1 - seed, 13) * 0.18;
    for (let v = 0; v < 3; v++) colours.push(tint, tint, tint);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));
  geometry.computeVertexNormals();
  // Smooth normals on the core (the leaves keep their per-face normals).
  const normals = geometry.getAttribute('normal') as THREE.BufferAttribute;
  for (let i = 0; i < coreCount; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const len = Math.hypot(x, y, z) || 1;
    normals.setXYZ(i, x / len, y / len, z / len);
  }
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * A spray of leaves for the tips of the hedge shoots. Unlike the clump, its
 * core is tiny: the thirty single-triangle blades carry the silhouette, so at
 * the size a branch tip needs it reads as foliage rather than a faceted ball.
 */
function leafSprayGeometry(seed: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colours: number[] = [];

  // A small dark heart, only to stop sky showing through the middle.
  const core = new THREE.OctahedronGeometry(0.3, 0);
  const coreAttr = core.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < coreAttr.count; i++) {
    const x = coreAttr.getX(i);
    const y = coreAttr.getY(i);
    const z = coreAttr.getZ(i);
    const k = 0.8 + hash(x * 6.3, z * 4.7, seed) * 0.4;
    positions.push(x * k, y * k, z * k);
    const tint = 0.56 + hash(x * 3.1 + seed, z * 5.9, 17) * 0.12;
    colours.push(tint, tint, tint);
  }
  const coreCount = coreAttr.count;
  core.dispose();

  const leaves = 42;
  for (let i = 0; i < leaves; i++) {
    // Even spread over the sphere, wobbled: the spray keeps leaves in the
    // silhouette from any side instead of showing a bare axis.
    const ua = hash(i * 3.17 + seed * 1.7, i * 7.31 - seed, seed + 1);
    const ub = hash(i * 5.71 - seed, i * 2.93 + seed * 2.3, seed + 3);
    const uy = 1 - (2 * (i + 0.5)) / leaves;
    const ur = Math.sqrt(Math.max(0, 1 - uy * uy));
    const phi = i * Math.PI * (3 - Math.sqrt(5)) + (ub - 0.5) * 0.7;
    let dirX = ur * Math.cos(phi);
    let dirY = uy + (ua - 0.55) * 0.35;
    let dirZ = ur * Math.sin(phi);
    const dirLen = Math.hypot(dirX, dirY, dirZ) || 1;
    dirX /= dirLen;
    dirY /= dirLen;
    dirZ /= dirLen;

    // A second, unrelated direction: blending it in makes some blades lie
    // across the spray instead of every one pointing outwards like a star.
    const va = hash(i * 2.27 - seed, i * 6.13 + seed, seed + 5);
    const vb = hash(i * 8.41 + seed * 1.3, i * 3.73 - seed, seed + 7);
    const vy = va * 2 - 1;
    const vr = Math.sqrt(Math.max(0, 1 - vy * vy));
    const vphi = vb * Math.PI * 2;
    const vx = vr * Math.cos(vphi);
    const vz = vr * Math.sin(vphi);
    const mix = 0.25 + ua * 0.3;
    dirX = dirX * (1 - mix) + vx * mix;
    dirY = dirY * (1 - mix) + vy * mix;
    dirZ = dirZ * (1 - mix) + vz * mix;
    const mixLen = Math.hypot(dirX, dirY, dirZ) || 1;
    dirX /= mixLen;
    dirY /= mixLen;
    dirZ /= mixLen;

    // A side across the blade, so the triangle has width and can bend.
    const refY = Math.abs(dirY) > 0.92 ? 0 : 1;
    const refX = refY === 0 ? 1 : 0;
    let sideX = -dirZ * refY;
    let sideY = dirZ * refX;
    let sideZ = dirX * refY - dirY * refX;
    const sideLen = Math.hypot(sideX, sideY, sideZ) || 1;
    sideX /= sideLen;
    sideY /= sideLen;
    sideZ /= sideLen;

    // Longer and wider than the clump's blades: at this scale the leaves must
    // read one by one, not as another crushed ball.
    const root = 0.08 + ua * 0.1;
    const len = 0.5 + ub * 0.4;
    const width = 0.12 + ua * 0.09;
    const bend = (hash(i * 4.7 + seed, i * 9.1 - seed, seed + 19) - 0.5) * width * 1.4;
    const bx = dirX * root;
    const by = dirY * root;
    const bz = dirZ * root;
    const tx = bx + dirX * len + sideX * bend;
    const ty = by + dirY * len + sideY * bend;
    const tz = bz + dirZ * len + sideZ * bend;
    const mx = bx + dirX * len * 0.45;
    const my = by + dirY * len * 0.45;
    const mz = bz + dirZ * len * 0.45;
    const wx = mx + sideX * width;
    const wy = my + sideY * width;
    const wz = mz + sideZ * width;
    positions.push(bx, by, bz, wx, wy, wz, tx, ty, tz);
    const tint = 0.82 + hash(i * 9.7 + seed, i * 3.1 - seed, 23) * 0.18;
    for (let v = 0; v < 3; v++) colours.push(tint, tint, tint);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));
  geometry.computeVertexNormals();
  // Smooth normals on the core (the blades keep their per-face normals).
  const normals = geometry.getAttribute('normal') as THREE.BufferAttribute;
  for (let i = 0; i < coreCount; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const len = Math.hypot(x, y, z) || 1;
    normals.setXYZ(i, x / len, y / len, z / len);
  }
  geometry.computeBoundingSphere();
  return geometry;
}

/** Append a tapered branch from `base` to `tip` to a merged crown. */
function mergeBranch(
  positions: number[],
  colours: number[],
  base: THREE.Vector3,
  tip: THREE.Vector3,
  colour: RGB,
): void {
  const direction = new THREE.Vector3().subVectors(tip, base);
  const length = direction.length() || 1;
  const branch = new THREE.CylinderGeometry(0.035, 0.075, 1, 4, 1, true);
  branch.scale(1, length, 1);
  branch.applyQuaternion(
    new THREE.Quaternion().setFromUnitVectors(
      new THREE.Vector3(0, 1, 0),
      direction.normalize(),
    ),
  );
  branch.translate((base.x + tip.x) / 2, (base.y + tip.y) / 2, (base.z + tip.z) / 2);
  const attribute = branch.getAttribute('position');
  for (let i = 0; i < attribute.count; i++) {
    positions.push(attribute.getX(i), attribute.getY(i), attribute.getZ(i));
    colours.push(colour[0], colour[1], colour[2]);
  }
  branch.dispose();
}

/** Append a scaled, turned and tinted leaf tuft to a merged crown. */
function mergeLeafTuft(
  positions: number[],
  colours: number[],
  tuft: THREE.BufferGeometry,
  x: number,
  y: number,
  z: number,
  scale: number,
  yaw: number,
  colour: RGB,
): void {
  const attribute = tuft.getAttribute('position');
  const tint = tuft.getAttribute('color');
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  for (let i = 0; i < attribute.count; i++) {
    const px = attribute.getX(i) * scale;
    const py = attribute.getY(i) * scale;
    const pz = attribute.getZ(i) * scale;
    positions.push(x + px * cos - pz * sin, y + py, z + px * sin + pz * cos);
    const k = tint ? tint.getX(i) : 1;
    colours.push(colour[0] * k, colour[1] * k, colour[2] * k);
  }
}

/**
 * Crown of a hedgerow tree: five woody branches fan out of the trunk top, each
 * ending in a tuft of small leaves, with one tuft on the leader. A broken
 * silhouette with the branches showing reads as a tree from below, where the
 * single faceted ball it replaces read as a dark polygon.
 */
function hedgeCrownGeometry(seed: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colours: number[] = [];
  const bark: RGB = [0.3, 0.21, 0.13];
  const leaf: RGB = [0.34, 0.52, 0.2];

  const tips: Array<{ x: number; y: number; z: number; scale: number }> = [];
  const branches = 5;
  for (let i = 0; i < branches; i++) {
    const yaw = (i / branches) * Math.PI * 2 + hash(i * 4.7 + seed, i * 2.3, seed + 5) * 0.8;
    const lean = 0.45 + hash(i * 3.1 - seed, i * 7.9, seed + 9) * 0.3;
    const len = 0.75 + hash(i * 5.3 + seed, i * 6.1, seed + 13) * 0.4;
    const base = new THREE.Vector3(0, -0.18, 0);
    const tip = new THREE.Vector3(
      Math.sin(lean) * Math.cos(yaw) * len,
      base.y + Math.cos(lean) * len,
      Math.sin(lean) * Math.sin(yaw) * len,
    );
    mergeBranch(positions, colours, base, tip, bark);
    // Two tufts per branch, one at the tip and a smaller one halfway out, so
    // the crown is full of leaves instead of five long fronds.
    tips.push({
      x: tip.x,
      y: tip.y,
      z: tip.z,
      scale: 0.36 + hash(i * 8.3, i * 1.9 + seed, seed + 17) * 0.12,
    });
    tips.push({
      x: base.x + (tip.x - base.x) * 0.55,
      y: base.y + (tip.y - base.y) * 0.55,
      z: base.z + (tip.z - base.z) * 0.55,
      scale: 0.24 + hash(i * 2.9 + seed, i * 7.1 + seed, seed + 23) * 0.08,
    });
  }
  tips.push({ x: 0, y: 0.72, z: 0, scale: 0.38 });
  tips.push({ x: 0, y: 0.4, z: 0, scale: 0.3 });

  for (let i = 0; i < tips.length; i++) {
    const tuft = leafClumpGeometry(seed * 7 + i * 3);
    mergeLeafTuft(
      positions,
      colours,
      tuft,
      tips[i].x,
      tips[i].y,
      tips[i].z,
      tips[i].scale,
      hash(i * 6.7 + seed, i * 9.3, seed + 19) * Math.PI * 2,
      leaf,
    );
    tuft.dispose();
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Wall that carries the door: the one facing the nearest lane, so the entrance
 * is seen from the road instead of facing the back garden; the longest wall
 * when the footprint stands far from any lane.
 */
function doorOf(
  ring: WorldPoint[],
  roads: RoadIndex | null,
): { wall: number; center: number; length: number } | null {
  const lengths = ring.map((p, i) => {
    const q = ring[(i + 1) % ring.length];
    return Math.hypot(q.x - p.x, q.z - p.z);
  });

  let longest = -1;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] >= 2.8 && (longest < 0 || lengths[i] > lengths[longest])) longest = i;
  }
  if (longest < 0) return null;

  let wall = longest;
  if (roads) {
    let best = Infinity;
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] < 2.8) continue;
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const hit = roads.nearest((p.x + q.x) / 2, (p.z + q.z) / 2);
      const dist = hit ? hit.dist : Infinity;
      if (dist < best) {
        best = dist;
        wall = i;
      }
    }
  }

  return { wall, center: lengths[wall] / 2, length: lengths[wall] };
}

/** Ridge of a quadrilateral footprint: midpoints of the two short sides. */
function ridgeOf(ring: WorldPoint[]): { m0: WorldPoint; m1: WorldPoint } {
  const p0 = ring[0];
  const p1 = ring[1];
  const p2 = ring[2];
  const p3 = ring[3];
  const dist = (a: WorldPoint, b: WorldPoint) => Math.hypot(b.x - a.x, b.z - a.z);
  if (dist(p0, p1) + dist(p2, p3) <= dist(p1, p2) + dist(p3, p0)) {
    return {
      m0: { x: (p0.x + p1.x) / 2, z: (p0.z + p1.z) / 2 },
      m1: { x: (p2.x + p3.x) / 2, z: (p2.z + p3.z) / 2 },
    };
  }
  return {
    m0: { x: (p1.x + p2.x) / 2, z: (p1.z + p2.z) / 2 },
    m1: { x: (p3.x + p0.x) / 2, z: (p3.z + p0.z) / 2 },
  };
}

/** Steepness of a roof for a footprint's short side, in metres. */
function roofHeight(span: number): number {
  return Math.min(3.4, Math.max(1.4, span * 0.34));
}

/** Short side of the footprint's bounding box, in metres. */
function spanOf(ring: WorldPoint[]): number {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of ring) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minZ = Math.min(minZ, p.z);
    maxZ = Math.max(maxZ, p.z);
  }
  return Math.min(maxX - minX, maxZ - minZ);
}

/**
 * Ridge of a hipped roof: along the long side of the bounding box, shortened
 * by half the short side at each end. A square footprint gets a single point
 * and therefore a pyramid.
 */
function hipRidge(ring: WorldPoint[]): { m0: WorldPoint; m1: WorldPoint } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of ring) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minZ = Math.min(minZ, p.z);
    maxZ = Math.max(maxZ, p.z);
  }
  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZ) / 2;
  const half = Math.min(maxX - minX, maxZ - minZ) / 2;
  if (maxX - minX >= maxZ - minZ) {
    return { m0: { x: minX + half, z: cz }, m1: { x: maxX - half, z: cz } };
  }
  return { m0: { x: cx, z: minZ + half }, m1: { x: cx, z: maxZ - half } };
}

/** OSM rings have no guaranteed winding; walls need counter-clockwise order. */
function ensureCCW(ring: WorldPoint[]): WorldPoint[] {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    area += a.x * b.z - b.x * a.z;
  }
  return area >= 0 ? ring : [...ring].reverse();
}

