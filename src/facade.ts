// Window rhythm on the houses of the lane.
//
// The first version drew a window grid in the façade shader on every wall: a
// pane every 3,1 m from 1,1 m up, whatever the wall's length, its corners or
// the door. Villages ended up peppered with windows that wrapped around
// corners and crowded the door. The layout is now decided per wall, here, so
// the number of windows follows the wall instead of the other way round, and
// the geometry layer only has to place the panes.
//
// Kept free of Three.js so the headless test can count the windows of a house.

export interface WindowPane {
  /** Centre of the pane, in metres from the start of the wall. */
  along: number;
  /** Bottom of the pane, in metres above the wall's foot. */
  y: number;
  width: number;
  height: number;
}

/** Width of one pane, in metres. */
export const PANE_WIDTH = 0.92;
/** Smallest gap between two panes of the same storey, in metres. */
export const PANE_GAP = 2.6;
/** Clear plaster kept at each corner, in metres. */
export const PANE_EDGE = 0.95;
/** Smallest gap between the door centre and a pane centre, in metres. */
export const DOOR_CLEARANCE = 1.3;
/** Nominal storey height, used to decide how many rows a wall carries. */
const STOREY = 2.9;
const MAX_ROWS = 7;
const MAX_COLUMNS = 4;

/**
 * Panes of one wall. A house wall carries one row per storey, centred in the
 * storey, and as many columns as fit with a wide gap: two or three on a village
 * façade, never a continuous ribbon of glass. `doorCenter` clears the ground
 * floor around the door; the upper floors keep their full rhythm.
 */
export function windowPlan(
  wallLength: number,
  wallHeight: number,
  doorCenter?: number,
): WindowPane[] {
  const usable = wallLength - 2 * PANE_EDGE;
  if (usable < PANE_WIDTH || wallHeight < 2.4) return [];

  const rows = Math.max(1, Math.min(MAX_ROWS, Math.round(wallHeight / STOREY)));
  const storey = wallHeight / rows;
  const height = Math.min(1.3, Math.max(0.95, storey * 0.42));

  const columns = Math.min(
    MAX_COLUMNS,
    Math.floor((usable + PANE_GAP) / (PANE_WIDTH + PANE_GAP)),
  );
  if (columns < 1) return [];

  const left = PANE_EDGE + PANE_WIDTH / 2;
  const right = wallLength - PANE_EDGE - PANE_WIDTH / 2;
  const step = columns > 1 ? (right - left) / (columns - 1) : 0;

  const panes: WindowPane[] = [];
  for (let row = 0; row < rows; row++) {
    const bottom = storey * (row + 0.5) - height / 2;
    for (let column = 0; column < columns; column++) {
      const along = columns === 1 ? wallLength / 2 : left + step * column;
      if (row === 0 && doorCenter !== undefined && Math.abs(along - doorCenter) < DOOR_CLEARANCE) {
        continue;
      }
      panes.push({ along, y: bottom, width: PANE_WIDTH, height });
    }
  }
  return panes;
}

/**
 * Sheds, garages and barns are mapped as buildings too, but they are plaster
 * boxes with a wide door: a grid of house windows on them was the loudest part
 * of the "too many windows" look.
 */
const OUTBUILDINGS =
  /^(garage|garages|shed|barn|hut|carport|greenhouse|stable|sty|silo|warehouse|hangar|roof|ruin|construction|farm_auxiliary|service|transformer_tower|water_tower)$/;

export function isOutbuilding(kind: string): boolean {
  return kind !== '' && OUTBUILDINGS.test(kind.toLowerCase());
}
