// Visible bridge structures: a concrete deck under the road ribbon, two
// parapets and the supports (abutments and piers) that carry the span.
//
// The deck heights come from `decks.ts`; this layer only draws them. Geometry is
// non-indexed and double sided: a winding mistake can make a face invisible, not
// make a hole in the bridge.

import * as THREE from 'three';
import { BridgeDeck, bridgeWorks, deckSampleAt, DECK_SIDE, RoadRamp } from './decks';
import { GraphEdge, RoadGraph } from './graph';
import { HeightField } from './height';
import { tangentAt } from './polyline';
import { UnderWorld } from './under';

/** Deck slab top, below the road ribbon (which sits at deck + 0.22). */
const DECK_TOP = 0.16;
const DECK_THICKNESS = 0.85;
const PARAPET_HEIGHT = 1.05;
const PARAPET_THICKNESS = 0.3;
/** A pier every this many metres, when the deck is high enough to see one. */
const PIER_SPACING = 24;
/** No pier closer than this to an abutment. */
const PIER_END_CLEARANCE = 10;
/** A deck closer than this to the ground gets no pier: it is a culvert. */
const PIER_MIN_HEIGHT = 3;

export type RGB = [number, number, number];

const CONCRETE: RGB = [0.42, 0.41, 0.39];
const CONCRETE_SIDE: RGB = [0.3, 0.3, 0.29];
const CONCRETE_UNDER: RGB = [0.18, 0.18, 0.17];
const PARAPET: RGB = [0.45, 0.44, 0.42];
const PIER: RGB = [0.34, 0.33, 0.32];

interface Point3 {
  x: number;
  y: number;
  z: number;
}

export class BridgeLayer {
  readonly group = new THREE.Group();
  private meshes: THREE.Mesh[] = [];
  private geometries: THREE.BufferGeometry[] = [];
  private material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.94,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });

  constructor() {
    this.group.name = 'bridges';
  }

  /**
   * Build every bridge of the loaded graph and return the decks and the ramps,
   * so the height field can make the roads, the terrain and the rider follow
   * them.
   */
  build(
    graph: RoadGraph,
    hf: HeightField,
    under?: UnderWorld,
  ): { decks: BridgeDeck[]; ramps: RoadRamp[] } {
    this.dispose();
    return this.appendEdges(graph.edges, graph, hf, under, 'bridge-decks');
  }

  /** Draw the bridges of a new tile without touching the earlier ones. */
  append(
    graph: RoadGraph,
    hf: HeightField,
    edges: GraphEdge[],
    under?: UnderWorld,
  ): { decks: BridgeDeck[]; ramps: RoadRamp[] } {
    return this.appendEdges(edges, graph, hf, under, 'bridge-decks-extension');
  }

  private appendEdges(
    edges: GraphEdge[],
    graph: RoadGraph,
    hf: HeightField,
    under: UnderWorld | undefined,
    name: string,
  ): { decks: BridgeDeck[]; ramps: RoadRamp[] } {
    const positions: number[] = [];
    const colors: number[] = [];
    const decks: BridgeDeck[] = [];
    const ramps: RoadRamp[] = [];
    const nothing = (): null => null;

    for (const edge of edges) {
      if (!edge.bridge) continue;
      const requiredAt = under?.forBridge(edge) ?? nothing;
      const works = bridgeWorks(
        edge,
        graph,
        (x, z) => hf.groundAt(x, z),
        requiredAt,
      );
      if (!works) continue;
      decks.push(works.deck);
      ramps.push(...works.ramps);
      this.addDeck(works.deck, hf, positions, colors);
    }

    if (positions.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      const mesh = new THREE.Mesh(geometry, this.material);
      mesh.name = name;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      this.group.add(mesh);
      this.meshes.push(mesh);
      this.geometries.push(geometry);
    }

    return { decks, ramps };
  }

  private addDeck(
    deck: BridgeDeck,
    hf: HeightField,
    positions: number[],
    colors: number[],
  ): void {
    const pts = deck.pts;
    const half = deck.halfWidth;

    // Lateral offset (+ = left of travel) at a sample.
    const at = (i: number, off: number, y: number): Point3 => {
      const t = tangentAt(pts, i);
      return { x: pts[i].x - t.z * off, y, z: pts[i].z + t.x * off };
    };

    for (let i = 0; i < pts.length - 1; i++) {
      const j = i + 1;
      const topI = deck.ys[i] + DECK_TOP;
      const topJ = deck.ys[j] + DECK_TOP;
      const botI = topI - DECK_THICKNESS;
      const botJ = topJ - DECK_THICKNESS;

      const lTopI = at(i, half, topI);
      const lTopJ = at(j, half, topJ);
      const rTopI = at(i, -half, topI);
      const rTopJ = at(j, -half, topJ);
      const lBotI = at(i, half, botI);
      const lBotJ = at(j, half, botJ);
      const rBotI = at(i, -half, botI);
      const rBotJ = at(j, -half, botJ);

      // Slab: top, bottom and both sides.
      quad(positions, colors, lTopI, lTopJ, rTopJ, rTopI, CONCRETE);
      quad(positions, colors, lBotI, rBotI, rBotJ, lBotJ, CONCRETE_UNDER);
      quad(positions, colors, lTopI, lBotI, lBotJ, lTopJ, CONCRETE_SIDE);
      quad(positions, colors, rTopI, rTopJ, rBotJ, rBotI, CONCRETE_SIDE);

      // Parapets: a thin wall on each kerb, from the deck top upwards.
      for (const side of [1, -1] as const) {
        const inner = half - PARAPET_THICKNESS;
        const outer = half;
        const iTopI = at(i, side * inner, topI);
        const iTopJ = at(j, side * inner, topJ);
        const oTopI = at(i, side * outer, topI);
        const oTopJ = at(j, side * outer, topJ);
        const iUpI = { ...iTopI, y: topI + PARAPET_HEIGHT };
        const iUpJ = { ...iTopJ, y: topJ + PARAPET_HEIGHT };
        const oUpI = { ...oTopI, y: topI + PARAPET_HEIGHT };
        const oUpJ = { ...oTopJ, y: topJ + PARAPET_HEIGHT };

        quad(positions, colors, iTopI, iTopJ, iUpJ, iUpI, PARAPET);
        quad(positions, colors, oTopI, oUpI, oUpJ, oTopJ, PARAPET);
        quad(positions, colors, iUpI, iUpJ, oUpJ, oUpI, PARAPET);
      }
    }

    this.addSupports(deck, hf, positions, colors);
  }

  /**
   * Abutments at both ends and piers under the long spans. Without them a deck
   * floats over the valley; the piers stand on the real ground (the DEM under
   * the bridge), never on the deck.
   */
  private addSupports(
    deck: BridgeDeck,
    hf: HeightField,
    positions: number[],
    colors: number[],
  ): void {
    const half = deck.halfWidth;
    const abutment = (s: number): void => {
      const p = deckSampleAt(deck, s);
      const top = p.y - DECK_THICKNESS + 0.08;
      const ground = hf.groundAt(p.x, p.z);
      if (ground === null || top <= ground + 0.15) return;
      addBox(
        positions,
        colors,
        p.x,
        p.z,
        p.tx,
        p.tz,
        2.4,
        Math.max(1.5, half * 2 - 0.2),
        ground - 0.8,
        top,
        CONCRETE_SIDE,
      );
    };
    abutment(0.8);
    abutment(deck.length - 0.8);

    let index = 0;
    for (let s = PIER_SPACING * 0.6; s < deck.length - PIER_END_CLEARANCE; s += PIER_SPACING) {
      if (index++ > 8) break;
      if (s < PIER_END_CLEARANCE) continue;
      const p = deckSampleAt(deck, s);
      const top = p.y - DECK_THICKNESS + 0.02;
      const ground = hf.groundAt(p.x, p.z);
      if (ground === null || top - ground < PIER_MIN_HEIGHT) continue;
      addBox(
        positions,
        colors,
        p.x,
        p.z,
        p.tx,
        p.tz,
        1.6,
        Math.max(1.2, Math.min(2.8, half * 2 - 1.4)),
        ground - 0.6,
        top,
        PIER,
      );
    }
  }

  dispose(): void {
    for (const mesh of this.meshes) this.group.remove(mesh);
    for (const geometry of this.geometries) geometry.dispose();
    this.meshes = [];
    this.geometries = [];
  }

  destroy(): void {
    this.dispose();
    this.material.dispose();
  }
}

/** An upright box: `along` follows the deck tangent, `across` is normal to it. */
export function addBox(
  positions: number[],
  colors: number[],
  cx: number,
  cz: number,
  tx: number,
  tz: number,
  along: number,
  across: number,
  yBot: number,
  yTop: number,
  color: RGB,
): void {
  const nx = -tz;
  const nz = tx;
  const ha = along / 2;
  const hc = across / 2;
  const corner = (a: number, c: number, y: number): Point3 => ({
    x: cx + tx * a + nx * c,
    y,
    z: cz + tz * a + nz * c,
  });
  const aTop = corner(-ha, -hc, yTop);
  const bTop = corner(ha, -hc, yTop);
  const cTop = corner(ha, hc, yTop);
  const dTop = corner(-ha, hc, yTop);
  const aBot = { ...aTop, y: yBot };
  const bBot = { ...bTop, y: yBot };
  const cBot = { ...cTop, y: yBot };
  const dBot = { ...dTop, y: yBot };

  quad(positions, colors, aTop, bTop, cTop, dTop, color);
  quad(positions, colors, aBot, dBot, cBot, bBot, CONCRETE_UNDER);
  quad(positions, colors, aTop, dTop, dBot, aBot, color);
  quad(positions, colors, bTop, bBot, cBot, cTop, color);
  quad(positions, colors, cTop, cBot, dBot, dTop, color);
  quad(positions, colors, dTop, dBot, aBot, aTop, color);
}

/** Two triangles, no index: `computeVertexNormals` then gives crisp faces. */
function quad(
  positions: number[],
  colors: number[],
  a: Point3,
  b: Point3,
  c: Point3,
  d: Point3,
  color: RGB,
): void {
  tri(positions, colors, a, b, c, color);
  tri(positions, colors, a, c, d, color);
}

function tri(
  positions: number[],
  colors: number[],
  a: Point3,
  b: Point3,
  c: Point3,
  color: RGB,
): void {
  for (const p of [a, b, c]) {
    positions.push(p.x, p.y, p.z);
    colors.push(color[0], color[1], color[2]);
  }
}
