// Application entry point: start screen -> real data load -> ride loop.
// Keeps every version runnable: if a data source fails, the UI says so instead
// of pretending the feature works.

import 'maplibre-gl/dist/maplibre-gl.css';

import type { Object3D, Texture } from 'three';

import {
  BOCAGE_CREDITS,
  BOCAGE_RADIUS,
  BOCAGE_RESCAN_DISTANCE,
  HedgeScanResult,
  hedgeSourceAt,
  loadHedgeTile,
  scanFieldBoundaries,
  scanHedges,
} from './bocage';
import { BackupData, BackupSettings, exportBackup, parseBackup } from './backup';
import { DEFAULT_START, DEM_ZOOM, QUALITY_PRESETS, QualityPreset } from './config';
import { ElevationService } from './elevation';
import { MnhField } from './mnh';
import { bearing, GeoPoint, haversine, LocalProjection } from './geo';
import {
  GpxRoute,
  RideTrack,
  gpxFileName,
  heartRateStats,
  parseGpx,
  routeLength,
  toGpx,
  TrackPoint,
} from './gpx';
import {
  elevationPoints,
  GpxElevation,
  MAX_SAVED_TRACKS,
  rememberGpxTrack,
  renameGpxTrack,
  sameRide,
  SavedGpxTrack,
  savedTracksLength,
  trackFromRoute,
} from './gpxelev';
import { loadSavedGpxTracks, saveGpxTracks } from './gpxstore';
import {
  clearSavedRide,
  readSavedRide,
  SavedRide,
  SavedRideWorkout,
  writeSavedRide,
} from './ridestore';
import { directionSignSpots, DirectionOption, GraphEdge, GraphNode, RoadGraph } from './graph';
import { RouteGuide, routeStart, routeStartDir, routeToWorld } from './guide';
import { DESTINATION_ARRIVAL, planRoute, RoutePlan } from './itinerary';
import { FreewheelSound } from './freewheel';
import { HeightField } from './height';
import {
  addDays,
  fetchIcuAthlete,
  fetchIcuEvents,
  IcuEvent,
  ICU_KEY_STORAGE,
  isoDay,
  mondayOf,
  weekDays,
} from './intervals';
import {
  clearGlassesModel,
  clearHelmetModel,
  HelmetRecord,
  isPictureRecord,
  loadGlassesModel,
  loadHelmetModel,
  parseHelmet,
  parseModel,
  saveGlassesModel,
  saveHelmetModel,
} from './helmet';
import {
  activeJersey,
  compactImage,
  glassesPanel,
  glassesPicture,
  JerseyImage,
  jerseyPatternSheet,
  jerseyTexture,
  jerseyThumb,
  loadWardrobe,
  MAX_JERSEYS,
  saveWardrobe,
  sockTexture,
  sockThumb,
  WardrobeItem,
  WardrobeState,
} from './jersey';
import { MapView } from './map2d';
import { tcxFileName, toTcx } from './tcx';
import { fitFileName, garminTitle, toFit } from './fit';
import { RiderPreview } from './preview';
import {
  BIKE_MASS_KG,
  loadRider,
  normalizeRider,
  RiderProfile,
  saveRider,
  wheelRadiusM,
} from './rider';
import { reversePlace, searchPlace, shortPlaceName, WorldData } from './osm';
import { TILE_PREFETCH_MARGIN, TileWorldLoader, WorldAccumulator } from './tiles';
import { climbRoad, colFromRoute, ColInfo, ColService, roadKey } from './cols';
import { ClimbState, findClimb, findColDescent, findRoadClimb, findRoadDescent } from './climb';
import {
  addRideHistory,
  clearRideHistory,
  loadRideHistory,
  removeRideHistory,
  RideHistoryEntry,
  RideHistoryMetrics,
} from './history';
import {
  averagePowerInSpan,
  buildRideLaps,
  hasTrainingLaps,
  intervalSummaries,
  measureLaps,
  type RideBlockSpan,
  type RideInterval,
  type RideLap,
} from './laps';
import { BUILTIN_COL_TRACKS, isBuiltinTrack } from './coltracks';
import { COL_ROUTES } from './colroutes';
import { AutoQuality, reducedQuality } from './perf';
import {
  cadenceDrivesRide,
  RidePhysics,
  ROLLING_RESISTANCE,
  WIND_RESISTANCE_CW,
} from './physics';
import { RideController, RideListener } from './ride';
import { CameraSettings, CameraView, Scene3D } from './scene3d';
import { FtmsTrainer, SimulatedTrainer, TrainerLink } from './trainer';
import { CadenceSensor, HeartRateSensor } from './sensors';
import {
  deviceHour,
  EnvChoice,
  fetchLiveWeather,
  LiveWeather,
  resolveLook,
  SeasonKind,
  SEASON_LABELS,
  seasonOf,
  WEATHER_LABELS,
  WeatherKind,
} from './environment';
import {
  HistoryItemView,
  IntervalView,
  SensorKind,
  SummaryData,
  SummaryStat,
  SummaryWorkout,
  Ui,
  sideOf,
} from './ui';
import {
  buildWorkout,
  estimatedHeart,
  formatStepDuration,
  formatStepHeart,
  formatStepTarget,
  Workout,
  WorkoutRunner,
} from './workout';

const canvas = document.getElementById('gl') as HTMLCanvasElement | null;
if (!canvas) throw new Error('#gl canvas manquant');
const glCanvas: HTMLCanvasElement = canvas;

const quality0 = QUALITY_PRESETS.medium;
/**
 * The 3D view. Created by `initScene()` at boot rather than at import: if the
 * phone's graphics are momentarily unavailable, the start screen must still
 * come up and be able to try again.
 */
let scene!: Scene3D;
/** True once the 3D view exists: the ride loop and the ride start need it. */
let sceneReady = false;
const physics = new RidePhysics();
const elevation = new ElevationService(DEM_ZOOM);
const mnh = new MnhField();
const tileLoader = new TileWorldLoader();
const colService = new ColService(elevation);
let colsToken = 0;

const SETTINGS_STORAGE = 'enrouelibre.settings';

/** Quality, shadows, satellite view and bocage chosen by the rider, kept for the next session. */
interface SavedSettings {
  quality?: QualityPreset['id'];
  shadows?: boolean;
  satellite?: boolean;
  bocage?: boolean;
}

function readSavedSettings(): SavedSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE);
    if (!raw) return {};
    const saved = JSON.parse(raw) as SavedSettings;
    return {
      quality:
        saved.quality && Object.prototype.hasOwnProperty.call(QUALITY_PRESETS, saved.quality)
          ? saved.quality
          : undefined,
      shadows: typeof saved.shadows === 'boolean' ? saved.shadows : undefined,
      satellite: typeof saved.satellite === 'boolean' ? saved.satellite : undefined,
      bocage: typeof saved.bocage === 'boolean' ? saved.bocage : undefined,
    };
  } catch {
    return {};
  }
}

function saveSettings(): void {
  try {
    localStorage.setItem(
      SETTINGS_STORAGE,
      JSON.stringify({
        quality: quality.id,
        shadows: shadowsWanted,
        satellite: satelliteOn,
        bocage: bocageEnabled,
      }),
    );
  } catch {
    // Private mode: the choice lives for this session only.
  }
}

const savedSettings = readSavedSettings();
let quality: QualityPreset = QUALITY_PRESETS[savedSettings.quality ?? quality0.id] ?? quality0;
/** The rider's shadows switch, before any automatic reduction. */
let shadowsWanted = savedSettings.shadows ?? quality.shadows;
const autoQuality = new AutoQuality();
let autoQualityOn = true;
let fpsCounterOn = false;
let ui!: Ui;
let pickerMap: MapView | null = null;
let hudMap: MapView | null = null;
let world: WorldData | null = null;
let accumulator: WorldAccumulator | null = null;
/** Rider position where the old part of the world was last dropped. */
let pruneAnchor: { lon: number; lat: number } | null = null;
let proj: LocalProjection | null = null;
let graph: RoadGraph | null = null;
let hf: HeightField | null = null;
let gpxElevation: GpxElevation | null = null;
let ride: RideController | null = null;
let started = false;
let loading = false;
let voiceEnabled = false;
/** Where the voice switch is kept, like the rider's profile. */
const VOICE_STORAGE = 'enrouelibre.voice';
let trainer: TrainerLink = new SimulatedTrainer();
let region = { lon: DEFAULT_START.lon, lat: DEFAULT_START.lat, radius: 1200 };
/** Libellé du lieu de départ choisi sur l'écran d'accueil. */
let startLabel = DEFAULT_START.label;
/** Lieu court de la sortie en cours, écrit dans le titre des fichiers Garmin. */
let ridePlace = '';

// -- Sensors and environment chosen before leaving ---------------------------
const heartSensor = new HeartRateSensor();
const cadenceSensor = new CadenceSensor();
let heartRate: number | null = null;
/** Last notification from each belt: a silent sensor is a stopped rider. */
let lastBeatAt = 0;
let lastCadenceAt = 0;
/** Latest rpm from each source: a connected trainer wins over a crank sensor. */
let trainerCadence: number | null = null;
let sensorCadence: number | null = null;
/** When the last trainer packet arrived: a silent trainer is a stopped rider. */
let lastTrainerAt = 0;
/** Puissance de la simulation mise de côté pendant qu'un home trainer la remplace. */
let simPowerBeforeTrainer: number | null = null;
let liveWeather: (LiveWeather & { lat: number; lon: number }) | null = null;
const ENV_STORAGE = 'enrouelibre.environment';
let envChoice: EnvChoice = readEnvChoice();

// -- The view the rider chose, kept for the next ride ------------------------
const CAMERA_STORAGE = 'enrouelibre.camera';
interface CameraPrefs {
  distance: number;
  height: number;
  pitch: number;
  fov: number;
  view: CameraView;
}
/** The camera in use: the scene's defaults, then what the rider saved. */
const CAMERA_DEFAULTS: CameraPrefs = { distance: 5.5, height: 1.6, pitch: 8, fov: 68, view: 'chase' };
let cameraPrefs: CameraPrefs = { ...CAMERA_DEFAULTS };

function readCameraPrefs(): CameraPrefs | null {
  try {
    const raw = localStorage.getItem(CAMERA_STORAGE);
    if (!raw) return null;
    const saved = JSON.parse(raw) as Partial<CameraPrefs>;
    const num = (value: unknown, min: number, max: number, fallback: number) =>
      typeof value === 'number' && Number.isFinite(value)
        ? Math.min(max, Math.max(min, value))
        : fallback;
    return {
      distance: num(saved.distance, 2.5, 12, cameraPrefs.distance),
      height: num(saved.height, 0.3, 6, cameraPrefs.height),
      pitch: num(saved.pitch, -10, 30, cameraPrefs.pitch),
      fov: num(saved.fov, 50, 90, cameraPrefs.fov),
      view: saved.view === 'handlebar' ? 'handlebar' : 'chase',
    };
  } catch {
    return null;
  }
}

function saveCameraPrefs(): void {
  try {
    localStorage.setItem(CAMERA_STORAGE, JSON.stringify(cameraPrefs));
  } catch {
    /* navigation privée : le choix ne vit que le temps de la session */
  }
}

/** A camera slider: the scene takes it, and the next ride remembers it. */
function useCamera(settings: Partial<CameraSettings>): void {
  cameraPrefs = { ...cameraPrefs, ...settings };
  if (sceneReady) scene.setCameraSettings(settings);
  saveCameraPrefs();
}

/** Chase camera or handlebar view, kept for the next ride too. */
function useCameraView(view: CameraView): void {
  cameraPrefs = { ...cameraPrefs, view };
  if (sceneReady) scene.setView(view);
  saveCameraPrefs();
}

heartSensor.onSample((bpm) => {
  heartRate = bpm;
  lastBeatAt = performance.now();
});
cadenceSensor.onSample((rpm) => {
  sensorCadence = rpm;
  lastCadenceAt = performance.now();
});
// A sensor that drops on its own (out of range, Bluetooth off) is shown as
// disconnected so the rider can connect it again from ⚙ without quitting.
heartSensor.onDisconnect(() => {
  heartRate = null;
  lastBeatAt = 0;
  ui.setSensorState('hr', 'off', 'Non connecté');
  ui.setHeartRate(null);
  if (started) ui.toast('Cardio déconnecté. Rebranche-le dans ⚙ Réglages.', 5000);
});
cadenceSensor.onDisconnect(() => {
  sensorCadence = null;
  lastCadenceAt = 0;
  // The cranks were driving the bike: without the sensor, let it freewheel
  // instead of running on the last virtual power of the slider.
  if (started && physics.cadenceDrives) {
    physics.power = 0;
    ui.setPower(0);
  }
  ui.setSensorState('cadence', 'off', 'Non connecté');
  syncSimPanel();
  if (started) ui.toast('Capteur de cadence déconnecté. Rebranche-le dans ⚙ Réglages.', 5000);
});
const rideTrack = new RideTrack();
/** GPX imported on the start screen: the track the cyclist follows. */
let route: GpxRoute | null = null;
/** Panels and kilometre signs of a built-in col route, read from its GPX trace. */
let routeCols: ColInfo[] | null = null;
/** Relief note of the loaded route's start-screen message, reused when it turns around. */
let routeInfoRelief = '';
/** Cols found around the rider: the HUD climb panel follows their profiles. */
let nearbyCols: ColInfo[] = [];
let lastClimbCheck = 0;
/** Last climb or descent shown: a climb turns into its descent, then stops. */
let shownClimb: ClimbState | null = null;
/** Set when the rider forgot the GPX slopes: the game relief comes back. */
const GPX_OFF_STORAGE = 'enrouelibre.gpxoff';

function readGpxOff(): boolean {
  try {
    return localStorage.getItem(GPX_OFF_STORAGE) === 'on';
  } catch {
    return false;
  }
}

function saveGpxOff(): void {
  try {
    if (gpxOff) localStorage.setItem(GPX_OFF_STORAGE, 'on');
    else localStorage.removeItem(GPX_OFF_STORAGE);
  } catch {
    // Private mode: the choice lives for this session only.
  }
}

/**
 * GPX altitudes kept on the phone. Old stores may still hold a copy of a
 * built-in col trace: the built-in traces now live with the app, so those
 * copies are dropped once and the store keeps only the rider's own imports.
 */
async function initialSavedGpxTracks(): Promise<SavedGpxTrack[]> {
  const stored = await loadSavedGpxTracks();
  const kept = stored.filter((track) => !isBuiltinTrack(track));
  if (kept.length !== stored.length) await saveGpxTracks(kept);
  return kept;
}

let gpxOff = readGpxOff();
let savedGpxTracks: SavedGpxTrack[] = [];
/** Resolves once the saved routes are read from the phone (IndexedDB). */
let savedGpxReady: Promise<void> = Promise.resolve();
let guide: RouteGuide | null = null;
let guideEnded = false;
let lastGuideWarning = 0;
let autoSide: 'left' | 'straight' | 'right' | null = null;
let trackTimer = 0;
let lastSpeedAnnounce = 0;
/** Throttles the whole-track check that notices a detour and a return to it. */
let lastRouteFollow = 0;
/** Destination chosen on the start screen: the ride is guided to it. */
let destination: { lon: number; lat: number; label: string } | null = null;
/** Itinerary to that destination, computed on the loaded road graph. */
let destPlan: RoutePlan | null = null;
/** Set once the destination was reached on this ride. */
let destinationArrived = false;
/** Throttles the remaining-distance display. */
let lastGuidePaint = 0;
/** intervals.icu: the key never leaves the phone, the week shown is local. */
let icuKey = '';
let icuWeek = mondayOf(new Date());
/** The rider's own kit, height, weight and wheels: model + physics. */
let riderProfile = loadRider();
/** A helmet downloaded by the rider, kept on the phone (IndexedDB). */
let helmetRecord: HelmetRecord | null = null;
let helmetModel: Object3D | null = null;
/** Downloaded glasses, in the same database as the helmet. */
let glassesRecord: HelmetRecord | null = null;
let glassesModel: Object3D | null = null;
/** The picture of a downloaded pair, to free when another is worn. */
let glassesPictureMap: Texture | null = null;

/** The freewheel, heard on the ride while the rider coasts. */
const freewheel = new FreewheelSound();
/** The jersey worn, taken from the dressing: front and back pictures, on the phone. */
let jerseyRecord: WardrobeItem | null = null;
/** Everything hanging in the dressing, and the kit in use. */
let wardrobe: WardrobeState = { items: [], activeId: null, socks: null };
/** The cut-outs shown on the hangers, built once per jersey. */
const jerseyThumbs = new Map<string, string>();
/** The sock picture worn, and the drawing of it in the dressing. */
let sockMap: Texture | null = null;
let sockColour = '';
let sockThumbUrl: string | null = null;
let sockTimer = 0;
let jerseyMap: Texture | null = null;
/** The jersey colour the texture was built with, to repaint it on a colour change. */
let jerseyColour = '';
let jerseyTimer = 0;
let riderPreview: RiderPreview | null = null;
/** Interval between two 3D rebuilds while a slider is being dragged (ms). */
const RIDER_3D_INTERVAL = 70;
/** A deferred rebuild of the 3D rider is pending. */
let rider3dTimer = 0;
let rider3dAt = 0;
/** The ride's cyclist still wears the previous height or wheels. */
let riderGeometryStale = false;
/** Session tapped in the calendar: it starts with the ride. */
let pendingWorkout: Workout | null = null;
let workoutRunner: WorkoutRunner | null = null;
/** Watts last pushed to the simulation bar, so it is not repainted every frame. */
let lastWorkoutPower = -1;
/** Mode ERG des séances : activé par défaut, retenu sur l'appareil. */
const ERG_STORAGE = 'enrouelibre.erg';
function readErgMode(): boolean {
  try {
    return localStorage.getItem(ERG_STORAGE) !== 'off';
  } catch {
    return true;
  }
}
function saveErgMode(on: boolean): void {
  try {
    if (on) localStorage.removeItem(ERG_STORAGE);
    else localStorage.setItem(ERG_STORAGE, 'off');
  } catch {
    /* navigation privée : le choix vit le temps de la session */
  }
}
let ergMode = readErgMode();

/** One block of the session as it was actually ridden, for the summary. */
interface BlockLog {
  duration: number;
  power: number | null;
  powerEnd: number | null;
  /** Seconds ridden inside the block. */
  done: number;
  /** Watt-seconds inside the block, for its average. */
  watts: number;
  /** Wall-clock start and end of the block, for its lap on Garmin. */
  start?: number;
  end?: number;
}

/** The session of this ride, block by block (empty when there was none). */
let workoutLog: BlockLog[] = [];
let workoutLogName: string | null = null;
let workoutLogDuration = 0;
/** Blocks the session planned, even those never reached. */
let workoutLogBlocks = 0;
/** Manual intervals of the ride: the completed ones, and the open one's start. */
let rideIntervals: RideInterval[] = [];
let intervalStart: number | null = null;
/** Dernier intervalle terminé, gardé à l'écran jusqu'à sa fermeture. */
let finishedInterval: IntervalView | null = null;
/** Laps of the ride open in the summary (also kept in its history entry). */
let summaryLaps: RideLap[] = [];
/** The map drawn on the summary of the last ride. */
let summaryMap: MapView | null = null;
/** The ride left aside, kept on the phone so the home screen can resume it. */
let savedRide: SavedRide | null = null;
let lastRideSave = 0;
/** One save at a time: a slow phone must not queue copies of a long track. */
let rideSaveBusy = false;
/** The summary sheet is open: the 3D view behind it has nothing to draw. */
let summaryOpen = false;
/** The ride map is folded away: no need to feed it the trace or the marker. */
let mapCollapsed = false;
/** Last time the whole trace was handed to MapLibre, in milliseconds. */
let lastTrackMapPaint = 0;
/** Finished rides kept on the phone, and the one open in the summary sheet. */
let rideHistory: RideHistoryEntry[] = [];
let viewedHistory: RideHistoryEntry | null = null;
/** The last start request, kept to offer « Réessayer » when its load fails. */
let lastStartAttempt: {
  center: { lon: number; lat: number };
  radius: number;
  inverted: boolean;
  restore: SavedRide | null;
} | null = null;
/** Longest a start load may take before the rider is offered to retry. */
const START_TIMEOUT_MS = 180_000;
/** The ride is written to the phone every 15 s, and again at once when the tab hides. */
const RIDE_SAVE_INTERVAL_MS = 15_000;

// Vue satellite (photo aérienne sur le décor) : activée d'office, débrayable.
let satelliteOn = savedSettings.satellite !== false;
// Bocage read from aerial photos: opt-in, off by default, kept once chosen.
let bocageEnabled = savedSettings.bocage === true;
let bocageBusy = false;
/** Bumped by every `buildWorld`: a scan started before it must not land after. */
let worldGeneration = 0;
let lastBocageCheck = 0;
const bocageAnchor = { x: 0, z: 0, set: false };
const BOCAGE_OFF = `Désactivé. OSM reste prioritaire : rien n'est ajouté là où une haie, un mur ou une clôture est déjà cartographié. ${BOCAGE_CREDITS}.`;

// Hauteurs réelles (bâtiments et arbres) lues sur le MNH LiDAR HD de l'IGN :
// un disque autour du cycliste, relu quand il s'en est assez éloigné.
/** Rayon lu autour du cycliste, en mètres. */
const MNH_RADIUS = 850;
/** Distance parcourue avant de relire le MNH autour du cycliste, en mètres. */
const MNH_RELOAD = 550;
let mnhAnchor: GeoPoint | null = null;
let mnhBusy = false;
let lastMnhCheck = 0;

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

/** Applique le braquet au modèle et au panneau, boutons comme clavier. */
function shiftGear(delta: number): void {
  physics.shiftGear(delta);
  ui.setGear(physics.gear, physics.gearCount);
}

/**
 * La simulation s'efface dès qu'un home trainer ou un capteur de cadence pilote
 * le vélo ; le braquet a son propre panneau et reste en bas à gauche.
 */
function syncSimPanel(): void {
  const trainerLive = trainer.kind === 'ftms' && trainer.connected;
  ui.setSimVisible(!(trainerLive || cadenceSensor.connected));
}

/** Native install offer of Chromium, kept until the rider taps our button. */
interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

/** True on phones and tablets driven by touch. */
function isTouchPhone(): boolean {
  return window.matchMedia('(hover: none) and (pointer: coarse)').matches;
}

/** True when the page is open inside another app's built-in browser. */
function runsInAppBrowser(): boolean {
  return /FBAN|FBAV|FB_IAB|Instagram|Messenger|WhatsApp|Line\/|TikTok|Snapchat|GSA\/|; wv\)/i.test(
    navigator.userAgent,
  );
}

/** True on iPhone and iPad (iPadOS reports a Mac user agent). */
function isIosDevice(): boolean {
  const ua = navigator.userAgent;
  return /iPad|iPhone|iPod/.test(ua) || (ua.includes('Macintosh') && navigator.maxTouchPoints > 1);
}

/**
 * Installation on the phone. Android Chrome offers « Installer l'application »
 * through beforeinstallprompt: the button opens that native offer when it is
 * there. Without it (iPhone, in-app browser, browser that does not offer the
 * install) the button shows the steps that work on the device. The button is
 * visible on a phone from the start; on a computer only when the browser
 * offers the install.
 */
function setupInstall(): void {
  const box = document.getElementById('install-box');
  const button = document.getElementById('btn-install');
  const help = document.getElementById('install-help');
  const close = document.getElementById('btn-install-close');
  if (!box || !button || !help || !close) return;
  // Installed app or iPhone shortcut: nothing to offer.
  if (runsAsApp()) return;
  const phone = isTouchPhone();
  const ios = isIosDevice();
  const inApp = runsInAppBrowser();
  let prompt: InstallPromptEvent | null = null;
  let hidden = false;
  const steps = (): string => {
    const lines: string[] = [];
    if (inApp) {
      lines.push(
        'Tu es dans le navigateur intégré d’une application : ouvre d’abord raymalherbe.github.io/Enrouelibre dans Chrome (ou Safari sur iPhone), puis installe l’application depuis ce navigateur.',
      );
    }
    if (ios) {
      lines.push(
        'Sur iPhone : touche le bouton Partager (le carré avec la flèche), puis « Sur l’écran d’accueil ». Le raccourci s’ouvre en plein écran.',
      );
    } else if (phone) {
      lines.push(
        'Dans Chrome : menu ⋮ en haut à droite, puis « Installer et créer un raccourci » → « Installer » (ou « Installer l’application »).',
        'Si Chrome ne propose que « Créer un raccourci », ou si l’installation échoue, ce raccourci s’ouvre dans Chrome : touche l’écran à l’ouverture et l’app passe en plein écran.',
      );
    } else {
      lines.push(
        'Dans Chrome : icône d’installation dans la barre d’adresse, ou menu ⋮ → « Installer l’application ». Dans Edge : menu … → « Applications » → « Installer ce site comme une application ».',
      );
    }
    return lines.join('\n');
  };
  const reveal = (): void => {
    if (!hidden) box.classList.remove('hidden');
  };
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    prompt = event as InstallPromptEvent;
    reveal();
  });
  window.addEventListener('appinstalled', () => {
    prompt = null;
    box.classList.add('hidden');
    ui.toast('Application installée sur l’appareil.');
  });
  close.addEventListener('click', () => {
    hidden = true;
    box.classList.add('hidden');
  });
  button.addEventListener('click', () => {
    void (async () => {
      if (prompt) {
        const native = prompt;
        prompt = null;
        try {
          await native.prompt();
          const choice = await native.userChoice;
          if (choice.outcome === 'accepted') {
            box.classList.add('hidden');
            return;
          }
        } catch {
          /* the browser withdrew the offer: the steps below take over */
        }
      }
      help.textContent = steps();
      help.classList.remove('hidden');
    })();
  });
  if (ios) button.textContent = 'Ajouter à l’écran d’accueil';
  if (phone) reveal();
}

/** Une nouvelle version a pris la main : on recharge dès qu'aucune balade n'est en cours. */
let updatePending = false;

function applyPendingUpdate(): void {
  if (!updatePending) return;
  updatePending = false;
  window.location.reload();
}

/** Keep the app shell on the device so the app opens without network. */
function registerOfflineShell(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const base = import.meta.env.BASE_URL;
  const container = navigator.serviceWorker;
  const wasControlled = !!container.controller;
  let reloaded = false;
  // A new version takes control as soon as it is installed (the worker calls
  // skipWaiting and clients.claim). Without a reload the open page would keep
  // running the old bundle: reload at once on the start screen, or as soon as
  // the ride is left.
  container.addEventListener('controllerchange', () => {
    if (!wasControlled || reloaded) return;
    if (started) {
      updatePending = true;
      ui.toast('Nouvelle version prête : elle s’installe en quittant la balade', 3000);
      return;
    }
    reloaded = true;
    window.location.reload();
  });
  void container.register(`${base}sw.js`, { scope: base }).catch(() => {
    /* service worker refusé (navigation privée) : l'app marche sans */
  });
}

let sceneRetryTimer = 0;
let sceneRetries = 0;
const SCENE_UNAVAILABLE =
  "L'affichage 3D n'a pas pu démarrer : le téléphone refuse le graphisme pour l'instant. " +
  'Ferme les autres applications, puis touche « Réessayer le chargement ».';

/**
 * Create the 3D view and everything that hangs on it. A phone that just lost
 * its graphics can refuse a WebGL context for a moment: the failure is
 * returned instead of thrown, so the start screen stays usable and the view
 * can be tried again without reloading the page.
 */
function initScene(): boolean {
  if (sceneReady) return true;
  try {
    scene = new Scene3D(glCanvas, effectiveQuality());
  } catch {
    return false;
  }
  sceneReady = true;
  // Vue satellite coupée : le décor reste en couleurs procédurales, sans photo.
  if (!satelliteOn) scene.setPhotoVisible(false);
  scene.setMnh(mnh);
  scene.setCameraSettings(cameraPrefs);
  scene.setView(cameraPrefs.view);
  ui.setCameraValues(cameraPrefs);
  ui.setCameraView(cameraPrefs.view);
  // A pinch that reaches the other view updates the settings and says so.
  scene.onViewChange = (view) => {
    useCameraView(view);
    ui.setCameraView(view);
    ui.toast(view === 'handlebar' ? 'Vue guidon' : 'Vue poursuite', 1400);
  };
  // Two fingers sliding up or down set the camera height, like the slider.
  scene.onCameraChange = (settings) => {
    useCamera({ height: settings.height });
    ui.setCameraValues(cameraPrefs);
  };
  applyEffectiveQuality();
  watchGraphics(glCanvas);
  if (envChoice.mode === 'live') void applyLiveEnvironment();
  else applyChosenEnvironment(envChoice);
  void restoreHelmet();
  void restoreGlasses();
  void restoreJersey();
  return true;
}

/** Try the 3D view again on its own while the phone recovers. */
function scheduleSceneRetry(): void {
  if (sceneRetryTimer !== 0) return;
  sceneRetryTimer = window.setTimeout(() => {
    sceneRetryTimer = 0;
    if (initScene()) {
      ui.setStartError(null);
      return;
    }
    if (++sceneRetries < 20) scheduleSceneRetry();
  }, 1500);
}

async function boot(): Promise<void> {
  // Listeners first: the install offer and the shortcut's fullscreen depend on
  // a gesture or an event that can arrive before the saved data is read.
  enterFullscreenForShortcut();
  setupInstall();
  registerOfflineShell();
  ui = new Ui({
    onStart: (center, radius, inverted) => {
      void startRide(center, radius, inverted);
    },
    onStartSense: (inverted) => setStartSense(inverted),
    onResumeRide: () => void openResumeRide(),
    onResumeStart: () => void resumeSavedRide(),
    onSearch: (query) => {
      ui.setStartBusy('Recherche du lieu…');
      searchPlace(query)
        .then((hits) => ui.renderSearchResults(hits))
        .catch((error: Error) => ui.toast(`Recherche impossible : ${error.message}`))
        .finally(() => ui.setStartBusy(null));
    },
    onPickPlace: (hit) => {
      pickPlace(hit.lon, hit.lat, hit.name.split(',').slice(0, 3).join(','));
      // The place chosen, the panel folds away and the map shows it from afar
      // before coming down on it.
      ui.setPickerPacked(true);
      pickerMap?.reveal(hit.lon, hit.lat);
    },
    onDestinationSearch: (query) => {
      ui.setStartBusy('Recherche du lieu…');
      searchPlace(query)
        .then((hits) => ui.renderDestinationResults(hits))
        .catch((error: Error) => ui.toast(`Recherche impossible : ${error.message}`))
        .finally(() => ui.setStartBusy(null));
    },
    onPickDestination: (hit) => {
      setDestination(hit.lon, hit.lat, hit.name.split(',').slice(0, 3).join(','));
      ui.setPickerPacked(true);
      pickerMap?.reveal(hit.lon, hit.lat);
    },
    onClearDestination: () => clearDestination(),
    onGeolocate: () => geolocate(),
    onDefaultPlace: () => {
      pickPlace(DEFAULT_START.lon, DEFAULT_START.lat, DEFAULT_START.label);
      pickerMap?.centerOn(DEFAULT_START.lon, DEFAULT_START.lat, 14);
    },
    onPlayToggle: () => {
      physics.running = !physics.running;
      ui.setRunning(physics.running);
    },
    onStop: () => {
      physics.running = false;
      physics.speed = 0;
      ui.setRunning(false);
    },
    onRideStop: () => pauseRide(),
    onRideResume: () => resumeRide(),
    onRideQuit: () => quitToSummary(),
    onLapToggle: () => toggleInterval(),
    onIntervalClose: () => closeIntervalResult(),
    onSummaryClose: () => {
      ui.showSummary(null);
      if (started) quitRide();
      else closeHistorySummary();
    },
    onSummaryDownload: () => downloadTcx(),
    onSummaryDownloadFit: () => downloadFit(),
    onSummaryDownloadGpx: () => downloadSummaryGpx(),
    onRetryStart: () => retryStart(),
    onHistoryOpen: (id) => openHistoryEntry(id),
    onHistoryDelete: (id) => void deleteHistoryEntry(id),
    onHistoryClear: () => void clearHistory(),
    onPowerDelta: (delta) => {
      physics.adjustPower(delta);
      ui.setPower(physics.power);
    },
    onPower: (value) => {
      physics.power = value;
      ui.setPower(value);
    },
    onGear: (delta) => shiftGear(delta),
    onTargetSpeed: (value) => {
      physics.targetSpeedKmh = value;
      ui.setPower(physics.power);
    },
    onTargetMode: (on) => {
      physics.targetMode = on;
      ui.setTargetMode(on);
    },
    onGradeOverride: (value) => {
      physics.gradeOverride = value;
    },
    onChoose: (index) => ride?.take(index),
    onTurn: (side) => setAutoTurn(side),
    onUturn: () => {
      ride?.uTurn();
    },
    onSensor: (kind) => void toggleSensor(kind),
    onEnvironment: (env) => {
      envChoice = env;
      saveEnvChoice(env);
      if (env.mode === 'live') void applyLiveEnvironment();
      else applyChosenEnvironment(env);
    },
    onCamera: (settings) => useCamera(settings),
    onCameraView: (view) => {
      useCameraView(view);
      ui.setCameraView(view);
    },
    onRecentre: () => {
      scene.recentre();
      ui.toast('Vue recentrée derrière le cycliste', 1800);
    },
    onQuality: (id) => applyQuality(id),
    onShadows: (on) => {
      shadowsWanted = on;
      saveSettings();
      applyEffectiveQuality();
      ui.setShadows(on);
      ui.toast(on ? 'Ombres activées' : 'Ombres désactivées');
    },
    onFps: (on) => {
      fpsCounterOn = on;
      savePerfPrefs();
      ui.setFps(on);
    },
    onAutoQuality: (on) => {
      autoQualityOn = on;
      autoQuality.reset();
      savePerfPrefs();
      ui.setAutoQuality(on);
      applyEffectiveQuality();
      ui.updateFps(fpsShown, autoQualityOn ? autoQuality.level : 0);
    },
    onSatellite: (on) => setSatellite(on),
    onBocage: (on) => void setBocage(on),
    onExportGpx: () => exportGpx(),
    onRouteFile: (file) => void loadRouteFile(file),
    onColRoute: (file) => void loadBuiltinRoute(file),
    onSavedRoute: (index) => loadSavedRoute(index),
    onRenameRoute: (index, name) => void renameSavedRoute(index, name),
    onClearRoute: () => clearRoute(),
    onClearGpxAlt: () => forgetSavedGpx(),
    onFullscreen: () => toggleFullscreen(),
    onVoice: (on) => setVoice(on),
    onQuit: () => quitRide(),
    onMapToggle: (collapsed) => {
      mapCollapsed = collapsed;
      if (!collapsed) {
        // The folded map missed the trace and the marker: show them now.
        lastTrackMapPaint = 0;
        lastMapPaint = 0;
      }
      window.setTimeout(() => hudMap?.resize(), 240);
    },
    onTab: (tab) => {
      if (tab === 'link') void refreshIcu();
      if (tab === 'rider') showRiderPreview();
      if (tab === 'routes') ui.setSavedRoutes(savedRouteItems());
    },
    onRider: (profile) => applyRider(profile),
    onHelmetFile: (file) => void importHelmet(file),
    onHelmetFlip: () => void flipHelmet(),
    onHelmetClear: () => void removeHelmet(),
    onGlassesFile: (file) => void importGlasses(file),
    onGlassesFlip: () => void flipGlasses(),
    onGlassesClear: () => void removeGlasses(),
    onJerseyFile: (side, file) => void importJersey(side, file),
    onJerseyPattern: () => downloadJerseyPattern(),
    onJerseyAdjust: (zoom, shift, shiftX) => setJerseyAdjust(zoom, shift, shiftX),
    onJerseyOptions: (cutBackground) => setJerseyOptions(cutBackground),
    onJerseyClear: () => void removeJersey(),
    onJerseyPick: (id) => void pickJersey(id),
    onBackupExport: () => exportBackupFile(),
    onBackupFile: (file) => void importBackupFile(file),
    onSocksFile: (file) => void importSocks(file),
    onSocksClear: () => void removeSocks(),
    onIcuAthlete: () => void pullIcuAthlete(),
    onIcuConnect: (key) => {
      icuKey = key.trim();
      writeIcuKey(icuKey);
      ui.setIcuKey(icuKey);
      icuWeek = mondayOf(new Date());
      void refreshIcu();
    },
    onIcuForget: () => {
      icuKey = '';
      writeIcuKey('');
      ui.setIcuKey('');
      ui.renderIcuWeek([], 'Connecte intervals.icu pour voir ta semaine.');
      ui.setIcuStatus('Clé retirée de cet appareil.');
    },
    onIcuWeek: (delta) => {
      icuWeek = addDays(icuWeek, 7 * delta);
      void refreshIcu();
    },
    onIcuToday: () => {
      icuWeek = mondayOf(new Date());
      void refreshIcu();
    },
    onIcuLoad: (event) => loadIcuWorkout(event),
    onWorkoutSkip: () => skipWorkoutBlock(),
    onWorkoutStop: () => stopWorkout(),
    onWorkoutErg: (on) => setErgMode(on),
  });

  // Saved GPX routes live in IndexedDB: read them before the Parcours tab
  // shows the list and before a ride can use their slopes.
  savedGpxReady = initialSavedGpxTracks().then((tracks) => {
    savedGpxTracks = tracks;
  });
  await savedGpxReady;
  // A ride left in the middle comes back as a « Reprendre la balade » button.
  savedRide = await readSavedRide();
  ui.setResumeRide(savedRide ? resumeLabel(savedRide) : null);
  // Finished rides of the device fill the list under the start button.
  void refreshRideHistory();

  ui.showHud(false);
  ui.setGpxAltInfo(savedGpxInfo(), canForgetGpx());
  ui.setSavedRoutes(savedRouteItems());
  ui.setGear(physics.gear, physics.gearCount);
  ui.setWorkoutErg(ergMode);
  ui.setStartBusy('Chargement de la carte…');
  icuKey = readIcuKey();
  ui.setIcuKey(icuKey);
  applyRider(riderProfile);
  voiceEnabled = readVoice();
  ui.setVoiceEnabled(voiceEnabled);
  const perf = readPerfPrefs();
  fpsCounterOn = perf.fps;
  autoQualityOn = perf.autoQuality;
  ui.setFps(fpsCounterOn);
  ui.setAutoQuality(autoQualityOn);
  // Quality, shadows and bocage chosen last time come back too.
  ui.setQuality(quality.id);
  ui.setShadows(shadowsWanted);
  ui.setSatellite(satelliteOn);
  ui.setBocage(bocageEnabled);
  ui.setBocageStatus(
    bocageEnabled
      ? `Activé : les photos aériennes seront lues au départ d’une balade. ${BOCAGE_CREDITS}.`
      : BOCAGE_OFF,
  );
  // The camera chosen last time comes back: numbers, and the handlebar view.
  cameraPrefs = readCameraPrefs() ?? cameraPrefs;
  ui.setCameraValues(cameraPrefs);
  ui.setCameraView(cameraPrefs.view);
  ui.setEnvironment(envChoice);

  // The 3D view: when the phone refuses graphics for a moment (for example
  // just after a context loss), the start screen stays alive and offers to try
  // again instead of dying on a white page with dead buttons.
  if (!initScene()) {
    ui.setStartBusy(null);
    ui.setStartError(SCENE_UNAVAILABLE);
    scheduleSceneRetry();
  }

  let pickerReady = false;
  // No picker map (graphics refused): the start screen still works from the
  // default place, and the start button comes alive with the fallback below.
  openPickerMap(() => {
    pickerReady = true;
    ui.setStartBusy(null);
    pickPlace(DEFAULT_START.lon, DEFAULT_START.lat, DEFAULT_START.label);
  });
  // Offline, the basemap tiles cannot load: the start screen must still work.
  window.setTimeout(() => {
    if (pickerReady) return;
    ui.setStartBusy(null);
    if (pickerMarkerLon === null) {
      pickPlace(DEFAULT_START.lon, DEFAULT_START.lat, DEFAULT_START.label);
    }
  }, 4000);

  window.addEventListener('resize', () => {
    if (sceneReady) scene.resize();
    hudMap?.resize();
    pickerMap?.resize();
    riderPreview?.resize();
  });
  window.addEventListener('orientationchange', () => {
    window.setTimeout(() => {
      if (sceneReady) scene.resize();
      hudMap?.resize();
      pickerMap?.resize();
      riderPreview?.resize();
    }, 220);
  });

  document.addEventListener('visibilitychange', () => {
    // Some phones take the GPU away while the app is in the background without
    // telling the page: check again when the rider comes back.
    if (document.visibilityState === 'visible') recoverLostGraphics();
  });

  // Le braquet se change aussi au clavier sur ordinateur ; les champs de
  // saisie et les curseurs gardent leurs touches.
  document.addEventListener('keydown', (event) => {
    if (!started || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
    ) {
      return;
    }
    const delta =
      event.key === '+' || event.key === 'PageUp'
        ? 1
        : event.key === '-' || event.key === 'PageDown'
          ? -1
          : 0;
    if (delta === 0) return;
    event.preventDefault();
    shiftGear(delta);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void keepAwake();
    else {
      // A hidden page stops the ride loop: cut the freewheel instead of leaving
      // its whirr playing behind another app. Android Chrome may close the tab
      // here: keep the ride on the phone now.
      freewheel.silence();
      persistRideNow();
    }
  });
  window.addEventListener('pagehide', () => persistRideNow());
  // Browsers only allow sound after a gesture: the first tap starts the audio.
  window.addEventListener('pointerdown', () => freewheel.unlock(), { once: true });
  void keepAwake();

  bindSignTaps();
  bindViewGestures();
  requestAnimationFrame(loop);
}

/**
 * Keep the phone screen awake: the ride never dies on a sleeping phone, with or
 * without a GPX track. Android Chrome releases the lock as soon as the page is
 * hidden (switching apps, locking the phone), so it is asked again on every
 * return instead of being requested once at boot.
 */
let wakeSentinel: WakeLockSentinel | null = null;

async function keepAwake(): Promise<void> {
  if (!('wakeLock' in navigator) || wakeSentinel) return;
  if (document.visibilityState !== 'visible') return;
  try {
    wakeSentinel = await navigator.wakeLock.request('screen');
    wakeSentinel.addEventListener('release', () => {
      wakeSentinel = null;
    });
  } catch {
    /* not critical: the phone sleeps as usual */
  }
}

/** `12,4` for 12 400 m: the French decimal comma used across the UI. */
function formatKm(metres: number): string {
  return (metres / 1000).toFixed(1).replace('.', ',');
}

/**
 * The active guidance in [lon, lat] pairs, the shape MapLibre draws: the
 * destination itinerary when there is one, otherwise the imported GPX track.
 */
function routePairs(): Array<[number, number]> {
  if (destination && destPlan && proj) {
    const local = proj;
    return destPlan.points.map((point) => {
      const geo = local.toGeo(point.x, point.z);
      return [geo.lon, geo.lat];
    });
  }
  return route ? route.points.map((point) => [point.lon, point.lat]) : [];
}

/** The GPX traces the game uses on its roads: built-in cols first, then the rider's imports. */
function activeGpxTracks(): SavedGpxTrack[] {
  if (gpxOff) return [];
  return [...BUILTIN_COL_TRACKS, ...savedGpxTracks];
}

/** What the GPX altitudes cover, shown in the home settings tab. */
function savedGpxInfo(): string | null {
  if (gpxOff) {
    return 'Pentes GPX oubliées : le relief du jeu est utilisé. Choisis un col ou charge un GPX pour les réactiver.';
  }
  const parts: string[] = [];
  if (BUILTIN_COL_TRACKS.length > 0) {
    parts.push(`Pentes GPX des ${BUILTIN_COL_TRACKS.length} cols intégrés actives`);
  }
  // Routes saved without altitude stay in the list but do not set any slope.
  const withAlt = savedGpxTracks.filter((track) => elevationPoints(track) !== null);
  if (withAlt.length > 0) {
    const count = withAlt.length;
    parts.push(
      `${count} parcours enregistré${count > 1 ? 's' : ''} (${formatKm(savedTracksLength(withAlt))} km)`,
    );
  }
  if (parts.length === 0) return null;
  return `${parts.join(' · ')}. Les pourcentages des routes couvertes viennent de ces traces GPX.`;
}

function canForgetGpx(): boolean {
  return !gpxOff && (BUILTIN_COL_TRACKS.length > 0 || savedGpxTracks.length > 0);
}

function forgetSavedGpx(): void {
  savedGpxTracks = [];
  gpxOff = true;
  void saveGpxTracks(savedGpxTracks);
  saveGpxOff();
  ui.setGpxAltInfo(savedGpxInfo(), canForgetGpx());
  ui.setSavedRoutes(savedRouteItems());
  ui.toast('Pentes GPX oubliées : le relief du jeu revient sur ces routes.', 4000);
}

/** The saved GPX routes of the Parcours tab: name and length, in saved order. */
function savedRouteItems(): Array<{ name: string; detail: string }> {
  return savedGpxTracks.map((track) => ({
    name: track.name,
    detail: `${formatKm(savedTracksLength([track]))} km`,
  }));
}

/** The trace of a saved GPX as a route the cyclist can follow. */
function routeFromTrack(track: SavedGpxTrack): GpxRoute {
  return {
    name: track.name,
    points: track.points.map(([lon, lat, ele]) => ({ lon, lat, ele })),
  };
}

/** Rayon lu autour du point choisi pour trouver la route du départ, en mètres. */
const PICK_ARROW_RADIUS = 600;
/** Distance ridden before the ground behind is dropped from the world (m). */
const WORLD_PRUNE_TRIGGER = 2000;
/** Ground kept around the rider when the old part of the world is dropped (m). */
const WORLD_KEEP_MIN = 3500;
/** Longueur de trace lue pour connaître le cap de départ d'un parcours, en mètres. */
const PICK_ARROW_LOOK = 25;

/** Caps de la route sous le point choisi : sens normal et sens inversé. */
let pickRoadBearings: { forward: number; reverse: number } | null = null;
/** Dernier point choisi, pour refaire la flèche quand le sens ou le parcours change. */
let pickArrowPick: { lon: number; lat: number } | null = null;
let pickArrowController: AbortController | null = null;
let pickArrowToken = 0;

/** Cap de départ d'une trace : du premier point vers 25 m plus loin. */
function routeDepartureBearing(points: readonly GeoPoint[]): number | null {
  if (points.length < 2) return null;
  let ahead = 0;
  let metres = 0;
  while (ahead < points.length - 1 && metres < PICK_ARROW_LOOK) {
    metres += haversine(points[ahead], points[ahead + 1]);
    ahead++;
  }
  if (ahead === 0) return null;
  const first = points[0];
  const target = points[ahead];
  if (haversine(first, target) < 0.5) return null;
  return bearing(first, target);
}

/** Met la flèche du sens de départ à jour d'après le parcours, la destination et le sens choisis. */
function refreshPickArrow(): void {
  if (route) {
    pickerMap?.setPickBearing(routeDepartureBearing(route.points));
    return;
  }
  if (destination || !pickRoadBearings) {
    pickerMap?.setPickBearing(null);
    return;
  }
  pickerMap?.setPickBearing(
    ui.invertedSense ? pickRoadBearings.reverse : pickRoadBearings.forward,
  );
}

/**
 * Flèche du sens de départ sur la carte de l'écran de départ. Avec un parcours,
 * elle suit la trace depuis son point de départ. Sans parcours, le cap se lit
 * sur la route la plus proche du point choisi, dans les tuiles OSM que la
 * balade réutilisera : la flèche montre le sens réel du vélo. Avec une
 * destination, l'itinéraire décide : pas de flèche avant le chargement.
 */
async function updatePickArrow(center: { lon: number; lat: number }): Promise<void> {
  pickArrowPick = { lon: center.lon, lat: center.lat };
  const token = ++pickArrowToken;
  pickArrowController?.abort();
  pickArrowController = null;
  if (route || destination) {
    pickRoadBearings = null;
    refreshPickArrow();
    return;
  }
  // The previous road's heading no longer applies to the new point: the dot
  // waits alone until the road below is read.
  pickRoadBearings = null;
  refreshPickArrow();
  await new Promise((resolve) => window.setTimeout(resolve, 250));
  if (token !== pickArrowToken) return;
  const controller = new AbortController();
  pickArrowController = controller;
  try {
    const world = await tileLoader.loadAround(
      { lon: center.lon, lat: center.lat },
      PICK_ARROW_RADIUS,
      undefined,
      undefined,
      controller.signal,
    );
    if (token !== pickArrowToken) return;
    const local = new LocalProjection(center.lon, center.lat);
    const roads = RoadGraph.build(world.roads, local);
    const near = roads.nearest({ x: 0, z: 0 });
    pickRoadBearings = null;
    if (near) {
      const edge = roads.edge(near.edgeId);
      pickRoadBearings = {
        forward: roads.pose(edge, near.s, 1).bearing,
        reverse: roads.pose(edge, edge.length - near.s, -1).bearing,
      };
    }
    refreshPickArrow();
  } catch {
    // No road read (network down): the departure dot stays alone.
    if (token === pickArrowToken) refreshPickArrow();
  } finally {
    if (pickArrowController === controller) pickArrowController = null;
  }
}

let pickerMarkerLon: number | null = null;
let pickerMarkerLat: number | null = null;
function pickPlace(lon: number, lat: number, label: string): void {
  startLabel = label;
  ui.setPick(lon, lat, label);
  const first = pickerMarkerLon === null;
  pickerMarkerLon = lon;
  pickerMarkerLat = lat;
  if (pickerMap) {
    pickerMap.setPick(lon, lat);
    if (first) pickerMap.centerOn(lon, lat, 15);
  }
  void updatePickArrow({ lon, lat });
}

/**
 * Lieu court de la sortie, pour le titre des fichiers Garmin : le nom choisi au
 * départ, sinon le village lu sur la carte autour du point de départ.
 */
async function resolveRidePlace(lon: number, lat: number, label: string): Promise<string> {
  const named = shortPlaceName(label);
  if (named) return named;
  // « Ma position » ou un point touché sur la carte : Nominatim donne le lieu.
  // Une réponse lente est abandonnée plutôt que de retarder la balade.
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 3500);
  const reversed = await reversePlace(lon, lat, controller.signal);
  window.clearTimeout(timer);
  if (reversed) return shortPlaceName(reversed) || reversed;
  const fallback = label.replace(/\s+/g, ' ').trim();
  return /^ma position$/i.test(fallback) ? '' : fallback;
}

/** Choose the place to reach: the itinerary is computed when the ride starts. */
function setDestination(lon: number, lat: number, label: string): void {
  const replacedRoute = route !== null;
  if (replacedRoute) dropGpxRoute();
  destination = { lon, lat, label };
  destPlan = null;
  destinationArrived = false;
  ui.setDestination(lon, lat, label);
  pickerMap?.setDestination(lon, lat);
  // The itinerary decides its own way out: the departure arrow goes away.
  if (pickArrowPick) void updatePickArrow(pickArrowPick);
  ui.toast(
    replacedRoute ? `Destination : ${label} · parcours GPX retiré` : `Destination : ${label}`,
    3000,
  );
}

/** Forget the destination: junctions are offered freely again. */
function clearDestination(quiet = false): void {
  if (!destination) return;
  destination = null;
  destPlan = null;
  destinationArrived = false;
  ui.clearDestination();
  ui.setGuideRemaining(null);
  pickerMap?.clearDestination();
  hudMap?.clearDestination();
  if (!quiet) {
    ui.toast('Destination retirée : chaque carrefour te propose ses directions.', 3600);
  }
  // Free ride again: the arrow of the road under the chosen point comes back.
  if (pickArrowPick) void updatePickArrow(pickArrowPick);
}

/** A destination inside the loaded area snaps to its nearest road, however far it sits. */
function destinationPlanOptions(): { destinationInArea: boolean } {
  if (!destination || !proj) return { destinationInArea: false };
  const point = proj.toWorld(destination.lon, destination.lat);
  const centre = proj.toWorld(region.lon, region.lat);
  return {
    destinationInArea:
      Math.hypot(point.x - centre.x, point.z - centre.z) <= region.radius * 0.9,
  };
}

/**
 * Direction to leave from when a destination is chosen: try both legal ways
 * along the starting edge and keep the itinerary that gets closest to the
 * destination, then the shortest. With `inverted`, the other legal way out is
 * kept instead (a one-way road keeps its only way).
 */
function destinationStart(
  edgeId: number,
  sFromA: number,
  inverted = false,
): { dir: 1 | -1; sFromA: number } | null {
  if (!graph || !proj || !destination) return null;
  const edge = graph.edge(edgeId);
  const target = proj.toWorld(destination.lon, destination.lat);
  const opts = destinationPlanOptions();
  const plans: Array<{ dir: 1 | -1; sFromA: number; plan: RoutePlan }> = [];
  for (const dir of [1, -1] as const) {
    if (edge.oneway !== 0 && edge.oneway !== dir) continue;
    const s = dir === 1 ? sFromA : edge.length - sFromA;
    const plan = planRoute(graph, { edgeId, s, dir }, target, opts);
    if (plan) plans.push({ dir, sFromA, plan });
  }
  const first = plans[0];
  if (!first) return null;
  const second = plans[1];
  let chosen = first;
  if (second && betterPlan(second.plan, target, first.plan)) chosen = second;
  if (inverted && second) chosen = chosen === first ? second : first;
  return { dir: chosen.dir, sFromA: chosen.sFromA };
}

/** Closer to the destination wins; at equal closeness, the shorter itinerary. */
function betterPlan(candidate: RoutePlan, target: { x: number; z: number }, current: RoutePlan): boolean {
  const away = (plan: RoutePlan): number => {
    const end = plan.points[plan.points.length - 1];
    return Math.hypot(end.x - target.x, end.z - target.z);
  };
  if (candidate.reached !== current.reached) return candidate.reached;
  if (!candidate.reached) {
    const gap = away(candidate) - away(current);
    if (Math.abs(gap) > 1) return gap < 0;
  }
  return candidate.length < current.length;
}

function geolocate(): void {
  if (!navigator.geolocation) {
    ui.toast("Géolocalisation non disponible dans ce navigateur.");
    return;
  }
  ui.setStartBusy('Localisation en cours…');
  navigator.geolocation.getCurrentPosition(
    (position) => {
      ui.setStartBusy(null);
      const { longitude, latitude } = position.coords;
      pickPlace(longitude, latitude, 'Ma position');
      // Same as a searched place: the panel folds away and the map shows where
      // we stand from afar before coming down on it.
      ui.setPickerPacked(true);
      pickerMap?.reveal(longitude, latitude);
    },
    (error) => {
      ui.setStartBusy(null);
      ui.toast(`Position refusée : ${error.message}`);
    },
    { enableHighAccuracy: true, timeout: 12_000 },
  );
}

// ---------------------------------------------------------------------------
// World loading
// ---------------------------------------------------------------------------

async function startRide(
  center: { lon: number; lat: number },
  radius: number,
  inverted: boolean,
  restore: SavedRide | null = null,
): Promise<void> {
  if (loading) return;
  // The 3D view must exist: after a graphics loss it is tried again here
  // instead of failing into a blank page.
  if (!sceneReady && !initScene()) {
    ui.setStartBusy(null);
    ui.setStartError(SCENE_UNAVAILABLE);
    ui.toast('Affichage 3D indisponible pour le moment. Réessaie dans un instant.', 4000);
    scheduleSceneRetry();
    return;
  }
  // The rider preview goes now: hidden behind the start screen, its WebGL
  // context and model would only take memory while the world loads. The
  // start-screen map stays on screen during the load and is closed just before
  // the ride appears, so the rider keeps his bearings instead of a blank page.
  releaseRiderPreview();
  summaryOpen = false;
  loading = true;
  lastStartAttempt = { center, radius, inverted, restore };
  // The ride's place is read while the world loads (one reverse lookup only
  // when the start came from the map or the GPS and has no name yet).
  const placePromise =
    restore && restore.place !== undefined
      ? Promise.resolve(restore.place)
      : restore
        ? resolveRidePlace(
            restore.track[0]?.lon ?? center.lon,
            restore.track[0]?.lat ?? center.lat,
            '',
          )
        : resolveRidePlace(center.lon, center.lat, startLabel);
  // Each ride starts on the quality the rider chose; the automatic reduction
  // measures the new ride from zero.
  autoQuality.reset();
  applyEffectiveQuality();
  // A public OSM server can be slow or saturated: the load gives up after
  // three minutes and the start screen offers to try again.
  const controller = new AbortController();
  const watchdog = window.setTimeout(() => controller.abort(), START_TIMEOUT_MS);
  const timeoutMessage =
    'Le réseau a mis trop de temps à répondre (OpenStreetMap ou relief). Vérifie la connexion, puis réessaie.';
  const checkAbort = (): void => {
    if (controller.signal.aborted) throw new Error(timeoutMessage);
  };
  try {
    await savedGpxReady;
    ui.setStartBusy('Routes OpenStreetMap…');
    ui.setStartProgress(0);
    tileLoader.resetClaims();
    const claim = await tileLoader.claimAround(
      center,
      radius,
      (message) => ui.setStartBusy(message),
      (fraction) =>
        ui.setStartProgress(fraction === 'unknown' ? 'unknown' : 0.02 + fraction * 0.55),
      controller.signal,
    );
    checkAbort();
    accumulator = new WorldAccumulator(center, radius);
    accumulator.addSamples(center, radius, claim.samples);
    const data = accumulator.world;
    if (data.roads.length === 0) {
      throw new Error('Aucune route carrossable ici. Choisis un point plus habité.');
    }

    // The far relief starts loading now, in parallel with the near ground. It
    // stays off the coast: there the sea owns the horizon, and the far layer
    // would fill it with a flat green shelf.
    if (data.coastlines.length === 0) scene.preloadDistant(center);

    ui.setStartBusy('Relief réel (MNT)…');
    ui.setStartProgress(0.58);
    // The LiDAR HD height model (MNH) loads alongside the relief: buildings
    // and trees take their real height wherever the model covers (France).
    const mnhReady = mnh.loadArea(center, Math.min(radius, MNH_RADIUS));
    await elevation.loadArea(center.lon, center.lat, radius + 300, (done, total) =>
      ui.setStartProgress(0.58 + 0.34 * (done / total)),
    );
    checkAbort();
    ui.setStartBusy('Hauteurs LiDAR HD (MNH)…');
    ui.setStartProgress(0.92);
    await mnhReady;
    checkAbort();
    mnhAnchor = { lon: center.lon, lat: center.lat };
    // The network part is over: building the 3D world on a phone can take a
    // while, and it must not be cut short by the network watchdog.
    window.clearTimeout(watchdog);

    ui.setStartBusy('Assemblage du décor 3D…');
    ui.setStartProgress(0.94);
    await buildWorld(data, center, radius);
    ui.setStartProgress(1);
    const nearest = graph!.nearest({ x: 0, z: 0 });
    if (!nearest) throw new Error('Impossible de trouver une route à ce point de départ.');

    // A fallback source may have delivered a smaller area than requested.
    ridePlace = await placePromise;
    region = { lon: center.lon, lat: center.lat, radius: data.radius };
    pruneAnchor = { lon: center.lon, lat: center.lat };
    tilePrefetchAnchor = null;
    lastTilePrefetch = 0;
    rideTrack.clear();
    summaryLaps = [];
    finishedInterval = null;
    ui.paintInterval(null);
    if (restore) {
      // Resume the saved ride: its counters, its trace and its position.
      physics.restore(restore.physics);
      for (const point of restore.track) rideTrack.points.push({ ...point });
      rideIntervals = (restore.laps?.intervals ?? [])
        .filter(
          (interval) =>
            Number.isFinite(interval.start) &&
            Number.isFinite(interval.end) &&
            interval.end > interval.start,
        )
        .map((interval) => ({ ...interval }));
      intervalStart = null;
      // An interval still open when the ride was left is closed at the last save.
      const open = restore.laps?.openStart;
      if (typeof open === 'number' && restore.savedAt > open) {
        rideIntervals.push({ start: open, end: restore.savedAt });
      }
    } else {
      physics.reset();
      rideIntervals = [];
      intervalStart = null;
      ui.setLap(false, 1, 0);
    }
    physics.running = true;
    ui.setPower(physics.power);
    ui.setTargetMode(physics.targetMode);
    ui.setGear(physics.gear, physics.gearCount);
    ui.setRunning(true);

    if (restore) {
      // Clean guidance first, then the one of the saved ride.
      if (destination) clearDestination(true);
      dropGpxRoute();
      if (restore.route) {
        const savedRoute: GpxRoute = {
          name: restore.route.name,
          points: restore.route.points.map((point) => ({ ...point })),
        };
        route = savedRoute;
        guideEnded = false;
        // A built-in col route keeps its col panels and live climb when resumed.
        if (COL_ROUTES.some((col) => col.name === savedRoute.name)) {
          const col = colFromRoute(savedRoute);
          if (col) setRouteCols([col]);
        }
        const km = formatKm(routeLength(route.points));
        ui.setRouteInfo(
          `« ${route.name} » · ${km} km · ${route.points.length} points. Reprise du parcours ; ` +
            'les carrefours sont pris automatiquement.',
        );
        pickerMap?.showRoute(route.points.map((point) => [point.lon, point.lat]), true);
      }
      if (restore.destination) {
        destination = { ...restore.destination };
        destinationArrived = false;
        ui.setDestination(destination.lon, destination.lat, destination.label);
        pickerMap?.setDestination(destination.lon, destination.lat);
      }
      const target = proj!.toWorld(restore.lon, restore.lat);
      const where = graph!.resumeOnNearest(target, restore.bearing);
      if (!where) throw new Error('Impossible de retrouver la route de la balade.');
      attachRide(where.edgeId, where.s, where.dir);
    } else {
      const edge = graph!.edge(nearest.edgeId);
      let startEdgeId = nearest.edgeId;
      let startDir: 1 | -1 = inverted ? -1 : 1;
      let startS = inverted ? edge.length - nearest.s : nearest.s;
      if (destination) {
        // The shortest itinerary decides the way out; the sense box asks for
        // the other end of the road when the road allows it.
        const best = destinationStart(nearest.edgeId, nearest.s, inverted);
        if (best) {
          startDir = best.dir;
          startS = best.dir === 1 ? best.sFromA : edge.length - best.sFromA;
        }
      } else if (route) {
        // A guided ride starts on the road that follows the trace, facing the
        // way the trace goes: never a footpath beside it nor the road drawn the
        // other way (a col route that started down the hill).
        const startWorld = routeToWorld(route.points, proj!);
        const start = routeStart(graph!, startWorld, 0, 0);
        if (start) {
          startEdgeId = start.edgeId;
          startDir = start.dir;
          startS = start.s;
        } else {
          // No road close enough to choose from: keep the nearest road, but
          // still face the way the trace goes.
          const dir = routeStartDir(graph!, nearest.edgeId, nearest.s, startWorld);
          if (dir !== null) {
            startDir = dir;
            startS = dir === 1 ? nearest.s : edge.length - nearest.s;
          }
        }
      }
      destinationArrived = false;
      ui.setGuideRemaining(null);
      attachRide(startEdgeId, startS, startDir);
    }
    // The rider chosen on the start screen takes his bike now, not while the
    // sliders were moving behind the start panel.
    if (riderGeometryStale) {
      scene.setRiderProfile(riderProfile);
      riderGeometryStale = false;
    }
    // The ride is ready: the start-screen map hands its WebGL context to the
    // ride's own map, and the start screen goes away just below.
    closePickerMap();
    setupHudMap(center);
    // The sky, the sun and the season chosen before leaving.
    if (envChoice.mode === 'live') void applyLiveEnvironment();
    else applyChosenEnvironment(envChoice);
    started = true;
    lastStartAttempt = null;
    ui.showStart(false);
    ui.showHud(true);
    ui.setRoadName(ride?.roadLabel ?? '');
    // The screen lock is asked again here: it may have been refused at boot or
    // dropped while the start screen was in the background.
    void keepAwake();
    if (restore) {
      ui.toast(
        `Balade reprise · ${formatKm(physics.distance)} km et ${clock(physics.time)} au compteur`,
        3600,
      );
      restoreWorkout(restore.workout);
      savedRide = restore;
    } else {
      ui.toast(`${data.roads.length} routes réelles chargées · ${data.source}`);
      // A new ride replaces the one left aside; it is saved again while riding.
      savedRide = null;
      ui.setResumeRide(null);
      void clearSavedRide();
      // The session picked in the calendar starts with the ride.
      if (pendingWorkout) startWorkout(pendingWorkout);
    }
    lastRideSave = performance.now();
    // Voice: the imported track and its length are announced right at the start.
    if (route && guideSpeechAllowed()) {
      speak(
        `Parcours ${route.name} : ${formatKm(routeLength(route.points))} kilomètres à suivre.`,
      );
    }
    if (destination && destPlan && guideSpeechAllowed()) {
      speak(
        destPlan.reached
          ? `Itinéraire vers ${destination.label} : ${formatKm(destPlan.length)} kilomètres.`
          : `Guidage vers ${destination.label} activé.`,
      );
    }
    // The first photo scan starts right away, once `loading` is off, instead
    // of waiting for the next check in the ride loop.
    bocageAnchor.set = false;
    lastBocageCheck = 0;
    const start = ride?.position ?? { x: 0, z: 0 };
    const startX = start.x;
    const startZ = start.z;
    window.setTimeout(() => {
      if (bocageEnabled && started) void loadBocage(startX, startZ);
    }, 0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Back on the start screen: give it its map and its preview again.
    closeHudMap();
    openPickerMap();
    restoreRiderPreviewIfShown();
    ui.setStartBusy(null);
    ui.setStartError(`Échec du chargement : ${message}`);
    ui.toast(`Échec du chargement : ${message}`, 7000);
  } finally {
    window.clearTimeout(watchdog);
    loading = false;
  }
}

/** « Réessayer le chargement »: the same start request runs again. */
function retryStart(): void {
  if (!sceneReady) {
    if (!initScene()) {
      ui.setStartError(SCENE_UNAVAILABLE);
      scheduleSceneRetry();
      return;
    }
    ui.setStartError(null);
    ui.setStartBusy(null);
  }
  const attempt = lastStartAttempt;
  if (!attempt || loading) return;
  void startRide(attempt.center, attempt.radius, attempt.inverted, attempt.restore);
}

async function buildWorld(
  data: WorldData,
  center: { lon: number; lat: number },
  radius: number,
): Promise<void> {
  worldGeneration++;
  // Assemble with local references: the ride keeps rolling in the current
  // projection and graph while the next world is built, frame after frame.
  const nextProj = new LocalProjection(center.lon, center.lat);
  const nextGraph = RoadGraph.build(data.roads, nextProj);
  if (nextGraph.edges.length === 0) throw new Error('Réseau routier vide à cet endroit.');
  const nextHf = new HeightField(elevation, nextProj);
  const gpxTracks = activeGpxTracks();
  const nextElev =
    gpxTracks.length > 0
      ? new GpxElevation(gpxTracks, nextProj, (lon, lat) => elevation.sample(lon, lat))
      : null;
  nextHf.setGpxElevation(nextElev);

  await nextHf.ensure(0, 0, Math.min(radius, 900));
  await scene.setupWorld(data, nextProj, nextHf, effectiveQuality(), nextGraph, nextElev);

  // The swap: from here on the loop, the map and the ride use the new world.
  proj = nextProj;
  world = data;
  graph = nextGraph;
  hf = nextHf;
  gpxElevation = nextElev;
  void refreshCols(center, localRoads(data));
}

/** Keys of the roads loaded around the rider: the cols that climb them are his. */
function localRoads(data: WorldData): Set<string> {
  const keys = new Set<string>();
  for (const way of data.roads) {
    if (!climbRoad(way.tags)) continue;
    const key = roadKey(way.tags.ref, way.tags.name);
    if (key) keys.add(key);
  }
  return keys;
}

/** Panels, kilometre signs and rails of the nearest col, once its profile is known. */
async function refreshCols(center: { lon: number; lat: number }, roads?: Set<string>): Promise<void> {
  const token = ++colsToken;
  // A built-in col route carries its own trace: every col has its foot panel
  // and a kilometre sign per remaining kilometre, even when no OSM pass is
  // found near the road.
  if (routeCols) {
    nearbyCols = routeCols;
    scene.setCols(routeCols);
    return;
  }
  try {
    const cols = await colService.near(
      center,
      (partial) => {
        if (token === colsToken) {
          nearbyCols = partial;
          scene.setCols(partial);
        }
      },
      roads,
    );
    if (token === colsToken) {
      nearbyCols = cols;
      scene.setCols(cols);
    }
  } catch {
    // The signs are a bonus: a network failure leaves the road as it was.
  }
}

function attachRide(edgeId: number, s: number, dir: 1 | -1): void {
  if (!graph || !hf) return;
  const listener: RideListener = {
    onJunctionAhead: (options) => showSigns(options),
    onIntersection: (options, autoTakeIn) => {
      // Active guidance (destination itinerary or imported GPX) takes the
      // junction instead of asking: its branch is the one staying closest to
      // the planned route.
      if (guide && ride) {
        const index = guide.choose(options, graph!);
        if (index >= 0) {
          const option = options[index];
          const side = sideOf(option);
          const words = side === 'uturn' ? 'demi-tour' : SIDE_TEXT[side];
          ride.take(index);
          const label = destination ? 'Itinéraire' : 'Parcours GPX';
          ui.toast(`${label} : ${words} sur ${option.name}`, 2400);
          if (guideSpeechAllowed()) {
            speak(`${destination ? 'Itinéraire' : 'Parcours'} : ${words} sur ${option.name}`);
          }
          return;
        }
        if (performance.now() - lastGuideWarning > 15_000) {
          lastGuideWarning = performance.now();
          ui.toast(
            destination
              ? "Tu as quitté l'itinéraire : carrefour laissé au choix."
              : 'Tu as quitté le parcours GPX : carrefour laissé au choix.',
            4000,
          );
        }
      }
      ui.beginChoice(options, autoTakeIn);
      showSigns(options);
      announceIntersection(options);
    },
    onIntersectionCleared: () => {
      ui.hideChoice();
      scene.clearSigns();
      signsNodeId = null;
    },
    onRoadChanged: (name) => {
      ui.setRoadName(name);
    },
  };
  // A locked HUD arrow would override the guidance at every junction.
  if (route || destination) autoSide = null;
  ride = new RideController(graph, hf, physics, listener);
  ride.setAutoSide(autoSide);
  ride.startAt(edgeId, s, dir);
  attachGuide();
}

/** Project the active guidance into the current world and catch the rider up. */
function attachGuide(): void {
  guide = null;
  guideEnded = false;
  destPlan = null;
  if (!proj || !ride) return;
  if (destination) {
    refreshDestinationRoute();
    return;
  }
  if (!route) return;
  guide = new RouteGuide(routeToWorld(route.points, proj));
  const start = ride.position;
  guide.seek(start.x, start.z);
}

/**
 * Compute (or recompute) the itinerary to the destination from where the rider
 * stands. Called at the start and after every region reload: new tiles extend
 * the graph, so a far destination is approached step by step and a detour is
 * planned again. The existing RouteGuide follows the returned polyline.
 */
function refreshDestinationRoute(): void {
  guide = null;
  destPlan = null;
  if (!destination || !graph || !proj || !ride || destinationArrived) {
    ui.setGuideRemaining(null);
    drawGuideRoute();
    return;
  }
  const target = proj.toWorld(destination.lon, destination.lat);
  const plan = planRoute(
    graph,
    { edgeId: ride.edge.id, s: ride.s, dir: ride.dir },
    target,
    destinationPlanOptions(),
  );
  destPlan = plan;
  if (!plan) {
    ui.setGuideRemaining(null);
    drawGuideRoute();
    return;
  }
  guide = new RouteGuide(plan.points);
  // The plan starts exactly under the rider: no search over the whole track,
  // where a loop later in the ride could capture the cursor.
  guide.cursor = 0;
  drawGuideRoute();
  paintGuideRemaining(ride.position.x, ride.position.z);
}

/** Draw the active route and destination flag on the ride map. */
function drawGuideRoute(): void {
  if (!hudMap) return;
  if (destination) {
    hudMap.setDestination(destination.lon, destination.lat);
    if (routePairs().length > 0) hudMap.showRoute(routePairs());
    else hudMap.clearRoute();
  } else if (route) {
    hudMap.clearDestination();
    hudMap.showRoute(routePairs());
  } else {
    hudMap.clearRoute();
    hudMap.clearDestination();
  }
}

/**
 * Remaining distance beside the road name: along the route once the
 * destination is reachable, straight-line while the loaded network still has
 * to grow toward it.
 */
function paintGuideRemaining(x: number, z: number): void {
  if (!destination || destinationArrived || !destPlan || !proj) {
    ui.setGuideRemaining(null);
    return;
  }
  if (destPlan.reached && guide) {
    ui.setGuideRemaining(guide.remainingMetres);
    return;
  }
  const here = proj.toGeo(x, z);
  ui.setGuideRemaining(haversine(here, { lon: destination.lon, lat: destination.lat }));
}

/** The destination is reached: guidance stops, free riding continues. */
function finishDestination(): void {
  if (!destination) return;
  const label = destination.label;
  destinationArrived = true;
  guideEnded = true;
  guide = null;
  destPlan = null;
  ui.setGuideRemaining(null);
  hudMap?.clearRoute();
  ui.toast(`Destination atteinte : ${label}. Tu peux continuer librement.`, 6500);
  if (guideSpeechAllowed()) speak('Destination atteinte.');
}

/** Junction whose signs are already standing (avoids rebuilding them twice). */
let signsNodeId: number | null = null;

function showSigns(options: DirectionOption[]): void {
  if (!ride || !graph || !hf) return;
  const nodeId = ride.dir === 1 ? ride.edge.b : ride.edge.a;
  if (nodeId === signsNodeId) return;
  signsNodeId = nodeId;
  const node = graph.node(nodeId);
  const ground = hf.at(node.x, node.z) ?? ride.pose.altitude;
  scene.showSigns(options, directionSignSpots(graph, options, node.x, node.z, ground));
}

function setupHudMap(center: { lon: number; lat: number }): void {
  if (!graph || !proj) return;
  mapCollapsed =
    document.getElementById('map-panel')?.classList.contains('collapsed') ?? false;
  if (!hudMap) {
    try {
      hudMap = new MapView(document.getElementById('map')!, {
        lon: center.lon,
        lat: center.lat,
        zoom: 15,
      });
      watchGraphics(hudMap.map.getCanvas());
    } catch {
      // No map panel (graphics refused): the ride itself still works without it.
      hudMap = null;
      return;
    }
  }
  hudMap.setRoads(graph, proj);
  hudMap.setTrack(rideTrack.pairs());
  drawGuideRoute();
  hudMap.onReady(() => hudMap?.centerOn(center.lon, center.lat, 15));
  hudMap.resize();
}

// ---------------------------------------------------------------------------
// Ride loop
// ---------------------------------------------------------------------------

let lastUiPaint = 0;
let lastMapPaint = 0;
let lastBoundaryCheck = 0;
let lastTilePrefetch = 0;
let tilePrefetchAnchor: { lon: number; lat: number } | null = null;
let lastFrameAt = performance.now();
let fpsWindowMs = 0;
let fpsWindowFrames = 0;
let lastFpsPaint = 0;
let fpsShown = 0;

function loop(): void {
  requestAnimationFrame(loop);
  const frameNow = performance.now();
  const frameMs = frameNow - lastFrameAt;
  lastFrameAt = frameNow;
  // No 3D view yet, or its graphics context is lost: freeze the ride where it
  // is (and keep it saved) until the view is back, instead of riding blind.
  if (!sceneReady || scene.renderer.getContext().isContextLost()) return;
  const dt = Math.min(scene.tick(), 0.08);

  // Automatic quality: only real riding frames count, not the loading stalls
  // of a region or the time the tab spent in the background.
  if (autoQualityOn && started && !loading && frameMs > 0) {
    if (autoQuality.frame(frameMs) !== null) applyEffectiveQuality();
  }
  if (fpsCounterOn && started && frameMs > 0 && frameMs < 1000) {
    fpsWindowMs += frameMs;
    fpsWindowFrames++;
  }
  if (frameNow - lastFpsPaint >= 250) {
    lastFpsPaint = frameNow;
    if (fpsWindowMs > 0 && fpsWindowFrames > 0) {
      fpsShown = Math.round((fpsWindowFrames * 1000) / fpsWindowMs);
      fpsWindowMs = 0;
      fpsWindowFrames = 0;
    }
    if (fpsCounterOn) ui.updateFps(fpsShown, autoQualityOn ? autoQuality.level : 0);
  }

  if (!started || !ride || !hf || !proj || !graph) {
    // The home screen covers the 3D view. Drawing the old ride's world behind
    // it kept the GPU busy for nothing and warmed the phone up between rides.
    return;
  }
  // The summary sheet covers the 3D view: draw nothing and keep the phone cool.
  if (summaryOpen) return;

  // A crank sensor only talks while the cranks turn: after a couple of silent
  // seconds the rider has stopped pedalling, even if the last packet said 85.
  if (cadenceSensor.connected && performance.now() - lastCadenceAt > 2500) {
    sensorCadence = 0;
  }
  // The trainer's own cranks win over a separate sensor. Without a trainer,
  // the crank sensor drives the ride instead of the power slider; a structured
  // session keeps its watt targets, so it still wins while one is running.
  const trainerLive = trainer.kind === 'ftms' && trainer.connected;
  // The trainer's measured watts drive the ride, the HUD and its averages.
  physics.powerFromHardware = trainerLive;
  if (trainerLive && lastTrainerAt > 0 && frameNow - lastTrainerAt > 3500) {
    // No packet for a few seconds: the rider has stopped or the link is silent.
    physics.setMeasuredPower(0);
    trainerCadence = 0;
  }
  const trainerRpm = trainerLive ? trainerCadence : null;
  const sensorRpm = cadenceSensor.connected ? sensorCadence : null;
  physics.cadenceSource = trainerRpm ?? sensorRpm;
  // A block in watts keeps the program in charge of the effort; a block built
  // on the heart asks for none, so the crank sensor drives the bike there as
  // in free ride, instead of leaving the last virtual power on the brake.
  physics.cadenceDrives = cadenceDrivesRide(
    trainerLive,
    sensorRpm,
    ergMode ? (workoutRunner?.targetPower ?? null) : null,
  );

  // A GPX track or an itinerary guides the ride: the junctions are taken
  // along the route, so the bike only eases off there instead of walking pace.
  ride.setGuided(guide !== null && !guide.offRoute);
  const pose = ride.update(dt);
  const telemetry = physics.update(dt, pose.grade, pose.altitude);
  telemetry.altitude = pose.altitude;
  telemetry.grade = pose.grade;
  // Cranks stopped: the bike rolls, and the freehub is heard doing it.
  freewheel.update(physics.speed, physics.running && physics.coasting);

  scene.setDistance(physics.distance);
  // No watts or no cadence, with the bike at a standstill: the cyclist has
  // stopped and puts a foot on the road.
  const footDown =
    physics.running && (physics.power <= 0 || physics.cadence < 1) && physics.speed < 1.5;
  scene.update(dt, pose, physics.running, footDown);
  scene.render();

  const now = performance.now();
  // A belt silent for a few seconds is a rider who lost it or took it off.
  const heartNow = heartSensor.connected && now - lastBeatAt < 6000 ? heartRate : null;

  // Keep the ride on the phone while it rolls: a quit or a closed tab can
  // continue it from the home screen.
  if (started && !loading && now - lastRideSave > RIDE_SAVE_INTERVAL_MS) {
    lastRideSave = now;
    persistRideNow();
  }

  if (now - lastUiPaint > 90) {
    lastUiPaint = now;
    ui.updateTelemetry(telemetry);
    ui.setHeartRate(heartNow);
    ui.setTurns(ride.awaitingChoice, autoSide);
    if (ride.awaitingChoice) ui.updateCountdown(ride.countdownRemaining);
    if (ride.awaitingChoice) ui.setRoadName(ride.roadLabel);
    paintWorkout();
    ui.setLap(
      intervalStart !== null,
      rideIntervals.length + 1,
      intervalStart !== null ? (Date.now() - intervalStart) / 1000 : 0,
    );
    paintIntervalCard();
  }

  // The structured session drives the resistance and the voice, block by block.
  // Its clock follows the app: it keeps counting at 0 rpm or 0 W, and only the
  // pause stops it, so a block lasts exactly the time it announced.
  workoutRunner?.update(dt);
  logWorkout(dt);
  if (workoutRunner?.finished) {
    // The session is over; the ride goes on freely. The summary, with the map
    // of the route, opens when the rider leaves the ride.
    closeWorkoutBlocks();
    workoutRunner = null;
    lastWorkoutPower = -1;
    ui.showWorkout(false);
  }

  // Follow the active guidance (destination itinerary or imported GPX track);
  // once its end is reached the junctions are offered again.
  if (guide) {
    guide.advance(pose.x, pose.z);
    // Away from the route the junctions are free; the moment the rider is back
    // on it, the guidance takes the hand again — and says so out loud.
    if (now - lastRouteFollow > 250) {
      lastRouteFollow = now;
      const change = guide.follow(pose.x, pose.z);
      if (destination) {
        if (change === 'left') {
          ui.toast("Tu as quitté l'itinéraire : les carrefours te sont proposés.", 4000);
        } else if (change === 'rejoined') {
          ui.toast('Itinéraire retrouvé : le guidage reprend.', 4200);
          if (guideSpeechAllowed()) speak('Itinéraire retrouvé. Le guidage reprend.');
        }
      } else if (change === 'left') {
        ui.toast('Tu as quitté le parcours GPX : les carrefours te sont proposés.', 4000);
      } else if (change === 'rejoined') {
        ui.toast('Parcours GPX retrouvé : la trace reprend la main.', 4200);
        if (guideSpeechAllowed()) speak('Parcours GPX retrouvé. Tu reprends la trace importée.');
      }
    }
    if (destination) {
      const end = destPlan?.points[destPlan.points.length - 1];
      if (
        !destinationArrived &&
        destPlan?.reached &&
        end &&
        Math.hypot(end.x - pose.x, end.z - pose.z) <= DESTINATION_ARRIVAL
      ) {
        finishDestination();
      }
    } else if (!guideEnded && guide.finishedAt(pose.x, pose.z)) {
      guideEnded = true;
      guide = null;
      ui.toast('Parcours GPX terminé : les carrefours te sont à nouveau proposés.', 5000);
    }
  }

  // Remaining distance to the destination, refreshed about once a second.
  if (destination && now - lastGuidePaint > 900) {
    lastGuidePaint = now;
    paintGuideRemaining(pose.x, pose.z);
  }

  // Track + map
  trackTimer += dt;
  if (trackTimer > 1.2) {
    trackTimer = 0;
    const geo = proj.toGeo(pose.x, pose.z);
    if (
      rideTrack.add(geo.lon, geo.lat, pose.altitude, Date.now(), {
        power: telemetry.power,
        cadence: telemetry.cadence,
        heartRate: heartNow,
      })
    ) {
      // The whole trace goes to MapLibre as one GeoJSON: redrawing it at every
      // point made the worker re-read thousands of points every second on a
      // long ride. A few seconds between redraws is plenty for a small map,
      // and a folded map is not fed at all.
      if (hudMap && !mapCollapsed && now - lastTrackMapPaint > 5000) {
        lastTrackMapPaint = now;
        hudMap.setTrack(rideTrack.pairs());
      }
    }
  }

  if (now - lastMapPaint > 400) {
    lastMapPaint = now;
    if (hudMap && !mapCollapsed) {
      const geo = proj.toGeo(pose.x, pose.z);
      hudMap.setRider(geo.lon, geo.lat, pose.bearing);
    }
  }

  // The climb under the rider: its panel follows a col profile twice a second.
  // A known col comes first; without one, the road's own altitudes say
  // whether the rider is on a côte (500 m, or 300 m with 15 m of gain). Once
  // the summit is passed, the panel stays on for the descent that follows,
  // down to its foot; a new climb takes over at once.
  if (started && now - lastClimbCheck > 500) {
    lastClimbCheck = now;
    const geo = proj.toGeo(pose.x, pose.z);
    const up =
      findClimb(nearbyCols, geo, pose.bearing, pose.altitude) ??
      findRoadClimb(graph, hf, ride.edge.id, ride.dir, ride.s, nearbyCols);
    if (up) {
      shownClimb = up;
      ui.showClimb(up);
    } else if (shownClimb) {
      shownClimb =
        findColDescent(nearbyCols, geo, pose.bearing, pose.altitude) ??
        findRoadDescent(graph, hf, ride.edge.id, ride.dir, ride.s);
      ui.showClimb(shownClimb);
    }
  }

  // Send the real grade to a connected trainer.
  if (trainer.kind === 'ftms' && trainer.connected) {
    const ftms = trainer as FtmsTrainer;
    // A workout block asks for a power and ERG is on: the trainer holds it
    // instead of following the slope, or it would fight the program. Shifting
    // does not change an ERG resistance: the trainer keeps the block's watts.
    // With ERG off, the slope and the gear drive the trainer as in free ride.
    const erg = workoutRunner?.targetPower ?? null;
    if (erg !== null && ergMode) trainer.setTargetPower?.(erg);
    else {
      // Free ride: the real slope and the model's own Crr and Cw, so the brake
      // matches the displayed speed. The virtual gear scales that whole brake
      // — slope, rolling and air — so a low gear lightens a col and a high gear
      // hardens it.
      const resistance = physics.trainerResistanceFactor;
      ftms.setSimulation(
        physics.trainerGrade(pose.grade + physics.gradeOverride),
        ROLLING_RESISTANCE * resistance,
        WIND_RESISTANCE_CW * resistance,
      );
    }
  }

  // The photo hedge layer follows the rider: each scan covers the ground the
  // previous one did not see.
  if (bocageEnabled && started && !bocageBusy && now - lastBocageCheck > 4000) {
    lastBocageCheck = now;
    const moved = bocageAnchor.set
      ? Math.hypot(pose.x - bocageAnchor.x, pose.z - bocageAnchor.z)
      : Infinity;
    if (moved > BOCAGE_RESCAN_DISTANCE) void loadBocage(pose.x, pose.z);
  }

  // Real heights from the LiDAR HD height model follow the rider: a new disc
  // is read once he has moved far enough from the last one, and the buildings
  // and trees already built around him take their measured height.
  if (started && proj && !loading && !mnhBusy && now - lastMnhCheck > 1500) {
    lastMnhCheck = now;
    const geo = proj.toGeo(pose.x, pose.z);
    const moved = mnhAnchor ? haversine(geo, mnhAnchor) : Infinity;
    if (moved > MNH_RELOAD) {
      mnhAnchor = geo;
      mnhBusy = true;
      void mnh
        .loadArea(geo, MNH_RADIUS)
        .then((fresh) => {
          mnhBusy = false;
          if (fresh > 0) scene.applyMnh();
        })
        .catch(() => {
          mnhBusy = false;
        });
    }
  }

  // Extend the loaded region before the rider reaches its edge.
  if (now - lastBoundaryCheck > 2500) {
    lastBoundaryCheck = now;
    const geo = proj.toGeo(pose.x, pose.z);
    const dLat = (geo.lat - region.lat) * 111_320;
    const dLon = (geo.lon - region.lon) * 111_320 * Math.cos((region.lat * Math.PI) / 180);
    const distance = Math.hypot(dLat, dLon);
    if (distance > region.radius * 0.6 && !loading) {
      void reloadRegion(geo.lat, geo.lon);
    }
  }

  // Prefetch the tiles around the rider before the next region reload needs
  // them: only the missing ring is downloaded, in the background.
  if (started && !loading && now - lastTilePrefetch > 1200) {
    const geo = proj.toGeo(pose.x, pose.z);
    const moved = tilePrefetchAnchor
      ? Math.hypot(
          (geo.lon - tilePrefetchAnchor.lon) *
            111_320 *
            Math.cos((region.lat * Math.PI) / 180),
          (geo.lat - tilePrefetchAnchor.lat) * 111_320,
        )
      : Infinity;
    if (moved > 350) {
      lastTilePrefetch = now;
      tilePrefetchAnchor = geo;
      void tileLoader.prefetch(geo, region.radius + TILE_PREFETCH_MARGIN).catch(() => {});
    }
  }

  // Occasional reminder of the current effort, spoken only if enabled.
  if (guideSpeechAllowed() && physics.running && now - lastSpeedAnnounce > 60_000) {
    lastSpeedAnnounce = now;
    speak(`${Math.round(telemetry.speed * 3.6)} kilomètres heure, pente ${Math.round(telemetry.grade)} pour cent`);
  }
}

async function reloadRegion(lat: number, lon: number): Promise<void> {
  loading = true;
  ui.setRegionLoading('Zone suivante · routes OSM');
  ui.setRegionProgress(0);
  const radius = region.radius;
  try {
    // Fixed projection for the whole ride: the new tiles are merged into the
    // accumulated world, and only their fresh content is appended to the scene.
    const claim = await tileLoader.claimAround(
      { lat, lon },
      radius,
      (message) => ui.setRegionLoading(message),
      (fraction) =>
        ui.setRegionProgress(fraction === 'unknown' ? 'unknown' : 0.02 + fraction * 0.55),
    );
    if (claim.world.roads.length === 0) throw new Error('zone sans route');
    if (!accumulator) accumulator = new WorldAccumulator({ lat, lon }, radius);
    const acc = accumulator.addSamples({ lat, lon }, radius, claim.samples);
    const current = accumulator.world;
    world = current;
    const pos = ride?.position ?? { x: 0, z: 0 };
    const centerX = pos.x;
    const centerZ = pos.z;
    const here = proj!.toGeo(centerX, centerZ);
    // Once the rider has left the start far behind, the tiles, roads and decor
    // of the ground behind are dropped: a very long ride keeps only the world
    // around the rider instead of growing with the whole trace. The tiles are
    // released, so coming back claims them and builds that ground again.
    let trimmed = false;
    const keepRadius = Math.max(WORLD_KEEP_MIN, radius + 1500);
    if (pruneAnchor && haversine(here, pruneAnchor) > WORLD_PRUNE_TRIGGER) {
      pruneAnchor = { lon: here.lon, lat: here.lat };
      const pruned = accumulator.prune(here, keepRadius);
      if (pruned.released.length > 0) tileLoader.release(pruned.released);
      trimmed = pruned.droppedWays + pruned.droppedTrees + pruned.droppedFurniture > 0;
    }
    ui.setRegionLoading('Zone suivante · relief (MNT)');
    ui.setRegionProgress(0.58);
    await elevation.loadArea(lon, lat, radius + 300, (done, total) =>
      ui.setRegionProgress(0.58 + 0.32 * (done / total)),
    );
    ui.setRegionLoading('Zone suivante · hauteurs LiDAR (MNH)');
    ui.setRegionProgress(0.91);
    const mnhFresh = await mnh.loadArea({ lon, lat }, MNH_RADIUS);
    let newEdges: GraphEdge[] = [];
    const hasNew =
      acc.addedWays > 0 ||
      acc.addedTrees > 0 ||
      acc.delta.buildings.length > 0 ||
      acc.delta.areas.length > 0 ||
      acc.delta.waterways.length > 0 ||
      acc.delta.coastlines.length > 0 ||
      acc.delta.railways.length > 0 ||
      acc.delta.barriers.length > 0;
    if (proj && graph && hf) {
      if (trimmed || acc.delta.roads.length > 0) {
        const newWayIds = new Set(acc.delta.roads.map((way) => way.id));
        graph.rebuild(current.roads, proj);
        // After a trim the edge numbers moved: the scene rebuilds its roads
        // from the whole kept graph and must not append the new ones twice.
        if (!trimmed) {
          for (const edge of graph.edges) {
            if (newWayIds.has(edge.wayId)) newEdges.push(edge);
          }
        }
        if (ride) {
          const resume = graph.resumeOnNearest(
            { x: ride.position.x, z: ride.position.z },
            ride.bearing,
          );
          if (resume) ride.retarget(resume.edgeId, resume.s, resume.dir);
        }
      }
      if (trimmed) {
        signsNodeId = null;
        ui.setRegionLoading('Zone suivante · nettoyage du décor');
        ui.setRegionProgress(0.7);
        await scene.trimWorld(current, proj, hf, gpxElevation, centerX, centerZ, keepRadius, radius);
      }
      if (hasNew) {
        ui.setRegionLoading('Zone suivante · décor 3D');
        ui.setRegionProgress(0.92);
        await hf.ensure(centerX, centerZ, Math.min(radius, 900));
        const touchedNodes = new Map<number, GraphNode>();
        if (!trimmed) {
          for (const edge of newEdges) {
            touchedNodes.set(edge.a, graph.node(edge.a));
            touchedNodes.set(edge.b, graph.node(edge.b));
          }
        }
        await scene.extendWorld(
          acc.delta,
          current,
          proj,
          hf,
          graph,
          trimmed ? [] : newEdges,
          trimmed ? [] : Array.from(touchedNodes.values()),
          centerX,
          centerZ,
          radius,
          gpxElevation,
        );
        if (mnhFresh > 0) scene.applyMnh();
      }
    }
    // Re-centre on where the rider is once the tiles are added: a slow append
    // must not leave the region centre behind and trigger another reload at once.
    const end = ride && proj ? proj.toGeo(ride.position.x, ride.position.z) : here;
    region = { lon: end.lon, lat: end.lat, radius };
    mnhAnchor = { lon, lat };
    tilePrefetchAnchor = null;
    lastTilePrefetch = 0;
    if (hasNew) void refreshCols({ lon: end.lon, lat: end.lat }, localRoads(current));
    if (hudMap && graph && proj) {
      hudMap.setRoads(graph, proj);
      hudMap.setTrack(rideTrack.pairs());
    }
    // The graph grew (or the rider moved away): extend or recompute the
    // destination itinerary from where the rider stands.
    if (destination && !destinationArrived) refreshDestinationRoute();
    ui.toast('Zone suivante chargée.');
  } catch (error) {
    ui.toast(`Extension impossible : ${error instanceof Error ? error.message : error}`, 6000);
  } finally {
    loading = false;
    ui.setRegionLoading(null);
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const SIDE_TEXT: Record<'left' | 'straight' | 'right', string> = {
  left: 'à gauche',
  straight: 'tout droit',
  right: 'à droite',
};

/**
 * The HUD arrows are a standing instruction: pressing one locks that direction
 * (green until pressed again). While locked the rider keeps his speed through
 * junctions and follows the arrow without being asked.
 */
function setAutoTurn(side: 'left' | 'straight' | 'right'): void {
  autoSide = autoSide === side ? null : side;
  ride?.setAutoSide(autoSide);
  ui.setTurns(ride?.awaitingChoice ?? false, autoSide);
  ui.toast(
    autoSide ? `Direction verrouillée : ${SIDE_TEXT[autoSide]}` : 'Choix à chaque carrefour',
    2000,
  );
}

/** Vue satellite : la photo aérienne sur le décor, ou ses couleurs procédurales seules. */
function setSatellite(on: boolean): void {
  satelliteOn = on;
  saveSettings();
  ui.setSatellite(on);
  if (sceneReady) scene.setPhotoVisible(on);
  ui.toast(on ? 'Vue satellite activée' : 'Vue satellite désactivée', 1600);
}

async function setBocage(on: boolean): Promise<void> {
  bocageEnabled = on;
  ui.setBocage(on);
  saveSettings();
  if (!on) {
    if (sceneReady) scene.clearPhotoHedges();
    bocageAnchor.set = false;
    ui.setBocageStatus(BOCAGE_OFF);
    ui.toast('Bocage photo désactivé');
    return;
  }
  ui.toast('Bocage photo activé', 4000);
  if (!started || !world || !proj) {
    ui.setBocageStatus(
      `Activé : les photos aériennes seront lues à l’arrivée dans une zone. ${BOCAGE_CREDITS}.`,
    );
    return;
  }
  const pose = ride?.position ?? { x: 0, z: 0 };
  await loadBocage(pose.x, pose.z);
}

/**
 * Read the aerial photos of the country around a point and add the hedges OSM
 * does not map. Runs in the background; nothing is replaced, the scan only
 * covers ground the previous one did not see.
 */
async function loadBocage(cx: number, cz: number): Promise<void> {
  if (!bocageEnabled || bocageBusy || loading || !started || !world || !proj) return;
  bocageBusy = true;
  const generation = worldGeneration;
  const center = proj.toGeo(cx, cz);
  const source = hedgeSourceAt(center.lat, center.lon);
  if (!source) {
    // Outside the countries whose aerial photos are available: OSM stays alone.
    ui.setBocageStatus(
      'Aucune photo aérienne pour ce pays : le bocage photo couvre la France, la Suisse, ' +
        'les Pays-Bas, l’Espagne et l’Autriche. OSM reste utilisé pour les haies.',
    );
    bocageAnchor.x = cx;
    bocageAnchor.z = cz;
    bocageAnchor.set = true;
    bocageBusy = false;
    if (!loading) {
      ui.setRegionProgress(null);
      ui.setRegionLoading(null);
    }
    return;
  }
  const radius = Math.min(BOCAGE_RADIUS, Math.max(400, region.radius));
  // Two concentric reads at most: a small disc first, so the hedges beside the
  // rider appear within a second or two, then the full zone. In each disc the
  // road hedges are added as soon as they are read, before the field pass: the
  // rider sees the first hedge without waiting for the whole scan. Two discs
  // instead of three keep the scenery rebuilds rare enough for a fluid ride;
  // the tiles of the small disc stay cached for the full one, and a hedge
  // found again is not added twice.
  const passes: number[] = [];
  const innerPass = 180;
  if (innerPass < radius - 80) passes.push(innerPass);
  passes.push(radius);
  const shares = passes.length === 2 ? [0.3, 0.7] : [1];
  ui.setRegionLoading('Bocage photo · lecture des photos aériennes');
  ui.setRegionProgress(0);
  let last: HedgeScanResult | null = null;
  /** Hedges already on screen from an earlier circle, in metres. */
  let injected = 0;
  let passBase = 0;
  try {
    for (let p = 0; p < passes.length; p++) {
      const pass = passes[p];
      const inner = p < passes.length - 1;
      const span = shares[p];
      const base = passBase;
      passBase += span;
      // Once the first hedges stand, keep that message: the next circles read
      // in the background and their own text would hide the good news.
      if (injected === 0) {
        ui.setBocageStatus(
          inner
            ? `Lecture des photos aériennes (${source.label}) autour de toi… ${source.attribution}`
            : `Lecture des photos aériennes (${source.label}, ${pass} m)… ${source.attribution}`,
        );
      }
      const scanOptions = {
        center,
        radius: pass,
        roads: world.roads,
        osmBarriers: world.barriers,
        proj,
        zoom: source.zoom,
        loadTile: (tx: number, ty: number, signal?: AbortSignal) =>
          loadHedgeTile(source, tx, ty, signal),
      };
      // First the hedges along the roads, then the hedges that close fields
      // and gardens: both read the same tiles. The roadside hedges go on
      // screen before the field pass starts.
      const roadside = await scanHedges({
        ...scanOptions,
        onProgress: (done, total) => {
          const fraction = total > 0 ? done / total : 0;
          ui.setRegionProgress(base + fraction * span * 0.6);
        },
      });
      // A new world was built while the tiles were downloading: these hedges
      // belong to the previous projection and must not be added.
      if (!started || generation !== worldGeneration) return;
      let cells = 0;
      if (roadside.ways.length > 0) {
        cells += scene.setPhotoHedges(roadside.ways, proj);
        ui.setBocageStatus(
          `${Math.round(roadside.metres)} m de haies le long des routes autour de toi · lecture des parcelles…`,
        );
      }
      const tilesDown = roadside.failedTiles > Math.max(3, roadside.tiles * 0.4);
      const fields =
        roadside.aborted || tilesDown
          ? null
          : await scanFieldBoundaries({
              ...scanOptions,
              onProgress: (done, total) => {
                const fraction = total > 0 ? done / total : 0;
                ui.setRegionProgress(base + span * (0.6 + fraction * 0.4));
              },
            });
      if (!started || generation !== worldGeneration) return;
      if (fields && fields.ways.length > 0) {
        cells += scene.setPhotoHedges(fields.ways, proj);
      }
      const ways = fields ? [...roadside.ways, ...fields.ways] : roadside.ways;
      const result: HedgeScanResult = {
        ways,
        metres: roadside.metres + (fields?.metres ?? 0),
        roadMetres: roadside.roadMetres,
        tiles: Math.max(roadside.tiles, fields?.tiles ?? 0),
        missingTiles: Math.max(roadside.missingTiles, fields?.missingTiles ?? 0),
        failedTiles: roadside.failedTiles + (fields?.failedTiles ?? 0),
        aborted: roadside.aborted || (fields?.aborted ?? false),
      };
      console.info(
        `[bocage] ${source.id} cercle ${pass} m : ${ways.length} tronçons, ` +
          `${Math.round(result.metres)} m, ${result.tiles} tuiles, ` +
          `${result.missingTiles} sans image, ${result.failedTiles} en échec` +
          (fields ? `, parcelles ${Math.round(fields.metres)} m` : ''),
      );
      last = result;
      // The ground was read, even when it holds no hedge: do not scan it again
      // on every loop tick.
      bocageAnchor.x = cx;
      bocageAnchor.z = cz;
      bocageAnchor.set = true;
      if (result.ways.length === 0) continue;
      injected = Math.max(injected, result.metres);
      ui.setBocageStatus(
        inner
          ? `${Math.round(result.metres)} m de haies et de limites de parcelles autour de toi · lecture de la zone complète…`
          : `${Math.round(result.metres)} m de haies et de limites de parcelles ajoutés (${result.ways.length} tronçons, ` +
              `${cells} zones de décor) · ${Math.round(result.roadMetres)} m de routes lus · ` +
              `${result.tiles} tuiles ${source.label}` +
              (result.missingTiles > 0 ? ` dont ${result.missingTiles} sans image` : '') +
              `. ${source.attribution}.`,
      );
    }
    // The wide circle can be empty while the small one around the rider is not.
    if (last && last.ways.length === 0 && injected > 0) {
      ui.setBocageStatus(
        `${Math.round(injected)} m de haies et de limites de parcelles autour de toi · zone complète lue ` +
          `(${Math.round(last.roadMetres)} m de routes, ${last.tiles} tuiles ${source.label}). ${source.attribution}.`,
      );
    } else if (last && last.ways.length === 0) {
      ui.setBocageStatus(
        last.failedTiles > 3
          ? `Aucune haie lue : ${last.failedTiles} tuiles ${source.label} injoignables (${source.attribution}).`
          : `Rien à ajouter ici : ${Math.round(last.roadMetres)} m de routes lus, OSM couvre déjà le reste` +
              (last.missingTiles > 0 ? `, ${last.missingTiles} tuiles sans image` : '') +
              '.',
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.setBocageStatus(`Bocage photo indisponible : ${message}`);
  } finally {
    bocageBusy = false;
    if (!loading) {
      ui.setRegionProgress(null);
      ui.setRegionLoading(null);
    }
  }
}

const PERF_STORAGE = 'enrouelibre.perf';

/** Frame counter and automatic quality, kept on the device. */
function readPerfPrefs(): { fps: boolean; autoQuality: boolean } {
  try {
    const raw = localStorage.getItem(PERF_STORAGE);
    if (raw) {
      const saved = JSON.parse(raw) as { fps?: boolean; autoQuality?: boolean };
      return { fps: saved.fps === true, autoQuality: saved.autoQuality !== false };
    }
  } catch {
    // Private mode: defaults.
  }
  return { fps: false, autoQuality: true };
}

function savePerfPrefs(): void {
  try {
    localStorage.setItem(
      PERF_STORAGE,
      JSON.stringify({ fps: fpsCounterOn, autoQuality: autoQualityOn }),
    );
  } catch {
    // Private mode: the choice lives for this session only.
  }
}

/** The rider's preset with what the automatic quality decided for now. */
function effectiveQuality(): QualityPreset {
  const base = shadowsWanted === quality.shadows ? quality : { ...quality, shadows: shadowsWanted };
  return autoQualityOn ? reducedQuality(base, autoQuality.level) : base;
}

function applyEffectiveQuality(): void {
  if (!sceneReady) return;
  scene.setQuality(effectiveQuality());
}

function applyQuality(id: QualityPreset['id']): void {
  quality = QUALITY_PRESETS[id];
  shadowsWanted = quality.shadows;
  autoQuality.reset();
  saveSettings();
  ui.setQuality(id);
  ui.setShadows(shadowsWanted);
  applyEffectiveQuality();
  ui.toast(`Qualité ${quality.label.toLowerCase()}`);
}

/** True when the page runs in its own window: installed app or iPhone shortcut. */
function runsAsApp(): boolean {
  if ((navigator as Navigator & { standalone?: boolean }).standalone === true) return true;
  for (const mode of ['fullscreen', 'standalone', 'minimal-ui', 'window-controls-overlay']) {
    if (window.matchMedia(`(display-mode: ${mode})`).matches) return true;
  }
  return false;
}

/**
 * Le raccourci de l'écran d'accueil s'ouvre sans barre du navigateur. Android
 * garde la barre d'état en mode « standalone » : le premier toucher demande
 * donc le plein écran. Sur téléphone, un onglet ordinaire fait de même, car
 * l'app est faite pour le plein écran ; le bouton ⛶ permet d'en sortir.
 * Sur ordinateur, rien ne change.
 */
function enterFullscreenForShortcut(): void {
  const doc = document.documentElement;
  if (typeof doc.requestFullscreen !== 'function') return;
  if (window.matchMedia('(display-mode: fullscreen)').matches) return;
  if (!runsAsApp() && !isTouchPhone()) return;
  let asked = false;
  const ask = (): void => {
    if (asked) return;
    asked = true;
    window.removeEventListener('pointerup', ask, true);
    window.removeEventListener('click', ask, true);
    window.removeEventListener('keydown', ask, true);
    if (!document.fullscreenElement) void doc.requestFullscreen().catch(() => {});
  };
  // pointerup arrives before click on a touch screen; either one carries the
  // gesture that fullscreen needs.
  window.addEventListener('pointerup', ask, true);
  window.addEventListener('click', ask, true);
  window.addEventListener('keydown', ask, true);
}

function toggleFullscreen(): void {
  const doc = document.documentElement;
  if (document.fullscreenElement) {
    void document.exitFullscreen();
  } else if (doc.requestFullscreen) {
    void doc.requestFullscreen().catch(() => ui.toast('Plein écran refusé par le navigateur.'));
  }
}

/** Panels of a built-in col route; null removes them from the scene. */
function setRouteCols(cols: ColInfo[] | null): void {
  // A col search still running must not replace the route's own cols.
  colsToken++;
  routeCols = cols;
  nearbyCols = cols ?? [];
  if (sceneReady) scene.setCols(cols ?? []);
  lastClimbCheck = 0;
  shownClimb = null;
  if (!cols) ui.showClimb(null);
}

/** Read a GPX file chosen on the start screen: it becomes the track to follow. */
async function loadRouteFile(file: File): Promise<void> {
  setRouteCols(null);
  let xml: string;
  try {
    xml = await file.text();
  } catch (error) {
    routeFailed(error);
    return;
  }
  await loadRouteText(xml);
}

/** Load one of the built-in col routes served with the app. */
async function loadBuiltinRoute(file: string): Promise<void> {
  ui.setStartBusy('Lecture du parcours GPX…');
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}parcours/${file}`);
    if (!res.ok) throw new Error(`fichier introuvable (${res.status})`);
    const xml = await res.text();
    setRouteCols(null);
    await loadRouteText(xml);
    if (route) {
      const col = colFromRoute(route);
      if (col) setRouteCols([col]);
    }
  } catch (error) {
    routeFailed(error);
  } finally {
    ui.setStartBusy(null);
  }
}

/** The import failed: nothing is followed and the rider is told why. */
function routeFailed(error: unknown): void {
  route = null;
  guide = null;
  setRouteCols(null);
  ui.setRouteInfo(null);
  pickerMap?.clearRoute();
  ui.toast(
    `GPX non chargé : ${error instanceof Error ? error.message : String(error)}`,
    6000,
  );
}

/** Read GPX text from an imported file or a built-in col route. */
async function loadRouteText(xml: string): Promise<void> {
  let parsed: GpxRoute;
  try {
    parsed = parseGpx(xml);
  } catch (error) {
    routeFailed(error);
    return;
  }
  await applyRoute(parsed);
}

/** Load a GPX route kept on the device from the Parcours tab. */
function loadSavedRoute(index: number): void {
  const track = savedGpxTracks[index];
  if (!track) return;
  setRouteCols(null);
  void applyRoute(routeFromTrack(track), true);
}

/** Rename a saved GPX route and keep the new name on the phone. */
async function renameSavedRoute(index: number, name: string): Promise<void> {
  const track = savedGpxTracks[index];
  if (!track) return;
  const next = renameGpxTrack(savedGpxTracks, index, name);
  const renamed = next[index];
  if (!renamed || renamed.name === track.name) return;
  savedGpxTracks = next;
  // The loaded route takes the new name too, so the panel stays in step.
  if (route && route.name === track.name) route = { ...route, name: renamed.name };
  const stored = await saveGpxTracks(savedGpxTracks);
  ui.setSavedRoutes(savedRouteItems());
  ui.toast(
    stored
      ? `Parcours renommé : « ${renamed.name} »`
      : 'Parcours renommé, mais non gardé : stockage indisponible.',
    3000,
  );
}

/**
 * Follow a loaded route: its first point is the departure and its altitudes
 * give the slopes of the roads it runs along, now and on the next rides.
 * Every imported route stays in the GPX list, with or without altitude.
 */
async function applyRoute(parsed: GpxRoute, alreadySaved = false): Promise<void> {
  // One guidance at a time: a loaded GPX replaces the chosen destination.
  if (destination) clearDestination(true);
  // Chosen departure sense: ticked, the trace is turned around so the
  // departure moves to the end of the parcours and the ride follows it back.
  route = routeForSense(parsed, ui.invertedSense);
  guide = null;
  guideEnded = false;
  const start = route.points[0];
  pickPlace(start.lon, start.lat, route.name);
  pickerMap?.centerOn(start.lon, start.lat, 14);
  // Altitudes of the file replace the game's relief on the roads the GPX
  // follows, and stay saved for later rides without a GPX. The saved track
  // keeps the order of the file, whatever the departure sense.
  const track = trackFromRoute(parsed);
  const hasAlt = track !== null && elevationPoints(track) !== null;
  let relief = ' Ce GPX n’a pas d’altitude : les pentes suivent le relief du jeu.';
  if (track) {
    if (hasAlt) {
      // Loading a GPX with altitudes brings the GPX percentages back after
      // they were forgotten.
      gpxOff = false;
      saveGpxOff();
    }
    if (alreadySaved) {
      relief = hasAlt
        ? ' Altitudes du GPX enregistré utilisées pour les pentes.'
        : ' Parcours enregistré sans altitude : les pentes suivent le relief du jeu.';
    } else if (isBuiltinTrack(track)) {
      // Built-in col traces live with the app: no need to store a copy.
      relief = ' Altitudes du GPX utilisées pour les pentes.';
    } else {
      const replaced = savedGpxTracks.some((saved) => sameRide(saved, track));
      const overflow = !replaced && savedGpxTracks.length >= MAX_SAVED_TRACKS;
      savedGpxTracks = rememberGpxTrack(savedGpxTracks, track);
      const stored = await saveGpxTracks(savedGpxTracks);
      const kept = stored
        ? overflow
          ? ` Seuls les ${MAX_SAVED_TRACKS} derniers GPX sont gardés : le plus ancien a été retiré.`
          : ' Gardé dans la liste des GPX téléchargés.'
        : ' Non gardé dans la liste : stockage indisponible.';
      relief = (hasAlt
        ? ' Altitudes du GPX utilisées pour les pentes.'
        : ' Ce GPX n’a pas d’altitude : les pentes suivent le relief du jeu.') + kept;
    }
    ui.setGpxAltInfo(savedGpxInfo(), canForgetGpx());
    ui.setSavedRoutes(savedRouteItems());
  }
  routeInfoRelief = relief;
  paintRouteInfo();
  // The whole trace is drawn on the start-screen map, framed to its bounds.
  // Reversed, the start and end markers swap places.
  pickerMap?.showRoute(
    route.points.map((point) => [point.lon, point.lat]),
    true,
  );
  const name = `Parcours « ${parsed.name} » chargé`;
  const sense = ui.invertedSense ? ' dans l’autre sens' : '';
  ui.toast(
    hasAlt ? `${name}${sense} · pentes du GPX utilisées` : `${name}${sense}`,
    3200,
  );
}

/** Text of the loaded route on the start screen, naming the departure end. */
function paintRouteInfo(): void {
  if (!route) {
    ui.setRouteInfo(null);
    return;
  }
  const km = formatKm(routeLength(route.points));
  const sense = ui.invertedSense
    ? 'Départ placé sur la fin du parcours, suivi dans l’autre sens ; '
    : 'Départ placé sur le début du parcours ; ';
  ui.setRouteInfo(
    `« ${route.name} » · ${km} km · ${route.points.length} points. ${sense}` +
      `les carrefours sont pris automatiquement.${routeInfoRelief}`,
  );
}

/** The route in the chosen departure sense: reversed when the box is ticked. */
function routeForSense(parsed: GpxRoute, inverted: boolean): GpxRoute {
  return inverted ? { ...parsed, points: [...parsed.points].reverse() } : parsed;
}

/**
 * « Inverser le sens de départ » on the start screen: a loaded route turns
 * around here (departure at the other end); a free ride or a destination
 * takes the other way when the ride starts.
 */
function setStartSense(inverted: boolean): void {
  if (started) return;
  if (!route) {
    const where = destination ? ` vers ${destination.label}` : '';
    refreshPickArrow();
    ui.toast(
      inverted ? `Départ dans l’autre sens${where}` : `Sens de départ rétabli${where}`,
      2400,
    );
    return;
  }
  route = { ...route, points: [...route.points].reverse() };
  guide = null;
  guideEnded = false;
  const start = route.points[0];
  pickPlace(start.lon, start.lat, route.name);
  pickerMap?.showRoute(
    route.points.map((point) => [point.lon, point.lat]),
    true,
  );
  // A built-in col keeps its foot and summit panels, now at the other end.
  if (routeCols) {
    const col = colFromRoute(route);
    if (col) setRouteCols([col]);
  }
  paintRouteInfo();
  ui.toast(
    inverted
      ? `« ${route.name} » suivi dans l’autre sens : départ à la fin du parcours`
      : `« ${route.name} » : départ au début du parcours`,
    3200,
  );
}

// ---------------------------------------------------------------------------
// Connexions : intervals.icu
// ---------------------------------------------------------------------------

function readIcuKey(): string {
  try {
    return localStorage.getItem(ICU_KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

function writeIcuKey(key: string): void {
  try {
    if (key) localStorage.setItem(ICU_KEY_STORAGE, key);
    else localStorage.removeItem(ICU_KEY_STORAGE);
  } catch {
    /* navigation privée : la clé ne vit que le temps de la session */
  }
}

function icuWeekLabel(start: Date): string {
  const end = addDays(start, 6);
  const from = start.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
  const to = end.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
  return `Semaine du ${from} au ${to}`;
}

/**
 * intervals.icu already knows the athlete's FTP, max heart rate and weight: one
 * tap in the Utilisateur tab fills them from there, instead of typing them
 * twice. Nothing is written to intervals.icu, the key stays on the phone.
 */
async function pullIcuAthlete(): Promise<void> {
  if (!icuKey) {
    ui.setAthleteStatus(
      'Connecte d’abord intervals.icu dans l’onglet Connexions : la clé reste sur cet appareil.',
    );
    return;
  }
  ui.setAthleteStatus('Lecture du profil intervals.icu…');
  try {
    const athlete = await fetchIcuAthlete(icuKey);
    const next = { ...riderProfile };
    const parts: string[] = [];
    if (athlete.ftp) {
      next.ftpW = athlete.ftp;
      parts.push(`FTP ${athlete.ftp} W`);
    }
    if (athlete.maxHr) {
      next.fcMax = athlete.maxHr;
      parts.push(`FC max ${athlete.maxHr} bpm`);
    }
    if (athlete.weightKg) {
      next.weightKg = athlete.weightKg;
      parts.push(`${athlete.weightKg} kg`);
    }
    if (parts.length === 0) {
      ui.setAthleteStatus('intervals.icu n’a pas ces valeurs : règle-les à la main.');
      return;
    }
    applyRider(next);
    ui.setAthleteStatus(`Repris d’intervals.icu : ${parts.join(', ')}.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.setAthleteStatus(`Profil non lu : ${message}. Vérifie la clé et la connexion.`);
  }
}

/** Read the week displayed in the Connexions tab from intervals.icu. */
async function refreshIcu(): Promise<void> {
  if (!icuKey) {
    ui.renderIcuWeek([], icuWeekLabel(icuWeek));
    ui.setIcuStatus(
      'Colle ta clé API intervals.icu puis connecte-toi : la semaine du jour apparaîtra ici.',
    );
    return;
  }
  const oldest = isoDay(icuWeek);
  const newest = isoDay(addDays(icuWeek, 6));
  ui.setIcuStatus('Lecture du calendrier intervals.icu…');
  try {
    const events = await fetchIcuEvents(icuKey, oldest, newest);
    const days = weekDays(icuWeek, events);
    ui.renderIcuWeek(days, icuWeekLabel(icuWeek));
    const count = days.reduce((sum, day) => sum + day.events.length, 0);
    ui.setIcuStatus(
      count === 0
        ? `Aucune séance planifiée du ${oldest} au ${newest}.`
        : `${count} séance${count > 1 ? 's' : ''} du ${oldest} au ${newest} · touche une ligne pour la lire.`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.renderIcuWeek([], icuWeekLabel(icuWeek));
    ui.setIcuStatus(`Calendrier indisponible : ${message}. Vérifie la clé et la connexion.`);
  }
}

// ---------------------------------------------------------------------------
// Entraînement structuré (séance intervals.icu)
// ---------------------------------------------------------------------------

/** A session tapped in the calendar: it becomes the program of the ride. */
function loadIcuWorkout(event: IcuEvent): void {
  const workout = buildWorkout(event);
  if (!workout) return;
  pendingWorkout = workout;
  // Shown in « Avant de partir », where the ERG mode is chosen before leaving.
  ui.setPendingWorkout(workout.name);
  // Already riding (the calendar is reachable before the start): the program
  // takes over now; otherwise it starts with the ride.
  if (started) startWorkout(workout);
}

/**
 * Active ou retire le mode ERG d'une séance : avec, la cible du bloc tient la
 * résistance ; sans, la pente et le braquet pilotent et la cible reste affichée.
 */
function setErgMode(on: boolean): void {
  ergMode = on;
  saveErgMode(on);
  if (workoutRunner) workoutRunner.erg = on;
  ui.setWorkoutErg(on);
  const trainerLive = trainer.kind === 'ftms' && trainer.connected;
  if (!trainerLive) {
    // Sans home trainer, la cible a pu laisser sa puissance dans la simulation :
    // le curseur reprend la valeur utilisée quand ERG est retiré, ou la cible
    // du bloc quand il revient.
    const target = on ? (workoutRunner?.targetPower ?? null) : null;
    if (target !== null) {
      physics.power = target;
      lastWorkoutPower = target;
    }
    ui.setPower(physics.power);
  }
  ui.toast(
    on
      ? 'Mode ERG activé : la puissance cible du bloc tient la résistance.'
      : trainerLive
        ? 'ERG désactivé : la pente et le braquet pilotent le home trainer.'
        : 'ERG désactivé : la puissance libre pilote le vélo, la cible reste affichée.',
    3500,
  );
}

function startWorkout(workout: Workout): void {
  workoutRunner?.stop();
  // A new session starts its own block log: the summary reports this one.
  workoutLog = [];
  workoutLogName = workout.name;
  workoutLogDuration = workout.duration;
  workoutLogBlocks = workout.steps.length;
  workoutRunner = new WorkoutRunner(workout, physics, {
    announce: (text) => {
      if (voiceEnabled) speak(text);
    },
  });
  workoutRunner.erg = ergMode;
  // The program drives the power: a fixed target speed would ignore it.
  physics.targetMode = false;
  ui.setTargetMode(false);
  lastWorkoutPower = -1;
  ui.showWorkout(true);
  workoutRunner.start();
  paintWorkout();
  ui.toast(
    `Entraînement « ${workout.name} » chargé dans la balade · ` +
      `${workout.steps.length} blocs · ${formatStepDuration(workout.duration)}`,
    5200,
  );
}

function stopWorkout(): void {
  workoutRunner?.stop();
  closeWorkoutBlocks();
  workoutRunner = null;
  pendingWorkout = null;
  ui.setPendingWorkout(null);
  lastWorkoutPower = -1;
  ui.showWorkout(false);
  ui.toast('Entraînement retiré : puissance libre.', 3000);
}

/** Le bouton ⏭ du panneau : bloc suivant, ou fin de la séance sur le dernier. */
function skipWorkoutBlock(): void {
  const runner = workoutRunner;
  if (!runner || runner.finished) return;
  runner.skip();
  if (runner.finished) {
    closeWorkoutBlocks();
    workoutRunner = null;
    lastWorkoutPower = -1;
    ui.showWorkout(false);
    ui.toast('Entraînement terminé.', 3000);
    return;
  }
  paintWorkout();
  const step = runner.step;
  ui.toast(
    `Bloc ${runner.index + 1}/${runner.workout.steps.length}` +
      (step ? ` · ${formatStepTarget(step)}` : ''),
    1800,
  );
}

/** Paint the current block, its target, the time left and the next block. */
function paintWorkout(): void {
  const runner = workoutRunner;
  const step = runner?.step;
  if (!runner || !step) return;
  const next = runner.nextStep;
  // La zone de FC à tenir est estimée pour chaque bloc en watts : le chiffre
  // est marqué « ≈ », la montre suit la FC réelle à côté.
  const heart =
    formatStepHeart(step) ??
    estimatedHeart(step, runner.workout.ftp ?? riderProfile.ftpW, riderProfile.fcMax);
  ui.paintWorkout({
    name: runner.workout.name,
    index: runner.index + 1,
    total: runner.workout.steps.length,
    target: formatStepTarget(step),
    heart,
    remaining: runner.remaining,
    next: next
      ? `ensuite ${formatStepDuration(next.duration)} · ${formatStepTarget(next)}`
      : 'dernier bloc',
    progress: runner.progress,
  });
  const target = runner.targetPower;
  if (target !== null && ergMode && Math.abs(target - lastWorkoutPower) >= 4) {
    lastWorkoutPower = target;
    ui.setPower(target);
  }
}

// ---------------------------------------------------------------------------
// Personnalisation du cycliste
// ---------------------------------------------------------------------------

/** The profile drives the 3D model, the physics mass and the wheel size. */
function applyRider(profile: RiderProfile): void {
  riderProfile = normalizeRider(profile);
  physics.mass = riderProfile.weightKg + BIKE_MASS_KG;
  physics.wheelCirc = 2 * Math.PI * wheelRadiusM(riderProfile);
  ui.setRider(riderProfile);
  saveRider(riderProfile);
  // Colours are repainted in place — free — while the geometry (height, wheel)
  // is rebuilt at most every 70 ms: a finger dragging a slider then keeps the
  // preview at its frame rate instead of rebuilding the model on every event.
  riderPreview?.setColours(riderProfile);
  // A downloaded jersey is painted with the jersey colour around the pictures:
  // changing that colour rebuilds the texture, once the finger has settled.
  if (jerseyRecord && jerseyColour !== riderProfile.jersey) scheduleJerseyPaint();
  // Same for downloaded socks: the picture is painted over the sock colour.
  if (wardrobe.socks && sockColour !== riderProfile.socks) scheduleSockPaint();
  scheduleRider3d();
}

/** Coalesce the slider events into one rebuild every few frames. */
function scheduleRider3d(): void {
  if (rider3dTimer !== 0) return;
  const wait = Math.max(0, RIDER_3D_INTERVAL - (performance.now() - rider3dAt));
  rider3dTimer = window.setTimeout(() => {
    rider3dTimer = 0;
    rider3dAt = performance.now();
    riderPreview?.setProfile(riderProfile);
    // The ride's cyclist sits behind the start screen: it is rebuilt when the
    // ride begins, not while the sliders are moving.
    if (started) scene.setRiderProfile(riderProfile);
    else riderGeometryStale = true;
  }, wait);
}

/** The preview scene is built the first time the tab is opened. */
function showRiderPreview(): void {
  if (riderPreview) {
    window.setTimeout(() => riderPreview?.resize(), 0);
    return;
  }
  const canvas = document.getElementById('rider-preview') as HTMLCanvasElement | null;
  if (!canvas) return;
  try {
    riderPreview = new RiderPreview(canvas, riderProfile);
  } catch {
    // Graphics refused for now: the tab still works, the preview comes back
    // when the tab is opened again.
    riderPreview = null;
    return;
  }
  watchGraphics(canvas);
  riderPreview.setHelmet(helmetModel);
  riderPreview.setGlasses(glassesModel);
  riderPreview.setJersey(jerseyMap);
  riderPreview.setSocks(sockMap);
}

/** The downloaded helmet, on the preview and on the cyclist of the ride. */
function wearHelmet(model: Object3D | null): void {
  helmetModel = model;
  riderPreview?.setHelmet(model);
  if (sceneReady) scene.setRiderHelmet(model);
}

/** Read the helmet kept on the phone, at boot. */
async function restoreHelmet(): Promise<void> {
  const record = await loadHelmetModel();
  if (!record) return;
  try {
    helmetRecord = record;
    wearHelmet(await parseHelmet(record));
    ui.setHelmet(`Casque importé : ${record.name}.`, true);
  } catch {
    helmetRecord = null;
    ui.setHelmet('Le casque enregistré n’a pas pu être lu : le casque fourni est utilisé.', false);
  }
}

/** Import a helmet model downloaded from the phone: .glb, or .gltf as JSON. */
async function importHelmet(file: File): Promise<void> {
  ui.setHelmet('Lecture du casque…', helmetRecord !== null);
  try {
    const data = /\.gltf$/i.test(file.name) ? await file.text() : await file.arrayBuffer();
    const record: HelmetRecord = { name: file.name, data, yaw: helmetRecord?.yaw ?? 0 };
    const model = await parseHelmet(record);
    helmetRecord = record;
    wearHelmet(model);
    await saveHelmetModel(record);
    ui.setHelmet(`Casque importé : ${file.name}.`, true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.setHelmet(
      `Import impossible : ${message}. Un fichier .glb est le plus sûr.`,
      helmetRecord !== null,
    );
  }
}

/** Turn the imported helmet by half a turn: glTF models face either way. */
async function flipHelmet(): Promise<void> {
  if (!helmetRecord) return;
  const record: HelmetRecord = { ...helmetRecord, yaw: helmetRecord.yaw ? 0 : Math.PI };
  try {
    const model = await parseHelmet(record);
    helmetRecord = record;
    wearHelmet(model);
    await saveHelmetModel(record);
    ui.setHelmet(`Casque importé : ${record.name}, pivoté de 180°.`, true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.setHelmet(`Rotation impossible : ${message}.`, true);
  }
}

async function removeHelmet(): Promise<void> {
  helmetRecord = null;
  wearHelmet(null);
  await clearHelmetModel();
  ui.setHelmet('Le casque fourni est utilisé.', false);
}

/** The downloaded glasses, on the preview and on the cyclist of the ride. */
function wearGlasses(model: Object3D | null): void {
  glassesModel = model;
  riderPreview?.setGlasses(model);
  if (sceneReady) scene.setRiderGlasses(model);
  // Importing a pair while the switch is off would show nothing: put them on.
  if (model && !riderProfile.glasses) applyRider({ ...riderProfile, glasses: true });
}

/**
 * A photo of glasses, hung in front of the eyes on a cut-out panel: the same
 * slot as a downloaded model, so one button takes either off.
 */
function wearGlassesPicture(texture: Texture, aspect: number): void {
  if (glassesPictureMap && glassesPictureMap !== texture) glassesPictureMap.dispose();
  glassesPictureMap = texture;
  wearGlasses(glassesPanel(texture, aspect));
}

/** Read the glasses kept on the phone, at boot. */
async function restoreGlasses(): Promise<void> {
  const record = await loadGlassesModel();
  if (!record) return;
  try {
    glassesRecord = record;
    if (isPictureRecord(record)) {
      const image: JerseyImage = {
        name: record.name,
        data: record.data as ArrayBuffer,
        mime: record.mime ?? 'image/jpeg',
      };
      const { texture, aspect } = await glassesPicture(image);
      wearGlassesPicture(texture, aspect);
    } else {
      wearGlasses(await parseModel(record));
    }
    ui.setGlasses(`Lunettes importées : ${record.name}.`, true, !isPictureRecord(record));
  } catch {
    glassesRecord = null;
    ui.setGlasses(
      'Les lunettes enregistrées n’ont pas pu être lues : les lunettes dessinées sont utilisées.',
      false,
    );
  }
}

/**
 * Import glasses downloaded from the phone: a glTF model (.glb, or .gltf as
 * JSON), or a photo of the pair (JPG, PNG, WebP), cut out and stood in front of
 * the eyes — a photo is taken face on, so it needs no modelling.
 */
async function importGlasses(file: File): Promise<void> {
  ui.setGlasses('Lecture des lunettes…', glassesRecord !== null);
  const photo = /^image\//.test(file.type) || /\.(png|jpe?g|webp)$/i.test(file.name);
  try {
    if (photo) {
      const image = await compactImage(file);
      const { texture, aspect } = await glassesPicture(image);
      const record: HelmetRecord = {
        name: file.name,
        data: image.data,
        yaw: 0,
        kind: 'image',
        mime: image.mime,
      };
      glassesRecord = record;
      wearGlassesPicture(texture, aspect);
      await saveGlassesModel(record);
      ui.setGlasses(`Lunettes importées : ${file.name}.`, true, false);
      return;
    }
    const data = /\.gltf$/i.test(file.name) ? await file.text() : await file.arrayBuffer();
    const record: HelmetRecord = { name: file.name, data, yaw: glassesRecord?.yaw ?? 0 };
    const model = await parseModel(record);
    glassesRecord = record;
    wearGlasses(model);
    await saveGlassesModel(record);
    ui.setGlasses(`Lunettes importées : ${file.name}.`, true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.setGlasses(
      `Import impossible : ${message}. Un fichier .glb est le plus sûr.`,
      glassesRecord !== null,
    );
  }
}

/** Turn the imported glasses by half a turn: glTF models face either way. */
async function flipGlasses(): Promise<void> {
  if (!glassesRecord) return;
  if (isPictureRecord(glassesRecord)) {
    ui.setGlasses('Une photo de lunettes se lit de face : rien à pivoter.', true, false);
    return;
  }
  const record: HelmetRecord = { ...glassesRecord, yaw: glassesRecord.yaw ? 0 : Math.PI };
  try {
    const model = await parseModel(record);
    glassesRecord = record;
    wearGlasses(model);
    await saveGlassesModel(record);
    ui.setGlasses(`Lunettes importées : ${record.name}, pivotées de 180°.`, true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.setGlasses(`Rotation impossible : ${message}.`, true);
  }
}

async function removeGlasses(): Promise<void> {
  glassesRecord = null;
  wearGlasses(null);
  if (glassesPictureMap) {
    glassesPictureMap.dispose();
    glassesPictureMap = null;
  }
  await clearGlassesModel();
  ui.setGlasses('Les lunettes dessinées sont utilisées.', false);
}

// ---------------------------------------------------------------------------
// Maillot téléchargé
// ---------------------------------------------------------------------------

/** Put a jersey texture on the preview, on the ride's cyclist, or take it off. */
function wearJersey(texture: Texture | null): void {
  const previous = jerseyMap;
  jerseyMap = texture;
  riderPreview?.setJersey(texture);
  if (sceneReady) scene.setRiderJersey(texture);
  if (previous && previous !== texture) previous.dispose();
}

/** Build the texture from the record and wear it. */
async function paintJersey(item: WardrobeItem): Promise<void> {
  const texture = await jerseyTexture(item, riderProfile.jersey);
  jerseyColour = riderProfile.jersey;
  wearJersey(texture);
  jerseyRecord = item;
  ui.setJersey(item);
}

/**
 * The blank jersey pattern, as a PNG to paint on: body and sleeves already in
 * place, so a picture lands right the first time.
 */
function downloadJerseyPattern(): void {
  const link = document.createElement('a');
  link.href = jerseyPatternSheet();
  link.download = 'patron-maillot.png';
  link.click();
}

/** Redraw the rail: which jerseys hang there, which one is worn, their cut-outs. */
async function refreshWardrobe(): Promise<void> {
  const missing = wardrobe.items.filter((item) => !jerseyThumbs.has(item.id));
  await Promise.all(
    missing.map(async (item) => {
      try {
        jerseyThumbs.set(item.id, await jerseyThumb(item));
      } catch {
        // No cut-out: the hanger falls back to the jersey colour.
      }
    }),
  );
  if (wardrobe.socks) {
    if (!sockThumbUrl) {
      try {
        sockThumbUrl = await sockThumb(wardrobe.socks);
      } catch {
        // No cut-out: the socks show their colour instead.
      }
    }
  } else {
    sockThumbUrl = null;
  }
  ui.setWardrobe(
    wardrobe.items.map((item) => ({
      id: item.id,
      name: item.name,
      thumb: jerseyThumbs.get(item.id) ?? null,
    })),
    wardrobe.activeId,
    sockThumbUrl,
  );
}

function newJerseyId(): string {
  return `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Everything the rider chose on this device, for the backup file. */
function currentBackupSettings(): BackupSettings {
  return {
    quality: quality.id,
    shadows: shadowsWanted,
    satellite: satelliteOn,
    bocage: bocageEnabled,
    fps: fpsCounterOn,
    autoQuality: autoQualityOn,
    camera: { ...cameraPrefs },
    environment: { ...envChoice },
    voice: voiceEnabled,
    erg: ergMode,
    gpxOff,
  };
}

/** Save all the rider's data of this browser in one file. */
function exportBackupFile(): void {
  const day = new Date().toISOString().slice(0, 10);
  const data: BackupData = {
    dressing: wardrobe,
    rider: riderProfile,
    settings: currentBackupSettings(),
    gpx: savedGpxTracks,
  };
  saveBlob(
    new Blob([exportBackup(data)], { type: 'application/json' }),
    `sauvegarde-enrouelibre-${day}.json`,
  );
  const count = wardrobe.items.length;
  const tracks = savedGpxTracks.length;
  ui.toast(
    `Sauvegarde téléchargée : ${count} maillot${count > 1 ? 's' : ''}, ` +
      `${tracks} parcours GPX, profil du cycliste et réglages.`,
    4200,
  );
}

/** Add the jerseys of a state to the dressing; what is already hanging stays. */
async function applyDressingBackup(backup: WardrobeState): Promise<string | null> {
  const known = new Set(wardrobe.items.map((item) => item.id));
  const added: WardrobeItem[] = [];
  let full = 0;
  for (const item of backup.items) {
    if (known.has(item.id)) continue;
    if (wardrobe.items.length + added.length >= MAX_JERSEYS) {
      full += 1;
      continue;
    }
    added.push(item);
  }
  const sockAdded = wardrobe.socks === null && backup.socks !== null;
  if (added.length === 0 && !sockAdded) {
    if (full > 0) {
      return `dressing plein (${MAX_JERSEYS} maillots au plus, ${full} non ajouté${full > 1 ? 's' : ''})`;
    }
    return backup.items.length > 0 || backup.socks ? 'maillots déjà dans le dressing' : null;
  }
  const previousActive = wardrobe.activeId;
  const nextItems = [...wardrobe.items, ...added];
  const activeId =
    previousActive ??
    (backup.activeId !== null && nextItems.some((item) => item.id === backup.activeId)
      ? backup.activeId
      : null);
  wardrobe = { items: nextItems, activeId, socks: wardrobe.socks ?? backup.socks };
  if (activeId !== null && activeId !== previousActive) {
    const worn = activeJersey(wardrobe);
    if (worn) {
      try {
        await paintJersey(worn);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        jerseyRecord = null;
        wearJersey(null);
        wardrobe = { ...wardrobe, activeId: null };
        ui.setJersey(null);
        ui.toast(`Le maillot restauré n’a pas pu être lu (${message}).`);
      }
    }
  }
  if (sockAdded && wardrobe.socks) {
    sockThumbUrl = null;
    try {
      await paintSocks(wardrobe.socks);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ui.toast(`L’image des chaussettes n’a pas pu être lue (${message}).`);
    }
  }
  await saveWardrobe(wardrobe);
  await refreshWardrobe();
  const parts: string[] = [];
  if (added.length > 0) {
    parts.push(
      `${added.length} maillot${added.length > 1 ? 's' : ''} ajouté${added.length > 1 ? 's' : ''}`,
    );
  }
  if (sockAdded) parts.push('image des chaussettes');
  const fullNote =
    full > 0
      ? ` (${full} non ajouté${full > 1 ? 's' : ''} : ${MAX_JERSEYS} maillots au plus)`
      : '';
  return `${parts.join(', ')}${fullNote}`;
}

/** Add the GPX routes of a backup; the routes already saved stay. */
async function applyGpxBackup(tracks: readonly SavedGpxTrack[]): Promise<string | null> {
  if (tracks.length === 0) return null;
  const next = [...savedGpxTracks];
  let added = 0;
  let full = 0;
  for (const track of tracks) {
    if (next.some((saved) => sameRide(saved, track))) continue;
    if (next.length >= MAX_SAVED_TRACKS) {
      full += 1;
      continue;
    }
    next.push(track);
    added += 1;
  }
  if (added === 0) {
    if (full > 0) {
      return `parcours GPX : liste pleine (${MAX_SAVED_TRACKS} au plus, ${full} non ajouté${full > 1 ? 's' : ''})`;
    }
    return 'parcours GPX déjà enregistrés';
  }
  savedGpxTracks = next;
  const stored = await saveGpxTracks(savedGpxTracks);
  ui.setSavedRoutes(savedRouteItems());
  let note = `${added} parcours GPX ajouté${added > 1 ? 's' : ''}`;
  if (full > 0) note += `, ${full} non ajouté${full > 1 ? 's' : ''} (${MAX_SAVED_TRACKS} au plus)`;
  if (!stored) note += ', non gardés : stockage indisponible';
  return note;
}

/** Apply the settings of a backup and keep them on this device; true when one was applied. */
function applySettingsBackup(settings: BackupSettings): boolean {
  let changed = false;
  let saved = false;
  const qualityId = settings.quality;
  if (
    typeof qualityId === 'string' &&
    Object.prototype.hasOwnProperty.call(QUALITY_PRESETS, qualityId)
  ) {
    quality = QUALITY_PRESETS[qualityId as QualityPreset['id']];
    shadowsWanted = quality.shadows;
    autoQuality.reset();
    ui.setQuality(quality.id);
    changed = true;
    saved = true;
  }
  if (typeof settings.shadows === 'boolean') {
    shadowsWanted = settings.shadows;
    ui.setShadows(shadowsWanted);
    changed = true;
    saved = true;
  }
  if (typeof settings.satellite === 'boolean') {
    setSatellite(settings.satellite);
    changed = true;
    saved = true;
  }
  if (typeof settings.bocage === 'boolean') {
    bocageEnabled = settings.bocage;
    ui.setBocage(bocageEnabled);
    if (!bocageEnabled) {
      if (sceneReady) scene.clearPhotoHedges();
      bocageAnchor.set = false;
      ui.setBocageStatus(BOCAGE_OFF);
    } else {
      ui.setBocageStatus(
        `Activé : les photos aériennes seront lues au départ d’une balade. ${BOCAGE_CREDITS}.`,
      );
    }
    changed = true;
    saved = true;
  }
  if (saved) {
    saveSettings();
    applyEffectiveQuality();
  }
  if (typeof settings.fps === 'boolean' || typeof settings.autoQuality === 'boolean') {
    if (typeof settings.fps === 'boolean') fpsCounterOn = settings.fps;
    if (typeof settings.autoQuality === 'boolean') {
      autoQualityOn = settings.autoQuality;
      autoQuality.reset();
    }
    savePerfPrefs();
    ui.setFps(fpsCounterOn);
    ui.setAutoQuality(autoQualityOn);
    applyEffectiveQuality();
    ui.updateFps(fpsShown, autoQualityOn ? autoQuality.level : 0);
    changed = true;
  }
  if (settings.camera) {
    const camera = settings.camera;
    const clampTo = (value: number, min: number, max: number): number =>
      Math.min(max, Math.max(min, value));
    cameraPrefs = {
      distance: clampTo(camera.distance, 2.5, 12),
      height: clampTo(camera.height, 0.3, 6),
      pitch: clampTo(camera.pitch, -10, 30),
      fov: clampTo(camera.fov, 50, 90),
      view: camera.view === 'handlebar' ? 'handlebar' : 'chase',
    };
    saveCameraPrefs();
    if (sceneReady) {
      scene.setCameraSettings(cameraPrefs);
      scene.setView(cameraPrefs.view);
    }
    ui.setCameraValues(cameraPrefs);
    ui.setCameraView(cameraPrefs.view);
    changed = true;
  }
  if (settings.environment) {
    const env = settings.environment;
    if (
      Object.prototype.hasOwnProperty.call(WEATHER_LABELS, env.weather) &&
      Object.prototype.hasOwnProperty.call(SEASON_LABELS, env.season)
    ) {
      const mode = env.mode === 'manual' ? 'manual' : 'live';
      const nowHour = Math.round(deviceHour(new Date())) % 24;
      envChoice = {
        mode,
        weather: env.weather as WeatherKind,
        season: env.season as SeasonKind,
        hour: mode === 'manual' ? Math.min(23, Math.max(0, Math.round(env.hour))) : nowHour,
      };
      saveEnvChoice(envChoice);
      ui.setEnvironment(envChoice);
      if (sceneReady) {
        if (envChoice.mode === 'live') void applyLiveEnvironment();
        else applyChosenEnvironment(envChoice);
      }
      changed = true;
    }
  }
  if (typeof settings.voice === 'boolean') {
    voiceEnabled = settings.voice;
    saveVoice(voiceEnabled);
    ui.setVoiceEnabled(voiceEnabled);
    if (!voiceEnabled && 'speechSynthesis' in window) window.speechSynthesis.cancel();
    changed = true;
  }
  if (typeof settings.erg === 'boolean') {
    ergMode = settings.erg;
    saveErgMode(ergMode);
    if (workoutRunner) workoutRunner.erg = ergMode;
    ui.setWorkoutErg(ergMode);
    changed = true;
  }
  if (typeof settings.gpxOff === 'boolean') {
    gpxOff = settings.gpxOff;
    saveGpxOff();
    changed = true;
  }
  return changed;
}

/** Put the rider's data of a backup file back into this browser. */
async function importBackupFile(file: File): Promise<void> {
  try {
    const backup = parseBackup(await file.text());
    const notes: string[] = [];
    if (backup.dressing) {
      const note = await applyDressingBackup(backup.dressing);
      if (note) notes.push(note);
    }
    if (backup.rider) {
      applyRider(backup.rider);
      notes.push('profil du cycliste');
    }
    if (backup.gpx) {
      const note = await applyGpxBackup(backup.gpx);
      if (note) notes.push(note);
    }
    if (applySettingsBackup(backup.settings)) notes.push('réglages');
    ui.setGpxAltInfo(savedGpxInfo(), canForgetGpx());
    ui.toast(
      notes.length > 0
        ? `Sauvegarde restaurée : ${notes.join(', ')}.`
        : 'Rien à restaurer dans ce fichier.',
      5000,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.toast(`Restauration refusée : ${message}.`, 5000);
  }
}

/** Put downloaded socks on the preview and on the ride's cyclist. */
function wearSocks(texture: Texture | null): void {
  const previous = sockMap;
  sockMap = texture;
  riderPreview?.setSocks(texture);
  if (sceneReady) scene.setRiderSocks(texture);
  if (previous && previous !== texture) previous.dispose();
}

/** Build the sock texture and wear it; null puts the sock colour back. */
async function paintSocks(image: JerseyImage | null): Promise<void> {
  if (!image) {
    sockColour = '';
    wearSocks(null);
    return;
  }
  const texture = await sockTexture(image, riderProfile.socks);
  sockColour = riderProfile.socks;
  wearSocks(texture);
}

/** The sock picture is painted over the sock colour: follow it, once settled. */
function scheduleSockPaint(): void {
  if (sockTimer !== 0) return;
  sockTimer = window.setTimeout(() => {
    sockTimer = 0;
    const image = wardrobe.socks;
    if (!image || sockColour === riderProfile.socks) return;
    void paintSocks(image).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      ui.toast(`Chaussettes illisibles : ${message}.`);
    });
  }, 150);
}

/** Import the sock picture shown in the dressing. */
async function importSocks(file: File): Promise<void> {
  try {
    const image = await compactImage(file);
    wardrobe = { ...wardrobe, socks: image };
    sockThumbUrl = null;
    await paintSocks(image);
    await saveWardrobe(wardrobe);
    await refreshWardrobe();
    ui.toast('Chaussettes détourées et enfilées.');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.toast(`Image refusée : ${message}. Essaie un PNG ou un JPEG.`);
  }
}

async function removeSocks(): Promise<void> {
  if (!wardrobe.socks) {
    ui.toast('Aucune image de chaussettes.');
    return;
  }
  wardrobe = { ...wardrobe, socks: null };
  sockThumbUrl = null;
  await paintSocks(null);
  await saveWardrobe(wardrobe);
  await refreshWardrobe();
  ui.toast('Image des chaussettes retirée : leur couleur revient.');
}

/** Bind the two pictures together, at most every 120 ms while they change. */
function scheduleJerseyPaint(): void {
  if (jerseyTimer !== 0) return;
  jerseyTimer = window.setTimeout(() => {
    jerseyTimer = 0;
    const record = jerseyRecord;
    if (!record) return;
    void paintJersey(record).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      ui.toast(`Maillot illisible : ${message}.`);
    });
  }, 120);
}

/** Read the dressing kept on the phone, at boot, and wear its active jersey. */
async function restoreJersey(): Promise<void> {
  wardrobe = await loadWardrobe();
  const worn = activeJersey(wardrobe);
  if (worn) {
    try {
      await paintJersey(worn);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      jerseyRecord = null;
      wearJersey(null);
      wardrobe = { ...wardrobe, activeId: null };
      ui.setJersey(null);
      ui.toast(`Le maillot enregistré n’a pas pu être lu (${message}).`);
    }
  }
  if (wardrobe.socks) {
    try {
      await paintSocks(wardrobe.socks);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ui.toast(`Les chaussettes enregistrées n’ont pas pu être lues (${message}).`);
    }
  }
  await refreshWardrobe();
}

/** Import one side of a downloaded jersey: a new front starts a new hanger. */
async function importJersey(side: 'front' | 'back', file: File): Promise<void> {
  try {
    const image = await compactImage(file);
    const worn = activeJersey(wardrobe);
    let item: WardrobeItem;
    if (!worn || (side === 'front' && worn.front !== null)) {
      item = {
        id: newJerseyId(),
        name: file.name.replace(/\.[^.]+$/, '') || 'Maillot',
        front: null,
        back: null,
        cutBackground: true,
        zoom: 1,
        shift: 0,
        shiftX: 0,
        added: Date.now(),
        [side]: image,
      };
      wardrobe = { ...wardrobe, items: [...wardrobe.items, item], activeId: item.id };
    } else {
      item = { ...worn, [side]: image };
      wardrobe = {
        ...wardrobe,
        items: wardrobe.items.map((entry) => (entry.id === item.id ? item : entry)),
        activeId: item.id,
      };
    }
    // The rail keeps the newest kits; the oldest one falls off the end.
    while (wardrobe.items.length > MAX_JERSEYS) {
      const dropped = wardrobe.items[0];
      jerseyThumbs.delete(dropped.id);
      wardrobe = { ...wardrobe, items: wardrobe.items.slice(1) };
    }
    jerseyThumbs.delete(item.id);

    await paintJersey(item);
    await saveWardrobe(wardrobe);
    await refreshWardrobe();
    ui.toast('Maillot détouré et accroché dans le dressing.');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.toast(`Image refusée : ${message}. Essaie un PNG ou un JPEG.`);
  }
}

/** Wear a jersey of the dressing, or the plain colour when none is picked. */
async function pickJersey(id: string | null): Promise<void> {
  const item = id ? (wardrobe.items.find((entry) => entry.id === id) ?? null) : null;
  wardrobe = { ...wardrobe, activeId: item?.id ?? null };
  if (item) {
    try {
      await paintJersey(item);
      ui.toast(`${item.name} enfilé.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ui.toast(`Maillot illisible : ${message}.`);
    }
  } else {
    jerseyRecord = null;
    wearJersey(null);
    ui.setJersey(null);
  }
  await saveWardrobe(wardrobe);
  await refreshWardrobe();
}

/** Keep the framing change in the wardrobe, so the hanger keeps it too. */
function updateWorn(patch: {
  zoom?: number;
  shift?: number;
  shiftX?: number;
  cutBackground?: boolean;
}): void {
  if (!jerseyRecord) return;
  const item: WardrobeItem = { ...jerseyRecord, ...patch };
  jerseyRecord = item;
  wardrobe = {
    ...wardrobe,
    items: wardrobe.items.map((entry) => (entry.id === item.id ? item : entry)),
    activeId: item.id,
  };
  scheduleJerseyPaint();
  void saveWardrobe(wardrobe);
}

function setJerseyAdjust(zoom: number, shift: number, shiftX: number): void {
  updateWorn({ zoom, shift, shiftX });
}

function setJerseyOptions(cutBackground: boolean): void {
  updateWorn({ cutBackground });
}

/** Take the worn jersey off the rail; the plain colour comes back. */
async function removeJersey(): Promise<void> {
  const worn = activeJersey(wardrobe);
  if (!worn) {
    ui.toast('Aucun maillot à retirer.');
    return;
  }
  jerseyThumbs.delete(worn.id);
  wardrobe = {
    ...wardrobe,
    items: wardrobe.items.filter((entry) => entry.id !== worn.id),
    activeId: null,
  };
  jerseyRecord = null;
  wearJersey(null);
  ui.setJersey(null);
  await saveWardrobe(wardrobe);
  await refreshWardrobe();
  ui.toast('Maillot retiré du dressing : la couleur du maillot revient.');
}

/** Remove the imported GPX track and its guidance, without any message. */
function dropGpxRoute(): void {
  route = null;
  routeInfoRelief = '';
  guide = null;
  guideEnded = false;
  setRouteCols(null);
  ui.setRouteInfo(null);
  pickerMap?.clearRoute();
  hudMap?.clearRoute();
}

function clearRoute(): void {
  dropGpxRoute();
  // Free ride again: the arrow of the road under the chosen point comes back.
  if (pickArrowPick) void updatePickArrow(pickArrowPick);
  ui.toast(
    'Parcours GPX retiré : choix libre aux carrefours. Les pentes GPX gardées restent actives.',
    4200,
  );
}

/**
 * Download the ride as GPX: the trace actually covered, with its altitudes and
 * timestamps. Kept in memory, so nothing leaves the phone before this click.
 */
function exportGpx(): void {
  const points = rideTrack.points;
  if (!started || points.length < 2) {
    ui.toast('Roule un peu avant de télécharger la sortie.');
    return;
  }
  const start = points[0].time;
  const name = `EnRoueLibre — ${new Date(start).toLocaleDateString('fr-FR')}`;
  const blob = new Blob([toGpx(points, { name, time: start })], {
    type: 'application/gpx+xml',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = gpxFileName(start);
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  ui.toast(
    `Sortie téléchargée : ${points.length} points, ${(physics.distance / 1000).toFixed(1)} km.`,
  );
}

/** `4:12`, or `1:05:22` past the hour: the clock of the ride and its blocks. */
function clock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${minutes}:${String(rest).padStart(2, '0')}`;
}

/** Close the workout blocks still open at the given time (summary, stop). */
function closeWorkoutBlocks(now = Date.now()): void {
  for (const entry of workoutLog) {
    if (!entry) continue;
    if (typeof entry.start === 'number' && entry.end === undefined && now > entry.start) {
      entry.end = now;
    }
  }
}

/** Follow the block of the session being ridden, for the summary. */
function logWorkout(dt: number): void {
  const runner = workoutRunner;
  if (!runner || runner.finished || runner.index < 0) return;
  const step = runner.step;
  if (!step) return;
  let entry = workoutLog[runner.index];
  if (!entry) {
    const now = Date.now();
    const previous = workoutLog[runner.index - 1];
    if (previous && previous.end === undefined && typeof previous.start === 'number') {
      previous.end = Math.max(previous.start, now);
    }
    entry = {
      duration: step.duration,
      power: step.power,
      powerEnd: step.powerEnd,
      done: 0,
      watts: 0,
      start: now,
    };
    workoutLog[runner.index] = entry;
  }
  // Paused pedals do not count: the block is measured on time actually ridden.
  if (!physics.running) return;
  entry.done += dt;
  entry.watts += physics.power * dt;
}

/** The session as it was ridden, block by block, next to what it asked for. */
function workoutSummary(): SummaryWorkout | null {
  if (workoutLog.length === 0) return null;
  const blocks = workoutLog.map((entry, index) => {
    const target =
      entry.power === null
        ? 'libre'
        : entry.powerEnd !== null && entry.powerEnd !== entry.power
          ? `${entry.power}–${entry.powerEnd} W`
          : `${entry.power} W`;
    return {
      index: index + 1,
      planned: clock(entry.duration),
      target,
      done: clock(Math.min(entry.duration, entry.done)),
      average: `${entry.done > 0 ? Math.round(entry.watts / entry.done) : 0} W`,
      complete: entry.done >= entry.duration - 1,
    };
  });
  const finished = blocks.filter((block) => block.complete).length;
  return {
    name: workoutLogName ?? 'Entraînement',
    head:
      `${finished} bloc${finished > 1 ? 's' : ''} terminé${finished > 1 ? 's' : ''} ` +
      `sur ${workoutLogBlocks} · ${clock(workoutLogDuration)} prévues`,
    blocks,
  };
}

/** Distance and time of a saved ride, shown on the « Reprendre » button. */
function resumeLabel(ride: SavedRide): string {
  return `${formatKm(ride.physics.distance)} km · ${clock(ride.physics.time)}`;
}

/** Snapshot of the ride in progress, or null when no ride is running. */
function captureRide(): SavedRide | null {
  if (!started || !proj || !ride) return null;
  const pose = ride.pose;
  const geo = proj.toGeo(pose.x, pose.z);
  const runner = workoutRunner && !workoutRunner.finished ? workoutRunner : null;
  const state = runner?.snapshot();
  return {
    version: 1,
    savedAt: Date.now(),
    lon: geo.lon,
    lat: geo.lat,
    bearing: pose.bearing,
    radius: region.radius,
    physics: physics.snapshot(),
    track: rideTrack.points.map((point) => ({ ...point })),
    workout: {
      workout: runner ? runner.workout : null,
      index: state?.index ?? -1,
      remaining: state?.remaining ?? 0,
      log: workoutLog.map((entry) => ({ ...entry })),
      name: workoutLogName,
      duration: workoutLogDuration,
      blocks: workoutLogBlocks,
      pending: pendingWorkout,
    },
    destination: destination ? { ...destination } : null,
    route: route ? { name: route.name, points: route.points.map((point) => ({ ...point })) } : null,
    place: ridePlace,
    laps: { intervals: rideIntervals.map((interval) => ({ ...interval })), openStart: intervalStart },
  };
}

/** Save the current ride on the phone; does nothing outside a ride. */
function persistRideNow(): void {
  if (!started) return;
  const snapshot = captureRide();
  if (!snapshot) return;
  savedRide = snapshot;
  // One write at a time: a slow phone must not queue copies of a long track.
  if (rideSaveBusy) return;
  rideSaveBusy = true;
  void writeSavedRide(snapshot).finally(() => {
    rideSaveBusy = false;
  });
}

// ---------------------------------------------------------------------------
// Graphics loss
// ---------------------------------------------------------------------------

/** Every canvas whose graphics context we watch (3D view, maps, preview). */
const watchedGraphics = new Set<HTMLCanvasElement>();
/** Lost canvases, each with the timer asking the browser for its context back. */
const lostGraphics = new Map<HTMLCanvasElement, number>();

/**
 * Ask the browser to hand a canvas its lost WebGL context back. Three.js and
 * MapLibre rebuild their own GPU resources when the context returns.
 */
function restoreGraphicsContext(canvas: HTMLCanvasElement): boolean {
  try {
    const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
    const ext = gl?.getExtension('WEBGL_lose_context');
    if (!ext) return false;
    ext.restoreContext();
    return true;
  } catch {
    return false;
  }
}

/**
 * The phone took the graphics context away (background, GPU reset). The ride is
 * saved at once, then the context is asked back: three.js and the maps rebuild
 * their GPU resources when it returns and the ride goes on where it was. The
 * page is never reloaded by itself: a phone that refuses a new context right
 * after the cut used to open a white start screen with dead buttons.
 */
function loseGraphics(canvas: HTMLCanvasElement): void {
  // A map being closed loses its context on purpose.
  if (!canvas.isConnected || lostGraphics.has(canvas)) return;
  persistRideNow();
  freewheel.silence();
  if (lostGraphics.size === 0) {
    ui.toast('Affichage interrompu par le téléphone. Reprise en cours…', 6000);
  }
  // The browser normally restores a context on its own when the GPU is back;
  // asking directly gives it a nudge. Stop asking once the context returns.
  const stop = (): void => {
    window.clearInterval(ask);
    lostGraphics.delete(canvas);
  };
  const ask = window.setInterval(() => {
    if (!lostGraphics.has(canvas)) {
      window.clearInterval(ask);
      return;
    }
    // A closed map (or preview) will not come back: stop asking for it.
    if (!canvas.isConnected) {
      stop();
      return;
    }
    restoreGraphicsContext(canvas);
  }, 1500);
  lostGraphics.set(canvas, ask);
  restoreGraphicsContext(canvas);
}

/** Check the watched canvases when the rider comes back to the app. */
function recoverLostGraphics(): void {
  for (const canvas of watchedGraphics) {
    if (!canvas.isConnected || lostGraphics.has(canvas)) continue;
    try {
      const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
      if (gl?.isContextLost()) loseGraphics(canvas);
    } catch {
      // The canvas is being rebuilt: nothing to recover here.
    }
  }
}

/** Follow a canvas: a lost context starts the recovery, a restored one ends it. */
function watchGraphics(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  watchedGraphics.add(canvas);
  canvas.addEventListener('webglcontextlost', () => loseGraphics(canvas));
  canvas.addEventListener('webglcontextrestored', () => {
    const timer = lostGraphics.get(canvas);
    if (timer === undefined) return;
    window.clearInterval(timer);
    lostGraphics.delete(canvas);
    if (lostGraphics.size === 0) ui.toast('Affichage rétabli.');
  });
}

/** Stop following a canvas whose graphics context is gone for good. */
function unwatchGraphics(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  watchedGraphics.delete(canvas);
  const timer = lostGraphics.get(canvas);
  if (timer !== undefined) {
    window.clearInterval(timer);
    lostGraphics.delete(canvas);
  }
}

/**
 * Build the start-screen map. It is closed while riding and built again on
 * return: a second MapLibre map behind the ride kept its WebGL context, its
 * worker and its tiles in memory for nothing, and Android kills tabs that hold
 * too much.
 */
function openPickerMap(onReady?: () => void): void {
  if (pickerMap) {
    if (onReady) pickerMap.onReady(onReady);
    return;
  }
  const container = document.getElementById('pick-map');
  if (!container) return;
  try {
    pickerMap = new MapView(container, {
      lon: pickerMarkerLon ?? DEFAULT_START.lon,
      lat: pickerMarkerLat ?? DEFAULT_START.lat,
      zoom: 14,
      onClick: (lon, lat) => {
        const label = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
        if (ui.pickTarget === 'destination') setDestination(lon, lat, label);
        else pickPlace(lon, lat, label);
      },
    });
  } catch {
    pickerMap = null;
    return;
  }
  watchGraphics(pickerMap.map.getCanvas());
  pickerMap.onReady(() => {
    if (!pickerMap) return;
    if (pickerMarkerLon !== null && pickerMarkerLat !== null) {
      pickerMap.setPick(pickerMarkerLon, pickerMarkerLat);
      refreshPickArrow();
    }
    if (route) pickerMap.showRoute(route.points.map((point) => [point.lon, point.lat]));
    if (destination) pickerMap.setDestination(destination.lon, destination.lat);
  });
  if (onReady) pickerMap.onReady(onReady);
}

function closePickerMap(): void {
  if (!pickerMap) return;
  unwatchGraphics(pickerMap.map.getCanvas());
  pickerMap.destroy();
  pickerMap = null;
}

function closeHudMap(): void {
  if (!hudMap) return;
  unwatchGraphics(hudMap.map.getCanvas());
  hudMap.destroy();
  hudMap = null;
}

/**
 * Let the rider preview go while the ride runs: its WebGL context and the
 * second cyclist model stayed alive behind the 3D view for the whole ride.
 * The canvas is replaced so the next preview gets a fresh graphics context.
 */
function releaseRiderPreview(): void {
  if (!riderPreview) return;
  const old = document.getElementById('rider-preview') as HTMLCanvasElement | null;
  riderPreview.dispose();
  riderPreview = null;
  if (!old) return;
  unwatchGraphics(old);
  const fresh = document.createElement('canvas');
  fresh.id = old.id;
  fresh.className = old.className;
  old.replaceWith(fresh);
}

/** Build the preview again when its tab is the one open on the start screen. */
function restoreRiderPreviewIfShown(): void {
  const tab = document.getElementById('tab-rider');
  if (tab && !tab.classList.contains('hidden')) showRiderPreview();
}

/**
 * The home button « Reprendre la balade »: open the pre-ride window so the
 * sensors can be connected again before the ride starts where it stopped.
 */
async function openResumeRide(): Promise<void> {
  if (loading || started) return;
  const data = savedRide ?? (await readSavedRide());
  if (!data) {
    savedRide = null;
    ui.setResumeRide(null);
    ui.toast('Aucune balade à reprendre.');
    return;
  }
  savedRide = data;
  const parts = [
    `Reprise : ${formatKm(data.physics.distance)} km · ${clock(data.physics.time)} au compteur`,
  ];
  if (data.route) parts.push(`parcours « ${data.route.name} »`);
  else if (data.destination) parts.push(`vers ${data.destination.label}`);
  ui.openResumePreride(parts.join(' · '));
}

/** « Reprendre la balade » in the pre-ride window: load the saved ride again. */
async function resumeSavedRide(): Promise<void> {
  if (loading || started) return;
  const data = savedRide ?? (await readSavedRide());
  if (!data) {
    savedRide = null;
    ui.setResumeRide(null);
    ui.toast('Aucune balade à reprendre.');
    return;
  }
  savedRide = data;
  await startRide({ lon: data.lon, lat: data.lat }, data.radius, false, data);
}

/** Put the session of a resumed ride back where it stopped, without a new toast. */
function restoreWorkout(saved: SavedRideWorkout): void {
  workoutLog = saved.log.map((entry) => ({ ...entry }));
  // The block that was in progress starts again now: the interruption is not
  // part of its lap on Garmin.
  const openBlock = workoutLog[workoutLog.length - 1];
  if (openBlock && openBlock.end === undefined) openBlock.start = Date.now();
  workoutLogName = saved.name;
  workoutLogDuration = saved.duration;
  workoutLogBlocks = saved.blocks;
  pendingWorkout = saved.pending;
  lastWorkoutPower = -1;
  workoutRunner?.stop();
  workoutRunner = null;
  ui.showWorkout(false);
  if (!saved.workout) return;
  const workout = saved.workout;
  workoutRunner = new WorkoutRunner(workout, physics, {
    announce: (text) => {
      if (voiceEnabled) speak(text);
    },
  });
  workoutRunner.erg = ergMode;
  workoutRunner.restore(saved.index, saved.remaining);
  ui.showWorkout(true);
  paintWorkout();
}

/** The stop button of the HUD: the ride pauses, and the sheet asks what next. */
function pauseRide(): void {
  if (!started) return;
  physics.running = false;
  ui.setRunning(false);
  freewheel.silence();
  const km = (physics.distance / 1000).toFixed(2).replace('.', ',');
  ui.showPause(
    true,
    `${clock(physics.time)} · ${km} km · ${Math.round(physics.avgPower)} W de moyenne`,
  );
}

function resumeRide(): void {
  ui.showPause(false);
  if (!started) return;
  physics.running = true;
  ui.setRunning(true);
}

/** The track of a ride, drawn on the map of the summary. */
function showSummaryMap(points: readonly TrackPoint[]): void {
  const container = document.getElementById('summary-map');
  if (!container) return;
  summaryMap?.destroy();
  summaryMap = null;
  const first = points[0];
  const pairs = points.map((point): [number, number] => [point.lon, point.lat]);
  // The sheet is open by now: the map needs its size to frame the track.
  window.setTimeout(() => {
    try {
      summaryMap = new MapView(container, {
        lon: first?.lon ?? DEFAULT_START.lon,
        lat: first?.lat ?? DEFAULT_START.lat,
        zoom: 15,
      });
      watchGraphics(summaryMap.map.getCanvas());
      summaryMap.showRoute(pairs, true);
      summaryMap.resize();
    } catch {
      // No map on the summary (graphics refused): the figures still show.
      summaryMap = null;
    }
  }, 90);
}

/** One line of the finished-rides list on the start screen. */
function historyView(entry: RideHistoryEntry): HistoryItemView {
  const date = new Date(entry.metrics.start);
  const day = date.toLocaleDateString('fr-FR', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
  const hour = `${String(date.getHours()).padStart(2, '0')} h ${String(date.getMinutes()).padStart(2, '0')}`;
  const m = entry.metrics;
  const power = `moy. ${Math.round(m.avgPower)} W`;
  return {
    id: entry.id,
    title: `${day} · ${hour}`,
    line: `${formatKm(m.distance)} km · ${clock(m.duration)} · D+ ${Math.round(m.elevationGain)} m`,
    detail: entry.workout ? `${power} · ${entry.workout.name}` : power,
  };
}

/** Read the finished rides of the phone and show them under the start button. */
async function refreshRideHistory(): Promise<void> {
  rideHistory = await loadRideHistory();
  ui.setRideHistory(rideHistory.map(historyView));
}

/** Remove one finished ride from the phone. */
async function deleteHistoryEntry(id: string): Promise<void> {
  await removeRideHistory(id);
  if (viewedHistory?.id === id) closeHistorySummary();
  await refreshRideHistory();
  ui.toast('Sortie supprimée.');
}

/** Remove every finished ride from the phone. */
async function clearHistory(): Promise<void> {
  await clearRideHistory();
  closeHistorySummary();
  await refreshRideHistory();
  ui.toast('Sorties supprimées.');
}

/** Open the summary of a finished ride, with its map, workout and downloads. */
function openHistoryEntry(id: string): void {
  const entry = rideHistory.find((item) => item.id === id);
  if (!entry) {
    ui.toast('Cette sortie n’est plus dans l’historique.');
    void refreshRideHistory();
    return;
  }
  viewedHistory = entry;
  ui.showSummary({
    stats: entry.stats,
    workout: entry.workout,
    charts: { points: entry.track, profile: riderProfile },
    intervals: intervalSummaries(entry.track, entry.laps ?? []),
  });
  // The start-screen map hides behind the summary: close it before the
  // summary map takes a graphics context of its own.
  closePickerMap();
  showSummaryMap(entry.track);
}

/** Close the summary of a finished ride: the rider stays on the start screen. */
function closeHistorySummary(): void {
  viewedHistory = null;
  summaryMap?.destroy();
  summaryMap = null;
  openPickerMap();
}

/** Bouton d'intervalle : un appui l'ouvre, l'appui suivant le ferme. */
function toggleInterval(): void {
  if (!started) return;
  const now = Date.now();
  if (intervalStart === null) {
    intervalStart = now;
    finishedInterval = null;
    const number = rideIntervals.length + 1;
    ui.setLap(true, number, 0);
    paintIntervalCard();
    ui.toast(`Intervalle ${number} démarré.`, 1600);
    return;
  }
  if (now - intervalStart < 1000) {
    ui.toast('Intervalle trop court : appuie de nouveau pour le terminer.', 2200);
    return;
  }
  const number = rideIntervals.length + 1;
  const interval: RideInterval = { start: intervalStart, end: now };
  rideIntervals.push(interval);
  intervalStart = null;
  const figures = measureLaps(rideTrack.points, [
    { ...interval, kind: 'interval', number },
  ])[0];
  // Le cadre reste ouvert sur le résultat jusqu'à ce que le cycliste le ferme.
  // La puissance vient de la même règle que le chrono en direct : la dernière
  // valeur lue tient jusqu'à la fin, même si le vélo n'a pas encore avancé de 5 m.
  const livePower = averagePowerInSpan(rideTrack.points, interval.start, interval.end);
  finishedInterval = {
    number,
    active: false,
    elapsed: (interval.end - interval.start) / 1000,
    avgPower: livePower ?? figures?.avgPower ?? null,
  };
  ui.setLap(false, rideIntervals.length + 1, 0);
  paintIntervalCard();
  const parts = [`Intervalle ${number} terminé`, clock((interval.end - interval.start) / 1000)];
  if (finishedInterval.avgPower !== null) parts.push(`${Math.round(finishedInterval.avgPower)} W`);
  if (figures && figures.distance > 0) parts.push(`${formatKm(figures.distance)} km`);
  ui.toast(parts.join(' · '), 3200);
}

/** Peint le cadre d'intervalle : chrono et puissance moyenne en direct, ou résultat gardé. */
function paintIntervalCard(): void {
  if (!started) {
    ui.paintInterval(null);
    return;
  }
  if (intervalStart !== null) {
    const now = Date.now();
    ui.paintInterval({
      number: rideIntervals.length + 1,
      active: true,
      elapsed: Math.max(0, (now - intervalStart) / 1000),
      avgPower: averagePowerInSpan(rideTrack.points, intervalStart, now),
    });
    return;
  }
  ui.paintInterval(finishedInterval);
}

/** Ferme le cadre d'un intervalle terminé (l'intervalle reste dans le résumé). */
function closeIntervalResult(): void {
  if (intervalStart !== null) return;
  finishedInterval = null;
  ui.paintInterval(null);
}

/** Leaving the ride: the summary of what was done, then the home screen. */
function quitToSummary(): void {
  if (!started) return;
  const now = Date.now();
  ui.showPause(false);
  freewheel.silence();
  physics.running = false;
  ui.setRunning(false);
  // The workout blocks and an interval still open end with the ride.
  closeWorkoutBlocks(now);
  const intervals = rideIntervals.map((interval) => ({ ...interval }));
  if (intervalStart !== null && now > intervalStart) {
    // The open interval ends with the ride: keep it with the others so a
    // resumed ride and the history find the same intervals.
    const closed: RideInterval = { start: intervalStart, end: now };
    intervals.push(closed);
    rideIntervals.push({ ...closed });
  }
  intervalStart = null;
  finishedInterval = null;
  ui.paintInterval(null);
  const t = physics.telemetry();
  const kmh = (mps: number) => `${(mps * 3.6).toFixed(1).replace('.', ',')} km/h`;
  const track = rideTrack.points.map((point) => ({ ...point }));
  const heart = heartRateStats(track);
  const blocks: RideBlockSpan[] = [];
  for (const entry of workoutLog) {
    if (
      entry &&
      typeof entry.start === 'number' &&
      typeof entry.end === 'number' &&
      entry.end > entry.start
    ) {
      blocks.push({ start: entry.start, end: entry.end });
    }
  }
  const rideStartMs = track[0]?.time ?? now;
  const rideEndMs = track[track.length - 1]?.time ?? now;
  summaryLaps = track.length > 1 ? buildRideLaps(rideStartMs, rideEndMs, intervals, blocks) : [];
  const stats: SummaryStat[] = [
    { label: 'Durée', value: clock(t.time) },
    { label: 'Distance', value: `${(t.distance / 1000).toFixed(2).replace('.', ',')} km` },
    { label: 'D+', value: `${Math.round(t.elevationGain)} m` },
    { label: 'Vitesse moy.', value: kmh(t.avgSpeed) },
    { label: 'Vitesse max', value: kmh(physics.maxSpeed) },
    { label: 'Puissance moy.', value: `${Math.round(t.avgPower)} W` },
    { label: 'Puissance max', value: `${Math.round(physics.maxPower)} W` },
    { label: 'Cadence moy.', value: `${Math.round(t.avgCadence)} rpm` },
    { label: 'Cadence max', value: `${Math.round(physics.maxCadence)} rpm` },
    ...(heart
      ? [
          { label: 'FC moy.', value: `${heart.avg} bpm` },
          { label: 'FC max', value: `${heart.max} bpm` },
        ]
      : []),
    { label: 'Pente moy.', value: `${t.avgGrade.toFixed(1).replace('.', ',')} %` },
    { label: 'Altitude moy.', value: `${Math.round(t.avgAltitude)} m` },
  ];
  const data: SummaryData = {
    stats,
    workout: workoutSummary(),
    charts: { points: track, profile: riderProfile },
    intervals: intervalSummaries(track, summaryLaps),
  };
  viewedHistory = null;
  // The finished ride joins the history of the phone: its summary, its track
  // and the raw figures the GPX, TCX and FIT downloads need later.
  if (t.time > 0 && track.length > 0) {
    const entry: RideHistoryEntry = {
      version: 1,
      id: String(Date.now()),
      stats,
      workout: data.workout,
      metrics: {
        start: track[0].time,
        duration: t.time,
        distance: t.distance,
        elevationGain: t.elevationGain,
        avgPower: t.avgPower,
        maxPower: physics.maxPower,
        avgCadence: t.avgCadence,
        maxCadence: physics.maxCadence,
        maxSpeed: physics.maxSpeed,
      },
      track,
      place: ridePlace,
      ...(hasTrainingLaps(summaryLaps) ? { laps: summaryLaps.map((lap) => ({ ...lap })) } : {}),
    };
    void addRideHistory(entry).then(() => refreshRideHistory());
  }
  ui.showSummary(data);
  ui.showHud(false);
  // The ride is over: the live map goes now, the 3D view stops drawing and its
  // world is freed before the summary map takes the graphics memory.
  summaryOpen = true;
  closeHudMap();
  scene.releaseWorld();
  showSummaryMap(track);
}

/** The figures and trace of the ride open in the summary: the live ride, or one of the history. */
function summaryRide(): (RideHistoryMetrics & {
  points: readonly TrackPoint[];
  place: string;
  laps?: readonly RideLap[];
}) | null {
  if (viewedHistory) {
    return {
      points: viewedHistory.track,
      ...viewedHistory.metrics,
      place: viewedHistory.place ?? '',
      laps: viewedHistory.laps,
    };
  }
  if (!started || rideTrack.points.length === 0) return null;
  const t = physics.telemetry();
  return {
    points: rideTrack.points,
    start: rideTrack.points[0].time,
    duration: t.time,
    distance: t.distance,
    elevationGain: t.elevationGain,
    avgPower: t.avgPower,
    maxPower: physics.maxPower,
    avgCadence: t.avgCadence,
    maxCadence: physics.maxCadence,
    maxSpeed: physics.maxSpeed,
    place: ridePlace,
    laps: summaryLaps,
  };
}

/** Hand a generated file to the browser under the given name. */
function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** The ride as a Garmin activity: a virtual ride signed « En roue libre ». */
function downloadTcx(): void {
  const ride = summaryRide();
  if (!ride) {
    ui.toast('Aucune sortie à télécharger.');
    return;
  }
  const title = garminTitle(ride.place);
  const tcx = toTcx({
    name: title,
    points: ride.points,
    start: ride.start,
    duration: ride.duration,
    distance: ride.distance,
    elevationGain: ride.elevationGain,
    avgPower: ride.avgPower,
    avgCadence: ride.avgCadence,
    maxSpeed: ride.maxSpeed,
    laps: ride.laps,
  });
  saveBlob(
    new Blob([tcx], { type: 'application/vnd.garmin.tcx+xml' }),
    tcxFileName(ride.start, ride.place),
  );
  ui.toast(`Séance « ${title} » téléchargée (.tcx).`, 4000);
}

/** The same ride as a FIT: the only file Garmin files under « Vélo virtuel ». */
function downloadFit(): void {
  const ride = summaryRide();
  if (!ride) {
    ui.toast('Aucune sortie à télécharger.');
    return;
  }
  const title = garminTitle(ride.place);
  const bytes = toFit({
    points: ride.points,
    start: ride.start,
    duration: ride.duration,
    distance: ride.distance,
    elevationGain: ride.elevationGain,
    avgPower: ride.avgPower,
    maxPower: ride.maxPower,
    avgCadence: ride.avgCadence,
    maxCadence: ride.maxCadence,
    maxSpeed: ride.maxSpeed,
    place: ride.place,
    laps: ride.laps,
  });
  saveBlob(
    new Blob([bytes.buffer as ArrayBuffer], { type: 'application/vnd.garmin.fit' }),
    fitFileName(ride.start, ride.place),
  );
  ui.toast(`Séance « ${title} » téléchargée (.fit, vélo virtuel).`, 4000);
}

/** The trace of the ride open in the summary, as a GPX 1.1 file. */
function downloadSummaryGpx(): void {
  const ride = summaryRide();
  if (!ride || ride.points.length < 2) {
    ui.toast('Roule un peu avant de télécharger la sortie.');
    return;
  }
  const name = `EnRoueLibre — ${new Date(ride.start).toLocaleDateString('fr-FR')}`;
  saveBlob(
    new Blob([toGpx(ride.points, { name, time: ride.start })], { type: 'application/gpx+xml' }),
    gpxFileName(ride.start),
  );
  ui.toast(
    `Trace téléchargée : ${ride.points.length} points, ${formatKm(ride.distance)} km.`,
  );
}

function quitRide(): void {
  // Leaving the ride keeps it aside: the home screen offers « Reprendre ».
  if (started) {
    const snapshot = captureRide();
    if (snapshot) {
      savedRide = snapshot;
      void writeSavedRide(snapshot);
    }
  }
  freewheel.silence();
  ui.showPause(false);
  ui.showSummary(null);
  summaryMap?.destroy();
  summaryMap = null;
  // The ride map closes with the ride and frees its WebGL context for the
  // next maps instead of staying alive behind the home screen.
  closeHudMap();
  viewedHistory = null;
  shownClimb = null;
  ui.showClimb(null);
  workoutLog = [];
  workoutLogName = null;
  workoutLogDuration = 0;
  workoutLogBlocks = 0;
  rideIntervals = [];
  intervalStart = null;
  summaryLaps = [];
  finishedInterval = null;
  ui.paintInterval(null);
  ui.setLap(false, 1, 0);
  started = false;
  summaryOpen = false;
  // Free the streamed world and what the ride was built from: on the home
  // screen the next ride used to build its world on top of this one.
  scene.releaseWorld();
  colsToken++;
  nearbyCols = [];
  world = null;
  accumulator = null;
  pruneAnchor = null;
  ridePlace = '';
  graph = null;
  hf = null;
  proj = null;
  gpxElevation = null;
  physics.running = false;
  ride = null;
  guide = null;
  destPlan = null;
  guideEnded = false;
  ui.setGuideRemaining(null);
  autoSide = null;
  signsNodeId = null;
  bocageAnchor.set = false;
  workoutRunner?.stop();
  workoutRunner = null;
  lastWorkoutPower = -1;
  ui.showWorkout(false);
  ui.setTurns(false, null);
  ui.showHud(false);
  ui.showStart(true);
  ui.setStartBusy(null);
  ui.setResumeRide(savedRide ? resumeLabel(savedRide) : null);
  openPickerMap();
  restoreRiderPreviewIfShown();
  applyPendingUpdate();
}

async function connectTrainer(): Promise<void> {
  if (trainer.kind === 'ftms' && trainer.connected) {
    trainer.disconnect();
    trainer = new SimulatedTrainer();
    trainerCadence = null;
    lastTrainerAt = 0;
    physics.powerFromHardware = false;
    if (simPowerBeforeTrainer !== null) {
      physics.power = simPowerBeforeTrainer;
      simPowerBeforeTrainer = null;
    }
    ui.setPower(physics.power);
    ui.setSensorState('trainer', 'off', 'Non connecté');
    ui.setTrainerStatus('Home trainer déconnecté. Simulation locale active.');
    ui.toast('Home trainer déconnecté');
    syncSimPanel();
    return;
  }
  const ftms = new FtmsTrainer();
  trainerCadence = null;
  lastTrainerAt = 0;
  ftms.onStatus((status) => ui.setTrainerStatus(status));
  ftms.onSample((sample) => {
    lastTrainerAt = performance.now();
    // The measured watts are the rider's real power: the HUD, the speed and
    // the averages follow them, never a workout target.
    if (sample.power !== undefined) physics.setMeasuredPower(Math.round(sample.power));
    if (sample.cadence !== undefined) trainerCadence = sample.cadence;
  });
  ui.setTrainerStatus('Recherche de home trainers FTMS à proximité…');
  ui.setSensorState('trainer', 'busy', 'Recherche…');
  try {
    await ftms.connect();
    trainer = ftms;
    simPowerBeforeTrainer = physics.power;
    physics.powerFromHardware = true;
    physics.setMeasuredPower(0);
    ui.setSensorState('trainer', 'on', ftms.name);
    ui.setTrainerStatus(
      `Connecté à ${ftms.name}. La résistance suit la pente, le braquet et les blocs (FTMS).`,
    );
    ui.toast(`Connecté : ${ftms.name}`);
  } catch (error) {
    ui.setSensorState('trainer', 'off', 'Non connecté');
    const message = error instanceof Error ? error.message : String(error);
    ui.setTrainerStatus(`Connexion impossible : ${message}. La simulation locale reste active.`);
    ui.toast('Connexion home trainer impossible');
  }
  syncSimPanel();
}

// ---------------------------------------------------------------------------
// Sensors: heart rate and crank cadence, next to the FTMS trainer
// ---------------------------------------------------------------------------

async function toggleSensor(kind: SensorKind): Promise<void> {
  if (kind === 'trainer') {
    await connectTrainer();
    return;
  }
  if (kind === 'hr') {
    if (heartSensor.connected) {
      heartSensor.disconnect();
      heartRate = null;
      ui.setHeartRate(null);
      ui.setSensorState('hr', 'off', 'Non connecté');
      return;
    }
    ui.setSensorState('hr', 'busy', 'Recherche…');
    try {
      await heartSensor.connect();
      ui.setSensorState('hr', 'on', heartSensor.name);
      ui.setHeartRate(heartSensor.value || null);
      ui.toast(`Cardio connecté : ${heartSensor.name}`);
    } catch (error) {
      ui.setSensorState('hr', 'off', 'Non connecté');
      reportSensorError('Cardio', error);
    }
    return;
  }
  if (cadenceSensor.connected) {
    cadenceSensor.disconnect();
    sensorCadence = null;
    ui.setSensorState('cadence', 'off', 'Non connecté');
    syncSimPanel();
    return;
  }
  ui.setSensorState('cadence', 'busy', 'Recherche…');
  try {
    await cadenceSensor.connect();
    ui.setSensorState('cadence', 'on', cadenceSensor.name);
    ui.toast(`Cadence connectée : ${cadenceSensor.name}`);
  } catch (error) {
    ui.setSensorState('cadence', 'off', 'Non connecté');
    reportSensorError('Cadence', error);
  }
  syncSimPanel();
}

function reportSensorError(label: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  // Closing the Bluetooth chooser is not a failure worth a red toast.
  if (/cancel|annul/i.test(message)) {
    ui.toast(`Connexion ${label.toLowerCase()} annulée`);
    return;
  }
  ui.toast(`${label} : ${message}`, 6000);
}

// ---------------------------------------------------------------------------
// Environment: the weather, the hour and the season of the place
// ---------------------------------------------------------------------------

function readEnvChoice(): EnvChoice {
  // Without a saved choice, the ride starts at the hour the device shows.
  const nowHour = Math.round(deviceHour(new Date())) % 24;
  const fallback: EnvChoice = { mode: 'live', weather: 'clear', season: 'summer', hour: nowHour };
  try {
    const raw = localStorage.getItem(ENV_STORAGE);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<EnvChoice>;
    const weather = parsed.weather as WeatherKind | undefined;
    const season = parsed.season as SeasonKind | undefined;
    const mode = parsed.mode === 'manual' ? 'manual' : 'live';
    return {
      mode,
      weather: weather && WEATHER_LABELS[weather] ? weather : 'clear',
      season: season && SEASON_LABELS[season] ? season : 'summer',
      // In live mode the hour is always the device's, even if an old choice
      // left 14 in the settings. A chosen manual hour is kept.
      hour:
        mode === 'manual' && typeof parsed.hour === 'number'
          ? Math.min(23, Math.max(0, Math.round(parsed.hour)))
          : nowHour,
    };
  } catch {
    return fallback;
  }
}

function saveEnvChoice(env: EnvChoice): void {
  try {
    localStorage.setItem(ENV_STORAGE, JSON.stringify(env));
  } catch {
    /* navigation privée : le choix ne vit que le temps de la session */
  }
}

/** The place the light is drawn for: the picked start, or the default one. */
function envAnchor(): { lat: number; lon: number } {
  return ui.pick
    ? { lat: ui.pick.lat, lon: ui.pick.lon }
    : { lat: DEFAULT_START.lat, lon: DEFAULT_START.lon };
}

function applyChosenEnvironment(env: EnvChoice): void {
  if (!sceneReady) return;
  const anchor = envAnchor();
  const now = new Date();
  // Live weather keeps the place's own season and the device's hour: the
  // saved choice must not freeze a summer morning in December.
  const effective: EnvChoice =
    env.mode === 'live'
      ? { mode: 'live', weather: env.weather, season: seasonOf(now, anchor.lat), hour: deviceHour(now) }
      : env;
  scene.applyEnvironment(resolveLook(effective, anchor.lat, now));
  ui.setEnvironmentNow(
    `Choisi : ${WEATHER_LABELS[effective.weather]} · ${Math.round(effective.hour)} h · ${SEASON_LABELS[effective.season]}`,
    effective.weather,
  );
}

/** The place's own weather (Open-Meteo), the hour of the device and the season. */
async function applyLiveEnvironment(): Promise<void> {
  const anchor = envAnchor();
  const now = new Date();
  const hour = deviceHour(now);
  const season = seasonOf(now, anchor.lat);
  const stale =
    !liveWeather ||
    Date.now() - liveWeather.at > 15 * 60_000 ||
    Math.abs(liveWeather.lat - anchor.lat) > 0.02 ||
    Math.abs(liveWeather.lon - anchor.lon) > 0.02;
  if (stale) {
    try {
      liveWeather = { ...(await fetchLiveWeather(anchor.lat, anchor.lon)), ...anchor };
    } catch {
      liveWeather = null;
    }
  }
  if (!sceneReady) return;
  const choice: EnvChoice = {
    mode: 'live',
    weather: liveWeather?.weather ?? 'clear',
    season,
    hour,
  };
  scene.applyEnvironment(resolveLook(choice, anchor.lat, now));

  const wholeHour = Math.floor(hour);
  const minutes = Math.min(59, Math.round((hour - wholeHour) * 60));
  const clock = `${wholeHour} h ${String(minutes).padStart(2, '0')}`;
  if (!liveWeather) {
    ui.setEnvironmentNow(
      `Météo actuelle indisponible : ciel dégagé, ${clock} à l’appareil et ` +
        `${SEASON_LABELS[season].toLowerCase()} du lieu.`,
      'clear',
    );
    return;
  }
  ui.setEnvironmentNow(
    `Actuel : ${WEATHER_LABELS[liveWeather.weather]} · ` +
      `${Math.round(liveWeather.temperature)} °C · ${clock} à l’appareil · ` +
      `${SEASON_LABELS[season]}`,
    liveWeather.weather,
  );
}

function setVoice(on: boolean): void {
  voiceEnabled = on;
  saveVoice(on);
  ui.setVoiceEnabled(on);
  if (on) {
    speak('Consignes vocales activées');
    ui.toast('Consignes vocales activées');
  } else {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    ui.toast('Consignes vocales désactivées');
  }
}

/**
 * Guidance stays quiet while a workout is loaded: the session speaks first, and
 * a junction announcement cutting in would break its instruction in half.
 */
function guideSpeechAllowed(): boolean {
  return voiceEnabled && workoutRunner === null;
}

/** The voice switch, kept on the phone like the rider's profile. */
function readVoice(): boolean {
  try {
    return localStorage.getItem(VOICE_STORAGE) === 'on';
  } catch {
    return false;
  }
}

function saveVoice(on: boolean): void {
  try {
    localStorage.setItem(VOICE_STORAGE, on ? 'on' : 'off');
  } catch {
    /* navigation privée : le choix ne vit que le temps de la session */
  }
}

function speak(text: string): void {
  if (!('speechSynthesis' in window)) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'fr-FR';
  utterance.rate = 1.05;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(utterance);
}

/** Tapping a floating direction panel takes that road. */
function chooseSign(index: number): void {
  if (!ride) return;
  const option = ride.offeredOptions[index];
  if (!option || !ride.requestChoice(index)) return;
  const side = sideOf(option);
  const words = side === 'uturn' ? 'demi-tour' : SIDE_TEXT[side];
  ui.toast(`Direction choisie : ${words} sur ${option.name}`, 2000);
  // The tapped panel is a spoken instruction too, not only a line on screen.
  if (guideSpeechAllowed()) speak(`Direction : ${words}, sur ${option.name}`);
}

/**
 * The panels standing over the possible roads are the junction choice now: a tap
 * picks one. A short drag is ignored, so moving the camera never takes a road.
 */
function bindSignTaps(): void {
  const el = canvas;
  if (!el) return;
  let downX = 0;
  let downY = 0;
  let downAt = 0;
  let down = false;
  /** Fingers on the canvas: a tap only counts when one finger was used. */
  let fingers = 0;
  el.addEventListener('pointerdown', (event) => {
    fingers++;
    down = fingers === 1;
    if (!down) return;
    downX = event.clientX;
    downY = event.clientY;
    downAt = performance.now();
  });
  el.addEventListener('pointerup', (event) => {
    fingers = Math.max(0, fingers - 1);
    if (!down) return;
    down = false;
    if (performance.now() - downAt > 1200) return;
    if (Math.hypot(event.clientX - downX, event.clientY - downY) > 16) return;
    if (!sceneReady) return;
    const index = scene.pickSign(event.clientX, event.clientY);
    if (index !== null) chooseSign(index);
  });
  el.addEventListener('pointercancel', () => {
    fingers = 0;
    down = false;
  });
}

/**
 * The 3D view answers the fingers: sliding one finger turns around the cyclist
 * (up and down tilts the view), two fingers pinch to zoom or twist to turn.
 * The pinch only changes the distance: the rider stays in view, behind or in
 * front. The handlebar view comes from its own button. The view stays where the
 * fingers left it; the Recentrer button in the settings brings the camera back.
 */
function bindViewGestures(): void {
  const el = canvas;
  if (!el) return;
  const fingers = new Map<number, { x: number; y: number }>();
  let spread = 0;
  let angle = 0;
  /** Middle of the two fingers: its rise or fall lifts or drops the camera. */
  let midY = 0;
  /** Movement of the finger since it touched: a tap must stay a tap. */
  let dragged = 0;

  /** Distance and screen angle between the first two fingers down. */
  const measure = () => {
    const [a, b] = [...fingers.values()];
    return {
      spread: Math.hypot(a.x - b.x, a.y - b.y),
      angle: Math.atan2(b.y - a.y, b.x - a.x),
      midY: (a.y + b.y) / 2,
    };
  };

  el.addEventListener('pointerdown', (event) => {
    if (!started) return;
    // Keep the moves even when a finger slides over a HUD panel. A pointer that
    // is already gone cannot be captured: that is not an error.
    try {
      el.setPointerCapture(event.pointerId);
    } catch {
      /* synthetic or stale pointer */
    }
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    // Under the finger the camera goes where the hand takes it: a wall never
    // stops it.
    scene.holdFreely();
    if (fingers.size === 1) dragged = 0;
    if (fingers.size === 2) {
      const m = measure();
      spread = m.spread;
      angle = m.angle;
      midY = m.midY;
      scene.beginPinch();
    }
  });

  el.addEventListener('pointermove', (event) => {
    const point = fingers.get(event.pointerId);
    if (!point) return;
    const dx = event.clientX - point.x;
    const dy = event.clientY - point.y;
    point.x = event.clientX;
    point.y = event.clientY;

    // One finger: a deliberate slide turns the view around the cyclist. Below
    // the threshold nothing moves, so tapping a direction panel still works.
    if (fingers.size === 1) {
      dragged += Math.hypot(dx, dy);
      if (dragged > 10) scene.dragView(dx, dy);
      return;
    }

    const m = measure();
    // Too small a pinch is noise, not a gesture.
    if (spread > 12 && m.spread > 12) {
      scene.zoomBy(spread / m.spread);
      let turn = m.angle - angle;
      if (turn > Math.PI) turn -= Math.PI * 2;
      if (turn < -Math.PI) turn += Math.PI * 2;
      // The cyclist turns with the fingers, not against them.
      scene.orbitBy(turn * 1.5);
    }
    // Both fingers sliding up raise the camera, sliding down drop it: the
    // height of the settings, without opening them.
    scene.liftBy(midY - m.midY);
    spread = m.spread;
    angle = m.angle;
    midY = m.midY;
  });

  const release = (event: PointerEvent) => {
    fingers.delete(event.pointerId);
    if (fingers.size === 0) scene.releaseFreely();
    spread = 0;
    // A finger left over after a pinch must not turn the view by itself.
    dragged = 0;
  };
  el.addEventListener('pointerup', release);
  el.addEventListener('pointercancel', release);
}

function announceIntersection(options: DirectionOption[]): void {
  if (!guideSpeechAllowed() || options.length === 0) return;
  const first = options[0];
  const side = sideOf(first);
  const label =
    side === 'straight'
      ? 'continue tout droit'
      : side === 'left'
        ? 'tourne à gauche'
        : side === 'right'
          ? 'tourne à droite'
          : 'fais demi-tour';
  speak(`Intersection. ${label}, sur ${first.name}.`);
}

/** Last resort when the app could not even start: explain, and offer a reload. */
function showBootFailure(message: string): void {
  const box = document.createElement('div');
  box.setAttribute('role', 'alert');
  box.style.cssText =
    'position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;align-items:center;' +
    'justify-content:center;gap:14px;padding:28px;text-align:center;background:#0b0f14;' +
    'color:#eaf2f7;font:15px/1.45 system-ui,sans-serif;';
  const title = document.createElement('strong');
  title.textContent = "L'application n'a pas pu démarrer.";
  title.style.fontSize = '18px';
  const detail = document.createElement('p');
  detail.textContent = `${message} La balade en cours est gardée : recharge pour la reprendre.`;
  detail.style.maxWidth = '30em';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Recharger';
  button.style.cssText =
    'padding:12px 22px;border:0;border-radius:12px;font:inherit;font-weight:700;' +
    'background:#b6f24a;color:#0b0f14;';
  button.addEventListener('click', () => window.location.reload());
  box.append(title, detail, button);
  document.body.append(box);
}

void boot().catch((error: unknown) => {
  showBootFailure(error instanceof Error ? error.message : String(error));
});
