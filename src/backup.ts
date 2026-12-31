// One file keeps the rider's data when moving to another browser: the
// dressing, the rider profile, the device settings and the saved GPX routes.
// The dressing-only file of the first version is still read.

import { SavedGpxTrack } from './gpxelev';
import { normalizeGpxTracks } from './gpxstore';
import {
  parseWardrobeBackup,
  wardrobeFromBackup,
  wardrobeToBackup,
  WardrobeState,
} from './jersey';
import { normalizeRider, RiderProfile } from './rider';

export const BACKUP_FORMAT = 'enrouelibre.sauvegarde';
export const BACKUP_VERSION = 1;
/** The dressing-only file of the first version. */
const DRESSING_FORMAT = 'enrouelibre.dressing';

export interface BackupCamera {
  distance: number;
  height: number;
  pitch: number;
  fov: number;
  view: 'chase' | 'handlebar';
}

export interface BackupEnvironment {
  mode: 'live' | 'manual';
  weather: string;
  season: string;
  hour: number;
}

/** Device settings kept in the file; a missing one keeps the device's own. */
export interface BackupSettings {
  quality?: string;
  shadows?: boolean;
  bocage?: boolean;
  fps?: boolean;
  autoQuality?: boolean;
  camera?: BackupCamera;
  environment?: BackupEnvironment;
  voice?: boolean;
  erg?: boolean;
  gpxOff?: boolean;
  /** Braquet de départ de chaque balade, de 1 (le plus souple) à 12. */
  startGear?: number;
}

/** Everything the file can hold. Sections other than the settings are optional when read. */
export interface BackupData {
  dressing?: WardrobeState;
  rider?: RiderProfile;
  settings: BackupSettings;
  gpx?: SavedGpxTrack[];
}

/** The whole backup as JSON text. */
export function exportBackup(data: BackupData): string {
  return JSON.stringify({
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    dressing: data.dressing ? wardrobeToBackup(data.dressing) : undefined,
    rider: data.rider,
    settings: data.settings,
    gpx: data.gpx ?? [],
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readSettings(raw: unknown): BackupSettings {
  if (!isObject(raw)) throw new Error('réglages illisibles dans le fichier');
  const settings: BackupSettings = {};
  if (typeof raw.quality === 'string') settings.quality = raw.quality;
  for (const key of ['shadows', 'bocage', 'fps', 'autoQuality', 'voice', 'erg', 'gpxOff'] as const) {
    const value = raw[key];
    if (typeof value === 'boolean') settings[key] = value;
  }
  if (typeof raw.startGear === 'number' && Number.isFinite(raw.startGear)) {
    settings.startGear = raw.startGear;
  }
  if (isObject(raw.camera)) {
    const camera = raw.camera;
    const number = (value: unknown): value is number =>
      typeof value === 'number' && Number.isFinite(value);
    if (
      number(camera.distance) &&
      number(camera.height) &&
      number(camera.pitch) &&
      number(camera.fov)
    ) {
      settings.camera = {
        distance: camera.distance,
        height: camera.height,
        pitch: camera.pitch,
        fov: camera.fov,
        view: camera.view === 'handlebar' ? 'handlebar' : 'chase',
      };
    }
  }
  if (isObject(raw.environment)) {
    const env = raw.environment;
    if (typeof env.weather === 'string' && typeof env.season === 'string') {
      settings.environment = {
        mode: env.mode === 'manual' ? 'manual' : 'live',
        weather: env.weather,
        season: env.season,
        hour: typeof env.hour === 'number' && Number.isFinite(env.hour) ? env.hour : 0,
      };
    }
  }
  return settings;
}

/**
 * Read a backup file: the whole-app file or a dressing-only file of the first
 * version. A foreign or damaged file throws a French message.
 */
export function parseBackup(text: string): BackupData {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('ce fichier n’est pas un fichier de sauvegarde');
  }
  if (!isObject(raw)) throw new Error('ce fichier n’est pas un fichier de sauvegarde');
  if (raw.format === DRESSING_FORMAT) {
    return { dressing: parseWardrobeBackup(text), settings: {} };
  }
  if (raw.format !== BACKUP_FORMAT) {
    throw new Error('ce fichier n’est pas un fichier de sauvegarde');
  }
  if (raw.version !== BACKUP_VERSION) {
    throw new Error('ce fichier de sauvegarde n’est pas à la bonne version');
  }
  const data: BackupData = { settings: {} };
  if (raw.dressing !== undefined) data.dressing = wardrobeFromBackup(raw.dressing);
  if (raw.rider !== undefined) {
    if (!isObject(raw.rider)) throw new Error('profil du cycliste illisible dans le fichier');
    data.rider = normalizeRider(raw.rider as Partial<RiderProfile>);
  }
  if (raw.settings !== undefined) data.settings = readSettings(raw.settings);
  if (raw.gpx !== undefined) {
    if (!Array.isArray(raw.gpx)) throw new Error('parcours GPX illisibles dans le fichier');
    const tracks = normalizeGpxTracks(raw.gpx);
    if (tracks.length !== raw.gpx.length) {
      throw new Error('parcours GPX illisible dans le fichier');
    }
    data.gpx = tracks;
  }
  if (
    data.dressing === undefined &&
    data.rider === undefined &&
    data.gpx === undefined &&
    Object.keys(data.settings).length === 0
  ) {
    throw new Error('ce fichier de sauvegarde est vide');
  }
  return data;
}
