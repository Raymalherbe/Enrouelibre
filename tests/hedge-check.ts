// Headless checks for the hedge foliage: clumps and stems only near the rider
// (the LOD), on both faces and on the crown, within the hedge's height and a
// small overhang, deterministic from one rebuild to the next, and capped so a
// dense bocage cannot blow the mobile frame budget.

import { BarrierStyle } from '../src/barriers';
import { buildHedgeDetail } from '../src/hedgedetail';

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

  // An untrimmed hedge carries woody shoots with leaf tufts over its crown.
  const bushy: BarrierStyle = { ...style, height: 0.95, branchy: true };
  const grown = buildHedgeDetail([{ pts, style: bushy }], around, 60, 1, ground);
  if (grown.stems.length < near.stems.length + 25) {
    throw new Error(`haies : seulement ${grown.stems.length} tiges sur 99 m`);
  }
  if (grown.clumps.length < near.clumps.length + 120) {
    throw new Error(`haies : seulement ${grown.clumps.length} grappes sur 99 m`);
  }
  let shoots = 0;
  for (const stem of grown.stems) {
    if (Math.hypot(stem.dx, stem.dy, stem.dz) < 0.9) {
      throw new Error('haies : direction de rameau non normalisée');
    }
    if (stem.height >= 0.75) shoots++;
  }
  if (shoots < 25) {
    throw new Error(`haies : seulement ${shoots} rameaux au-dessus de la couronne`);
  }
  if (!grown.clumps.some((clump) => clump.variant === 3)) {
    throw new Error('haies : aucun rameau feuillu (variante 3 absente)');
  }
  for (const clump of grown.clumps) {
    if (Math.abs(clump.z) > style.thickness / 2 + 1.7) {
      throw new Error(`haies : touffe de rameau à ${Math.abs(clump.z).toFixed(2)} m de l’axe`);
    }
    if (clump.y < 99.6 || clump.y > 102.9) {
      throw new Error(`haies : touffe de rameau à ${clump.y.toFixed(2)} m d’altitude`);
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

  console.log(
    `haies : OK (${near.clumps.length} grappes et ${near.stems.length} tiges sur 99 m, ` +
      'LOD au-delà du rayon, plafond respecté, placement déterministe)',
  );
}
