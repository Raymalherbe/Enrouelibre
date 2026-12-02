// Geodesy helpers + local tangent plane projection.
// World convention: x = east (m), y = up (m), z = south (m).
// A heading of 0 deg is north (-z), 90 deg is east (+x).

export const EARTH_RADIUS = 6371008.8;
export const DEG = Math.PI / 180;

export interface GeoPoint {
  lon: number;
  lat: number;
}

export interface WorldPoint {
  x: number;
  z: number;
}

export class LocalProjection {
  readonly lon0: number;
  readonly lat0: number;
  private readonly kx: number;
  private readonly kz: number;

  constructor(lon0: number, lat0: number) {
    this.lon0 = lon0;
    this.lat0 = lat0;
    this.kx = EARTH_RADIUS * DEG * Math.cos(lat0 * DEG);
    this.kz = EARTH_RADIUS * DEG;
  }

  toWorld(lon: number, lat: number): WorldPoint {
    return { x: (lon - this.lon0) * this.kx, z: -(lat - this.lat0) * this.kz };
  }

  toGeo(x: number, z: number): GeoPoint {
    return { lon: this.lon0 + x / this.kx, lat: this.lat0 - z / this.kz };
  }
}

export function haversine(a: GeoPoint, b: GeoPoint): number {
  const dLat = (b.lat - a.lat) * DEG;
  const dLon = (b.lon - a.lon) * DEG;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * DEG) * Math.cos(b.lat * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Initial bearing from a to b, degrees in [0, 360). */
export function bearing(a: GeoPoint, b: GeoPoint): number {
  const φ1 = a.lat * DEG;
  const φ2 = b.lat * DEG;
  const Δλ = (b.lon - a.lon) * DEG;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return normDeg(Math.atan2(y, x) / DEG);
}

/** Bearing of a local (x, z) vector, degrees in [0, 360). */
export function bearingXZ(dx: number, dz: number): number {
  return normDeg(Math.atan2(dx, -dz) / DEG);
}

export function normDeg(d: number): number {
  return ((d % 360) + 360) % 360;
}

/** Signed shortest difference a - b, in (-180, 180]. */
export function angleDiffDeg(a: number, b: number): number {
  let d = normDeg(a - b);
  if (d > 180) d -= 360;
  return d;
}

export function wrapPi(a: number): number {
  let x = a;
  while (x > Math.PI) x -= Math.PI * 2;
  while (x < -Math.PI) x += Math.PI * 2;
  return x;
}

/** Yaw (radians) for a Three.js object whose local forward is -Z. */
export function yawForBearing(bearingDeg: number): number {
  return -bearingDeg * DEG;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Frame-rate independent exponential smoothing. */
export function damp(current: number, target: number, lambda: number, dt: number): number {
  return lerp(current, target, 1 - Math.exp(-lambda * dt));
}

/**
 * Frame-rate independent smoothing of an angle, along the shortest arc.
 * Angles are in DEGREES, like every bearing in this project: mixing radians in
 * here made the rider crawl back into line (0.5 deg per frame) instead of
 * following the road, which is what made the bike look sideways in bends.
 */
export function dampAngle(current: number, target: number, lambda: number, dt: number): number {
  return current + angleDiffDeg(target, current) * (1 - Math.exp(-lambda * dt));
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
