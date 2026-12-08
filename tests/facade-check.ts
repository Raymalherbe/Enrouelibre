// Headless checks for the house façades: windows follow the wall instead of a
// fixed shader grid, keep clear of the corners and the door, and stop at a
// sensible count on a village house and on a block of flats.

import {
  DOOR_CLEARANCE,
  isOutbuilding,
  PANE_EDGE,
  PANE_GAP,
  windowPlan,
} from '../src/facade';

function rowOf(y: number): number {
  return Math.round(y * 100);
}

function groupRows(panes: ReturnType<typeof windowPlan>): Map<number, typeof panes> {
  const rows = new Map<number, typeof panes>();
  for (const pane of panes) {
    const key = rowOf(pane.y);
    const row = rows.get(key);
    if (row) row.push(pane);
    else rows.set(key, [pane]);
  }
  return rows;
}

function checkWall(
  length: number,
  height: number,
  doorCenter?: number,
): ReturnType<typeof windowPlan> {
  const panes = windowPlan(length, height, doorCenter);
  const rows = groupRows(panes);
  for (const pane of panes) {
    if (pane.along - pane.width / 2 < PANE_EDGE - 1e-6) {
      throw new Error(
        `façades : fenêtre à ${(pane.along - pane.width / 2).toFixed(2)} m du coin (minimum ${PANE_EDGE})`,
      );
    }
    if (pane.along + pane.width / 2 > length - PANE_EDGE + 1e-6) {
      throw new Error(
        `façades : fenêtre à ${(length - pane.along - pane.width / 2).toFixed(2)} m du coin droit (minimum ${PANE_EDGE})`,
      );
    }
    if (pane.y < 0.4 || pane.y + pane.height > height - 0.2) {
      throw new Error(
        `façades : fenêtre de ${pane.y.toFixed(2)} à ${(pane.y + pane.height).toFixed(2)} m sur un mur de ${height} m`,
      );
    }
    if (doorCenter !== undefined && pane.y < height / 2) {
      if (Math.abs(pane.along - doorCenter) < DOOR_CLEARANCE - 1e-6) {
        throw new Error('façades : une fenêtre du rez-de-chaussée devant la porte');
      }
    }
  }
  for (const row of rows.values()) {
    const sorted = [...row].sort((a, b) => a.along - b.along);
    for (let i = 1; i < sorted.length; i++) {
      const gap = sorted[i].along - sorted[i - 1].along - sorted[i].width / 2 - sorted[i - 1].width / 2;
      if (gap < PANE_GAP - 0.5) {
        throw new Error(`façades : deux fenêtres à ${gap.toFixed(2)} m l’une de l’autre`);
      }
    }
  }
  return panes;
}

export function runFacadeChecks(): void {
  // A village cottage, 10 m of front, two storeys, the door in the middle.
  const front = checkWall(10, 6, 5);
  const frontRows = groupRows(front);
  if (frontRows.size !== 2) {
    throw new Error(`façades : ${frontRows.size} rangées de fenêtres sur une maison de deux étages`);
  }
  if (front.length > 6) {
    throw new Error(`façades : ${front.length} fenêtres sur 10 m, trop pour une maison`);
  }
  if (front.length < 3) {
    throw new Error(`façades : ${front.length} fenêtres seulement sur 10 m`);
  }

  // The gable end of the same house: two panes at most per storey.
  const side = checkWall(8, 6);
  for (const row of groupRows(side).values()) {
    if (row.length > 2) {
      throw new Error(`façades : ${row.length} fenêtres sur un mur de 8 m`);
    }
  }

  // A narrow wall keeps one pane, a tiny one none: no half-window at a corner.
  const narrow = checkWall(4, 5.2);
  if (narrow.length < 2) {
    throw new Error(`façades : aucune fenêtre sur un mur de 4 m`);
  }
  if (windowPlan(2.4, 6).length !== 0) {
    throw new Error('façades : des fenêtres sur un mur de 2,4 m');
  }

  // A block of flats: a window grid, but bounded.
  const block = checkWall(30, 18);
  const blockRows = groupRows(block);
  if (blockRows.size !== 6) {
    throw new Error(`façades : ${blockRows.size} étages sur un immeuble de 18 m`);
  }
  for (const row of blockRows.values()) {
    if (row.length > 8) {
      throw new Error(`façades : ${row.length} fenêtres de front sur un immeuble de 30 m`);
    }
  }
  if (block.length > 48) {
    throw new Error(`façades : ${block.length} fenêtres sur un immeuble de 30 m`);
  }

  // Same wall, same windows: a rebuild must not reshuffle the façades.
  if (JSON.stringify(windowPlan(10, 6, 5)) !== JSON.stringify(front)) {
    throw new Error('façades : les fenêtres changent d’un calcul à l’autre');
  }

  // Outbuildings keep their blank plaster.
  for (const kind of ['garage', 'shed', 'barn', 'hangar', 'ruin']) {
    if (!isOutbuilding(kind)) throw new Error(`façades : « ${kind} » n’est pas reconnu comme annexe`);
  }
  for (const kind of ['', 'yes', 'house', 'apartments', 'church']) {
    if (isOutbuilding(kind)) throw new Error(`façades : « ${kind} » est pris pour une annexe`);
  }

  console.log(
    `façades : OK (maison 10 m : ${front.length} fenêtres sur 2 rangées, pignon 8 m : ${side.length}, ` +
      `immeuble 30×18 m : ${block.length} fenêtres sur 6 étages, porte dégagée, coins et annexes respectés)`,
  );
}
