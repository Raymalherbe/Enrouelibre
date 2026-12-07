// MapLibre 2D map, synchronised with the 3D world: real basemap, loaded roads,
// intersections, tracked path and the rider marker.

import * as maplibregl from 'maplibre-gl';
import type { Feature, FeatureCollection } from 'geojson';
import { MAP_ATTRIBUTION, MAP_RASTER_TILES } from './config';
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
      basemap: {
        type: 'raster',
        tiles: [MAP_RASTER_TILES],
        tileSize: 256,
        attribution: MAP_ATTRIBUTION,
        maxzoom: 19,
      },
    },
    layers: [
      {
        id: 'basemap',
        type: 'raster',
        source: 'basemap',
        paint: { 'raster-saturation': -0.1 },
      },
    ],
  };
}

const emptyCollection = (): FeatureCollection => ({ type: 'FeatureCollection', features: [] });

export class MapView {
  readonly map: maplibregl.Map;
  private ready = false;
  private pending: Array<() => void> = [];
  private marker: maplibregl.Marker | null = null;
  private pickMarker: maplibregl.Marker | null = null;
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
    });
    this.map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    this.map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');

    if (options.onClick) {
      this.map.on('click', (event: maplibregl.MapMouseEvent) => {
        options.onClick!(event.lngLat.lng, event.lngLat.lat);
      });
    }
    this.map.on('dragstart', () => {
      this.followUntil = performance.now() + 12_000;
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

  /** Marker used on the start screen to show the chosen departure point. */
  setPick(lon: number, lat: number): void {
    this.onReady(() => {
      if (!this.pickMarker) {
        const element = document.createElement('div');
        element.className = 'pick-marker';
        this.pickMarker = new maplibregl.Marker({ element, anchor: 'center' })
          .setLngLat([lon, lat])
          .addTo(this.map);
      } else {
        this.pickMarker.setLngLat([lon, lat]);
      }
    });
  }

  /**
   * Pull the map back, then come down on the place: picked from the search
   * list, the eye follows the move and sees where the place sits before the
   * zoom, instead of landing on it out of nowhere.
   */
  reveal(lon: number, lat: number, zoom = 16): void {
    this.onReady(() => {
      const token = ++this.revealToken;
      const here = this.map.getCenter();
      const out = Math.max(8, Math.min(12, this.map.getZoom() - 2));
      // Back off where we stand first: the eye sees the country, then the road
      // to the place, instead of a jump into tiles that are not loaded yet.
      this.map.easeTo({ center: [here.lng, here.lat], zoom: out, duration: 550 });
      this.map.once('moveend', () => {
        if (token !== this.revealToken) return;
        this.map.easeTo({ center: [lon, lat], zoom, duration: 1100 });
      });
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
    this.map.remove();
  }

  get isReady(): boolean {
    return this.ready;
  }

  get options_(): MapViewOptions {
    return this.options;
  }
}
