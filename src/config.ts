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
 * Fond de carte raster OpenStreetMap, sans clé d'API.
 * Les fonds CARTO exigent désormais une clé : sans clé, leurs tuiles reviennent
 * filigranées « API KEY REQUIRED ». La politique d'usage OSM tolère un trafic
 * d'application léger ; pour un usage intensif, héberger ses propres tuiles.
 */
export const MAP_RASTER_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

export const MAP_ATTRIBUTION =
  '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · relief : AWS Terrain Tiles';

/**
 * Photo aérienne IGN BD ORTHO (Géoplateforme) : la couche déjà lue pour les
 * haies. Le plan OpenStreetMap reste le fond par défaut ; la photo se choisit
 * sur la carte. Tuiles Web-Mercator valables jusqu'au zoom 19.
 */
export const MAP_ORTHO_TILES =
  'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0' +
  '&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&TILEMATRIXSET=PM' +
  '&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/jpeg';

export const MAP_ORTHO_ATTRIBUTION = '© IGN BD ORTHO®';
