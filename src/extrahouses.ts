// Houses measured on the IGN orthophoto that neither OpenStreetMap nor IGN
// BD TOPO maps. They are handed to the map tiles as ordinary OSM-like building
// ways, so they stream, collide and cast shadows like every other house.
//
// 22 route de Négreville, Le Poiré (Morville), right next to number 19: the
// footprint below was read on the IGN BD ORTHO photo around the neighbour's
// house (single storey, pale render, slate hipped roof, about 13.4 m × 8.2 m).

import type { BBox, RawWay } from './osm';

/** Fixed id of the photo-measured house (also used by REAL_HOUSES). */
export const PHOTO_HOUSE_ID = 900000022;

/** Origin of the local frame: number 19, the same as SITE_19 in details.ts. */
const ORIGIN_LAT = 49.47712;
const ORIGIN_LON = -1.52265;
/** Metres per degree of latitude on the Earth radius of LocalProjection. */
const M_PER_DEG = 111_194.926_644_558_74;
const M_PER_DEG_LON = M_PER_DEG * Math.cos((ORIGIN_LAT * Math.PI) / 180);

/** Footprint corners in plan metres from the origin: x east, z south. */
export const NEIGHBOUR_FOOTPRINT: ReadonlyArray<readonly [number, number]> = [
  [35.97, 27.98],
  [40.23, 20.98],
  [28.83, 14.02],
  [24.57, 20.98],
];

export interface PhotoHouse {
  id: number;
  /** Wall height under the eaves, in metres. */
  height: number;
  ring: ReadonlyArray<{ lat: number; lon: number }>;
}

function toGeo(x: number, z: number): { lat: number; lon: number } {
  return { lat: ORIGIN_LAT - z / M_PER_DEG, lon: ORIGIN_LON + x / M_PER_DEG_LON };
}

export const PHOTO_HOUSES: readonly PhotoHouse[] = [
  {
    id: PHOTO_HOUSE_ID,
    height: 3.0,
    ring: NEIGHBOUR_FOOTPRINT.map(([x, z]) => toGeo(x, z)),
  },
];

/**
 * Photo-measured houses whose footprint touches a map tile. They come as
 * ordinary building ways: the tile cache stays untouched and the accumulator
 * already drops ways seen twice, so a tile crossing the house adds it once.
 */
export function photoHouseWays(bounds: BBox): RawWay[] {
  const out: RawWay[] = [];
  for (const house of PHOTO_HOUSES) {
    const inside = house.ring.some(
      (p) =>
        p.lat >= bounds.south &&
        p.lat <= bounds.north &&
        p.lon >= bounds.west &&
        p.lon <= bounds.east,
    );
    if (!inside) continue;
    out.push({
      id: house.id,
      tags: {
        building: 'house',
        height: String(house.height),
        'source:geometry': 'photo aérienne IGN',
      },
      coords: house.ring.map((p) => ({ lat: p.lat, lon: p.lon })),
    });
  }
  return out;
}
