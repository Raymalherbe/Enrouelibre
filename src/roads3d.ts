// Road ribbons that follow the real road geometry and the real terrain.
// Each edge is resampled every few metres and draped on the DEM.

import * as THREE from 'three';
import { HeightField } from './height';
import { RoadGraph, GraphEdge } from './graph';
import { resamplePolyline } from './polyline';

/**
 * Height of the road ribbon above the terrain. The terrain mesh is built from
 * the DEM as-is and the ribbon is lifted to stop it z-fighting; the bike has to
 * stand on this surface, not on the raw DEM, or its wheels sink into the road.
 */
export const ROAD_LIFT = 0.22;

const PAVED = new Set([
  'motorway',
  'trunk',
  'primary',
  'secondary',
  'tertiary',
  'residential',
  'unclassified',
  'living_street',
  'service',
  'road',
  'cycleway',
  'primary_link',
  'secondary_link',
  'tertiary_link',
  'trunk_link',
]);

export class RoadLayer {
  readonly group = new THREE.Group();
  private geometry: THREE.BufferGeometry | null = null;
  private material: THREE.MeshStandardMaterial;
  private mesh: THREE.Mesh | null = null;

  constructor() {
    this.group.name = 'roads';
    this.material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.93,
      metalness: 0.02,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
  }

  /**
   * Build the road ribbons and junction discs.
   *
   * `breathe` is awaited every few hundred edges: rebuilding a region in one
   * go froze the image while the rider kept pedalling.
   */
  async build(
    graph: RoadGraph,
    hf: HeightField,
    breathe?: () => Promise<void>,
  ): Promise<void> {
    this.dispose();
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];

    let drawn = 0;
    for (const edge of graph.edges) {
      this.addEdge(edge, hf, positions, colors, indices);
      if (breathe && ++drawn % 80 === 0) await breathe();
    }
    if (breathe) await breathe();
    // Junction discs make intersections read as real crossings.
    for (const node of graph.nodes) {
      if (node.edges.length < 3) continue;
      const h = hf.at(node.x, node.z);
      if (h === null) continue;
      let radius = 0;
      for (const id of node.edges) radius = Math.max(radius, graph.edges[id].width * 0.62);
      radius = Math.max(radius, 2.4);
      this.addDisc(node.x, node.z, h + ROAD_LIFT - 0.02, radius, positions, colors, indices);
    }

    if (positions.length === 0) return;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();

    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.name = 'road-network';
    mesh.receiveShadow = true;
    this.group.add(mesh);
    this.geometry = geometry;
    this.mesh = mesh;
  }

  private addEdge(
    edge: GraphEdge,
    hf: HeightField,
    positions: number[],
    colors: number[],
    indices: number[],
  ): void {
    const pts = resamplePolyline(edge.pts, 3);
    if (pts.length < 2) return;

    const paved = PAVED.has(edge.highway);
    const tone = paved
      ? 0.2 + ((edge.wayId * 37) % 7) * 0.006
      : 0.34 + ((edge.wayId * 53) % 5) * 0.01;
    const r = paved ? tone : tone + 0.06;
    const g = paved ? tone : tone - 0.02;
    const b = paved ? tone * 1.06 : tone - 0.08;

    const base = positions.length / 3;
    const half = edge.width / 2;

    for (let i = 0; i < pts.length; i++) {
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      let tx = next.x - prev.x;
      let tz = next.z - prev.z;
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl;
      tz /= tl;
      const nx = -tz;
      const nz = tx;

      const hL = hf.at(pts[i].x + nx * half, pts[i].z + nz * half);
      const hR = hf.at(pts[i].x - nx * half, pts[i].z - nz * half);
      const hC = hf.at(pts[i].x, pts[i].z);
      if (hL === null || hR === null || hC === null) continue;

      positions.push(pts[i].x + nx * half, hL + ROAD_LIFT, pts[i].z + nz * half);
      colors.push(r, g, b);
      positions.push(pts[i].x - nx * half, hR + ROAD_LIFT, pts[i].z - nz * half);
      colors.push(r * 0.97, g * 0.97, b * 0.97);

      if (i > 0) {
        const a = base + (i - 1) * 2;
        indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    }
  }

  private addDisc(
    x: number,
    z: number,
    y: number,
    radius: number,
    positions: number[],
    colors: number[],
    indices: number[],
  ): void {
    const base = positions.length / 3;
    const segments = 14;
    positions.push(x, y, z);
    colors.push(0.2, 0.2, 0.22);
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      positions.push(x + Math.cos(a) * radius, y, z + Math.sin(a) * radius);
      colors.push(0.2, 0.2, 0.22);
    }
    for (let i = 1; i <= segments; i++) {
      indices.push(base, base + i, base + i + 1);
    }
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
