// Terrain height sampling shared by the terrain mesh, the roads, the props and
// the rider: everything must read the same DEM so nothing floats or sinks.

import { ElevationService } from './elevation';
import { GeoPoint, LocalProjection, bearingXZ } from './geo';

export class HeightField {
  constructor(
    private elev: ElevationService,
    private proj: LocalProjection,
  ) {}

  /** Ground height in metres, or null when the DEM tile is missing. */
  at(x: number, z: number): number | null {
    const geo = this.proj.toGeo(x, z);
    return this.elev.sample(geo.lon, geo.lat);
  }

  atOrZero(x: number, z: number): number {
    return this.at(x, z) ?? 0;
  }

  geoAt(x: number, z: number): GeoPoint {
    return this.proj.toGeo(x, z);
  }

  /** Make sure the DEM covers a disc of `radius` metres around a world point. */
  async ensure(x: number, z: number, radius: number): Promise<void> {
    const geo = this.proj.toGeo(x, z);
    await this.elev.loadArea(geo.lon, geo.lat, radius);
  }

  /** Slope in percent along a heading (positive uphill). */
  slope(x: number, z: number, bearingDeg: number): number {
    const step = 6;
    const rad = (bearingDeg * Math.PI) / 180;
    const dx = Math.sin(rad) * step;
    const dz = -Math.cos(rad) * step;
    const a = this.at(x + dx, z + dz);
    const b = this.at(x - dx, z - dz);
    if (a === null || b === null) return 0;
    return (100 * (a - b)) / (2 * step);
  }

  /** Gradient magnitude in percent (used for colouring steep rock faces). */
  steepness(x: number, z: number, step = 8): number {
    const h = this.at(x, z);
    if (h === null) return 0;
    const hx = this.at(x + step, z);
    const hz = this.at(x, z + step);
    if (hx === null || hz === null) return 0;
    return (100 * Math.hypot(hx - h, hz - h)) / step;
  }

  /** Tilt of the ground surface along a heading, in radians (positive = uphill). */
  pitch(x: number, z: number, bearingDeg: number): number {
    return Math.atan(this.slope(x, z, bearingDeg) / 100);
  }
}

/** Bearing of the vector between two world points (degrees). */
export function headingBetween(x0: number, z0: number, x1: number, z1: number): number {
  return bearingXZ(x1 - x0, z1 - z0);
}
