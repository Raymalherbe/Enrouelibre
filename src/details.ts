// Procedural detail layer built from real OSM data: houses with façades,
// windows, doors and pitched roofs, trees / forests, water bodies and rivers.
// Details are bucketed into cells and streamed in/out with distance.

import * as THREE from 'three';
import {
  BarrierLineIndex,
  BarrierStyle,
  barrierStyleOf,
  buildRoadIndex,
  clampToRoadside,
  roadOffset,
  cutAtRoadCrossings,
  JunctionDisc,
  RoadIndex,
  treeOverRoad,
  varyHedgeStyle,
  wallGeometry,
} from './barriers';
import {
  FurnitureItem,
  barrierOnRoad,
  furnitureGeometry,
  furnitureKindOf,
  furnitureSize,
  isGateKind,
  NamePanel,
  SignKind,
  SignPanel,
  signAgainst,
  signFacing,
  signPanels,
  streetNamePanels,
  streetNamePlateWidth,
  streetNameSpot,
} from './streetfurniture';
import type { MarkingSign } from './roadsigns';
import { QualityPreset } from './config';
import { ROAD_EDGE } from './graph';
import { HeightField } from './height';
import { isOutbuilding, WindowPane, windowPlan } from './facade';
import { gableEnds, gablePlan, hipPlan, RoofPlan, RoofRidge } from './roof';
import { MnhField, mnhBuildingHeight, mnhTreeHeight, wallHeightForTotal } from './mnh';
import { AreaPoly, LandCover, SURFACE } from './landcover';
import { LocalProjection, WorldPoint } from './geo';
import {
  hedgeDetailJob,
  HedgeDetail,
  HedgeDetailJob,
  HedgePiece,
  HedgeStem,
  LeafClump,
} from './hedgedetail';
import { RawWay, WorldData } from './osm';
import { resamplePolyline } from './polyline';
import { BuildingBox, cameraPoint, CAMERA_MARGIN, Point3 } from './occluders';
import { waterHalfWidth } from './water';
import { inLandmarkFootprint } from './landmarks';
import type { PhotoTree } from './treephoto';
import { PHOTO_HOUSE_ID } from './extrahouses';

const CELL = 300;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Grid step used to tell a built-up street from a bare country road, in metres. */
const BUILT_CELL = 40;
/**
 * Pavement left between the kerb strip and a building façade, in metres. Signs,
 * traffic lights and street-name plates stand in this strip, clear of the wall.
 */
const BUILDING_SETBACK = 0.9;
/** Roads that carry a street-name plate in built-up areas. */
const STREET_NAME_HIGHWAYS = new Set([
  'primary',
  'secondary',
  'tertiary',
  'unclassified',
  'residential',
  'living_street',
  'pedestrian',
]);
/** Detail cells built per frame, so a region change never stalls the ride. */
const CELLS_PER_FRAME = 2;
/** Milliseconds of foliage rebuild work per frame: one slice, never a freeze. */
const HEDGE_BUILD_MS = 3;

/** Hand the frame back so the ride keeps rendering between two slices. */
function yieldToPage(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
/** Above this height the alpine grass and scree hold no forest. */
const TREE_LINE = 2100;
/** Length of a barrier piece attached to one detail cell, in metres. */
const BARRIER_CHUNK = 72;

/**
 * Five faceted greens, from deep shade to sunlit leaf. The clumps take the
 * darker tones at the foot of the hedge and the lighter ones on the crown, so
 * the volume reads as a mass lit from above instead of a flat wall.
 */
const HEDGE_TONES: RGB[] = [
  [0.14, 0.24, 0.1],
  [0.2, 0.34, 0.13],
  [0.27, 0.44, 0.17],
  [0.35, 0.53, 0.21],
  [0.43, 0.62, 0.26],
];

/** One frame slice of a foliage rebuild (see DetailLayer.updateHedgeDetail). */
interface HedgeFillTask {
  mesh: THREE.InstancedMesh;
  stems: boolean;
  items: LeafClump[] | HedgeStem[];
  done: number;
}

interface PendingHedgeBuild {
  job: HedgeDetailJob;
  detail: HedgeDetail | null;
  group: THREE.Group | null;
  fills: HedgeFillTask[];
  nextFill: number;
}

interface BuildingItem {
  ring: WorldPoint[];
  /** Wall height under the eaves: OSM height, or the LiDAR HD one when measured. */
  height: number;
  /** Wall height from the OSM tags alone, restored where the model has no data. */
  ownHeight: number;
  wall: [number, number, number];
  roof: [number, number, number];
  /** OSM `building` value: sheds and garages keep blank walls. */
  kind: string;
  /** A house checked on the spot: real colours and openings. */
  real?: RealHouse;
  /** A church or a chapel: a slate roof, pointed windows, a bell tower. */
  worship: boolean;
  /** Stable seed for the chimney and the tone of the door. */
  seed: number;
}

interface RealHouse {
  /** Wall height under the eaves, in metres. */
  height: number;
  wall: RGB;
  roof: RGB;
  /** Sectional garage doors on the wall that faces the lane. */
  garages: number;
  /** Painted shutters: this house has none. */
  shutters: boolean;
  /** Hipped roof (four pans) read on the photo, even on a four-corner footprint. */
  hip?: boolean;
  /** The house site as measured on the IGN orthophoto and the owner's photos. */
  site?: RealSite;
}

/**
 * A house site in plan metres: x east, y north, from `origin` (lat, lon).
 * The lane is the zero for heights; the pad, the court and the garden are `lift`
 * metres above it and climb from the road edge over `ramp` metres.
 */
interface RealSite {
  origin: [number, number];
  /** Real walls of the house (BD TOPO footprint), counter-clockwise. */
  footprint: [number, number][];
  lift: number;
  ramp: number;
  skirt: number;
  /** Outline of the raised ground. */
  pad: [number, number][];
  /** Gravel court, entrance lane: fill, tone spread and height over the pad. */
  surfaces: Array<{ ring: [number, number][]; color: RGB; tone: number; y: number }>;
  hedges: Array<{
    pts: [number, number][];
    height: number;
    thickness: number;
    color: RGB;
    ownClumps?: boolean;
  }>;
  walls: Array<{ pts: [number, number][]; height: number; thickness: number; color: RGB }>;
  trees: Array<{ x: number; y: number; scale: number; conifer?: boolean }>;
  props: Array<{ x: number; y: number; w: number; d: number; h: number; angle: number; color: RGB; bottom?: number }>;
}

/**
 * 19 route de Négreville, Le Poiré (Morville), measured on the IGN orthophoto:
 * the cadastre walls mapped in OSM are 4 m off, so the BD TOPO footprint is
 * used. The ground of the property stands 2 m above the lane; a gravel lane
 * climbs from the road to the courtyard; a tall clipped hedge runs right
 * along the road edge on the property side, with a gap at the entrance. The
 * rose courtyard ground covers the court and a triangle right of the house:
 * from the court's top edge up to the line of the old hedge (house corner to
 * road hedge) on the west, and to a line parallel to the roadside hedge on
 * the east. The rest of the front stays lawn: the strip between that old
 * hedge line and the hedge on the green line, and the band along the roadside
 * hedge down to the lane mouth. That lower hedge leaves the house's left
 * gable corner and runs back to the west field hedge, on the green line shown
 * by the owner. On the back gable side of the house a pale gravel yard, the
 * same gravel as the entrance lane, fills the wedge between the gable wall,
 * the south edge of the rose court, the lane and the lane-side hedge. That
 * hedge goes on round the yard along the owner's green line: from its lane
 * end on to a corner off the pad, then back along the pad's south-west edge
 * to the back corner of the house. Where that hedge ends, a small green steel
 * gate closes the yard against the back corner of the house (owner's photo):
 * a welded-mesh gate between a grey wooden plank wall on each side, with a
 * wooden upright at the hedge end and a pale concrete post at the house
 * corner. Two cream stone walls stand at the mouth of the lane, one on
 * each side: a pillar on each side of the lane opening at the court edge, the
 * left wall leaving the road-side end of the lane hedge square to that hedge
 * and running straight to its pillar, the right wall bowing along the lane
 * edge from its pillar up to just before the roadside hedge.
 *
 * Flower beds stand in front of both walls (checked on the owner's photo):
 * a dark soil bed on the lane side of each wall, planted with sage, grey-blue,
 * mauve and yellow-green shrubs and, at the left pillar, a tall plum grass.
 * The green letterbox stands by the roadside hedge at the mouth of the lane.
 */
const SHRUB_YELLOW: RGB = [0.62, 0.72, 0.24];
const SHRUB_SAGE: RGB = [0.55, 0.63, 0.52];
const SHRUB_BLUE: RGB = [0.42, 0.52, 0.5];
const SHRUB_MAUVE: RGB = [0.56, 0.48, 0.62];
const SHRUB_DARK: RGB = [0.19, 0.33, 0.15];
const GRASS_PLUM: RGB = [0.52, 0.43, 0.33];

/**
 * A shrub or grass clump of the flower beds: a short rounded hedge, centred
 * on (x, y), whose leaf clumps take its own colour.
 */
function bedShrub(
  x: number,
  y: number,
  angle: number,
  length: number,
  thickness: number,
  height: number,
  color: RGB,
): RealSite['hedges'][number] {
  const hx = (Math.cos(angle) * length) / 2;
  const hy = (Math.sin(angle) * length) / 2;
  return {
    pts: [
      [x - hx, y - hy],
      [x + hx, y + hy],
    ],
    height,
    thickness,
    color,
    ownClumps: true,
  };
}

/**
 * The green steel mesh gate between two short grey plank walls, from the
 * owner's photo, closing the gravel yard from the end of the lane-side hedge
 * (`from`) to the back corner of the house (`to`), in plan metres. The parts
 * sit on top of the gravel, 0.14 m above the pad ground.
 */
function gardenGate(from: [number, number], to: [number, number]): RealSite['props'] {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const len = Math.hypot(dx, dy);
  const ux = dx / len;
  const uy = dy / len;
  const angle = Math.atan2(dy, dx);
  const GATE: RGB = [0.08, 0.33, 0.24];
  // Weathered brown-grey planks, one tone per board.
  const BOARDS: RGB[] = [
    [0.56, 0.47, 0.36],
    [0.5, 0.42, 0.32],
    [0.6, 0.51, 0.4],
    [0.53, 0.45, 0.34],
  ];
  const parts: RealSite['props'] = [];
  /** A box from s0 to s1 along the span, `across` wide and `height` tall from `bottom`. */
  const slab = (s0: number, s1: number, bottom: number, height: number, across: number, color: RGB): void => {
    const mid = (s0 + s1) / 2;
    parts.push({
      x: from[0] + ux * mid,
      y: from[1] + uy * mid,
      w: s1 - s0,
      d: across,
      h: height,
      angle,
      color,
      bottom,
    });
  };
  // Four stacked boards on the gravel, top at 1.18 m over the pad.
  const plankWall = (s0: number, s1: number): void => {
    BOARDS.forEach((color, k) => slab(s0, s1, 0.14 + k * 0.261, 0.255, 0.05, color));
  };
  slab(0.05, 0.12, 0, 1.36, 0.11, [0.4, 0.33, 0.26]); // wooden upright at the hedge end
  plankWall(0.12, 0.42);
  slab(0.42, 0.46, 0, 1.32, 0.05, GATE); // hinge post
  const g0 = 0.46;
  const g1 = 1.18; // gate leaf, 0.72 m wide, from 0.17 to 1.30 m
  const m0 = g0 + 0.05;
  const m1 = g1 - 0.05; // frame between the stiles, 0.62 m
  slab(g0, m0, 0.17, 1.13, 0.045, GATE); // stiles
  slab(m1, g1, 0.17, 1.13, 0.045, GATE);
  slab(m0, m1, 1.24, 0.06, 0.045, GATE); // top and bottom rails
  slab(m0, m1, 0.17, 0.06, 0.045, GATE);
  const meshH = 1.01; // welded mesh between the rails, from 0.23 m up
  for (let k = 1; k <= 6; k++) {
    const s = m0 + ((m1 - m0) * k) / 7;
    slab(s - 0.009, s + 0.009, 0.23, meshH, 0.02, GATE); // mesh uprights
    const y = 0.23 + (meshH * k) / 7;
    slab(m0, m1, y - 0.009, 0.018, 0.018, GATE); // mesh rails
  }
  slab(1.18, 1.22, 0, 1.32, 0.05, GATE); // latch post
  plankWall(1.22, 1.51);
  slab(1.51, len, 0, 1.55, 0.12, [0.69, 0.67, 0.63]); // concrete post at the house corner
  slab(1.502, len, 1.55, 0.05, 0.17, [0.78, 0.76, 0.72]); // its cap
  return parts;
}

/**
 * Where the lane-side hedge and the gravel yard stop at the gate: 0.40 m back
 * along the hedge from the gate line ([4.6, -14.0]), so the leaf clumps that
 * overrun the hedge end do not hide the wooden wall.
 */
const YARD_HEDGE_END: [number, number] = [4.206, -13.931];

const SITE_19: RealSite = {
  origin: [49.47712, -1.52265],
  footprint: [
    [-4.2, 3.3],
    [9.3, -4.6],
    [4.9, -12.4],
    [-9.0, -4.6],
  ],
  lift: 2.0,
  ramp: 7.5,
  skirt: 10,
  pad: [
    [-1.8, 22.44],
    [21.5, 7.3],
    [22.9, 6.4],
    [26.6, 3.9],
    [21.5, -7.4],
    [10.5, -14.2],
    [-10.0, -10.5],
    [-16.4, 3.8],
  ],
  surfaces: [
    // Gravel court in front of the house, down to the garage side.
    {
      ring: [
        [-4.4, 3.35],
        [16.35, 3.3],
        [16.2, -2.5],
        [16.9, -3.6],
        [16.0, -4.9],
        [13.0, -8.0],
        [10.2, -8.6],
        [9.3, -4.6],
      ],
      color: [0.58, 0.44, 0.39],
      tone: 0.12,
      y: 0.14,
    },
    // Pale gravel lane from the road to the court.
    {
      ring: [
        [22.9, 6.75],
        [26.75, 4.15],
        [24.6, 0.2],
        [22.4, -3.2],
        [20.8, -6.4],
        [19.5, -5.8],
        [18.0, -4.7],
        [16.5, -3.5],
        [16.2, -2.6],
        [16.25, 2.7],
        [16.6, 3.3],
        [17.6, 3.4],
        [19.0, 3.5],
        [20.2, 3.8],
        [21.3, 4.4],
        [22.2, 5.3],
      ],
      color: [0.72, 0.69, 0.63],
      tone: 0.1,
      y: 0.14,
    },
    // Pale gravel yard on the lane side of the house, at the back gable end:
    // the same gravel as the entrance lane, on the side of the house shown by
    // the owner. It fills the wedge between the gable wall, the south edge of
    // the rose court, the lane and the hedge running from the lane hedge round
    // the yard to the back corner of the house.
    {
      ring: [
        [9.3, -4.6],
        [10.2, -8.6],
        [13.0, -8.0],
        [16.0, -4.9],
        [16.9, -3.6],
        [18.0, -4.7],
        [20.8, -6.4],
        [17.475, -8.165],
        [13.2, -15.5],
        YARD_HEDGE_END,
        [4.9, -12.4],
      ],
      color: [0.72, 0.69, 0.63],
      tone: 0.1,
      y: 0.14,
    },
    // Rose courtyard ground right of the house: the triangle that reaches
    // from the court's top edge up to the line of the old hedge, on the west
    // side of the house corner, and to a line parallel to the roadside hedge
    // on the east side. Everything beyond it stays lawn: the strip up to the
    // hedge on the green line, and the band along the roadside hedge.
    {
      ring: [
        [-4.3, 3.5],
        [1.75, 13.22],
        [16.35, 3.3],
        [-4.4, 3.35],
      ],
      color: [0.58, 0.44, 0.39],
      tone: 0.12,
      y: 0.14,
    },
    // Dark soil bed in front of the left wall, on the lane side.
    {
      ring: [
        [18.637, 0.17],
        [19.132, 1.016],
        [19.712, 1.314],
        [20.564, 0.99],
        [21.402, 0.442],
        [21.974, -0.066],
        [22.074, -0.588],
        [21.529, -1.52],
      ],
      color: [0.3, 0.25, 0.21],
      tone: 0.16,
      y: 0.16,
    },
    // Dark soil bed in front of the right wall, from its pillar to the
    // roadside hedge.
    {
      ring: [
        [16.6, 3.31],
        [16.592, 3.36],
        [18.142, 4.35],
        [19.542, 4.93],
        [20.742, 5.27],
        [20.992, 5.38],
        [21.95, 5.6],
        [22.12, 5.62],
        [22.2, 5.3],
        [21.3, 4.4],
        [20.2, 3.8],
        [19.0, 3.5],
        [17.6, 3.4],
      ],
      color: [0.3, 0.25, 0.21],
      tone: 0.16,
      y: 0.16,
    },
  ],
  hedges: [
    // The tall clipped hedge that runs right along the road edge on the
    // property side, from the west field up to the entrance pillar. The axis
    // sits 4.15 m from the road centre line: the blacktop ends at 3.3 m and
    // the hedge is 1.4 m thick.
    {
      pts: [
        [-1.8, 22.44],
        [2.0, 19.93],
        [5.8, 17.42],
        [9.55, 14.95],
        [13.0, 12.54],
        [17.5, 9.4],
        [22.2, 6.12],
      ],
      height: 2.5,
      thickness: 1.4,
      color: [0.12, 0.23, 0.1],
    },
    // From the house's left gable corner, on the green line shown by the
    // owner: it closes the courtyard on the west and ends on the straight
    // field hedge, so the two touch.
    {
      pts: [
        [-4.3, 3.45],
        [-12.49, 8.8],
      ],
      height: 1.5,
      thickness: 0.95,
      color: [0.17, 0.29, 0.13],
    },
    // West field boundary: one straight hedge from the end of the roadside
    // hedge, where the two touch at the corner of the service road, down to
    // the south-west corner of the pad.
    {
      pts: [
        [-1.8, 22.44],
        [-16.4, 3.8],
      ],
      height: 1.7,
      thickness: 1.2,
      color: [0.14, 0.25, 0.11],
    },
    // Along the lane side, across the house's long wall (same direction as
    // the gable hedge on the other side), clear of the house corner. On the
    // owner's green line it goes on round the gravel yard: past the lane end
    // to a corner off the pad, then back along the pad's south-west edge to
    // the back corner of the house, where it stops at the wooden wall of the
    // garden gate.
    {
      pts: [
        YARD_HEDGE_END,
        [13.2, -15.5],
        [17.475, -8.165],
        [18.315, -6.725],
        [19.155, -5.285],
        [19.995, -3.855],
        [21.242, -1.723],
      ],
      height: 1.55,
      thickness: 1.3,
      color: [0.13, 0.22, 0.11],
    },
    // Bed in front of the right wall (lane side), from the pillar to the
    // roadside hedge: yellow-green shrubs, a big sage one, a low mauve one,
    // and a tall dark shrub at the hedge corner.
    bedShrub(17.25, 3.72, 0.5, 0.7, 0.9, 0.8, SHRUB_YELLOW),
    bedShrub(17.8, 4.08, 0.25, 0.8, 0.95, 0.72, SHRUB_YELLOW),
    bedShrub(18.5, 4.0, 0.7, 0.9, 1.0, 0.88, SHRUB_SAGE),
    bedShrub(19.1, 4.55, 0.35, 0.8, 0.85, 0.85, SHRUB_YELLOW),
    bedShrub(19.75, 4.25, 0.1, 0.9, 0.95, 0.58, SHRUB_MAUVE),
    bedShrub(20.3, 4.7, 0.45, 0.75, 0.8, 0.95, SHRUB_YELLOW),
    bedShrub(20.75, 4.95, 0.2, 0.7, 0.75, 0.7, SHRUB_SAGE),
    bedShrub(21.5, 5.5, 0.98, 0.6, 0.95, 1.8, SHRUB_DARK),
    // Bed in front of the left wall (lane side), from the pillar to the lane
    // hedge: the tall plum grass at the pillar, then sage, grey-blue, mauve
    // and yellow-green shrubs along the wall, and a small dark one at the
    // hedge.
    bedShrub(19.29, 0.69, -0.52, 0.95, 1.05, 1.3, GRASS_PLUM),
    bedShrub(18.92, 0.3, -0.4, 0.85, 0.85, 0.78, SHRUB_SAGE),
    bedShrub(19.55, 0.12, -0.65, 0.8, 0.85, 0.55, SHRUB_BLUE),
    bedShrub(19.95, 0.45, -0.45, 0.85, 0.9, 0.85, SHRUB_YELLOW),
    bedShrub(20.45, -0.02, -0.6, 0.85, 0.9, 0.75, SHRUB_SAGE),
    bedShrub(20.9, 0.12, -0.45, 0.8, 0.8, 0.8, SHRUB_YELLOW),
    bedShrub(21.1, -0.55, -0.55, 0.8, 0.85, 0.6, SHRUB_MAUVE),
    bedShrub(21.5, -0.48, -0.45, 0.75, 0.8, 0.82, SHRUB_YELLOW),
    bedShrub(21.3, -1.05, -0.52, 0.6, 0.8, 1.05, SHRUB_DARK),
  ],
  walls: [
    // Low stone wall on the left of the lane as seen from the road (the south
    // side): a short straight wall square to the lane hedge, from its pillar to
    // the road-side end of the lane hedge, where it stops (about 3.5 m long).
    // The pillar sits on the wall's line. Shrubs stand in front of it in real
    // life.
    {
      pts: [
        [18.26, 0.02],
        [21.242, -1.723],
      ],
      height: 0.9,
      thickness: 0.4,
      color: [0.84, 0.79, 0.63],
    },
    // Low stone wall on the right of the lane (the north side): from the gate
    // pillar it bows along the lane edge and stops just before the roadside
    // hedge, clear of its face.
    {
      pts: [
        [16.5, 3.55],
        [18.05, 4.55],
        [19.45, 5.13],
        [20.65, 5.47],
        [20.9, 5.58],
      ],
      height: 0.9,
      thickness: 0.4,
      color: [0.84, 0.79, 0.63],
    },
  ],
  trees: [],
  props: [
    // Pillars at the mouth of the court, one on each side of the entrance, at
    // the inner end of each wall. The left pillar is turned to the wall's line.
    { x: 16.5, y: 3.42, w: 0.42, d: 0.42, h: 1.6, angle: 0.0, color: [0.9, 0.84, 0.66] },
    { x: 18.26, y: 0.02, w: 0.42, d: 0.42, h: 1.6, angle: -0.528, color: [0.9, 0.84, 0.66] },
    // The letterbox by the roadside hedge, at the mouth of the lane: a green
    // box on a dark post, turned square to the road.
    { x: 22.66, y: 5.96, w: 0.09, d: 0.09, h: 0.95, angle: -0.6, color: [0.3, 0.27, 0.24] },
    { x: 22.66, y: 5.96, w: 0.4, d: 0.3, h: 0.3, angle: -0.6, color: [0.17, 0.36, 0.25], bottom: 0.95 },
    // Green steel gate with a short grey plank wall on each side, closing the
    // gravel yard at the back corner of the house, just past the hedge end.
    ...gardenGate([4.6, -14.0], [4.9, -12.4]),
  ],
};

/**
 * Houses whose owner gave the real colours and openings. The key is the OSM
 * way id, so the footprint and the place stay the ones mapped on the ground.
 */
const REAL_HOUSES = new Map<number, RealHouse>([
  [
    // 19 route de Négreville, Le Poiré (Morville): a long single-storey
    // farmhouse, white render, slate roof. The lane wall carries the garage
    // door at the end of the house, then a French window, the front door and
    // windows.
    338180194,
    {
      height: 3.1,
      wall: [0.87, 0.83, 0.7],
      roof: [0.23, 0.25, 0.28],
      garages: 1,
      shutters: false,
      site: SITE_19,
    },
  ],
  [
    // 22 route de Négreville, Le Poiré (Morville): the neighbours' house right
    // next to number 19. Neither OSM nor IGN BD TOPO maps it, so its footprint
    // was measured on the IGN orthophoto (see extrahouses.ts). Single storey,
    // pale render, slate hipped roof. Generic colours are replaced here by the
    // ones read on the photo.
    PHOTO_HOUSE_ID,
    {
      height: 3.0,
      wall: [0.82, 0.79, 0.7],
      roof: [0.31, 0.34, 0.39],
      garages: 0,
      shutters: false,
      hip: true,
    },
  ],
]);

interface TreeItem {
  x: number;
  z: number;
  scale: number;
  conifer: boolean;
  /** Total height in metres read from the LiDAR HD height model, when known. */
  height?: number;
  /** Planted by the photo hedge layer, removed with it. */
  photo?: boolean;
  /** A 3D tree read from the aerial photo (crown scan); replaced on each scan. */
  crown?: boolean;
  /** A hedgerow tree: a clear trunk and a crown lifted above the lane. */
  hedgerow?: boolean;
}

/** A boulder on the high ground, from a real scree field or bare rock area. */
interface RockItem {
  x: number;
  z: number;
  scale: number;
}

interface BarrierItem {
  pts: WorldPoint[];
  style: BarrierStyle;
  /** Added from the orthophoto rather than from OSM; removable as a layer. */
  photo?: boolean;
}

interface RiverItem {
  pts: WorldPoint[];
  /** Half width of the ribbon, from the way's `width` or its waterway type. */
  half: number;
}

interface CellData {
  buildings: BuildingItem[];
  trees: TreeItem[];
  rocks: RockItem[];
  waters: AreaPoly[];
  rivers: RiverItem[];
  barriers: BarrierItem[];
  /** Priority signs, street lamps, gates and point barriers. */
  furniture: FurnitureItem[];
  /** Gravel courts and raised ground of houses checked on the spot. */
  yards: YardItem[];
  /** Small solid objects: bins, gates. */
  props: PropItem[];
}

interface YardItem {
  ring: WorldPoint[];
  /** Fill colour; grey gravel when left out. */
  color?: RGB;
  /** Tone spread as a share of the colour. */
  tone?: number;
  /** Height above the ground, in metres. */
  y?: number;
  /** Extra height over the terrain: raised ground and its ramp. */
  raise?: (x: number, z: number) => number;
  /** Grid margin outside the outline, where the raised ground blends down. */
  reach?: number;
}

interface PropItem {
  x: number;
  z: number;
  w: number;
  d: number;
  h: number;
  /** Plan angle from east towards north, in radians. */
  angle: number;
  color: RGB;
  bottom: number;
}

interface Cell {
  group: THREE.Group;
  geometries: THREE.BufferGeometry[];
}

type RGB = [number, number, number];

/** Tiny triangle accumulator with per-vertex colour and a wall/roof flag. */
class Builder {
  pos: number[] = [];
  nor: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  wall: number[] = [];

  tri(
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    uvs: [number, number][],
    color: RGB,
    wallFlag: number,
    upFacing = false,
  ): void {
    let n = normalOf(a, b, c);
    if (upFacing && n.y < 0) {
      const t = b;
      b = c;
      c = t;
      n = normalOf(a, b, c);
      const u = uvs[1];
      uvs[1] = uvs[2];
      uvs[2] = u;
    }
    for (const [v, uv] of [
      [a, uvs[0]],
      [b, uvs[1]],
      [c, uvs[2]],
    ] as [THREE.Vector3, [number, number]][]) {
      this.pos.push(v.x, v.y, v.z);
      this.nor.push(n.x, n.y, n.z);
      this.uv.push(uv[0], uv[1]);
      this.col.push(color[0], color[1], color[2]);
      this.wall.push(wallFlag);
    }
  }

  quad(
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    d: THREE.Vector3,
    uvs: [number, number][],
    color: RGB,
    wallFlag: number,
    upFacing = false,
  ): void {
    this.tri(a, b, c, [uvs[0], uvs[1], uvs[2]], color, wallFlag, upFacing);
    this.tri(a, c, d, [uvs[0], uvs[2], uvs[3]], color, wallFlag, upFacing);
  }

  bounds(): { minY: number; maxY: number } {
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 1; i < this.pos.length; i += 3) {
      minY = Math.min(minY, this.pos[i]);
      maxY = Math.max(maxY, this.pos[i]);
    }
    return { minY, maxY };
  }

  toGeometry(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geometry.setAttribute('aWall', new THREE.Float32BufferAttribute(this.wall, 1));
    geometry.computeBoundingSphere();
    return geometry;
  }
}

function normalOf(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): THREE.Vector3 {
  const ab = new THREE.Vector3().subVectors(b, a);
  const ac = new THREE.Vector3().subVectors(c, a);
  return new THREE.Vector3().crossVectors(ab, ac).normalize();
}

function hash(x: number, z: number, seed = 0): number {
  const s = Math.sin(x * 12.9898 + z * 78.233 + seed * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

/** Building values that mean a church, whatever their amenity tag says. */
const CHURCH_KINDS = new Set(['church', 'chapel', 'cathedral', 'abbey', 'basilica', 'monastery']);

const WALL_COLORS: RGB[] = [
  [0.93, 0.9, 0.84],
  [0.86, 0.79, 0.68],
  [0.8, 0.72, 0.62],
  [0.9, 0.86, 0.78],
  [0.76, 0.72, 0.7],
  [0.82, 0.74, 0.72],
];

const ROOF_COLORS: RGB[] = [
  [0.42, 0.24, 0.2],
  [0.32, 0.26, 0.26],
  [0.5, 0.32, 0.24],
  [0.28, 0.3, 0.33],
  [0.45, 0.36, 0.3],
];

/** Pale surrounds and sills, and the glass itself, for every window. */
const TRIM: RGB = [0.95, 0.93, 0.87];
/** Muted shutter paints: grey-green, oxblood and slate blue. */
const SHUTTER_COLORS: RGB[] = [
  [0.34, 0.43, 0.4],
  [0.42, 0.3, 0.26],
  [0.31, 0.37, 0.47],
];
const STONE: RGB = [0.8, 0.78, 0.72];
const GLASS: RGB = [0.14, 0.18, 0.22];

/**
 * Plaster walls, glass panes and tiled roofs in one material. The `aWall`
 * attribute tells the shader what it draws: 1 a wall, 2 a lit window, 3 a dark
 * window, 4 a roof, 0 a gable end or a flat roof. Panes take a low roughness
 * and, at night, one in two glows warm; roofs carry a tile or slate pattern
 * drawn from the face UV, so no texture is downloaded.
 */
function createBuildingMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.02,
  });
  const uniforms = { uNight: { value: 0 } };
  material.userData.uniforms = uniforms;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = uniforms.uNight;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float aWall;\nvarying float vWall;\nvarying vec2 vRoofUv;',
      )
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWall = aWall;\nvRoofUv = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying float vWall;\nvarying vec2 vRoofUv;\nuniform float uNight;',
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if (vWall > 3.5 && vWall < 5.5) {
          // Tiles: staggered courses, joints in shade, a slight tone per row.
          // The face UV is in metres, so a tile keeps one size on every roof.
          vec2 t = vRoofUv / vec2(0.5, 0.36);
          float row = floor(t.y);
          t.x += mod(row, 2.0) * 0.5;
          vec2 f = fract(t);
          float joint = min(smoothstep(0.0, 0.07, f.x), smoothstep(0.0, 0.08, f.y));
          diffuseColor.rgb *= 0.62 + 0.38 * joint;
          diffuseColor.rgb *= 0.92 + 0.16 * fract(row * 0.37);
        }
        if (vWall > 5.5) {
          // Gravel: one tone per stone, from the face UV in metres.
          vec2 g = floor(vRoofUv * 9.0);
          float stone = fract(sin(dot(g, vec2(12.9898, 78.233))) * 43758.5453);
          diffuseColor.rgb *= 0.84 + stone * 0.24;
        }
        if (vWall > 1.5 && vWall < 2.5 && uNight > 0.01) {
          // A lit window throws warm light on the plaster around it.
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0, 0.8, 0.5), uNight * 0.88);
        }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (vWall > 1.5 && vWall < 2.5) {
          // Lit panes give their own light: a dim village at night still shows
          // warm windows, whatever the moon does.
          totalEmissiveRadiance += vec3(1.0, 0.72, 0.36) * uNight * 0.9;
        }`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        '#include <roughnessmap_fragment>\nif (vWall > 1.5 && vWall < 3.5) roughnessFactor = 0.18;',
      )
      .replace(
        '#include <metalnessmap_fragment>',
        '#include <metalnessmap_fragment>\nif (vWall > 1.5 && vWall < 3.5) metalnessFactor = 0.12;',
      );
  };
  material.customProgramCacheKey = () => 'facade-glass-roof-v3';
  material.side = THREE.FrontSide;
  return material;
}

/** Octagon of a stop sign, centred on the 128 px canvas. */
function octagonPath(ctx: CanvasRenderingContext2D, radius: number): void {
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const angle = Math.PI / 8 + (i * Math.PI) / 4;
    const x = 64 + Math.cos(angle) * radius;
    const y = 64 + Math.sin(angle) * radius;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

/**
 * Outline of a priority sign: the octagon of the stop, the triangle of the
 * give way sign and the diamond of the priority road. The canvas corners stay
 * outside it, so a sign keeps its real shape instead of a square sticker.
 */
function signOutline(ctx: CanvasRenderingContext2D, kind: SignKind): void {
  if (kind === 'stop') {
    octagonPath(ctx, 63);
    return;
  }
  ctx.beginPath();
  if (kind === 'give_way') {
    ctx.moveTo(8, 10);
    ctx.lineTo(120, 10);
    ctx.lineTo(64, 116);
  } else {
    ctx.moveTo(64, 3);
    ctx.lineTo(125, 64);
    ctx.lineTo(64, 125);
    ctx.lineTo(3, 64);
  }
  ctx.closePath();
}

/**
 * Face of a priority sign, drawn once on a canvas: stop, give way and the
 * yellow diamond. The transparent corners let the plate take the outline of
 * the sign instead of a square sticker.
 */
function signTexture(kind: SignKind): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, 128, 128);
  ctx.lineJoin = 'round';

  if (kind === 'stop') {
    octagonPath(ctx, 63);
    ctx.fillStyle = '#f2f2ee';
    ctx.fill();
    octagonPath(ctx, 54);
    ctx.fillStyle = '#c1121f';
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 36px Arial, Helvetica, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('STOP', 64, 67);
  } else if (kind === 'give_way') {
    signOutline(ctx, 'give_way');
    ctx.fillStyle = '#f2f2ee';
    ctx.fill();
    ctx.lineWidth = 13;
    ctx.strokeStyle = '#c1121f';
    ctx.stroke();
  } else {
    signOutline(ctx, 'priority');
    ctx.fillStyle = '#f2f2ee';
    ctx.fill();
    const diamond = (inner: number, fill: string): void => {
      ctx.beginPath();
      ctx.moveTo(64, 64 - inner);
      ctx.lineTo(64 + inner, 64);
      ctx.lineTo(64, 64 + inner);
      ctx.lineTo(64 - inner, 64);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    };
    diamond(50, '#f2c500');
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/** Face of a street-name plate: blue plate, white border and white name. */
function streetNameTexture(label: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 104;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  ctx.fillStyle = '#1c4a86';
  ctx.fillRect(0, 0, 512, 104);
  ctx.strokeStyle = '#f2f4f6';
  ctx.lineWidth = 6;
  ctx.strokeRect(7, 7, 498, 90);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const text = label.toLocaleUpperCase('fr-FR');
  let size = 52;
  do {
    ctx.font = `bold ${size}px Arial, Helvetica, sans-serif`;
    size -= 2;
  } while (ctx.measureText(text).width > 452 && size > 18);
  ctx.fillText(text, 256, 55);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/**
 * Back of a sign plate, as an alpha mask for the grey back material: white
 * inside the outline, black outside. The back shows no colour, no text and no
 * square corners, only the plain grey shape of the plate.
 */
function signMaskTexture(kind: SignKind): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, 128, 128);
  ctx.lineJoin = 'round';
  signOutline(ctx, kind);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  // The red border of the give way sign straddles the triangle path: the
  // mask takes the border whole.
  if (kind === 'give_way') {
    ctx.lineWidth = 13;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.anisotropy = 4;
  return texture;
}

/** Highest point of a crown geometry above its own origin, metres. */
function geometryTop(geometry: THREE.BufferGeometry): number {
  geometry.computeBoundingBox();
  return Math.max(0.1, geometry.boundingBox?.max.y ?? 1);
}

export class DetailLayer {
  readonly group = new THREE.Group();
  private cells = new Map<string, Cell>();
  private building = new Set<string>();
  /** Cells to build, a few per frame: see CELLS_PER_FRAME. */
  private pending: string[] = [];
  private queued = new Set<string>();
  private data = new Map<string, CellData>();
  /** Building volumes of the streamed cells, for the camera collision. */
  private boxesByCell = new Map<string, BuildingBox[]>();
  private boxCache: BuildingBox[] | null = null;
  private quality: QualityPreset;
  private roads: RawWay[] = [];
  /** Painted aprons of the crossings, to keep details off them too. */
  private junctions: JunctionDisc[] = [];
  /** Carriageway axes, so a door faces the lane rather than the back garden. */
  private roadIndex: RoadIndex | null = null;
  /** Cells written by the tile currently being ingested, refreshed at its end. */
  private ingestTouched: Set<string> | null = null;
  private proj: LocalProjection | null = null;
  /** Cells that received at least one hedge read from the orthophoto. */
  private photoCells = new Set<string>();
  /** Cells holding 3D trees read from the orthophoto (crown scan). */
  private crownCells = new Set<string>();
  /** Cells holding signs read from the painted markings (marking scan). */
  private markingCells = new Set<string>();
  /** Raised site of a house checked on the spot: its real footprint and lift. */
  private site: BuiltSite | null = null;

  private buildingMaterial = createBuildingMaterial();
  private signMaterials: Record<SignKind, THREE.MeshStandardMaterial>;
  private signBackMaterials: Record<SignKind, THREE.MeshStandardMaterial>;
  /** One textured material per street name, drawn once on a canvas. */
  private nameMaterials = new Map<string, THREE.MeshStandardMaterial>();
  private nameBackMaterial = new THREE.MeshStandardMaterial({
    color: 0x9a9fa2,
    roughness: 0.8,
    metalness: 0.05,
    side: THREE.BackSide,
  });
  /** Road ways whose street-name plates are already placed. */
  private seenStreetWays = new Set<number>();
  /** Positions of placed plates, by lower-case name, to avoid twins. */
  private streetNamePlaced = new Map<string, Array<{ x: number; z: number }>>();
  private barrierMaterial = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.95,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });
  /**
   * Hedge volumes on their own, so the season can tint them: the same material
   * would turn the stone walls rufous in autumn as well.
   */
  private hedgeBarrierMaterial = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.95,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });
  /**
   * Leaf tufts and woody stems, only around the rider (see hedgeLod). The
   * tufts are thin leaf blades, so the material renders both faces and takes
   * the per-leaf tint baked into the geometry. Lambert shading: a hedge that
   * fills the view is plain diffuse foliage, and the cheaper shader keeps the
   * frame rate when the camera looks across a row of hedges.
   */
  private hedgeLeafMaterial = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    vertexColors: true,
    side: THREE.DoubleSide,
  });
  private stemMaterial = new THREE.MeshStandardMaterial({
    color: 0x5f4735,
    roughness: 1,
    flatShading: true,
  });
  private stemGeometry = new THREE.CylinderGeometry(0.55, 1, 1, 4).translate(0, 0.5, 0);
  private hedgeDetailGroup: THREE.Group | null = null;
  private hedgeDetailX = Number.POSITIVE_INFINITY;
  private hedgeDetailZ = Number.POSITIVE_INFINITY;
  private hedgeDetailDirty = true;
  /**
   * Distance to ride before the foliage is rebuilt around a new centre. Zero
   * means the normal step (a share of the radius). In a very dense bocage the
   * clump budget stops short of the radius, so the step shrinks and the edge
   * is refreshed before it falls far behind the rider.
   */
  private hedgeDetailStep = 0;
  /** Time of the last leaf-tuft rebuild; successive hedge batches are spaced. */
  private hedgeDetailBuiltAt = 0;
  /** Foliage rebuild in progress, spread over frames. */
  private hedgeBuild: PendingHedgeBuild | null = null;
  /** Cells waiting for a photo-hedge refresh, spread over the next frames. */
  private photoRefreshQueue: string[] = [];
  private photoRefreshQueued = new Set<string>();
  /** Visible cells whose data changed (LiDAR heights) and must be rebuilt. */
  private dataDirty = new Set<string>();
  /** Animated ripples on every water surface: lakes, rivers and sea inlets. */
  private waterUniforms = { time: { value: 0 } };
  private waterTime = 0;
  private waterMaterial = new THREE.MeshStandardMaterial({
    color: 0x2d5f76,
    roughness: 0.12,
    metalness: 0.45,
    transparent: true,
    opacity: 0.86,
  });
  private trunkGeometry = new THREE.CylinderGeometry(0.11, 0.19, 1.7, 5).translate(0, 0.85, 0);
  /** Crown of a broadleaf tree: limbs and leaf tufts (see broadleafCrownGeometry). */
  private leafGeometry = broadleafCrownGeometry(23);
  /** Three clusters of broad leaves, so a hedge does not repeat one shape. */
  private clumpGeometries = [1, 2, 3].map((seed) => hedgeLeafClusterGeometry(seed));
  /** Branches and leaf tufts for the hedgerow tree crowns. */
  private hedgeCrown = hedgeCrownGeometry(37);
  /** Crown of a conifer: a dark core wrapped in needle skirts. */
  private coniferGeometry = coniferCrownGeometry(51);
  /** Top of each unit crown, metres: what a tree measured by LiDAR is scaled to. */
  private leafTop = geometryTop(this.leafGeometry);
  private hedgeTop = geometryTop(this.hedgeCrown);
  private coniferTop = geometryTop(this.coniferGeometry);
  private trunkMaterial = new THREE.MeshStandardMaterial({ color: 0x4a3628, roughness: 1 });
  /** Leaf and bark colours are baked into the crown; the instance only tints it. */
  private leafMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.95,
    vertexColors: true,
    side: THREE.DoubleSide,
    emissive: 0x0a1206,
    emissiveIntensity: 0.55,
  });
  private coniferMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.95,
    vertexColors: true,
    side: THREE.DoubleSide,
    emissive: 0x060a06,
    emissiveIntensity: 0.45,
  });
  /** Faceted boulders: no texture, one draw call per cell. */
  private rockGeometry = new THREE.DodecahedronGeometry(1, 0);
  private rockMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.96,
    metalness: 0,
    flatShading: true,
  });
  /** Hedgerow crowns: bark and leaf colours are baked into the geometry. */
  private hedgeTreeMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.95,
    vertexColors: true,
    side: THREE.DoubleSide,
    emissive: 0x0d1408,
    emissiveIntensity: 0.7,
  });

  constructor(
    private hf: HeightField,
    private land: LandCover,
    quality: QualityPreset,
    private mnh: MnhField | null = null,
  ) {
    this.quality = quality;
    this.group.name = 'details';
    const signTextures: Record<SignKind, THREE.CanvasTexture> = {
      stop: signTexture('stop'),
      give_way: signTexture('give_way'),
      priority: signTexture('priority'),
    };
    const signMaterial = (kind: SignKind): THREE.MeshStandardMaterial =>
      new THREE.MeshStandardMaterial({
        map: signTextures[kind],
        transparent: true,
        alphaTest: 0.35,
        roughness: 0.65,
        metalness: 0.05,
        side: THREE.FrontSide,
      });
    const signMasks: Record<SignKind, THREE.CanvasTexture> = {
      stop: signMaskTexture('stop'),
      give_way: signMaskTexture('give_way'),
      priority: signMaskTexture('priority'),
    };
    // The back of the plate: the same outline in plain grey, cut out by the
    // mask so no colour, no text and no square corners show from behind.
    const signBackMaterial = (kind: SignKind): THREE.MeshStandardMaterial =>
      new THREE.MeshStandardMaterial({
        color: 0x9a9fa2,
        alphaMap: signMasks[kind],
        alphaTest: 0.5,
        roughness: 0.8,
        metalness: 0.05,
        side: THREE.BackSide,
      });
    this.signMaterials = {
      stop: signMaterial('stop'),
      give_way: signMaterial('give_way'),
      priority: signMaterial('priority'),
    };
    this.signBackMaterials = {
      stop: signBackMaterial('stop'),
      give_way: signBackMaterial('give_way'),
      priority: signBackMaterial('priority'),
    };
    // A gentle moving ripple on the flat water surfaces: the same material is
    // shared by every cell, so the whole water moves without a rebuild.
    this.waterMaterial.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.waterUniforms.time;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWaterWorld;')
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\nvWaterWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform float uTime;\nvarying vec3 vWaterWorld;',
        )
        .replace(
          '#include <normal_fragment_begin>',
          '#include <normal_fragment_begin>\n' +
            'float waterRipple = sin(vWaterWorld.x * 0.7 + uTime * 1.8) * 0.045\n' +
            '                  + sin(vWaterWorld.z * 0.9 - uTime * 1.4) * 0.035;\n' +
            'normal.x += waterRipple;\n' +
            'normal.z += cos(vWaterWorld.z * 0.6 + uTime * 1.1) * 0.035;\n' +
            'normal = normalize(normal);',
        );
    };
    this.waterMaterial.customProgramCacheKey = () => 'water-ripples-v1';
  }

  setQuality(quality: QualityPreset): void {
    this.quality = quality;
    // The foliage radius and density change with the preset: rebuild it.
    this.hedgeDetailDirty = true;
  }

  /** LiDAR HD height model: real heights for buildings and trees where it covers. */
  setMnh(mnh: MnhField | null): void {
    this.mnh = mnh;
  }

  /**
   * After dark, one window in two glows warm. The state is baked per pane, so
   * a house keeps the same lit windows as the rider goes by.
   */
  setNight(night: number): void {
    this.buildingMaterial.userData.uniforms.uNight.value = Math.max(0, Math.min(1, night));
  }

  /**
   * Autumn leaves and snow on the trees. The materials are shared by every
   * tree, so the whole layer changes colour without rebuilding a cell.
   */
  setSeason(leaf: number, snow: number): void {
    const autumn = new THREE.Color(0xb0662a);
    const snowy = new THREE.Color(0x8f9ea6);
    this.leafMaterial.color.set(0x2f4a24).lerp(autumn, Math.min(1, leaf));
    this.hedgeTreeMaterial.color.set(0xffffff).lerp(autumn, Math.min(0.6, leaf));
    // The hedge follows the season as a whole: its volume under the leaves too,
    // otherwise the exposed green volume fights the rufous leaves in autumn.
    for (const material of [this.hedgeLeafMaterial, this.hedgeBarrierMaterial]) {
      material.color.set(0xffffff).lerp(autumn, Math.min(0.8, leaf));
      material.color.lerp(snowy, Math.min(0.5, snow * 0.45));
    }
    this.coniferMaterial.color.set(0x243c22).lerp(snowy, Math.min(1, snow * 0.45));
    this.rockMaterial.color.set(0xffffff).lerp(snowy, Math.min(0.6, snow * 0.6));
  }

  /**
   * Bucket all OSM details into cells once, at load time.
   *
   * `breathe` is awaited between the sections and every few hundred items, so
   * a region rebuild never blocks the ride for a noticeable stretch.
   */
  async prepare(
    world: WorldData,
    proj: LocalProjection,
    breathe?: () => Promise<void>,
    junctions: JunctionDisc[] = [],
  ): Promise<void> {
    await this.ingest(world, proj, breathe, junctions, false, this.land);
  }

  /**
   * Bucket the content of a new tile into the existing cells, in place. The
   * cells already drawn are refreshed one by one without touching the rest of
   * the layer, and the next cells streamed use the new data.
   */
  async append(
    delta: WorldData,
    proj: LocalProjection,
    allRoads: RawWay[],
    cover: LandCover,
    breathe?: () => Promise<void>,
    junctions: JunctionDisc[] = [],
  ): Promise<void> {
    const world: WorldData = { ...delta, roads: allRoads };
    await this.ingest(world, proj, breathe, junctions, true, cover);
    this.hedgeDetailDirty = true;
  }

  private async ingest(
    world: WorldData,
    proj: LocalProjection,
    breathe: (() => Promise<void>) | undefined,
    junctions: JunctionDisc[],
    incremental: boolean,
    cover: LandCover,
  ): Promise<void> {
    this.junctions = junctions;
    const touched = new Set<string>();
    this.ingestTouched = touched;
    if (!incremental) {
      this.data.clear();
      this.boxesByCell.clear();
      this.boxCache = null;
      this.cancelHedgeBuild();
      this.clearHedgeDetail();
      this.photoCells.clear();
      this.crownCells.clear();
      this.markingCells.clear();
      this.dataDirty.clear();
      this.seenStreetWays.clear();
      this.streetNamePlaced.clear();
    }
    this.hedgeDetailDirty = true;

    const cellOf = (x: number, z: number) => `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
    const ensure = (key: string): CellData => {
      touched.add(key);
      let d = this.data.get(key);
      if (!d) {
        d = {
          buildings: [],
          trees: [],
          rocks: [],
          waters: [],
          rivers: [],
          barriers: [],
          furniture: [],
          yards: [],
          props: [],
        };
        this.data.set(key, d);
      }
      return d;
    };

    // One road index for the whole load: buildings, hedges and trees all have
    // to clear the blacktop, and rebuilding it per section is wasted work.
    const roads = buildRoadIndex(world.roads, proj, junctions);
    this.roadIndex = roads;

    // --- Buildings -------------------------------------------------------
    // A real garden needs the road ways and the projection: keep them before
    // the buildings are bucketed.
    this.roads = world.roads;
    this.proj = proj;
    if (!incremental) this.site = null;
    if (!this.site) {
      for (const way of world.buildings) {
        const site = REAL_HOUSES.get(way.id)?.site;
        if (site) {
          this.site = buildRealSite(site, proj, roads);
          break;
        }
      }
    }
    // Coarse grid of building centres: a street-name plate only stands where
    // houses line the street, not along a bare country road.
    const builtCells = new Set<string>();
    let built = 0;
    for (const way of world.buildings) {
      if (breathe && ++built % 150 === 0) await breathe();
      const ring = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      if (ring.length < 4) continue;
      if (isClosed(ring)) ring.pop();
      if (ring.length < 3) continue;

      // A façade mapped onto the blacktop (narrow old street, or a building
      // drawn over the axis) would stand in the lane: push its corners back
      // behind a pavement, and drop the footprint when it still spans the road.
      // The pavement also keeps signs, traffic lights and street-name plates
      // in front of the walls. A house checked on the spot uses its real walls.
      const real = REAL_HOUSES.get(way.id);
      const safe = clampToRoadside(
        real?.site && this.site ? this.site.ring : ring,
        roads,
        BUILDING_SETBACK,
      );

      let cx = 0;
      let cz = 0;
      for (const p of safe) {
        cx += p.x;
        cz += p.z;
      }
      cx /= safe.length;
      cz /= safe.length;
      const road = roads.nearest(cx, cz);
      if (road && road.dist < road.half + ROAD_EDGE) continue;
      // The Arc is mapped as a building and the tower has kiosks under it:
      // the procedural monuments stand there instead.
      if (inLandmarkFootprint(cx, cz, proj)) continue;

      const seed = hash(Math.round(cx), Math.round(cz), way.id);
      const levels = Number.parseFloat(way.tags['building:levels'] ?? '');
      const taggedHeight = Number.parseFloat(way.tags.height ?? '');
      // Untagged village houses are a two-storey cottage, not a nine-metre
      // block: the old 6–10 m range stacked three window rows on every façade.
      let height = Number.isFinite(taggedHeight) ? taggedHeight : Number.isFinite(levels) ? levels * 3.2 : 5.2 + seed * 1.6;
      height = Math.max(3, Math.min(45, height));

      const kind = (way.tags.building ?? way.tags['building:part'] ?? '').toLowerCase();
      const worship = way.tags.amenity === 'place_of_worship' || CHURCH_KINDS.has(kind);
      // A village church is taller than the houses around it: a nave of two
      // storeys and a tower, never a cottage with a cross.
      if (worship) height = Math.min(45, Math.max(height, 10 + seed * 4));

      if (real) {
        height = real.height;
        this.addRealGarden(real);
      }
      const wall = real?.wall ?? WALL_COLORS[Math.floor(seed * WALL_COLORS.length) % WALL_COLORS.length];
      const roof =
        real?.roof ?? ROOF_COLORS[Math.floor(hash(cx, cz, 7) * ROOF_COLORS.length) % ROOF_COLORS.length];

      const tone = 0.95 + seed * 0.1;
      const paint: RGB = real ? wall : [wall[0] * tone, wall[1] * tone, wall[2] * tone];
      const item: BuildingItem = {
        ring: safe,
        height,
        ownHeight: height,
        wall: paint,
        roof,
        kind,
        worship,
        seed,
        real,
      };
      // Real height read on the LiDAR HD model where it covers the ground.
      if (!real && !worship) item.height = this.lidarWall(item);
      ensure(cellOf(cx, cz)).buildings.push(item);
      builtCells.add(`${Math.floor(cx / BUILT_CELL)},${Math.floor(cz / BUILT_CELL)}`);
    }
    if (breathe) await breathe();

    // --- Water areas -----------------------------------------------------
    for (const area of cover.waterAreas()) {
      const cx = (area.bbox[0] + area.bbox[2]) / 2;
      const cz = (area.bbox[1] + area.bbox[3]) / 2;
      ensure(cellOf(cx, cz)).waters.push(area);
    }

    // --- Rivers / streams ------------------------------------------------
    for (const way of world.waterways) {
      if (way.tags.waterway === 'riverbank') continue;
      const pts = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      if (pts.length < 2) continue;
      const mid = pts[Math.floor(pts.length / 2)];
      ensure(cellOf(mid.x, mid.z)).rivers.push({ pts, half: waterHalfWidth(way.tags) });
    }

    // --- Walls, hedges and fences ------------------------------------------
    for (const key of this.bucketBarriers(world.barriers ?? [], proj, false, roads)) {
      touched.add(key);
    }

    // --- Street furniture: signs, lamps, gates and point barriers ---------
    // A gate or a bollard is set across the wall it stands in when a barrier
    // line runs nearby, otherwise across the road: the opening it leaves in
    // the wall is filled by the gate leaves instead of showing a hole.
    const barrierLines = BarrierLineIndex.build(world.barriers ?? [], proj);
    for (const point of world.furniture ?? []) {
      const kind = furnitureKindOf(point.tags);
      if (!kind) continue;
      const raw = proj.toWorld(point.lon, point.lat);
      // The road beside the point, not the junction apron: a sign or a lamp
      // needs the road tangent, and the apron would give the radius from the
      // junction centre instead.
      const road = roads.nearestAxis(raw.x, raw.z);
      // A gate or a block mapped on the carriageway would close the lane the
      // rider follows: it is left out instead of standing across the road.
      if (road && barrierOnRoad(kind, road.dist, road.half)) continue;
      const barrier = barrierLines.nearest(raw.x, raw.z, 6);
      const size = furnitureSize(kind, point.tags);

      // Signs, lamps and bollards stay off the carriageway: one mapped on the
      // blacktop is pushed to the kerb, like a wall mapped on the road axis.
      let x = raw.x;
      let z = raw.z;
      if (kind === 'stop' || kind === 'give_way' || kind === 'priority' || kind === 'traffic_signal' || kind === 'street_lamp' || kind === 'bollard') {
        const safe = clampToRoadside([raw], roads, 0.35)[0];
        x = safe.x;
        z = safe.z;
      }

      let tx = 1;
      let tz = 0;
      let nx = 0;
      let nz = 1;
      if (kind === 'stop' || kind === 'give_way' || kind === 'priority' || kind === 'traffic_signal') {
        // The face looks back at the traffic coming along the road; a node
        // tagged `direction=backward` faces the traffic running the other way.
        if (road) {
          const facing = signFacing(point.tags, road.tx, road.tz);
          nx = facing.nx;
          nz = facing.nz;
          // A node mapped on the axis goes to the kerb on the right-hand side
          // of the traffic it applies to. A backward sign applies to the other
          // traffic, so it crosses to the opposite kerb when that kerb is free:
          // at a junction mouth the other side is often the crossing road, and
          // the sign then keeps its side.
          if (signAgainst(point.tags) && road.dist < 0.45) {
            const mx = 2 * road.x - x;
            const mz = 2 * road.z - z;
            const there = roads.nearest(mx, mz);
            if (!there || there.dist >= roadOffset(there.half, 0.35) - 0.01) {
              x = mx;
              z = mz;
            }
          }
        } else if (barrier) {
          nx = -barrier.tz;
          nz = barrier.tx;
        } else {
          nx = -1;
          nz = 0;
        }
        tx = -nz;
        tz = nx;
      } else if (kind === 'street_lamp') {
        // The arm reaches over the carriageway from the kerb.
        if (road) {
          const dx = road.x - raw.x;
          const dz = road.z - raw.z;
          const len = Math.hypot(dx, dz);
          if (len > 0.2) {
            nx = dx / len;
            nz = dz / len;
          } else {
            nx = 1;
            nz = 0;
          }
        } else {
          nx = 1;
          nz = 0;
        }
        tx = -nz;
        tz = nx;
      } else if (barrier) {
        tx = barrier.tx;
        tz = barrier.tz;
        nx = -tz;
        nz = tx;
      } else if (road) {
        // No wall line: a gate closes a track, across its direction.
        tx = -road.tz;
        tz = road.tx;
        nx = -tz;
        nz = tx;
      }
      const item: FurnitureItem = {
        kind,
        x,
        z,
        tx,
        tz,
        nx,
        nz,
        width: size.width,
        height: size.height,
      };
      ensure(cellOf(x, z)).furniture.push(item);
    }

    // --- Street-name plates: named streets in built-up areas --------------
    // OSM puts the name on the road way, not on a sign node: a plate is raised
    // beside each end of a named street that runs past houses, facing the
    // traffic that comes along it.
    for (const way of world.roads) {
      if (this.seenStreetWays.has(way.id)) continue;
      this.seenStreetWays.add(way.id);
      if (!STREET_NAME_HIGHWAYS.has(way.tags.highway ?? '')) continue;
      const label = (way.tags.name ?? '').trim();
      if (label.length < 2 || label.length > 40) continue;
      if (way.coords.length < 2) continue;
      const pts = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      const key = label.toLocaleLowerCase('fr-FR');
      const placed = this.streetNamePlaced.get(key) ?? [];
      for (const atStart of [true, false]) {
        const p = atStart ? pts[0] : pts[pts.length - 1];
        const q = atStart ? pts[1] : pts[pts.length - 2];
        const dx = q.x - p.x;
        const dz = q.z - p.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.5) continue;
        const bx = Math.floor(p.x / BUILT_CELL);
        const bz = Math.floor(p.z / BUILT_CELL);
        let builtHere = false;
        for (let ox = -1; ox <= 1 && !builtHere; ox++) {
          for (let oz = -1; oz <= 1 && !builtHere; oz++) {
            if (builtCells.has(`${bx + ox},${bz + oz}`)) builtHere = true;
          }
        }
        if (!builtHere) continue;
        // Face the traffic coming along the street: at the start the face
        // looks back out of the way, at the end it looks back into it.
        const sign = atStart ? -1 : 1;
        const nx = (dx / len) * sign;
        const nz = (dz / len) * sign;
        const width = streetNamePlateWidth(label);
        // The plate stands across the street: the post moves toward the road
        // by half the plate so the text stays in front of the façades. The
        // post stands at the kerb on the right of the traffic that reads the
        // plate, set back from the junction the street way ends at.
        const clearance = Math.min(0.35, BUILDING_SETBACK - 0.04 - width / 2);
        const safe = streetNameSpot(p, q, atStart, roads, clearance);
        if (placed.some((o) => Math.hypot(o.x - safe.x, o.z - safe.z) < 12)) continue;
        placed.push({ x: safe.x, z: safe.z });
        const plate: FurnitureItem = {
          kind: 'street_name',
          label,
          x: safe.x,
          z: safe.z,
          tx: -nz,
          tz: nx,
          nx,
          nz,
          width,
          height: 0.26,
        };
        ensure(cellOf(safe.x, safe.z)).furniture.push(plate);
      }
      this.streetNamePlaced.set(key, placed);
    }
    if (breathe) await breathe();

    // --- Trees: OSM nodes + procedural forests ---------------------------
    let planted = 0;
    for (const tree of world.trees) {
      if (breathe && ++planted % 400 === 0) await breathe();
      const p = proj.toWorld(tree.lon, tree.lat);
      // Above the tree line the ground is snow, scree and grass: a mapped
      // tree there is a mapping slip, not a larch at 2700 m.
      const ground = this.hf.rawGroundAt(p.x, p.z);
      if (ground !== null && ground > TREE_LINE) continue;
      const seed = hash(p.x, p.z, 3);
      const scale = 0.8 + seed * 0.7;
      if (treeOverRoad(roads, p.x, p.z, scale)) continue;
      const item: TreeItem = { x: p.x, z: p.z, scale, conifer: seed > 0.55 };
      const height = this.lidarTreeHeight(p.x, p.z, 1.6);
      if (height !== undefined) item.height = height;
      ensure(cellOf(p.x, p.z)).trees.push(item);
    }

    const forestAreas = [
      ...cover.withSurface(SURFACE.Forest),
      ...cover.withSurface(SURFACE.Grass).slice(0, 60),
    ];
    let budget = 26000;
    let wooded = 0;
    for (const area of forestAreas) {
      if (breathe && ++wooded % 10 === 0) await breathe();
      const step = 9 / Math.max(0.35, this.quality.treeDensity);
      const [minX, minZ, maxX, maxZ] = area.bbox;
      let row = 0;
      for (let z = minZ; z < maxZ; z += step) {
        // A single large wood can hold thousands of trees: the rows are spread
        // too, otherwise one area still blocked the main thread by itself.
        if (breathe && ++row % 25 === 0) await breathe();
        for (let x = minX; x < maxX; x += step) {
          if (budget <= 0) break;
          const jx = x + hash(x, z, 11) * step;
          const jz = z + hash(x, z, 17) * step;
          const seed = hash(Math.round(jx), Math.round(jz), 23);
          // Thin out grass so only woods read as dense forest.
          const chance = area.surface === SURFACE.Forest ? 0.72 : 0.08;
          if (seed > chance) continue;
          if (!insideRing(jx, jz, area.ring)) continue;
          // The tree line: a meadow above it is alpine grass, not a wood.
          const ground = this.hf.rawGroundAt(jx, jz);
          if (ground !== null && ground > TREE_LINE) continue;
          const scale = 0.75 + seed * 0.9;
          // A forest edge stops at the kerb: no crown over the lane.
          if (treeOverRoad(roads, jx, jz, scale)) continue;
          const cell = ensure(cellOf(jx, jz));
          const tree: TreeItem = { x: jx, z: jz, scale, conifer: hash(jx, jz, 29) > 0.45 };
          const height = this.lidarTreeHeight(jx, jz, 1.6);
          if (height !== undefined) tree.height = height;
          cell.trees.push(tree);
          budget--;
        }
      }
    }

    // --- Alpine boulders --------------------------------------------------
    // The DEM mesh shows a 5 m ground: on the slopes it stays smooth. Scree
    // and bare rock are mapped in OSM, so stones stand there; erratics also
    // dot the high pastures and the banks of the climb. They read as ground
    // detail next to the rider and stream out with their cell. Each source
    // keeps its own budget: a cliff field must not use up the stones of the
    // pastures the climb runs through.
    const grassStones = { left: 1500 };
    const rockStones = { left: 1100 };
    const freeStones = { left: 400 };
    const plantStone = (
      x: number,
      z: number,
      minHeight: number,
      budget: { left: number },
      big = false,
    ): void => {
      if (budget.left <= 0) return;
      const h = this.hf.rawGroundAt(x, z);
      if (h === null || h < minHeight) return;
      // A stone belongs to a bank, not to a flat pasture; above the tree line
      // the whole ground is scree and holds some.
      if (h < 1600 && this.hf.steepness(x, z, 10) < 14) return;
      // A scree field also has crags: a few metres of rock read from the road,
      // where a one-metre stone is only a speck. On the climb a pasture stone
      // is a two- to eight-metre boulder; above the tree line they grow again.
      const scale = big
        ? 1.2 + hash(x, z, 83) * 5
        : h > 2000
          ? 1 + hash(x, z, 83) * 3.5
          : 1 + hash(x, z, 83) * 2;
      if (treeOverRoad(roads, x, z, scale * 0.7)) return;
      ensure(cellOf(x, z)).rocks.push({ x, z, scale });
      budget.left--;
    };

    // Ground with no OSM cover: the steep banks along the climb still show
    // their stones. The scans stay around the start, where the rider looks:
    // a budget spent on the far edge of the region is a budget not seen.
    const reach = Math.min(700, world.radius);
    let scanMinX = -reach;
    let scanMaxX = reach;
    let scanMinZ = -reach;
    let scanMaxZ = reach;
    if (incremental) {
      let minX = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxZ = -Infinity;
      const grow = (x: number, z: number): void => {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
      };
      for (const area of cover.areas) {
        grow(area.bbox[0], area.bbox[1]);
        grow(area.bbox[2], area.bbox[3]);
      }
      for (const bucket of [world.roads, world.buildings, world.barriers ?? []]) {
        for (const way of bucket) {
          for (const c of way.coords) {
            const p = proj.toWorld(c.lon, c.lat);
            grow(p.x, p.z);
          }
        }
      }
      for (const tree of world.trees) {
        const p = proj.toWorld(tree.lon, tree.lat);
        grow(p.x, p.z);
      }
      if (Number.isFinite(minX)) {
        scanMinX = minX - 60;
        scanMaxX = maxX + 60;
        scanMinZ = minZ - 60;
        scanMaxZ = maxZ + 60;
      } else {
        scanMinX = 0;
        scanMaxX = 0;
        scanMinZ = 0;
        scanMaxZ = 0;
      }
    }
    let stoneRows = 0;
    for (let z = scanMinZ; z <= scanMaxZ && freeStones.left > 0; z += 34) {
      if (breathe && ++stoneRows % 6 === 0) await breathe();
      for (let x = scanMinX; x <= scanMaxX && freeStones.left > 0; x += 34) {
        if (hash(x, z, 117) > 0.2) continue;
        const jx = x + hash(x, z, 119) * 34;
        const jz = z + hash(x, z, 121) * 34;
        if (cover.at(jx, jz) !== -1) continue;
        plantStone(jx, jz, 700, freeStones);
      }
    }

    // Stones on the verges: the bank beside the blacktop is where the rider
    // looks, and a pasture stone a hundred metres away is only a speck. The
    // scan stays around the start, where the climb is in view.
    let vergeStones = 800;
    for (let z = scanMinZ; z <= scanMaxZ && vergeStones > 0; z += 7) {
      if (breathe && ++stoneRows % 8 === 0) await breathe();
      for (let x = scanMinX; x <= scanMaxX && vergeStones > 0; x += 7) {
        if (hash(x, z, 131) > 0.25) continue;
        const jx = x + hash(x, z, 133) * 7;
        const jz = z + hash(x, z, 137) * 7;
        const hit = roads.nearest(jx, jz);
        if (!hit) continue;
        const edge = hit.half + ROAD_EDGE;
        if (hit.dist < edge + 1 || hit.dist > edge + 9) continue;
        const h = this.hf.rawGroundAt(jx, jz);
        if (h === null || h < 700) continue;
        if (cover.at(jx, jz) === SURFACE.Water) continue;
        ensure(cellOf(jx, jz)).rocks.push({
          x: jx,
          z: jz,
          scale: 0.7 + hash(jx, jz, 139) * 1.5,
        });
        vergeStones--;
      }
    }

    let scanned = 0;
    for (const area of cover.withSurface(SURFACE.Rock)) {
      if (breathe && ++scanned % 8 === 0) await breathe();
      const [minX, minZ, maxX, maxZ] = area.bbox;
      const step = 26 / Math.max(0.4, this.quality.treeDensity);
      for (let z = minZ; z < maxZ && rockStones.left > 0; z += step) {
        for (let x = minX; x < maxX && rockStones.left > 0; x += step) {
          if (hash(x, z, 71) > 0.35) continue;
          const jx = x + hash(x, z, 73) * step;
          const jz = z + hash(x, z, 79) * step;
          if (!insideRing(jx, jz, area.ring)) continue;
          plantStone(jx, jz, 500, rockStones, true);
        }
      }
    }

    let grassy = 0;
    for (const area of cover.withSurface(SURFACE.Grass)) {
      if (breathe && ++grassy % 8 === 0) await breathe();
      const [minX, minZ, maxX, maxZ] = area.bbox;
      const step = 26 / Math.max(0.4, this.quality.treeDensity);
      for (let z = minZ; z < maxZ && grassStones.left > 0; z += step) {
        for (let x = minX; x < maxX && grassStones.left > 0; x += step) {
          if (hash(x, z, 89) > 0.25) continue;
          const jx = x + hash(x, z, 91) * step;
          const jz = z + hash(x, z, 93) * step;
          if (!insideRing(jx, jz, area.ring)) continue;
          plantStone(jx, jz, 850, grassStones);
        }
      }
    }

    this.ingestTouched = null;
    if (incremental) {
      // Existing cells are rebuilt in place one after another, without a hole:
      // the old group stays until its replacement is ready.
      let refreshed = 0;
      for (const key of touched) {
        if (!this.cells.has(key)) continue;
        await this.refreshCell(key);
        if (breathe && ++refreshed % 4 === 0) await breathe();
      }
      this.boxCache = null;
      this.hedgeDetailDirty = true;
    }
  }

  private cellData(key: string): CellData {
    this.ingestTouched?.add(key);
    let data = this.data.get(key);
          if (!data) {
      data = {
        buildings: [],
        trees: [],
        rocks: [],
        waters: [],
        rivers: [],
        barriers: [],
        furniture: [],
        yards: [],
        props: [],
      };
      this.data.set(key, data);
    }
    return data;
  }

  /**
   * Bucket barrier ways into detail cells. The road index keeps them off the
   * carriageway: an OSM barrier mapped on the road axis (or a hedge drawn into
   * the lane) is pushed to the kerb. Long ways are split so each piece streams
   * with its own cell. Returns the cells that received at least one piece.
   */
  private bucketBarriers(
    ways: RawWay[],
    proj: LocalProjection,
    photo: boolean,
    roads = buildRoadIndex(this.roads, proj, this.junctions),
  ): Set<string> {
    const touched = new Set<string>();
    if (ways.length === 0) return touched;

    for (const way of ways) {
      const base = barrierStyleOf(way.tags);
      if (!base) continue;
      if (way.coords.length < 2) continue;
      // A mapped tree row is a line of real trees, not a clipped hedge: the
      // low hedge stays at its foot, with a 3D tree every few metres.
      const treeRow = way.tags.natural === 'tree_row';
      const raw = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      // Hedgerows are not all one size: a young low hedge runs into an old
      // two-metre bramble. A surveyed height tag wins; the photo layer's 1.8 m
      // is only a nominal default.
      const surveyed =
        Number.isFinite(Number.parseFloat(way.tags.height ?? '')) &&
        way.tags.bocage !== 'photo';
      const style = surveyed ? base : varyHedgeStyle(base, raw[0].x, raw[0].z);
      const line = clampToRoadside(resamplePolyline(raw, 3), roads);
      if (line.length < 2) continue;

      // A hedge that crosses the road is cut at the kerbs: one run per side.
      for (const piece of cutAtRoadCrossings(line, roads)) {
        let start = 0;
        let run = 0;
        for (let i = 1; i < piece.length; i++) {
          run += Math.hypot(piece[i].x - piece[i - 1].x, piece[i].z - piece[i - 1].z);
          const last = i === piece.length - 1;
          if (run < BARRIER_CHUNK && !last) continue;
          const chunk = piece.slice(start, i + 1);
          if (chunk.length >= 2) {
            const mid = chunk[Math.floor(chunk.length / 2)];
            const key = `${Math.floor(mid.x / CELL)},${Math.floor(mid.z / CELL)}`;
            const data = this.cellData(key);
            // A re-scan covers part of the previous one: do not double a hedge
            // that is already there.
            const duplicate =
              photo &&
              data.barriers.some((item) => {
                if (!item.photo) return false;
                const other = item.pts[Math.floor(item.pts.length / 2)];
                return Math.hypot(other.x - mid.x, other.z - mid.z) < 3;
              });
            if (!duplicate) {
              const item: BarrierItem = { pts: chunk, style };
              if (photo) item.photo = true;
              data.barriers.push(item);
              touched.add(key);
              this.plantHedgeTrees(chunk, photo, touched, roads, treeRow);
            }
          }
          start = i;
          run = 0;
        }
      }
    }
    return touched;
  }

  /**
   * Occasionally a tree rises out of a hedge: the bocage is not a clipped box,
   * it is a line of shrubs with oaks and ashes in it. The trunk stands in the
   * hedge line and the crown is lifted (see `addTrees`), so a tree beside the
   * lane overhangs it high above the rider instead of blocking the view.
   */
  private plantHedgeTrees(
    chunk: WorldPoint[],
    photo: boolean,
    touched: Set<string>,
    roads: ReturnType<typeof buildRoadIndex>,
    treeRow = false,
  ): void {
    if (chunk.length < 2) return;
    const spacing = treeRow ? 8 : 60;
    const chance = treeRow ? 0.88 : 0.62;
    let run = 0;
    for (let i = 1; i < chunk.length; i++) {
      const a = chunk[i - 1];
      const b = chunk[i];
      run += Math.hypot(b.x - a.x, b.z - a.z);
      if (run < spacing) continue;
      run = 0;
      // Not every stretch grows one: a hedge is mostly shrubs; a tree row is
      // a line of trees with an occasional gap.
      if (hash(b.x, b.z, 61) > chance) continue;
      // Stand the trunk on the field side of the hedge, never in the lane.
      let x = b.x;
      let z = b.z;
      const road = roads.nearest(x, z);
      if (road && road.dist < 12) {
        const dx = x - road.x;
        const dz = z - road.z;
        const len = Math.hypot(dx, dz) || 1;
        x += (dx / len) * 0.8;
        z += (dz / len) * 0.8;
      }
      const key = `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
      const item: TreeItem = {
        x,
        z,
        scale: 1.5 + hash(b.x, b.z, 67) * 0.6,
        conifer: false,
        hedgerow: true,
      };
      if (photo) item.photo = true;
      this.cellData(key).trees.push(item);
      // The tree may land in the next cell: rebuild that one too.
      touched.add(key);
    }
  }

  /**
   * Add hedges read from the IGN orthophoto. Cells already on screen are
   * dropped so `update` rebuilds them with the new volumes.
   */
  addPhotoBarriers(ways: RawWay[], proj: LocalProjection | null = this.proj): number {
    if (!proj || ways.length === 0) return 0;
    const touched = this.bucketBarriers(ways, proj, true);
    for (const key of touched) {
      this.photoCells.add(key);
      // Rebuild in the background a couple of cells per frame: the old
      // hedges and buildings stay until the new group is ready, so the
      // scenery never blinks out and the frame rate holds.
      if ((this.cells.has(key) || this.building.has(key)) && !this.photoRefreshQueued.has(key)) {
        this.photoRefreshQueued.add(key);
        this.photoRefreshQueue.push(key);
      }
    }
    this.hedgeDetailDirty = true;
    return touched.size;
  }

  /**
   * Plant 3D trees where the aerial photo shows crowns, replacing the ones of
   * the previous scan. Trees from OSM, from the forests and from the hedges
   * stay: a crown is skipped when a real tree already stands there, when the
   * trunk would stand in the lane, or above the tree line.
   */
  setPhotoTrees(trees: PhotoTree[]): number {
    const touched = new Set<string>();
    const queue = (key: string): void => {
      if (!this.data.has(key)) return;
      touched.add(key);
      if ((this.cells.has(key) || this.building.has(key)) && !this.photoRefreshQueued.has(key)) {
        this.photoRefreshQueued.add(key);
        this.photoRefreshQueue.push(key);
      }
    };
    // Remove the crowns of the previous scan, in place.
    for (const key of this.crownCells) {
      const data = this.data.get(key);
      if (!data) continue;
      const before = data.trees.length;
      data.trees = data.trees.filter((item) => !item.crown);
      if (data.trees.length !== before) queue(key);
    }
    this.crownCells.clear();
    if (trees.length === 0) {
      this.flushPhotoRefresh();
      return touched.size;
    }

    // A grid of the real trees already standing, so a crown read on a mapped
    // wood or on a mapped tree is not doubled.
    const cellOf = (x: number, z: number): string => `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
    const GRID = 5;
    const standing = new Map<string, Array<{ x: number; z: number }>>();
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const t of trees) {
      if (t.x < minX) minX = t.x;
      if (t.x > maxX) maxX = t.x;
      if (t.z < minZ) minZ = t.z;
      if (t.z > maxZ) maxZ = t.z;
    }
    const addStanding = (x: number, z: number): void => {
      const gk = `${Math.floor(x / GRID)},${Math.floor(z / GRID)}`;
      const list = standing.get(gk);
      if (list) list.push({ x, z });
      else standing.set(gk, [{ x, z }]);
    };
    // Buildings of the scanned square: no trunk inside a wall.
    const walls: Array<[number, number, number, number]> = [];
    for (const data of this.data.values()) {
      for (const t of data.trees) {
        if (t.crown) continue;
        if (t.x >= minX - 4 && t.x <= maxX + 4 && t.z >= minZ - 4 && t.z <= maxZ + 4) {
          addStanding(t.x, t.z);
        }
      }
      for (const b of data.buildings) {
        let bx0 = Infinity;
        let bx1 = -Infinity;
        let bz0 = Infinity;
        let bz1 = -Infinity;
        for (const p of b.ring) {
          if (p.x < bx0) bx0 = p.x;
          if (p.x > bx1) bx1 = p.x;
          if (p.z < bz0) bz0 = p.z;
          if (p.z > bz1) bz1 = p.z;
        }
        if (bx1 < minX - 2 || bx0 > maxX + 2 || bz1 < minZ - 2 || bz0 > maxZ + 2) continue;
        walls.push([bx0 - 1.2, bz0 - 1.2, bx1 + 1.2, bz1 + 1.2]);
      }
    }
    const nearStanding = (x: number, z: number): boolean => {
      const gx = Math.floor(x / GRID);
      const gz = Math.floor(z / GRID);
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const list = standing.get(`${gx + dx},${gz + dz}`);
          if (!list) continue;
          for (const t of list) {
            if (Math.hypot(t.x - x, t.z - z) < 2.4) return true;
          }
        }
      }
      return false;
    };
    const roads = this.roadIndex;
    let planted = 0;
    for (const t of trees) {
      let x = t.x;
      let z = t.z;
      const ground = this.hf.rawGroundAt(x, z);
      if (ground !== null && ground > TREE_LINE) continue;
      if (roads) {
        const road = roads.nearest(x, z);
        if (road) {
          // A crown overhanging the lane is fine, a trunk in it is not: push
          // the trunk to the field side of the hedge, like a mapped tree.
          if (road.dist < road.half + 2.2) {
            if (road.dist < 0.2) continue;
            const dx = x - road.x;
            const dz = z - road.z;
            const len = Math.hypot(dx, dz) || 1;
            const push = road.half + 2.2 - road.dist;
            x += (dx / len) * push;
            z += (dz / len) * push;
          }
        }
      }
      let inWall = false;
      for (const [ax, az, bx, bz] of walls) {
        if (x >= ax && x <= bx && z >= az && z <= bz) {
          inWall = true;
          break;
        }
      }
      if (inWall) continue;
      if (nearStanding(x, z)) continue;
      const seed = hash(x, z, 43);
      // Without LiDAR data the tallest photo tree stays about 6 m: a crown read
      // on the photo should never tower over the houses beside it.
      const scale = clamp(t.radius / 2.6 + 0.12, 0.65, 1.55);
      const item: TreeItem = { x, z, scale, conifer: seed > 0.74, crown: true };
      // The crown top read on the LiDAR HD height model, over the crown itself.
      const height = this.lidarTreeHeight(x, z, clamp(t.radius * 0.75, 1.2, 3));
      if (height !== undefined) item.height = height;
      this.cellData(cellOf(x, z)).trees.push(item);
      addStanding(x, z);
      this.crownCells.add(cellOf(x, z));
      queue(cellOf(x, z));
      planted++;
    }
    this.flushPhotoRefresh();
    return planted;
  }

  /**
   * Put the priority signs read from the painted road markings at the
   * junctions, replacing those of the previous scan. They sit in the detail
   * cells like the mapped signs and leave with the next scan.
   */
  setMarkingSigns(signs: readonly MarkingSign[]): number {
    const touched = new Set<string>();
    const cellOf = (x: number, z: number): string => `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
    const queue = (key: string): void => {
      if (!this.data.has(key)) return;
      touched.add(key);
      if ((this.cells.has(key) || this.building.has(key)) && !this.photoRefreshQueued.has(key)) {
        this.photoRefreshQueued.add(key);
        this.photoRefreshQueue.push(key);
      }
    };
    for (const key of this.markingCells) {
      const data = this.data.get(key);
      if (!data) continue;
      const before = data.furniture.length;
      data.furniture = data.furniture.filter((item) => !item.marking);
      if (data.furniture.length !== before) queue(key);
    }
    this.markingCells.clear();
    let placed = 0;
    for (const s of signs) {
      const key = cellOf(s.x, s.z);
      const data = this.cellData(key);
      const size = furnitureSize(s.kind, {});
      data.furniture.push({
        kind: s.kind,
        x: s.x,
        z: s.z,
        tx: -s.nz,
        tz: s.nx,
        nx: s.nx,
        nz: s.nz,
        width: size.width,
        height: size.height,
        marking: true,
      });
      this.markingCells.add(key);
      queue(key);
      placed++;
    }
    this.flushPhotoRefresh();
    return placed;
  }

  /** Rebuild cells touched by the photo scan, at most two per frame. */
  private flushPhotoRefresh(): void {
    let budget = 2;
    while (budget > 0 && this.photoRefreshQueue.length > 0) {
      const key = this.photoRefreshQueue.shift()!;
      this.photoRefreshQueued.delete(key);
      const wanted =
        this.photoCells.has(key) ||
        this.crownCells.has(key) ||
        this.markingCells.has(key) ||
        this.dataDirty.has(key);
      if (!wanted || !this.cells.has(key) || !this.data.has(key)) continue;
      if (this.building.has(key)) {
        // A build is already running for this cell: try again next frame.
        this.photoRefreshQueue.push(key);
        this.photoRefreshQueued.add(key);
        break;
      }
      budget--;
      void this.refreshCell(key).then((done) => {
        if (done) this.dataDirty.delete(key);
        if (
          !done &&
          (this.photoCells.has(key) ||
            this.crownCells.has(key) ||
            this.markingCells.has(key) ||
            this.dataDirty.has(key)) &&
          this.cells.has(key) &&
          !this.photoRefreshQueued.has(key)
        ) {
          this.photoRefreshQueued.add(key);
          this.photoRefreshQueue.push(key);
        }
      });
    }
  }

  /** Remove every photo hedge; the OSM barriers stay exactly as they were. */
  clearPhotoBarriers(): void {
    if (this.photoCells.size === 0) return;
    for (const key of this.photoCells) {
      const data = this.data.get(key);
      if (!data) continue;
      data.barriers = data.barriers.filter((item) => !item.photo);
      data.trees = data.trees.filter((item) => !item.photo);
      const cell = this.cells.get(key);
      if (cell) this.removeCell(key, cell);
    }
    this.photoCells.clear();
    this.photoRefreshQueue.length = 0;
    this.photoRefreshQueued.clear();
    // The crowns and the marking signs read from the photo stay; queue their
    // cells again so a refresh dropped with the hedge queue is not lost.
    for (const key of [...this.crownCells, ...this.markingCells, ...this.dataDirty]) {
      if ((this.cells.has(key) || this.building.has(key)) && !this.photoRefreshQueued.has(key)) {
        this.photoRefreshQueued.add(key);
        this.photoRefreshQueue.push(key);
      }
    }
    this.hedgeDetailDirty = true;
  }

  /**
   * Real heights from the LiDAR HD height model, once its tiles arrive:
   * buildings and trees already prepared take their measured height and the
   * cells on screen are rebuilt, a couple per frame. Returns the number of
   * items whose height changed.
   */
  applyMnh(): number {
    if (!this.mnh || !this.proj) return 0;
    let changed = 0;
    for (const [key, data] of this.data) {
      let dirty = false;
      for (const b of data.buildings) {
        if (b.real || b.worship) continue;
        const wall = this.lidarWall(b);
        if (Math.abs(wall - b.height) > 0.01) {
          b.height = wall;
          dirty = true;
          changed++;
        }
      }
      for (const t of data.trees) {
        if (t.hedgerow) continue;
        const height = this.lidarTreeHeight(t.x, t.z, t.crown ? clamp(t.scale * 1.8, 1.3, 3) : 1.6);
        if (t.height === height) continue;
        if (height === undefined) delete t.height;
        else t.height = height;
        dirty = true;
        changed++;
      }
      if (dirty) this.queueDataRefresh(key);
    }
    this.flushPhotoRefresh();
    return changed;
  }

  /** Wall height that gives a house its LiDAR HD height, or its OSM one. */
  private lidarWall(b: BuildingItem): number {
    if (!this.mnh || !this.proj) return b.ownHeight;
    const total = mnhBuildingHeight(this.mnh, this.proj, b.ring);
    if (total === null) return b.ownHeight;
    return wallHeightForTotal(b.ring, total, b.real?.hip === true);
  }

  /** Top of a tree crown read on the LiDAR HD height model, metres. */
  private lidarTreeHeight(x: number, z: number, radius: number): number | undefined {
    if (!this.mnh || !this.proj) return undefined;
    return mnhTreeHeight(this.mnh, this.proj, x, z, radius) ?? undefined;
  }

  /** Total height of a tree at scale 1, metres (crown offset plus crown top). */
  private treeBaseTop(t: TreeItem): number {
    if (t.hedgerow) return 2.1 + this.hedgeTop;
    return t.conifer ? 0.5 + 1.25 * this.coniferTop : 1.9 + 1.45 * this.leafTop;
  }

  /** Rebuild a visible cell whose data changed (LiDAR heights) over the next frames. */
  private queueDataRefresh(key: string): void {
    if (!this.data.has(key) || (!this.cells.has(key) && !this.building.has(key))) return;
    this.dataDirty.add(key);
    if (!this.photoRefreshQueued.has(key)) {
      this.photoRefreshQueued.add(key);
      this.photoRefreshQueue.push(key);
    }
  }

  update(px: number, pz: number, dt = 0): void {
    this.waterTime += Math.max(0, Math.min(0.1, dt));
    this.waterUniforms.time.value = this.waterTime;
    const radius = this.quality.detailRadius;
    const cells = Math.ceil(radius / CELL);
    const cx0 = Math.floor(px / CELL);
    const cz0 = Math.floor(pz / CELL);
    const needed = new Set<string>();

    for (let dz = -cells; dz <= cells; dz++) {
      for (let dx = -cells; dx <= cells; dx++) {
        if (Math.hypot(dx * CELL, dz * CELL) > radius + CELL * 0.7) continue;
        const key = `${cx0 + dx},${cz0 + dz}`;
        if (!this.data.has(key)) continue;
        needed.add(key);
        if (!this.cells.has(key) && !this.building.has(key) && !this.queued.has(key)) {
          this.queued.add(key);
          this.pending.push(key);
        }
      }
    }

    for (const [key, cell] of this.cells) {
      if (needed.has(key)) continue;
      this.removeCell(key, cell);
    }

    // A few cells per frame. Every cell of the new region used to be built in
    // the same frame after a swap, freezing the image; they now stream in over
    // the next frames.
    let started = 0;
    // A cell yields between slices: cap how many are in flight at once.
    while (this.pending.length > 0 && started < CELLS_PER_FRAME && this.building.size < CELLS_PER_FRAME) {
      const key = this.pending.shift()!;
      this.queued.delete(key);
      if (this.cells.has(key) || this.building.has(key) || !needed.has(key)) continue;
      this.building.add(key);
      started++;
      void this.buildCell(key);
    }

    this.flushPhotoRefresh();
    this.updateHedgeDetail(px, pz);
  }

  /**
   * Foliage LOD: leaf clumps and stems are only built within a radius around
   * the rider, with a density and a budget per quality preset. The prismatic
   * hedge volumes stay in the streamed cells and carry the view beyond.
   */
  private hedgeLod(): { radius: number; spacing: number; maxClumps: number } {
    // The foliage is built well ahead of the rider, so a hedge never pops up
    // beside the wheel: the prism carries the view beyond that radius.
    if (this.quality.id === 'low') return { radius: 330, spacing: 1.5, maxClumps: 14000 };
    if (this.quality.id === 'medium') return { radius: 450, spacing: 1.05, maxClumps: 20000 };
    return { radius: 560, spacing: 0.8, maxClumps: 28000 };
  }

  private updateHedgeDetail(px: number, pz: number): void {
    const lod = this.hedgeLod();
    const step = lod.radius * 0.4;
    const move = this.hedgeDetailStep > 0 ? this.hedgeDetailStep : step;

    // A rebuild is spread over several frames: each frame does a few
    // milliseconds of work, so the foliage never freezes the ride. The old
    // foliage stays on screen until the new one is ready.
    if (this.hedgeBuild) {
      if (this.advanceHedgeBuild(this.hedgeBuild, HEDGE_BUILD_MS)) this.hedgeBuild = null;
      return;
    }

    if (
      !this.hedgeDetailDirty &&
      Math.hypot(px - this.hedgeDetailX, pz - this.hedgeDetailZ) < move
    ) {
      return;
    }
    // Hedge batches land one after another (roadside, then fields, then a
    // wider circle): wait a little after a completed build so a stream of
    // photo batches does not restart it over and over.
    if (this.hedgeDetailDirty && this.hedgeDetailGroup) {
      const now = performance.now();
      if (now - this.hedgeDetailBuiltAt < 1500) return;
    }
    this.hedgeDetailDirty = false;
    this.hedgeDetailStep = 0;
    this.hedgeDetailX = px;
    this.hedgeDetailZ = pz;

    const pieces: HedgePiece[] = [];
    for (const data of this.data.values()) {
      for (const item of data.barriers) {
        if (item.style.kind !== 'hedge') continue;
        const mid = item.pts[Math.floor(item.pts.length / 2)];
        if (Math.hypot(mid.x - px, mid.z - pz) > lod.radius + BARRIER_CHUNK) continue;
        pieces.push(item);
      }
    }
    if (pieces.length === 0) {
      this.clearHedgeDetail();
      this.hedgeDetailBuiltAt = performance.now();
      return;
    }

    const pending: PendingHedgeBuild = {
      job: hedgeDetailJob(
        pieces,
        { x: px, z: pz },
        lod.radius,
        lod.spacing,
        (x, z) => this.groundAt(x, z),
        lod.maxClumps,
        Math.round(lod.maxClumps / 3),
      ),
      detail: null,
      group: null,
      fills: [],
      nextFill: 0,
    };
    this.hedgeBuild = pending;
    if (this.advanceHedgeBuild(pending, HEDGE_BUILD_MS)) this.hedgeBuild = null;
  }

  /**
   * One frame slice of a foliage rebuild: generate the clumps within the time
   * budget, then fill the instanced meshes piece by piece. Returns true once
   * the new foliage is in place (or when there is none to show).
   */
  private advanceHedgeBuild(pending: PendingHedgeBuild, budgetMs: number): boolean {
    const deadline = performance.now() + budgetMs;
    if (!pending.detail) {
      const detail = pending.job.step(budgetMs);
      if (!detail) return false;
      if (detail.clumps.length === 0 && detail.stems.length === 0) {
        this.clearHedgeDetail();
        this.hedgeDetailBuiltAt = performance.now();
        return true;
      }
      // Budget spent before the edge of the radius: rebuild sooner next time so
      // the far hedges get their leaves before the rider reaches them.
      if (detail.capped) this.hedgeDetailStep = Math.max(60, this.hedgeLod().radius * 0.4 * 0.4);
      pending.detail = detail;
      const group = new THREE.Group();
      group.name = 'hedge-detail';
      pending.group = group;

      const groups: LeafClump[][] = this.clumpGeometries.map(() => []);
      for (const clump of detail.clumps) {
        groups[clump.variant % groups.length].push(clump);
      }
      groups.forEach((items, variant) => {
        if (items.length === 0) return;
        const clumps = new THREE.InstancedMesh(
          this.clumpGeometries[variant],
          this.hedgeLeafMaterial,
          items.length,
        );
        clumps.name = `hedge-leaves-${variant}`;
        // The hedge volume already casts the shadow: the leaf tufts would
        // only double the shadow-pass triangles for no visible gain.
        clumps.castShadow = false;
        group.add(clumps);
        pending.fills.push({ mesh: clumps, stems: false, items, done: 0 });
      });
      if (detail.stems.length > 0) {
        const stems = new THREE.InstancedMesh(
          this.stemGeometry,
          this.stemMaterial,
          detail.stems.length,
        );
        stems.name = 'hedge-stems';
        stems.castShadow = false;
        group.add(stems);
        pending.fills.push({ mesh: stems, stems: true, items: detail.stems, done: 0 });
      }
      if (performance.now() >= deadline) return false;
    }

    const matrix = new THREE.Matrix4();
    const quaternion = new THREE.Quaternion();
    const position = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const colour = new THREE.Color();
    const euler = new THREE.Euler();
    const up = new THREE.Vector3(0, 1, 0);
    const direction = new THREE.Vector3();
    while (pending.nextFill < pending.fills.length) {
      const task = pending.fills[pending.nextFill];
      const { mesh } = task;
      if (task.stems) {
        const stems = task.items as HedgeStem[];
        while (task.done < stems.length) {
          const stem = stems[task.done];
          direction.set(stem.dx, stem.dy, stem.dz).normalize();
          quaternion.setFromUnitVectors(up, direction);
          position.set(stem.x, stem.y, stem.z);
          scale.set(stem.radius, stem.height, stem.radius);
          matrix.compose(position, quaternion, scale);
          mesh.setMatrixAt(task.done, matrix);
          task.done++;
          if ((task.done & 255) === 0 && performance.now() >= deadline) return false;
        }
      } else {
        const clumps = task.items as LeafClump[];
        while (task.done < clumps.length) {
          const clump = clumps[task.done];
          position.set(clump.x, clump.y, clump.z);
          euler.set(clump.tiltX, clump.yaw, clump.tiltZ, 'YXZ');
          quaternion.setFromEuler(euler);
          // The dense tuft reaches less far than the old leafy one: widen each
          // clump so the neighbours still touch and the dark volume never
          // shows as a band between two rows of leaves.
          scale.set(clump.sx * 1.6, clump.sy * 1.3, clump.sz * 1.6);
          matrix.compose(position, quaternion, scale);
          mesh.setMatrixAt(task.done, matrix);
          const rgb = clump.rgb ?? HEDGE_TONES[clump.tone % HEDGE_TONES.length];
          colour.setRGB(rgb[0], rgb[1], rgb[2]);
          mesh.setColorAt(task.done, colour);
          task.done++;
          if ((task.done & 255) === 0 && performance.now() >= deadline) return false;
        }
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      pending.nextFill++;
    }

    // Every instance is in place: show the new foliage, then drop the old.
    const group = pending.group;
    if (group) {
      this.clearHedgeDetail();
      this.group.add(group);
      this.hedgeDetailGroup = group;
      this.hedgeDetailBuiltAt = performance.now();
    }
    return true;
  }

  /** Drop a foliage rebuild in progress (a new world replaces its hedges). */
  private cancelHedgeBuild(): void {
    const pending = this.hedgeBuild;
    if (!pending) return;
    pending.group?.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) obj.dispose();
    });
    this.hedgeBuild = null;
  }

  private clearHedgeDetail(): void {
    if (!this.hedgeDetailGroup) return;
    this.group.remove(this.hedgeDetailGroup);
    this.hedgeDetailGroup.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) obj.dispose();
    });
    this.hedgeDetailGroup = null;
  }

  private async buildCell(key: string): Promise<void> {
    const made = await this.createCell(key);
    if (!made) {
      this.building.delete(key);
      return;
    }
    this.group.add(made.group);
    this.cells.set(key, { group: made.group, geometries: made.geometries });
    this.boxesByCell.set(key, made.boxes);
    this.boxCache = null;
    this.building.delete(key);
  }

  /**
   * Rebuild a cell that is already on screen, without a hole: the old group is
   * only removed once the new one is complete. Returns false when the data is
   * gone, so nothing is swapped.
   */
  private async refreshCell(key: string): Promise<boolean> {
    if (this.building.has(key)) return false;
    this.building.add(key);
    const made = await this.createCell(key);
    this.building.delete(key);
    if (!made) return false;
    const old = this.cells.get(key);
    if (old) this.removeCell(key, old);
    this.group.add(made.group);
    this.cells.set(key, { group: made.group, geometries: made.geometries });
    this.boxesByCell.set(key, made.boxes);
    this.boxCache = null;
    return true;
  }

  /** Build one cell's geometry; the caller puts it on screen. */
  private async createCell(
    key: string,
  ): Promise<{
    group: THREE.Group;
    geometries: THREE.BufferGeometry[];
    boxes: BuildingBox[];
  } | null> {
    const data = this.data.get(key);
    if (!data) return null;
    const [cxs, czs] = key.split(',').map(Number);
    await this.hf.ensure((cxs + 0.5) * CELL, (czs + 0.5) * CELL, CELL);

    const group = new THREE.Group();
    const geometries: THREE.BufferGeometry[] = [];
    const builder = new Builder();
    const water = new Builder();
    const boxes: BuildingBox[] = [];

    this.addYards(builder, data.yards);
    this.addProps(builder, data.props);
    this.addBuildings(builder, data.buildings, boxes);
    await yieldToPage();
    this.addWater(water, data.waters, data.rivers);
    this.addBarriers(group, data.barriers, geometries);
    this.addFurniture(group, data.furniture, geometries);
    await yieldToPage();

    if (builder.pos.length > 0) {
      const geometry = builder.toGeometry();
      geometries.push(geometry);
      const mesh = new THREE.Mesh(geometry, this.buildingMaterial);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
    }
    if (water.pos.length > 0) {
      const geometry = water.toGeometry();
      geometries.push(geometry);
      const mesh = new THREE.Mesh(geometry, this.waterMaterial);
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
    }

    this.addTrees(group, data.trees);
    this.addRocks(group, data.rocks);

    return { group, geometries, boxes };
  }

  /**
   * Build the cells around a point before the layer is shown: the world swap
   * must not open a hole where the rider stands. The rest streams after.
   */
  async warmup(
    px: number,
    pz: number,
    metres: number,
    breathe?: () => Promise<void>,
  ): Promise<void> {
    const reach = Math.min(metres, this.quality.detailRadius);
    const cx0 = Math.floor(px / CELL);
    const cz0 = Math.floor(pz / CELL);
    const ring = Math.ceil(reach / CELL);
    const jobs: Array<{ key: string; d: number }> = [];

    for (let dz = -ring; dz <= ring; dz++) {
      for (let dx = -ring; dx <= ring; dx++) {
        const d = Math.hypot(dx, dz) * CELL;
        if (d > reach + CELL * 0.5) continue;
        const key = `${cx0 + dx},${cz0 + dz}`;
        if (!this.data.has(key) || this.cells.has(key) || this.building.has(key)) continue;
        jobs.push({ key, d });
      }
    }

    jobs.sort((a, b) => a.d - b.d);
    let done = 0;
    for (const job of jobs) {
      this.building.add(job.key);
      await this.buildCell(job.key);
      if (++done % 2 === 0 && breathe) await breathe();
    }
  }

  private addBuildings(builder: Builder, items: BuildingItem[], boxes: BuildingBox[]): void {
    for (const b of items) {
      const ring = ensureCCW(b.ring);
      const heights: number[] = [];
      let missing = false;
      for (const p of ring) {
        const h = this.groundAt(p.x, p.z);
        if (h === null) {
          missing = true;
          break;
        }
        heights.push(h);
      }
      if (missing) continue;

      let minH = Infinity;
      for (const h of heights) minH = Math.min(minH, h);
      const base = minH - 0.5;
      const top = base + b.height;
      const wall = b.wall;

      // Walls
      let perimeter = 0;
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i];
        const q = ring[(i + 1) % ring.length];
        const segLen = Math.hypot(q.x - p.x, q.z - p.z);
        if (segLen < 0.2) continue;
        // CCW ring: (bottom_i, top_i, top_j, bottom_j) faces outward.
        const vb0 = new THREE.Vector3(p.x, base, p.z);
        const vt0 = new THREE.Vector3(p.x, top, p.z);
        const vb1 = new THREE.Vector3(q.x, base, q.z);
        const vt1 = new THREE.Vector3(q.x, top, q.z);
        const uv0: [number, number] = [perimeter, 0];
        const uv1: [number, number] = [perimeter, b.height];
        const uv2: [number, number] = [perimeter + segLen, b.height];
        const uv3: [number, number] = [perimeter + segLen, 0];
        builder.quad(vb0, vt0, vt1, vb1, [uv0, uv1, uv2, uv3], wall, 1);
        perimeter += segLen;
      }

      // Openings. The door sits in the middle of the longest wall; windows are
      // laid out wall by wall and the ground floor clears the door. Sheds and
      // garages stay blank on purpose.
      const door = b.real ? realDoorOf(ring, this.roadIndex) : doorOf(ring, this.roadIndex);
      if (b.worship) {
        this.addChurch(builder, ring, base, b.height, wall, door, b.seed);
      } else {
        const garages = b.real?.garages ?? 0;
        // On a real house the lane wall carries the garage door and the front
        // openings, so the generic panes stay off it from one end to the other.
        // The wing at its end holds the garage door, so it stays blank too.
        const band =
          garages > 0 && door && b.real
            ? [{ wall: door.wall, from: -1, to: door.length + 1 }]
            : undefined;
        const wing = garages > 0 && door ? frontWingOf(ring, door) : -1;
        if (wing >= 0) band?.push({ wall: wing, from: -1, to: 99 });
        if (!isOutbuilding(b.kind)) {
          this.addWindows(builder, ring, base, b.height, door, b.seed, b.real?.shutters ?? true, band);
        }
        if (b.real && b.real.garages > 0 && door) {
          // The front wall is built opening by opening, garage door first: the
          // drawn front door would stand in the middle of it.
          this.addRealFront(builder, ring, base, door, b.wall);
        } else if (door) {
          this.addDoor(builder, ring, base, wall, door);
        }

        // Roof: a gable over a rectangular house, hipped pans over any other
        // footprint (see roof.ts) or when the photo showed a hipped roof, flat
        // cap for tall blocks and barns. The pitch follows the span, so a
        // cottage gets a steep Alpine roof and a wide barn stays shallow.
        if (ring.length === 4 || b.height <= 10) {
          const plan = ring.length === 4 && !b.real?.hip ? gablePlan(ring) : hipPlan(ring);
          this.addRoofFaces(builder, top, plan, b.roof, wall);
          this.addEaves(builder, ring, top, b.roof);
          this.addGutter(builder, ring, top);
          let chimney = plan.ridges[0];
          for (const ridge of plan.ridges) {
            if (ridgeLength(ridge) > ridgeLength(chimney)) chimney = ridge;
          }
          if (chimney) this.addChimney(builder, chimney.m0, chimney.m1, top, chimney.rise, b.seed);
        } else {
          this.addFlatRoof(builder, ring, top, b.roof);
        }
      }

      // Volume for the chase-camera collision (roof included).
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of ring) {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
      }
      boxes.push({ minX, maxX, minZ, maxZ, minY: base, maxY: top + 3.8 });
    }
  }

  private addFlatRoof(builder: Builder, ring: WorldPoint[], top: number, color: RGB): void {
    const pts = ring.map((p) => new THREE.Vector2(p.x, -p.z));
    const faces = THREE.ShapeUtils.triangulateShape(pts, []);
    for (const [i0, i1, i2] of faces) {
      const a = new THREE.Vector3(ring[i0].x, top, ring[i0].z);
      const b = new THREE.Vector3(ring[i1].x, top, ring[i1].z);
      const c = new THREE.Vector3(ring[i2].x, top, ring[i2].z);
      builder.tri(a, b, c, [[0, 0], [1, 0], [1, 1]], color, 0, true);
    }
  }

  /**
   * Roof plan (see roof.ts): gable planes and gable ends, or the hipped pans of
   * every convex piece of a more complex footprint.
   */
  private addRoofFaces(
    builder: Builder,
    top: number,
    plan: RoofPlan,
    color: RGB,
    wall: RGB,
  ): void {
    for (const face of plan.faces) {
      const tone = face.wall ? wall : color;
      const c = face.corners.map((v) => new THREE.Vector3(v.x, top + v.h, v.z));
      // A roof pan carries the tile flag; a gable end stays plain plaster.
      const flag = face.wall ? 0 : 4;
      // UVs in metres, so the tile pattern keeps its real size from one roof to
      // the next: a big roof shows more tiles, not bigger ones.
      const w = c[0].distanceTo(c[1]);
      const h = c.length === 4 ? c[0].distanceTo(c[3]) : c[0].distanceTo(c[2]);
      if (c.length === 3) {
        builder.tri(c[0], c[1], c[2], [[0, 0], [w, 0], [w / 2, h]], tone, flag, !face.wall);
      } else {
        builder.quad(
          c[0],
          c[1],
          c[2],
          c[3],
          [[0, 0], [w, 0], [w, h], [0, h]],
          tone,
          flag,
          !face.wall,
        );
      }
    }
  }

  /**
   * Zinc gutter along the eaves: a lip that runs out from the wall and the
   * outer face that hangs under it. A house without one reads as a box with a
   * lid; the thin dark line is enough to make the roof sit on the wall.
   */
  private addGutter(builder: Builder, ring: WorldPoint[], top: number): void {
    const zinc: RGB = [0.34, 0.35, 0.37];
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const len = Math.hypot(q.x - p.x, q.z - p.z);
      if (len < 0.8) continue;
      const nx = (q.z - p.z) / len;
      const nz = -(q.x - p.x) / len;
      const at = (t: number, off: number, y: number) =>
        new THREE.Vector3(p.x + (q.x - p.x) * t + nx * off, y, p.z + (q.z - p.z) * t + nz * off);
      // The lip.
      builder.quad(
        at(0, 0.02, top - 0.02),
        at(0, 0.17, top - 0.02),
        at(1, 0.17, top - 0.02),
        at(1, 0.02, top - 0.02),
        [[0, 0], [1, 0], [1, 1], [0, 1]],
        zinc,
        0,
        true,
      );
      // The outer face, so the lip has a thickness from the saddle.
      builder.quad(
        at(0, 0.17, top - 0.02),
        at(0, 0.17, top - 0.17),
        at(1, 0.17, top - 0.17),
        at(1, 0.17, top - 0.02),
        [[0, 0], [1, 0], [1, 1], [0, 1]],
        zinc,
        0,
      );
    }
  }

  /** Dark band under the roof line, so the roof sits on the house. */
  private addEaves(builder: Builder, ring: WorldPoint[], top: number, color: RGB): void {
    const eave: RGB = [color[0] * 0.68, color[1] * 0.68, color[2] * 0.68];
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const len = Math.hypot(q.x - p.x, q.z - p.z);
      if (len < 0.2) continue;
      const ox = ((q.z - p.z) / len) * 0.03;
      const oz = (-(q.x - p.x) / len) * 0.03;
      builder.quad(
        new THREE.Vector3(p.x + ox, top - 0.22, p.z + oz),
        new THREE.Vector3(p.x + ox, top, p.z + oz),
        new THREE.Vector3(q.x + ox, top, q.z + oz),
        new THREE.Vector3(q.x + ox, top - 0.22, q.z + oz),
        [[0, 0], [0, 1], [1, 1], [1, 0]],
        eave,
        0,
      );
    }
  }

  /**
   * A chimney on the ridge: the one silhouette detail that makes a village
   * roofline read as houses rather than as a row of prisms. It is sunk into
   * the roof and only built where the ridge is long enough to carry it.
   */
  private addChimney(
    builder: Builder,
    m0: WorldPoint,
    m1: WorldPoint,
    top: number,
    roofH: number,
    seed: number,
  ): void {
    if (roofH < 1) return;
    const span = Math.hypot(m1.x - m0.x, m1.z - m0.z);
    if (span < 2.4) return;
    const t = 0.34 + seed * 0.22;
    const cx = m0.x + (m1.x - m0.x) * t;
    const cz = m0.z + (m1.z - m0.z) * t;
    const dx = (m1.x - m0.x) / span;
    const dz = (m1.z - m0.z) / span;
    const px = -dz;
    const pz = dx;
    const hw = 0.28;
    const hd = 0.26;
    const foot = top + roofH - 0.7;
    const head = top + roofH + 0.32 + seed * 0.35;
    const brick: RGB = [0.5, 0.31, 0.25];
    const corner = (sx: number, sz: number, y: number) =>
      new THREE.Vector3(cx + dx * sx + px * sz, y, cz + dz * sx + pz * sz);

    // Four sides, wound like the walls (outward normal on the wall's right).
    const sides: [[number, number], [number, number]][] = [
      [[-hw, -hd], [hw, -hd]],
      [[hw, -hd], [hw, hd]],
      [[hw, hd], [-hw, hd]],
      [[-hw, hd], [-hw, -hd]],
    ];
    for (const [a, b] of sides) {
      builder.quad(
        corner(a[0], a[1], foot),
        corner(a[0], a[1], head),
        corner(b[0], b[1], head),
        corner(b[0], b[1], foot),
        [[0, 0], [0, 1], [1, 1], [1, 0]],
        brick,
        0,
      );
    }
    builder.quad(
      corner(-hw, -hd, head),
      corner(hw, -hd, head),
      corner(hw, hd, head),
      corner(-hw, hd, head),
      [[0, 0], [1, 0], [1, 1], [0, 1]],
      brick,
      0,
      true,
    );
  }

  /**
   * Windows on every wall of the building. The rhythm comes from the wall's own
   * length and height (`windowPlan`), so a cottage gets two or three panes per
   * storey and a barn keeps its blank plaster. `seed` picks the house's
   * shutters.
   */
  private addWindows(
    builder: Builder,
    ring: WorldPoint[],
    base: number,
    height: number,
    door: { wall: number; center: number } | null,
    seed: number,
    shutters: boolean,
    skip?: { wall: number; from: number; to: number }[],
  ): void {
    // Gable ends stay bare plaster: windows on every short wall of the village
    // made too many houses look as if their gable carried a whole façade.
    const gables = ring.length === 4 ? new Set(gableEnds(ring)) : null;
    for (let i = 0; i < ring.length; i++) {
      if (gables?.has(i)) continue;
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const length = Math.hypot(q.x - p.x, q.z - p.z);
      if (length < 1) continue;
      const dirX = (q.x - p.x) / length;
      const dirZ = (q.z - p.z) / length;
      const plan = windowPlan(length, height, door && door.wall === i ? door.center : undefined);
      for (const pane of plan) {
        if (
          skip?.some(
            (s) =>
              s.wall === i &&
              pane.along + pane.width / 2 > s.from &&
              pane.along - pane.width / 2 < s.to,
          )
        ) {
          continue;
        }
        this.addPane(builder, p.x, p.z, dirX, dirZ, pane, base, seed, shutters);
      }
    }
  }

  /** One pane: surround, glass, mullion and sill, each a hair in front of the last. */
  private addPane(
    builder: Builder,
    px: number,
    pz: number,
    dirX: number,
    dirZ: number,
    pane: WindowPane,
    base: number,
    seed: number,
    shutters: boolean,
  ): void {
    const y = base + pane.y;
    this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along, y - 0.06, pane.width + 0.2, pane.height + 0.2, 0.03, TRIM);
    // One pane in two is lit after dark, keyed on its place: the same window
    // keeps its state from one rebuild to the next.
    const lit = hash(px + pane.along * 3.1, pz + pane.y * 1.7, 23) > 0.42 ? 2 : 3;
    this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along, y, pane.width, pane.height, 0.055, GLASS, lit);
    this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along, y + 0.02, 0.05, pane.height - 0.04, 0.072, TRIM);
    this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along, y - 0.14, pane.width + 0.24, 0.09, 0.09, STONE);
    // A stone lintel over the pane, and painted shutters on the older houses.
    this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along, y + pane.height + 0.16, pane.width + 0.3, 0.1, 0.05, STONE);
    if (shutters && seed > 0.45) {
      const shutter = SHUTTER_COLORS[Math.floor(seed * 7) % SHUTTER_COLORS.length];
      const edge = pane.width / 2 + 0.2;
      this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along - edge, y, 0.3, pane.height, 0.05, shutter);
      this.facadeQuad(builder, px, pz, dirX, dirZ, pane.along + edge, y, 0.3, pane.height, 0.05, shutter);
    }
  }

  /**
   * A flat panel lying on a wall, a few centimetres outside it. `along` is the
   * centre measured from the wall's start, `y` the bottom edge.
   */
  private facadeQuad(
    builder: Builder,
    px: number,
    pz: number,
    dirX: number,
    dirZ: number,
    along: number,
    y: number,
    width: number,
    height: number,
    offset: number,
    color: RGB,
    wallFlag = 0,
  ): void {
    // Same outward side as the wall quads: the wall's right in the ring order.
    const nx = dirZ;
    const nz = -dirX;
    const cx = px + dirX * along;
    const cz = pz + dirZ * along;
    const half = width / 2;
    const ax = cx - dirX * half + nx * offset;
    const az = cz - dirZ * half + nz * offset;
    const bx = cx + dirX * half + nx * offset;
    const bz = cz + dirZ * half + nz * offset;
    builder.quad(
      new THREE.Vector3(ax, y, az),
      new THREE.Vector3(ax, y + height, az),
      new THREE.Vector3(bx, y + height, bz),
      new THREE.Vector3(bx, y, bz),
      [[0, 0], [0, 1], [1, 1], [1, 0]],
      color,
      wallFlag,
    );
  }

  /**
   * Door on the longest wall: a stone step, a pale surround and a dark timber
   * leaf. The old door was one dark quad floating on the plaster.
   */
  /**
   * Front of the house at 19 route de Négreville, as on the photo: the garage
   * door at the end of the house, then a French window, the front door and a
   * window. The distances run from the east end of that wall.
   */
  private addRealFront(
    builder: Builder,
    ring: WorldPoint[],
    base: number,
    door: { wall: number; center: number; length: number },
    wall: RGB,
  ): void {
    const p = ring[door.wall];
    const q = ring[(door.wall + 1) % ring.length];
    const dirX = (q.x - p.x) / door.length;
    const dirZ = (q.z - p.z) / door.length;
    const cx = p.x + dirX * door.center;
    const cz = p.z + dirZ * door.center;
    const ground = this.groundAt(cx, cz);
    const sill = ground === null ? base + 0.02 : Math.max(base + 0.02, ground);
    // The garage stands at the end of the house. The wall may run either way,
    // so `at` turns a distance from the east end into a place on it.
    const eastFar = q.x >= p.x;
    const at = (d: number) => (eastFar ? door.length - d : d);
    const put = (d: number, y: number, w: number, h: number, off: number, c: RGB, flag = 0) =>
      this.facadeQuad(builder, p.x, p.z, dirX, dirZ, at(d), y, w, h, off, c, flag);

    // A white ribbed garage door, as on the photo: vertical seams, a plaster
    // reveal and a black handle near the ground.
    const panel: RGB = [0.95, 0.95, 0.94];
    const seam: RGB = [0.7, 0.71, 0.7];
    const seal: RGB = [0.2, 0.2, 0.2];
    const plaster: RGB = [wall[0] * 0.86, wall[1] * 0.86, wall[2] * 0.86];
    const gw = 2.9;
    const gh = 2.35;
    type Put = (d: number, y: number, w: number, h: number, off: number, c: RGB) => void;
    const drawGarage = (face: Put, gc: number, gy: number): void => {
      face(gc, gy, gw + 0.18, gh + 0.16, 0.02, plaster);
      face(gc, gy + 0.06, gw, gh, 0.05, panel);
      for (let r = 1; r < 26; r++) {
        face(gc - gw / 2 + (gw * r) / 26, gy + 0.1, 0.025, gh - 0.08, 0.058, seam);
      }
      face(gc, gy + 0.02, gw, 0.06, 0.064, seal);
      face(gc - 0.5, gy + 0.42, 0.2, 0.05, 0.065, [0.1, 0.1, 0.1]);
    };

    // The garage door stands on the wing at the lane end of the house, where
    // the photo shows it, not on the long front wall.
    const wing = frontWingOf(ring, door);
    if (wing >= 0) {
      const wp = ring[wing];
      const wq = ring[(wing + 1) % ring.length];
      const wlen = Math.hypot(wq.x - wp.x, wq.z - wp.z);
      const wdx = (wq.x - wp.x) / wlen;
      const wdz = (wq.z - wp.z) / wlen;
      const wcx = wp.x + wdx * (wlen / 2);
      const wcz = wp.z + wdz * (wlen / 2);
      const g = this.groundAt(wcx, wcz);
      const gy = g === null ? base + 0.02 : Math.max(base + 0.02, g);
      drawGarage(
        (d, y, w, h, off, c) => this.facadeQuad(builder, wp.x, wp.z, wdx, wdz, d, y, w, h, off, c),
        wlen / 2,
        gy,
      );
    } else {
      // A plain rectangular house keeps its garage door on the lane wall, at
      // the east end, as on the photo.
      drawGarage((d, y, w, h, off, c) => put(d, y, w, h, off, c), 1.9, sill);
    }

    // French window: two glass leaves from the threshold to the lintel, right
    // at the lane end of the wall.
    const fc = wing >= 0 ? 1.9 : 4.75;
    const fw = 2.0;
    const fh = 2.15;
    put(fc, sill - 0.02, fw + 0.24, fh + 0.14, 0.03, TRIM);
    put(fc, sill + 0.06, fw, fh - 0.02, 0.055, GLASS, 3);
    put(fc, sill + 0.06, fw - 0.08, 0.06, 0.072, TRIM);
    put(fc, sill + 0.16, 0.07, fh - 0.12, 0.072, TRIM);
    put(fc, sill, fw + 0.06, 0.07, 0.085, STONE);

    // Front door: a painted timber leaf, a stone surround and a step. It
    // stands further right than on the first pass, as the owner asked.
    const dc = wing >= 0 ? 5.05 : 6.95;
    const dw = 1.0;
    const dh = 2.12;
    const timber: RGB = [0.24, 0.3, 0.28];
    put(dc, sill - 0.02, dw + 0.22, dh + 0.14, 0.03, STONE);
    put(dc, sill + 0.02, dw, dh, 0.055, timber);
    const nX = dirZ;
    const nZ = -dirX;
    const dx0 = p.x + dirX * at(dc);
    const dz0 = p.z + dirZ * at(dc);
    const point = (d: number, o: number, y: number) =>
      new THREE.Vector3(dx0 + dirX * d + nX * o, y, dz0 + dirZ * d + nZ * o);
    const stepTop = sill + 0.06;
    builder.quad(
      point(-0.62, 0, stepTop),
      point(0.62, 0, stepTop),
      point(0.62, 0.3, stepTop),
      point(-0.62, 0.3, stepTop),
      [[0, 0], [1, 0], [1, 1], [0, 1]],
      STONE,
      0,
      true,
    );
    builder.quad(
      point(-0.62, 0.3, sill - 0.08),
      point(-0.62, 0.3, stepTop),
      point(0.62, 0.3, stepTop),
      point(0.62, 0.3, sill - 0.08),
      [[0, 0], [0, 1], [1, 1], [1, 0]],
      STONE,
      0,
    );

    // Two windows side by side at the far end of the wall, bigger than the
    // first pass, set a little lower and further apart, as on the photo.
    for (const wc of wing >= 0 ? [8.5, 11.0] : [10.3, 13.1]) {
      const ww = 1.35;
      const wh = 1.3;
      const wy = sill + 0.8;
      put(wc, wy - 0.06, ww + 0.2, wh + 0.2, 0.03, TRIM);
      put(wc, wy, ww, wh, 0.055, GLASS, 3);
      put(wc, wy + 0.02, 0.05, wh - 0.04, 0.072, TRIM);
      put(wc, wy - 0.14, ww + 0.24, 0.09, 0.09, STONE);
      put(wc, wy + wh + 0.16, ww + 0.3, 0.1, 0.05, STONE);
    }
  }

  private addDoor(
    builder: Builder,
    ring: WorldPoint[],
    base: number,
    wall: RGB,
    door: { wall: number; center: number; length: number },
  ): void {
    const p = ring[door.wall];
    const q = ring[(door.wall + 1) % ring.length];
    const dirX = (q.x - p.x) / door.length;
    const dirZ = (q.z - p.z) / door.length;
    const nx = dirZ;
    const nz = -dirX;
    const cx = p.x + dirX * door.center;
    const cz = p.z + dirZ * door.center;
    const width = 1.0;
    const height = 2.12;
    // The wall starts half a metre under the lowest corner; the leaf stands on
    // the ground at its own threshold instead.
    const ground = this.groundAt(cx, cz);
    const sill = ground === null ? base + 0.02 : Math.max(base + 0.02, ground);

    // Stone step: slab top and front face.
    const hw = width / 2 + 0.14;
    const depth = 0.34;
    const top = sill + 0.07;
    const at = (d: number, o: number, y: number) =>
      new THREE.Vector3(cx + dirX * d + nx * o, y, cz + dirZ * d + nz * o);
    builder.quad(
      at(-hw, 0, top),
      at(hw, 0, top),
      at(hw, depth, top),
      at(-hw, depth, top),
      [[0, 0], [1, 0], [1, 1], [0, 1]],
      STONE,
      0,
      true,
    );
    builder.quad(
      at(-hw, depth, sill - 0.08),
      at(-hw, depth, top),
      at(hw, depth, top),
      at(hw, depth, sill - 0.08),
      [[0, 0], [0, 1], [1, 1], [1, 0]],
      STONE,
      0,
    );

    // Surround, then the timber leaf inset in it.
    this.facadeQuad(builder, p.x, p.z, dirX, dirZ, door.center, sill - 0.02, width + 0.22, height + 0.14, 0.03, STONE);
    const timber: RGB = [wall[0] * 0.32, wall[1] * 0.26, wall[2] * 0.2];
    this.facadeQuad(builder, p.x, p.z, dirX, dirZ, door.center, sill + 0.02, width, height, 0.055, timber);
  }

  /**
   * A village church: a steep slate roof over the nave, pointed windows down
   * the long walls, a stone arch and a dark door on the lane's side, and a
   * square bell tower over the crossing with a slate spire and a cross. A grid
   * of house windows and a chimney never made a church of it.
   */
  private addChurch(
    builder: Builder,
    ring: WorldPoint[],
    base: number,
    height: number,
    wall: RGB,
    door: { wall: number; center: number; length: number } | null,
    seed: number,
  ): void {
    const top = base + height;
    const stone: RGB = [wall[0] * 0.97, wall[1] * 0.97, wall[2] * 0.95];
    const slate: RGB = [0.24, 0.26, 0.31];
    const glass: RGB = [0.11, 0.14, 0.19];
    const metal: RGB = [0.16, 0.17, 0.18];

    // Nave roof: steep, slate, gabled over a rectangular nave.
    const plan = ring.length === 4 ? gablePlan(ring) : hipPlan(ring);
    this.addRoofFaces(builder, top, plan, slate, stone);
    this.addEaves(builder, ring, top, slate);
    this.addGutter(builder, ring, top);

    // Pointed windows down each long wall.
    const sill = base + height * 0.34;
    const tall = height * 0.3;
    for (let i = 0; i < ring.length; i++) {
      if (door && door.wall === i) continue;
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const length = Math.hypot(q.x - p.x, q.z - p.z);
      if (length < 5) continue;
      const dirX = (q.x - p.x) / length;
      const dirZ = (q.z - p.z) / length;
      const nx = dirZ;
      const nz = -dirX;
      const count = Math.max(1, Math.floor(length / 5));
      for (let c = 0; c < count; c++) {
        const along = (length / (count + 1)) * (c + 1);
        this.facadeQuad(builder, p.x, p.z, dirX, dirZ, along, sill + 0.14, 1.2, tall + 0.28, 0.05, stone);
        this.facadeQuad(builder, p.x, p.z, dirX, dirZ, along, sill, 0.9, tall, 0.08, glass, 2);
        // Pointed head over the pane.
        const hx = p.x + dirX * along + nx * 0.08;
        const hz = p.z + dirZ * along + nz * 0.08;
        builder.tri(
          new THREE.Vector3(hx + dirX * 0.45, sill + tall, hz + dirZ * 0.45),
          new THREE.Vector3(hx - dirX * 0.45, sill + tall, hz - dirZ * 0.45),
          new THREE.Vector3(hx, sill + tall + 0.52, hz),
          [[0, 0], [1, 0], [0.5, 1]],
          glass,
          2,
        );
      }
    }

    // The door: a stone arch with a dark leaf, on the lane's side.
    if (door) {
      const p = ring[door.wall];
      const q = ring[(door.wall + 1) % ring.length];
      const dirX = (q.x - p.x) / door.length;
      const dirZ = (q.z - p.z) / door.length;
      const ground = this.groundAt(p.x + dirX * door.center, p.z + dirZ * door.center);
      const sill2 = ground === null ? base : Math.max(base, ground);
      this.facadeQuad(builder, p.x, p.z, dirX, dirZ, door.center, sill2 - 0.05, 3.0, 4.0, 0.04, stone);
      this.facadeQuad(builder, p.x, p.z, dirX, dirZ, door.center, sill2, 2.4, 3.4, 0.07, glass, 3);
      const nx = dirZ;
      const nz = -dirX;
      const hx = p.x + dirX * door.center + nx * 0.07;
      const hz = p.z + dirZ * door.center + nz * 0.07;
      builder.tri(
        new THREE.Vector3(hx + dirX * 1.2, sill2 + 3.4, hz + dirZ * 1.2),
        new THREE.Vector3(hx - dirX * 1.2, sill2 + 3.4, hz - dirZ * 1.2),
        new THREE.Vector3(hx, sill2 + 4.6, hz),
        [[0, 0], [1, 0], [0.5, 1]],
        glass,
        2,
      );
    }

    // Bell tower over the crossing: the volume that says "church" from afar.
    let cx = 0;
    let cz = 0;
    for (const p of ring) {
      cx += p.x;
      cz += p.z;
    }
    cx /= ring.length;
    cz /= ring.length;
    let longest = 0;
    let best = -1;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const l = Math.hypot(q.x - p.x, q.z - p.z);
      if (l > best) {
        best = l;
        longest = i;
      }
    }
    const p0 = ring[longest];
    const q0 = ring[(longest + 1) % ring.length];
    const dx = (q0.x - p0.x) / best;
    const dz = (q0.z - p0.z) / best;
    const px = -dz;
    const pz = dx;
    const hw = 1.9;
    const towerTop = top + 3.5 + seed * 2;
    const at = (a: number, b: number, y: number) =>
      new THREE.Vector3(cx + dx * a + px * b, y, cz + dz * a + pz * b);

    /** Quad or fan, wound so its face points away from the tower axis. */
    const out = (pts: THREE.Vector3[], colour: RGB, wallFlag = 0) => {
      const n = normalOf(pts[0], pts[1], pts[2]);
      const mx = pts.reduce((s, v) => s + v.x, 0) / pts.length - cx;
      const mz = pts.reduce((s, v) => s + v.z, 0) / pts.length - cz;
      const ordered = n.x * mx + n.z * mz < 0 ? [...pts].reverse() : pts;
      for (let k = 1; k < ordered.length - 1; k++) {
        builder.tri(ordered[0], ordered[k], ordered[k + 1], [[0, 0], [1, 0], [0.5, 1]], colour, wallFlag);
      }
    };

    // Four walls of the tower.
    out([at(-hw, -hw, base), at(-hw, -hw, towerTop), at(hw, -hw, towerTop), at(hw, -hw, base)], stone);
    out([at(hw, -hw, base), at(hw, -hw, towerTop), at(hw, hw, towerTop), at(hw, hw, base)], stone);
    out([at(hw, hw, base), at(hw, hw, towerTop), at(-hw, hw, towerTop), at(-hw, hw, base)], stone);
    out([at(-hw, hw, base), at(-hw, hw, towerTop), at(-hw, -hw, towerTop), at(-hw, -hw, base)], stone);

    // Bell openings, one pair per face.
    const bell = towerTop - 2.8;
    for (const side of [-1, 1]) {
      const b = side * (hw + 0.03);
      out([at(-0.7, b, bell), at(0.7, b, bell), at(0.7, b, bell + 1.7), at(-0.7, b, bell + 1.7)], glass, 2);
      out([at(b, -0.7, bell), at(b, 0.7, bell), at(b, 0.7, bell + 1.7), at(b, -0.7, bell + 1.7)], glass, 2);
    }

    // Spire: four slate triangles from the tower top to a point.
    const apex = at(0, 0, towerTop + 7.5);
    const corners = [at(-hw, -hw, towerTop), at(hw, -hw, towerTop), at(hw, hw, towerTop), at(-hw, hw, towerTop)];
    for (let i = 0; i < 4; i++) {
      let a = corners[i];
      let b = corners[(i + 1) % 4];
      const c = apex;
      let n = normalOf(a, b, c);
      if (n.y < 0) {
        const t = b;
        b = a;
        a = t;
        n = normalOf(a, b, c);
      }
      builder.tri(a, b, c, [[0, 0], [1, 0], [0.5, 1]], slate, 0);
    }

    // Cross on the point: two thin iron bars.
    const bar = (mid: THREE.Vector3, sx: number, sy: number, sz: number) => {
      const hx2 = sx / 2;
      const hy2 = sy / 2;
      const hz2 = sz / 2;
      const v = (a: number, b: number, c: number) =>
        new THREE.Vector3(mid.x + a * hx2, mid.y + b * hy2, mid.z + c * hz2);
      const faces: Array<THREE.Vector3[]> = [
        [v(-1, -1, -1), v(-1, 1, -1), v(1, 1, -1), v(1, -1, -1)],
        [v(-1, -1, 1), v(1, -1, 1), v(1, 1, 1), v(-1, 1, 1)],
        [v(-1, -1, -1), v(1, -1, -1), v(1, -1, 1), v(-1, -1, 1)],
        [v(-1, 1, -1), v(-1, 1, 1), v(1, 1, 1), v(1, 1, -1)],
        [v(-1, -1, -1), v(-1, -1, 1), v(-1, 1, 1), v(-1, 1, -1)],
        [v(1, -1, -1), v(1, 1, -1), v(1, 1, 1), v(1, -1, 1)],
      ];
      for (const f of faces) {
        const n = normalOf(f[0], f[1], f[2]);
        let mx = 0;
        let my = 0;
        let mz = 0;
        for (const p of f) {
          mx += p.x / 4;
          my += p.y / 4;
          mz += p.z / 4;
        }
        mx -= mid.x;
        my -= mid.y;
        mz -= mid.z;
        const ordered = n.x * mx + n.y * my + n.z * mz < 0 ? [...f].reverse() : f;
        builder.quad(
          ordered[0],
          ordered[1],
          ordered[2],
          ordered[3],
          [[0, 0], [1, 0], [1, 1], [0, 1]],
          metal,
          0,
        );
      }
    };
    bar(new THREE.Vector3(apex.x, apex.y + 0.45, apex.z), 0.09, 0.9, 0.09);
    bar(new THREE.Vector3(apex.x, apex.y + 0.62, apex.z), 0.6, 0.09, 0.09);
  }

  /**
   * Front garden of a house checked on the spot: the raised ground, the gravel
   * court, the lane that climbs from the road between its white walls, the
   * hedges, trees and small props, all from the site plan.
   */
  private addRealGarden(real: RealHouse): void {
    const site = real.site;
    const built = this.site;
    if (!site || !built || !this.proj) return;
    const at = built.at;
    const cell = (p: WorldPoint): CellData => this.cellData(`${Math.floor(p.x / CELL)},${Math.floor(p.z / CELL)}`);
    const pouring = (pts: WorldPoint[], margin = 0): CellData[] => {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of pts) {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
      }
      const keys = new Set<string>();
      for (let cx = Math.floor((minX - margin) / CELL); cx <= Math.floor((maxX + margin) / CELL); cx++) {
        for (let cz = Math.floor((minZ - margin) / CELL); cz <= Math.floor((maxZ + margin) / CELL); cz++) {
          keys.add(`${cx},${cz}`);
        }
      }
      return [...keys].map((k) => this.cellData(k));
    };

    // The raised lawn of the property: the ground climbs up from the lane.
    const pad = site.pad.map(at);
    for (const c of pouring(pad, site.skirt)) {
      c.yards.push({
        ring: pad,
        color: [0.33, 0.44, 0.2],
        tone: 0.07,
        raise: built.lift,
        reach: site.skirt,
        y: 0.04,
      });
    }
    // Gravel court and the entrance lane, on top of the raised ground.
    for (const s of site.surfaces) {
      const pts = s.ring.map(at);
      for (const c of pouring(pts)) {
        c.yards.push({ ring: pts, color: s.color, tone: s.tone, raise: built.lift, y: s.y });
      }
    }

    const plant = (pts: WorldPoint[], style: BarrierStyle): void => {
      if (pts.length < 2) return;
      cell(pts[Math.floor(pts.length / 2)]).barriers.push({ pts, style });
    };
    for (const h of site.hedges) {
      plant(h.pts.map(at), {
        kind: 'hedge',
        height: h.height,
        thickness: h.thickness,
        color: h.color,
        ownClumps: h.ownClumps,
      });
    }
    for (const w of site.walls) {
      plant(w.pts.map(at), {
        kind: 'wall',
        height: w.height,
        thickness: w.thickness,
        color: w.color,
      });
    }
    for (const t of site.trees) {
      const p = at([t.x, t.y]);
      cell(p).trees.push({ x: p.x, z: p.z, scale: t.scale, conifer: t.conifer ?? false });
    }
    for (const pr of site.props) {
      const p = at([pr.x, pr.y]);
      cell(p).props.push({
        x: p.x,
        z: p.z,
        w: pr.w,
        d: pr.d,
        h: pr.h,
        angle: pr.angle,
        color: pr.color,
        bottom: pr.bottom ?? 0,
      });
    }
  }

  /**
   * Gravel court, lane and raised ground: a fine grid of triangles that follows
   * the terrain, lifted where the site plan raises it above the lane.
   */
  private addYards(builder: Builder, yards: YardItem[]): void {
    for (const item of yards) {
      const ring = item.ring;
      if (ring.length < 3) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of ring) {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
      }
      const raise = item.raise;
      const reach = raise ? (item.reach ?? 0) : 0;
      const base = item.color ?? [0.56, 0.41, 0.37];
      const spread = item.tone ?? 0.26;
      const above = item.y ?? 0.08;
      if (raise && reach === 0) {
        // Paved surfaces with straight edges: triangulate the outline itself,
        // so no grid squares stick out along a diagonal border.
        const dense: WorldPoint[] = [];
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i];
          const b = ring[(i + 1) % ring.length];
          const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 1.2));
          for (let k = 0; k < n; k++) {
            dense.push({ x: a.x + ((b.x - a.x) * k) / n, z: a.z + ((b.z - a.z) * k) / n });
          }
        }
        const pointAt = (x: number, z: number): THREE.Vector3 | null => {
          const h = this.hf.groundAt(x, z);
          return h === null ? null : new THREE.Vector3(x, h + above + raise(x, z), z);
        };
        const verts: THREE.Vector3[] = [];
        for (const p of dense) {
          const v = pointAt(p.x, p.z);
          if (!v) break;
          verts.push(v);
        }
        if (verts.length !== dense.length) continue;
        const uvOf = (p: THREE.Vector3): [number, number] => [(p.x - minX) / 1.2, (p.z - minZ) / 1.2];
        const faces = THREE.ShapeUtils.triangulateShape(
          dense.map((p) => new THREE.Vector2(p.x, -p.z)),
          [],
        );
        // A face of the outline spans metres of a ramp that bends: split it
        // until its edges are short enough to follow the ground, or the lawn
        // grid underneath pokes through its straight chord.
        const mid = (a: THREE.Vector3, b: THREE.Vector3): THREE.Vector3 => {
          const x = (a.x + b.x) / 2;
          const z = (a.z + b.z) / 2;
          return pointAt(x, z) ?? new THREE.Vector3(x, (a.y + b.y) / 2, z);
        };
        const emit = (p0: THREE.Vector3, p1: THREE.Vector3, p2: THREE.Vector3, depth: number): void => {
          const longest = Math.max(
            Math.hypot(p0.x - p1.x, p0.z - p1.z),
            Math.hypot(p1.x - p2.x, p1.z - p2.z),
            Math.hypot(p2.x - p0.x, p2.z - p0.z),
          );
          if (longest > 1.3 && depth < 5) {
            const m01 = mid(p0, p1);
            const m12 = mid(p1, p2);
            const m20 = mid(p2, p0);
            emit(p0, m01, m20, depth + 1);
            emit(m01, p1, m12, depth + 1);
            emit(m20, m12, p2, depth + 1);
            emit(m01, m12, m20, depth + 1);
            return;
          }
          const mx = (p0.x + p1.x + p2.x) / 3;
          const mz = (p0.z + p1.z + p2.z) / 3;
          const tone = 1 - spread / 2 + hash(mx, mz, 41) * spread;
          const color: RGB = [base[0] * tone, base[1] * tone, base[2] * tone];
          builder.tri(p0, p1, p2, [uvOf(p0), uvOf(p1), uvOf(p2)], color, 6, true);
        };
        for (const [i0, i1, i2] of faces) {
          emit(verts[i0]!, verts[i1]!, verts[i2]!, 0);
        }
        continue;
      }
      const step = raise ? 1.1 : 1.2;
      const spanX = maxX - minX + reach * 2;
      const spanZ = maxZ - minZ + reach * 2;
      const across = Math.max(1, Math.ceil(spanX / step));
      const depth = Math.max(1, Math.ceil(spanZ / step));
      const x0 = minX - reach;
      const z0 = minZ - reach;
      const at = (i: number, j: number): THREE.Vector3 | null => {
        const x = x0 + (spanX * i) / across;
        const z = z0 + (spanZ * j) / depth;
        const h = this.hf.groundAt(x, z);
        return h === null ? null : new THREE.Vector3(x, h + above + (raise ? raise(x, z) : 0), z);
      };
      const uv = (p: THREE.Vector3): [number, number] => [(p.x - x0) / 1.2, (p.z - z0) / 1.2];
      for (let i = 0; i < across; i++) {
        for (let j = 0; j < depth; j++) {
          const p00 = at(i, j);
          const p10 = at(i + 1, j);
          const p11 = at(i + 1, j + 1);
          const p01 = at(i, j + 1);
          if (!p00 || !p10 || !p11 || !p01) continue;
          const mx = (p00.x + p11.x) / 2;
          const mz = (p00.z + p11.z) / 2;
          const show =
            raise && reach > 0 ? raise(mx, mz) > 0.004 : pointInRing(ring, mx, mz);
          if (!show) continue;
          const tone = 1 - spread / 2 + hash(mx, mz, 41) * spread;
          const color: RGB = [base[0] * tone, base[1] * tone, base[2] * tone];
          builder.tri(p00, p10, p11, [uv(p00), uv(p10), uv(p11)], color, 6, true);
          builder.tri(p00, p11, p01, [uv(p00), uv(p11), uv(p01)], color, 6, true);
        }
      }
    }
  }

  /** Small solid objects of a real site: the letterbox, a gate. */
  private addProps(builder: Builder, props: PropItem[]): void {
    for (const it of props) {
      const ground = this.groundAt(it.x, it.z);
      if (ground === null) continue;
      const y0 = ground + it.bottom;
      const y1 = y0 + it.h;
      const ca = Math.cos(it.angle);
      const sa = Math.sin(it.angle);
      // Plan axes: w along (cos, sin), d across; world z is south (-plan y).
      const corner = (a: number, b: number): [number, number] => [
        it.x + ca * a - sa * b,
        it.z - (sa * a + ca * b),
      ];
      const hw = it.w / 2;
      const hd = it.d / 2;
      const c = [corner(-hw, -hd), corner(hw, -hd), corner(hw, hd), corner(-hw, hd)];
      const v = (k: number, y: number): THREE.Vector3 => new THREE.Vector3(c[k][0], y, c[k][1]);
      const uv: [number, number][] = [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ];
      const face = (a: number, b: number): void => {
        builder.quad(v(a, y0), v(b, y0), v(b, y1), v(a, y1), uv, it.color, 0);
        // Both sides, so a box never shows a missing face from any heading.
        builder.quad(v(b, y0), v(a, y0), v(a, y1), v(b, y1), uv, it.color, 0);
      };
      face(0, 1);
      face(1, 2);
      face(2, 3);
      face(3, 0);
      builder.quad(v(0, y1), v(1, y1), v(2, y1), v(3, y1), uv, it.color, 0, true);
    }
  }

  /** Ground height with the raised site of a house checked on the spot. */
  private groundAt(x: number, z: number): number | null {
    const h = this.hf.groundAt(x, z);
    if (h === null) return null;
    return this.site ? h + this.site.lift(x, z) : h;
  }

  private addBarriers(
    group: THREE.Group,
    items: BarrierItem[],
    geometries: THREE.BufferGeometry[],
  ): void {
    if (items.length === 0) return;
    const hedgePositions: number[] = [];
    const hedgeColors: number[] = [];
    const wallPositions: number[] = [];
    const wallColors: number[] = [];
    for (const item of items) {
      const mesh = wallGeometry(item.pts, item.style, (x, z) => this.groundAt(x, z));
      const hedge = item.style.kind === 'hedge';
      const positions = hedge ? hedgePositions : wallPositions;
      const colors = hedge ? hedgeColors : wallColors;
      for (let i = 0; i < mesh.positions.length; i++) {
        positions.push(mesh.positions[i]);
        colors.push(mesh.colors[i]);
      }
    }

    const add = (positions: number[], colors: number[], material: THREE.Material, name: string) => {
      if (positions.length === 0) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      geometries.push(geometry);

      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = name;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
    };
    add(wallPositions, wallColors, this.barrierMaterial, 'barriers');
    add(hedgePositions, hedgeColors, this.hedgeBarrierMaterial, 'hedges');
  }

  /** Solid parts and textured faces of the signs, lamps, gates and bollards. */
  private addFurniture(
    group: THREE.Group,
    items: FurnitureItem[],
    geometries: THREE.BufferGeometry[],
  ): void {
    if (items.length === 0) return;
    const groundAt = (x: number, z: number) => this.groundAt(x, z);
    const solid = furnitureGeometry(items, groundAt);
    if (solid.positions.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(solid.positions, 3));
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(solid.colors, 3));
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      geometries.push(geometry);
      const mesh = new THREE.Mesh(geometry, this.barrierMaterial);
      mesh.name = 'road-furniture';
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
    }

    const panels = signPanels(items, groundAt);
    const byKind: Record<SignKind, SignPanel[]> = { stop: [], give_way: [], priority: [] };
    for (const panel of panels) byKind[panel.kind].push(panel);
    for (const kind of Object.keys(byKind) as SignKind[]) {
      const list = byKind[kind];
      if (list.length === 0) continue;
      const geometry = this.panelGeometry(list);
      geometries.push(geometry);
      const mesh = new THREE.Mesh(geometry, this.signMaterials[kind]);
      mesh.name = `signs-${kind}`;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
      // Same quad, seen from behind: the grey silhouette of the plate.
      const back = new THREE.Mesh(geometry, this.signBackMaterials[kind]);
      back.name = `signs-${kind}-dos`;
      back.matrixAutoUpdate = false;
      back.updateMatrix();
      group.add(back);
    }

    // Street-name plates, grouped by name: one mesh and one texture per name.
    const names = streetNamePanels(items, groundAt);
    const byName = new Map<string, NamePanel[]>();
    for (const panel of names) {
      const list = byName.get(panel.label);
      if (list) list.push(panel);
      else byName.set(panel.label, [panel]);
    }
    for (const [label, list] of byName) {
      const geometry = this.panelGeometry(list);
      geometries.push(geometry);
      const mesh = new THREE.Mesh(geometry, this.nameMaterial(label));
      mesh.name = 'street-names';
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
      const back = new THREE.Mesh(geometry, this.nameBackMaterial);
      back.name = 'street-names-dos';
      back.matrixAutoUpdate = false;
      back.updateMatrix();
      group.add(back);
    }
  }

  /** Textured quad of every panel, facing its normal, with the same UVs. */
  private panelGeometry(
    panels: ReadonlyArray<{
      x: number;
      y: number;
      z: number;
      nx: number;
      nz: number;
      width: number;
      height: number;
    }>,
  ): THREE.BufferGeometry {
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    for (const p of panels) {
      const rx = p.nz;
      const rz = -p.nx;
      const hw = p.width / 2;
      const hh = p.height / 2;
      const at = (sx: number, sy: number) => ({
        x: p.x + rx * sx * hw,
        y: p.y + sy * hh,
        z: p.z + rz * sx * hw,
      });
      const a = at(-1, -1);
      const b = at(1, -1);
      const c = at(1, 1);
      const d = at(-1, 1);
      const corners: Array<{ v: { x: number; y: number; z: number }; u: number; w: number }> = [
        { v: a, u: 0, w: 0 },
        { v: b, u: 1, w: 0 },
        { v: c, u: 1, w: 1 },
        { v: a, u: 0, w: 0 },
        { v: c, u: 1, w: 1 },
        { v: d, u: 0, w: 1 },
      ];
      for (const corner of corners) {
        positions.push(corner.v.x, corner.v.y, corner.v.z);
        normals.push(p.nx, 0, p.nz);
        uvs.push(corner.u, corner.w);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geometry.computeBoundingSphere();
    return geometry;
  }

  private nameMaterial(label: string): THREE.MeshStandardMaterial {
    let material = this.nameMaterials.get(label);
    if (!material) {
      material = new THREE.MeshStandardMaterial({
        map: streetNameTexture(label),
        roughness: 0.55,
        metalness: 0.1,
        side: THREE.FrontSide,
      });
      this.nameMaterials.set(label, material);
    }
    return material;
  }

  private addWater(builder: Builder, areas: AreaPoly[], rivers: RiverItem[]): void {
    for (const area of areas) {
      const heights = area.ring.map((p) => this.hf.groundAt(p.x, p.z));
      if (heights.some((h) => h === null)) continue;
      let level = Infinity;
      for (const h of heights) level = Math.min(level, h as number);
      const waterY = level + 0.25;
      const pts = area.ring.map((p) => new THREE.Vector2(p.x, -p.z));
      const faces = THREE.ShapeUtils.triangulateShape(pts, []);
      for (const [i0, i1, i2] of faces) {
        builder.tri(
          new THREE.Vector3(area.ring[i0].x, waterY, area.ring[i0].z),
          new THREE.Vector3(area.ring[i1].x, waterY, area.ring[i1].z),
          new THREE.Vector3(area.ring[i2].x, waterY, area.ring[i2].z),
          [[0, 0], [1, 0], [1, 1]],
          [1, 1, 1],
          0,
          true,
        );
      }
    }

    for (const { pts: river, half } of rivers) {
      if (river.length < 2) continue;
      let prevL: THREE.Vector3 | null = null;
      let prevR: THREE.Vector3 | null = null;
      for (let i = 0; i < river.length; i++) {
        const h = this.hf.groundAt(river[i].x, river[i].z);
        if (h === null) continue;
        const prevP = river[Math.max(0, i - 1)];
        const nextP = river[Math.min(river.length - 1, i + 1)];
        let tx = nextP.x - prevP.x;
        let tz = nextP.z - prevP.z;
        const tl = Math.hypot(tx, tz) || 1;
        tx /= tl;
        tz /= tl;
        const left = new THREE.Vector3(river[i].x - tz * half, h + 0.18, river[i].z + tx * half);
        const right = new THREE.Vector3(river[i].x + tz * half, h + 0.18, river[i].z - tx * half);
        if (prevL && prevR) {
          builder.quad(prevL, left, right, prevR, [[0, 0], [1, 0], [1, 1], [0, 1]], [1, 1, 1], 0, true);
        }
        prevL = left;
        prevR = right;
      }
    }
  }

  private addTrees(group: THREE.Group, trees: TreeItem[]): void {
    if (trees.length === 0) return;
    const broadleaf: Array<{ item: TreeItem; y: number }> = [];
    const hedgerow: Array<{ item: TreeItem; y: number }> = [];
    const conifer: Array<{ item: TreeItem; y: number }> = [];
    for (const t of trees) {
      const h = this.groundAt(t.x, t.z);
      if (h === null) continue;
      if (t.hedgerow) hedgerow.push({ item: t, y: h });
      else (t.conifer ? conifer : broadleaf).push({ item: t, y: h });
    }

    const make = (
      items: Array<{ item: TreeItem; y: number }>,
      canopyGeometry: THREE.BufferGeometry,
      canopyMaterial: THREE.Material,
    ) => {
      if (items.length === 0) return;
      const trunk = new THREE.InstancedMesh(this.trunkGeometry, this.trunkMaterial, items.length);
      const canopy = new THREE.InstancedMesh(canopyGeometry, canopyMaterial, items.length);
      const matrix = new THREE.Matrix4();
      const color = new THREE.Color();
      items.forEach(({ item: t, y }, i) => {
        const rot = hash(t.x, t.z, 5) * Math.PI * 2;
        const quaternion = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rot, 0));
        let s = t.scale;
        // Stretch in height only (ky) or take the whole measured size (s): a
        // crown read on the photo keeps the width the photo gave it.
        let ky = 1;
        if (t.height !== undefined && t.height > 0) {
          const base = this.treeBaseTop(t);
          if (t.crown) ky = clamp(t.height / (s * base), 0.4, 4.5);
          else s = clamp(t.height / base, 0.55, 8);
        }
        if (t.hedgerow) {
          // A hedgerow tree: a clear trunk out of the hedge, and a crown high
          // enough that its overhang clears the rider's head over the lane.
          const thick = 0.8 + s * 0.06;
          matrix.compose(
            new THREE.Vector3(t.x, y, t.z),
            quaternion,
            new THREE.Vector3(thick, (2.1 * s * ky) / 1.7, thick),
          );
          trunk.setMatrixAt(i, matrix);
          const crown = 1.0 * s;
          matrix.compose(
            new THREE.Vector3(t.x, y + 2.1 * s * ky, t.z),
            quaternion,
            new THREE.Vector3(crown, crown * ky, crown),
          );
          canopy.setMatrixAt(i, matrix);
        } else if (t.conifer) {
          // A fir: a slender crown of needle skirts, a little taller than it
          // is wide. The single cone it replaces scaled to nearly 9 s: 17 m
          // for a big tree, twice the height of the houses beside it.
          matrix.compose(
            new THREE.Vector3(t.x, y, t.z),
            quaternion,
            new THREE.Vector3(s, s * ky, s),
          );
          trunk.setMatrixAt(i, matrix);
          matrix.compose(
            new THREE.Vector3(t.x, y + 0.5 * s * ky, t.z),
            quaternion,
            new THREE.Vector3(s * 1.45, s * 1.25 * ky, s * 1.45),
          );
          canopy.setMatrixAt(i, matrix);
        } else {
          // A broadleaf tree: a short trunk under a dome of leaf tufts.
          matrix.compose(
            new THREE.Vector3(t.x, y, t.z),
            quaternion,
            new THREE.Vector3(s, s * ky, s),
          );
          trunk.setMatrixAt(i, matrix);
          matrix.compose(
            new THREE.Vector3(t.x, y + 1.9 * s * ky, t.z),
            quaternion,
            new THREE.Vector3(s * 1.35, s * 1.45 * ky, s * 1.35),
          );
          canopy.setMatrixAt(i, matrix);
        }
        // The crown carries its leaf and bark colours: the instance tint only
        // varies the hue and the shade from one tree to the next.
        const hue = hash(t.x, t.z, 31) * 0.07;
        const shade = hash(t.x, t.z, 41);
        if (t.hedgerow) color.setHSL(0.26 + hue, 0.25, 0.86 + shade * 0.1);
        else if (t.conifer) color.setHSL(0.29 + hue, 0.24, 0.56 + shade * 0.16);
        else color.setHSL(0.25 + hue, 0.28, 0.6 + shade * 0.18);
        canopy.setColorAt(i, color);
      });
      trunk.instanceMatrix.needsUpdate = true;
      canopy.instanceMatrix.needsUpdate = true;
      if (canopy.instanceColor) canopy.instanceColor.needsUpdate = true;
      trunk.castShadow = true;
      canopy.castShadow = true;
      group.add(trunk, canopy);
    };

    make(broadleaf, this.leafGeometry, this.leafMaterial);
    make(hedgerow, this.hedgeCrown, this.hedgeTreeMaterial);
    make(conifer, this.coniferGeometry, this.coniferMaterial);
  }

  /**
   * Boulders on the high ground. A cell shares one instanced mesh, so a whole
   * scree field costs one draw call and leaves with the rest of its cell.
   */
  private addRocks(group: THREE.Group, rocks: RockItem[]): void {
    if (rocks.length === 0) return;
    const mesh = new THREE.InstancedMesh(this.rockGeometry, this.rockMaterial, rocks.length);
    const matrix = new THREE.Matrix4();
    const quaternion = new THREE.Quaternion();
    const position = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const colour = new THREE.Color();
    let placed = 0;
    for (const rock of rocks) {
      const h = this.groundAt(rock.x, rock.z);
      if (h === null) continue;
      const s = rock.scale;
      const yaw = hash(rock.x, rock.z, 97) * Math.PI * 2;
      const tilt = (hash(rock.x, rock.z, 101) - 0.5) * 0.6;
      quaternion.setFromEuler(new THREE.Euler(tilt, yaw, tilt * 0.7));
      // Sunk by a fifth: a boulder in the ground, not a ball on a lawn.
      position.set(rock.x, h + s * 0.2, rock.z);
      scale.set(
        s * (0.8 + hash(rock.x, rock.z, 103) * 0.5),
        s * (0.5 + hash(rock.x, rock.z, 107) * 0.35),
        s * (0.8 + hash(rock.x, rock.z, 109) * 0.5),
      );
      matrix.compose(position, quaternion, scale);
      mesh.setMatrixAt(placed, matrix);
      const tone = 0.34 + hash(rock.x, rock.z, 113) * 0.16;
      colour.setRGB(tone, tone * 0.98, tone * 0.95);
      mesh.setColorAt(placed, colour);
      placed++;
    }
    if (placed === 0) return;
    mesh.count = placed;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = this.quality.shadows;
    mesh.receiveShadow = true;
    mesh.name = 'alpine-rocks';
    group.add(mesh);
  }

  private removeCell(key: string, cell: Cell): void {
    this.group.remove(cell.group);
    for (const g of cell.geometries) g.dispose();
    cell.group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) obj.dispose();
    });
    this.cells.delete(key);
    if (this.boxesByCell.delete(key)) this.boxCache = null;
  }

  clear(): void {
    this.cancelHedgeBuild();
    this.clearHedgeDetail();
    this.hedgeDetailDirty = true;
    for (const [key, cell] of this.cells) this.removeCell(key, cell);
    this.cells.clear();
    this.building.clear();
    this.pending.length = 0;
    this.queued.clear();
    this.photoCells.clear();
    this.crownCells.clear();
    this.markingCells.clear();
    this.boxesByCell.clear();
    this.boxCache = null;
  }

  /**
   * Drop the cell data far behind the rider. A very long ride kept the
   * buildings, trees and barriers of every tile it ever crossed, while the
   * layer only draws the cells around the rider. The kept cells stay on
   * screen; the dropped ones are built again from their tiles if the rider
   * ever comes back. Returns the number of cells removed.
   */
  prune(centerX: number, centerZ: number, radius: number, roads: RawWay[]): number {
    const keep = Math.max(0, radius) + CELL;
    let dropped = 0;
    for (const key of [...this.data.keys()]) {
      const [cx, cz] = key.split(',').map(Number);
      const d = Math.hypot((cx + 0.5) * CELL - centerX, (cz + 0.5) * CELL - centerZ);
      if (d <= keep) continue;
      this.data.delete(key);
      const cell = this.cells.get(key);
      if (cell) this.removeCell(key, cell);
      this.boxesByCell.delete(key);
      this.photoCells.delete(key);
      this.photoRefreshQueued.delete(key);
      this.crownCells.delete(key);
      this.markingCells.delete(key);
      dropped++;
    }
    if (dropped === 0) return 0;
    this.boxCache = null;
    this.pending = this.pending.filter((key) => this.data.has(key));
    for (const key of [...this.queued]) if (!this.data.has(key)) this.queued.delete(key);
    // Street plates: forget the roads and positions that left with the cells,
    // so a way met again gets its plate back.
    const wayIds = new Set<number>();
    for (const way of roads) wayIds.add(way.id);
    for (const id of [...this.seenStreetWays]) if (!wayIds.has(id)) this.seenStreetWays.delete(id);
    // A kept cell can carry a plate up to one cell radius from its centre:
    // keep that margin so no disposed texture stays on a standing plate.
    const plateKeep = keep + CELL * 2;
    for (const [label, list] of [...this.streetNamePlaced]) {
      const kept = list.filter((p) => Math.hypot(p.x - centerX, p.z - centerZ) <= plateKeep);
      if (kept.length > 0) this.streetNamePlaced.set(label, kept);
      else this.streetNamePlaced.delete(label);
    }
    // Textures of street names no longer standing on any kept plate.
    for (const [label, material] of [...this.nameMaterials]) {
      if (this.streetNamePlaced.has(label)) continue;
      material.map?.dispose();
      material.dispose();
      this.nameMaterials.delete(label);
    }
    this.roads = roads;
    if (this.proj) this.roadIndex = buildRoadIndex(roads, this.proj, this.junctions);
    this.hedgeDetailDirty = true;
    return dropped;
  }

  /**
   * Wanted camera position, pulled in front of the first building between the
   * rider and that position: the chase camera slides along the façade instead of
   * ending up inside a house.
   */
  clampView(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    margin = CAMERA_MARGIN,
  ): Point3 {
    return cameraPoint(this.buildingBoxes(), ax, ay, az, bx, by, bz, margin);
  }

  private buildingBoxes(): BuildingBox[] {
    if (!this.boxCache) {
      const flat: BuildingBox[] = [];
      for (const boxes of this.boxesByCell.values()) flat.push(...boxes);
      this.boxCache = flat;
    }
    return this.boxCache;
  }

  dispose(): void {
    this.clear();
    this.buildingMaterial.dispose();
    for (const kind of Object.keys(this.signMaterials) as SignKind[]) {
      this.signMaterials[kind].map?.dispose();
      this.signMaterials[kind].dispose();
      this.signBackMaterials[kind].alphaMap?.dispose();
      this.signBackMaterials[kind].dispose();
    }
    this.barrierMaterial.dispose();
    this.hedgeBarrierMaterial.dispose();
    this.waterMaterial.dispose();
    this.trunkGeometry.dispose();
    this.leafGeometry.dispose();
    this.coniferGeometry.dispose();
    this.trunkMaterial.dispose();
    this.leafMaterial.dispose();
    this.hedgeTreeMaterial.dispose();
    this.hedgeCrown.dispose();
    this.coniferMaterial.dispose();
    this.rockGeometry.dispose();
    this.rockMaterial.dispose();
    this.hedgeLeafMaterial.dispose();
    this.stemMaterial.dispose();
    this.stemGeometry.dispose();
    for (const geometry of this.clumpGeometries) geometry.dispose();
  }

  get loadedCells(): number {
    return this.cells.size;
  }
}

function isClosed(ring: WorldPoint[]): boolean {
  const a = ring[0];
  const b = ring[ring.length - 1];
  return Math.abs(a.x - b.x) < 0.01 && Math.abs(a.z - b.z) < 0.01;
}

function insideRing(x: number, z: number, ring: WorldPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x;
    const zi = ring[i].z;
    const xj = ring[j].x;
    const zj = ring[j].z;
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * A cluster of broad, flat leaves hung on a short woody shoot, like the leaves
 * of a young hedgerow: each leaf is a lobed polygon of four triangles, seen
 * from both sides by the double-sided leaf material. Big leaves that overlap
 * read as a hedge wall, and the shoots and twigs show between them.
 */
function hedgeLeafClusterGeometry(seed: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colours: number[] = [];

  // The shoot inside the cluster: a thin tapering woody axis.
  const shoot = new THREE.CylinderGeometry(0.02, 0.034, 1, 3, 1, true).translate(0, 0.5, 0);
  const shootAttr = shoot.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < shootAttr.count; i++) {
    positions.push(shootAttr.getX(i), shootAttr.getY(i), shootAttr.getZ(i));
    colours.push(0.6, 0.42, 0.28);
  }
  shoot.dispose();

  // One lobed leaf: base, three points a side, tip. Four triangles, folded a
  // little along the midrib so a flat blade still catches the light.
  const outline: Array<[number, number, number]> = [
    [0, 0, 0],
    [0.3, 0.3, 0.035],
    [0.24, 0.62, 0.05],
    [0, 1, 0],
    [-0.24, 0.62, 0.05],
    [-0.3, 0.3, 0.035],
  ];

  const leaves = 8;
  for (let i = 0; i < leaves; i++) {
    const h = (i + 0.5) / leaves;
    const yaw = hash(i * 3.7 + seed, i * 5.9, seed) * Math.PI * 2;
    // Tilt from upright (0) to nearly flat (1): a cluster hangs all ways.
    const tilt = 0.35 + hash(i * 7.1 - seed, i * 2.3 + seed, seed + 5) * 0.7;
    const size = 0.85 + hash(i * 4.3, i * 8.1 + seed, seed + 9) * 0.45;
    const tint = 0.78 + hash(i * 6.1 + seed, i * 3.9, 13) * 0.3;
    const out = 0.06 + hash(i * 5.3, i * 1.7 + seed, seed + 3) * 0.1;
    const oy = 0.16 + h * 0.8;
    const ox = Math.cos(yaw) * out;
    const oz = Math.sin(yaw) * out;
    const c = Math.cos(tilt);
    const s = Math.sin(tilt);
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const point = ([x, y, z]: [number, number, number]): [number, number, number] => {
      const yy = y * c - z * s;
      const zz = y * s + z * c;
      const lx = x * size;
      const ly = yy * size;
      const lz = zz * size;
      return [ox + lx * cy - lz * sy, oy + ly, oz + lx * sy + lz * cy];
    };
    const v = outline.map(point);
    for (let k = 1; k < v.length - 1; k++) {
      const a = v[0];
      const b = v[k];
      const d = v[k + 1];
      positions.push(a[0], a[1], a[2], b[0], b[1], b[2], d[0], d[1], d[2]);
      for (let q = 0; q < 3; q++) colours.push(tint, tint, tint);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * A tuft of leaves rather than a ball: a small dark core fills the mass, then
 * single-triangle blades grow out of it in mixed directions, each with its own
 * roll, length and width. The tree crown uses this leaf. The core stops the
 * light showing through the middle of the tuft.
 */
function leafClumpGeometry(seed: number, small = false, leafCount?: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colours: number[] = [];

  // Core: a crumpled octahedron, shaded from its centre so it reads as the
  // inside of the tuft; it fills the mass that a pure leaf spray left empty.
  const core = new THREE.OctahedronGeometry(0.76, 0);
  const coreAttr = core.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < coreAttr.count; i++) {
    const x = coreAttr.getX(i);
    const y = coreAttr.getY(i);
    const z = coreAttr.getZ(i);
    const k = 0.82 + hash(x * 7.1, z * 5.3, seed) * 0.3;
    const ky = 0.8 + hash(y * 3.7 + seed, x * 4.1 - seed) * 0.4;
    positions.push(x * k, y * ky, z * k);
    // The core sits in its own shade: the surface then reads as leaves over a
    // dark inside, not as a pale ball glimpsed between them.
    const tint = 0.64 + hash(x * 2.7 + seed, z * 6.1, 17) * 0.12;
    colours.push(tint, tint, tint);
  }
  const coreCount = coreAttr.count;
  core.dispose();

  const leaves = leafCount ?? (small ? 48 : 20);
  for (let i = 0; i < leaves; i++) {
    // A point on the core, then an unrelated direction: blending the two makes
    // some blades stand out and others lie across the mass, instead of every
    // tip pointing away from the centre like a flower head.
    const ua = hash(i * 3.17 + seed * 1.7, i * 7.31 - seed, seed);
    const ub = hash(i * 5.71 - seed, i * 2.93 + seed * 2.3, seed + 3);
    const uc = hash(i * 1.37 + seed, i * 4.19 + seed, seed + 7);
    const uy = ua * 2 - 1;
    const ur = Math.sqrt(Math.max(0, 1 - uy * uy));
    const uphi = ub * Math.PI * 2;
    const ax = ur * Math.cos(uphi);
    const ay = uy;
    const az = ur * Math.sin(uphi);

    const va = hash(i * 8.41 + seed * 1.3, i * 3.73 - seed, seed + 11);
    const vb = hash(i * 2.27 - seed, i * 6.13 + seed, seed + 13);
    const vy = va * 2 - 1;
    const vr = Math.sqrt(Math.max(0, 1 - vy * vy));
    const vphi = vb * Math.PI * 2;
    const vx = vr * Math.cos(vphi);
    const vz = vr * Math.sin(vphi);

    const mix = 0.3 + uc * 0.5;
    let dirX = ax * (1 - mix) + vx * mix;
    let dirY = ay * (1 - mix) + vy * mix;
    let dirZ = az * (1 - mix) + vz * mix;
    const dirLen = Math.hypot(dirX, dirY, dirZ) || 1;
    dirX /= dirLen;
    dirY /= dirLen;
    dirZ /= dirLen;

    // A free roll around the blade: crossing the blade with a reference axis
    // gives its side, and the bend then curves the tip to one side or the other.
    const refY = Math.abs(dirY) > 0.92 ? 0 : 1;
    const refX = refY === 0 ? 1 : 0;
    let sideX = -dirZ * refY;
    let sideY = dirZ * refX;
    let sideZ = dirX * refY - dirY * refX;
    const sideLen = Math.hypot(sideX, sideY, sideZ) || 1;
    sideX /= sideLen;
    sideY /= sideLen;
    sideZ /= sideLen;

    // The root sits just inside the core and the tip always clears it, so every
    // triangle spends its area on visible foliage.
    const root = (small ? 0.5 : 0.52) + uc * (small ? 0.1 : 0.18);
    const len = (small ? 0.14 : 0.26) + ua * (small ? 0.1 : 0.22);
    const width = (small ? 0.035 : 0.045) + ub * (small ? 0.03 : 0.055);
    const bend = (hash(i * 4.7 + seed, i * 9.1 - seed, seed + 17) - 0.5) * width * 0.9;
    const bx = dirX * root;
    const by = dirY * root;
    const bz = dirZ * root;
    const tx = bx + dirX * len + sideX * bend;
    const ty = by + dirY * len + sideY * bend;
    const tz = bz + dirZ * len + sideZ * bend;
    const mx = bx + dirX * len * 0.42;
    const my = by + dirY * len * 0.42;
    const mz = bz + dirZ * len * 0.42;
    const wx = mx + sideX * width;
    const wy = my + sideY * width;
    const wz = mz + sideZ * width;
    // One triangle per blade, two faces through the material: half the
    // triangles of a folded leaf, for a finer and denser tuft.
    positions.push(bx, by, bz, wx, wy, wz, tx, ty, tz);
    // Leaf-level tint: a tuft of identical greens reads plastic.
    const tint = 0.8 + hash(i * 9.7 + seed, i * 3.1 - seed, 13) * 0.18;
    for (let v = 0; v < 3; v++) colours.push(tint, tint, tint);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));
  geometry.computeVertexNormals();
  // Smooth normals on the core (the leaves keep their per-face normals).
  const normals = geometry.getAttribute('normal') as THREE.BufferAttribute;
  for (let i = 0; i < coreCount; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const len = Math.hypot(x, y, z) || 1;
    normals.setXYZ(i, x / len, y / len, z / len);
  }
  geometry.computeBoundingSphere();
  return geometry;
}

/** Append a tapered branch from `base` to `tip` to a merged crown. */
function mergeBranch(
  positions: number[],
  colours: number[],
  base: THREE.Vector3,
  tip: THREE.Vector3,
  colour: RGB,
): void {
  const direction = new THREE.Vector3().subVectors(tip, base);
  const length = direction.length() || 1;
  const branch = new THREE.CylinderGeometry(0.035, 0.075, 1, 4, 1, true);
  branch.scale(1, length, 1);
  branch.applyQuaternion(
    new THREE.Quaternion().setFromUnitVectors(
      new THREE.Vector3(0, 1, 0),
      direction.normalize(),
    ),
  );
  branch.translate((base.x + tip.x) / 2, (base.y + tip.y) / 2, (base.z + tip.z) / 2);
  const attribute = branch.getAttribute('position');
  for (let i = 0; i < attribute.count; i++) {
    positions.push(attribute.getX(i), attribute.getY(i), attribute.getZ(i));
    colours.push(colour[0], colour[1], colour[2]);
  }
  branch.dispose();
}

/** Append a scaled, turned and tinted leaf tuft to a merged crown. */
function mergeLeafTuft(
  positions: number[],
  colours: number[],
  tuft: THREE.BufferGeometry,
  x: number,
  y: number,
  z: number,
  scale: number,
  yaw: number,
  colour: RGB,
): void {
  const attribute = tuft.getAttribute('position');
  const tint = tuft.getAttribute('color');
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  for (let i = 0; i < attribute.count; i++) {
    const px = attribute.getX(i) * scale;
    const py = attribute.getY(i) * scale;
    const pz = attribute.getZ(i) * scale;
    positions.push(x + px * cos - pz * sin, y + py, z + px * sin + pz * cos);
    const k = tint ? tint.getX(i) : 1;
    colours.push(colour[0] * k, colour[1] * k, colour[2] * k);
  }
}

/**
 * Crown of a hedgerow tree: five woody branches fan out of the trunk top, each
 * ending in a tuft of small leaves, with one tuft on the leader. A broken
 * silhouette with the branches showing reads as a tree from below, where the
 * single faceted ball it replaces read as a dark polygon.
 */
function hedgeCrownGeometry(seed: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colours: number[] = [];
  const bark: RGB = [0.3, 0.21, 0.13];
  const leaf: RGB = [0.34, 0.52, 0.2];

  const tips: Array<{ x: number; y: number; z: number; scale: number }> = [];
  const branches = 5;
  for (let i = 0; i < branches; i++) {
    const yaw = (i / branches) * Math.PI * 2 + hash(i * 4.7 + seed, i * 2.3, seed + 5) * 0.8;
    const lean = 0.45 + hash(i * 3.1 - seed, i * 7.9, seed + 9) * 0.3;
    const len = 0.75 + hash(i * 5.3 + seed, i * 6.1, seed + 13) * 0.4;
    const base = new THREE.Vector3(0, -0.18, 0);
    const tip = new THREE.Vector3(
      Math.sin(lean) * Math.cos(yaw) * len,
      base.y + Math.cos(lean) * len,
      Math.sin(lean) * Math.sin(yaw) * len,
    );
    mergeBranch(positions, colours, base, tip, bark);
    // Two tufts per branch, one at the tip and a smaller one halfway out, so
    // the crown is full of leaves instead of five long fronds.
    tips.push({
      x: tip.x,
      y: tip.y,
      z: tip.z,
      scale: 0.36 + hash(i * 8.3, i * 1.9 + seed, seed + 17) * 0.12,
    });
    tips.push({
      x: base.x + (tip.x - base.x) * 0.55,
      y: base.y + (tip.y - base.y) * 0.55,
      z: base.z + (tip.z - base.z) * 0.55,
      scale: 0.24 + hash(i * 2.9 + seed, i * 7.1 + seed, seed + 23) * 0.08,
    });
  }
  tips.push({ x: 0, y: 0.72, z: 0, scale: 0.38 });
  tips.push({ x: 0, y: 0.4, z: 0, scale: 0.3 });

  for (let i = 0; i < tips.length; i++) {
    const tuft = leafClumpGeometry(seed * 7 + i * 3);
    mergeLeafTuft(
      positions,
      colours,
      tuft,
      tips[i].x,
      tips[i].y,
      tips[i].z,
      tips[i].scale,
      hash(i * 6.7 + seed, i * 9.3, seed + 19) * Math.PI * 2,
      leaf,
    );
    tuft.dispose();
  }

  return mergedCrownGeometry(positions, colours);
}

/** One baked-colour crown geometry: positions, colours, normals and bounds. */
function mergedCrownGeometry(positions: number[], colours: number[]): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Crown of a broadleaf tree: seven woody limbs fan out of the trunk top, each
 * carrying a leaf tuft at its tip and a smaller one halfway out, with a few
 * tufts closing the dome. The same tufts as the hedgerow crowns: the outline
 * is broken and the branches show between the leaves instead of one faceted
 * ball. Unit crown is about 3 m across and 2 m tall.
 */
function broadleafCrownGeometry(seed: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colours: number[] = [];
  const bark: RGB = [0.3, 0.21, 0.13];
  const leaves: RGB[] = [
    [0.3, 0.48, 0.18],
    [0.36, 0.55, 0.21],
    [0.26, 0.44, 0.17],
  ];
  const tips: Array<{ x: number; y: number; z: number; scale: number; leaf: number }> = [];
  const branches = 7;
  for (let i = 0; i < branches; i++) {
    const yaw = (i / branches) * Math.PI * 2 + hash(i * 4.7 + seed, i * 2.3, seed + 5) * 0.7;
    // Lower limbs reach out, upper ones rise: the crown is a dome, not a star.
    const lean = 0.5 + (i / branches) * 0.34 + hash(i * 3.1 - seed, i * 7.9, seed + 9) * 0.2;
    const len = 0.78 + hash(i * 5.3 + seed, i * 6.1, seed + 13) * 0.4;
    const base = new THREE.Vector3(0, -0.4, 0);
    const tip = new THREE.Vector3(
      Math.sin(lean) * Math.cos(yaw) * len,
      base.y + Math.cos(lean) * len,
      Math.sin(lean) * Math.sin(yaw) * len,
    );
    mergeBranch(positions, colours, base, tip, bark);
    tips.push({
      x: tip.x,
      y: tip.y,
      z: tip.z,
      scale: 0.36 + hash(i * 8.3, i * 1.9 + seed, seed + 17) * 0.14,
      leaf: i % 3,
    });
    tips.push({
      x: base.x + (tip.x - base.x) * 0.58,
      y: base.y + (tip.y - base.y) * 0.58,
      z: base.z + (tip.z - base.z) * 0.58,
      scale: 0.26 + hash(i * 2.9 + seed, i * 7.1 + seed, seed + 23) * 0.1,
      leaf: (i + 1) % 3,
    });
  }
  // The dome: tufts on the leader and around the middle fill the gaps.
  const dome: Array<[number, number, number, number]> = [
    [0, 0.72, 0, 0.48],
    [0.36, 0.4, 0.2, 0.42],
    [-0.38, 0.38, -0.16, 0.4],
    [0.08, 0.34, -0.4, 0.4],
    [-0.12, 0.3, 0.42, 0.38],
    [0.1, 0, -0.1, 0.44],
  ];
  for (let i = 0; i < dome.length; i++) {
    const [x, y, z, scale] = dome[i];
    tips.push({ x, y, z, scale, leaf: i % 3 });
  }
  for (let i = 0; i < tips.length; i++) {
    const t = tips[i];
    const tuft = leafClumpGeometry(seed * 5 + i * 3, false, 14);
    mergeLeafTuft(
      positions,
      colours,
      tuft,
      t.x,
      t.y,
      t.z,
      t.scale,
      hash(i * 6.7 + seed, i * 9.3, seed + 19) * Math.PI * 2,
      leaves[t.leaf],
    );
    tuft.dispose();
  }
  return mergedCrownGeometry(positions, colours);
}

/**
 * Crown of a conifer: a slender dark core cone wrapped in skirts of needle
 * tufts, each tier narrower than the one below and hanging a little over it.
 * The ragged skirts break the smooth outline the single cone used to give,
 * and it stands 2.6 units tall on a base about one unit wide.
 */
function coniferCrownGeometry(seed: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colours: number[] = [];
  const needle: RGB[] = [
    [0.17, 0.31, 0.16],
    [0.21, 0.37, 0.19],
    [0.14, 0.27, 0.15],
  ];
  // Core: a slender cone from the skirt line to the leader.
  const core = new THREE.ConeGeometry(0.55, 2.4, 7, 3).translate(0, 1.2, 0);
  const coreAttr = core.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < coreAttr.count; i++) {
    const x = coreAttr.getX(i);
    const y = coreAttr.getY(i);
    const z = coreAttr.getZ(i);
    const k = 0.86 + hash(x * 5.1 + seed, z * 4.3 + y, seed + 3) * 0.28;
    positions.push(x * k, y, z * k);
    const shade = 0.6 + (y / 2.4) * 0.25;
    colours.push(needle[0][0] * shade, needle[0][1] * shade, needle[0][2] * shade);
  }
  core.dispose();

  const tiers = 4;
  let n = 0;
  for (let t = 0; t < tiers; t++) {
    const f = t / (tiers - 1);
    const y = 0.3 + f * 1.85;
    const ring = 0.72 * (1 - f * 0.85);
    const count = Math.round(8 - f * 4);
    const scale = 0.3 * (1 - f * 0.35);
    for (let i = 0; i < count; i++) {
      const yaw =
        (i / count) * Math.PI * 2 + t * 0.7 + hash(i * 3.3 + seed, t * 5.1, seed + 7) * 0.5;
      const droop = 0.05 + hash(i * 2.1, t * 4.3 + seed, seed + 11) * 0.12;
      const tuft = leafClumpGeometry(seed * 3 + n * 5, false, 12);
      mergeLeafTuft(
        positions,
        colours,
        tuft,
        Math.cos(yaw) * ring,
        y - droop,
        Math.sin(yaw) * ring,
        scale,
        yaw + hash(n, seed, 13) * Math.PI * 2,
        needle[n % 3],
      );
      tuft.dispose();
      n++;
    }
  }
  // Leader tuft at the tip.
  const leader = leafClumpGeometry(seed * 11, false, 12);
  mergeLeafTuft(positions, colours, leader, 0, 2.38, 0, 0.2, seed, needle[1]);
  leader.dispose();
  return mergedCrownGeometry(positions, colours);
}

/**
 * Front wall of a house checked on the spot: the wall of real length that
 * stands nearest the lane. The nearest wall alone can be a short end wall on a
 * bend (the way to the garage); the longest wall alone can be the back of a
 * house whose garden is longer than its façade.
 */
/**
 * The short wall that steps forward at the end of the lane wall, when the
 * footprint has one: the garage door stands on it.
 */
function frontWingOf(
  ring: WorldPoint[],
  door: { wall: number; length: number },
): number {
  if (ring.length < 5) return -1;
  const i = (door.wall + 2) % ring.length;
  const p = ring[i];
  const q = ring[(i + 1) % ring.length];
  const len = Math.hypot(q.x - p.x, q.z - p.z);
  const a = ring[door.wall];
  const b = ring[(door.wall + 1) % ring.length];
  if (len < 3.2 || len > 5.5) return -1;
  const dot = ((q.x - p.x) * (b.x - a.x) + (q.z - p.z) * (b.z - a.z)) / (len * door.length);
  return Math.abs(dot) > 0.9 ? i : -1;
}

function realDoorOf(
  ring: WorldPoint[],
  roads: RoadIndex | null,
): { wall: number; center: number; length: number } | null {
  const lengths = ring.map((p, i) => {
    const q = ring[(i + 1) % ring.length];
    return Math.hypot(q.x - p.x, q.z - p.z);
  });
  let wall = -1;
  let best = Infinity;
  for (const min of [10, 6]) {
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] < min) continue;
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const hit = roads?.nearest((p.x + q.x) / 2, (p.z + q.z) / 2);
      if (hit && hit.dist < 25 && hit.dist < best) {
        best = hit.dist;
        wall = i;
      }
    }
    if (wall >= 0) break;
  }
  if (wall < 0) return doorOf(ring, roads);
  return { wall, center: lengths[wall] / 2, length: lengths[wall] };
}

/**
 * Wall that carries the door: the one facing the nearest lane, so the entrance
 * is seen from the road instead of facing the back garden; the longest wall
 * when the footprint stands far from any lane.
 */
function doorOf(
  ring: WorldPoint[],
  roads: RoadIndex | null,
): { wall: number; center: number; length: number } | null {
  const lengths = ring.map((p, i) => {
    const q = ring[(i + 1) % ring.length];
    return Math.hypot(q.x - p.x, q.z - p.z);
  });

  let longest = -1;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] >= 2.8 && (longest < 0 || lengths[i] > lengths[longest])) longest = i;
  }
  if (longest < 0) return null;

  let wall = longest;
  if (roads) {
    let best = Infinity;
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i] < 2.8) continue;
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const hit = roads.nearest((p.x + q.x) / 2, (p.z + q.z) / 2);
      const dist = hit ? hit.dist : Infinity;
      if (dist < best) {
        best = dist;
        wall = i;
      }
    }
  }

  return { wall, center: lengths[wall] / 2, length: lengths[wall] };
}

/** Length of a roof ridge, for picking the one that carries the chimney. */
function ridgeLength(ridge: RoofRidge): number {
  return Math.hypot(ridge.m1.x - ridge.m0.x, ridge.m1.z - ridge.m0.z);
}

/** OSM rings have no guaranteed winding; walls need counter-clockwise order. */
function ensureCCW(ring: WorldPoint[]): WorldPoint[] {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    area += a.x * b.z - b.x * a.z;
  }
  return area >= 0 ? ring : [...ring].reverse();
}


/** True when a point lies inside a ring of world points (even-odd rule). */
function pointInRing(ring: WorldPoint[], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (a.z > z !== b.z > z && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

/** Distance from a point to the nearest edge of a ring. */
function ringDistance(ring: WorldPoint[], x: number, z: number): number {
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const vx = b.x - a.x;
    const vz = b.z - a.z;
    const len2 = vx * vx + vz * vz || 1;
    const t = Math.max(0, Math.min(1, ((x - a.x) * vx + (z - a.z) * vz) / len2));
    best = Math.min(best, Math.hypot(x - a.x - vx * t, z - a.z - vz * t));
  }
  return best;
}

interface BuiltSite {
  /** The real walls of the house, in world metres. */
  ring: WorldPoint[];
  /** Plan point (metres east and north from the site origin) to world. */
  at(p: [number, number]): WorldPoint;
  /** Height of the raised ground over the terrain at a world point. */
  lift(x: number, z: number): number;
}

/**
 * Build a site plan in world metres. The ground of the property climbs from
 * the lane over `ramp` metres and stands `lift` metres above it; the far side
 * of the lane stays flat, and the raised ground blends into the field around
 * the pad over `skirt` metres.
 */
function buildRealSite(site: RealSite, proj: LocalProjection, roads: RoadIndex): BuiltSite {
  const [lat0, lon0] = site.origin;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const at = (p: [number, number]): WorldPoint =>
    proj.toWorld(lon0 + p[0] / kx, lat0 + p[1] / 110540);
  const ring = site.footprint.map(at);
  const pad = site.pad.map(at);
  let cx = 0;
  let cz = 0;
  for (const p of ring) {
    cx += p.x;
    cz += p.z;
  }
  cx /= ring.length;
  cz /= ring.length;
  const lift = (x: number, z: number): number => {
    const hit = roads.nearest(x, z);
    if (!hit) return 0;
    // Only the property side of the lane is raised: the far side stays flat.
    if ((x - hit.x) * (cx - hit.x) + (z - hit.z) * (cz - hit.z) <= 0) return 0;
    const inland = hit.dist - hit.half - ROAD_EDGE;
    if (inland <= 0) return 0;
    const climb = Math.min(1, inland / site.ramp);
    const out = pointInRing(pad, x, z) ? 0 : ringDistance(pad, x, z);
    if (out >= site.skirt) return 0;
    return site.lift * climb * (1 - out / site.skirt);
  };
  return { ring, at, lift };
}
