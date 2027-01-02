// Three.js scene: sky, sun, streamed terrain/roads/details, the cyclist,
// the chase camera and the 3D direction signs at junctions.

import * as THREE from 'three';
import { QualityPreset } from './config';
import { Cyclist, standTarget } from './cyclist';
import { DEFAULT_RIDER, RiderProfile } from './rider';
import { DetailLayer } from './details';
import { DistantRelief } from './distant';
import {
  DirectionOption,
  GraphEdge,
  GraphNode,
  SIGN_PANEL_HEIGHT,
  SIGN_PANEL_WIDTH,
  SignSpot,
} from './graph';
import { GpxElevation } from './gpxelev';
import { CLOSE_PHOTO, GroundPhotoLoader, GroundPhotoView, MID_PHOTO, SHARP_PHOTO } from './groundphoto';
import { detectPhotoTrees } from './treephoto';
import { detectMarkingSigns } from './roadsigns';
import { HeightField } from './height';
import { MnhField } from './mnh';
import { LandCover } from './landcover';
import { LandmarkLayer } from './landmarks';
import { ColInfo } from './cols';
import { Block, ColLayer } from './colview';
import { clamp, LocalProjection } from './geo';
import { RoadGraph } from './graph';
import { BridgeLayer } from './bridges';
import { TunnelLayer } from './tunnel3d';
import { RailLayer } from './rails';
import { SeaLayer } from './sea';
import { SeaMask } from './seamask';
import { buildUnderWorld } from './under';
import { waterHalfWidth } from './water';
import { ROAD_LIFT, RoadLayer } from './roads3d';
import { TerrainLayer } from './terrain';
import { RawWay, WorldData } from './osm';
import { WorldPoint } from './geo';
import { RidePose } from './ride';
import { EnvLook, resolveLook } from './environment';
import { WeatherFx } from './weatherfx';

export interface CameraSettings {
  distance: number;
  height: number;
  pitch: number; // degrees, positive looks down
  fov: number;
}

/** Chase camera behind the rider, or the view from the handlebar. */
export type CameraView = 'chase' | 'handlebar';

/**
 * Handlebar camera: above the bar and a little behind it, looking down at 15°.
 * The tops of the bar and the hands on the hoods stay at the bottom of the
 * frame, and the road ahead keeps the rest of it.
 */
const BAR_EYE_HEIGHT = 1.16;
const BAR_EYE_AHEAD = 0.1;
const BAR_LOOK_AHEAD = 30;
const BAR_PITCH = (15 * Math.PI) / 180;
/** The chase camera keeps walls out; the bar view needs the near arms in view. */
const CHASE_NEAR = 0.25;
const BAR_NEAR = 0.05;
/**
 * The pinch of the chase camera: 1 is the resting view, the low end comes right
 * up behind the rider (less than a metre), the high end pulls back for a wide
 * shot.
 */
const CHASE_ZOOM_NEAR = 0.14;
const CHASE_ZOOM_FAR = 2.6;
/** A wide pinch out of the handlebar view brings the chase camera back. */
const BAR_ZOOM_BACK = 1.35;

interface WorldRefs {
  graph: RoadGraph;
  proj: LocalProjection;
  hf: HeightField;
  land: LandCover;
  quality: QualityPreset;
  blocks: Block[];
}

/**
 * Land cover kept around the rider when the old part of the world is dropped:
 * the far relief still colours the massif out to 5.6 km.
 */
const LAND_KEEP_RADIUS = 8000;

/** Touch devices keep the smaller shadow map: 1024² is a quarter of the pixels. */
const TOUCH_DEVICE =
  typeof window !== 'undefined' && (window.matchMedia?.('(pointer: coarse)').matches ?? false);

function shadowMapSize(quality: QualityPreset): number {
  return quality.id === 'high' && !TOUCH_DEVICE ? 2048 : 1024;
}

const ARROWS: Record<string, string> = {
  left: '↰',
  straight: '↑',
  right: '↱',
  uturn: '⤺',
};

export class Scene3D {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  private terrain: TerrainLayer;
  /** LiDAR HD height model: handed to every detail layer built from now on. */
  private mnh: MnhField | null = null;
  private groundPhoto = new GroundPhotoLoader();
  /** Close photo at the rider's feet: the ground he looks at stays sharp. */
  private closePhoto = new GroundPhotoLoader(CLOSE_PHOTO);
  /** Sharp photo around the rider (z18, 512 m): between the close-up and the near one. */
  private sharpPhoto = new GroundPhotoLoader(SHARP_PHOTO);
  /** Mid-distance photo: near ground outside the sharp square and inner slopes. */
  private midPhoto = new GroundPhotoLoader(MID_PHOTO);
  /** Vue satellite : la photo aérienne posée sur le sol, les routes et le relief lointain. */
  private photoOn = true;
  /** Rider position of the last frame: where the photos load again when turned back on. */
  private photoX = 0;
  private photoZ = 0;
  private roads = new RoadLayer();
  private bridges = new BridgeLayer();
  private tunnels = new TunnelLayer();
  private rails = new RailLayer();
  private sea = new SeaLayer();
  private distant = new DistantRelief();
  private landmarks = new LandmarkLayer();
  private cols = new ColLayer();
  private colData: ColInfo[] = [];
  private colRadius = 0;
  private colCenterX = 0;
  private colCenterZ = 0;
  private colShown: ColInfo[] | null = null;
  private details: DetailLayer;
  private cyclist = new Cyclist();
  /** The rider's FTP: the reference of the aero tuck, the drops and the sprint. */
  private riderFtpW = DEFAULT_RIDER.ftpW;
  private riderHelmet: THREE.Object3D | null = null;
  private riderGlasses: THREE.Object3D | null = null;
  private riderJersey: THREE.Texture | null = null;
  private riderSocks: THREE.Texture | null = null;
  private sky: THREE.Mesh;
  private sun: THREE.DirectionalLight;
  private hemi: THREE.HemisphereLight;
  private weather = new WeatherFx();
  /** Sky, sun, fog and season the rider chose on the start screen. */
  private look: EnvLook = resolveLook(
    { mode: 'manual', weather: 'clear', season: 'summer', hour: 14 },
    45,
    new Date(),
  );
  /** Darkness of the tunnel the rider is in, smoothed: 0 outside, 1 deep in. */
  private tunnelDark = 0;
  private fogBase = new THREE.Color();
  private tunnelFog = new THREE.Color(0x0b0e12);
  private signGroup = new THREE.Group();
  private raycaster = new THREE.Raycaster();
  private shadowPlane: THREE.Mesh;
  private quality: QualityPreset;
  private world: WorldRefs | null = null;
  private seaMask: SeaMask | null = null;
  private coastlines: WorldPoint[][] = [];
  private camLook = new THREE.Vector3();
  private camInitialised = false;
  private clock = new THREE.Clock();
  settings: CameraSettings = { distance: 5.5, height: 1.6, pitch: 8, fov: 68 };
  private lastGroundY = 0;
  /** Gesture view: drag or twist orbits the cyclist, a pinch zooms in on him. */
  private orbitWanted = 0;
  private orbit = 0;
  /** A finger rests on the view: no wall may stop the camera while it moves. */
  private touched = false;
  private tiltWanted = 0;
  private tilt = 0;
  private zoomWanted = 1;
  private zoom = 1;
  /** A pinch left the handlebar view: the rest of that pinch must not zoom. */
  private barLeft = false;
  /** The pinch reached the closest view: more squeeze takes the handlebar. */
  private pinchAtClose = false;
  /** Share of the squeeze done since the closest view, 1 at its start. */
  private pinchSqueeze = 1;
  /** Speed shown on the bar computer, smoothed from the distance covered. */
  private barSpeed = 0;
  private barDistance = 0;
  /** The view chosen: the chase camera, or the one from the handlebar. */
  private view: CameraView = 'chase';
  /** Told when a pinch leaves the handlebar view, so the HUD follows. */
  onViewChange: ((view: CameraView) => void) | null = null;
  /** Told when a gesture changes the camera height, so the settings follow. */
  onCameraChange: ((settings: CameraSettings) => void) | null = null;

  constructor(canvas: HTMLCanvasElement, quality: QualityPreset) {
    this.quality = quality;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      // Multisampling a dense screen (DPR ≥ 1.5) costs GPU memory and bandwidth
      // for a difference the eye cannot see: only coarse screens keep it.
      antialias: quality.id !== 'low' && (window.devicePixelRatio || 1) < 1.5,
      powerPreference: 'high-performance',
      stencil: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, quality.maxPixelRatio));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = quality.shadows;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.camera = new THREE.PerspectiveCamera(this.settings.fov, 1, 0.25, 7000);

    // Placeholder layers; rebuilt once real data arrives.
    this.terrain = new TerrainLayer(
      { at: () => 0, groundAt: () => 0, ensure: async () => {} } as unknown as HeightField,
      new LandCover([]),
      quality,
    );
    this.details = new DetailLayer(
      { at: () => 0, groundAt: () => 0, ensure: async () => {} } as unknown as HeightField,
      new LandCover([]),
      quality,
    );

    this.scene.fog = new THREE.FogExp2(0xc4d9ea, 0.00016);

    // Sky dome: gradient, sun glow and disc, and a drifting cloud layer.
    const skyMaterial = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        topColor: { value: new THREE.Color(0x2f6ea8) },
        bottomColor: { value: new THREE.Color(0xd6e7f3) },
        sunDir: { value: new THREE.Vector3(0, 1, 0) },
        sunColor: { value: new THREE.Color(0xfff4e0) },
        cloudCover: { value: 0.2 },
        cloudTime: { value: 0 },
        night: { value: 0 },
      },
      vertexShader: `
        varying vec3 vWorld;
        void main() {
          vWorld = position;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        varying vec3 vWorld;
        uniform vec3 topColor;
        uniform vec3 bottomColor;
        uniform vec3 sunDir;
        uniform vec3 sunColor;
        uniform float cloudCover;
        uniform float cloudTime;
        uniform float night;
        float skyHash(vec2 p) {
          p = fract(p * vec2(127.1, 311.7));
          p += dot(p, p + 34.45);
          return fract(p.x * p.y);
        }
        float skyNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(mix(skyHash(i), skyHash(i + vec2(1.0, 0.0)), u.x),
            mix(skyHash(i + vec2(0.0, 1.0)), skyHash(i + vec2(1.0, 1.0)), u.x), u.y);
        }
        float skyFbm(vec2 p) {
          float sum = 0.0;
          float amp = 0.5;
          for (int i = 0; i < 5; i++) {
            sum += amp * skyNoise(p);
            p = p * 2.03 + vec2(17.0, 9.0);
            amp *= 0.5;
          }
          return sum;
        }
        void main() {
          vec3 d = normalize(vWorld);
          float h = clamp(d.y * 0.5 + 0.5, 0.0, 1.0);
          vec3 col = mix(bottomColor, topColor, pow(h, 1.5));
          col = mix(col, bottomColor * 1.04, smoothstep(0.14, 0.0, d.y) * 0.35);
          vec3 sd = normalize(sunDir);
          float toward = max(dot(d, sd), 0.0);
          float glow = pow(toward, 8.0) * 0.16 + pow(toward, 80.0) * 0.32;
          float disc = smoothstep(0.99955, 0.99982, toward);
          float sunUp = smoothstep(-0.07, 0.04, sd.y) * (1.0 - night * 0.85);
          col += sunColor * (glow + disc * 1.5) * sunUp;
          float cov = clamp(cloudCover, 0.0, 1.0);
          if (d.y > 0.004 && cov > 0.01) {
            vec2 p = d.xz / (d.y + 0.14) * 1.25 + vec2(cloudTime * 0.011, cloudTime * 0.004);
            float f = skyFbm(p * 1.55) * 0.72 + skyFbm(p * 3.3 + 5.0) * 0.28;
            float thresh = 1.0 - cov * 0.86;
            float alpha = smoothstep(thresh, thresh + 0.24, f) * smoothstep(0.004, 0.08, d.y);
            float lit = clamp(0.5 + 0.55 * f + 0.22 * pow(toward, 3.0), 0.0, 1.15);
            vec3 cloud = mix(vec3(0.58, 0.63, 0.70), vec3(1.0, 0.99, 0.96),
              clamp(lit * mix(0.62, 1.0, 1.0 - cov * 0.55), 0.0, 1.0));
            cloud *= mix(vec3(1.0), sunColor, 0.22) * mix(1.0, 0.2, night);
            col = mix(col, cloud, alpha * mix(0.7, 0.96, cov));
          }
          gl_FragColor = vec4(col, 1.0);
        }`,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(6000, 24, 16), skyMaterial);
    this.sky.frustumCulled = false;
    this.scene.add(this.sky);

    this.hemi = new THREE.HemisphereLight(0xcfe2f5, 0x3a4a2c, 1.15);
    this.scene.add(this.hemi);

    this.sun = new THREE.DirectionalLight(0xfff4e0, 2.3);
    this.sun.position.set(-120, 180, 90);
    this.sun.castShadow = quality.shadows;
    const shadowSize = shadowMapSize(quality);
    this.sun.shadow.mapSize.set(shadowSize, shadowSize);
    const cam = this.sun.shadow.camera;
    cam.left = -70;
    cam.right = 70;
    cam.top = 70;
    cam.bottom = -70;
    cam.near = 20;
    cam.far = 520;
    this.sun.shadow.bias = -0.0006;
    this.sun.shadow.normalBias = 0.9;
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);

    // Soft contact shadow under the bike (always present, even without shadows)
    this.shadowPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(1.5, 2.1),
      new THREE.MeshBasicMaterial({
        map: makeShadowTexture(),
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
      }),
    );
    this.shadowPlane.rotation.x = -Math.PI / 2;
    this.scene.add(this.shadowPlane);

    this.scene.add(
      this.cyclist.group,
      this.signGroup,
      this.weather.group,
      this.sea.group,
      this.distant.group,
      this.landmarks.group,
      this.cols.group,
    );
    this.resize();
  }

  /** Replace placeholder layers with the streamed world. */
  /**
   * Build the world from fresh data.
   *
   * The work is spread over several frames and the previous world stays on
   * screen until the new one is complete: rebuilding a region in one go froze
   * the image for as long as it took, while the rider kept pedalling.
   */
  async setupWorld(
    world: WorldData,
    proj: LocalProjection,
    hf: HeightField,
    quality: QualityPreset,
    graph: RoadGraph = RoadGraph.build(world.roads, proj),
    gpxElev: GpxElevation | null = null,
  ): Promise<void> {
    this.quality = quality;

    const land = LandCover.build(world.areas, proj);
    await this.breathe();

    // The sea is cut by the real coastline: low land behind it stays dry.
    const coastlines = world.coastlines.map((way) =>
      way.coords.map((coord) => proj.toWorld(coord.lon, coord.lat)),
    );
    const seaMask = SeaMask.build(
      coastlines,
      (x, z) => hf.rawGroundAt(x, z),
      world.radius + 300,
      160,
    );

    // A river ribbon is wider than the DEM banks: cut its bed so the water is
    // visible across its real width, not a thread between two grassy mounds.
    hf.setRivers(
      (world.waterways ?? [])
        .filter((way) => way.tags.waterway === 'river' || way.tags.waterway === 'canal')
        .map((way) => ({
          pts: way.coords.map((c) => proj.toWorld(c.lon, c.lat)),
          half: waterHalfWidth(way.tags),
        })),
    );

    const terrain = new TerrainLayer(hf, land, quality, seaMask);
    const details = new DetailLayer(hf, land, quality, this.mnh);
    const roads = new RoadLayer();
    const bridges = new BridgeLayer();
    const tunnels = new TunnelLayer();
    const rails = new RailLayer();

    // Road shelves first: a bridge abutment meets the approach at the shelf
    // level, not at the raw DEM a metre below it. Saved GPX altitudes replace
    // the DEM on the roads they cover.
    roads.plan(graph, hf, gpxElev);
    // The road under an overpass keeps its own level: the bridge above is the
    // one that rises to clear it. Cutting the lower road made the D2 dip 5 m
    // under the N13 at Valognes, with a 7 to 9 % descent at each end that the
    // real road does not have.

    // What passes under each bridge (river, road, railway) sets the minimum
    // deck level: the bridge climbs over it instead of cutting through it.
    const under = buildUnderWorld(graph, world, proj, hf, land, seaMask);

    // Bridge decks before the ribbons: the roads and the rider must follow the
    // deck instead of being draped into the river underneath.
    const built = bridges.build(graph, hf, under);
    hf.setDecks(built.decks);
    hf.setRamps(built.ramps);
    // Tunnel bores before the road ribbons: the ribbon and the rider follow
    // the floor between the portals, under the hill the terrain keeps.
    const bored = tunnels.build(graph, hf);
    hf.setTunnels(bored.spans);
    await this.breathe();

    await roads.build(graph, hf, () => this.breathe(), true);
    // The junction discs are painted wider than the ribbons that meet there:
    // hand them to the details so hedges, trees and façades clear the apron.
    const junctions = graph.nodes
      .filter((node) => node.edges.length >= 3)
      .map((node) => ({
        x: node.x,
        z: node.z,
        radius: Math.max(2.4, ...node.edges.map((id) => graph.edges[id].width * 0.62)),
      }));
    await details.prepare(world, proj, () => this.breathe(), junctions);
    rails.build(world.railways ?? [], proj, hf, under);
    await this.breathe();

    // The new projection is centred on the rider: build the whole near square
    // (the reach the far relief is cut around) and the buildings around him
    // before the swap. The layers stream the rest over the next frames, but
    // no hole or floating house may show where he stands.
    await terrain.warmup(0, 0, terrain.coverageRadius, () => this.breathe());
    await details.warmup(0, 0, 480, () => this.breathe());

    // Swap once everything is ready: the old world is disposed here, not
    // before, so nothing disappears from the screen during the build.
    this.scene.remove(
      this.terrain.group,
      this.roads.group,
      this.details.group,
      this.bridges.group,
      this.tunnels.group,
      this.rails.group,
    );
    this.groundPhoto.reset();
    this.closePhoto.reset();
    this.sharpPhoto.reset();
    this.midPhoto.reset();
    this.distant.setMidPhoto(null);
    this.terrain.dispose();
    this.roads.destroy();
    this.bridges.dispose();
    this.tunnels.dispose();
    this.rails.destroy();
    this.details.dispose();
    this.clearSigns();

    this.terrain = terrain;
    this.roads = roads;
    this.bridges = bridges;
    this.tunnels = tunnels;
    this.rails = rails;
    this.details = details;
    this.tunnelDark = 0;
    this.scene.add(
      terrain.group,
      roads.group,
      details.group,
      bridges.group,
      tunnels.group,
      rails.group,
    );
    this.sea.build(seaMask);
    this.sea.group.visible = true;
    // The two Paris monuments stand at their real coordinates; they are built
    // only when the loaded region reaches them.
    this.landmarks.build(hf, proj, world.radius);
    // The building walls in world metres: the col signs keep clear of them.
    const blocks: Block[] = [];
    for (const way of world.buildings) {
      const pts = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      if (pts.length < 3) continue;
      const a = pts[0];
      const b = pts[pts.length - 1];
      if (a.x === b.x && a.z === b.z) pts.pop();
      if (pts.length < 3) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      blocks.push({ pts, minX, maxX, minZ, maxZ });
    }
    // Pass panels, kilometre signs, posts and rails of the nearest col.
    this.colRadius = world.radius;
    this.cols.build(hf, proj, world.radius, this.colData, blocks);
    this.colShown = this.colData;
    // The real massifs around the region: the near mesh stopped at its edge,
    // which made every mountain a smooth, cut-off hillside.
    this.distant.build(hf, proj, land, seaMask);

    this.world = { graph, proj, hf, land, quality, blocks };
    this.seaMask = seaMask;
    this.coastlines = coastlines;
    this.colCenterX = 0;
    this.colCenterZ = 0;
    this.renderer.shadowMap.enabled = quality.shadows;
    this.sun.castShadow = quality.shadows;
    // The new terrain and trees take the season back: a region change must not
    // bring the summer colours back under a winter sky.
    this.applyEnvironment(this.look);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, quality.maxPixelRatio));
    this.camInitialised = false;
    // The aerial photos of the ground load in the background: the close-up at
    // the rider's feet, the sharp one around, then the mid-distance one shared
    // with the inner massifs.
    this.refreshClosePhoto(0, 0, true);
    this.refreshSharpPhoto(0, 0, true);
    this.refreshGroundPhoto(0, 0, true);
    this.refreshMidPhoto(0, 0, true);
  }

  /**
   * Grow the current world with a new tile, without rebuilding what is already
   * on screen: the same layers and groups receive new meshes, shelves, decks,
   * cells and signs around the rider.
   */
  async extendWorld(
    delta: WorldData,
    allWorld: WorldData,
    proj: LocalProjection,
    hf: HeightField,
    graph: RoadGraph,
    newEdges: GraphEdge[],
    touchedNodes: GraphNode[],
    centerX: number,
    centerZ: number,
    radius: number,
    gpxElev: GpxElevation | null = null,
  ): Promise<void> {
    const refs = this.world;
    if (!refs) return;
    const land = refs.land;
    land.addRawAreas(delta.areas, proj);
    // The delta cover only holds the new tile's woods, rocks and water areas.
    const deltaLand = LandCover.build(delta.areas, proj);
    await this.breathe();

    hf.addRivers(
      (delta.waterways ?? [])
        .filter((way) => way.tags.waterway === 'river' || way.tags.waterway === 'canal')
        .map((way) => ({
          pts: way.coords.map((c) => proj.toWorld(c.lon, c.lat)),
          half: waterHalfWidth(way.tags),
        })),
    );
    for (const way of delta.coastlines ?? []) {
      if (way.coords.length >= 2) {
        this.coastlines.push(way.coords.map((c) => proj.toWorld(c.lon, c.lat)));
      }
    }
    let seaMask = this.seaMask;
    if (this.coastlines.length > 0) {
      seaMask = SeaMask.build(
        this.coastlines,
        (x, z) => hf.rawGroundAt(x, z),
        radius + 300,
        160,
        centerX,
        centerZ,
      );
      this.seaMask = seaMask;
      this.terrain.setSeaMask(seaMask);
      this.sea.build(seaMask);
      this.sea.group.visible = true;
    }

    const under = buildUnderWorld(graph, delta, proj, hf, land, seaMask);
    this.roads.planAppend(graph, hf, newEdges, gpxElev);
    const built = this.bridges.append(graph, hf, newEdges, under);
    hf.addDecks(built.decks);
    hf.addRamps(built.ramps);
    const bored = this.tunnels.append(graph, hf, newEdges);
    hf.addTunnels(bored.spans);
    await this.roads.appendEdges(
      graph,
      hf,
      newEdges,
      touchedNodes,
      gpxElev,
      () => this.breathe(),
      true,
    );

    const junctions = graph.nodes
      .filter((node) => node.edges.length >= 3)
      .map((node) => ({
        x: node.x,
        z: node.z,
        radius: Math.max(2.4, ...node.edges.map((id) => graph.edges[id].width * 0.62)),
      }));
    await this.details.append(
      delta,
      proj,
      allWorld.roads,
      deltaLand,
      () => this.breathe(),
      junctions,
    );
    this.rails.append(delta.railways ?? [], proj, hf, under);
    await this.breathe();

    for (const way of delta.buildings) {
      const pts = way.coords.map((c) => proj.toWorld(c.lon, c.lat));
      if (pts.length < 3) continue;
      const a = pts[0];
      const b = pts[pts.length - 1];
      if (a.x === b.x && a.z === b.z) pts.pop();
      if (pts.length < 3) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      refs.blocks.push({ pts, minX, maxX, minZ, maxZ });
    }
    this.landmarks.ensureAround(hf, proj, radius, centerX, centerZ);
    this.colRadius = radius;
    this.colCenterX = centerX;
    this.colCenterZ = centerZ;
    if (this.colData.length > 0) {
      this.cols.build(
        hf,
        proj,
        radius,
        this.colData,
        refs.blocks,
        centerX,
        centerZ,
      );
      this.colShown = this.colData;
    }
    this.distant.recenter(hf, proj, land, seaMask, centerX, centerZ);
  }

  /**
   * Drop the ground the rider left far behind. The ride calls this once the
   * accumulated tiles were pruned around the rider: the roads, bridges,
   * tunnels and rails are rebuilt once from the kept graph, the far cover and
   * coastlines lose what is out of reach, and the detail cells far behind are
   * removed. Everything near the rider stays as it was.
   */
  async trimWorld(
    world: WorldData,
    proj: LocalProjection,
    hf: HeightField,
    gpxElev: GpxElevation | null,
    centerX: number,
    centerZ: number,
    keepRadius: number,
    seaRadius: number,
  ): Promise<void> {
    const refs = this.world;
    if (!refs) return;
    const graph = refs.graph;
    const land = refs.land;
    // Woods and fields: the far relief still colours the massif around the
    // rider, so the cover keeps a wider disc than the roads.
    land.retain(centerX, centerZ, Math.max(keepRadius, LAND_KEEP_RADIUS));

    // Coastlines far behind: the sea mask is rebuilt from those kept, and the
    // far relief learns again whether it stands on a coast or inland.
    const coastReach = keepRadius + 1200;
    const keptCoast = this.coastlines.filter((line) =>
      line.some((p) => Math.hypot(p.x - centerX, p.z - centerZ) <= coastReach),
    );
    if (keptCoast.length !== this.coastlines.length) {
      this.coastlines = keptCoast;
      const seaMask = SeaMask.build(
        keptCoast,
        (x, z) => hf.rawGroundAt(x, z),
        seaRadius + 300,
        160,
        centerX,
        centerZ,
      );
      this.seaMask = seaMask;
      this.terrain.setSeaMask(seaMask);
      this.sea.build(seaMask);
      this.sea.group.visible = true;
      this.distant.build(hf, proj, land, seaMask, centerX, centerZ);
    }

    // Building walls: only those around the rider still matter to the signs.
    refs.blocks = refs.blocks.filter((block) => {
      const gapX = Math.max(block.minX - centerX, 0, centerX - block.maxX);
      const gapZ = Math.max(block.minZ - centerZ, 0, centerZ - block.maxZ);
      return Math.hypot(gapX, gapZ) <= keepRadius;
    });

    // Buildings, trees, barriers and furniture of the cells far behind.
    this.details.prune(centerX, centerZ, keepRadius, world.roads);

    // Road levels, decks, bores, ramps and river beds of the pruned roads go
    // with them: the layers are rebuilt once from the kept roads, like a new
    // world but without touching the terrain chunks or the detail cells.
    hf.clearDecks();
    hf.clearTunnels();
    hf.clearShelf();
    hf.clearRamps();
    hf.setRivers(
      (world.waterways ?? [])
        .filter((way) => way.tags.waterway === 'river' || way.tags.waterway === 'canal')
        .map((way) => ({
          pts: way.coords.map((c) => proj.toWorld(c.lon, c.lat)),
          half: waterHalfWidth(way.tags),
        })),
    );
    this.roads.plan(graph, hf, gpxElev);
    await this.breathe();
    const under = buildUnderWorld(graph, world, proj, hf, land, this.seaMask);
    const built = this.bridges.build(graph, hf, under);
    hf.setDecks(built.decks);
    hf.setRamps(built.ramps);
    const bored = this.tunnels.build(graph, hf);
    hf.setTunnels(bored.spans);
    await this.breathe();
    await this.roads.build(graph, hf, () => this.breathe(), true, gpxElev);
    this.rails.build(world.railways ?? [], proj, hf, under);
    await this.breathe();

    // Pass panels and signs stand on the new heights and clear new walls.
    if (this.colData.length > 0) {
      this.cols.build(
        hf,
        proj,
        this.colRadius,
        this.colData,
        refs.blocks,
        this.colCenterX,
        this.colCenterZ,
      );
      this.colShown = this.colData;
    }
    this.clearSigns();
  }

  /** Hand the frame back so the ride keeps rendering between build steps. */
  private breathe(): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      // A hidden tab pauses rAF: the timeout keeps the build going anyway.
      requestAnimationFrame(finish);
      window.setTimeout(finish, 60);
    });
  }

  /**
   * Hedges read from the IGN orthophoto, added on top of the OSM barriers.
   * Returns the number of detail cells that were rebuilt.
   */
  setPhotoHedges(ways: RawWay[], proj: LocalProjection): number {
    if (!this.world) return 0;
    return this.details.addPhotoBarriers(ways, proj);
  }

  clearPhotoHedges(): void {
    if (!this.world) return;
    this.details.clearPhotoBarriers();
  }

  /** LiDAR HD height model for the detail layers built from now on. */
  setMnh(mnh: MnhField | null): void {
    this.mnh = mnh;
    this.details.setMnh(mnh);
  }

  /** Apply the MNH heights that arrived to the buildings and trees on screen. */
  applyMnh(): number {
    return this.details.applyMnh();
  }

  /** Fetch the far relief tiles while the rest of the region loads. */
  preloadDistant(center: { lon: number; lat: number }): void {
    this.distant.preload(center.lon, center.lat);
  }

  get roadGraph(): RoadGraph | null {
    return this.world?.graph ?? null;
  }

  get projection(): LocalProjection | null {
    return this.world?.proj ?? null;
  }

  get heightField(): HeightField | null {
    return this.world?.hf ?? null;
  }

  /**
   * Sky, sunlight, fog, rain or snow: everything the place's weather, hour and
   * season change. All of it is computed, so switching costs no download.
   */
  applyEnvironment(look: EnvLook): void {
    this.look = look;
    const sky = this.sky.material as THREE.ShaderMaterial;
    (sky.uniforms.topColor.value as THREE.Color).setHex(look.skyTop);
    (sky.uniforms.bottomColor.value as THREE.Color).setHex(look.skyBottom);
    (sky.uniforms.sunColor.value as THREE.Color).setHex(look.sunColor);
    const el = ((look.sunElevation * Math.PI) / 180);
    const az = ((look.sunAzimuth * Math.PI) / 180);
    (sky.uniforms.sunDir.value as THREE.Vector3)
      .set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el))
      .normalize();
    sky.uniforms.cloudCover.value = look.cloudCover;
    sky.uniforms.night.value = look.night;

    this.hemi.color.setHex(look.hemiSky);
    this.hemi.groundColor.setHex(look.hemiGround);

    this.sun.color.setHex(look.sunColor);
    // The moon lights the road at night but does not cast the sun's shadows.
    this.sun.castShadow = this.quality.shadows && look.sunIntensity > 0.5 && look.night < 0.5;

    this.fogBase.setHex(look.fogColor);
    this.applyTunnelLight();
    this.terrain.setEnvironment(look.snowCover, look.groundTint);
    this.distant.setEnvironment(look.snowCover, look.groundTint);
    this.details.setSeason(look.leafTint, look.snowCover);
    this.details.setNight(look.night);
    this.landmarks.setNight(look.night);
    this.weather.setMode(look.precipitation);
  }

  /**
   * Light and fog of the chosen look, dimmed by the tunnel the rider is in.
   * Outside a tunnel (`tunnelDark` = 0) the look is used as is.
   */
  private applyTunnelLight(): void {
    const look = this.look;
    const dark = this.tunnelDark;
    this.hemi.intensity = look.hemiIntensity * (1 - 0.82 * dark);
    this.sun.intensity = look.sunIntensity * (1 - 0.9 * dark);
    const fog = this.scene.fog as THREE.FogExp2;
    fog.color.copy(this.fogBase).lerp(this.tunnelFog, dark * 0.85);
    fog.density = look.fogDensity + 0.014 * dark;
    this.renderer.toneMappingExposure = look.exposure * (1 - 0.5 * dark);
  }

  /** Hand the nearest col's panels and rails to the layer (rebuilt later). */
  setCols(cols: ColInfo[]): void {
    this.colData = cols;
    if (!this.world || this.colShown === cols) return;
    this.cols.build(
      this.world.hf,
      this.world.proj,
      this.colRadius,
      cols,
      this.world.blocks,
      this.colCenterX,
      this.colCenterZ,
    );
    this.colShown = cols;
  }

  setQuality(quality: QualityPreset): void {
    this.quality = quality;
    this.terrain.setQuality(quality);
    this.details.setQuality(quality);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, quality.maxPixelRatio));
    this.renderer.shadowMap.enabled = quality.shadows;
    this.sun.castShadow = quality.shadows;
    const shadowSize = shadowMapSize(quality);
    this.sun.shadow.mapSize.set(shadowSize, shadowSize);
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null;
    this.applyEnvironment(this.look);
  }

  /** Direction panels standing beside their roads at the junction, one per option. */
  showSigns(options: DirectionOption[], spots: SignSpot[]): void {
    this.clearSigns();
    const shown = options.slice(0, spots.length);
    shown.forEach((option, index) => {
      const side = RideSide(option);
      const texture = makeSignTexture(ARROWS[side] ?? '↑', option.name, index === 0);
      const material = new THREE.SpriteMaterial({
        map: texture,
        transparent: true,
        depthWrite: false,
        depthTest: true,
      });
      const sprite = new THREE.Sprite(material);
      const spot = spots[index];
      sprite.position.set(spot.x, spot.y, spot.z);
      sprite.scale.set(SIGN_PANEL_WIDTH, SIGN_PANEL_HEIGHT, 1);
      this.signGroup.add(sprite);
    });
  }

  clearSigns(): void {
    for (const child of [...this.signGroup.children]) {
      this.signGroup.remove(child);
      const sprite = child as THREE.Sprite;
      sprite.material.map?.dispose();
      sprite.material.dispose();
    }
  }

  /**
   * Which direction panel stands under a screen point, or null. The panels are
   * the choice itself: tapping one takes that road, so no big overlay is needed.
   */
  pickSign(clientX: number, clientY: number): number | null {
    if (this.signGroup.children.length === 0) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(this.signGroup.children, false);
    if (hits.length === 0) return null;
    const index = this.signGroup.children.indexOf(hits[0].object);
    return index >= 0 ? index : null;
  }

  /** Rebuild the rider with new colours, height or wheel size. */
  setRiderProfile(profile: RiderProfile): void {
    this.riderFtpW = profile.ftpW;
    this.scene.remove(this.cyclist.group);
    this.cyclist.dispose();
    this.cyclist = new Cyclist(profile);
    this.cyclist.setCustomHelmet(this.riderHelmet);
    this.cyclist.setCustomGlasses(this.riderGlasses);
    this.cyclist.setJerseyTexture(this.riderJersey);
    this.cyclist.setSockTexture(this.riderSocks);
    this.scene.add(this.cyclist.group);
  }

  /** A downloaded helmet, kept so a rebuilt cyclist keeps wearing it. */
  setRiderHelmet(model: THREE.Object3D | null): void {
    this.riderHelmet = model;
    this.cyclist.setCustomHelmet(model);
  }

  /** Downloaded glasses, kept so a rebuilt cyclist keeps wearing them. */
  setRiderGlasses(model: THREE.Object3D | null): void {
    this.riderGlasses = model;
    this.cyclist.setCustomGlasses(model);
  }

  /** A downloaded jersey, kept so a rebuilt cyclist keeps wearing it. */
  setRiderJersey(texture: THREE.Texture | null): void {
    this.riderJersey = texture;
    this.cyclist.setJerseyTexture(texture);
  }

  /** Downloaded socks, kept so a rebuilt cyclist keeps wearing them. */
  setRiderSocks(texture: THREE.Texture | null): void {
    this.riderSocks = texture;
    this.cyclist.setSockTexture(texture);
  }

  update(dt: number, pose: RidePose, running: boolean, footDown = false): void {
    // A tunnel darkens the scene as the rider goes in, and brightens it again
    // at the far portal: the change is smoothed so it never snaps.
    const darkTarget = this.world ? this.world.hf.tunnelDarknessAt(pose.x, pose.z) : 0;
    const darkNext = this.tunnelDark + (darkTarget - this.tunnelDark) * Math.min(1, dt * 7);
    if (Math.abs(darkNext - this.tunnelDark) > 0.001) {
      this.tunnelDark = darkNext;
      this.applyTunnelLight();
    }
    // The road ribbon is drawn above the DEM: the wheels stand on the asphalt,
    // not on the terrain the asphalt hides.
    const y = pose.altitude + ROAD_LIFT + 0.004;
    this.cyclist.group.position.set(pose.x, y, pose.z);
    this.cyclist.group.rotation.y = (-pose.bearing * Math.PI) / 180;
    // Standing on the pedals: in the ramps and in a sprint, never when
    // coasting, stopped or at zero watts (a planted foot stays seated).
    const standing =
      running && !pose.coasting && pose.power > 0
        ? standTarget(pose.grade, pose.power, this.riderFtpW)
        : 0;
    this.cyclist.update(
      dt,
      0,
      this.lastDistance,
      pose.lean,
      Math.atan(pose.grade / 100),
      standing,
      !pose.coasting,
      footDown,
      pose.cadence,
      pose.power,
    );

    // Bar computer: the speed comes from the distance really covered, so it
    // follows the physics without a second speed source.
    const moved = this.lastDistance - this.barDistance;
    this.barDistance = this.lastDistance;
    if (dt > 0.001) {
      const kmh = Math.max(0, Math.min(120, (moved / dt) * 3.6));
      this.barSpeed += (kmh - this.barSpeed) * Math.min(1, dt * 4);
    }
    this.cyclist.setBarData(this.barSpeed, pose.power, pose.cadence, this.lastDistance / 1000);

    this.shadowPlane.position.set(pose.x, y, pose.z);
    this.shadowPlane.rotation.z = (-pose.bearing * Math.PI) / 180;
    const groundForShadow = this.world?.hf.at(pose.x, pose.z) ?? pose.altitude;
    this.shadowPlane.position.y = groundForShadow + ROAD_LIFT + 0.012;

    // The view the fingers set stays where they left it: only the Recentrer
    // button takes the camera back behind the rider.
    const glide = 1 - Math.exp(-10 * dt);
    this.orbit += (this.orbitWanted - this.orbit) * glide;
    this.tilt += (this.tiltWanted - this.tilt) * glide;
    this.zoom += (this.zoomWanted - this.zoom) * glide;

    this.updateCamera(dt, pose);
    this.sky.position.copy(this.camera.position);
    const skyMat = this.sky.material as THREE.ShaderMaterial;
    skyMat.uniforms.cloudTime.value += dt * 1.3;

    // The sun follows its real bearing and height, and the shadow frustum stays
    // around the rider.
    this.placeSun(pose, y);
    this.weather.update(
      dt,
      this.camera.position.x,
      this.camera.position.y + 6,
      this.camera.position.z,
    );

    if (this.world) {
      this.photoX = pose.x;
      this.photoZ = pose.z;
      this.terrain.update(pose.x, pose.z);
      this.details.update(pose.x, pose.z, dt);
      this.sea.update(dt);
      // The far relief starts where the near ground really stops: reduced
      // quality shrinks the terrain reach, and the fixed hole let the sky show.
      this.distant.update(pose.x, pose.z, this.terrain.coverageRadius);
      this.refreshClosePhoto(pose.x, pose.z, false);
      this.refreshSharpPhoto(pose.x, pose.z, false);
      this.refreshGroundPhoto(pose.x, pose.z, false);
      this.refreshMidPhoto(pose.x, pose.z, false);
    }
    this.cols.update(pose.x, pose.z, dt);

    if (!running) {
      this.lastGroundY = y;
    }
    void this.lastGroundY;
  }

  private placeSun(pose: RidePose, ground: number): void {
    const elevation = Math.max(0.14, (this.look.sunElevation * Math.PI) / 180);
    const azimuth = (this.look.sunAzimuth * Math.PI) / 180;
    const distance = 210;
    this.sun.position.set(
      pose.x + Math.sin(azimuth) * Math.cos(elevation) * distance,
      ground + Math.sin(elevation) * distance,
      pose.z - Math.cos(azimuth) * Math.cos(elevation) * distance,
    );
    this.sun.target.position.set(pose.x, ground, pose.z);
    this.sun.target.updateMatrixWorld();
  }

  private updateCamera(dt: number, pose: RidePose): void {
    if (this.view === 'handlebar') {
      this.barCamera(pose);
      return;
    }
    const rad = (pose.bearing * Math.PI) / 180 + this.orbit;
    const fx = Math.sin(rad);
    const fz = -Math.cos(rad);
    const s = this.settings;
    // The camera swings on a sphere around the rider: `s.pitch` is the resting
    // elevation, `this.tilt` the part the finger drives. The look target keeps
    // only the resting angle, so sliding down really lifts the camera over the
    // rider and sliding up really brings it down: one effect, not two that
    // cancel each other out.
    const restPitch = (s.pitch * Math.PI) / 180;
    // The pinch is a view, not a setting: it scales the chase camera only.
    // It also lowers the camera as it comes in, so the close view sits at the
    // rider's height instead of looking down on him; zooming out lifts it.
    // Never inside the rider, even with a short "recul" set in the settings.
    // Close in, the camera may touch the rider's back, but never his face: in
    // front of him it keeps a metre and a half, or his head leaves the frame.
    const distance = Math.max(
      0.7 + 0.45 * (1 - Math.cos(this.orbit)),
      s.distance * this.zoom,
    );
    // Close in, the eye stays high enough to look over the rider's back instead
    // of staring at his hips. Pulling back never lifts it: the height setting
    // stays the height of the eye, whatever the pinch did.
    const height = s.height * (this.zoom < 1 ? 0.8 + 0.2 * this.zoom : 1);
    // Close in, the camera also steps aside: the rider takes the right of the
    // frame, and the road ahead stays in view on the left.
    const side = 0.45 * Math.max(0, 1 - this.zoom);
    const rightX = -fz;
    const rightZ = fx;

    const anchorY = pose.altitude + 1.35;
    const wantedX = pose.x - fx * distance + rightX * side;
    const wantedZ = pose.z - fz * distance + rightZ * side;
    // The height setting is the height of the eye. The vertical slide moves the
    // aim only (below), so it never lifts the camera above what the rider chose.
    let wantedY =
      pose.altitude + height + Math.tan(restPitch) * distance * 0.35;

    // Never clip through the ground behind the rider. The eye may come down to
    // the height of the wheel.
    const groundBehind = this.world?.hf.at(wantedX, wantedZ);
    const groundHere = this.world?.hf.at(pose.x, pose.z) ?? pose.altitude;
    wantedY = Math.max(wantedY, Math.max(groundBehind ?? groundHere, groundHere) + 0.35);

    // Inspecting the rider (dragged, twisted or zoomed in) lets the camera fly
    // through the scenery: a wall must not hide the model. The chase view, at
    // rest, still never crosses one.
    const inspecting =
      this.touched ||
      Math.abs(this.orbit) > 0.02 ||
      Math.abs(this.tilt) > 0.02 ||
      this.zoom < 0.995;
    const desired = inspecting
      ? { x: wantedX, y: wantedY, z: wantedZ }
      : this.clampCamera(pose.x, anchorY, pose.z, wantedX, wantedY, wantedZ);
    const desiredX = desired.x;
    const desiredY = desired.y;
    const desiredZ = desired.z;

    // The aim sits far up the road: the rider stays in the lower part of the
    // frame, and the road ahead keeps the rest of it. The vertical slide raises
    // or lowers that aim, so sliding up really shows more road and sky.
    // Orbiting, the aim comes back onto the rider, or he would turn out of the
    // frame; a close pinch keeps most of the road ahead.
    const ahead =
      (9 + s.distance * 0.7) *
      Math.max(0.05, Math.cos(this.orbit)) *
      Math.max(0.4, Math.min(1, this.zoom + 0.3));

    const lookX = pose.x + fx * ahead + rightX * side * 0.4;
    // Beside or in front of him, the aim drops onto the rider himself.
    const lookY =
      pose.altitude +
      1.35 +
      0.2 * Math.max(0, Math.cos(this.orbit)) +
      this.tilt * 4.5;
    const lookZ = pose.z + fz * ahead + rightZ * side * 0.4;

    if (!this.camInitialised) {
      this.camera.position.set(desiredX, desiredY, desiredZ);
      this.camLook.set(lookX, lookY, lookZ);
      this.camInitialised = true;
    } else {
      const lambda = 7;
      const k = 1 - Math.exp(-lambda * dt);
      this.camera.position.x += (desiredX - this.camera.position.x) * k;
      this.camera.position.y += (desiredY - this.camera.position.y) * k;
      this.camera.position.z += (desiredZ - this.camera.position.z) * k;

      const lk = 1 - Math.exp(-9 * dt);
      this.camLook.x += (lookX - this.camLook.x) * lk;
      this.camLook.y += (lookY - this.camLook.y) * lk;
      this.camLook.z += (lookZ - this.camLook.z) * lk;
    }

    // The smoothing above lags behind a fast turn: hard-clamp the final
    // position too, so a wall is never crossed even for a few frames.
    if (!inspecting) {
      const safe = this.clampCamera(
        pose.x,
        anchorY,
        pose.z,
        this.camera.position.x,
        this.camera.position.y,
        this.camera.position.z,
      );
      this.camera.position.set(safe.x, safe.y, safe.z);
    }

    this.camera.lookAt(this.camLook);
    this.applyLens(CHASE_NEAR);
  }

  /**
   * The handlebar view: the camera is bolted to the frame, so the bar, the
   * hoods and the road ahead stay in the same frame. It takes the bike's
   * heading, its pitch on the slope and its lean in a bend: in a turn the
   * view banks with the handlebar and the horizon tilts, and on a climb it
   * looks up with the bar. Nothing is smoothed, or the bar would swim under
   * the eyes at every bump. The vertical slide tilts the gaze, as in the
   * chase view.
   */
  private barCamera(pose: RidePose): void {
    const rad = (pose.bearing * Math.PI) / 180;
    // Same order as the cyclist's groups: yaw, then pitch on the slope, then
    // the frame's roll (lean plus the rocking of a rider out of the saddle).
    const frame = new THREE.Quaternion()
      .setFromEuler(new THREE.Euler(this.cyclist.barPitch, 0, 0))
      .multiply(
        new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, this.cyclist.barRoll)),
      )
      .premultiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -rad, 0)));
    // The bike stands on the road ribbon, which lies ROAD_LIFT above the DEM:
    // the eye takes the same lift, or it would sit at the height of the bar.
    const eye = new THREE.Vector3(0, BAR_EYE_HEIGHT, -BAR_EYE_AHEAD).applyQuaternion(frame);
    this.camera.position.set(
      pose.x + eye.x,
      pose.altitude + ROAD_LIFT + eye.y,
      pose.z + eye.z,
    );
    // The finger raises or lowers the eyes in this view too: sliding up lifts
    // the look to the sky, sliding down brings it onto the road just in front
    // of the wheel. The bar and the hands stay in the frame either way.
    const pitch = Math.max(-0.35, Math.min(0.9, BAR_PITCH - this.tilt * 0.7));
    this.camera.quaternion
      .copy(frame)
      .multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(-pitch, 0, 0)));
    // Keep the chase aim on the same spot, so leaving this view never snaps.
    const look = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    this.camLook.copy(this.camera.position).addScaledVector(look, BAR_LOOK_AHEAD);
    this.camInitialised = true;
    // The bar view keeps the field of view the rider chose, and its near plane
    // must not cut the forearms: they pass within a few centimetres of the eye.
    this.applyLens(BAR_NEAR);
  }

  /** The field of view of the settings and the near plane, on the camera. */
  private applyLens(near: number): void {
    let changed = false;
    if (Math.abs(this.camera.fov - this.settings.fov) > 0.05) {
      this.camera.fov = this.settings.fov;
      changed = true;
    }
    if (this.camera.near !== near) {
      this.camera.near = near;
      changed = true;
    }
    if (changed) this.camera.updateProjectionMatrix();
  }

  /**
   * Shorten the rider -> camera segment when a building stands in the way, so
   * the camera slides in front of the façade instead of ending up inside it.
   */
  private clampCamera(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
  ): { x: number; y: number; z: number } {
    return this.details.clampView(ax, ay, az, bx, by, bz);
  }

  /** A finger lands on the 3D view: the camera flies freely until it leaves. */
  holdFreely(): void {
    this.touched = true;
  }

  /** The last finger leaves: the chase camera keeps out of the walls again. */
  releaseFreely(): void {
    this.touched = false;
  }

  /** Twist of two fingers: turn the view around the cyclist. */
  orbitBy(delta: number): void {
    this.orbitWanted += delta;
    // A turn is never blocked: past half a turn the two angles are rebased by
    // a whole turn together, so the camera keeps its place and the finger can
    // keep going round the rider instead of stopping in front of him.
    if (Math.abs(this.orbitWanted) > Math.PI) {
      const turns = Math.round(this.orbitWanted / (Math.PI * 2));
      this.orbitWanted -= turns * Math.PI * 2;
      this.orbit -= turns * Math.PI * 2;
    }
  }

  /**
   * One finger sliding on the 3D view: sideways turns around the cyclist, up
   * and down moves the eye itself. Sliding up raises the camera, sliding down
   * drops it, as the height slider does: the view does not stop on a short
   * tilt. In the handlebar view the same slide only tilts the gaze.
   */
  dragView(dx: number, dy: number): void {
    this.orbitBy(dx * 0.011);
    if (this.view === 'handlebar') {
      this.tiltWanted = Math.max(-0.7, Math.min(0.7, this.tiltWanted - dy * 0.004));
      return;
    }
    this.liftBy(-dy * 0.9);
  }

  /**
   * Two fingers sliding up or down together: the camera rises or drops, as the
   * height slider does. The rider keeps the distance the pinch set.
   */
  liftBy(pixels: number): void {
    if (this.view === 'handlebar') return;
    const next = Math.max(0.3, Math.min(6, this.settings.height + pixels * 0.016));
    if (Math.abs(next - this.settings.height) < 1e-3) return;
    this.settings = { ...this.settings, height: next };
    this.onCameraChange?.(this.settings);
  }

  /** A pinch with two fingers begins: its moves belong to one gesture. */
  beginPinch(): void {
    this.barLeft = false;
    this.pinchAtClose = false;
    this.pinchSqueeze = 1;
  }

  /**
   * Pinch of two fingers: 1 keeps the distance, below 1 comes closer, above 1
   * pulls back. The rider stays in view from behind and from the front; once
   * the camera is at the closest view, a good squeeze on takes the handlebar.
   * A pull of the fingers in the handlebar view brings the chase camera back.
   */
  zoomBy(factor: number): void {
    if (this.view === 'handlebar') {
      // The pinch that just arrived here is over: a new one brings the chase.
      if (this.barLeft) return;
      const next = Math.min(CHASE_ZOOM_FAR, this.zoomWanted * factor);
      if (next >= BAR_ZOOM_BACK) {
        this.barLeft = true;
        this.setView('chase');
        this.onViewChange?.('chase');
      } else {
        this.zoomWanted = next;
      }
      return;
    }
    if (this.barLeft) return;
    // Close enough to the rider, a pinch that keeps squeezing steps onto the
    // bar: a small twist of the fingers never swaps the view.
    if (this.zoomWanted <= CHASE_ZOOM_NEAR + 0.03 && factor < 1) this.pinchAtClose = true;
    if (this.pinchAtClose) {
      this.pinchSqueeze *= factor;
      if (this.pinchSqueeze <= 0.7) {
        this.setView('handlebar');
        this.onViewChange?.('handlebar');
        return;
      }
    } else {
      this.pinchSqueeze = 1;
    }
    this.zoomWanted = Math.max(
      CHASE_ZOOM_NEAR,
      Math.min(CHASE_ZOOM_FAR, this.zoomWanted * factor),
    );
  }

  /**
   * Chase camera or handlebar view. The gesture angles are cleared, so the new
   * view starts square behind the rider instead of keeping an old drag.
   */
  setView(view: CameraView): void {
    if (this.view === view) return;
    this.view = view;
    this.recentre();
  }

  get currentView(): CameraView {
    return this.view;
  }

  /** Back to the resting chase view, without waiting and without a snap. */
  recentre(): void {
    this.orbitWanted = 0;
    this.tiltWanted = 0;
    this.zoomWanted = 1;
    this.barLeft = true;
  }

  setCameraSettings(settings: Partial<CameraSettings>): void {
    this.settings = { ...this.settings, ...settings };
    if (this.settings.fov) {
      this.camera.fov = this.settings.fov;
      this.camera.updateProjectionMatrix();
    }
  }

  private lastDistance = 0;
  setDistance(distance: number): void {
    this.lastDistance = distance;
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }

  tick(): number {
    return Math.min(this.clock.getDelta(), 0.1);
  }

  resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  /**
   * Free the streamed world while the rider is on the start screen or the
   * summary. Keeping it alive kept terrain, buildings, trees and their GPU
   * buffers in memory between rides, and a new region then built a second
   * world on top of the old one.
   */
  releaseWorld(): void {
    if (!this.world) return;
    this.clearWorld();
    this.world = null;
    this.seaMask = null;
    this.coastlines = [];
    this.colData = [];
    this.colRadius = 0;
    this.colCenterX = 0;
    this.colCenterZ = 0;
    this.tunnelDark = 0;
    this.distant.clear();
    this.sea.clear();
    this.applyTunnelLight();
  }

  /**
   * Vue satellite : montre ou coupe la photo aérienne posée sur le décor.
   * Coupée, le sol, les routes et le relief lointain reprennent leurs couleurs
   * procédurales, les chargements en cours sont annulés et plus aucune tuile
   * photo n'est demandée tant qu'elle n'est pas rallumée.
   */
  setPhotoVisible(on: boolean): void {
    if (on === this.photoOn) return;
    this.photoOn = on;
    if (on) {
      this.distant.setPhotoVisible(true, this.world?.proj ?? null);
      if (this.world) {
        this.refreshClosePhoto(this.photoX, this.photoZ, true);
        this.refreshSharpPhoto(this.photoX, this.photoZ, true);
        this.refreshGroundPhoto(this.photoX, this.photoZ, true);
        this.refreshMidPhoto(this.photoX, this.photoZ, true);
      }
      return;
    }
    this.groundPhoto.reset();
    this.closePhoto.reset();
    this.sharpPhoto.reset();
    this.midPhoto.reset();
    this.distant.setPhotoVisible(false);
    if (!this.world) return;
    this.terrain.setGroundPhoto(null);
    this.terrain.setClosePhoto(null);
    this.terrain.setSharpPhoto(null);
    this.terrain.setMidPhoto(null);
    this.roads.setGroundPhoto(null);
    this.roads.setClosePhoto(null);
    this.roads.setSharpPhoto(null);
    this.roads.setMidPhoto(null);
    this.distant.setMidPhoto(null);
  }

  /**
   * Follow the rider with the close photo draped on the ground at his feet.
   * Each new canvas also feeds the road-marking scan: the priority signs of
   * the junctions come from the STOP and give-way lines painted on the road.
   */
  private refreshClosePhoto(x: number, z: number, force: boolean): void {
    if (!this.photoOn) return;
    const world = this.world;
    if (!world) return;
    this.closePhoto.update(world.proj, x, z, force, (view) => {
      this.terrain.setClosePhoto(view);
      this.roads.setClosePhoto(view);
      this.markJunctionSigns(view);
    });
  }

  /** Read the painted road markings of the close photo and set the junction signs. */
  private markJunctionSigns(view: GroundPhotoView): void {
    const world = this.world;
    const image = view.texture.image as HTMLCanvasElement | null;
    if (!world || !image) return;
    const ctx = image.getContext('2d');
    if (!ctx) return;
    let pixels: ImageData;
    try {
      pixels = ctx.getImageData(0, 0, image.width, image.height);
    } catch {
      return;
    }
    const cx = view.x0 + view.span / 2;
    const cz = view.z0 + view.span / 2;
    const signs = detectMarkingSigns(
      pixels,
      view.x0,
      view.z0,
      view.span,
      world.graph,
      cx,
      cz,
      view.span * 0.45,
    );
    this.details.setMarkingSigns(signs);
  }

  /**
   * Follow the rider with the sharp photo (z18, 512 m) between the close-up
   * and the near photo. Each new canvas also feeds the crown scan: 3D trees
   * stand where the photo shows trees.
   */
  private refreshSharpPhoto(x: number, z: number, force: boolean): void {
    if (!this.photoOn) return;
    const world = this.world;
    if (!world) return;
    this.sharpPhoto.update(world.proj, x, z, force, (view) => {
      this.terrain.setSharpPhoto(view);
      this.roads.setSharpPhoto(view);
      this.plantPhotoTrees(view);
    });
  }

  /** Plant 3D trees on the dark green crowns of the sharp photo. */
  private plantPhotoTrees(view: GroundPhotoView): void {
    const image = view.texture.image as HTMLCanvasElement | null;
    if (!image) return;
    const trees = detectPhotoTrees(image, view.x0, view.z0, view.span);
    this.details.setPhotoTrees(trees);
  }

  /** Follow the rider with the aerial photo draped on the near ground. */
  private refreshGroundPhoto(x: number, z: number, force: boolean): void {
    if (!this.photoOn) return;
    const world = this.world;
    if (!world) return;
    this.groundPhoto.update(world.proj, x, z, force, (view) => {
      this.terrain.setGroundPhoto(view);
      this.roads.setGroundPhoto(view);
    });
  }

  /** Follow the rider with the mid photo shared by the ground and the massifs. */
  private refreshMidPhoto(x: number, z: number, force: boolean): void {
    if (!this.photoOn) return;
    const world = this.world;
    if (!world) return;
    this.midPhoto.update(world.proj, x, z, force, (view) => {
      this.terrain.setMidPhoto(view);
      this.distant.setMidPhoto(view);
      this.roads.setMidPhoto(view);
    });
  }

  private clearWorld(): void {
    this.groundPhoto.reset();
    this.closePhoto.reset();
    this.sharpPhoto.reset();
    this.midPhoto.reset();
    this.distant.setMidPhoto(null);
    this.scene.remove(
      this.terrain.group,
      this.roads.group,
      this.details.group,
      this.bridges.group,
      this.tunnels.group,
      this.rails.group,
    );
    this.terrain.dispose();
    this.roads.destroy();
    this.bridges.dispose();
    this.tunnels.dispose();
    this.rails.destroy();
    this.details.dispose();
    this.landmarks.dispose();
    this.cols.clear();
    this.colShown = null;
    this.clearSigns();
    this.roads = new RoadLayer();
    this.rails = new RailLayer();
    this.tunnels = new TunnelLayer();
  }

  dispose(): void {
    this.clearWorld();
    this.scene.remove(this.landmarks.group, this.cols.group);
    this.landmarks.dispose();
    this.cols.dispose();
    this.cyclist.dispose();
    this.renderer.dispose();
  }

  get diagnostic(): string {
    return `chunks=${this.terrain.loadedChunks} cells=${this.details.loadedCells}`;
  }
}

function RideSide(option: DirectionOption): string {
  if (Math.abs(option.delta) < 30) return 'straight';
  if (Math.abs(option.delta) > 150) return 'uturn';
  return option.delta < 0 ? 'left' : 'right';
}

function makeShadowTexture(): THREE.Texture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, 'rgba(0,0,0,0.55)');
  gradient.addColorStop(0.6, 'rgba(0,0,0,0.22)');
  gradient.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function makeSignTexture(arrow: string, label: string, highlight: boolean): THREE.CanvasTexture {
  const w = 512;
  const h = 160;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  const radius = 26;
  ctx.beginPath();
  ctx.roundRect(4, 4, w - 8, h - 8, radius);
  ctx.fillStyle = highlight ? 'rgba(18, 52, 26, 0.94)' : 'rgba(16, 30, 24, 0.9)';
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = highlight ? '#b6f24a' : 'rgba(255,255,255,0.55)';
  ctx.stroke();

  ctx.fillStyle = highlight ? '#c6ff5f' : '#eaf3ea';
  ctx.font = 'bold 84px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(arrow, 34, h / 2 + 2);

  ctx.font = 'bold 42px system-ui, sans-serif';
  ctx.fillStyle = '#f2f7f2';
  const text = label.length > 16 ? `${label.slice(0, 15)}…` : label;
  ctx.fillText(text, 140, h / 2 - 2);

  if (highlight) {
    ctx.font = '600 22px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(198, 255, 95, 0.85)';
    ctx.fillText('tout droit', 140, h / 2 + 34);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}
