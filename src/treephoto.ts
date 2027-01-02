// 3D trees read from the aerial photo: the orthophoto shows tree crowns, tree
// rows and copses flattened on the ground. A dark, textured green patch is a
// canopy; a smooth dark green field is not. Each component of dark green cells
// is measured (size, shape, local roughness) and turned into one tree, a line
// of trees along a hedge, or a scatter of trees in a wood, at its real place.
//
// Pure maths on pixels: the browser hands the sharp photo canvas, the headless
// tests hand a synthetic image. No network and no Three.js here.

/** A tree planted where the photo shows a crown. World metres in the local frame. */
export interface PhotoTree {
  x: number;
  z: number;
  /** Crown radius in metres (half the visible canopy). */
  radius: number;
}

/** Pixel image read from the photo canvas (or built by a test). */
export interface PhotoPixels {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}

/** Canopy pixels: dark green, neither black shadow nor bright lawn. */
const MIN_LUM = 10;
const MAX_LUM = 118;
const MIN_GREEN_OVER_RED = 2.5;
const MIN_GREEN_OVER_BLUE = 2;
/** Smallest dark patch kept, in square metres. */
const MIN_AREA = 6;
/**
 * A canopy has sunlit and shaded leaves next to each other: its luminance
 * jumps between neighbours. A meadow or a lawn is smooth (roughness under 5).
 */
const MIN_ROUGHNESS = 7;
/** Biggest single-crown patch (a round crown about 14.7 m across). */
const SINGLE_MAX = 170;
/** Biggest wood patch that is scattered with trees (a small copse). */
const WOOD_MAX = 1600;
/** Two trees along a hedge line every this many metres. */
const LINE_STEP = 12;
/** Spacing of the trees scattered inside a copse, in metres. */
const WOOD_STEP = 6;
/** Hard cap on planted trees per scan: a scan must stay cheap on a phone. */
const MAX_TREES = 900;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/**
 * Find the tree crowns of one photo square. `x0`, `z0` are the world
 * coordinates of the north-west corner of the square and `span` its side in
 * metres. The image is read on a grid of about one metre cells: the same code
 * serves a z18 photo 512 m wide and a tiny test image.
 */
export function findPhotoTrees(
  pixels: PhotoPixels,
  x0: number,
  z0: number,
  span: number,
  maxTrees = MAX_TREES,
): PhotoTree[] {
  const { width, height, data } = pixels;
  if (width < 2 || height < 2 || span <= 0 || data.length < width * height * 4) return [];
  const cols = clamp(Math.round(span), 16, 640);
  const cell = span / cols;
  const rows = cols;
  const total = cols * rows;
  const lum = new Float32Array(total);
  const mask = new Uint8Array(total);
  const sx = width / cols;
  const sy = height / rows;
  const half = 0.28;

  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      let r = 0;
      let g = 0;
      let b = 0;
      // Four samples per cell keep the local contrast of the canopy: a single
      // sample would average a sunlit leaf with its shadow away.
      for (const [du, dv] of [
        [-half, -half],
        [half, -half],
        [-half, half],
        [half, half],
      ] as const) {
        const u = clamp(Math.floor((i + 0.5 + du) * sx), 0, width - 1);
        const v = clamp(Math.floor((j + 0.5 + dv) * sy), 0, height - 1);
        const k = (v * width + u) * 4;
        r += data[k];
        g += data[k + 1];
        b += data[k + 2];
      }
      r /= 4;
      g /= 4;
      b /= 4;
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      const idx = j * cols + i;
      lum[idx] = l;
      if (
        l > MIN_LUM &&
        l < MAX_LUM &&
        g > r + MIN_GREEN_OVER_RED &&
        g >= b + MIN_GREEN_OVER_BLUE
      ) {
        mask[idx] = 1;
      }
    }
  }

  const trees: PhotoTree[] = [];
  const seen = new Uint8Array(total);
  const stack: number[] = [];
  const cells: number[] = [];
  const atWorld = (i: number, j: number): [number, number] => [
    x0 + (i + 0.5) * cell,
    z0 + (j + 0.5) * cell,
  ];
  const push = (x: number, z: number, radius: number): void => {
    if (trees.length < maxTrees) trees.push({ x, z, radius });
  };

  for (let start = 0; start < total && trees.length < maxTrees; start++) {
    if (!mask[start] || seen[start]) continue;
    // Flood fill of one dark green component.
    cells.length = 0;
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    let minI = cols;
    let maxI = 0;
    let minJ = rows;
    let maxJ = 0;
    while (stack.length > 0) {
      const idx = stack.pop()!;
      cells.push(idx);
      const i = idx % cols;
      const j = (idx - i) / cols;
      if (i < minI) minI = i;
      if (i > maxI) maxI = i;
      if (j < minJ) minJ = j;
      if (j > maxJ) maxJ = j;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if (di === 0 && dj === 0) continue;
          const ni = i + di;
          const nj = j + dj;
          if (ni < 0 || nj < 0 || ni >= cols || nj >= rows) continue;
          const nidx = nj * cols + ni;
          if (mask[nidx] && !seen[nidx]) {
            seen[nidx] = 1;
            stack.push(nidx);
          }
        }
      }
    }
    const area = cells.length * cell * cell;
    if (area < MIN_AREA) continue;

    // Local roughness: mean luminance jump between 4-neighbours of the patch.
    let diff = 0;
    let pairs = 0;
    let sumI = 0;
    let sumJ = 0;
    for (const idx of cells) {
      const i = idx % cols;
      const j = (idx - i) / cols;
      sumI += i;
      sumJ += j;
      if (i + 1 < cols && mask[idx + 1]) {
        diff += Math.abs(lum[idx] - lum[idx + 1]);
        pairs++;
      }
      if (j + 1 < rows && mask[idx + cols]) {
        diff += Math.abs(lum[idx] - lum[idx + cols]);
        pairs++;
      }
    }
    const roughness = pairs > 0 ? diff / pairs : 0;
    if (roughness < MIN_ROUGHNESS) continue;

    const cx = sumI / cells.length;
    const cy = sumJ / cells.length;
    const w = maxI - minI + 1;
    const h = maxJ - minJ + 1;
    const elongation = Math.max(w, h) / Math.max(1, Math.min(w, h));
    const fill = cells.length / (w * h);

    if (area <= SINGLE_MAX && elongation <= 3.2 && fill >= 0.28 && Math.min(w, h) >= 2) {
      // One round crown (or a small clump): a tree at its centre.
      const [x, z] = atWorld(cx, cy);
      push(x, z, clamp(Math.sqrt(area / Math.PI) + 0.5, 1.6, 4.8));
      continue;
    }

    if (area <= SINGLE_MAX) {
      // A thin dark strip: a hedge or a tree row. Trees stand along its axis.
      let sxx = 0;
      let syy = 0;
      let sxy = 0;
      for (const idx of cells) {
        const i = idx % cols;
        const j = (idx - i) / cols;
        sxx += (i - cx) * (i - cx);
        syy += (j - cy) * (j - cy);
        sxy += (i - cx) * (j - cy);
      }
      const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      const ax = Math.cos(angle);
      const ay = Math.sin(angle);
      const ordered = cells
        .map((idx) => {
          const i = idx % cols;
          const j = (idx - i) / cols;
          return { idx, t: (i - cx) * ax + (j - cy) * ay };
        })
        .sort((a, b) => a.t - b.t);
      const length = (ordered[ordered.length - 1].t - ordered[0].t + 1) * cell;
      const count = Math.max(1, Math.floor(length / LINE_STEP));
      for (let k = 0; k < count && trees.length < maxTrees; k++) {
        const pick = ordered[Math.min(ordered.length - 1, Math.floor(((k + 0.5) / count) * ordered.length))];
        const i = pick.idx % cols;
        const j = (pick.idx - i) / cols;
        const [x, z] = atWorld(i, j);
        push(x, z, 2.2);
      }
      continue;
    }

    if (area <= WOOD_MAX) {
      // A copse or a wood: scatter trees on a regular grid inside the patch.
      const members = new Set(cells);
      const step = Math.max(2, Math.round(WOOD_STEP / cell));
      for (let bj = minJ; bj <= maxJ && trees.length < maxTrees; bj += step) {
        for (let bi = minI; bi <= maxI && trees.length < maxTrees; bi += step) {
          let inside = false;
          for (let dj = 0; dj < step && !inside; dj += 2) {
            for (let di = 0; di < step && !inside; di += 2) {
              const i = Math.min(cols - 1, bi + di);
              const j = Math.min(rows - 1, bj + dj);
              if (members.has(j * cols + i)) inside = true;
            }
          }
          if (!inside) continue;
          const [x, z] = atWorld(Math.min(cols - 1, bi + step / 2), Math.min(rows - 1, bj + step / 2));
          push(x, z, 2.6);
        }
      }
    }
  }
  return trees;
}

/** Side of the canvas the scan reads: a smaller copy keeps the readback light on a phone. */
const SCAN_PIXELS = 512;

/**
 * Read the sharp photo canvas and find the tree crowns it shows. The canvas is
 * first shrunk to SCAN_PIXELS: a 1024² readback copies 4 MB out of the GPU and
 * a 512² copy is all the one-metre grid needs. A canvas tainted by a foreign
 * image (or missing 2D context) simply yields no trees.
 */
export function detectPhotoTrees(
  canvas: HTMLCanvasElement,
  x0: number,
  z0: number,
  span: number,
): PhotoTree[] {
  if (typeof document === 'undefined') return [];
  if (!canvas || canvas.width < 2 || canvas.height < 2) return [];
  try {
    let source: CanvasImageSource = canvas;
    let width = canvas.width;
    let height = canvas.height;
    if (canvas.width > SCAN_PIXELS || canvas.height > SCAN_PIXELS) {
      const small = document.createElement('canvas');
      width = Math.min(SCAN_PIXELS, canvas.width);
      height = Math.min(SCAN_PIXELS, canvas.height);
      small.width = width;
      small.height = height;
      const sctx = small.getContext('2d');
      if (!sctx) return [];
      sctx.imageSmoothingEnabled = true;
      sctx.drawImage(canvas, 0, 0, width, height);
      source = small;
    }
    const ctx =
      source === canvas
        ? canvas.getContext('2d')
        : (source as HTMLCanvasElement).getContext('2d');
    if (!ctx) return [];
    const image = ctx.getImageData(0, 0, width, height);
    return findPhotoTrees(image, x0, z0, span);
  } catch {
    return [];
  }
}
