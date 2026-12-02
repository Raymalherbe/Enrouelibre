// Visible bridge structures: a concrete deck under the road ribbon and two
// parapets, built from the OSM `bridge=yes` ways.
//
// The deck heights come from `decks.ts`; this layer only draws them. Geometry is
// non-indexed and double sided: a winding mistake can make a face invisible, not
// make a hole in the bridge.

import * as THREE from 'three';
import { BridgeDeck, deckFor, DECK_SIDE } from './decks';
import { GraphEdge, RoadGraph } from './graph';
import { HeightField } from './height';

/** Deck slab top, below the road ribbon (which sits at deck + 0.22). */
const DECK_TOP = 0.16;
const DECK_THICKNESS = 0.85;
const PARAPET_HEIGHT = 1.05;
const PARAPET_THICKNESS = 0.3;

type RGB = [number, number, number];

const CONCRETE: RGB = [0.64, 0.63, 0.6];
const CONCRETE_SIDE: RGB = [0.5, 0.5, 0.48];
const CONCRETE_UNDER: RGB = [0.3, 0.3, 0.29];
const PARAPET: RGB = [0.74, 0.73, 0.7];

interface Point3 {
  x: number;
  y: number;
  z: number;
}

function tangentAt(pts: { x: number; z: number }[], i: number): { x: number; z: number } {
  const prev = pts[Math.max(0, i - 1)];
  const next = pts[Math.min(pts.length - 1, i + 1)];
  let tx = next.x - prev.x;
  let tz = next.z - prev.z;
  const len = Math.hypot(tx, tz) || 1;
  tx /= len;
  tz /= len;
  return { x: tx, z: tz };
}

export class BridgeLayer {
  readonly group = new THREE.Group();
  private mesh: THREE.Mesh | null = null;
  private geometry: THREE.BufferGeometry | null = null;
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
   * Build every bridge of the loaded graph and return the decks, so the height
   * field can make the roads and the rider follow them.
   */
  build(graph: RoadGraph, hf: HeightField): BridgeDeck[] {
    this.dispose();
    const positions: number[] = [];
    const colors: number[] = [];
    const decks: BridgeDeck[] = [];

    for (const edge of graph.edges) {
      if (!edge.bridge) continue;
      const deck = deckFor(edge, (x, z) => hf.groundAt(x, z), DECK_SIDE);
      if (!deck) continue;
      decks.push(deck);
      this.addDeck(edge, deck, positions, colors);
    }

    if (positions.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      const mesh = new THREE.Mesh(geometry, this.material);
      mesh.name = 'bridge-decks';
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      this.group.add(mesh);
      this.mesh = mesh;
      this.geometry = geometry;
    }

    return decks;
  }

  private addDeck(
    edge: GraphEdge,
    deck: BridgeDeck,
    positions: number[],
    colors: number[],
  ): void {
    const pts = deck.pts;
    const half = deck.halfWidth;
    const topAt = (i: number) =>
      deck.y0 + (deck.y1 - deck.y0) * (deck.cum[i] / deck.length) + DECK_TOP;

    // Lateral offset (+ = left of travel) at a sample.
    const at = (i: number, off: number, y: number): Point3 => {
      const t = tangentAt(pts, i);
      return { x: pts[i].x - t.z * off, y, z: pts[i].z + t.x * off };
    };

    for (let i = 0; i < pts.length - 1; i++) {
      const j = i + 1;
      const topI = topAt(i);
      const topJ = topAt(j);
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

    void edge;
  }

  dispose(): void {
    if (this.mesh) {
      this.group.remove(this.mesh);
      this.mesh = null;
    }
    this.geometry?.dispose();
    this.geometry = null;
  }

  destroy(): void {
    this.dispose();
    this.material.dispose();
  }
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
