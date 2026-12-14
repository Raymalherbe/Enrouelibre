// Colour of the high slopes: the green of the valley turns to alpine grass,
// then to scree and rock with height, and the highest ground keeps snow in its
// hollows. The same rules colour the near terrain and the distant massifs, so
// the two meshes meet with one skyline instead of two palettes.

type RGB = [number, number, number];

/** High pasture: olive grass, dry and less saturated than the valley. */
const MEADOW: RGB = [0.44, 0.45, 0.27];
/** Scree and bare rock on the high faces. */
const ROCK: RGB = [0.46, 0.44, 0.41];
/** Old snow: a little blue, never pure white in the sun. */
const SNOW: RGB = [0.9, 0.93, 0.97];

function hash(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

function smoothstep(a: number, b: number, v: number): number {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Share of alpine grass at this height, with broad patches of one or other. */
function alpineGrassMix(h: number, x: number, z: number): number {
  const patch = 0.55 + 0.35 * hash(Math.round(x / 53), Math.round(z / 47));
  return smoothstep(1150, 2150, h) * patch;
}

/** Rock and scree: more with height, more on steep faces, never a flat band. */
function alpineRockMix(h: number, x: number, z: number, steep: number): number {
  const patch = 0.3 + 0.5 * hash(Math.round(x / 31), Math.round(z / 37));
  const high = smoothstep(1500, 2550, h) * patch;
  const slope = smoothstep(34, 85, steep) * smoothstep(700, 1600, h);
  return Math.min(1, high + slope * (1 - high));
}

/** Snow above the summer snow line: patchy, and it holds on gentler faces. */
function alpineSnowMix(h: number, x: number, z: number, steep: number): number {
  const patch = 0.25 + 0.65 * hash(Math.round(x / 61), Math.round(z / 43));
  const flat = Math.max(0.12, 1 - steep / 150);
  return smoothstep(2450, 3000, h) * patch * flat;
}

/**
 * Apply the high-slope colours to a ground colour. Below the tree line the
 * mixes are zero, so the valley, the coast and the fields keep their palette.
 */
export function alpineGround(
  base: RGB,
  h: number,
  x: number,
  z: number,
  steep: number,
  bare = false,
): RGB {
  let [r, g, b] = base;

  // A mapped rock face or scree field keeps its own colour: the alpine grass
  // must not paint it green just because the summit is below the grass line.
  const grass = bare ? 0 : alpineGrassMix(h, x, z);
  r += (MEADOW[0] - r) * grass;
  g += (MEADOW[1] - g) * grass;
  b += (MEADOW[2] - b) * grass;

  const rock = alpineRockMix(h, x, z, steep);
  r += (ROCK[0] - r) * rock;
  g += (ROCK[1] - g) * rock;
  b += (ROCK[2] - b) * rock;

  const snow = alpineSnowMix(h, x, z, steep);
  r += (SNOW[0] - r) * snow;
  g += (SNOW[1] - g) * snow;
  b += (SNOW[2] - b) * snow;

  return [
    Math.min(1, Math.max(0, r)),
    Math.min(1, Math.max(0, g)),
    Math.min(1, Math.max(0, b)),
  ];
}
