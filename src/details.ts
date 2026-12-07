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
  treeOverRoad,
  wallGeometry,
} from './barriers';
import { QualityPreset } from './config';
import { ROAD_EDGE } from './graph';
import { HeightField } from './height';
import { AreaPoly, LandCover, SURFACE } from './landcover';
import { LocalProjection, WorldPoint } from './geo';
import { RawWay, WorldData } from './osm';
import { resamplePolyline } from './polyline';
import { BuildingBox, cameraPoint, CAMERA_MARGIN, Point3 } from './occluders';

const CELL = 300;
/** Detail cells built per frame, so a region change never stalls the ride. */
const CELLS_PER_FRAME = 4;
/** Length of a barrier piece attached to one detail cell, in metres. */
const BARRIER_CHUNK = 72;

interface BuildingItem {
  ring: WorldPoint[];
  height: number;
  wall: [number, number, number];
  roof: [number, number, number];
}

interface TreeItem {
  x: number;
  z: number;
  scale: number;
  conifer: boolean;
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

/**
 * Material with procedural windows on walls only. The `aWall` attribute marks
 * wall vertices so roofs and door panels keep their flat colour.
 */
function createBuildingMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.02,
  });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aWall;\nvarying float vWall;\nvarying vec2 vFacadeUv;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWall = aWall;\nvFacadeUv = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying float vWall;\nvarying vec2 vFacadeUv;',
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if (vWall > 0.5) {
          vec2 grid = vec2(vFacadeUv.x / 3.1, (vFacadeUv.y - 1.1) / 3.2);
          vec2 f = fract(grid);
          float inWin = step(0.24, f.x) * step(f.x, 0.74) * step(0.14, f.y) * step(f.y, 0.82);
          float rowOk = step(0.0, vFacadeUv.y - 1.1);
          float glass = inWin * rowOk;
          // sill / lintel shading
          diffuseColor.rgb *= 1.0 - 0.06 * (1.0 - glass);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.12, 0.16, 0.21), glass * 0.88);
          diffuseColor.rgb += diffuseColor.rgb * glass * 0.04;
        }`,
      );
  };
  material.customProgramCacheKey = () => 'facade-windows-v1';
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
  private waterMaterial = new THREE.MeshStandardMaterial({
    color: 0x2d5f76,
    roughness: 0.12,
    metalness: 0.45,
    transparent: true,
    opacity: 0.86,
  });
  private trunkGeometry = new THREE.CylinderGeometry(0.11, 0.19, 1.7, 5).translate(0, 0.85, 0);
  private leafGeometry = new THREE.IcosahedronGeometry(1, 0);
  private coniferGeometry = new THREE.ConeGeometry(1, 3, 6).translate(0, 1.5, 0);
  private trunkMaterial = new THREE.MeshStandardMaterial({ color: 0x4a3628, roughness: 1 });
  private leafMaterial = new THREE.MeshStandardMaterial({ color: 0x2f4a24, roughness: 0.95 });
  private coniferMaterial = new THREE.MeshStandardMaterial({ color: 0x243c22, roughness: 0.95 });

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
  }

  /**
   * Autumn leaves and snow on the trees. The materials are shared by every
   * tree, so the whole layer changes colour without rebuilding a cell.
   */
  setSeason(leaf: number, snow: number): void {
    const autumn = new THREE.Color(0xb0662a);
    const snowy = new THREE.Color(0x8f9ea6);
    this.leafMaterial.color.set(0x2f4a24).lerp(autumn, Math.min(1, leaf));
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
      let height = Number.isFinite(taggedHeight) ? taggedHeight : Number.isFinite(levels) ? levels * 3.2 : 6 + seed * 4;
      height = Math.max(3, Math.min(45, height));

      const wall = WALL_COLORS[Math.floor(seed * WALL_COLORS.length) % WALL_COLORS.length];
      const roof = ROOF_COLORS[Math.floor(hash(cx, cz, 7) * ROOF_COLORS.length) % ROOF_COLORS.length];

      ensure(cellOf(cx, cz)).buildings.push({
        ring: safe,
        height,
        wall: [wall[0] * (0.95 + seed * 0.1), wall[1] * (0.95 + seed * 0.1), wall[2] * (0.95 + seed * 0.1)],
        roof,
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
      const style = barrierStyleOf(way.tags);
      if (!style) continue;
      if (way.coords.length < 2) continue;
      const raw = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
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
    return touched.size;
  }

  /** Remove every photo hedge; the OSM barriers stay exactly as they were. */
  clearPhotoBarriers(): void {
    if (this.photoCells.size === 0) return;
    for (const key of this.photoCells) {
      const data = this.data.get(key);
      if (!data) continue;
      data.barriers = data.barriers.filter((item) => !item.photo);
      const cell = this.cells.get(key);
      if (cell) this.removeCell(key, cell);
    }
    this.photoCells.clear();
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

      // Roof: pitched for quadrilateral footprints (most village houses),
      // flat cap otherwise.
      if (ring.length === 4) {
        this.addGableRoof(builder, ring, top, Math.min(3.6, b.height * 0.32), b.roof);
      } else {
        this.addFlatRoof(builder, ring, top, b.roof);
      }

      // Door on the longest wall
      this.addDoor(builder, ring, base, wall);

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
  ): void {
    const p0 = ring[0];
    const p1 = ring[1];
    const p2 = ring[2];
    const p3 = ring[3];
    const dist = (a: WorldPoint, b: WorldPoint) => Math.hypot(b.x - a.x, b.z - a.z);
    const pairA = dist(p0, p1) + dist(p2, p3);
    const pairB = dist(p1, p2) + dist(p3, p0);
    let m0: WorldPoint;
    let m1: WorldPoint;
    if (pairA <= pairB) {
      m0 = { x: (p0.x + p1.x) / 2, z: (p0.z + p1.z) / 2 };
      m1 = { x: (p2.x + p3.x) / 2, z: (p2.z + p3.z) / 2 };
    } else {
      m0 = { x: (p1.x + p2.x) / 2, z: (p1.z + p2.z) / 2 };
      m1 = { x: (p3.x + p0.x) / 2, z: (p3.z + p0.z) / 2 };
    }
    const r0 = new THREE.Vector3(m0.x, top + roofH, m0.z);
    const r1 = new THREE.Vector3(m1.x, top + roofH, m1.z);

    const at = (p: WorldPoint, y = top) => new THREE.Vector3(p.x, y, p.z);

    // Two roof planes
    builder.quad(at(p0), r0, r1, at(p3), [[0, 0], [1, 0], [1, 1], [0, 1]], color, 0, true);
    builder.quad(at(p1), at(p2), r1, r0, [[0, 0], [1, 0], [1, 1], [0, 1]], color, 0, true);
    // Gable ends
    builder.tri(at(p1), at(p0), r0, [[0, 0], [1, 0], [0.5, 1]], color, 0, true);
    builder.tri(at(p2), at(p3), r1, [[0, 0], [1, 0], [0.5, 1]], color, 0, true);
  }

  private addDoor(builder: Builder, ring: WorldPoint[], base: number, wall: RGB): void {
    let best = 0;
    let bestLen = 0;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const len = Math.hypot(q.x - p.x, q.z - p.z);
      if (len > bestLen) {
        bestLen = len;
        best = i;
      }
    }
    if (bestLen < 2.4) return;
    const p = ring[best];
    const q = ring[(best + 1) % ring.length];
    const dirX = (q.x - p.x) / bestLen;
    const dirZ = (q.z - p.z) / bestLen;
    // Inward normal (CCW ring => left normal points inside)
    const nx = -dirZ;
    const nz = dirX;
    const midX = (p.x + q.x) / 2;
    const midZ = (p.z + q.z) / 2;
    const width = 1.05;
    const a = new THREE.Vector3(midX - dirX * width * 0.5 - nx * 0.06, base + 0.02, midZ - dirZ * width * 0.5 - nz * 0.06);
    const b = new THREE.Vector3(a.x, base + 2.1, a.z);
    const c = new THREE.Vector3(midX + dirX * width * 0.5 - nx * 0.06, base + 2.1, midZ + dirZ * width * 0.5 - nz * 0.06);
    const d = new THREE.Vector3(c.x, base + 0.02, c.z);
    const doorColor: RGB = [wall[0] * 0.3, wall[1] * 0.26, wall[2] * 0.22];
    builder.quad(a, b, c, d, [[0, 0], [0, 2.1], [1, 2.1], [1, 0]], doorColor, 0);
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
    const conifer: Array<{ item: TreeItem; y: number }> = [];
    for (const t of trees) {
      const h = this.hf.groundAt(t.x, t.z);
      if (h === null) continue;
      (t.conifer ? conifer : broadleaf).push({ item: t, y: h });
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
        const s = t.scale;
        matrix.compose(
          new THREE.Vector3(t.x, y, t.z),
          new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rot, 0)),
          new THREE.Vector3(s, s, s),
        );
        trunk.setMatrixAt(i, matrix);
        const cScale = new THREE.Vector3(s * 2.1, s * (t.conifer ? 2.6 : 2.0), s * 2.1);
        matrix.compose(
          new THREE.Vector3(t.x, y + (t.conifer ? 1.1 * s : 2.2 * s), t.z),
          new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rot, 0)),
          cScale,
        );
        canopy.setMatrixAt(i, matrix);
        color.setHSL(0.26 + hash(t.x, t.z, 31) * 0.08, 0.35, 0.16 + hash(t.x, t.z, 41) * 0.1);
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
    this.coniferMaterial.dispose();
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

