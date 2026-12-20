// Visible tunnel works: the bore (inner walls, ceiling and a walkway floor),
// and a stone portal frame at each end that opens to the sky. The floor levels
// come from `tunnels.ts`; this layer only draws them. Geometry is non-indexed
// and double sided: a winding mistake can make a face invisible, not make a
// hole in the tunnel.

import * as THREE from 'three';
import { addBox, RGB } from './bridges';
import { GraphEdge, RoadGraph } from './graph';
import { HeightField } from './height';
import {
  TUNNEL_HEIGHT,
  TUNNEL_WALL,
  TunnelSpan,
  tunnelPortals,
  tunnelSpanFor,
} from './tunnels';

const WALL_IN: RGB = [0.33, 0.32, 0.3];
const CEILING: RGB = [0.19, 0.19, 0.18];
const WALKWAY: RGB = [0.25, 0.25, 0.24];
const PORTAL: RGB = [0.48, 0.46, 0.42];
const PORTAL_TOP: RGB = [0.56, 0.54, 0.5];

/** Height of the portal frame above the opening, in metres. */
const LINTEL = 1.5;
/** Width of each portal pier outside the opening. */
const PIER = 1.3;
/** Depth of the portal frame along the road. */
const FRAME_DEPTH = 0.9;

interface Point3 {
  x: number;
  y: number;
  z: number;
}

interface FrameSample {
  x: number;
  z: number;
  y: number;
  tx: number;
  tz: number;
}

/** Position, floor level and unit tangent at arc length `s` of a bore. */
function spanSampleAt(span: TunnelSpan, s: number): FrameSample {
  const target = Math.max(0, Math.min(span.length, s));
  let i = 0;
  while (i < span.pts.length - 2 && span.cum[i + 1] < target) i++;
  const a = span.pts[i];
  const b = span.pts[i + 1];
  const arc = span.cum[i + 1] - span.cum[i];
  const t = arc > 1e-6 ? (target - span.cum[i]) / arc : 0;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz) || 1;
  return {
    x: a.x + dx * t,
    z: a.z + dz * t,
    y: span.ys[i] + (span.ys[i + 1] - span.ys[i]) * t,
    tx: dx / len,
    tz: dz / len,
  };
}

export class TunnelLayer {
  readonly group = new THREE.Group();
  private meshes: THREE.Mesh[] = [];
  private geometries: THREE.BufferGeometry[] = [];
  private material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.95,
    metalness: 0,
    side: THREE.DoubleSide,
  });

  constructor() {
    this.group.name = 'tunnels';
  }

  /** Build every tunnel of the loaded graph and return their bores. */
  build(graph: RoadGraph, hf: HeightField): { spans: TunnelSpan[] } {
    this.dispose();
    return this.appendEdges(graph.edges, graph, hf, 'tunnel-bores');
  }

  /** Draw the tunnels of a new tile without touching the earlier ones. */
  append(graph: RoadGraph, hf: HeightField, edges: GraphEdge[]): { spans: TunnelSpan[] } {
    return this.appendEdges(edges, graph, hf, 'tunnel-extension');
  }

  private appendEdges(
    edges: GraphEdge[],
    graph: RoadGraph,
    hf: HeightField,
    name: string,
  ): { spans: TunnelSpan[] } {
    const positions: number[] = [];
    const colors: number[] = [];
    const spans: TunnelSpan[] = [];

    for (const edge of edges) {
      if (!edge.tunnel) continue;
      const ends = tunnelPortals(graph, edge);
      const span = tunnelSpanFor(
        edge,
        (x, z) => hf.groundAt(x, z),
        ends.a,
        ends.b,
      );
      if (!span) continue;
      spans.push(span);
      this.addBore(span, positions, colors);
      if (span.portalA) addPortal(span, 0, positions, colors);
      if (span.portalB) addPortal(span, span.length, positions, colors);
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

    return { spans };
  }

  /** Inner walls, ceiling and walkway of a bore: the rider rides inside. */
  private addBore(span: TunnelSpan, positions: number[], colors: number[]): void {
    const pts = span.pts;
    const half = span.halfWidth;
    const station = (i: number, off: number, y: number): Point3 => {
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      let tx = next.x - prev.x;
      let tz = next.z - prev.z;
      const len = Math.hypot(tx, tz) || 1;
      tx /= len;
      tz /= len;
      // + = left of travel.
      return { x: pts[i].x - tz * off, y, z: pts[i].z + tx * off };
    };

    for (let i = 0; i < pts.length - 1; i++) {
      const j = i + 1;
      const floorI = span.ys[i] + 0.06;
      const floorJ = span.ys[j] + 0.06;
      const topI = span.ys[i] + TUNNEL_HEIGHT;
      const topJ = span.ys[j] + TUNNEL_HEIGHT;

      const lFloorI = station(i, half, floorI);
      const lFloorJ = station(j, half, floorJ);
      const lTopI = station(i, half, topI);
      const lTopJ = station(j, half, topJ);
      const rFloorI = station(i, -half, floorI);
      const rFloorJ = station(j, -half, floorJ);
      const rTopI = station(i, -half, topI);
      const rTopJ = station(j, -half, topJ);

      quad(positions, colors, lFloorI, lFloorJ, lTopJ, lTopI, WALL_IN);
      quad(positions, colors, rFloorI, rTopI, rTopJ, rFloorJ, WALL_IN);
      quad(positions, colors, lTopI, lTopJ, rTopJ, rTopI, CEILING);
      quad(positions, colors, lFloorI, rFloorI, rFloorJ, lFloorJ, WALKWAY);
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

/**
 * Stone frame at a portal: two piers and a lintel leave the opening free, so
 * the dark bore is seen through it, and a coping caps the whole.
 */
function addPortal(span: TunnelSpan, s: number, positions: number[], colors: number[]): void {
  const p = spanSampleAt(span, s);
  const nx = -p.tz;
  const nz = p.tx;
  const top = p.y + TUNNEL_HEIGHT + LINTEL;
  const pierAt = span.halfWidth + PIER / 2;

  for (const side of [1, -1] as const) {
    const cx = p.x + nx * side * pierAt;
    const cz = p.z + nz * side * pierAt;
    addBox(
      positions,
      colors,
      cx,
      cz,
      p.tx,
      p.tz,
      FRAME_DEPTH,
      PIER,
      p.y - 0.8,
      top,
      PORTAL,
    );
  }
  // Lintel over the opening, between the two piers.
  addBox(
    positions,
    colors,
    p.x,
    p.z,
    p.tx,
    p.tz,
    FRAME_DEPTH,
    2 * span.halfWidth,
    p.y + TUNNEL_HEIGHT,
    top,
    PORTAL,
  );
  // Coping: a wider cap over the whole frame and the bore wall.
  const outer = span.halfWidth + PIER + TUNNEL_WALL;
  addBox(
    positions,
    colors,
    p.x,
    p.z,
    p.tx,
    p.tz,
    FRAME_DEPTH + 0.5,
    2 * outer + 0.4,
    top,
    top + 0.3,
    PORTAL_TOP,
  );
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
