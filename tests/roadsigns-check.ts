// Checks for the priority signs read from the painted road markings: a painted
// crossroads gets a STOP sign where the photo shows a stop line, a give-way
// sign where it shows a row of white blocks, and priority signs on the
// crossing road. A zebra crossing gives no sign. Pure pixels and graph maths.

import { LocalProjection } from '../src/geo';
import { RoadGraph } from '../src/graph';
import type { RawWay } from '../src/osm';
import { detectMarkingSigns, type PaintPixels } from '../src/roadsigns';

const PROJ = new LocalProjection(6.0303, 45.0553);

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`panneaux du marquage : ${message}`);
}

function toGeo(x: number, z: number): { lat: number; lon: number } {
  return PROJ.toGeo(x, z);
}

function crossroads(): RoadGraph {
  const ew: RawWay = {
    id: 1,
    tags: { highway: 'residential' },
    coords: [toGeo(-30, 0), toGeo(0, 0), toGeo(30, 0)],
  };
  const ns: RawWay = {
    id: 2,
    tags: { highway: 'residential' },
    coords: [toGeo(0, -30), toGeo(0, 0), toGeo(0, 30)],
  };
  return RoadGraph.build([ew, ns], PROJ);
}

/** A 48 m photo square around the crossroads, 0.25 m per pixel. */
const X0 = -24;
const Z0 = -24;
const SPAN = 48;
const PIXELS = 192;
const HALF_ROAD = 2.8;

type Paint = (x: number, z: number) => [number, number, number];

function photo(paint: Paint): PaintPixels {
  const data = new Uint8ClampedArray(PIXELS * PIXELS * 4);
  for (let py = 0; py < PIXELS; py++) {
    for (let px = 0; px < PIXELS; px++) {
      const x = X0 + ((px + 0.5) / PIXELS) * SPAN;
      const z = Z0 + ((py + 0.5) / PIXELS) * SPAN;
      const [r, g, b] = paint(x, z);
      const k = (py * PIXELS + px) * 4;
      data[k] = r;
      data[k + 1] = g;
      data[k + 2] = b;
      data[k + 3] = 255;
    }
  }
  return { width: PIXELS, height: PIXELS, data };
}

/** Asphalt cross with grass around; white paint for the markings. */
const base: Paint = (x, z) => {
  if (Math.abs(z) <= HALF_ROAD || Math.abs(x) <= HALF_ROAD) return [92, 92, 94];
  return [95, 135, 72];
};

const WHITE: [number, number, number] = [232, 232, 230];

export function runRoadSignChecks(): void {
  const graph = crossroads();
  const node = graph.nodes.find((n) => n.edges.length >= 3);
  check(node !== undefined, 'carrefour absent du graphe');
  if (!node) return;
  check(node.edges.length === 4, `carrefour à ${node.edges.length} branches`);

  // 1. A solid STOP line across the right lane of the south approach (the
  //    northbound cars, on the east half of the north-south road).
  const stop = photo((x, z) => {
    if (z >= 3.9 && z <= 4.4 && x >= 0.25 && x <= 2.5) return WHITE;
    return base(x, z);
  });
  const stopSigns = detectMarkingSigns(stop, X0, Z0, SPAN, graph, 0, 0, 22);
  const stops = stopSigns.filter((s) => s.kind === 'stop');
  const priorities = stopSigns.filter((s) => s.kind === 'priority');
  const gives = stopSigns.filter((s) => s.kind === 'give_way');
  check(stops.length === 1, `${stops.length} panneau(x) stop au lieu d’un`);
  check(gives.length === 0, `${gives.length} cédez-le-passage inventé(s)`);
  check(priorities.length === 2, `${priorities.length} panneaux de priorité au lieu de deux`);
  check(stopSigns.length === 3, `${stopSigns.length} panneaux au total au lieu de trois`);
  const s = stops[0];
  if (s) {
    // Right kerb of the south approach, before the line, facing south.
    check(Math.abs(s.x - 3.75) < 0.05 && Math.abs(s.z - 4.8) < 0.35, `stop mal placé (${s.x.toFixed(2)}, ${s.z.toFixed(2)})`);
    check(Math.abs(s.nx) < 0.02 && s.nz > 0.99, 'stop mal orienté');
  }
  check(
    priorities.every((p) => Math.abs(p.z) > 3 && Math.abs(p.z) < 4.5),
    'panneau de priorité hors de la route prioritaire (ou sur la route arrêtée)',
  );
  check(
    !priorities.some((p) => p.nz > 0.9 || p.nz < -0.9),
    'panneau de priorité posé sur l’autre sens de la route arrêtée',
  );

  // 2. A give-way line: three white blocks across the right lane of the south
  //    approach.
  const give = photo((x, z) => {
    if (z >= 3.95 && z <= 4.45 && ((x >= 0.3 && x <= 0.72) || (x >= 1.3 && x <= 1.72) || (x >= 2.3 && x <= 2.5))) {
      return WHITE;
    }
    return base(x, z);
  });
  const giveSigns = detectMarkingSigns(give, X0, Z0, SPAN, graph, 0, 0, 22);
  const giveWay = giveSigns.filter((g) => g.kind === 'give_way');
  check(giveWay.length === 1, `${giveWay.length} cédez-le-passage détecté(s)`);
  check(giveSigns.every((g) => g.kind !== 'stop'), 'ligne en pointillés lue comme un stop');
  check(giveSigns.filter((g) => g.kind === 'priority').length === 2, 'priorité manquante en face du cédez-le-passage');

  // 3. A zebra crossing across the north-south road gives no sign at all: its
  //    white stripes run along the road for several metres.
  const zebra = photo((x, z) => {
    if (z >= 5.2 && z <= 8.4 && Math.abs(x) <= 2.6) {
      const stripe = ((x + 2.6) / 0.9) % 2;
      if (stripe < 0.62) return WHITE;
    }
    return base(x, z);
  });
  const zebraSigns = detectMarkingSigns(zebra, X0, Z0, SPAN, graph, 0, 0, 22);
  check(zebraSigns.length === 0, `${zebraSigns.length} panneau(x) inventé(s) sur un passage piéton`);

  // 4. A junction outside the scan radius and a photo with no white paint
  //    both yield nothing.
  check(detectMarkingSigns(stop, X0, Z0, SPAN, graph, 30, 30, 22).length === 0, 'carrefour hors rayon scanné');
  check(detectMarkingSigns(photo(base), X0, Z0, SPAN, graph, 0, 0, 22).length === 0, 'panneau sans marquage');
  check(detectMarkingSigns({ width: 2, height: 2, data: new Uint8ClampedArray(4) }, X0, Z0, SPAN, graph, 0, 0, 22).length === 0, 'image vide acceptée');

  console.log(
    'panneaux du marquage : OK (ligne de stop → stop, ligne en pointillés → cédez-le-passage, priorité sur la route croisée, passage piéton et route arrêtée sans panneau inventé)',
  );
}
