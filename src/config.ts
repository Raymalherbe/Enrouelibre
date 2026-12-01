// Shared configuration: quality presets, defaults, world constants.

export interface QualityPreset {
  id: 'low' | 'medium' | 'high';
  label: string;
  /** Terrain mesh resolution per chunk (segments per side). */
  segments: number;
  /** Terrain streaming radius, in chunks. */
  viewRadius: number;
  /** Details (buildings, trees) radius, in metres. */
  detailRadius: number;
  maxPixelRatio: number;
  shadows: boolean;
  treeDensity: number;
}

export const QUALITY_PRESETS: Record<QualityPreset['id'], QualityPreset> = {
  low: {
    id: 'low',
    label: 'Basse',
    segments: 24,
    viewRadius: 2,
    detailRadius: 620,
    maxPixelRatio: 1.25,
    shadows: false,
    treeDensity: 0.5,
  },
  medium: {
    id: 'medium',
    label: 'Moyenne',
    segments: 40,
    viewRadius: 3,
    detailRadius: 950,
    maxPixelRatio: 1.75,
    shadows: false,
    treeDensity: 0.85,
  },
  high: {
    id: 'high',
    label: 'Haute',
    segments: 64,
    viewRadius: 4,
    detailRadius: 1300,
    maxPixelRatio: 2,
    shadows: true,
    treeDensity: 1.2,
  },
};

/** Terrain chunk edge length, in metres. */
export const CHUNK_SIZE = 320;

/** Default demo start: Bourg-d'Oisans, at the foot of Alpe d'Huez. */
export const DEFAULT_START = {
  lon: 6.0303,
  lat: 45.0553,
  label: "Bourg-d'Oisans — pied de l'Alpe d'Huez",
};

export const DEM_ZOOM = 15;

/**
 * Fond de carte vectoriel OpenFreeMap : gratuit, sans inscription ni clé d'API.
 * (Les fonds raster CARTO exigent désormais une clé : les tuiles sans clé
 * reviennent filigranées « API KEY REQUIRED ».)
 */
export const MAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';

export const MAP_ATTRIBUTION =
  '© <a href="https://openfreemap.org/">OpenFreeMap</a> · © <a href="https://openmaptiles.org/">OpenMapTiles</a> · © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · relief : AWS Terrain Tiles';
