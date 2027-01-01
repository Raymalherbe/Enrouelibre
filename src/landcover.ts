// Land cover from OSM tags, used for terrain colouring and vegetation scatter.
// Polygons are indexed by a grid of cells so point tests stay cheap.

import { LocalProjection, WorldPoint } from './geo';
import { RawWay } from './osm';

export const SURFACE = {
  Grass: 0,
  Forest: 1,
  Farm: 2,
  Water: 3,
  Urban: 4,
  Rock: 5,
  Sand: 6,
  Asphalt: 7,
} as const;

export interface AreaPoly {
  id: number;
  ring: WorldPoint[];
  surface: number;
  bbox: [number, number, number, number];
  area: number;
}

function surfaceOf(tags: Record<string, string>): { surface: number; priority: number } | null {
  const { natural, landuse, leisure, amenity, place, waterway } = tags;

  // Order matters: most specific first.
  if (natural === 'water' || waterway === 'riverbank' || landuse === 'reservoir' || landuse === 'basin') {
    return { surface: SURFACE.Water, priority: 100 };
  }
  if (natural === 'wood' || landuse === 'forest') return { surface: SURFACE.Forest, priority: 90 };
  if (natural === 'scrub' || natural === 'heath' || natural === 'grassland')
    return { surface: SURFACE.Grass, priority: 70 };
  if (natural === 'bare_rock' || natural === 'scree' || natural === 'cliff' || landuse === 'quarry')
    return { surface: SURFACE.Rock, priority: 80 };
  if (natural === 'sand' || natural === 'beach') return { surface: SURFACE.Sand, priority: 80 };
  if (landuse === 'farmland' || landuse === 'orchard' || landuse === 'vineyard' || landuse === 'meadow')
    return { surface: landuse === 'farmland' ? SURFACE.Farm : SURFACE.Grass, priority: 60 };
  if (landuse === 'residential' || landuse === 'commercial' || landuse === 'industrial' || landuse === 'retail')
    return { surface: SURFACE.Urban, priority: 50 };
  if (amenity === 'parking') return { surface: SURFACE.Asphalt, priority: 55 };
  if (leisure === 'park' || leisure === 'garden' || leisure === 'pitch' || leisure === 'nature_reserve')
    return { surface: SURFACE.Grass, priority: 40 };
  if (place === 'city' || place === 'town' || place === 'village' || place === 'hamlet')
    return { surface: SURFACE.Urban, priority: 20 };
  return null;
}

function bboxOf(ring: WorldPoint[]): [number, number, number, number] {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const p of ring) {
    if (p.x < minX) minX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.x > maxX) maxX = p.x;
    if (p.z > maxZ) maxZ = p.z;
  }
  return [minX, minZ, maxX, maxZ];
}

export function pointInRing(x: number, z: number, ring: WorldPoint[]): boolean {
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

/** Grid cell of the land cover index, in metres. */
const COVER_CELL = 256;

function coverKey(cx: number, cz: number): number {
  return cx * 100003 + cz;
}

export class LandCover {
  readonly areas: AreaPoly[];
  private cells = new Map<number, number[]>();

  constructor(areas: AreaPoly[]) {
    this.areas = areas;
    this.reindex();
  }

  /**
   * Bigger polygons win when they overlap (a forest containing a meadow), and
   * each polygon is listed in the cells its bounding box touches: a point test
   * then reads the few polygons of its cell instead of walking every wood and
   * meadow of the whole region on each terrain vertex.
   */
  private reindex(): void {
    this.areas.sort((a, b) => b.area - a.area);
    this.cells.clear();
    for (let i = 0; i < this.areas.length; i++) {
      const [minX, minZ, maxX, maxZ] = this.areas[i].bbox;
      const x0 = Math.floor(minX / COVER_CELL);
      const x1 = Math.floor(maxX / COVER_CELL);
      const z0 = Math.floor(minZ / COVER_CELL);
      const z1 = Math.floor(maxZ / COVER_CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const key = coverKey(cx, cz);
          const list = this.cells.get(key);
          if (list) list.push(i);
          else this.cells.set(key, [i]);
        }
      }
    }
  }

  /**
   * Add the land-cover polygons of a new tile to the existing cover, in place:
   * the terrain and details layers share this object, so the next chunks see
   * the new woods and fields without rebuilding the ones already drawn.
   */
  addRawAreas(rawAreas: RawWay[], proj: LocalProjection): number {
    let added = 0;
    for (const way of rawAreas) {
      const cls = surfaceOf(way.tags);
      if (!cls) continue;
      const ring = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      if (ring.length < 3) continue;
      const bbox = bboxOf(ring);
      const area = (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]);
      if (area < 30) continue;
      this.areas.push({ id: this.areas.length + added, ring, surface: cls.surface, bbox, area });
      added++;
    }
    if (added > 0) this.reindex();
    return added;
  }

  static build(rawAreas: RawWay[], proj: LocalProjection): LandCover {
    const cover = new LandCover([]);
    cover.addRawAreas(rawAreas, proj);
    return cover;
  }

  /**
   * Drop the polygons that lie wholly outside a disc around a world point.
   * The cover only colours the ground near the rider and the far relief around
   * it (see `distant.ts`): woods and fields far behind are not needed any more.
   * Returns the number of polygons removed.
   */
  retain(centerX: number, centerZ: number, radius: number): number {
    const keep = Math.max(0, radius);
    const kept = this.areas.filter((area) => {
      const [minX, minZ, maxX, maxZ] = area.bbox;
      const gapX = Math.max(minX - centerX, 0, centerX - maxX);
      const gapZ = Math.max(minZ - centerZ, 0, centerZ - maxZ);
      return Math.hypot(gapX, gapZ) <= keep;
    });
    if (kept.length === this.areas.length) return 0;
    const dropped = this.areas.length - kept.length;
    this.areas.length = 0;
    this.areas.push(...kept);
    this.reindex();
    return dropped;
  }

  /** Surface id at a world position, or -1 when unknown. */
  at(x: number, z: number): number {
    const list = this.cells.get(
      coverKey(Math.floor(x / COVER_CELL), Math.floor(z / COVER_CELL)),
    );
    if (!list) return -1;
    for (const index of list) {
      const a = this.areas[index];
      const [minX, minZ, maxX, maxZ] = a.bbox;
      if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
      if (pointInRing(x, z, a.ring)) return a.surface;
    }
    return -1;
  }

  withSurface(surface: number): AreaPoly[] {
    return this.areas.filter((a) => a.surface === surface);
  }

  waterAreas(): AreaPoly[] {
    return this.areas.filter((a) => a.surface === SURFACE.Water);
  }
}
