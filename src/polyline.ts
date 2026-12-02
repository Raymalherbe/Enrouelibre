// Polyline helpers shared by the road ribbons, the bridge decks and the
// barrier walls: all three need the same resampling so their vertices line up
// along the same geometry instead of each re-inventing the walk.

import { WorldPoint } from './geo';

/** Resample a polyline at a fixed spacing, keeping both ends. */
export function resamplePolyline(points: WorldPoint[], step: number): WorldPoint[] {
  if (points.length === 0) return [];
  const out: WorldPoint[] = [{ ...points[0] }];
  let carry = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const segLen = Math.hypot(b.x - a.x, b.z - a.z);
    if (segLen < 1e-4) continue;
    let d = step - carry;
    while (d <= segLen) {
      const t = d / segLen;
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
      d += step;
    }
    carry = segLen - (d - step);
  }
  const last = points[points.length - 1];
  const tail = out[out.length - 1];
  if (Math.hypot(last.x - tail.x, last.z - tail.z) > 0.5) out.push({ ...last });
  return out;
}

/** Unit tangent at sample i, from its neighbours (clamped at both ends). */
export function tangentAt(points: { x: number; z: number }[], i: number): { x: number; z: number } {
  const prev = points[Math.max(0, i - 1)];
  const next = points[Math.min(points.length - 1, i + 1)];
  let tx = next.x - prev.x;
  let tz = next.z - prev.z;
  const len = Math.hypot(tx, tz) || 1;
  tx /= len;
  tz /= len;
  return { x: tx, z: tz };
}
