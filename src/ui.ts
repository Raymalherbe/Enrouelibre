// All DOM wiring: start screen, HUD stats, simulation bar, junction choice,
// settings panel. The engine talks to the UI only through this class.

import { SummaryCharts } from './chartsview';
import { ClimbState, gradeColor } from './climb';
import { COL_ROUTES } from './colroutes';
import type { TrackPoint } from './gpx';
import { QualityPreset } from './config';
import { MAX_SAVED_TRACKS } from './gpxelev';
import { DirectionOption } from './graph';
import { Telemetry } from './physics';
import { PlaceHit } from './osm';
import { CameraSettings, CameraView } from './scene3d';
import {
  eventDuration,
  eventTitle,
  formatIcuDuration,
  IcuDay,
  IcuEvent,
  plainDescription,
} from './intervals';
import { JerseyRecord, paintJerseyBoard, SHIFT_LIMIT } from './jersey';
import { DEFAULT_RIDER, hrZones, RiderProfile } from './rider';
import { hasWebBluetooth } from './sensors';
import { buildWorkout, formatStepDuration, formatStepHeart, formatStepPower } from './workout';
import {
  deviceHour,
  EnvChoice,
  SeasonKind,
  SEASON_LABELS,
  SEASON_ORDER,
  WeatherKind,
  WEATHER_ICONS,
  WEATHER_LABELS,
  WEATHER_ORDER,
} from './environment';

export type ChoiceSide = 'left' | 'straight' | 'right' | 'uturn';

/** The three Bluetooth sensors offered before the ride. */
export type SensorKind = 'trainer' | 'hr' | 'cadence';

/** One figure of the ride summary: a label and its value already written. */
export interface SummaryStat {
  label: string;
  value: string;
}

/** One block of the workout, planned next to what was actually ridden. */
export interface SummaryBlock {
  index: number;
  /** Planned duration, as written (`5:00`). */
  planned: string;
  /** Target of the block (`220 W`, `200–240 W`, `libre`). */
  target: string;
  /** Time actually ridden in the block. */
  done: string;
  average: string;
  complete: boolean;
}

export interface SummaryWorkout {
  name: string;
  /** `4 blocs terminés sur 6 · 45:00 prévues`. */
  head: string;
  blocks: SummaryBlock[];
}

/** One manually triggered interval, as the summary lists it. */
export interface SummaryInterval {
  number: number;
  /** Seconds. */
  duration: number;
  /** Metres. */
  distance: number;
  avgPower: number | null;
  avgCadence: number | null;
  avgHeartRate: number | null;
}

export interface SummaryData {
  stats: SummaryStat[];
  workout: SummaryWorkout | null;
  /** Track and rider profile for the charts; absent when there is no track. */
  charts?: { points: readonly TrackPoint[]; profile: RiderProfile } | null;
  /** Manually triggered intervals, when the ride has some. */
  intervals?: SummaryInterval[];
}

/** One finished ride of the start screen list, already written. */
export interface HistoryItemView {
  id: string;
  /** Day and hour of the ride. */
  title: string;
  /** Distance, duration and climb. */
  line: string;
  /** Average power and workout name, when there was one. */
  detail: string;
}

/** One jersey of the dressing, as the rail draws it. */
export interface WardrobeView {
  id: string;
  name: string;
  /** Cut-out of the jersey, or null while it is being prepared. */
  thumb: string | null;
}

// The dressing's pictures are drawn here, not shipped as files: a hanger, a
// plain jersey in the chosen colour, a pair of socks and a cycling shoe.
const HANGER_SVG = `<svg class="hook" viewBox="0 0 64 30" aria-hidden="true">
  <path d="M32 24V11a5 5 0 1 1 5-5" fill="none" stroke="#a8b6c6" stroke-width="2.4" stroke-linecap="round"/>
  <path d="M6 24h52" stroke="#a8b6c6" stroke-width="2.4" stroke-linecap="round"/>
  <path d="M6 24l26-12 26 12" fill="none" stroke="#7f8d9d" stroke-width="1.5" stroke-linejoin="round"/>
</svg>`;

function jerseySvg(colour: string): string {
  return `<svg class="art" viewBox="0 0 100 100" aria-hidden="true">
    <path d="M34 16 42 12q8 5 16 0l8 4 18 13-10 15-8-6v46q-24 6-40 0V38l-8 6-10-15Z" fill="${colour}" stroke="rgba(0,0,0,.35)" stroke-width="2" stroke-linejoin="round"/>
  </svg>`;
}

function socksSvg(colour: string): string {
  return `<svg class="art" viewBox="0 0 100 100" aria-hidden="true">
    <path d="M24 10h18v38c0 6 2 9 7 13l13 10a9 9 0 0 1-11 14L36 72c-7-5-12-11-12-20Z" fill="${colour}" stroke="rgba(0,0,0,.35)" stroke-width="2" stroke-linejoin="round"/>
    <path d="M58 10h18v36c0 5 2 8 6 11l7 5a9 9 0 0 1-10 14l-9-7c-8-6-12-12-12-20Z" fill="${colour}" stroke="rgba(0,0,0,.35)" stroke-width="2" stroke-linejoin="round" opacity=".88"/>
    <path d="M24 24h18M58 24h18" stroke="rgba(0,0,0,.28)" stroke-width="4"/>
  </svg>`;
}

function shoeSvg(colour: string): string {
  return `<svg class="art" viewBox="0 0 100 100" aria-hidden="true">
    <path d="M8 64c2-10 10-16 22-18l14-3 9-13c3-4 9-4 12 0l6 9 15 6c6 2 9 8 9 15v8H8Z" fill="${colour}" stroke="rgba(0,0,0,.4)" stroke-width="2" stroke-linejoin="round"/>
    <path d="M8 74h87v8H8Z" fill="rgba(10,14,20,.8)"/>
    <path d="M46 46l14 10M56 38l16 12" stroke="rgba(0,0,0,.3)" stroke-width="3" stroke-linecap="round"/>
    <path d="M70 66h20" stroke="rgba(255,255,255,.35)" stroke-width="3" stroke-linecap="round"/>
  </svg>`;
}

/**
 * The settings controls appear twice: in the ride's ⚙ panel and in the start
 * screen's Paramètres tab. One template, one binding routine, two roots.
 */
interface SettingsPanel {
  root: HTMLElement;
  quality: HTMLElement;
  camdist: HTMLInputElement;
  camheight: HTMLInputElement;
  campitch: HTMLInputElement;
  fov: HTMLInputElement;
  camview: HTMLElement;
  shadows: HTMLInputElement;
  fps: HTMLInputElement;
  autoQuality: HTMLInputElement;
  satellite: HTMLInputElement;
  bocage: HTMLInputElement;
  voice: HTMLInputElement;
  sensors: Record<SensorKind, { state: HTMLElement; button: HTMLButtonElement }>;
  values: {
    camdist: HTMLElement;
    camheight: HTMLElement;
    campitch: HTMLElement;
    fov: HTMLElement;
    bocage: HTMLElement;
    trainer: HTMLElement;
  };
}

const SETTINGS_TEMPLATE = `
  <div class="slider-row">
    <label>Qualité graphique</label>
    <div class="seg" data-set="quality">
      <button data-q="low">Basse</button>
      <button data-q="medium" class="on">Moyenne</button>
      <button data-q="high">Haute</button>
    </div>
  </div>
  <div class="slider-row">
    <label>Vue</label>
    <div class="seg" data-set="camview">
      <button data-view="chase" class="on">Poursuite</button>
      <button data-view="handlebar">Guidon</button>
    </div>
  </div>
  <p class="hint">Un doigt fait le tour du cycliste ; vers le haut il monte la caméra, vers le bas il la descend, sans butée au passage. Deux doigts règlent la hauteur et le recul. Au plus près, un pincement de plus passe à la vue guidon. Le bouton 🚲 fait aussi passer d'une vue à l'autre.</p>
  <div class="slider-row">
    <label>Caméra — recul <b data-val="camdist">5,5 m</b></label>
    <input data-set="camdist" type="range" min="2.5" max="12" step="0.1" value="5.5" />
  </div>
  <div class="slider-row">
    <label>Caméra — hauteur <b data-val="camheight">1,6 m</b></label>
    <input data-set="camheight" type="range" min="0.3" max="6" step="0.1" value="1.6" />
  </div>
  <div class="slider-row">
    <label>Caméra — angle <b data-val="campitch">8°</b></label>
    <input data-set="campitch" type="range" min="-10" max="30" step="1" value="8" />
  </div>
  <div class="slider-row">
    <label>Champ de vision <b data-val="fov">68°</b></label>
    <input data-set="fov" type="range" min="50" max="90" step="1" value="68" />
  </div>
  <button data-set="recentre" class="wide">Recentrer la vue</button>
  <label class="chk"><input data-set="shadows" type="checkbox" /> Ombres du soleil</label>
  <label class="chk"><input data-set="fps" type="checkbox" /> Compteur d'images (img/s)</label>
  <label class="chk">
    <input data-set="autoQuality" type="checkbox" checked /> Qualité automatique
  </label>
  <p class="hint">
    Quand les images ralentissent, le jeu baisse seul les ombres, la résolution et la
    distance d'affichage. Choisir une qualité ou décocher cette case remet le réglage choisi.
  </p>
  <label class="chk">
    <input data-set="satellite" type="checkbox" checked /> Vue satellite — photo aérienne sur
    le sol, les routes et le relief
  </label>
  <p class="hint">
    Décochée, la photo aérienne n'habille plus le décor : le sol, les routes et le relief
    lointain reprennent leurs couleurs d'origine et aucune photo n'est téléchargée. Les
    arbres, haies et panneaux lus sur la photo s'arrêtent aussi.
  </p>
  <label class="chk">
    <input data-set="bocage" type="checkbox" /> Bocage photo — haies et limites de parcelles
    lues sur les photos aériennes
  </label>
  <p class="hint" data-val="bocage">
    Désactivé. Les haies le long des routes et les haies qui ferment les champs et les
    jardins sont lues sur la photo. OSM reste prioritaire : rien n'est ajouté là où une
    haie, un mur ou une clôture est déjà cartographié. France, Suisse, Pays-Bas, Espagne,
    Autriche : © IGN, swisstopo, PDOK, IGN España, basemap.at.
  </p>
  <label class="chk"><input data-set="voice" type="checkbox" /> Consignes vocales</label>
  <p class="hint">
    Lit à voix haute les directions, le parcours et les blocs d'entraînement, sur
    cet appareil.
  </p>
  <div class="slider-row">
    <label>Capteurs Bluetooth</label>
  </div>
  <div class="sensor-row">
    <div class="sensor-name">
      <b>Home trainer</b><small>FTMS · puissance et résistance</small>
    </div>
    <span class="sensor-state" data-val="sensor-state-trainer">Non connecté</span>
    <button class="sensor-btn" data-set="sensor-btn-trainer">Connecter</button>
  </div>
  <div class="sensor-row">
    <div class="sensor-name">
      <b>Cardio</b><small>ceinture ou capteur optique</small>
    </div>
    <span class="sensor-state" data-val="sensor-state-hr">Non connecté</span>
    <button class="sensor-btn" data-set="sensor-btn-hr">Connecter</button>
  </div>
  <div class="sensor-row">
    <div class="sensor-name">
      <b>Cadence</b><small>capteur de manivelle</small>
    </div>
    <span class="sensor-state" data-val="sensor-state-cadence">Non connecté</span>
    <button class="sensor-btn" data-set="sensor-btn-cadence">Connecter</button>
  </div>
  <p class="hint" data-val="trainer">
    Simulation sans matériel active. Sans home trainer, un capteur de cadence fait avancer le
    vélo ; la ceinture cardio affiche la fréquence cardiaque.
  </p>
`;

/** What the HUD panel shows of the structured session being ridden. */
export interface WorkoutView {
  name: string;
  /** Block being ridden, 1-based. */
  index: number;
  total: number;
  target: string;
  /** Heart-rate target of the block, when it asks for one. */
  heart: string | null;
  remaining: number;
  next: string;
  progress: number;
}

/** État affiché du panneau d'intervalle : en cours, ou terminé jusqu'à sa fermeture. */
export interface IntervalView {
  number: number;
  active: boolean;
  /** Secondes écoulées depuis le début de l'intervalle. */
  elapsed: number;
  avgPower: number | null;
}

interface IntervalEls {
  card: HTMLElement;
  number: HTMLElement;
  state: HTMLElement;
  time: HTMLElement;
  power: HTMLElement;
  close: HTMLButtonElement;
}

export interface UiHandlers {
  onStart(center: { lon: number; lat: number }, radius: number, inverted: boolean): void;
  /** « Inverser le sens de départ » : l'écran de départ adapte le parcours chargé. */
  onStartSense(inverted: boolean): void;
  /** Continue the ride left aside on the phone. */
  onResumeRide(): void;
  /** Confirm the resume window: the saved ride starts where it stopped. */
  onResumeStart(): void;
  onSearch(query: string): void;
  onPickPlace(hit: PlaceHit): void;
  /** Search and choose the destination the ride is guided to. */
  onDestinationSearch(query: string): void;
  onPickDestination(hit: PlaceHit): void;
  onClearDestination(): void;
  onGeolocate(): void;
  onDefaultPlace(): void;
  onPlayToggle(): void;
  onStop(): void;
  /** Bouton d'arrêt du haut : pause de la balade, avec reprise ou sortie. */
  onRideStop(): void;
  onRideResume(): void;
  onRideQuit(): void;
  /** Bouton d'intervalle : démarre un intervalle, ou termine celui en cours. */
  onLapToggle(): void;
  /** Fermer le cadre d'un intervalle terminé. */
  onIntervalClose(): void;
  /** Fermer le résumé de la sortie (la balade est alors quittée). */
  onSummaryClose(): void;
  /** Télécharger la sortie en fichier Garmin (.tcx). */
  onSummaryDownload(): void;
  /** Télécharger la sortie en fichier Garmin (.fit), en vélo virtuel. */
  onSummaryDownloadFit(): void;
  /** Télécharger la trace résumée au format GPX. */
  onSummaryDownloadGpx(): void;
  /** Relancer le chargement qui vient d'échouer. */
  onRetryStart(): void;
  /** Ouvrir le résumé d'une sortie de l'historique. */
  onHistoryOpen(id: string): void;
  /** Supprimer une sortie de l'historique de l'appareil. */
  onHistoryDelete(id: string): void;
  /** Supprimer toutes les sorties de l'historique de l'appareil. */
  onHistoryClear(): void;
  onPowerDelta(delta: number): void;
  onPower(value: number): void;
  /** Change de braquet virtuel : +1 plus dur, -1 plus souple. */
  onGear(delta: number): void;
  onTargetSpeed(value: number): void;
  onTargetMode(on: boolean): void;
  onGradeOverride(value: number): void;
  onChoose(index: number): void;
  onTurn(side: 'left' | 'straight' | 'right'): void;
  /** Demi-tour : le cycliste repart dans l'autre sens sur la même route. */
  onUturn(): void;
  /** Connect or release a Bluetooth sensor from the pre-ride window. */
  onSensor(kind: SensorKind): void;
  /** Weather, hour and season to draw: the place's own, or the rider's choice. */
  onEnvironment(env: EnvChoice): void;
  onCamera(settings: Partial<CameraSettings>): void;
  /** Chase camera or handlebar view. */
  onCameraView(view: CameraView): void;
  /** Put the chase camera back behind the rider after a drag. */
  onRecentre(): void;
  onQuality(id: QualityPreset['id']): void;
  onShadows(on: boolean): void;
  onFps(on: boolean): void;
  onAutoQuality(on: boolean): void;
  /** Vue satellite : photo aérienne sur le décor, ou couleurs procédurales seules. */
  onSatellite(on: boolean): void;
  onBocage(on: boolean): void;
  onExportGpx(): void;
  onRouteFile(file: File): void;
  /** Built-in GPX route of a well-known col, by file name. */
  onColRoute(file: string): void;
  /** A GPX route kept on the device, by its rank in the saved list. */
  onSavedRoute(index: number): void;
  /** Give a saved GPX route a new name. */
  onRenameRoute(index: number, name: string): void;
  onClearRoute(): void;
  /** Forget the GPX altitudes kept on the phone. */
  onClearGpxAlt(): void;
  onFullscreen(): void;
  onVoice(on: boolean): void;
  onQuit(): void;
  onMapToggle(collapsed: boolean): void;
  onTab(tab: 'ride' | 'routes' | 'link' | 'settings' | 'rider'): void;
  onRider(profile: RiderProfile): void;
  /** Fill FTP, max HR and weight from intervals.icu. */
  onIcuAthlete(): void;
  /** A helmet model downloaded from the phone. */
  onHelmetFile(file: File): void;
  onHelmetFlip(): void;
  onHelmetClear(): void;
  /** A glasses model downloaded from the phone. */
  onGlassesFile(file: File): void;
  onGlassesFlip(): void;
  onGlassesClear(): void;
  /** A jersey picture downloaded from the phone, for one side. */
  onJerseyFile(side: 'front' | 'back', file: File): void;
  /** Save the blank pattern of a jersey picture. */
  onJerseyPattern(): void;
  /** Framing of the cut-out jersey: zoom, vertical offset, horizontal offset. */
  onJerseyAdjust(zoom: number, shift: number, shiftX: number): void;
  onJerseyOptions(cutBackground: boolean): void;
  onJerseyClear(): void;
  /** Wear a jersey of the dressing (null: the plain jersey colour). */
  onJerseyPick(id: string | null): void;
  /** Save all the rider's data in a file, or restore them from a backup file. */
  onBackupExport(): void;
  onBackupFile(file: File): void;
  /** A sock picture downloaded from the phone. */
  onSocksFile(file: File): void;
  onSocksClear(): void;
  onIcuConnect(key: string): void;
  onIcuForget(): void;
  onIcuWeek(delta: number): void;
  onIcuToday(): void;
  onIcuLoad(event: IcuEvent): void;
  /** Passer au bloc suivant, ou terminer la séance sur le dernier. */
  onWorkoutSkip(): void;
  onWorkoutStop(): void;
  /** Activer ou retirer le mode ERG pendant un entraînement. */
  onWorkoutErg(on: boolean): void;
}

function must<T extends Element = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Élément #${id} manquant dans index.html`);
  return el as unknown as T;
}

/** `12,4` for 12.4: the French decimal comma of the HUD. */
function fixedFr(value: number, digits: number): string {
  return value.toFixed(digits).replace('.', ',');
}

const SIDE_LABEL: Record<ChoiceSide, string> = {
  left: 'à gauche',
  straight: 'tout droit',
  right: 'à droite',
  uturn: 'demi-tour',
};

export class Ui {
  pick: { lon: number; lat: number; label: string } | null = null;

  private start = must('start');
  private picker = document.querySelector('.picker') as HTMLElement;
  private hud = must('hud');
  private bootStatus = must('boot-status');
  private bootBar = must('boot-bar');
  private bootFill = must('boot-fill');
  private bootPercent = must('boot-percent');
  private pickInfo = must('pick-info');
  private btnStart = must<HTMLButtonElement>('btn-start');
  private btnResumeRide = must<HTMLButtonElement>('btn-resume-ride');
  private searchInput = must<HTMLInputElement>('search-input');
  private searchResults = must('search-results');
  private destInput = must<HTMLInputElement>('dest-input');
  private destResults = must('dest-results');
  private destInfo = must('dest-info');
  private btnDestClear = must<HTMLButtonElement>('btn-dest-clear');
  private pickTargetButtons = must('pick-target');
  private destination: { lon: number; lat: number; label: string } | null = null;
  private pickTargetValue: 'start' | 'destination' = 'start';
  private slRadius = must<HTMLInputElement>('sl-radius');
  private valRadius = must('val-radius');
  private chkSense = must<HTMLInputElement>('chk-sense');

  private stSpeed = must('st-speed');
  private stPower = must('st-power');
  private stCadence = must('st-cadence');
  private stGrade = must('st-grade');
  private stAlt = must('st-alt');
  private stSpeedAvg = must('st-speed-avg');
  private stPowerAvg = must('st-power-avg');
  private stCadenceAvg = must('st-cadence-avg');
  private stGradeAvg = must('st-grade-avg');
  private stAltAvg = must('st-alt-avg');
  private pauseSheet = must('pause');
  private pauseStats = must('pause-stats');
  private summarySheet = must('summary');
  private summaryStats = must('summary-stats');
  private summaryWorkout = must('summary-workout');
  private summaryWorkoutName = must('summary-workout-name');
  private summaryWorkoutHead = must('summary-workout-head');
  private summaryWorkoutRows = must('summary-workout-rows');
  private summaryCharts = new SummaryCharts(must('summary-charts'));
  private summaryIntervals = must('summary-intervals');
  private lapBtn = must<HTMLButtonElement>('lap-btn');
  private lapMain = must('lap-main');
  private lapSub = must('lap-sub');
  /** Dernier état écrit sur le bouton d'intervalle, pour éviter de le repeindre. */
  private lapShown = '';
  private btnRetryStart = must<HTMLButtonElement>('btn-retry-start');
  private startError = must('start-error');
  private historyBlock = must('history-block');
  private historyList = must('history-list');
  private historyBody = must('history-body');
  private historyFold = must<HTMLButtonElement>('history-fold');
  private historyClear = must<HTMLButtonElement>('history-clear');
  /** La liste des sorties démarre repliée ; son bouton dit combien il y en a. */
  private historyFolded = true;
  private historyCount = 0;
  private climbPanel = must('climb');
  private climbTag = must('cl-tag');
  private climbName = must('cl-name');
  private climbRemaining = must('cl-remaining');
  private climbAvg = must('cl-avg');
  private climbGainLabel = must('cl-gain-label');
  private climbGain = must('cl-gain');
  private climbNext = must('cl-next');
  private climbSizeBtn = must<HTMLButtonElement>('cl-size');
  private climbFoldBtn = must<HTMLButtonElement>('cl-fold');
  private climbLine = must<SVGPolylineElement>('cl-line');
  private climbArea = must<SVGPolygonElement>('cl-area');
  private climbGrad = must<SVGLinearGradientElement>('cl-grad');
  private climbDot = must('cl-dot');
  /** Climb drawn in the panel; empty until one is shown. */
  private climbKey = '';
  private climbMin = 0;
  private climbSpan = 1;
  /** Taille du panneau de montée : normale ou agrandie, et replié ou non. */
  private climbLarge = false;
  private climbFolded = false;
  private stDist = must('st-dist');
  private stTime = must('st-time');
  private stGain = must('st-gain');
  private roadName = must('road-name');

  private simPlay = must<HTMLButtonElement>('sim-play');
  private simPower = must('sim-power');
  private simMode = must('sim-mode');
  private slPower = must<HTMLInputElement>('sl-power');
  private valPower = must('val-power');
  private gearValue = must('gear-value');
  private gearDown = must<HTMLButtonElement>('gear-down');
  private gearUp = must<HTMLButtonElement>('gear-up');
  private gearPanel = must('gear');
  private cassette = must('cassette');
  private cassetteCogs: Element[] = [];
  private cassetteMark: SVGElement | null = null;
  private cassettePositions: number[] = [];
  private gearShown: number | null = null;
  private gearShiftTimer: number | null = null;
  private slSpeed = must<HTMLInputElement>('sl-speed');
  private valSpeed = must('val-speed');
  private chkTarget = must<HTMLInputElement>('chk-target');
  private slGrade = must<HTMLInputElement>('sl-grade');
  private valGrade = must('val-grade');
  private turnUturn = must<HTMLButtonElement>('turn-uturn');
  private turnLeft = must<HTMLButtonElement>('turn-left');
  private turnStraight = must<HTMLButtonElement>('turn-straight');
  private turnRight = must<HTMLButtonElement>('turn-right');

  private preride = must('preride');
  private prerideTitle = must('preride-title');
  private preridePlace = must('preride-place');
  private prerideStart = must<HTMLButtonElement>('preride-start');
  private prerideWorkout = must('preride-workout');
  private prerideWorkoutName = must('preride-workout-name');
  private prerideErg = must('preride-erg');
  /** The window is open for a resume: its button continues the saved ride. */
  private prerideResume = false;
  private envMode = must('env-mode');
  private envManual = must('env-manual');
  private envWeather = must<HTMLSelectElement>('env-weather');
  private envSeason = must<HTMLSelectElement>('env-season');
  private envHour = must<HTMLInputElement>('env-hour');
  private envHourVal = must('env-hour-val');
  private envNow = must('env-now');
  private envIcon = must('env-icon');
  private statHr = must('stat-hr');
  private stHr = must('st-hr');
  private statFps = must('stat-fps');
  private stFps = must('st-fps');
  private stFpsNote = must('st-fps-note');
  private env: EnvChoice = {
    mode: 'live',
    weather: 'clear',
    season: 'summer',
    hour: Math.round(deviceHour(new Date())) % 24,
  };
  private lastHr: number | null = null;
  private sensors: Record<SensorKind, { state: HTMLElement; button: HTMLButtonElement }> = {
    trainer: {
      state: must('sensor-state-trainer'),
      button: must<HTMLButtonElement>('sensor-btn-trainer'),
    },
    hr: { state: must('sensor-state-hr'), button: must<HTMLButtonElement>('sensor-btn-hr') },
    cadence: {
      state: must('sensor-state-cadence'),
      button: must<HTMLButtonElement>('sensor-btn-cadence'),
    },
  };
  /** Message affiché quand Web Bluetooth manque (WebView d'une application Android). */
  private sensorsNote = must('sensor-bt-note');
  private bluetoothAvailable = true;

  private sim = must('sim');
  private simMore = must<HTMLButtonElement>('sim-more');
  private workoutPanel = must('workout');
  private wkHeart = must('wk-heart');
  private wkName = must('wk-name');
  private wkErg = must<HTMLButtonElement>('wk-erg');
  private wkSkip = must<HTMLButtonElement>('wk-skip');
  private wkPos = must('wk-pos');
  private wkTarget = must('wk-target');
  private wkFill = must('wk-fill');
  private wkTime = must('wk-time');
  private wkNext = must('wk-next');
  private wkInterval = must('wk-interval');
  private intervalPanel = must('interval-panel');
  private intervalView: IntervalView | null = null;
  private intervalEls: IntervalEls | null = null;
  private turnCountdown = must('turn-countdown');
  private choiceDefault = 'tout droit';
  private choiceSeconds = 0;

  private tabs = must('picker-tabs');
  private tabRide = must('tab-ride');
  private tabRoutes = must('tab-routes');
  private tabLink = must('tab-link');
  private tabSettings = must('tab-settings');
  private tabRider = must('tab-rider');
  private icuKey = must<HTMLInputElement>('icu-key');
  private icuStatus = must('icu-status');
  private icuForget = must<HTMLButtonElement>('icu-forget');
  private icuWeekLabel = must('icu-week-label');
  private icuWeek = must('icu-week');
  private icuDetail = must('icu-detail');
  /** Events of the displayed week, in the order of their rows. */
  private icuRows: Array<{ event: IcuEvent; label: string }> = [];

  private settings = must('settings');
  /** The ride panel and the start screen's Paramètres tab share the template. */
  private settingsPanels: SettingsPanel[] = [];

  private rdWeight = must<HTMLInputElement>('rd-weight');
  private rdHeight = must<HTMLInputElement>('rd-height');
  private rdJersey = must<HTMLInputElement>('rd-jersey');
  private rdShorts = must<HTMLInputElement>('rd-shorts');
  private rdSocks = must<HTMLInputElement>('rd-socks');
  private rdShoes = must<HTMLInputElement>('rd-shoes');
  private rdFrame = must<HTMLInputElement>('rd-frame');
  private rdRim = must<HTMLInputElement>('rd-rim');
  private rdRimDepth = must<HTMLInputElement>('rd-rimdepth');
  private rdRimDepthVal = must('rd-rimdepth-val');
  private rdHairColour = must<HTMLInputElement>('rd-hair-colour');
  private rdHairLength = must<HTMLInputElement>('rd-hair-length');
  private rdHairLengthVal = must('rd-hair-length-val');
  private rdBeardColour = must<HTMLInputElement>('rd-beard-colour');
  private rdBeardLength = must<HTMLInputElement>('rd-beard-length');
  private rdBeardLengthVal = must('rd-beard-length-val');
  private rdGlasses = must<HTMLInputElement>('rd-glasses');
  private rdGlassesColour = must<HTMLInputElement>('rd-glasses-colour');
  private rdFtp = must<HTMLInputElement>('rd-ftp');
  private rdFcMax = must<HTMLInputElement>('rd-fcmax');
  /** The last values applied, used when a number field is left empty. */
  private riderNumbers = {
    weightKg: DEFAULT_RIDER.weightKg,
    heightCm: DEFAULT_RIDER.heightCm,
    ftpW: DEFAULT_RIDER.ftpW,
    fcMax: DEFAULT_RIDER.fcMax,
  };
  private rdZones = must('rd-zones');
  private rdIcuNote = must('rd-icu-note');
  private rdHelmetFile = must<HTMLInputElement>('rd-helmet-file');
  private rdHelmetNote = must('rd-helmet-note');
  private rdHelmetFlip = must<HTMLButtonElement>('rd-helmet-flip');
  private rdHelmetClear = must<HTMLButtonElement>('rd-helmet-clear');
  private rdGlassesFile = must<HTMLInputElement>('rd-glasses-file');
  private rdGlassesNote = must('rd-glasses-note');
  private rdGlassesFlip = must<HTMLButtonElement>('rd-glasses-flip');
  private rdGlassesClear = must<HTMLButtonElement>('rd-glasses-clear');
  private rdJerseyFront = must<HTMLInputElement>('rd-jersey-front');
  private rdJerseyBack = must<HTMLInputElement>('rd-jersey-back');
  private rdJerseyCut = must<HTMLInputElement>('rd-jersey-cut');
  private rdJerseyZoom = must<HTMLInputElement>('rd-jersey-zoom');
  private rdJerseyZoomVal = must('rd-jersey-zoom-val');
  private rdJerseyShift = must<HTMLInputElement>('rd-jersey-shift');
  private rdJerseyShiftVal = must('rd-jersey-shift-val');
  private rdJerseyPattern = must<HTMLButtonElement>('rd-jersey-pattern');
  private rdJerseyClear = must<HTMLButtonElement>('rd-jersey-clear');
  private rdJerseyNote = must('rd-jersey-note');
  private rdJerseyBoardBox = must('rd-jersey-board-box');
  private rdJerseyBoard = must<HTMLCanvasElement>('rd-jersey-board');
  private jerseyRecord: JerseyRecord | null = null;
  /** Which side the pattern board shows, and the picture's own drag state. */
  private jerseySide: 'front' | 'back' = 'front';
  private jerseyShiftX = 0;
  private boardPointers = new Map<number, { x: number; y: number }>();
  private boardSpread = 0;
  private boardZoomStart = 1;
  /** Counts board paints, so a slow cut-out never lands over a newer one. */
  private boardPaint = 0;
  /** When the framing was last changed by hand, so a slow repaint cannot undo it. */
  private jerseyTouch = 0;

  // Le dressing : les maillots sur des cintres, chaussettes et chaussures au sol.
  private rdDressing = must('rider-dressing');
  private dressRail = must('dress-rail');
  private dressSocks = must<HTMLButtonElement>('dress-socks');
  private dressSocksArt = must('dress-socks-art');
  private dressShoes = must<HTMLButtonElement>('dress-shoes');
  private dressShoesArt = must('dress-shoes-art');
  private dressClear = must<HTMLButtonElement>('dress-clear');
  private dressNote = must('dress-note');
  private backupExport = must<HTMLButtonElement>('backup-export');
  private backupImport = must<HTMLButtonElement>('backup-import');
  private backupImportFile = must<HTMLInputElement>('backup-import-file');
  private rdSocksFile = must<HTMLInputElement>('rd-socks-file');
  private rdSocksClear = must<HTMLButtonElement>('rd-socks-clear');
  private rdSocksNote = must('rd-socks-note');
  private wardrobe: WardrobeView[] = [];
  private wardrobeActive: string | null = null;
  /** The jersey the rail was last scrolled to. */
  private paintedActive: string | null | undefined = undefined;
  /** The cut-out of the downloaded socks, when there is one. */
  private sockThumb: string | null = null;
  /** The wheel size stays in the profile but is no longer chosen by hand. */
  private wheelSize = '700x25';
  private riderSubtabs = must('rider-subtabs');
  private riderCyclist = must('rider-cyclist');
  private riderUser = must('rider-user');
  private routeSubtabs = must('route-subtabs');
  private routeCols = must('route-cols');
  private routeSaved = must('route-saved');
  private routeSavedList = must('route-saved-list');
  private routeSavedNote = must('route-saved-note');

  private toastEl = must('toast');
  private toastTimer: number | null = null;
  private gpxRoute = must('gpx-route');
  private guideDist = must('guide-dist');
  private guideDistText = '';
  private regionLoading = must('region-loading');
  private regionLoadingText = must('region-loading-text');
  private regionBar = must('region-bar');
  private regionFill = must('region-fill');
  private rotateHint = must('rotate-hint');
  private voiceButton = must<HTMLButtonElement>('btn-voice');
  /** Chase camera or handlebar view, shown by the 🚲 button. */
  private cameraView: CameraView = 'chase';
  private btnView = must<HTMLButtonElement>('btn-view');
  private mapPanel = must('map-panel');
  private btnVoice = this.voiceButton;
  /** The toggle the settings checkbox and the 🗣 button share. */
  private voiceOn = false;

  constructor(private handlers: UiHandlers) {
    this.bindStartScreen();
    this.bindSimBar();
    this.bindSheets();
    this.bindSettings();
    this.bindConnections();
    this.bindRiderTabs();
    this.bindRiderForm();
    this.bindChrome();
    this.bindPreRide();
    this.bindClimb();
    this.setTurns(false, null);
  }

  // ------------------------------------------------------------------ picker

  private bindStartScreen(): void {
    // The ride does not start straight away: the sensors and the weather of
    // the place are chosen first, in the pre-ride window.
    this.btnStart.addEventListener('click', () => {
      if (this.pick) this.openPreride();
    });
    this.btnResumeRide.addEventListener('click', () => this.handlers.onResumeRide());
    this.btnRetryStart.addEventListener('click', () => this.handlers.onRetryStart());
    this.historyList.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const remove = target.closest<HTMLButtonElement>('button[data-history-del]');
      if (remove) {
        const id = remove.dataset.historyDel;
        if (id && window.confirm('Supprimer cette sortie ?')) this.handlers.onHistoryDelete(id);
        return;
      }
      const button = target.closest<HTMLButtonElement>('button[data-history]');
      const id = button?.dataset.history;
      if (id) this.handlers.onHistoryOpen(id);
    });
    this.historyFold.addEventListener('click', () => this.setHistoryFolded(!this.historyFolded));
    this.historyClear.addEventListener('click', () => {
      if (window.confirm('Supprimer toutes les sorties ?')) this.handlers.onHistoryClear();
    });

    const submitSearch = () => {
      const q = this.searchInput.value.trim();
      if (q.length < 2) return;
      this.handlers.onSearch(q);
    };
    must('btn-search').addEventListener('click', submitSearch);
    this.searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submitSearch();
    });

    const submitDestSearch = () => {
      const q = this.destInput.value.trim();
      if (q.length < 2) return;
      this.handlers.onDestinationSearch(q);
    };
    must('btn-dest-search').addEventListener('click', submitDestSearch);
    this.destInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submitDestSearch();
    });
    this.btnDestClear.addEventListener('click', () => this.handlers.onClearDestination());
    for (const button of this.pickTargetButtons.querySelectorAll<HTMLButtonElement>(
      'button[data-pick]',
    )) {
      button.addEventListener('click', () =>
        this.setPickTarget(button.dataset.pick === 'dest' ? 'destination' : 'start'),
      );
    }

    // Fold the whole panel down to its title: the map is left alone on screen.
    must('picker-fold').addEventListener('click', () => {
      this.setPickerPacked(!this.picker.classList.contains('packed'));
    });

    must('btn-geoloc').addEventListener('click', () => this.handlers.onGeolocate());
    must('btn-default').addEventListener('click', () => this.handlers.onDefaultPlace());

    const gpxFile = must<HTMLInputElement>('gpx-file');
    gpxFile.addEventListener('change', () => {
      const file = gpxFile.files?.[0];
      if (!file) return;
      this.handlers.onRouteFile(file);
      // Allow choosing the same file again after a failed import.
      gpxFile.value = '';
    });
    // Les cols connus : un bouton par col, dans l'onglet Parcours.
    for (const col of COL_ROUTES) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'route-item';
      button.dataset.col = col.file;
      button.textContent = col.label;
      this.routeCols.append(button);
    }
    this.routeCols.addEventListener('click', (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
        'button[data-col]',
      );
      const file = button?.dataset.col;
      if (file) this.handlers.onColRoute(file);
    });
    // Deux sous-onglets : les cols intégrés, puis les GPX téléchargés.
    this.routeSubtabs.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest('button');
      const tab = target?.dataset.routeTab;
      if (!tab) return;
      for (const button of Array.from(this.routeSubtabs.children)) {
        button.classList.toggle('on', button === target);
      }
      this.routeCols.classList.toggle('hidden', tab !== 'cols');
      this.routeSaved.classList.toggle('hidden', tab !== 'saved');
    });
    this.routeSavedList.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const rename = target.closest<HTMLButtonElement>('button[data-rename]');
      if (rename) {
        const index = Number(rename.dataset.rename);
        const current = rename.dataset.name ?? '';
        const name = window.prompt('Nouveau nom du parcours', current);
        if (name !== null) this.handlers.onRenameRoute(index, name);
        return;
      }
      const button = target.closest<HTMLButtonElement>('button[data-saved]');
      const index = button?.dataset.saved;
      if (index !== undefined) this.handlers.onSavedRoute(Number(index));
    });
    this.setSavedRoutes([]);
    must('btn-route-clear').addEventListener('click', () => this.handlers.onClearRoute());
    must('btn-gpx-alt-clear').addEventListener('click', () => this.handlers.onClearGpxAlt());

    const updateRadius = () => {
      const metres = Number(this.slRadius.value);
      this.valRadius.textContent = `${(metres / 1000).toFixed(1).replace('.', ',')} km`;
    };
    this.slRadius.addEventListener('input', updateRadius);
    updateRadius();
    this.chkSense.addEventListener('change', () =>
      this.handlers.onStartSense(this.chkSense.checked),
    );
  }

  /** Fold the start panel to its title, or unfold it again. */
  setPickerPacked(packed: boolean): void {
    this.picker.classList.toggle('packed', packed);
    const fold = must<HTMLButtonElement>('picker-fold');
    fold.setAttribute('aria-expanded', String(!packed));
    const label = packed ? 'Déplier le panneau' : 'Replier le panneau';
    fold.setAttribute('aria-label', label);
    fold.title = label;
  }

  setPick(lon: number, lat: number, label: string): void {
    this.pick = { lon, lat, label };
    this.pickInfo.textContent = `Départ : ${label}`;
    this.btnStart.disabled = false;
  }

  clearPick(): void {
    this.pick = null;
    this.pickInfo.textContent = 'Touche la carte pour placer le départ.';
    this.btnStart.disabled = true;
  }

  /** What a tap on the start-screen map places: the departure or the destination. */
  get pickTarget(): 'start' | 'destination' {
    return this.pickTargetValue;
  }

  setPickTarget(target: 'start' | 'destination'): void {
    this.pickTargetValue = target;
    for (const button of this.pickTargetButtons.querySelectorAll<HTMLButtonElement>(
      'button[data-pick]',
    )) {
      button.classList.toggle(
        'on',
        (button.dataset.pick === 'dest') === (target === 'destination'),
      );
    }
    if (target === 'destination' && !this.destination) {
      this.destInfo.textContent = 'Touche la carte pour placer la destination.';
    } else if (target === 'start' && !this.pick) {
      this.pickInfo.textContent = 'Touche la carte pour placer le départ.';
    }
  }

  /** Destination chosen for the guidance, shown on the start screen and before leaving. */
  setDestination(lon: number, lat: number, label: string): void {
    this.destination = { lon, lat, label };
    this.destInfo.textContent = `Destination : ${label}`;
    this.destInfo.classList.add('loaded');
    this.btnDestClear.classList.remove('hidden');
  }

  clearDestination(): void {
    this.destination = null;
    this.destInput.value = '';
    this.destResults.replaceChildren();
    this.destInfo.textContent =
      this.pickTargetValue === 'destination'
        ? 'Touche la carte pour placer la destination.'
        : 'Aucune destination : chaque carrefour te propose ses directions.';
    this.destInfo.classList.remove('loaded');
    this.btnDestClear.classList.add('hidden');
  }

  renderDestinationResults(hits: PlaceHit[]): void {
    this.destResults.replaceChildren();
    for (const hit of hits) {
      const button = document.createElement('button');
      button.textContent = hit.name;
      button.addEventListener('click', () => {
        this.destResults.replaceChildren();
        this.destInput.value = hit.name.split(',')[0];
        this.handlers.onPickDestination(hit);
      });
      this.destResults.append(button);
    }
    if (hits.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = 'Aucun lieu trouvé.';
      this.destResults.append(empty);
    }
  }

  renderSearchResults(hits: PlaceHit[]): void {
    this.searchResults.replaceChildren();
    for (const hit of hits) {
      const button = document.createElement('button');
      button.textContent = hit.name;
      button.addEventListener('click', () => {
        this.searchResults.replaceChildren();
        this.searchInput.value = hit.name.split(',')[0];
        this.handlers.onPickPlace(hit);
      });
      this.searchResults.append(button);
    }
    if (hits.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = 'Aucun lieu trouvé.';
      this.searchResults.append(empty);
    }
  }

  setStartBusy(message: string | null): void {
    if (message !== null) this.setStartError(null);
    this.btnStart.disabled = message !== null || !this.pick;
    this.bootStatus.textContent = message ?? '';
    if (message === null) this.setStartProgress(null);
  }

  /** Load failure of the start screen: its message and the « Réessayer » button. */
  setStartError(message: string | null): void {
    this.startError.classList.toggle('hidden', message === null);
    this.startError.textContent = message ?? '';
    this.btnRetryStart.classList.toggle('hidden', message === null);
  }

  /** Finished rides of the start screen, newest first. */
  setRideHistory(items: HistoryItemView[]): void {
    this.historyBlock.classList.toggle('hidden', items.length === 0);
    this.historyCount = items.length;
    this.historyList.replaceChildren(
      ...items.map((item) => {
        const row = document.createElement('div');
        row.className = 'history-row';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'history-item';
        button.dataset.history = item.id;
        const title = document.createElement('b');
        title.textContent = item.title;
        const line = document.createElement('span');
        line.textContent = item.line;
        const detail = document.createElement('span');
        detail.textContent = item.detail;
        button.append(title, line, detail);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'history-del';
        remove.dataset.historyDel = item.id;
        remove.title = 'Supprimer cette sortie';
        remove.setAttribute('aria-label', 'Supprimer cette sortie');
        remove.textContent = '✕';
        row.append(button, remove);
        return row;
      }),
    );
    this.paintHistoryFold();
  }

  /** Fold or unfold the finished-rides list; the button says what a tap does. */
  setHistoryFolded(folded: boolean): void {
    this.historyFolded = folded;
    this.paintHistoryFold();
  }

  private paintHistoryFold(): void {
    this.historyBody.classList.toggle('hidden', this.historyFolded);
    this.historyFold.setAttribute('aria-expanded', String(!this.historyFolded));
    this.historyFold.textContent = this.historyFolded
      ? `▸ Déplier (${this.historyCount})`
      : '▾ Replier';
    const label = this.historyFolded
      ? 'Déplier les dernières sorties'
      : 'Replier les dernières sorties';
    this.historyFold.title = label;
    this.historyFold.setAttribute('aria-label', label);
  }

  /**
   * Download state of the start-screen load: a 0..1 fraction, `'unknown'`
   * while the server sends no length, or null to hide the bar.
   */
  setStartProgress(value: number | 'unknown' | null): void {
    this.paintBar(this.bootBar, this.bootFill, value);
    this.bootPercent.textContent =
      typeof value === 'number' ? `${Math.round(Math.max(0, Math.min(1, value)) * 100)} %` : '';
    // The bar sits at the bottom of the start panel, often below the visible
    // part on a phone: bring it into view as soon as a download starts.
    if (value !== null) this.revealBootBar();
  }

  /** Scroll the start panel down to the load bar while a download runs. */
  private revealBootBar(): void {
    const box = this.picker;
    const bar = this.bootBar;
    if (!box || !bar) return;
    const line = this.bootStatus.parentElement ?? bar;
    // 48 px of margin keeps the status line clear of the map attribution and
    // of the bottom of the screen.
    const need = line.offsetTop + line.offsetHeight + bar.offsetHeight + 48 - box.clientHeight;
    if (need > box.scrollTop) {
      box.scrollTo({ top: need, behavior: 'smooth' });
    }
  }

  setRegionProgress(value: number | 'unknown' | null): void {
    this.paintBar(this.regionBar, this.regionFill, value);
  }

  private paintBar(bar: HTMLElement, fill: HTMLElement, value: number | 'unknown' | null): void {
    bar.classList.toggle('hidden', value === null);
    bar.classList.toggle('unknown', value === 'unknown');
    fill.style.width =
      typeof value === 'number' ? `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%` : '';
  }

  showStart(visible: boolean): void {
    this.start.classList.toggle('hidden', !visible);
  }

  /** Show « Reprendre la balade » with the distance and time of the ride left aside. */
  setResumeRide(label: string | null): void {
    this.btnResumeRide.classList.toggle('hidden', label === null);
    this.btnResumeRide.textContent = label
      ? `Reprendre la balade (${label})`
      : 'Reprendre la balade';
  }

  showHud(visible: boolean): void {
    this.hud.classList.toggle('hidden', !visible);
  }

  // --------------------------------------------------------------------- sim

  /** Les deux feuilles du roulage : la pause, et le résumé de la sortie. */
  private bindSheets(): void {
    must('btn-stop').addEventListener('click', () => this.handlers.onRideStop());
    must('btn-ride-resume').addEventListener('click', () => this.handlers.onRideResume());
    must('btn-ride-quit').addEventListener('click', () => this.handlers.onRideQuit());
    this.lapBtn.addEventListener('click', () => this.handlers.onLapToggle());
    must('summary-close').addEventListener('click', () => this.handlers.onSummaryClose());
    must('summary-download').addEventListener('click', () => this.handlers.onSummaryDownload());
    must('summary-download-fit').addEventListener('click', () =>
      this.handlers.onSummaryDownloadFit(),
    );
    must('summary-download-gpx').addEventListener('click', () =>
      this.handlers.onSummaryDownloadGpx(),
    );
  }

  /** Pause : la feuille dit où en est la balade, et propose reprendre ou sortir. */
  showPause(visible: boolean, text = ''): void {
    this.pauseStats.textContent = text;
    this.pauseSheet.classList.toggle('hidden', !visible);
  }

  /** Résumé de la sortie : les stats, et l'entraînement s'il y en avait un. */
  showSummary(data: SummaryData | null): void {
    if (data) {
      this.summaryStats.replaceChildren(
        ...data.stats.map((stat) => {
          const cell = document.createElement('div');
          const value = document.createElement('b');
          value.textContent = stat.value;
          const label = document.createElement('span');
          label.textContent = stat.label;
          cell.append(value, label);
          return cell;
        }),
      );
      const workout = data.workout;
      this.summaryWorkout.classList.toggle('hidden', !workout);
      this.summaryWorkoutRows.replaceChildren();
      if (workout) {
        this.summaryWorkoutName.textContent = workout.name;
        this.summaryWorkoutHead.textContent = workout.head;
        for (const block of workout.blocks) {
          const row = document.createElement('div');
          row.className = 'summary-block';
          const left = document.createElement('span');
          left.textContent = `Bloc ${block.index} · ${block.planned} à ${block.target}`;
          const right = document.createElement('b');
          right.className = block.complete ? 'done' : 'short';
          right.textContent = block.complete ? `${block.done} ✓` : `${block.done} sur ${block.planned}`;
          const detail = document.createElement('i');
          detail.textContent = `fait : moy. ${block.average}`;
          row.append(left, right, detail);
          this.summaryWorkoutRows.append(row);
        }
      }
      this.summaryCharts.show(data.charts?.points ?? [], data.charts?.profile ?? DEFAULT_RIDER);
      this.showSummaryIntervals(data.intervals ?? []);
    } else {
      this.summaryCharts.clear();
      this.summaryIntervals.replaceChildren();
      this.summaryIntervals.classList.add('hidden');
    }
    this.summarySheet.classList.toggle('hidden', !data);
  }

  /** Les intervalles déclarés avec le bouton, avec leurs chiffres. */
  private showSummaryIntervals(intervals: readonly SummaryInterval[]): void {
    this.summaryIntervals.replaceChildren();
    this.summaryIntervals.classList.toggle('hidden', intervals.length === 0);
    if (intervals.length === 0) return;
    const title = document.createElement('h3');
    title.textContent = 'Intervalles';
    this.summaryIntervals.append(title);
    for (const interval of intervals) {
      const row = document.createElement('div');
      row.className = 'summary-interval';
      const name = document.createElement('b');
      name.textContent = `Intervalle ${interval.number}`;
      const time = document.createElement('span');
      time.textContent = formatDuration(interval.duration);
      const detail = document.createElement('i');
      const parts = [`${(interval.distance / 1000).toFixed(2).replace('.', ',')} km`];
      if (interval.avgPower !== null) parts.push(`${Math.round(interval.avgPower)} W moy.`);
      if (interval.avgCadence !== null) parts.push(`${Math.round(interval.avgCadence)} rpm`);
      if (interval.avgHeartRate !== null) parts.push(`FC ${Math.round(interval.avgHeartRate)} bpm`);
      detail.textContent = parts.join(' · ');
      row.append(name, time, detail);
      this.summaryIntervals.append(row);
    }
  }

  /** État du bouton d'intervalle : au repos, ou en cours avec son chrono. */
  setLap(active: boolean, nextNumber: number, elapsedSeconds: number): void {
    const seconds = active ? Math.max(0, Math.floor(elapsedSeconds)) : 0;
    const key = `${active ? 1 : 0}:${nextNumber}:${seconds}`;
    if (key === this.lapShown) return;
    this.lapShown = key;
    this.lapBtn.classList.toggle('active', active);
    this.lapBtn.setAttribute('aria-pressed', String(active));
    const number = Math.max(1, Math.round(nextNumber));
    this.lapMain.textContent = active ? 'Stop' : 'Intervalle';
    this.lapSub.textContent = active ? formatDuration(seconds) : `N° ${number}`;
    this.lapBtn.title = active ? 'Terminer l’intervalle' : 'Démarrer un intervalle';
    this.lapBtn.setAttribute(
      'aria-label',
      active ? 'Terminer l’intervalle' : `Démarrer l’intervalle ${number}`,
    );
  }

  /** The climb panel's enlarge and fold buttons. */
  private bindClimb(): void {
    this.climbSizeBtn.addEventListener('click', () => {
      const large = !this.climbLarge;
      // Agrandir une montée repliée la déplie aussi.
      if (large && this.climbFolded) this.setClimbFolded(false);
      this.setClimbLarge(large);
    });
    this.climbFoldBtn.addEventListener('click', () => this.setClimbFolded(!this.climbFolded));
    this.setClimbLarge(false);
    this.setClimbFolded(false);
  }

  /** Enlarge the climb panel, or put it back to its normal size. */
  setClimbLarge(large: boolean): void {
    this.climbLarge = large;
    this.climbPanel.classList.toggle('large', large);
    this.climbSizeBtn.textContent = large ? '−' : '+';
    const label = large ? 'Remettre à la taille normale' : 'Agrandir la montée';
    this.climbSizeBtn.title = label;
    this.climbSizeBtn.setAttribute('aria-label', label);
    this.climbSizeBtn.setAttribute('aria-pressed', String(large));
  }

  /** Fold the climb panel to its header, or unfold it. */
  setClimbFolded(folded: boolean): void {
    this.climbFolded = folded;
    this.climbPanel.classList.toggle('folded', folded);
    this.climbFoldBtn.textContent = folded ? '▸' : '▾';
    const label = folded ? 'Déplier la montée' : 'Replier la montée';
    this.climbFoldBtn.title = label;
    this.climbFoldBtn.setAttribute('aria-label', label);
    this.climbFoldBtn.setAttribute('aria-expanded', String(!folded));
  }

  /**
   * The climb under the rider: its name, what is left, and the profile with a
   * dot at the rider's place, coloured by the grade ahead. During the descent
   * that follows a climb the same panel shows the way down to the foot. The
   * chart is drawn again only when the climb changes; the figures and the dot
   * follow the rider. Null hides the panel.
   */
  showClimb(climb: ClimbState | null): void {
    if (!climb) {
      this.climbPanel.classList.add('hidden');
      this.climbKey = '';
      return;
    }
    // Chart box: 240 units wide, 26 high; the profile spans x 6..234, y 5..20.
    const x = (d: number) => 6 + (228 * d) / Math.max(1, climb.length);
    const y = (ele: number) => 20 - (15 * (ele - this.climbMin)) / this.climbSpan;
    if (climb.key !== this.climbKey) {
      this.climbKey = climb.key;
      this.climbName.textContent = climb.name;
      const elevations = climb.profile.map((point) => point.ele);
      this.climbMin = Math.min(...elevations);
      this.climbSpan = Math.max(1, Math.max(...elevations) - this.climbMin);
      const points = climb.profile.map(
        (point) => `${x(point.d).toFixed(1)},${y(point.ele).toFixed(1)}`,
      );
      this.climbLine.setAttribute('points', points.join(' '));
      this.climbArea.setAttribute(
        'points',
        `6,22 ${points.join(' ')} ${x(climb.length).toFixed(1)},22`,
      );
      this.paintClimbGrades(climb);
    }
    // A climb or descent cut by the edge of the loaded map has no known end
    // yet: its remaining distance and gain are minimums, and the tag says so.
    const kind = climb.descent ? 'Descente' : 'Montée';
    this.climbTag.textContent = climb.partial ? `${kind} partielle` : kind;
    this.climbTag.title = climb.partial
      ? climb.descent
        ? 'La fin de la descente n’est pas encore connue : la route descend encore au bord de la carte chargée.'
        : 'Le sommet n’est pas encore connu : la route monte encore au bord de la carte chargée.'
      : '';
    this.climbPanel.classList.toggle('partial', climb.partial);
    this.climbGainLabel.textContent = climb.descent ? 'D−' : 'D+';
    const atLeast = climb.partial ? '≥ ' : '';
    this.climbRemaining.textContent =
      atLeast +
      (climb.remaining >= 1000
        ? `${fixedFr(climb.remaining / 1000, 1)} km`
        : `${Math.round(climb.remaining)} m`);
    this.climbAvg.textContent = `${fixedFr(climb.avgLeft, 1)} %`;
    this.climbGain.textContent = `${atLeast}${Math.round(climb.gainLeft)} m`;
    this.climbNext.textContent = `prochain km ${climb.nextKm >= 0 ? '+' : ''}${fixedFr(climb.nextKm, 1)} %`;
    this.climbDot.style.left = `${((x(climb.done) / 240) * 100).toFixed(2)}%`;
    this.climbDot.style.top = `${((y(climb.ele) / 26) * 100).toFixed(2)}%`;
    this.climbDot.style.background = gradeColor(climb.grade);
    this.climbPanel.classList.remove('hidden');
  }

  /**
   * Paint the profile by grade: every piece of the curve takes the colour of
   * its slope — green when gentle, yellow and orange in between, red when
   * steep. The line and the shaded area share the same gradient, so the
   * profile reads as a difficulty map of the climb, from foot to summit (or
   * of the descent, from summit to foot).
   */
  private paintClimbGrades(climb: ClimbState): void {
    const ns = 'http://www.w3.org/2000/svg';
    const stops: SVGStopElement[] = [];
    const add = (offset: number, color: string): void => {
      const stop = document.createElementNS(ns, 'stop');
      stop.setAttribute('offset', `${(Math.min(1, Math.max(0, offset)) * 100).toFixed(2)}%`);
      stop.setAttribute('stop-color', color);
      stops.push(stop);
    };
    const profile = climb.profile;
    const span = Math.max(1, climb.length);
    for (let i = 0; i + 1 < profile.length; i++) {
      const a = profile[i];
      const b = profile[i + 1];
      const grade = (100 * (b.ele - a.ele)) / Math.max(1, b.d - a.d);
      const color = gradeColor(grade);
      // Two stops of the same colour per piece: the colour changes at each
      // sample of the profile instead of smearing across the whole climb.
      add(a.d / span, color);
      add(b.d / span, color);
    }
    if (stops.length === 0) {
      add(0, gradeColor(climb.grade));
      add(1, gradeColor(climb.grade));
    }
    this.climbGrad.replaceChildren(...stops);
  }

  private bindSimBar(): void {
    this.simPlay.addEventListener('click', () => this.handlers.onPlayToggle());
    must('sim-stop').addEventListener('click', () => this.handlers.onStop());
    must('sim-faster').addEventListener('click', () => this.handlers.onPowerDelta(15));
    must('sim-slower').addEventListener('click', () => this.handlers.onPowerDelta(-15));
    this.gearDown.addEventListener('click', () => this.handlers.onGear(-1));
    this.gearUp.addEventListener('click', () => this.handlers.onGear(1));

    this.slPower.addEventListener('input', () => {
      const value = Number(this.slPower.value);
      this.valPower.textContent = `${value} W`;
      this.handlers.onPower(value);
    });

    this.slSpeed.addEventListener('input', () => {
      const value = Number(this.slSpeed.value);
      this.valSpeed.textContent = `${value} km/h`;
      this.handlers.onTargetSpeed(value);
    });

    this.chkTarget.addEventListener('change', () => this.handlers.onTargetMode(this.chkTarget.checked));

    this.slGrade.addEventListener('input', () => {
      const value = Number(this.slGrade.value);
      this.valGrade.textContent = `${value > 0 ? '+' : ''}${value.toFixed(1).replace('.', ',')} %`;
      this.handlers.onGradeOverride(value);
    });

    // Le panneau de simulation se replie : les panneaux de direction posés sur
    // les routes restent visibles, les réglages reviennent en touchant ⚙.
    this.simMore.addEventListener('click', () => this.toggleSimSettings());
    this.wkErg.addEventListener('click', () =>
      this.handlers.onWorkoutErg(!this.wkErg.classList.contains('on')),
    );
    this.wkSkip.addEventListener('click', () => this.handlers.onWorkoutSkip());
    must('wk-stop').addEventListener('click', () => this.handlers.onWorkoutStop());

    this.turnUturn.addEventListener('click', () => this.handlers.onUturn());
    this.turnLeft.addEventListener('click', () => this.handlers.onTurn('left'));
    this.turnRight.addEventListener('click', () => this.handlers.onTurn('right'));
    this.turnStraight.addEventListener('click', () => this.handlers.onTurn('straight'));
  }

  /**
   * The arrows are usable for the whole ride: a muted arrow is idle, a bright
   * one is live at a junction, and the direction locked by the user stays green
   * until he presses it again — even when the next junction offers no choice.
   */
  setTurns(choosing: boolean, locked: 'left' | 'straight' | 'right' | null): void {
    const buttons = {
      left: this.turnLeft,
      straight: this.turnStraight,
      right: this.turnRight,
    };
    for (const side of ['left', 'straight', 'right'] as const) {
      const button = buttons[side];
      // Never disabled: a direction can be locked at any time, from the very
      // start and between junctions, so a panel can no longer keep the arrows
      // out of reach on a phone.
      button.disabled = false;
      button.classList.toggle('on', locked === side);
      button.classList.toggle('idle', locked !== side && !choosing);
      button.classList.toggle('live', locked !== side && choosing);
      button.setAttribute('aria-pressed', locked === side ? 'true' : 'false');
      button.title = locked === side ? 'Appuie pour déverrouiller' : 'Verrouiller cette direction';
    }
  }

  setRunning(running: boolean): void {
    this.simPlay.textContent = running ? '⏸' : '▶';
  }

  setPower(value: number): void {
    this.slPower.value = String(Math.round(value));
    this.valPower.textContent = `${Math.round(value)} W`;
    this.simPower.textContent = `${Math.round(value)} W`;
  }

  /** Le braquet choisi, ses boutons bornés et la cassette qui montre le pignon. */
  setGear(gear: number, count: number): void {
    const previous = this.gearShown;
    this.gearShown = gear;
    this.gearValue.textContent = `${gear}/${count}`;
    this.gearDown.disabled = gear <= 1;
    this.gearUp.disabled = gear >= count;
    if (this.cassetteCogs.length !== count) this.buildCassette(count);
    const active = Math.max(0, Math.min(count - 1, gear - 1));
    this.cassetteCogs.forEach((cog, index) => cog.classList.toggle('on', index === active));
    if (this.cassetteMark) {
      this.cassetteMark.style.transform = `translateX(${(this.cassettePositions[active] ?? 0).toFixed(2)}px)`;
    }
    this.cassette.setAttribute('aria-label', `Cassette : braquet ${gear} sur ${count}`);
    this.gearPanel.setAttribute('data-gear', String(gear));
    if (previous !== null && previous !== gear) {
      // Un petit sursaut du pignon engagé, vers le haut ou vers le bas, pour
      // voir le changement de vitesse même sans regarder le numéro.
      this.gearPanel.classList.remove('shift-up', 'shift-down');
      void this.gearPanel.offsetWidth;
      this.gearPanel.classList.add(gear > previous ? 'shift-up' : 'shift-down');
      if (this.gearShiftTimer !== null) window.clearTimeout(this.gearShiftTimer);
      this.gearShiftTimer = window.setTimeout(() => {
        this.gearShiftTimer = null;
        this.gearPanel.classList.remove('shift-up', 'shift-down');
      }, 320);
    }
  }

  /** Dessine la cassette : un pignon par braquet, du plus grand au plus petit. */
  private buildCassette(count: number): void {
    const width = 180;
    const height = 42;
    const cy = 20;
    const margin = 11;
    const step = count > 1 ? (width - margin * 2) / (count - 1) : 0;
    this.cassettePositions = [];
    const parts: string[] = [`<svg viewBox="0 0 ${width} ${height}" aria-hidden="true">`];
    for (let index = 0; index < count; index++) {
      const x = margin + step * index;
      this.cassettePositions.push(x);
      const radius = 8.6 - (index / Math.max(1, count - 1)) * 4.4;
      const tooth = Math.max(1.4, radius * 0.5);
      parts.push(
        `<g class="cog" transform="translate(${x.toFixed(2)} ${cy})">` +
          `<g class="cog-pop"><g class="cog-spin">` +
          `<circle class="disc" r="${(radius * 0.62).toFixed(2)}"/>` +
          `<circle class="teeth" r="${radius.toFixed(2)}" stroke-dasharray="${tooth.toFixed(2)} ${(tooth * 1.3).toFixed(2)}"/>` +
          `<circle class="hub" r="${(radius * 0.24).toFixed(2)}"/>` +
          `</g></g></g>`,
      );
    }
    // Repère sous les pignons, pointé vers le pignon engagé.
    parts.push('<path class="cassette-mark" d="M -3.4 42 L 3.4 42 L 0 37 Z"/>');
    parts.push('</svg>');
    this.cassette.innerHTML = parts.join('');
    this.cassetteCogs = Array.from(this.cassette.querySelectorAll('.cog'));
    this.cassetteMark = this.cassette.querySelector('.cassette-mark') as SVGElement | null;
  }

  /**
   * La barre de simulation s'efface quand le matériel pilote le vélo : le
   * braquet, lui, a son propre panneau et reste en place.
   */
  setSimVisible(visible: boolean): void {
    this.sim.classList.toggle('hidden', !visible);
  }

  setTargetMode(on: boolean): void {
    this.chkTarget.checked = on;
    this.simMode.textContent = on ? 'vitesse imposée' : 'puissance libre';
  }

  setTrainerStatus(text: string): void {
    for (const panel of this.settingsPanels) panel.values.trainer.textContent = text;
  }

  // ------------------------------------------------------------------ choix

  toggleSimSettings(): void {
    const folded = this.sim.classList.toggle('compact');
    this.simMore.classList.toggle('on', !folded);
    this.simMore.title = folded ? 'Puissance, vitesse cible, pente' : 'Replier les réglages';
  }

  /**
   * The loaded session: its name, the block being ridden with its target power,
   * how much of it is left, and the block coming next.
   */
  showWorkout(visible: boolean): void {
    this.workoutPanel.classList.toggle('hidden', !visible);
    // Le cadre d'intervalle suit la séance : dedans quand elle est là, sinon seul.
    this.renderInterval();
  }

  /**
   * Le mode ERG, dans le panneau de séance comme dans « Avant de partir » :
   * allumé, la cible du bloc tient la résistance ; éteint, la pente et le
   * braquet pilotent et la cible reste affichée.
   */
  setWorkoutErg(on: boolean): void {
    this.wkErg.classList.toggle('on', on);
    this.wkErg.setAttribute('aria-pressed', on ? 'true' : 'false');
    this.wkErg.title = on
      ? 'Mode ERG activé : la puissance cible du bloc tient la résistance'
      : 'Mode ERG désactivé : la pente et le braquet pilotent la résistance';
    for (const button of this.prerideErg.querySelectorAll<HTMLButtonElement>('button[data-erg]')) {
      const active = (button.dataset.erg === 'on') === on;
      button.classList.toggle('on', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  /** La séance choisie dans le calendrier, rappelée dans « Avant de partir ». */
  setPendingWorkout(name: string | null): void {
    this.prerideWorkout.classList.toggle('hidden', !name);
    this.prerideWorkoutName.textContent = name ? `Séance : ${name}` : '';
  }

  paintWorkout(view: WorkoutView): void {
    this.wkName.textContent = view.name;
    this.wkPos.textContent = `Bloc ${view.index}/${view.total}`;
    this.wkTarget.textContent = view.target;
    this.wkHeart.textContent = view.heart ?? '';
    this.wkHeart.classList.toggle('hidden', !view.heart);
    this.wkTime.textContent = formatDuration(view.remaining);
    this.wkNext.textContent = view.next;
    const last = view.index >= view.total;
    const skipLabel = last ? 'Terminer l’entraînement' : 'Passer au bloc suivant';
    this.wkSkip.title = skipLabel;
    this.wkSkip.setAttribute('aria-label', skipLabel);
    const progress = Math.max(0, Math.min(1, view.progress));
    this.wkFill.style.width = `${Math.round(progress * 100)}%`;
  }

  /** Intervalle en cours ou terminé : dans la séance chargée, sinon dans son propre cadre. */
  paintInterval(view: IntervalView | null): void {
    this.intervalView = view;
    this.renderInterval();
  }

  private renderInterval(): void {
    const view = this.intervalView;
    if (!view) {
      this.wkInterval.classList.add('hidden');
      this.intervalPanel.classList.add('hidden');
      return;
    }
    if (!this.intervalEls) this.intervalEls = this.buildIntervalCard();
    const els = this.intervalEls;
    const inWorkout = !this.workoutPanel.classList.contains('hidden');
    const target = inWorkout ? this.wkInterval : this.intervalPanel;
    if (els.card.parentElement !== target) target.append(els.card);
    this.wkInterval.classList.toggle('hidden', !inWorkout);
    this.intervalPanel.classList.toggle('hidden', inWorkout);
    els.card.classList.toggle('active', view.active);
    els.number.textContent = `Intervalle ${Math.max(1, Math.round(view.number))}`;
    els.state.textContent = view.active ? 'en cours' : 'terminé';
    els.time.textContent = formatDuration(view.elapsed);
    els.power.textContent = view.avgPower !== null ? `${Math.round(view.avgPower)} W` : '— W';
    // Le cadre ne se ferme qu'une fois l'intervalle terminé.
    els.close.classList.toggle('hidden', view.active);
  }

  private buildIntervalCard(): IntervalEls {
    const card = document.createElement('div');
    card.className = 'iv-card';
    const head = document.createElement('div');
    head.className = 'iv-head';
    const dot = document.createElement('i');
    dot.className = 'iv-dot';
    dot.setAttribute('aria-hidden', 'true');
    const number = document.createElement('b');
    const state = document.createElement('span');
    state.className = 'iv-state';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'iv-close icon hidden';
    close.title = 'Fermer l’intervalle';
    close.setAttribute('aria-label', 'Fermer l’intervalle');
    close.textContent = '✕';
    close.addEventListener('click', () => this.handlers.onIntervalClose());
    head.append(dot, number, state, close);
    const figures = document.createElement('div');
    figures.className = 'iv-figures';
    const cell = (label: string, cls: string): { box: HTMLElement; value: HTMLElement } => {
      const box = document.createElement('div');
      box.className = cls;
      const caption = document.createElement('span');
      caption.textContent = label;
      const value = document.createElement('b');
      box.append(caption, value);
      return { box, value };
    };
    const time = cell('Temps', 'iv-time');
    const power = cell('Puiss. moy.', 'iv-power');
    figures.append(time.box, power.box);
    card.append(head, figures);
    return { card, number, state, time: time.value, power: power.value, close };
  }

  /**
   * A junction is coming: its floating panels stand on the possible roads and
   * are the choice. Only the countdown is left, for the rider who does nothing.
   */
  beginChoice(options: DirectionOption[], seconds: number): void {
    this.choiceDefault = options.length > 0 ? SIDE_LABEL[sideOf(options[0])] : 'tout droit';
    this.choiceSeconds = Math.max(0, Math.ceil(seconds));
    this.paintCountdown();
    this.turnCountdown.classList.remove('hidden');
  }

  hideChoice(): void {
    this.turnCountdown.classList.add('hidden');
  }

  updateCountdown(seconds: number): void {
    const value = Math.max(0, Math.ceil(seconds));
    if (value === this.choiceSeconds) return;
    this.choiceSeconds = value;
    this.paintCountdown();
  }

  private paintCountdown(): void {
    this.turnCountdown.textContent =
      `Touche un panneau · ${this.choiceDefault} dans ${this.choiceSeconds} s`;
  }

  // ------------------------------------------------------------ connexions

  private bindConnections(): void {
    this.tabs.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest('button');
      const tab = target?.dataset.tab as
        | 'ride'
        | 'routes'
        | 'link'
        | 'settings'
        | 'rider'
        | undefined;
      if (!tab) return;
      for (const button of Array.from(this.tabs.children)) {
        button.classList.toggle('on', button === target);
      }
      const panels: Record<typeof tab, HTMLElement> = {
        ride: this.tabRide,
        routes: this.tabRoutes,
        link: this.tabLink,
        settings: this.tabSettings,
        rider: this.tabRider,
      };
      for (const [id, element] of Object.entries(panels)) {
        element.classList.toggle('hidden', id !== tab);
      }
      this.handlers.onTab(tab);
    });

    must('icu-connect').addEventListener('click', () =>
      this.handlers.onIcuConnect(this.icuKey.value),
    );
    this.icuKey.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') this.handlers.onIcuConnect(this.icuKey.value);
    });
    this.icuForget.addEventListener('click', () => this.handlers.onIcuForget());
    must('icu-prev').addEventListener('click', () => this.handlers.onIcuWeek(-1));
    must('icu-next').addEventListener('click', () => this.handlers.onIcuWeek(1));
    must('icu-today').addEventListener('click', () => this.handlers.onIcuToday());
  }

  setIcuKey(key: string): void {
    this.icuKey.value = key;
    this.icuForget.classList.toggle('hidden', key.length === 0);
  }

  setIcuStatus(text: string): void {
    this.icuStatus.textContent = text;
  }

  /**
   * One row per planned workout, a muted "Repos" row for an empty day. Today's
   * row is marked, and any row can be opened to read that workout — including
   * the ones of another day.
   */
  renderIcuWeek(days: IcuDay[], title: string): void {
    this.icuWeekLabel.textContent = title;
    this.icuWeek.replaceChildren();
    this.icuDetail.replaceChildren();
    this.icuDetail.classList.add('hidden');
    this.icuRows = [];

    for (const day of days) {
      if (day.events.length === 0) {
        const rest = document.createElement('div');
        rest.className = `icu-day rest${day.today ? ' today' : ''}`;
        const label = document.createElement('span');
        label.className = 'dow';
        label.textContent = day.label;
        const text = document.createElement('span');
        text.className = 'ev';
        text.textContent = 'Repos';
        rest.append(label, text);
        this.icuWeek.append(rest);
        continue;
      }

      day.events.forEach((event, index) => {
        const button = document.createElement('button');
        button.className = `icu-day${day.today ? ' today' : ''}`;

        const label = document.createElement('span');
        label.className = 'dow';
        label.textContent = index === 0 ? day.label : '';

        const name = document.createElement('span');
        name.className = 'ev';
        name.textContent = eventTitle(event);

        const duration = document.createElement('span');
        duration.className = 'dur';
        duration.textContent = formatIcuDuration(eventDuration(event)) ?? '';

        button.append(label, name, duration);
        this.icuRows.push({ event, label: day.label });
        const row = this.icuRows.length - 1;
        button.addEventListener('click', () => this.selectIcuRow(row, button));
        this.icuWeek.append(button);
      });
    }
  }

  private selectIcuRow(index: number, button: HTMLElement): void {
    for (const row of Array.from(this.icuWeek.children)) {
      row.classList.toggle('selected', row === button);
    }
    const entry = this.icuRows[index];
    if (!entry) return;
    const event = entry.event;
    this.icuDetail.replaceChildren();

    const title = document.createElement('h3');
    title.textContent = eventTitle(event);

    const meta = document.createElement('p');
    meta.textContent = [
      entry.label,
      event.type,
      formatIcuDuration(eventDuration(event)),
      event.icu_training_load ? `${Math.round(event.icu_training_load)} de charge` : null,
    ]
      .filter(Boolean)
      .join(' · ');

    this.icuDetail.append(title, meta);
    const description = plainDescription(event.description);
    if (description) {
      const paragraph = document.createElement('p');
      paragraph.className = 'desc';
      paragraph.textContent = description;
      this.icuDetail.append(paragraph);
    }
    // A structured session is loaded into the ride as soon as it is touched:
    // its blocks and their target power drive the resistance.
    const workout = buildWorkout(event);
    if (workout) {
      const loaded = document.createElement('p');
      loaded.className = 'loaded';
      loaded.textContent =
        `Entraînement chargé dans la balade : ${workout.steps.length} blocs · ` +
        `${formatStepDuration(workout.duration)}.`;
      const list = document.createElement('ol');
      list.className = 'icu-steps';
      for (const step of workout.steps) {
        const item = document.createElement('li');
        const time = document.createElement('span');
        time.textContent = formatStepDuration(step.duration);
        const power = document.createElement('b');
        // A session built on the heart has no watts to show: its zone is the target.
        const heart = formatStepHeart(step);
        power.textContent = step.power !== null ? formatStepPower(step) : (heart ?? 'libre');
        item.append(time, power);
        if (heart && step.power !== null) {
          const zone = document.createElement('small');
          zone.className = 'icu-heart';
          zone.textContent = heart;
          item.append(zone);
        }
        if (step.text) {
          const note = document.createElement('small');
          note.textContent = step.text;
          item.append(note);
        }
        list.append(item);
      }
      this.icuDetail.append(loaded, list);
      this.handlers.onIcuLoad(event);
    } else {
      const none = document.createElement('p');
      none.textContent =
        'Pas de programme structuré : cette séance ne pilote pas la résistance.';
      this.icuDetail.append(none);
    }
    this.icuDetail.classList.remove('hidden');
  }

  setRoadName(name: string): void {
    this.roadName.textContent = name;
  }

  updateTelemetry(t: Telemetry): void {
    this.stSpeed.textContent = (t.speed * 3.6).toFixed(1).replace('.', ',');
    this.stPower.textContent = String(Math.round(t.power));
    this.stCadence.textContent = String(Math.round(t.cadence));
    this.stGrade.textContent = `${t.grade > 0 ? '+' : ''}${t.grade.toFixed(1).replace('.', ',')}`;
    this.stAlt.textContent = String(Math.round(t.altitude));
    this.stDist.textContent = (t.distance / 1000).toFixed(2).replace('.', ',');
    this.stTime.textContent = formatDuration(t.time);
    this.stGain.textContent = String(Math.round(t.elevationGain));

    // Under each figure, its average since the ride started; then the ride's
    // own average on one line.
    const speedAvg = (t.avgSpeed * 3.6).toFixed(1).replace('.', ',');
    const powerAvg = Math.round(t.avgPower);
    const cadenceAvg = Math.round(t.avgCadence);
    const gradeAvg = t.avgGrade.toFixed(1).replace('.', ',');
    this.stSpeedAvg.textContent = `moy. ${speedAvg}`;
    this.stPowerAvg.textContent = `moy. ${powerAvg}`;
    this.stCadenceAvg.textContent = `moy. ${cadenceAvg}`;
    this.stGradeAvg.textContent = `moy. ${gradeAvg}`;
    this.stAltAvg.textContent = `moy. ${Math.round(t.avgAltitude)}`;

  }

  // --------------------------------------------------------------- avant de partir

  private bindPreRide(): void {
    for (const kind of WEATHER_ORDER) {
      const option = document.createElement('option');
      option.value = kind;
      option.textContent = WEATHER_LABELS[kind];
      this.envWeather.append(option);
    }
    for (const kind of SEASON_ORDER) {
      const option = document.createElement('option');
      option.value = kind;
      option.textContent = SEASON_LABELS[kind];
      this.envSeason.append(option);
    }

    this.envMode.addEventListener('click', (event) => {
      const button = (event.target as HTMLElement).closest('button');
      const mode = button?.dataset.env;
      if (mode !== 'live' && mode !== 'manual') return;
      this.env.mode = mode;
      this.renderEnv();
      this.emitEnvironment();
    });
    this.envWeather.addEventListener('change', () => this.emitEnvironment());
    this.envSeason.addEventListener('change', () => this.emitEnvironment());
    this.envHour.addEventListener('input', () => {
      this.env.hour = Number(this.envHour.value);
      this.envHourVal.textContent = `${this.env.hour} h`;
      this.emitEnvironment();
    });
    must('env-hour-now').addEventListener('click', () => {
      // One tap: the ride takes the hour the device shows right now.
      this.env.hour = Math.round(deviceHour(new Date())) % 24;
      this.renderEnv();
      this.emitEnvironment();
    });
    this.prerideErg.addEventListener('click', (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-erg]');
      const choice = button?.dataset.erg;
      if (choice !== 'on' && choice !== 'off') return;
      this.handlers.onWorkoutErg(choice === 'on');
    });
    must('preride-close').addEventListener('click', () => this.closePreride());
    this.prerideStart.addEventListener('click', () => {
      if (this.prerideResume) {
        this.closePreride();
        this.handlers.onResumeStart();
        return;
      }
      const pick = this.pick;
      if (!pick) return;
      this.closePreride();
      this.handlers.onStart(
        { lon: pick.lon, lat: pick.lat },
        Number(this.slRadius.value),
        this.chkSense.checked,
      );
    });
    for (const kind of ['trainer', 'hr', 'cadence'] as const) {
      this.sensors[kind].button.addEventListener('click', () => this.handlers.onSensor(kind));
    }
    this.setBluetoothAvailable(hasWebBluetooth());
    this.renderEnv();
  }

  /** The window opened by « Démarrer la balade », before anything loads. */
  openPreride(): void {
    if (!this.pick) return;
    this.prerideResume = false;
    this.prerideTitle.textContent = 'Avant de partir';
    this.prerideStart.textContent = 'Démarrer la balade';
    this.preridePlace.textContent = this.destination
      ? `Départ : ${this.pick.label} · Destination : ${this.destination.label}`
      : `Départ : ${this.pick.label}`;
    this.preride.classList.remove('hidden');
    this.renderEnv();
    // The live weather is asked again: the place may have changed since the
    // last time the window was open.
    this.emitEnvironment();
  }

  /**
   * The same window when « Reprendre la balade » is tapped: the sensors are
   * connected again first, then the saved ride starts where it stopped.
   */
  openResumePreride(text: string): void {
    this.prerideResume = true;
    this.prerideTitle.textContent = 'Reprendre la balade';
    this.prerideStart.textContent = 'Reprendre la balade';
    this.preridePlace.textContent = text;
    this.preride.classList.remove('hidden');
    this.renderEnv();
    this.emitEnvironment();
  }

  closePreride(): void {
    this.preride.classList.add('hidden');
    this.prerideResume = false;
    this.prerideTitle.textContent = 'Avant de partir';
    this.prerideStart.textContent = 'Démarrer la balade';
  }

  setEnvironment(env: EnvChoice): void {
    this.env = { ...env };
    this.renderEnv();
  }

  setEnvironmentNow(text: string, weather: WeatherKind): void {
    this.envNow.textContent = text;
    this.envIcon.textContent = WEATHER_ICONS[weather];
    this.envIcon.title = WEATHER_LABELS[weather];
  }

  /** Web Bluetooth absent (WebView d'une application Android) : message et boutons coupés. */
  setBluetoothAvailable(available: boolean): void {
    this.bluetoothAvailable = available;
    this.sensorsNote.classList.toggle('hidden', available);
    for (const kind of ['trainer', 'hr', 'cadence'] as const) {
      this.sensors[kind].button.disabled = !available;
      for (const panel of this.settingsPanels) {
        panel.sensors[kind].button.disabled = !available;
      }
    }
  }

  setSensorState(kind: SensorKind, state: 'off' | 'busy' | 'on', label: string): void {
    this.paintSensorRow(this.sensors[kind], state, label);
    // The same three sensors sit in the ride's ⚙ panel and in Paramètres.
    for (const panel of this.settingsPanels) {
      this.paintSensorRow(panel.sensors[kind], state, label);
    }
  }

  private paintSensorRow(
    row: { state: HTMLElement; button: HTMLButtonElement },
    state: 'off' | 'busy' | 'on',
    label: string,
  ): void {
    row.state.textContent = label;
    row.state.classList.toggle('on', state === 'on');
    row.button.textContent =
      state === 'on' ? 'Déconnecter' : state === 'busy' ? 'Connexion…' : 'Connecter';
    row.button.disabled = state === 'busy' || !this.bluetoothAvailable;
  }

  /** Heart rate of the connected belt; null hides the figure again. */
  setHeartRate(bpm: number | null): void {
    const shown = bpm !== null && bpm > 0 ? Math.round(bpm) : null;
    this.statHr.classList.toggle('hidden', shown === null);
    if (shown !== null && shown !== this.lastHr) this.stHr.textContent = String(shown);
    this.lastHr = shown;
  }

  private readEnv(): EnvChoice {
    return {
      mode: this.env.mode,
      weather: this.envWeather.value as WeatherKind,
      season: this.envSeason.value as SeasonKind,
      hour: Number(this.envHour.value),
    };
  }

  private emitEnvironment(): void {
    this.handlers.onEnvironment(this.readEnv());
  }

  private renderEnv(): void {
    this.envMode.querySelectorAll('button').forEach((button) => {
      button.classList.toggle('on', button.dataset.env === this.env.mode);
    });
    this.envManual.classList.toggle('hidden', this.env.mode !== 'manual');
    this.envWeather.value = this.env.weather;
    this.envSeason.value = this.env.season;
    this.envHour.value = String(Math.round(this.env.hour));
    this.envHourVal.textContent = `${Math.round(this.env.hour)} h`;
  }

  // ---------------------------------------------------------------- réglages

  private bindSettings(): void {
    const toggle = (show: boolean) => this.settings.classList.toggle('hidden', !show);
    must('btn-settings').addEventListener('click', () => {
      toggle(this.settings.classList.contains('hidden'));
    });
    must('settings-close').addEventListener('click', () => toggle(false));

    // Same controls on the ride's panel and on the start screen's tab.
    this.settingsPanels = [
      this.makeSettingsPanel(must('settings-body')),
      this.makeSettingsPanel(must('tab-settings-body')),
    ];

    must('btn-gpx').addEventListener('click', () => this.handlers.onExportGpx());
    must('btn-quit').addEventListener('click', () => this.handlers.onQuit());
  }

  private makeSettingsPanel(root: HTMLElement): SettingsPanel {
    root.innerHTML = SETTINGS_TEMPLATE;
    const field = <T extends Element>(name: string) =>
      root.querySelector(`[data-set="${name}"]`) as T;
    const label = (name: string) => root.querySelector(`[data-val="${name}"]`) as HTMLElement;

    const panel: SettingsPanel = {
      root,
      quality: field<HTMLElement>('quality'),
      camdist: field<HTMLInputElement>('camdist'),
      camheight: field<HTMLInputElement>('camheight'),
      campitch: field<HTMLInputElement>('campitch'),
      fov: field<HTMLInputElement>('fov'),
      camview: field<HTMLElement>('camview'),
      shadows: field<HTMLInputElement>('shadows'),
      fps: field<HTMLInputElement>('fps'),
      autoQuality: field<HTMLInputElement>('autoQuality'),
      satellite: field<HTMLInputElement>('satellite'),
      bocage: field<HTMLInputElement>('bocage'),
      voice: field<HTMLInputElement>('voice'),
      sensors: {
        trainer: {
          state: label('sensor-state-trainer'),
          button: field<HTMLButtonElement>('sensor-btn-trainer'),
        },
        hr: {
          state: label('sensor-state-hr'),
          button: field<HTMLButtonElement>('sensor-btn-hr'),
        },
        cadence: {
          state: label('sensor-state-cadence'),
          button: field<HTMLButtonElement>('sensor-btn-cadence'),
        },
      },
      values: {
        camdist: label('camdist'),
        camheight: label('camheight'),
        campitch: label('campitch'),
        fov: label('fov'),
        bocage: label('bocage'),
        trainer: label('trainer'),
      },
    };

    const cam = () => {
      const settings = {
        distance: Number(panel.camdist.value),
        height: Number(panel.camheight.value),
        pitch: Number(panel.campitch.value),
        fov: Number(panel.fov.value),
      };
      this.setCameraValues(settings);
      this.handlers.onCamera(settings);
    };
    for (const input of [panel.camdist, panel.camheight, panel.campitch, panel.fov]) {
      input.addEventListener('input', cam);
    }

    panel.camview.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest('button') as HTMLElement | null;
      const view = target?.dataset.view as CameraView | undefined;
      if (view !== 'chase' && view !== 'handlebar') return;
      this.setCameraView(view);
      this.handlers.onCameraView(view);
    });
    field<HTMLButtonElement>('recentre').addEventListener('click', () => {
      this.handlers.onRecentre();
    });

    panel.quality.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest('button');
      const id = target?.dataset.q as QualityPreset['id'] | undefined;
      if (!id) return;
      this.setQuality(id);
      this.handlers.onQuality(id);
    });

    panel.shadows.addEventListener('change', () => this.handlers.onShadows(panel.shadows.checked));
    panel.fps.addEventListener('change', () => this.handlers.onFps(panel.fps.checked));
    panel.autoQuality.addEventListener('change', () =>
      this.handlers.onAutoQuality(panel.autoQuality.checked),
    );
    panel.satellite.addEventListener('change', () => this.handlers.onSatellite(panel.satellite.checked));
    panel.bocage.addEventListener('change', () => this.handlers.onBocage(panel.bocage.checked));
    panel.voice.addEventListener('change', () => this.handlers.onVoice(panel.voice.checked));
    for (const kind of ['trainer', 'hr', 'cadence'] as const) {
      panel.sensors[kind].button.addEventListener('click', () => this.handlers.onSensor(kind));
    }
    return panel;
  }

  /** Show the view in use, in both settings panels and on the 🚲 button. */
  setCameraView(view: CameraView): void {
    this.cameraView = view;
    for (const panel of this.settingsPanels) {
      for (const button of Array.from(panel.camview.querySelectorAll('button'))) {
        button.classList.toggle('on', button.dataset.view === view);
      }
    }
    // La vue guidon regarde la route de près : le nom de la rue s'efface pour
    // ne pas barrer l'horizon.
    document.body.classList.toggle('bar-view', view === 'handlebar');
    this.btnView.title =
      view === 'handlebar' ? 'Vue guidon (revenir à la poursuite)' : 'Voir depuis le guidon';
    this.btnView.style.opacity = view === 'handlebar' ? '1' : '0.55';
  }

  /** Keep both panels showing the same camera numbers. */
  setCameraValues(settings: {
    distance: number;
    height: number;
    pitch: number;
    fov: number;
  }): void {
    for (const panel of this.settingsPanels) {
      panel.camdist.value = String(settings.distance);
      panel.camheight.value = String(settings.height);
      panel.campitch.value = String(settings.pitch);
      panel.fov.value = String(settings.fov);
      panel.values.camdist.textContent = `${settings.distance.toFixed(1).replace('.', ',')} m`;
      panel.values.camheight.textContent = `${settings.height.toFixed(1).replace('.', ',')} m`;
      panel.values.campitch.textContent = `${Math.round(settings.pitch)}°`;
      panel.values.fov.textContent = `${Math.round(settings.fov)}°`;
    }
  }

  setQuality(id: QualityPreset['id']): void {
    for (const panel of this.settingsPanels) {
      for (const button of Array.from(panel.quality.querySelectorAll('button'))) {
        button.classList.toggle('on', button.dataset.q === id);
      }
    }
  }

  setShadows(on: boolean): void {
    for (const panel of this.settingsPanels) panel.shadows.checked = on;
  }

  /** Compteur d'images : la case des deux panneaux et la case du HUD. */
  setFps(on: boolean): void {
    for (const panel of this.settingsPanels) panel.fps.checked = on;
    this.statFps.classList.toggle('hidden', !on);
  }

  setAutoQuality(on: boolean): void {
    for (const panel of this.settingsPanels) panel.autoQuality.checked = on;
  }

  /** Images par seconde affichées, avec la mention quand la qualité auto baisse. */
  updateFps(fps: number, autoLevel: number): void {
    const text = fps > 0 ? String(Math.round(fps)) : '—';
    if (this.stFps.textContent !== text) this.stFps.textContent = text;
    const note = autoLevel > 0 ? 'qualité auto' : '';
    if (this.stFpsNote.textContent !== note) this.stFpsNote.textContent = note;
  }

  /** Reflect the aerial photo switch on the decor. */
  setSatellite(on: boolean): void {
    for (const panel of this.settingsPanels) panel.satellite.checked = on;
  }

  /** Reflect the photo-hedge layer switch and its status line. */
  setBocage(on: boolean): void {
    for (const panel of this.settingsPanels) panel.bocage.checked = on;
  }

  setBocageStatus(text: string): void {
    for (const panel of this.settingsPanels) panel.values.bocage.textContent = text;
  }

  // ------------------------------------------------------ personnalisation

  /** Cycliste / Utilisateur: two panes under the same 3D preview. */
  private bindRiderTabs(): void {
    this.riderSubtabs.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest('button');
      const tab = target?.dataset.riderTab;
      if (!tab) return;
      for (const button of Array.from(this.riderSubtabs.children)) {
        button.classList.toggle('on', button === target);
      }
      this.riderCyclist.classList.toggle('hidden', tab !== 'cyclist');
      this.riderUser.classList.toggle('hidden', tab !== 'user');
      this.rdDressing.classList.toggle('hidden', tab !== 'dressing');
    });
  }

  private bindRiderForm(): void {
    const update = () => this.handlers.onRider(this.readRider());
    // The numbers are typed by hand and applied when the field is left (or
    // Enter pressed), never while a value is half entered.
    for (const input of [this.rdWeight, this.rdHeight, this.rdFtp, this.rdFcMax]) {
      input.addEventListener('change', update);
    }
    this.rdRimDepth.addEventListener('input', () => {
      this.rdRimDepthVal.textContent = this.rdRimDepth.value;
      update();
    });
    this.rdHairLength.addEventListener('input', () => {
      this.rdHairLengthVal.textContent = this.rdHairLength.value;
      update();
    });
    this.rdBeardLength.addEventListener('input', () => {
      this.rdBeardLengthVal.textContent = this.rdBeardLength.value;
      update();
    });
    this.rdGlasses.addEventListener('change', update);
    for (const input of [this.rdHairColour, this.rdBeardColour, this.rdGlassesColour]) {
      input.addEventListener('input', update);
    }
    for (const input of [
      this.rdJersey,
      this.rdShorts,
      this.rdSocks,
      this.rdShoes,
      this.rdFrame,
      this.rdRim,
    ]) {
      input.addEventListener('input', () => {
        update();
        // Le dressing montre les mêmes couleurs : il suit le curseur.
        this.paintDressing();
      });
    }

    // Chaussettes et chaussures : un clic dans le dressing ouvre leur couleur.
    const openColour = (input: HTMLInputElement) => {
      try {
        input.showPicker();
      } catch {
        // An older browser without showPicker opens it on a click.
        input.click();
      }
    };
    // The socks now take a picture: their click opens the file picker, and
    // their colour stays in the Cycliste tab.
    this.dressSocks.addEventListener('click', () => this.rdSocksFile.click());
    this.dressShoes.addEventListener('click', () => openColour(this.rdShoes));
    this.dressClear.addEventListener('click', () => this.handlers.onJerseyClear());
    this.backupExport.addEventListener('click', () => this.handlers.onBackupExport());
    this.backupImport.addEventListener('click', () => this.backupImportFile.click());
    this.backupImportFile.addEventListener('change', () => {
      const file = this.backupImportFile.files?.[0];
      this.backupImportFile.value = '';
      if (file) this.handlers.onBackupFile(file);
    });
    this.rdSocksFile.addEventListener('change', () => {
      const file = this.rdSocksFile.files?.[0];
      this.rdSocksFile.value = '';
      if (file) this.handlers.onSocksFile(file);
    });
    this.rdSocksClear.addEventListener('click', () => this.handlers.onSocksClear());
    must('rd-icu').addEventListener('click', () => this.handlers.onIcuAthlete());
    this.rdHelmetFile.addEventListener('change', () => {
      const file = this.rdHelmetFile.files?.[0];
      // Allow picking the same file again after a failed import.
      this.rdHelmetFile.value = '';
      if (file) this.handlers.onHelmetFile(file);
    });
    this.rdHelmetFlip.addEventListener('click', () => this.handlers.onHelmetFlip());
    this.rdHelmetClear.addEventListener('click', () => this.handlers.onHelmetClear());
    this.rdGlassesFile.addEventListener('change', () => {
      const file = this.rdGlassesFile.files?.[0];
      this.rdGlassesFile.value = '';
      if (file) this.handlers.onGlassesFile(file);
    });
    this.rdGlassesFlip.addEventListener('click', () => this.handlers.onGlassesFlip());
    this.rdGlassesClear.addEventListener('click', () => this.handlers.onGlassesClear());

    this.rdJerseyFront.addEventListener('change', () => {
      const file = this.rdJerseyFront.files?.[0];
      this.rdJerseyFront.value = '';
      if (file) this.handlers.onJerseyFile('front', file);
    });
    this.rdJerseyBack.addEventListener('change', () => {
      const file = this.rdJerseyBack.files?.[0];
      this.rdJerseyBack.value = '';
      if (file) this.handlers.onJerseyFile('back', file);
    });
    this.rdJerseyCut.addEventListener('change', () =>
      this.handlers.onJerseyOptions(this.rdJerseyCut.checked),
    );
    this.rdJerseyZoom.addEventListener('input', () => this.applyJerseyAdjust());
    this.rdJerseyShift.addEventListener('input', () => this.applyJerseyAdjust());
    this.bindJerseyBoard();
    this.rdJerseyPattern.addEventListener('click', () => this.handlers.onJerseyPattern());
    this.rdJerseyClear.addEventListener('click', () => this.handlers.onJerseyClear());
    this.paintZones(Number(this.rdFcMax.value));
  }

  /** The five zones, as cutting the max heart rate into 50 → 100 % bands. */
  private paintZones(fcMax: number): void {
    this.rdZones.replaceChildren();
    for (const zone of hrZones(fcMax)) {
      const item = document.createElement('li');
      item.textContent = `${zone.name} · ${zone.low}–${zone.high} bpm`;
      this.rdZones.append(item);
    }
  }

  readRider(): RiderProfile {
    /** A typed number, or the last one applied when the field is empty. */
    const typed = (input: HTMLInputElement, fallback: number): number => {
      const raw = input.value.trim().replace(',', '.');
      const value = raw === '' ? Number.NaN : Number(raw);
      return Number.isFinite(value) ? value : fallback;
    };
    return {
      weightKg: typed(this.rdWeight, this.riderNumbers.weightKg),
      heightCm: typed(this.rdHeight, this.riderNumbers.heightCm),
      ftpW: typed(this.rdFtp, this.riderNumbers.ftpW),
      fcMax: typed(this.rdFcMax, this.riderNumbers.fcMax),
      jersey: this.rdJersey.value,
      shorts: this.rdShorts.value,
      socks: this.rdSocks.value,
      shoes: this.rdShoes.value,
      frame: this.rdFrame.value,
      rim: this.rdRim.value,
      hairLength: Number(this.rdHairLength.value),
      hairColour: this.rdHairColour.value,
      beardLength: Number(this.rdBeardLength.value),
      beardColour: this.rdBeardColour.value,
      glasses: this.rdGlasses.checked,
      glassesColour: this.rdGlassesColour.value,
      wheelSize: this.wheelSize,
      rimDepthMm: Number(this.rdRimDepth.value),
    };
  }

  /** Fill the form from a (normalised, saved) profile. */
  setRider(profile: RiderProfile): void {
    this.riderNumbers = {
      weightKg: profile.weightKg,
      heightCm: profile.heightCm,
      ftpW: profile.ftpW,
      fcMax: profile.fcMax,
    };
    this.rdWeight.value = String(profile.weightKg);
    this.rdHeight.value = String(profile.heightCm);
    this.rdFtp.value = String(profile.ftpW);
    this.rdFcMax.value = String(profile.fcMax);
    this.wheelSize = profile.wheelSize;
    this.rdJersey.value = profile.jersey;
    this.rdShorts.value = profile.shorts;
    this.rdSocks.value = profile.socks;
    this.rdShoes.value = profile.shoes;
    this.rdFrame.value = profile.frame;
    this.rdRim.value = profile.rim;
    this.rdRimDepth.value = String(profile.rimDepthMm);
    this.rdRimDepthVal.textContent = String(profile.rimDepthMm);
    this.rdHairLength.value = String(profile.hairLength);
    this.rdHairLengthVal.textContent = String(profile.hairLength);
    this.rdHairColour.value = profile.hairColour;
    this.rdBeardLength.value = String(profile.beardLength);
    this.rdBeardLengthVal.textContent = String(profile.beardLength);
    this.rdBeardColour.value = profile.beardColour;
    this.rdGlasses.checked = profile.glasses;
    this.rdGlassesColour.value = profile.glassesColour;
    this.paintZones(profile.fcMax);
    this.paintDressing();
  }

  setAthleteStatus(text: string): void {
    this.rdIcuNote.textContent = text;
  }

  /** Helmet import: a status line, and the two buttons once a model is worn. */
  setHelmet(text: string, imported: boolean): void {
    this.rdHelmetNote.textContent = text;
    this.rdHelmetFlip.classList.toggle('hidden', !imported);
    this.rdHelmetClear.classList.toggle('hidden', !imported);
  }

  /**
   * Glasses import: a status line, and the two buttons once a pair is worn.
   * A photo is already the right way round, so it takes no flip button.
   */
  setGlasses(text: string, imported: boolean, flip = imported): void {
    this.rdGlassesNote.textContent = text;
    this.rdGlassesFlip.classList.toggle('hidden', !flip);
    this.rdGlassesClear.classList.toggle('hidden', !imported);
  }

  /** Jersey import: which sides are worn, and the framing of the cut-out. */
  setJersey(record: JerseyRecord | null): void {
    this.jerseyRecord = record;
    const front = Boolean(record?.front);
    const back = Boolean(record?.back);
    this.rdJerseyClear.classList.toggle('hidden', !front && !back);
    this.rdJerseyBoardBox.classList.toggle('hidden', !front && !back);
    const sides = [front ? 'avant' : '', back ? 'dos' : ''].filter((side) => side !== '');
    this.rdJerseyNote.textContent = sides.length
      ? `Maillot téléchargé : ${sides.join(' + ')}.`
      : 'Aucun maillot téléchargé : la couleur du maillot est utilisée.';
    if (!record) return;
    this.rdJerseyCut.checked = record.cutBackground;
    // The board stays on a side that has a picture.
    if (this.jerseySide === 'front' && !front) this.jerseySide = 'back';
    if (this.jerseySide === 'back' && !back) this.jerseySide = 'front';
    for (const button of Array.from(
      this.rdJerseyBoardBox.querySelectorAll<HTMLButtonElement>('[data-jersey-side]'),
    )) {
      const side = button.dataset.jerseySide === 'back' ? 'back' : 'front';
      button.classList.toggle('hidden', side === 'front' ? !front : !back);
      button.classList.toggle('on', side === this.jerseySide);
    }
    // A texture painted from a slightly older record can land while the hand
    // still moves on the board: the framing on screen must not jump back.
    if (Date.now() - this.jerseyTouch > 400) {
      this.jerseyShiftX = record.shiftX;
      const zoom = Math.round(record.zoom * 100);
      const shift = Math.round(record.shift * 100);
      this.rdJerseyZoom.value = String(zoom);
      this.rdJerseyZoomVal.textContent = String(zoom);
      this.rdJerseyShift.value = String(shift);
      this.rdJerseyShiftVal.textContent = String(shift);
    }
    this.redrawJerseyBoard();
  }

  /** The dressing: what hangs in it, and which jersey is worn. */
  setWardrobe(items: WardrobeView[], activeId: string | null, sockThumb: string | null = null): void {
    this.wardrobe = items;
    this.wardrobeActive = activeId;
    this.sockThumb = sockThumb;
    this.rdSocksClear.classList.toggle('hidden', sockThumb === null);
    this.rdSocksNote.textContent = sockThumb
      ? 'Chaussettes téléchargées : l’image est posée sur les chaussettes du cycliste.'
      : 'L’image est détourée et posée sur les chaussettes ; sans image, c’est la couleur choisie qui compte.';
    this.paintDressing();
    this.dressClear.classList.toggle('hidden', activeId === null);
    if (items.length === 0) {
      this.dressNote.textContent =
        'Aucun maillot téléchargé : le maillot prend la couleur choisie. Télécharge une image dans l\'onglet Cycliste pour la voir sur un cintre.';
      return;
    }
    this.dressNote.textContent =
      items.length > 1
        ? `${items.length} maillots dans le dressing : touche un cintre pour l'enfiler.`
        : 'Un maillot dans le dressing : touche son cintre pour l\'enfiler.';
  }

  private paintDressing(): void {
    this.dressRail.replaceChildren(this.plainHanger());
    for (const item of this.wardrobe) this.dressRail.append(this.jerseyHanger(item));
    // A new jersey hangs at the far end of the rail: bring it into view, but
    // only when the worn one changes, so a colour change never yanks the rail.
    if (this.wardrobeActive !== this.paintedActive) {
      this.paintedActive = this.wardrobeActive;
      const active = this.dressRail.querySelector<HTMLElement>('.hanger.on');
      if (active) this.dressRail.scrollLeft = Math.max(0, active.offsetLeft - 8);
    }
    if (this.sockThumb) {
      this.dressSocksArt.innerHTML = `<img src="${this.sockThumb}" alt="Chaussettes téléchargées" />`;
    } else {
      this.dressSocksArt.innerHTML = socksSvg(this.rdSocks.value);
    }
    this.dressShoesArt.innerHTML = shoeSvg(this.rdShoes.value);
  }

  /** The jersey colour, always on the rail: wearing it takes the pictures off. */
  private plainHanger(): HTMLElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `hanger plain${this.wardrobeActive === null ? ' on' : ''}`;
    button.title = 'Maillot uni, dans la couleur choisie';
    button.innerHTML = `${HANGER_SVG}<span class="cloth">${jerseySvg(this.rdJersey.value)}</span>`;
    button.addEventListener('click', () => this.handlers.onJerseyPick(null));
    return button;
  }

  private jerseyHanger(item: WardrobeView): HTMLElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `hanger${item.id === this.wardrobeActive ? ' on' : ''}`;
    button.title = item.id === this.wardrobeActive ? `${item.name} (porté)` : item.name;
    const cloth = document.createElement('span');
    cloth.className = 'cloth';
    if (item.thumb) {
      const image = document.createElement('img');
      image.src = item.thumb;
      image.alt = item.name;
      cloth.append(image);
    } else {
      cloth.innerHTML = jerseySvg(this.rdJersey.value);
    }
    button.innerHTML = HANGER_SVG;
    button.append(cloth);
    button.addEventListener('click', () => this.handlers.onJerseyPick(item.id));
    return button;
  }

  private applyJerseyAdjust(): void {
    const zoom = Number(this.rdJerseyZoom.value) / 100;
    const shift = Number(this.rdJerseyShift.value) / 100;
    this.rdJerseyZoomVal.textContent = this.rdJerseyZoom.value;
    this.rdJerseyShiftVal.textContent = this.rdJerseyShift.value;
    this.jerseyTouch = Date.now();
    this.handlers.onJerseyAdjust(zoom, shift, this.jerseyShiftX);
    this.redrawJerseyBoard();
  }

  /**
   * The pattern board: one finger drags the picture over the pattern, two
   * fingers change its size. Both write the same framing the sliders hold, so
   * the cyclist of the preview wears it as it changes.
   */
  private bindJerseyBoard(): void {
    const board = this.rdJerseyBoard;
    const limit = (value: number): number =>
      Math.min(SHIFT_LIMIT, Math.max(-SHIFT_LIMIT, value));
    const spread = (): number => {
      const points = [...this.boardPointers.values()];
      if (points.length < 2) return 0;
      return Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
    };

    board.addEventListener('pointerdown', (event) => {
      if (!this.jerseyRecord) return;
      event.preventDefault();
      try {
        board.setPointerCapture(event.pointerId);
      } catch {
        // A pointer the browser no longer tracks still drags: the map holds it.
      }
      this.boardPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.boardPointers.size === 2) {
        this.boardSpread = spread();
        this.boardZoomStart = Number(this.rdJerseyZoom.value) / 100;
      }
    });

    board.addEventListener('pointermove', (event) => {
      const previous = this.boardPointers.get(event.pointerId);
      if (!previous || !this.jerseyRecord) return;
      event.preventDefault();
      this.boardPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

      if (this.boardPointers.size >= 2) {
        const open = spread();
        if (this.boardSpread > 0 && open > 0) {
          const zoom = Math.min(4, Math.max(0.6, this.boardZoomStart * (open / this.boardSpread)));
          this.rdJerseyZoom.value = String(Math.round(zoom * 100));
          this.applyJerseyAdjust();
        }
        return;
      }

      const rect = board.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      this.jerseyShiftX = limit(this.jerseyShiftX + (event.clientX - previous.x) / rect.width);
      const shift = limit(
        Number(this.rdJerseyShift.value) / 100 + (event.clientY - previous.y) / rect.height,
      );
      this.rdJerseyShift.value = String(Math.round(shift * 100));
      this.applyJerseyAdjust();
    });

    const release = (event: PointerEvent): void => {
      this.boardPointers.delete(event.pointerId);
      if (this.boardPointers.size < 2) this.boardSpread = 0;
    };
    board.addEventListener('pointerup', release);
    board.addEventListener('pointercancel', release);
    board.addEventListener('lostpointercapture', release);

    // Devant / Dos: the same framing paints both pictures.
    this.rdJerseyBoardBox.addEventListener('click', (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
        '[data-jersey-side]',
      );
      if (!button || button.classList.contains('hidden')) return;
      this.jerseySide = button.dataset.jerseySide === 'back' ? 'back' : 'front';
      for (const other of Array.from(
        this.rdJerseyBoardBox.querySelectorAll<HTMLButtonElement>('[data-jersey-side]'),
      )) {
        other.classList.toggle('on', other === button);
      }
      this.redrawJerseyBoard();
    });
  }

  /** Paint the board with the framing now on screen. */
  private redrawJerseyBoard(): void {
    const record = this.jerseyRecord;
    if (!record) return;
    const paint = ++this.boardPaint;
    const framed: JerseyRecord = {
      ...record,
      zoom: Number(this.rdJerseyZoom.value) / 100 || 1,
      shift: Number(this.rdJerseyShift.value) / 100,
      shiftX: this.jerseyShiftX,
    };
    void paintJerseyBoard(
      this.rdJerseyBoard,
      framed,
      this.jerseySide,
      this.rdJersey.value,
      () => paint === this.boardPaint,
    ).catch(() => {
      // An unreadable picture is already reported by the import toast.
    });
  }

  /** Remaining distance to the destination beside the road name; null hides it. */
  setGuideRemaining(metres: number | null): void {
    const text =
      metres === null
        ? ''
        : metres < 1000
          ? `${Math.max(0, Math.round(metres))} m`
          : `${(metres / 1000).toFixed(1).replace('.', ',')} km`;
    if (text === this.guideDistText) return;
    this.guideDistText = text;
    this.guideDist.textContent = text ? `🏁 ${text}` : '';
    this.guideDist.classList.toggle('hidden', !text);
  }

  /** Summary of the imported GPX track, or the default hint when none is loaded. */
  setRouteInfo(text: string | null): void {
    this.gpxRoute.textContent =
      text ?? 'Aucun parcours chargé : chaque carrefour te propose ses directions.';
    this.gpxRoute.classList.toggle('loaded', text !== null);
    must('btn-route-clear').classList.toggle('hidden', text === null);
  }

  /** Les parcours GPX téléchargés, gardés sur l'appareil : un toucher les charge. */
  setSavedRoutes(routes: Array<{ name: string; detail: string }>): void {
    this.routeSavedList.replaceChildren();
    if (routes.length === 0) {
      this.routeSavedNote.textContent =
        `Aucun GPX téléchargé : ajoute un fichier .gpx ci-dessus. Les ${MAX_SAVED_TRACKS} derniers restent dans cette liste ; un GPX avec altitudes garde ses pentes pour les balades suivantes.`;
      return;
    }
    this.routeSavedNote.textContent =
      `Touche un parcours pour le charger. ${routes.length} enregistré${routes.length > 1 ? 's' : ''} sur ${MAX_SAVED_TRACKS} au maximum ; un GPX sans altitude reste dans la liste mais n'impose pas de pentes.`;
    routes.forEach((route, index) => {
      const row = document.createElement('div');
      row.className = 'route-row';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'route-item';
      button.dataset.saved = String(index);
      button.textContent = `${route.name} — ${route.detail}`;
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'route-rename';
      rename.dataset.rename = String(index);
      rename.dataset.name = route.name;
      rename.title = 'Renommer ce parcours';
      rename.setAttribute('aria-label', `Renommer ${route.name}`);
      rename.textContent = '✎';
      row.append(button, rename);
      this.routeSavedList.append(row);
    });
  }

  /** GPX altitudes state and the forget button, both in the home settings. */
  setGpxAltInfo(text: string | null, canForget = text !== null): void {
    const info = must('gpx-saved');
    info.textContent = text ?? '';
    info.classList.toggle('hidden', text === null);
    must('btn-gpx-alt-clear').classList.toggle('hidden', !canForget);
  }

  setVoiceEnabled(on: boolean): void {
    this.voiceOn = on;
    this.btnVoice.style.opacity = on ? '1' : '0.45';
    this.btnVoice.title = on ? 'Consignes vocales activées' : 'Consignes vocales désactivées';
    for (const panel of this.settingsPanels) panel.voice.checked = on;
  }

  private bindChrome(): void {
    must('btn-fullscreen').addEventListener('click', () => this.handlers.onFullscreen());
    this.btnVoice.addEventListener('click', () => this.handlers.onVoice(!this.voiceOn));
    this.btnView.addEventListener('click', () => {
      const view: CameraView = this.cameraView === 'chase' ? 'handlebar' : 'chase';
      this.setCameraView(view);
      this.handlers.onCameraView(view);
    });
    must('map-collapse').addEventListener('click', () => {
      const collapsed = this.mapPanel.classList.toggle('collapsed');
      must('map-collapse').textContent = collapsed ? '🗺' : '▸';
      this.handlers.onMapToggle(collapsed);
    });
    must('btn-map-toggle').addEventListener('click', () => {
      const collapsed = this.mapPanel.classList.toggle('collapsed');
      must('map-collapse').textContent = collapsed ? '🗺' : '▸';
      this.handlers.onMapToggle(collapsed);
    });

    const updateOrientation = () => {
      const portrait = window.innerHeight > window.innerWidth;
      this.rotateHint.classList.toggle('hidden', !portrait);
    };
    window.addEventListener('resize', updateOrientation);
    updateOrientation();
  }

  setRegionLoading(message: string | null): void {
    this.regionLoading.classList.toggle('hidden', message === null);
    if (message) this.regionLoadingText.textContent = message;
    else this.setRegionProgress(null);
  }

  toast(message: string, ms = 3200): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.add('show');
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.remove('show'), ms);
  }

  get invertedSense(): boolean {
    return this.chkSense.checked;
  }
}

export function sideOf(option: DirectionOption): ChoiceSide {
  if (Math.abs(option.delta) < 30) return 'straight';
  if (Math.abs(option.delta) > 150) return 'uturn';
  return option.delta < 0 ? 'left' : 'right';
}

export function formatDuration(seconds: number): string {
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}
