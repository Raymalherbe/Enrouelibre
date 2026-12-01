// MapLibre 2D map, synchronised with the 3D world: real basemap, loaded roads,
// intersections, tracked path and the rider marker.

import * as maplibregl from 'maplibre-gl';
import type { Feature, FeatureCollection } from 'geojson';
import { MAP_ATTRIBUTION, MAP_RASTER_TILES } from './config';
import { LocalProjection } from './geo';
import { RoadGraph } from './graph';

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
        paint: { 'raster-saturation': -0.15, 'raster-brightness-max': 0.92 },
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
