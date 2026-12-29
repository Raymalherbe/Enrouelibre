// The climb the rider is on: which side of a nearby col he is riding up, how
// much is left, the profile ahead and the grade under his wheels.

import { altitudeAtDistance, ColInfo, ColPoint, isClimbSide, nextKmGrade } from './cols';
import { angleDiffDeg, bearing, clamp, GeoPoint } from './geo';

export interface ClimbProfilePoint {
  /** Distance from the foot, in metres. */
  d: number;
  ele: number;
}

/** The climb under the rider, ready for the HUD. */
export interface ClimbState {
  /** Stable key of the climb: col, side and length. */
  key: string;
  name: string;
  /** Total length of the climb, in metres. */
  length: number;
  /** Distance covered from the foot, in metres. */
  done: number;
  /** Distance left to the summit, in metres. */
  remaining: number;
  /** Height left to climb, in metres. */
  gainLeft: number;
  /** Average grade of what is left, in percent. */
  avgLeft: number;
  /** Average grade of the next kilometre, in percent. */
  nextKm: number;
  /** Grade of the next hundred metres ahead of the rider, in percent. */
  grade: number;
  /** Altitude of the rider on the profile, in metres. */
  ele: number;
  /** Sampled profile from foot to summit. */
  profile: ClimbProfilePoint[];
}

const METRES_PER_DEG = 111_320;
/** Widest gap between the rider and the climb road, in metres. */
const MATCH_RADIUS = 35;
/** Largest gap between the rider's altitude and the profile altitude, in metres. */
const ELE_TOLERANCE = 40;
/** Heading gap allowed between the rider and the uphill road, in degrees. */
const HEADING_TOLERANCE = 60;
/** Distance ahead used to read the uphill direction, in metres. */
const LOOK_AHEAD = 40;
/** Under this distance to the summit the climb is over. */
const MIN_LEFT = 25;
/** Most points drawn in the profile. */
const PROFILE_SAMPLE = 64;
/** Length of the stretch ahead whose grade colours the rider's dot, in metres. */
const GRADE_SPAN = 100;
/** Grade range of the colour scale: green up to GRADE_GREEN, red from GRADE_RED. */
const GRADE_GREEN = 2;
const GRADE_RED = 11;

/** Direction of the climb ahead of profile point `i`, or null when unknown. */
function uphillHeading(points: readonly ColPoint[], i: number): number | null {
  const here = points[i];
  for (let k = i + 1; k < points.length; k++) {
    if (points[k].d - here.d >= LOOK_AHEAD) return bearing(here, points[k]);
  }
  for (let k = i - 1; k >= 0; k--) {
    if (here.d - points[k].d >= LOOK_AHEAD) return bearing(points[k], here);
  }
  // Short climb: use the whole profile.
  if (i + 1 < points.length) return bearing(here, points[points.length - 1]);
  return i > 0 ? bearing(points[0], here) : null;
}

/** Evenly spaced foot-to-summit sample of the profile, for the chart. */
function sampleProfile(points: readonly ColPoint[], length: number): ClimbProfilePoint[] {
  const count = Math.min(PROFILE_SAMPLE, Math.max(2, points.length));
  const profile: ClimbProfilePoint[] = [];
  for (let k = 0; k < count; k++) {
    const d = (length * k) / (count - 1);
    profile.push({ d, ele: altitudeAtDistance(points, d) });
  }
  return profile;
}

/** Grade of the next hundred metres (or what is left) at `d`, in percent. */
function gradeAhead(points: readonly ColPoint[], d: number, length: number): number {
  const from = clamp(d, 0, length);
  const to = Math.min(length, from + GRADE_SPAN);
  const span = to - from;
  if (span < 1) return 0;
  return (100 * (altitudeAtDistance(points, to) - altitudeAtDistance(points, from))) / span;
}

/**
 * Colour hue of a grade: 105 (green) at 2 % and below, 0 (red) at 11 % and
 * above, yellow and orange in between.
 */
export function gradeHue(grade: number): number {
  return 105 * (1 - clamp((grade - GRADE_GREEN) / (GRADE_RED - GRADE_GREEN), 0, 1));
}

/** CSS colour of a grade, from green (gentle) to red (very steep). */
export function gradeColor(grade: number): string {
  return `hsl(${Math.round(gradeHue(grade))} 85% 58%)`;
}

/**
 * The climb the rider is on, or null when he is off the climbs, going down,
 * or close enough to the summit that the climb is done. A rider is on a climb
 * when his position lies on the profile road, his altitude matches the
 * profile and he heads uphill along it.
 */
export function findClimb(
  cols: readonly ColInfo[],
  at: GeoPoint,
  heading: number,
  altitude: number | null,
): ClimbState | null {
  const kx = METRES_PER_DEG * Math.cos((at.lat * Math.PI) / 180);
  const kz = METRES_PER_DEG;
  const near = MATCH_RADIUS + 15;
  let best: ClimbState | null = null;
  let bestOffset = MATCH_RADIUS;
  for (const col of cols) {
    for (let si = 0; si < col.sides.length; si++) {
      const side = col.sides[si];
      const pts = side.points;
      if (pts.length < 2 || !isClimbSide(side.length, side.gain)) continue;
      const summit = pts[pts.length - 1].ele;
      for (let i = 0; i + 1 < pts.length; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const ax = (a.lon - at.lon) * kx;
        const az = -(a.lat - at.lat) * kz;
        if (Math.abs(ax) > near || Math.abs(az) > near) continue;
        const vx = (b.lon - a.lon) * kx;
        const vz = -(b.lat - a.lat) * kz;
        const len2 = vx * vx + vz * vz;
        const raw = len2 > 1e-9 ? -(ax * vx + az * vz) / len2 : 0;
        // Past the end of this piece of road: the next one, or the summit,
        // is where the rider is. Without this a point behind him stays matched
        // after the gate below refuses the road under his wheels.
        if (raw > 1) continue;
        const t = clamp(raw, 0, 1);
        const off = Math.hypot(ax + vx * t, az + vz * t);
        if (off > bestOffset) continue;
        const d = a.d + (b.d - a.d) * t;
        const remaining = side.length - d;
        if (remaining < MIN_LEFT) continue;
        const ele = a.ele + (b.ele - a.ele) * t;
        if (altitude !== null && Math.abs(altitude - ele) > ELE_TOLERANCE) continue;
        // A flat finish is over before the last metres: the climb ends where
        // less than a metre of gain is left.
        const gainLeft = summit - ele;
        if (gainLeft < 1) continue;
        const up = uphillHeading(pts, t >= 0.5 ? i + 1 : i);
        if (up === null || Math.abs(angleDiffDeg(heading, up)) > HEADING_TOLERANCE) continue;
        bestOffset = off;
        best = {
          key: `${col.id}:${si}:${Math.round(side.length)}`,
          name: col.name,
          length: side.length,
          done: d,
          remaining,
          gainLeft,
          avgLeft: (100 * gainLeft) / Math.max(1, remaining),
          nextKm: nextKmGrade(side, d),
          grade: gradeAhead(pts, d, side.length),
          ele,
          profile: sampleProfile(pts, side.length),
        };
      }
    }
  }
  return best;
}
