// Land cover from OSM tags, used for terrain colouring and vegetation scatter.
// Polygons are indexed with a bounding box so point tests stay cheap.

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

export class LandCover {
  readonly areas: AreaPoly[];

  constructor(areas: AreaPoly[]) {
    // Bigger polygons win when they overlap (a forest containing a meadow).
    this.areas = areas.sort((a, b) => b.area - a.area);
  }

  static build(rawAreas: RawWay[], proj: LocalProjection): LandCover {
    const areas: AreaPoly[] = [];
    for (const way of rawAreas) {
      const cls = surfaceOf(way.tags);
      if (!cls) continue;
      const ring = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      if (ring.length < 3) continue;
      const bbox = bboxOf(ring);
      const area = (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]);
      if (area < 30) continue;
      areas.push({ id: areas.length, ring, surface: cls.surface, bbox, area });
    }
    return new LandCover(areas);
  }

  /** Surface id at a world position, or -1 when unknown. */
  at(x: number, z: number): number {
    for (const a of this.areas) {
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
