// Checks for the 3D trees read from the aerial photo: a dark, textured green
// crown becomes a tree, a smooth dark meadow and a pond become none. Pure
// pixels: no browser and no network here.

import { findPhotoTrees } from '../src/treephoto';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`arbres photo : ${message}`);
}

function paint(
  size: number,
  color: (x: number, y: number) => [number, number, number],
): { width: number; height: number; data: Uint8ClampedArray } {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [r, g, b] = color(x, y);
      const k = (y * size + x) * 4;
      data[k] = r;
      data[k + 1] = g;
      data[k + 2] = b;
      data[k + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

export function runTreePhotoChecks(): void {
  // A 64 m square, 1 m per pixel, north-west corner at (-32, -32):
  //  - a round crown around (0, 0), 8 m across, with sunlit and shaded leaves;
  //  - a smooth dark green meadow in the south (uniform, no texture);
  //  - a dark blue pond in the north-west;
  //  - bright grass everywhere else.
  const image = paint(64, (x, y) => {
    const cx = x + 0.5 - 32;
    const cy = y + 0.5 - 32;
    if (Math.hypot(cx, cy) <= 4) return (x + y) % 2 === 0 ? [30, 55, 25] : [45, 80, 38];
    if (y > 48) return [25, 45, 22];
    if (x < 12 && y < 12) return [20, 35, 70];
    return [105, 150, 85];
  });
  const trees = findPhotoTrees(image, -32, -32, 64);
  check(trees.length >= 1, 'aucune couronne détectée');
  const crown = trees.find((t) => Math.hypot(t.x, t.z) < 2);
  check(crown !== undefined, 'la couronne près du centre a été manquée');
  if (crown) {
    check(crown.radius >= 1.6 && crown.radius <= 4.8, `rayon de couronne hors bornes (${crown.radius.toFixed(2)})`);
  }
  check(!trees.some((t) => t.z > 17), 'arbre inventé dans un pré sombre et lisse');
  check(!trees.some((t) => t.x < -20 && t.z < -20), 'arbre inventé sur l’eau');
  for (const t of trees) {
    check(Number.isFinite(t.x) && Number.isFinite(t.z) && Number.isFinite(t.radius), 'arbre non fini');
  }

  // A thin hedge strip 3 m wide and 48 m long: trees stand along its axis.
  // Its mean luminance jumps from one row to the next, like clipped leaves.
  const hedge = paint(64, (x, y) => {
    if (y >= 30 && y <= 32 && x >= 8 && x <= 55) return x % 2 === 0 ? [28, 52, 24] : [46, 78, 38];
    return [110, 150, 90];
  });
  const along = findPhotoTrees(hedge, -32, -32, 64);
  check(along.length >= 3, `rangée d’arbres trop courte (${along.length})`);
  check(along.every((t) => t.z > -2 && t.z < 2), 'arbre hors de la haie');
  check(Math.max(...along.map((t) => t.x)) - Math.min(...along.map((t) => t.x)) >= 24, 'arbres trop serrés');

  // A dark green copse 14 m across is scattered with several trees.
  const copse = paint(64, (x, y) => {
    const d = Math.hypot(x + 0.5 - 20, y + 0.5 - 20);
    if (d <= 11) return (x + y) % 3 === 0 ? [26, 48, 22] : [42, 72, 34];
    return [105, 150, 85];
  });
  const wood = findPhotoTrees(copse, -32, -32, 64);
  check(wood.length >= 3 && wood.length <= 60, `bosquet : ${wood.length} arbres`);

  // Invalid input stays harmless.
  check(findPhotoTrees({ width: 1, height: 1, data: new Uint8ClampedArray(4) }, 0, 0, 10).length === 0, 'image vide acceptée');

  console.log(
    'arbres photo : OK (couronne isolée, pré lisse écarté, eau écartée, rangée d’arbres le long d’une haie, bosquet semé)',
  );
}
