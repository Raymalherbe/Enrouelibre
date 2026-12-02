// Pure geometry for the chase-camera collision.
//
// Buildings are streamed as one merged mesh per cell, so raycasting them every
// frame would walk thousands of triangles. Instead each building is reduced to
// an axis-aligned world-space box and the camera only tests the segment between
// the rider's head and the wanted camera position. This module has no Three.js
// dependency, which lets the headless test cover the clamping maths directly.

/** Keep-out distance around a façade, in metres. */
export const CAMERA_MARGIN = 0.55;
/** Never push the camera closer than this fraction of the wanted distance. */
export const MIN_CAMERA_FRACTION = 0.2;

export interface BuildingBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

/**
 * Entry parameter (0..1) of the segment a->b into the margin-expanded box, or
 * null when the segment misses it. A segment starting inside the box yields 0.
 */
export function segmentEntry(
  box: BuildingBox,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  margin: number,
): number | null {
  let t0 = 0;
  let t1 = 1;

  const clip = (start: number, delta: number, lo: number, hi: number): boolean => {
    if (Math.abs(delta) < 1e-9) return start >= lo && start <= hi;
    let near = (lo - start) / delta;
    let far = (hi - start) / delta;
    if (near > far) {
      const swap = near;
      near = far;
      far = swap;
    }
    if (near > t0) t0 = near;
    if (far < t1) t1 = far;
    return t0 <= t1;
  };

  if (!clip(ax, bx - ax, box.minX - margin, box.maxX + margin)) return null;
  if (!clip(ay, by - ay, box.minY - margin, box.maxY + margin)) return null;
  if (!clip(az, bz - az, box.minZ - margin, box.maxZ + margin)) return null;
  return t0;
}

/**
 * Nearest building face between two points, as a 0..1 fraction of the segment,
 * or null when the line of sight is clear. Boxes already containing the start
 * point are skipped: they would otherwise pin the camera to the rider.
 */
export function firstBlocked(
  boxes: readonly BuildingBox[],
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  margin = 0.5,
): number | null {
  const loX = Math.min(ax, bx) - margin;
  const hiX = Math.max(ax, bx) + margin;
  const loY = Math.min(ay, by) - margin;
  const hiY = Math.max(ay, by) + margin;
  const loZ = Math.min(az, bz) - margin;
  const hiZ = Math.max(az, bz) + margin;

  let best: number | null = null;
  for (const box of boxes) {
    // Broad phase: the segment's bounding box must touch the building.
    if (box.maxX < loX || box.minX > hiX) continue;
    if (box.maxY < loY || box.minY > hiY) continue;
    if (box.maxZ < loZ || box.minZ > hiZ) continue;
    const t = segmentEntry(box, ax, ay, az, bx, by, bz, margin);
    if (t === null || t <= 0.02) continue;
    if (best === null || t < best) best = t;
  }
  return best;
}

export interface Point3 {
  x: number;
  y: number;
  z: number;
}

/**
 * Wanted camera position, pulled in front of the first building between the
 * rider and that position. Wall faces keep a margin so near clipping planes and
 * the wall itself never fill the screen.
 *
 * Shorter than the minimum framing distance, the camera slides *up* the wall
 * rather than backing through it: the wall is closer than that minimum, so
 * keeping the fraction would bury the camera inside the façade and fill the
 * screen with a wall.
 */
export function cameraPoint(
  boxes: readonly BuildingBox[],
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  margin = CAMERA_MARGIN,
): Point3 {
  const hit = firstBlocked(boxes, ax, ay, az, bx, by, bz, margin);
  if (hit === null) return { x: bx, y: by, z: bz };

  const distance = Math.hypot(bx - ax, by - ay, bz - az);
  const safe = Math.max(0.02, hit - margin / Math.max(distance, 0.001));
  if (safe >= MIN_CAMERA_FRACTION) {
    return {
      x: ax + (bx - ax) * safe,
      y: ay + (by - ay) * safe,
      z: az + (bz - az) * safe,
    };
  }

  const ground = Math.hypot(bx - ax, bz - az);
  const keepX = ax + (bx - ax) * safe;
  const keepZ = az + (bz - az) * safe;
  const reach = MIN_CAMERA_FRACTION * distance;
  const horizontal = ground * safe;
  const rise = Math.sqrt(Math.max(0, reach * reach - horizontal * horizontal));
  return {
    x: keepX,
    y: ay + rise * (by >= ay ? 1 : -1),
    z: keepZ,
  };
}
