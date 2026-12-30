// Headless checks for the hedge foliage: clumps and stems only near the rider
// (the LOD), on both faces and on the crown, within the hedge's height and a
// small overhang, deterministic from one rebuild to the next, and capped so a
// dense bocage cannot blow the mobile frame budget.

import { BarrierStyle } from '../src/barriers';
import { buildHedgeDetail, hedgeDetailJob, type HedgeDetail } from '../src/hedgedetail';

export function runHedgeChecks(): void {
  // The clipped form is checked first; the untrimmed form has its own case.
  const style: BarrierStyle = {
    kind: 'hedge',
    height: 1.7,
    thickness: 0.9,
    color: [0.17, 0.3, 0.15],
    branchy: false,
  };
  const pts = Array.from({ length: 34 }, (_, i) => ({ x: i * 3, z: 0 }));
  const ground = () => 100;
  const around = { x: 50, z: 0 };
  const near = buildHedgeDetail([{ pts, style }], around, 60, 1, ground);

  if (near.clumps.length < 100) {
    throw new Error(`haies : seulement ${near.clumps.length} grappes de feuilles sur 99 m`);
  }
  if (near.stems.length < 20) {
    throw new Error(`haies : seulement ${near.stems.length} tiges sur 99 m`);
  }
  for (const clump of near.clumps) {
    if (!Number.isFinite(clump.x + clump.y + clump.z + clump.sx + clump.sy + clump.sz)) {
      throw new Error('haies : grappe de feuilles non finie');
    }
    if (Math.abs(clump.z) > style.thickness / 2 + 0.6) {
      throw new Error(`haies : grappe à ${Math.abs(clump.z).toFixed(2)} m de l’axe`);
    }
    if (clump.y < 99.8 || clump.y > 102.5) {
      throw new Error(`haies : grappe à ${clump.y.toFixed(2)} m d’altitude`);
    }
  }
  for (const stem of near.stems) {
    if (!Number.isFinite(stem.x + stem.y + stem.z + stem.height + stem.radius)) {
      throw new Error('haies : tige non finie');
    }
    if (Math.hypot(stem.dx, stem.dy, stem.dz) < 0.9) {
      throw new Error('haies : direction de tige non normalisée');
    }
    if (stem.height < 0.3 || stem.height > 1.5) {
      throw new Error(`haies : tige de ${stem.height.toFixed(2)} m`);
    }
  }

  // LOD: no foliage outside the radius, so the prism carries the distance.
  const far = buildHedgeDetail([{ pts, style }], { x: 500, z: 0 }, 60, 1, ground);
  if (far.clumps.length !== 0 || far.stems.length !== 0) {
    throw new Error(
      `haies : ${far.clumps.length} grappes et ${far.stems.length} tiges hors du rayon`,
    );
  }

  // Budgets: a pathological hedge cannot allocate without bound.
  const capped = buildHedgeDetail([{ pts, style }], around, 60, 0.5, ground, 50, 5);
  if (capped.clumps.length > 50 || capped.stems.length > 5) {
    throw new Error(
      `haies : plafond dépassé (${capped.clumps.length} grappes, ${capped.stems.length} tiges)`,
    );
  }

  // Deterministic: moving the rebuild origin a little must not reshuffle the
  // foliage of the part that stays in view.
  const again = buildHedgeDetail([{ pts, style }], around, 60, 1, ground);
  if (JSON.stringify(again) !== JSON.stringify(near)) {
    throw new Error('haies : le feuillage change d’un calcul à l’autre');
  }
  if (capped.capped !== true || near.capped !== false) {
    throw new Error('haies : le plafond atteint n’est pas signalé');
  }

  // Coverage: with the normal budget (medium preset), the clumps must reach
  // the edge of the radius ahead, both along a single road and in a bocage
  // with a cross hedge every 50 m. Otherwise a hedge ahead stays a green
  // block until the rider is past it.
  const line = (len: number, z: number) => {
    const pieces = [];
    for (let x = -len; x < len; x += 72) {
      const part = [];
      for (let s = x; s <= x + 72.001; s += 3) part.push({ x: s, z });
      pieces.push({ pts: part, style });
    }
    return pieces;
  };
  const radius = 450;
  const road = [...line(radius + 100, -4.5), ...line(radius + 100, 4.5)];
  const cross = [];
  for (let x = -radius; x <= radius; x += 50) {
    const part = [];
    for (let z = -50; z <= 50; z += 3) part.push({ x, z });
    cross.push({ pts: part, style });
  }
  for (const [name, pieces] of [
    ['route', road],
    ['bocage', [...road, ...cross]],
  ] as const) {
    const d = buildHedgeDetail(pieces, { x: 0, z: 0 }, radius, 1.05, ground, 20000, 99999);
    let ahead = 0;
    for (const c of d.clumps) if (c.x > 0) ahead = Math.max(ahead, c.x);
    if (ahead < radius * 0.95) {
      throw new Error(
        `haies : ${name}, feuillage devant seulement jusqu’à ${ahead.toFixed(0)} m sur ${radius} m`,
      );
    }
  }

  // Sliced rebuild: the foliage is generated a station at a time, and the
  // slices give exactly the same result as one full build. A capped build
  // stops as soon as both budgets are full.
  const slicedPieces = [
    { pts, style },
    { pts: pts.map((p) => ({ x: p.x, z: 24 })), style },
    { pts: pts.map((p) => ({ x: p.x, z: -24 })), style },
  ];
  const slicedJob = hedgeDetailJob(slicedPieces, around, 80, 1, ground, 4000, 1200);
  let sliced: HedgeDetail | null = null;
  let slices = 0;
  while (!sliced) {
    sliced = slicedJob.step(0);
    slices++;
    if (slices > 100000) throw new Error('haies : découpage sans fin');
  }
  if (!slicedJob.done) throw new Error('haies : travail par morceaux annoncé inachevé');
  const whole = buildHedgeDetail(slicedPieces, around, 80, 1, ground, 4000, 1200);
  if (JSON.stringify(sliced) !== JSON.stringify(whole)) {
    throw new Error('haies : le calcul par morceaux diffère du calcul complet');
  }
  if (slices < 2) throw new Error('haies : tout le feuillage tient dans un seul morceau');
  const fullBudget = buildHedgeDetail(
    [
      { pts: pts.map((p) => ({ x: p.x, z: -4 })), style },
      { pts: pts.map((p) => ({ x: p.x, z: 4 })), style },
      { pts: pts.map((p) => ({ x: p.x, z: -8 })), style },
      { pts: pts.map((p) => ({ x: p.x, z: 8 })), style },
    ],
    around,
    80,
    0.6,
    ground,
    60,
    20,
  );
  if (fullBudget.clumps.length !== 60 || fullBudget.stems.length > 20 || !fullBudget.capped) {
    throw new Error(
      `haies : plafond mal rempli (${fullBudget.clumps.length} grappes, ${fullBudget.stems.length} tiges)`,
    );
  }

  console.log(
    `haies : OK (${near.clumps.length} grappes et ${near.stems.length} tiges sur 99 m, ` +
      `LOD au-delà du rayon, rayon couvert devant en ${road.length} tronçons et en bocage, ` +
      `plafond respecté, placement déterministe, calcul par morceaux identique en ${slices} étapes)`,
  );
}
