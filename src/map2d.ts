// MapLibre 2D map, synchronised with the 3D world: real basemap, loaded roads,
// intersections, tracked path and the rider marker.

import * as maplibregl from 'maplibre-gl';
import type { Feature, FeatureCollection } from 'geojson';
import {
  MAP_ATTRIBUTION,
  MAP_ORTHO_ATTRIBUTION,
  MAP_ORTHO_TILES,
  MAP_RASTER_TILES,
} from './config';
import { LocalProjection } from './geo';
import { RoadGraph } from './graph';

// MapLibre 6 runs its GeoJSON and tile work in a separate worker file that the
// bundler cannot inline: without this URL the worker never answers and every
// GeoJSON layer (roads, trace, imported track) stays invisible. The copy lives
// in `public/maplibre`, so it follows the deployment base path.
maplibregl.setWorkerUrl(`${import.meta.env.BASE_URL}maplibre/maplibre-gl-worker.mjs`);

export interface MapViewOptions {
  lon: number;
  lat: number;
  zoom: number;
  onClick?: (lon: number, lat: number) => void;
  showAttribution?: boolean;
}

function rasterStyle(): maplibregl.StyleSpecification {
  return {
    version: 8,
    sources: {
      // The same tiles, but stopped at a low zoom: MapLibre stretches them
      // under the sharp basemap. A move towards a place whose tiles are still
      // downloading then shows a blurred map sliding in, instead of the black
      // of an empty canvas. One low-zoom tile covers a whole region, so it
      // arrives long before the zoomed-in tiles it backs.
      backdrop: {
        type: 'raster',
        tiles: [MAP_RASTER_TILES],
        tileSize: 256,
        maxzoom: 7,
      },
      basemap: {
        type: 'raster',
        tiles: [MAP_RASTER_TILES],
        tileSize: 256,
        attribution: MAP_ATTRIBUTION,
        maxzoom: 19,
      },
      // Photo aérienne IGN BD ORTHO, cachée tant que le plan OSM reste choisi.
      // Les deux jeux de tuiles vivent dans le même style : basculer ne fait
      // que changer leur visibilité, les calques de route et de trace restent.
      aerialBackdrop: {
        type: 'raster',
        tiles: [MAP_ORTHO_TILES],
        tileSize: 256,
        maxzoom: 7,
      },
      aerialBasemap: {
        type: 'raster',
        tiles: [MAP_ORTHO_TILES],
        tileSize: 256,
        attribution: MAP_ORTHO_ATTRIBUTION,
        maxzoom: 19,
      },
    },
    layers: [
      {
        id: 'backdrop',
        type: 'raster',
        source: 'backdrop',
        paint: { 'raster-saturation': -0.1 },
      },
      {
        id: 'aerial-backdrop',
        type: 'raster',
        source: 'aerialBackdrop',
        layout: { visibility: 'none' },
      },
      {
        id: 'basemap',
        type: 'raster',
        source: 'basemap',
        paint: { 'raster-saturation': -0.1 },
      },
      {
        id: 'aerial-basemap',
        type: 'raster',
        source: 'aerialBasemap',
        layout: { visibility: 'none' },
      },
    ],
  };
}

/** Button on the 2D map: OSM plan (default) or IGN BD ORTHO aerial photo. */
class AerialToggle implements maplibregl.IControl {
  private container = document.createElement('div');
  private button: HTMLButtonElement | null = null;
  private aerial = false;

  constructor(private onToggle: (aerial: boolean) => void) {}

  onAdd(): HTMLElement {
    this.container.className = 'maplibregl-ctrl maplibregl-ctrl-aerial';
    const button = document.createElement('button');
    button.type = 'button';
    button.addEventListener('click', () => {
      this.aerial = !this.aerial;
      this.refresh();
      this.onToggle(this.aerial);
    });
    this.button = button;
    this.container.append(button);
    this.refresh();
    return this.container;
  }

  onRemove(): void {
    this.container.remove();
    this.button = null;
  }

  private refresh(): void {
    const button = this.button;
    if (!button) return;
    button.textContent = this.aerial ? 'Plan OSM' : 'Photo aérienne';
    button.title = this.aerial
      ? 'Revenir au plan OpenStreetMap'
      : 'Afficher la photo aérienne IGN BD ORTHO';
    button.setAttribute('aria-pressed', String(this.aerial));
  }
}

const emptyCollection = (): FeatureCollection => ({ type: 'FeatureCollection', features: [] });

export class MapView {
  readonly map: maplibregl.Map;
  private ready = false;
  private pending: Array<() => void> = [];
  private marker: maplibregl.Marker | null = null;
  private pickMarker: maplibregl.Marker | null = null;
  private destinationMarker: maplibregl.Marker | null = null;
  private arrow: HTMLElement | null = null;
  private followUntil = 0;
  private lastFollow = 0;
  private revealToken = 0;

  constructor(
    container: HTMLElement,
    private options: MapViewOptions,
  ) {
    this.map = new maplibregl.Map({
      container,
      style: rasterStyle(),
      center: [options.lon, options.lat],
      zoom: options.zoom,
      dragRotate: false,
      pitchWithRotate: false,
      attributionControl: false,
      fadeDuration: 120,
      // A map is a second WebGL view: keep its tile textures and its canvas
      // small on phones (DPR 3 draws nine times the pixels of DPR 1).
      maxTileCacheSize: 32,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    });
    this.map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    this.map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    this.map.addControl(new AerialToggle((aerial) => this.setAerial(aerial)), 'bottom-left');

    if (options.onClick) {
      this.map.on('click', (event: maplibregl.MapMouseEvent) => {
        options.onClick!(event.lngLat.lng, event.lngLat.lat);
      });
    }
    this.map.on('dragstart', () => {
      this.followUntil = performance.now() + 12_000;
      // The rider has the map in hand: stop any reveal still travelling.
      this.revealToken++;
    });

    this.map.on('load', () => {
      this.ready = true;
      this.initLayers();
      for (const fn of this.pending.splice(0)) fn();
    });
  }

  onReady(fn: () => void): void {
    if (this.ready) fn();
    else this.pending.push(fn);
  }

  /** Show the OSM plan or the aerial photo; attribution follows the visible layer. */
  private setAerial(aerial: boolean): void {
    this.onReady(() => {
      for (const id of ['backdrop', 'basemap']) {
        this.map.setLayoutProperty(id, 'visibility', aerial ? 'none' : 'visible');
      }
      for (const id of ['aerial-backdrop', 'aerial-basemap']) {
        this.map.setLayoutProperty(id, 'visibility', aerial ? 'visible' : 'none');
      }
    });
  }

  private initLayers(): void {
    this.map.addSource('network', { type: 'geojson', data: emptyCollection() });
    this.map.addLayer({
      id: 'network-line',
      type: 'line',
      source: 'network',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': '#38e1ff',
        'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 16, 2.4],
        'line-opacity': 0.55,
      },
    });

    // Imported GPX track: the planned route, under the ridden trace so the part
    // already covered stays readable.
    this.map.addSource('route', { type: 'geojson', data: emptyCollection() });
    // Casing under the track: on the OSM raster, an orange line alone is lost
    // between the paths and the fields.
    this.map.addLayer({
      id: 'route-casing',
      type: 'line',
      source: 'route',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': '#3a1a00',
        'line-width': ['interpolate', ['linear'], ['zoom'], 11, 4.5, 16, 8.5, 18, 12],
        'line-opacity': 0.55,
      },
    });
    this.map.addLayer({
      id: 'route-line',
      type: 'line',
      source: 'route',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': '#ff9f1c',
        'line-width': ['interpolate', ['linear'], ['zoom'], 11, 2.4, 16, 5.5, 18, 8.5],
        'line-opacity': 0.95,
        'line-dasharray': [2.5, 1.5],
      },
    });
    this.map.addLayer({
      id: 'route-ends',
      type: 'circle',
      source: 'route',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 4, 16, 7],
        'circle-color': ['match', ['get', 'kind'], 'start', '#b6f24a', '#ff4d4d'],
        'circle-stroke-width': 2,
        'circle-stroke-color': '#0b0f14',
      },
    });

    this.map.addSource('track', { type: 'geojson', data: emptyCollection() });
    this.map.addLayer({
      id: 'track-line',
      type: 'line',
      source: 'track',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': '#b6f24a',
        'line-width': ['interpolate', ['linear'], ['zoom'], 12, 2, 17, 5],
        'line-opacity': 0.95,
      },
    });

    this.map.addSource('junctions', { type: 'geojson', data: emptyCollection() });
    this.map.addLayer({
      id: 'junctions-dot',
      type: 'circle',
      source: 'junctions',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 1.6, 17, 4],
        'circle-color': '#ffd166',
        'circle-opacity': 0.75,
        'circle-stroke-width': 1,
        'circle-stroke-color': '#0b0f14',
      },
    });
  }

  setRoads(graph: RoadGraph, proj: LocalProjection): void {
    this.onReady(() => {
      const features: Feature[] = [];
      for (const edge of graph.edges) {
        const coords = edge.pts.map((p) => {
          const geo = proj.toGeo(p.x, p.z);
          return [geo.lon, geo.lat];
        });
        features.push({
          type: 'Feature',
          properties: { name: edge.name, highway: edge.highway },
          geometry: { type: 'LineString', coordinates: coords },
        });
      }
      const source = this.map.getSource('network') as maplibregl.GeoJSONSource | undefined;
      source?.setData({ type: 'FeatureCollection', features });

      const junctions: Feature[] = graph.junctionNodes().map((node) => ({
        type: 'Feature',
        properties: {},
        geometry: { type: 'Point', coordinates: [node.geo.lon, node.geo.lat] },
      }));
      const junctionSource = this.map.getSource('junctions') as maplibregl.GeoJSONSource | undefined;
      junctionSource?.setData({ type: 'FeatureCollection', features: junctions });
    });
  }

  setTrack(points: Array<[number, number]>): void {
    this.onReady(() => {
      const source = this.map.getSource('track') as maplibregl.GeoJSONSource | undefined;
      if (!source) return;
      source.setData({
        type: 'FeatureCollection',
        features:
          points.length > 1
            ? [
                {
                  type: 'Feature',
                  properties: {},
                  geometry: { type: 'LineString', coordinates: points },
                },
              ]
            : [],
      });
    });
  }

  /**
   * Draw the imported GPX track over the basemap, with its start and end: shown
   * on the start screen before leaving and on the ride map all along the ride.
   * `fit` frames the whole track (start screen), otherwise the ride map keeps
   * following the rider.
   */
  showRoute(points: Array<[number, number]>, fit = false): void {
    this.onReady(() => {
      const source = this.map.getSource('route') as maplibregl.GeoJSONSource | undefined;
      if (!source) return;
      const features: Feature[] = [];
      if (points.length > 1) {
        features.push({
          type: 'Feature',
          properties: {},
          geometry: { type: 'LineString', coordinates: points },
        });
      }
      if (points.length > 0) {
        features.push({
          type: 'Feature',
          properties: { kind: 'start' },
          geometry: { type: 'Point', coordinates: points[0] },
        });
        features.push({
          type: 'Feature',
          properties: { kind: 'end' },
          geometry: { type: 'Point', coordinates: points[points.length - 1] },
        });
      }
      source.setData({ type: 'FeatureCollection', features });
      if (fit && points.length > 1) {
        const bounds = new maplibregl.LngLatBounds();
        for (const point of points) bounds.extend(point);
        // Keep the trace beside the start-screen panel: on the left of a wide
        // screen, above the bottom strip on a narrow one.
        const pad = 24;
        const box = document.querySelector('.picker')?.getBoundingClientRect();
        let padding: number | maplibregl.PaddingOptions = pad;
        if (box && box.right < window.innerWidth * 0.75) {
          padding = { top: pad, bottom: pad, right: pad, left: Math.round(box.right + pad) };
        } else if (box && window.innerHeight - box.bottom > 140) {
          padding = { top: Math.round(box.bottom + 12), bottom: pad, right: pad, left: pad };
        }
        this.map.fitBounds(bounds, { padding, maxZoom: 15, duration: 700 });
      }
    });
  }

  clearRoute(): void {
    this.onReady(() => {
      const source = this.map.getSource('route') as maplibregl.GeoJSONSource | undefined;
      source?.setData(emptyCollection());
    });
  }

  setRider(lon: number, lat: number, bearing: number): void {
    this.onReady(() => {
      if (!this.marker) {
        const element = document.createElement('div');
        element.className = 'rider-marker';
        const dot = document.createElement('div');
        dot.className = 'dot';
        const arrow = document.createElement('div');
        arrow.className = 'arrow';
        arrow.textContent = '▲';
        element.append(arrow, dot);
        this.arrow = arrow;
        this.marker = new maplibregl.Marker({ element, anchor: 'center' })
          .setLngLat([lon, lat])
          .addTo(this.map);
      } else {
        this.marker.setLngLat([lon, lat]);
      }
      if (this.arrow) this.arrow.style.transform = `rotate(${bearing}deg)`;

      const now = performance.now();
      if (now < this.followUntil) return;
      if (now - this.lastFollow > 500) {
        this.lastFollow = now;
        this.map.easeTo({ center: [lon, lat], duration: 400 });
      }
    });
  }

  /** Red flag of the chosen destination, on the start screen and the ride map. */
  setDestination(lon: number, lat: number): void {
    this.onReady(() => {
      if (!this.destinationMarker) {
        const element = document.createElement('div');
        element.className = 'dest-marker';
        element.textContent = '🏁';
        element.setAttribute('aria-label', 'Destination');
        this.destinationMarker = new maplibregl.Marker({ element, anchor: 'center' })
          .setLngLat([lon, lat])
          .addTo(this.map);
      } else {
        this.destinationMarker.setLngLat([lon, lat]);
      }
    });
  }

  clearDestination(): void {
    this.onReady(() => {
      this.destinationMarker?.remove();
      this.destinationMarker = null;
    });
  }

  /**
   * Marker used on the start screen to show the chosen departure point, with
   * the arrow of the departure sense when its bearing is known (degrees from
   * north; null keeps the plain dot).
   */
  setPick(lon: number, lat: number, bearing: number | null = null): void {
    this.onReady(() => {
      if (!this.pickMarker) {
        const element = document.createElement('div');
        element.className = 'pick-marker';
        element.innerHTML =
          '<svg class="pick-arrow" viewBox="0 0 64 64" width="64" height="64" aria-hidden="true">' +
          '<path d="M32 1 L60 26 L41 22 L41 40 L23 40 L23 22 L4 26 Z"/></svg>' +
          '<span class="pick-dot"></span>';
        // `map` keeps the arrow on its true heading if the map is ever turned.
        this.pickMarker = new maplibregl.Marker({
          element,
          anchor: 'center',
          rotationAlignment: 'map',
        })
          .setLngLat([lon, lat])
          .addTo(this.map);
      } else {
        this.pickMarker.setLngLat([lon, lat]);
      }
      this.setPickBearing(bearing);
    });
  }

  /** Turns the departure arrow to `bearing` (degrees from north); null hides it. */
  setPickBearing(bearing: number | null): void {
    this.onReady(() => {
      if (!this.pickMarker) return;
      const element = this.pickMarker.getElement();
      element.classList.toggle('with-arrow', bearing !== null);
      if (bearing !== null) this.pickMarker.setRotation(bearing);
    });
  }

  /**
   * Show a place picked on the start screen (searched address, current
   * position), in three legs: the map pulls back where it stands, glides
   * across to the place at that scale, then comes down on it. The eye follows
   * the route instead of landing on the place out of nowhere, and the pull-back
   * follows the length of the jump: a far place is crossed at the scale of a
   * region, not over hundreds of kilometres of street-level tiles.
   */
  reveal(lon: number, lat: number, zoom = 16): void {
    this.onReady(() => {
      const token = ++this.revealToken;
      const here = this.map.getCenter();
      // Zoom that frames both ends of the jump: the gap measured in Mercator
      // pixels at zoom 0, against the room the map gives it. Worked out here
      // rather than through `cameraForBounds`, so the answer holds even before
      // the map has been laid out, and so a jump across the country pulls back
      // to the country's scale instead of dragging a street-level view over
      // hundreds of kilometres of tiles it has to fetch on the way.
      const world = (value: number): number => ((value + 180) / 360) * 256;
      const mercatorY = (value: number): number => {
        const rad = (value * Math.PI) / 180;
        return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 256;
      };
      const canvas = this.map.getCanvas();
      const gapX = Math.abs(world(lon) - world(here.lng));
      const gapY = Math.abs(mercatorY(lat) - mercatorY(here.lat));
      const fitX = gapX > 1e-9 ? Math.log2((canvas.clientWidth * 0.72) / gapX) : Infinity;
      const fitY = gapY > 1e-9 ? Math.log2((canvas.clientHeight * 0.72) / gapY) : Infinity;
      // Always a little more country than the current view, never the whole
      // globe to move a few streets away.
      const zoomNow = this.map.getZoom();
      const widest = zoomNow - 1.5;
      const out = Math.max(2.5, Math.min(12.5, widest, Math.min(fitX, fitY)));
      // A crossing of a few hundred metres and a crossing of the country do not
      // read at the same speed: the glide lasts longer when the gap is wide.
      const km = Math.hypot(
        (lon - here.lng) * 111.32 * Math.cos((lat * Math.PI) / 180),
        (lat - here.lat) * 110.57,
      );
      const pull = 650;
      const glide = Math.round(Math.max(800, Math.min(1800, 700 + km * 0.6)));
      const land = 900;
      // The legs are timed rather than chained on `moveend`: a camera move that
      // interrupts another one (the centring of a tap) ends the interrupted
      // animation straight away, which used to skip the pull-back and land on
      // the place in one jump.
      const legs: Array<maplibregl.EaseToOptions & { at: number }> = [
        { at: 0, center: [here.lng, here.lat], zoom: out, duration: pull },
        { at: pull, center: [lon, lat], zoom: out, duration: glide },
        { at: pull + glide, center: [lon, lat], zoom, duration: land },
      ];
      for (const { at, ...to } of legs) {
        window.setTimeout(() => {
          if (token === this.revealToken) this.map.easeTo({ ...to, essential: true });
        }, at);
      }
    });
  }

  centerOn(lon: number, lat: number, zoom?: number): void {
    this.map.easeTo({ center: [lon, lat], zoom: zoom ?? this.map.getZoom(), duration: 600 });
  }

  resize(): void {
    this.map.resize();
  }

  destroy(): void {
    this.marker?.remove();
    this.destinationMarker?.remove();
    this.pickMarker?.remove();
    this.pickMarker = null;
    this.map.remove();
  }

  get isReady(): boolean {
    return this.ready;
  }

  get options_(): MapViewOptions {
    return this.options;
  }
}
