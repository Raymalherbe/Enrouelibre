// Road ribbons that follow the real road geometry and the real terrain.
// Each edge is resampled every few metres and draped on the DEM.

import * as THREE from 'three';
import { HeightField, RoadShelf } from './height';
import { ROAD_EDGE, RoadGraph, GraphEdge, GraphNode } from './graph';
import { bearingXZ, WorldPoint } from './geo';
import type { GroundPhotoView } from './groundphoto';
import { GpxElevation } from './gpxelev';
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

/** One photo layer draped on the blacktop: texture, world origin and span. */
interface RoadPhotoSlot {
  map: { value: THREE.Texture };
  on: { value: number };
  min: { value: THREE.Vector2 };
  span: { value: number };
  gain: { value: number };
  /** Width of one texel in texture units (1 / texture side). */
  texel: { value: number };
}

export class RoadLayer {
  readonly group = new THREE.Group();
  private geometries: THREE.BufferGeometry[] = [];
  private material: THREE.MeshStandardMaterial;
  private meshes: THREE.Mesh[] = [];
  /** Placeholder bound while no ground photo is loaded. */
  private photoDummy = (() => {
    const texture = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    texture.needsUpdate = true;
    return texture;
  })();
  /** The same aerial photo layers as the terrain, so the lane shows the real road. */
  private photo: { close: RoadPhotoSlot; sharp: RoadPhotoSlot; near: RoadPhotoSlot; mid: RoadPhotoSlot } = {
    close: this.slot(0.97),
    sharp: this.slot(0.97),
    near: this.slot(0.95),
    mid: this.slot(0.96),
  };

  private slot(gain: number): RoadPhotoSlot {
    return {
      map: { value: this.photoDummy },
      on: { value: 0 },
      min: { value: new THREE.Vector2(0, 0) },
      span: { value: 1 },
      gain: { value: gain },
      texel: { value: 1 / 1024 },
    };
  }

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
    // The blacktop carries the same draped photo as the ground around it:
    // the real surface, its markings and its edges come from the orthophoto
    // instead of a flat grey ribbon. Where no photo is loaded the vertex
    // coloured asphalt stays.
    this.material.onBeforeCompile = (shader) => {
      const layers: Array<[string, RoadPhotoSlot]> = [
        ['Close', this.photo.close],
        ['Sharp', this.photo.sharp],
        ['Near', this.photo.near],
        ['Mid', this.photo.mid],
      ];
      for (const [name, slot] of layers) {
        shader.uniforms[`uRoad${name}Map`] = slot.map;
        shader.uniforms[`uRoad${name}On`] = slot.on;
        shader.uniforms[`uRoad${name}Min`] = slot.min;
        shader.uniforms[`uRoad${name}Span`] = slot.span;
        shader.uniforms[`uRoad${name}Gain`] = slot.gain;
      }
      shader.uniforms.uRoadCloseTexel = this.photo.close.texel;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vRoadWorld;')
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n  vRoadWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\n' +
            'uniform sampler2D uRoadCloseMap;\n' +
            'uniform float uRoadCloseOn;\n' +
            'uniform vec2 uRoadCloseMin;\n' +
            'uniform float uRoadCloseSpan;\n' +
            'uniform float uRoadCloseGain;\n' +
            'uniform float uRoadCloseTexel;\n' +
            'uniform sampler2D uRoadSharpMap;\n' +
            'uniform float uRoadSharpOn;\n' +
            'uniform vec2 uRoadSharpMin;\n' +
            'uniform float uRoadSharpSpan;\n' +
            'uniform float uRoadSharpGain;\n' +
            'uniform sampler2D uRoadNearMap;\n' +
            'uniform float uRoadNearOn;\n' +
            'uniform vec2 uRoadNearMin;\n' +
            'uniform float uRoadNearSpan;\n' +
            'uniform float uRoadNearGain;\n' +
            'uniform sampler2D uRoadMidMap;\n' +
            'uniform float uRoadMidOn;\n' +
            'uniform vec2 uRoadMidMin;\n' +
            'uniform float uRoadMidSpan;\n' +
            'uniform float uRoadMidGain;\n' +
            'varying vec3 vRoadWorld;',
        )
        .replace(
          '#include <color_fragment>',
          '#include <color_fragment>\n' +
            '  if (uRoadMidOn > 0.001) {\n' +
            '    float roadU = (vRoadWorld.x - uRoadMidMin.x) / uRoadMidSpan;\n' +
            '    float roadV = (uRoadMidMin.y + uRoadMidSpan - vRoadWorld.z) / uRoadMidSpan;\n' +
            '    if (roadU >= 0.0 && roadU <= 1.0 && roadV >= 0.0 && roadV <= 1.0) {\n' +
            '      vec4 shot = texture2D(uRoadMidMap, vec2(roadU, roadV));\n' +
            '      float cover = smoothstep(0.08, 0.55, shot.a) * uRoadMidOn;\n' +
            '      diffuseColor.rgb = mix(diffuseColor.rgb, shot.rgb * uRoadMidGain, cover);\n' +
            '    }\n' +
            '  }\n' +
            '  if (uRoadNearOn > 0.001) {\n' +
            '    float roadU = (vRoadWorld.x - uRoadNearMin.x) / uRoadNearSpan;\n' +
            '    float roadV = (uRoadNearMin.y + uRoadNearSpan - vRoadWorld.z) / uRoadNearSpan;\n' +
            '    if (roadU >= 0.0 && roadU <= 1.0 && roadV >= 0.0 && roadV <= 1.0) {\n' +
            '      vec4 shot = texture2D(uRoadNearMap, vec2(roadU, roadV));\n' +
            '      float edge = max(abs(roadU - 0.5), abs(roadV - 0.5)) * 2.0;\n' +
            '      float cover = smoothstep(0.08, 0.55, shot.a) * uRoadNearOn * (1.0 - smoothstep(0.82, 0.99, edge));\n' +
            '      diffuseColor.rgb = mix(diffuseColor.rgb, shot.rgb * uRoadNearGain, cover);\n' +
            '    }\n' +
            '  }\n' +
            '  if (uRoadSharpOn > 0.001) {\n' +
            '    float roadU = (vRoadWorld.x - uRoadSharpMin.x) / uRoadSharpSpan;\n' +
            '    float roadV = (uRoadSharpMin.y + uRoadSharpSpan - vRoadWorld.z) / uRoadSharpSpan;\n' +
            '    if (roadU >= 0.0 && roadU <= 1.0 && roadV >= 0.0 && roadV <= 1.0) {\n' +
            '      vec4 shot = texture2D(uRoadSharpMap, vec2(roadU, roadV));\n' +
            '      float edge = max(abs(roadU - 0.5), abs(roadV - 0.5)) * 2.0;\n' +
            '      float cover = smoothstep(0.08, 0.55, shot.a) * uRoadSharpOn * (1.0 - smoothstep(0.52, 0.94, edge));\n' +
            '      diffuseColor.rgb = mix(diffuseColor.rgb, shot.rgb * uRoadSharpGain, cover);\n' +
            '    }\n' +
            '  }\n' +
            '  if (uRoadCloseOn > 0.001) {\n' +
            '    float roadU = (vRoadWorld.x - uRoadCloseMin.x) / uRoadCloseSpan;\n' +
            '    float roadV = (uRoadCloseMin.y + uRoadCloseSpan - vRoadWorld.z) / uRoadCloseSpan;\n' +
            '    if (roadU >= 0.0 && roadU <= 1.0 && roadV >= 0.0 && roadV <= 1.0) {\n' +
            '      vec2 roadUv = vec2(roadU, roadV);\n' +
            '      vec4 shot = texture2D(uRoadCloseMap, roadUv);\n' +
            '      if (shot.a > 0.08) {\n' +
            '        vec2 px = vec2(uRoadCloseTexel, 0.0);\n' +
            '        vec2 py = vec2(0.0, uRoadCloseTexel);\n' +
            '        vec3 blur = (texture2D(uRoadCloseMap, roadUv + px).rgb +\n' +
            '          texture2D(uRoadCloseMap, roadUv - px).rgb +\n' +
            '          texture2D(uRoadCloseMap, roadUv + py).rgb +\n' +
            '          texture2D(uRoadCloseMap, roadUv - py).rgb) * 0.25;\n' +
            // A light unsharp mask on the close photo: the white lines of the
            // carriageway read crisp instead of blurring into the asphalt.
            '        shot.rgb = clamp(shot.rgb + (shot.rgb - blur) * 0.6, 0.0, 1.0);\n' +
            '      }\n' +
            '      float edge = max(abs(roadU - 0.5), abs(roadV - 0.5)) * 2.0;\n' +
            '      float cover = smoothstep(0.08, 0.55, shot.a) * uRoadCloseOn * (1.0 - smoothstep(0.62, 0.96, edge));\n' +
            '      diffuseColor.rgb = mix(diffuseColor.rgb, shot.rgb * uRoadCloseGain, cover);\n' +
            '    }\n' +
            '  }',
        );
    };
    this.material.customProgramCacheKey = () => 'road-photo-v2';
  }

  /** Aerial photo of the ground at the rider's feet, shown on the blacktop. */
  setClosePhoto(view: GroundPhotoView | null): void {
    this.setPhoto(this.photo.close, view);
  }

  /** Sharp photo around the rider, shown on the blacktop. */
  setSharpPhoto(view: GroundPhotoView | null): void {
    this.setPhoto(this.photo.sharp, view);
  }

  /** Near photo around the rider, shown on the blacktop. */
  setGroundPhoto(view: GroundPhotoView | null): void {
    this.setPhoto(this.photo.near, view);
  }

  /** Mid photo of the valley, shown on the roads outside the near square. */
  setMidPhoto(view: GroundPhotoView | null): void {
    this.setPhoto(this.photo.mid, view);
  }

  private setPhoto(slot: RoadPhotoSlot, view: GroundPhotoView | null): void {
    if (!view) {
      slot.on.value = 0;
      slot.map.value = this.photoDummy;
      return;
    }
    slot.map.value = view.texture;
    slot.on.value = 1;
    slot.min.value.set(view.x0, view.z0);
    slot.span.value = view.span;
    const image = view.texture.image as { width?: number } | null;
    slot.texel.value = 1 / Math.max(1, image?.width ?? 1024);
  }

  /**
   * Plan the road levels and cut them into the terrain, without drawing.
   *
   * Bridges are built between this pass and the ribbons: their abutments must
   * read the road shelf, not the raw DEM, or the deck meets the approach with a
   * step. `build(..., true)` then draws on the shelves and decks already set.
   */
  plan(graph: RoadGraph, hf: HeightField, elev?: GpxElevation | null): void {
    // First pass: read every edge once, then cut each road's own level into the
    // terrain. The ribbons are drawn on that shelf, so the carriageway is level
    // across and the hillside follows the road cut instead of crossing it.
    // Keyed by `edge.id`, which is what `continuation` and `planRamps` walk
    // with: an index into `graph.edges` happens to match today, but it is not
    // an id and must not be used as one.
    const profiles = new Map<number, EdgeProfile>();
    for (const edge of graph.edges) {
      const profile = profileOf(edge, hf, elev);
      if (profile) profiles.set(edge.id, profile);
    }
    const shelves: RoadShelf[] = [];
    // Ways whose mapper wrote `incline` get a straight profile at that grade:
    // the DEM cannot resolve a switchback (see `planRamps`).
    const ramps = planRamps(graph, profiles);
    const levels = planLevels(graph, profiles, ramps);
    stitchLevels(graph, profiles, levels);
    for (const edge of graph.edges) {
      const profile = profiles.get(edge.id);
      const level = levels.get(edge.id);
      if (profile && level) pushShelves(edge, profile, level, shelves);
    }
    hf.setShelf(shelves);
  }

  /**
   * Build the road ribbons and junction discs.
   *
   * `breathe` is awaited every few hundred edges: rebuilding a region in one
   * go froze the image while the rider kept pedalling. `planned` skips the
   * shelf pass when `plan` already ran for this world.
   */
  async build(
    graph: RoadGraph,
    hf: HeightField,
    breathe?: () => Promise<void>,
    planned = false,
    elev?: GpxElevation | null,
  ): Promise<void> {
    this.dispose();
    if (!planned) this.plan(graph, hf, elev);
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

    this.addMesh(positions, colors, indices, 'road-network');
  }

  /**
   * Plan and draw only the roads of a new tile, on top of those already shown:
   * the road meshes of earlier tiles stay untouched in the group.
   */
  async appendEdges(
    graph: RoadGraph,
    hf: HeightField,
    edges: GraphEdge[],
    nodes: GraphNode[],
    elev?: GpxElevation | null,
    breathe?: () => Promise<void>,
    planned = false,
  ): Promise<void> {
    if (edges.length === 0) return;
    if (!planned) this.planAppend(graph, hf, edges, elev);
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];

    let drawn = 0;
    for (const edge of edges) {
      this.addEdge(edge, hf, positions, colors, indices);
      if (breathe && ++drawn % 80 === 0) await breathe();
    }
    if (breathe) await breathe();
    for (const node of nodes) {
      if (node.edges.length < 3) continue;
      const h = hf.at(node.x, node.z);
      if (h === null) continue;
      let radius = 0;
      for (const id of node.edges) radius = Math.max(radius, graph.edges[id].width * 0.62);
      radius = Math.max(radius, 2.4);
      this.addDisc(node.x, node.z, h + ROAD_LIFT - 0.02, radius, positions, colors, indices);
    }

    this.addMesh(positions, colors, indices, 'road-extension');
  }

  /** Plan shelves and levels for a subset of edges (incremental tile append). */
  planAppend(
    graph: RoadGraph,
    hf: HeightField,
    edges: GraphEdge[],
    elev?: GpxElevation | null,
  ): void {
    if (edges.length === 0) return;
    const profiles = new Map<number, EdgeProfile>();
    for (const edge of edges) {
      const profile = profileOf(edge, hf, elev);
      if (profile) profiles.set(edge.id, profile);
    }
    const shelves: RoadShelf[] = [];
    const ramps = planRamps(graph, profiles);
    const levels = planLevels(graph, profiles, ramps);
    stitchLevels(graph, profiles, levels);
    for (const edge of edges) {
      const profile = profiles.get(edge.id);
      const level = levels.get(edge.id);
      if (profile && level) pushShelves(edge, profile, level, shelves);
    }
    hf.addShelf(shelves);
  }

  private addMesh(
    positions: number[],
    colors: number[],
    indices: number[],
    name: string,
  ): void {
    if (positions.length === 0) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();

    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.name = name;
    mesh.receiveShadow = true;
    this.group.add(mesh);
    this.meshes.push(mesh);
    this.geometries.push(geometry);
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

    const half = edge.width / 2;

    // Keep only the stations whose height is known, before writing anything:
    // skipping one in the middle of the loop shifted every index after it and
    // folded the ribbon across the gap.
    const stations: Array<{ x: number; z: number; h: number }> = [];
    for (const p of pts) {
      // This edge's own deck only: an underpass keeps its ground instead of
      // climbing onto the bridge that passes overhead.
      const h = hf.at(p.x, p.z, edge.id);
      if (h !== null) stations.push({ x: p.x, z: p.z, h });
    }
    if (stations.length < 2) return;

    const base = positions.length / 3;
    for (let i = 0; i < stations.length; i++) {
      const prev = stations[Math.max(0, i - 1)];
      const next = stations[Math.min(stations.length - 1, i + 1)];
      let tx = next.x - prev.x;
      let tz = next.z - prev.z;
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl;
      tz /= tl;
      const nx = -tz;
      const nz = tx;
      const { x, z, h } = stations[i];

      // Level across the width: a mountain road is a bench cut into the
      // hillside, not a sheet draped over it. Reading the DEM either side of
      // the centreline tilted the road with the slope (up to 40° on the Alpe).
      positions.push(x + nx * half, h + ROAD_LIFT, z + nz * half);
      colors.push(r, g, b);
      positions.push(x - nx * half, h + ROAD_LIFT, z - nz * half);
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
    for (const mesh of this.meshes) this.group.remove(mesh);
    for (const geometry of this.geometries) geometry.dispose();
    this.meshes = [];
    this.geometries = [];
  }

  destroy(): void {
    this.dispose();
    this.material.dispose();
    this.photoDummy.dispose();
  }
}

/**
 * Smoothing half-window along a road, in 3 m stations (±45 m). The DEM is a
 * 30 m model resampled at 15: at the apex of a hairpin it climbs the hillside
 * instead of following the bench (50-60 % along the road there), so the road
 * level is read over the length of the bend, not at the apex. Measured on the
 * Alpe d'Huez switchbacks: ±30 m still climbed at 20 % where the road is 12 %.
 */
const SHELF_SMOOTHING = 15;

/** One edge read from the DEM: its centreline every 3 m, and the raw heights. */
interface EdgeProfile {
  pts: WorldPoint[];
  raw: number[];
  /** Stations whose height came from a saved GPX trace running along the edge. */
  gpx: number;
}

/**
 * Resample an edge every 3 m and read the DEM along it. Null when it is a
 * bridge (it keeps its deck: a shelf would lift the valley underneath) or when
 * the DEM is not there yet (the next rebuild cuts its shelf). Where a saved
 * GPX trace runs along the road, its altitude replaces the DEM at that station.
 */
function profileOf(
  edge: GraphEdge,
  hf: HeightField,
  elev?: GpxElevation | null,
): EdgeProfile | null {
  // A bridge keeps its deck and a tunnel its bore: a shelf would lift the
  // valley under the bridge and cut the hill away over the tunnel.
  if (edge.bridge || edge.tunnel) return null;
  const pts = resamplePolyline(edge.pts, 3);
  if (pts.length < 2) return null;
  const raw: number[] = [];
  let gpx = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const h = hf.rawGroundAt(p.x, p.z);
    if (h === null) return null;
    let level = h;
    if (elev && elev.size > 0) {
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      const fromGpx = elev.at(p.x, p.z, bearingXZ(next.x - prev.x, next.z - prev.z));
      if (fromGpx !== null) {
        level = fromGpx;
        gpx++;
      }
    }
    raw.push(level);
  }
  return { pts, raw, gpx };
}

/**
 * Plan the flat shelf of every road: its own level, smoothed along the whole
 * road it belongs to. Mountain roads are cut into short edges by every driveway
 * and side track. Read edge by edge, a bend shorter than the window got no
 * smoothing at all and kept the 20 % its apex climbs in the DEM; worse, the two
 * edges of one road each averaged their own truncated window and met at
 * different heights. That mismatch is the step felt at every junction of a
 * col. The chain is built once, smoothed once, and sliced back into the edges.
 */
function planLevels(
  graph: RoadGraph,
  profiles: Map<number, EdgeProfile>,
  ramps: Map<number, number[]>,
): Map<number, number[]> {
  const levels = new Map<number, number[]>(ramps);
  const taken = new Set<number>(ramps.keys());

  /** The edge continuing past `node` when `from` goes on alone through it. */
  const linked = (node: number, from: number): number | null => {
    const ids = graph.nodes[node]?.edges ?? [];
    if (ids.length !== 2) return null;
    const next = ids[0] === from ? ids[1] : ids[0];
    if (next === undefined || next === from || taken.has(next) || !profiles.has(next)) {
      return null;
    }
    return next;
  };

  for (const seed of graph.edges) {
    if (taken.has(seed.id) || !profiles.has(seed.id)) continue;
    const chain: Array<{ id: number; flip: boolean }> = [{ id: seed.id, flip: false }];
    taken.add(seed.id);

    // Forward from the seed's end, then backward from its start: the chain in
    // the order the road is travelled, with the direction of each edge in it.
    let node = seed.b;
    let from = seed.id;
    for (let guard = 0; guard < 512; guard++) {
      const next = linked(node, from);
      if (next === null) break;
      const edge = graph.edges[next];
      chain.push({ id: next, flip: edge.a !== node });
      taken.add(next);
      from = next;
      node = edge.a === node ? edge.b : edge.a;
    }
    node = seed.a;
    from = seed.id;
    for (let guard = 0; guard < 512; guard++) {
      const next = linked(node, from);
      if (next === null) break;
      const edge = graph.edges[next];
      chain.unshift({ id: next, flip: edge.b !== node });
      taken.add(next);
      from = next;
      node = edge.a === node ? edge.b : edge.a;
    }

    const raw: number[] = [];
    const points: WorldPoint[] = [];
    const starts: number[] = [];
    const counts: number[] = [];
    for (const { id, flip } of chain) {
      const profile = profiles.get(id)!;
      const stations = flip ? [...profile.raw].reverse() : profile.raw;
      const shape = flip ? [...profile.pts].reverse() : profile.pts;
      // Consecutive edges share their joint station: each one starts on the
      // last of the one before it.
      const skip = raw.length === 0 ? 0 : 1;
      starts.push(raw.length - skip);
      counts.push(stations.length);
      raw.push(...stations.slice(skip));
      points.push(...shape.slice(skip));
    }
    const arc: number[] = [0];
    for (let i = 1; i < points.length; i++) {
      arc.push(
        arc[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z),
      );
    }
    const smooth = smoothAlongArc(raw, arc, SHELF_WINDOW);
    chain.forEach(({ id, flip }, k) => {
      const slice = smooth.slice(starts[k], starts[k] + counts[k]);
      levels.set(id, flip ? slice.reverse() : slice);
    });
  }
  return levels;
}

function pushShelves(
  edge: GraphEdge,
  profile: EdgeProfile,
  level: number[],
  out: RoadShelf[],
): void {
  // Kerb included: the shelf is as wide as the blacktop, no wider.
  const halfWidth = edge.width / 2 + ROAD_EDGE;
  for (let i = 0; i < profile.pts.length - 1; i++) {
    out.push({
      edgeId: edge.id,
      ax: profile.pts[i].x,
      az: profile.pts[i].z,
      bx: profile.pts[i + 1].x,
      bz: profile.pts[i + 1].z,
      y0: level[i],
      y1: level[i + 1],
      halfWidth,
    });
  }
}

/** Distance over which a junction pulls its roads onto its own height, in stations. */
const STITCH_STATIONS = 6;

/**
 * A junction is one height. Each way plans its own level, and two plans meet
 * with a few centimetres between them — a ramp, fitted to the middle of its
 * way, with metres. The bike dropped off that step at every crossing: the
 * stairs felt on each climb. Here the ends of every edge meeting a node are
 * brought to the same height, spread over a few stations so the carriageway
 * leans onto it instead of breaking.
 */
function stitchLevels(
  graph: RoadGraph,
  profiles: Map<number, EdgeProfile>,
  levels: Map<number, number[]>,
): void {
  for (const node of graph.nodes) {
    const ends: Array<{ level: number[]; index: number; profile: EdgeProfile }> = [];
    for (const id of node.edges) {
      const profile = profiles.get(id);
      const level = levels.get(id);
      if (!profile || !level) continue;
      const edge = graph.edges[id];
      const index = edge.a === node.id ? 0 : edge.b === node.id ? profile.pts.length - 1 : -1;
      if (index >= 0) ends.push({ level, index, profile });
    }
    if (ends.length < 2) continue;
    // A road read from a saved GPX trace gives the junction its height: a side
    // road read from the 30 m DEM can sit metres off, and averaging it in
    // pulled the col road down over the last twenty metres before the crossing
    // (then back up after it) — an altitude dip and a slope spike at every
    // side path. The DEM roads lean onto the GPX height instead.
    const backed = ends.filter((end) => end.profile.gpx * 2 >= end.profile.pts.length);
    const reference = backed.length > 0 ? backed : ends;
    let sum = 0;
    for (const end of reference) sum += end.level[end.index];
    const shared = sum / reference.length;
    for (const { level, index } of ends) {
      const delta = shared - level[index];
      if (Math.abs(delta) < 1e-4) continue;
      const dir = index === 0 ? 1 : -1;
      // A large gap (a side road far from the trace) takes more stations: it
      // leans onto the junction height at a ridable grade instead of a wall.
      const span = Math.min(
        level.length,
        Math.max(STITCH_STATIONS, Math.ceil(Math.abs(delta) / (RAMP_FADE_GRADE / 100) / 3)),
      );
      for (let k = 0; k < span; k++) {
        const at = index + dir * k;
        if (at < 0 || at >= level.length) break;
        level[at] += delta * (1 - k / span);
      }
    }
  }
}

/** Gradients below this are not worth imposing on a shelf, in percent. */
const RAMP_MIN_PERCENT = 3;
/** Length over which an imposed ramp meets the DEM level at each end of a way. */
const RAMP_FADE = 20;
/**
 * Furthest the straight ramp may sit from the smoothed DEM at a way's end, in
 * metres. Past this the 20 m fade back into the ground would be a wall: on the
 * Arreau side of the Aspin, the foot way (tagged 8 % where the ground is flat)
 * stood 11 m under the DEM and the next way 13 m over it, each dropped in 20 m.
 */
const RAMP_MAX_END_GAP = 10;
/** Extra grade allowed in a stretched fade, in percent. */
const RAMP_FADE_GRADE = 10;
/**
 * A tag this far (in points) from the grade the DEM itself climbs is a mis-tag,
 * not a correction: imposing it would bend the carriageway, and the exported
 * ascent reads the same shelf. The slack is wide on purpose — a 30 m model runs
 * 10-13 points high at the apex of a D211 switchback.
 */
const RAMP_MAX_DEM_GAP = 20;
/**
 * The furthest a tag's own climb (grade × length) may sit from the climb the
 * DEM shows between the two ends of the way, in metres. A 30 m model misstates
 * a way's total climb by tens of metres — measured on the ways around the
 * Aspin: 18 m over 700 m, 33 m over 2.5 km, 54 m over 2.4 km — but past this it
 * is not correcting the DEM any more, it is contradicting it: the 11 km "Route
 * du Col" is tagged 8 % (883 m of climb) where its two ends sit 738 m apart.
 */
const RAMP_MAX_DEM_LIFT = 100;
/** Below this DEM grade the sign is noise, and saying nothing about it. */
const RAMP_SIGN_GAP = 2;

/**
 * Road levels for the ways whose mapper wrote an `incline` tag.
 *
 * The DEM is a 30 m model and a mountain road is a bench cut into the hillside,
 * so at the apex of a hairpin it reads the slope above the road instead of the
 * road: measured on the D211 switchbacks, the grade showed 17-23 % where the
 * road is 12 %. Smoothing cannot remove it — the error has a slope of its own
 * at the scale of the bend, and a wider window only smears it further along the
 * climb. The mapper's `incline` says how steep the road really is, so those
 * ways get a straight profile at that grade, fitted to the smoothed DEM (it
 * sits in the middle of it rather than drifting off one end) and faded back
 * into the DEM at both ends, where the road meets other ways.
 */
function planRamps(graph: RoadGraph, profiles: Map<number, EdgeProfile>): Map<number, number[]> {
  // Group the edges by way. The graph builds a way's edges in the order of its
  // coordinates, so that order is the way's own chain, short segments and all.
  const ways = new Map<number, { ids: number[]; whole: boolean }>();
  for (const edge of graph.edges) {
    let way = ways.get(edge.wayId);
    if (!way) ways.set(edge.wayId, (way = { ids: [], whole: true }));
    if (profiles.has(edge.id)) way.ids.push(edge.id);
    // A bridge, or a chunk of DEM missing, leaves a hole in the chain: that
    // way's level stays as read, edge by edge.
    else way.whole = false;
  }

  const out = new Map<number, number[]>();
  for (const { ids, whole } of ways.values()) {
    // `ids` is empty when every edge of the way was skipped (bridge, DEM still
    // missing): guard before reading the first one, not after.
    if (!whole || ids.length === 0) continue;
    const incline = graph.edges[ids[0]].incline;
    if (incline === null || Math.abs(incline) < RAMP_MIN_PERCENT) continue;

    // A GPX trace is the road itself, measured wheel by wheel: where it covers
    // most of the way, its altitudes beat an OSM `incline` tag, so the
    // synthetic straight ramp is not laid over them.
    let stations = 0;
    let fromGpx = 0;
    for (const id of ids) {
      const profile = profiles.get(id)!;
      stations += profile.pts.length;
      fromGpx += profile.gpx;
    }
    if (stations > 0 && fromGpx / stations >= 0.5) continue;

    // The chain, station after station. Consecutive edges share their joint
    // station, so each one starts on the last of the one before it.
    const pts: WorldPoint[] = [];
    const raw: number[] = [];
    const starts: number[] = [];
    for (const id of ids) {
      const profile = profiles.get(id)!;
      const skip = pts.length === 0 ? 0 : 1;
      starts.push(pts.length - skip);
      pts.push(...profile.pts.slice(skip));
      raw.push(...profile.raw.slice(skip));
    }
    if (pts.length < 3) continue;

    const arc = [0];
    for (let i = 1; i < pts.length; i++) {
      arc.push(arc[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
    }
    const length = arc[arc.length - 1];
    if (length < 1) continue;

    // The straight ramp is fitted to the smoothed DEM (it sits in the middle of
    // it rather than drifting off one end) and faded back into it at both ends.
    const level = smoothAlongArc(raw, arc, SHELF_WINDOW);

    // Only the road the DEM is really climbing: a tag twenty points away, or
    // climbing where the DEM falls, is a mis-tag, and the shelf it would impose
    // is the carriageway the rider sees and the ascent the FIT/TCX export.
    const dem = demGrade(level, arc);
    if (Math.abs(incline - dem) > RAMP_MAX_DEM_GAP) continue;
    if (Math.sign(incline) !== Math.sign(dem) && Math.abs(dem) > RAMP_SIGN_GAP) continue;

    // The grade can match point by point and still be wrong over the whole way.
    // The ramp is fitted through every station, so a total that the way's own
    // ends contradict has to surface somewhere: on the 11 km "Route du Col" the
    // 8 % tag asks for 883 m where the DEM falls 738 m, the ramp's ends stand
    // 40 and 104 m off the DEM, and the 20 m fade back into it is a wall the
    // rider could not pedal (6.2 km/h after a 40 m climb in 20 m at the col).
    const drop = level[level.length - 1] - level[0];
    if (Math.abs((incline / 100) * length - drop) > RAMP_MAX_DEM_LIFT) continue;

    const grade = incline / 100;
    const offset = level.reduce((sum, h, i) => sum + h - grade * arc[i], 0) / level.length;
    const endGap = Math.max(
      Math.abs(offset + grade * arc[0] - level[0]),
      Math.abs(offset + grade * arc[arc.length - 1] - level[level.length - 1]),
    );
    let fade = Math.min(RAMP_FADE, length / 4);
    if (endGap > RAMP_MAX_END_GAP) {
      // A tag far from the DEM's own grade is a correction; standing this far
      // off the ground at the ends, it would only build a wall, so it is
      // refused like the other contradictory tags. A tag close to the DEM's
      // grade is the same climb the DEM shows, drifted along a long way: the
      // fade is stretched until its extra grade stays gentle.
      if (Math.abs(incline - dem) > RAMP_SIGN_GAP) continue;
      fade = Math.min(length / 4, Math.max(fade, (endGap * 1.5) / (RAMP_FADE_GRADE / 100)));
    }
    const final = level.map((h, i) => {
      const t = Math.min(1, Math.min(arc[i], length - arc[i]) / fade);
      return h + (offset + grade * arc[i] - h) * (t * t * (3 - 2 * t));
    });

    ids.forEach((id, k) => out.set(id, final.slice(starts[k], starts[k] + profiles.get(id)!.pts.length)));
  }
  return out;
}

/** Least-squares grade of a road level, in percent, positive along the arc. */
function demGrade(level: number[], arc: number[]): number {
  const n = level.length;
  let meanArc = 0;
  let meanLevel = 0;
  for (let i = 0; i < n; i++) {
    meanArc += arc[i];
    meanLevel += level[i];
  }
  meanArc /= n;
  meanLevel /= n;
  let above = 0;
  let spread = 0;
  for (let i = 0; i < n; i++) {
    const da = arc[i] - meanArc;
    above += da * (level[i] - meanLevel);
    spread += da * da;
  }
  return spread > 0 ? (100 * above) / spread : 0;
}

/** Metres of road the shelf level is averaged over. */
const SHELF_WINDOW = SHELF_SMOOTHING * 3;

/**
 * Average the road's own height over `window` metres of road either side of
 * each station.
 *
 * Counted in stations it is not the same average: a resampled road ends on a
 * short segment (one metre where the rest are three), so the window at that end
 * reached 43 m back and 45 m forward, and on a 10 % climb that lifted the last
 * station by 20 cm — the step the bike dropped off at the next way. Measured in
 * metres, both ends see the same road.
 */
function smoothAlongArc(values: readonly number[], arc: readonly number[], window: number): number[] {
  const n = values.length;
  if (n === 0) return [];
  if (n === 1) return [values[0]];
  const headStep = Math.max(1e-3, arc[1] - arc[0]);
  const tailStep = Math.max(1e-3, arc[n - 1] - arc[n - 2]);
  // The line each end follows is fitted over its first window by least
  // squares. The slope of the single end segment jumped where its first
  // station read the DEM and the next the GPX (250 % on the side road leaving
  // the junction), and the padded line dived metres under the road.
  const fit = (from: number, to: number): ((x: number) => number) => {
    const m = to - from + 1;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    for (let i = from; i <= to; i++) {
      const x = arc[i] - arc[from];
      sx += x;
      sy += values[i];
      sxx += x * x;
      sxy += x * values[i];
    }
    const den = m * sxx - sx * sx;
    const slope = Math.abs(den) > 1e-9 ? (m * sxy - sx * sy) / den : 0;
    const meanX = sx / m;
    const meanY = sy / m;
    const x0 = arc[from];
    return (x: number) => meanY + slope * (x - x0 - meanX);
  };
  let headTo = 0;
  while (headTo + 1 < n && arc[headTo + 1] - arc[0] <= window) headTo++;
  let tailFrom = n - 1;
  while (tailFrom - 1 > headTo && arc[n - 1] - arc[tailFrom - 1] <= window) tailFrom--;
  const headLine = fit(0, headTo);
  const tailLine = fit(tailFrom, n - 1);
  // The window keeps its full width past both ends, on the line the road is
  // already following: a window cut short at the foot of a climb averages only
  // the half that rises and dives by metres there, and the bike drops off that
  // wall at the next way.
  const pad = Math.ceil(window / Math.min(headStep, tailStep)) + 1;
  const a: number[] = [];
  const v: number[] = [];
  for (let k = pad; k >= 1; k--) {
    const x = arc[0] - k * headStep;
    a.push(x);
    v.push(headLine(x));
  }
  for (let i = 0; i < n; i++) {
    a.push(arc[i]);
    v.push(values[i]);
  }
  for (let k = 1; k <= pad; k++) {
    const x = arc[n - 1] + k * tailStep;
    a.push(x);
    v.push(tailLine(x));
  }
  // The average is the road's true mean over the window, the line between two
  // stations integrated as it is. Counted station by station it is not: the
  // window bounds fall on the 3 m grid differently from one station to the
  // next, so a station left one end as another entered the other, and the last
  // metre before a way's end lifted by 28 cm.
  const m = v.length;
  const out: number[] = [];
  for (let i = pad; i < pad + n; i++) {
    const from = a[i] - window;
    const to = a[i] + window;
    let area = 0;
    for (let k = i; k > 0; k--) {
      const za = a[k - 1];
      const zb = a[k];
      if (zb <= from) break;
      const start = Math.max(za, from);
      const span = zb - za;
      const t = span > 1e-9 ? (start - za) / span : 1;
      const va = v[k - 1] + (v[k] - v[k - 1]) * t;
      area += ((va + v[k]) / 2) * (zb - start);
    }
    for (let k = i + 1; k < m; k++) {
      const za = a[k - 1];
      const zb = a[k];
      if (za >= to) break;
      const end = Math.min(zb, to);
      const span = zb - za;
      const t = span > 1e-9 ? (end - za) / span : 1;
      const vb = v[k - 1] + (v[k] - v[k - 1]) * t;
      area += ((v[k - 1] + vb) / 2) * (end - za);
    }
    out.push(area / (2 * window));
  }
  return out;
}
