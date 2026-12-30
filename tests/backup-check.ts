// Headless checks for the whole-app backup file: the dressing, the rider
// profile, the settings and the GPX routes go out and come back whole, a
// foreign or damaged file is refused, and the dressing-only file of the first
// version still restores its jerseys.

import { exportBackup, parseBackup, type BackupData } from '../src/backup';
import type { SavedGpxTrack } from '../src/gpxelev';
import { exportWardrobe, type JerseyImage, type WardrobeState } from '../src/jersey';
import { normalizeRider } from '../src/rider';

export function runBackupChecks(): void {
  const bytes = (...values: number[]): ArrayBuffer => new Uint8Array(values).buffer;
  const sameImage = (
    a: JerseyImage | null | undefined,
    b: JerseyImage | null | undefined,
  ): boolean => {
    if (!a || !b) return !a && !b;
    if (a.name !== b.name || a.mime !== b.mime || a.data.byteLength !== b.data.byteLength) {
      return false;
    }
    const left = new Uint8Array(a.data);
    const right = new Uint8Array(b.data);
    return left.every((value, index) => value === right[index]);
  };
  const wardrobe: WardrobeState = {
    items: [
      {
        id: 'j1',
        name: 'Maillot jaune',
        added: 1234,
        cutBackground: true,
        zoom: 1.4,
        shift: -0.15,
        shiftX: 0.05,
        front: { name: 'devant.png', data: bytes(0, 4, 9, 250), mime: 'image/png' },
        back: { name: 'dos.webp', data: bytes(7, 8), mime: 'image/webp' },
      },
    ],
    activeId: 'j1',
    socks: { name: 'chaussettes.png', data: bytes(1, 2, 3), mime: 'image/png' },
  };
  const tracks: SavedGpxTrack[] = [
    {
      name: 'Col du Test',
      points: [
        [6.03, 45.05, 1200],
        [6.05, 45.07, 1500],
      ],
    },
    {
      name: 'Plat sans altitude',
      points: [
        [2.1, 48.8, null],
        [2.11, 48.81, null],
      ],
    },
  ];
  const rider = normalizeRider({
    weightKg: 82,
    heightCm: 171,
    ftpW: 310,
    fcMax: 182,
    jersey: '#ff8800',
    hairLength: 80,
    glasses: false,
    rimDepthMm: 60,
  });
  const data: BackupData = {
    dressing: wardrobe,
    rider,
    settings: {
      quality: 'high',
      shadows: true,
      bocage: false,
      fps: true,
      autoQuality: false,
      camera: { distance: 6.2, height: 1.9, pitch: 12, fov: 72, view: 'handlebar' },
      environment: { mode: 'manual', weather: 'rain', season: 'autumn', hour: 17 },
      voice: true,
      erg: false,
      gpxOff: false,
    },
    gpx: tracks,
  };
  const restored = parseBackup(exportBackup(data));
  if (!restored.dressing || !restored.rider || !restored.gpx) {
    throw new Error('sauvegarde : sections perdues à la relecture');
  }
  if (
    restored.dressing.items.length !== 1 ||
    restored.dressing.activeId !== 'j1' ||
    !sameImage(restored.dressing.items[0].front, wardrobe.items[0].front) ||
    !sameImage(restored.dressing.items[0].back, wardrobe.items[0].back) ||
    !sameImage(restored.dressing.socks, wardrobe.socks)
  ) {
    throw new Error('sauvegarde : dressing abîmé dans le fichier');
  }
  if (
    restored.rider.weightKg !== 82 ||
    restored.rider.heightCm !== 171 ||
    restored.rider.ftpW !== 310 ||
    restored.rider.fcMax !== 182 ||
    restored.rider.jersey !== '#ff8800' ||
    restored.rider.hairLength !== 80 ||
    restored.rider.glasses !== false ||
    restored.rider.rimDepthMm !== 60
  ) {
    throw new Error('sauvegarde : profil du cycliste abîmé dans le fichier');
  }
  const settings = restored.settings;
  if (
    settings.quality !== 'high' ||
    settings.shadows !== true ||
    settings.bocage !== false ||
    settings.fps !== true ||
    settings.autoQuality !== false ||
    settings.camera?.distance !== 6.2 ||
    settings.camera?.view !== 'handlebar' ||
    settings.environment?.mode !== 'manual' ||
    settings.environment?.weather !== 'rain' ||
    settings.environment?.season !== 'autumn' ||
    settings.environment?.hour !== 17 ||
    settings.voice !== true ||
    settings.erg !== false ||
    settings.gpxOff !== false
  ) {
    throw new Error('sauvegarde : réglages abîmés dans le fichier');
  }
  if (
    restored.gpx.length !== 2 ||
    restored.gpx[0].name !== 'Col du Test' ||
    restored.gpx[0].points[1][2] !== 1500 ||
    restored.gpx[1].points[0][2] !== null
  ) {
    throw new Error('sauvegarde : parcours GPX abîmés dans le fichier');
  }
  // A bad settings value is ignored, not applied.
  const partial = parseBackup(
    JSON.stringify({
      format: 'enrouelibre.sauvegarde',
      version: 1,
      settings: { quality: 4, voice: 'oui', shadows: true },
    }),
  );
  if (
    partial.settings.quality !== undefined ||
    partial.settings.voice !== undefined ||
    partial.settings.shadows !== true
  ) {
    throw new Error('sauvegarde : réglage invalide accepté');
  }
  // The dressing-only file of the first version still restores its jerseys.
  const old = parseBackup(exportWardrobe(wardrobe));
  if (
    !old.dressing ||
    old.dressing.items.length !== 1 ||
    old.rider !== undefined ||
    old.gpx !== undefined
  ) {
    throw new Error('sauvegarde : ancien fichier de dressing refusé');
  }
  // A foreign or damaged file is refused.
  const refused = (text: string): boolean => {
    try {
      parseBackup(text);
      return false;
    } catch {
      return true;
    }
  };
  if (
    !refused('pas du json') ||
    !refused('{"format":"autre"}') ||
    !refused(JSON.stringify({ format: 'enrouelibre.sauvegarde', version: 99 })) ||
    !refused(JSON.stringify({ format: 'enrouelibre.sauvegarde', version: 1, rider: 'non' })) ||
    !refused(
      JSON.stringify({
        format: 'enrouelibre.sauvegarde',
        version: 1,
        gpx: [{ name: 'court', points: [[1, 2, 3]] }],
      }),
    ) ||
    !refused(JSON.stringify({ format: 'enrouelibre.sauvegarde', version: 1 }))
  ) {
    throw new Error('sauvegarde : fichier étranger ou abîmé accepté');
  }
  console.log(
    'sauvegarde : OK (dressing, profil du cycliste, réglages, parcours GPX, réglage invalide ignoré, ancien fichier de dressing, fichiers étrangers refusés)',
  );
}
