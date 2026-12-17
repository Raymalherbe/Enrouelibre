// Headless checks for the frame counter support and the automatic quality:
// slow frames must step shadows, resolution and display distance down, never
// go below the last step, and leave the chosen preset alone when reset.

import { QUALITY_PRESETS } from '../src/config';
import { AUTO_QUALITY_LEVELS, AutoQuality, reducedQuality } from '../src/perf';

export function runPerfChecks(): void {
  const base = QUALITY_PRESETS.medium;
  if (reducedQuality(base, 0) !== base) {
    throw new Error('qualité auto : le niveau 0 a modifié la qualité choisie');
  }
  const one = reducedQuality(base, 1);
  if (one.shadows) throw new Error('qualité auto : les ombres restent au niveau 1');
  if (one.maxPixelRatio >= base.maxPixelRatio) {
    throw new Error('qualité auto : la résolution ne baisse pas au niveau 1');
  }
  if (one.viewRadius >= base.viewRadius || one.detailRadius >= base.detailRadius) {
    throw new Error("qualité auto : la distance d'affichage ne baisse pas au niveau 1");
  }
  const three = reducedQuality(base, 3);
  if (three.maxPixelRatio >= one.maxPixelRatio) {
    throw new Error('qualité auto : la résolution ne baisse plus au niveau 3');
  }
  if (three.detailRadius >= one.detailRadius) {
    throw new Error("qualité auto : la distance d'affichage ne baisse plus au niveau 3");
  }
  if (three.segments !== base.segments || three.treeDensity !== base.treeDensity) {
    throw new Error('qualité auto : la densité du décor change, le terrain serait reconstruit');
  }
  for (const id of ['low', 'medium', 'high'] as const) {
    const chosen = QUALITY_PRESETS[id];
    const low = reducedQuality(chosen, AUTO_QUALITY_LEVELS);
    if (
      low.shadows ||
      low.maxPixelRatio >= chosen.maxPixelRatio ||
      low.viewRadius >= chosen.viewRadius ||
      low.detailRadius >= chosen.detailRadius
    ) {
      throw new Error(
        `qualité auto : depuis « ${chosen.label} », le dernier niveau ne baisse pas les trois réglages`,
      );
    }
  }

  const auto = new AutoQuality();
  for (let i = 0; i < 240; i++) {
    if (auto.frame(1000 / 60) !== null) {
      throw new Error('qualité auto : elle baisse alors que le jeu tourne à 60 images/s');
    }
  }
  let changes = 0;
  let lastLevel = 0;
  for (let i = 0; i < 2000; i++) {
    const next = auto.frame(50); // 20 images/s
    if (next === null) continue;
    if (next <= lastLevel) throw new Error('qualité auto : le niveau redescend tout seul');
    changes++;
    lastLevel = next;
  }
  if (changes !== AUTO_QUALITY_LEVELS || auto.level !== AUTO_QUALITY_LEVELS) {
    throw new Error(
      `qualité auto : ${changes} baisse(s) à 20 images/s, attendu ${AUTO_QUALITY_LEVELS}`,
    );
  }
  for (let i = 0; i < 300; i++) {
    if (auto.frame(50) !== null) throw new Error('qualité auto : elle baisse sous le dernier niveau');
  }

  // A suspended tab (one very long frame) must not count as a slow game.
  const fresh = new AutoQuality();
  if (fresh.frame(5000) !== null) throw new Error('qualité auto : un onglet en pause compte comme une image');
  for (let i = 0; i < 120; i++) {
    if (fresh.frame(1000 / 60) !== null) throw new Error('qualité auto : baisse après une pause');
  }
  if (fresh.level !== 0) throw new Error('qualité auto : niveau changé après une pause');

  auto.reset();
  const afterReset: number = auto.level;
  if (afterReset !== 0) {
    throw new Error('qualité auto : le retour au réglage choisi ne remet pas le niveau à 0');
  }
  console.log(
    `qualité auto : OK (3 niveaux : ombres coupées, résolution ×0,72/0,52/0,38, ` +
      `distance −1/−2/−3 mailles ; baisse à 20 images/s, jamais à 60, retour au réglage choisi)`,
  );
}
