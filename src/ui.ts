// All DOM wiring: start screen, HUD stats, simulation bar, junction choice,
// settings panel. The engine talks to the UI only through this class.

import { QualityPreset } from './config';
import { DirectionOption } from './graph';
import { Telemetry } from './physics';
import { PlaceHit } from './osm';
import { CameraSettings } from './scene3d';
import {
  eventDuration,
  eventTitle,
  formatIcuDuration,
  IcuDay,
  IcuEvent,
  plainDescription,
} from './intervals';
import { buildWorkout, formatStepDuration, formatStepPower } from './workout';

export type ChoiceSide = 'left' | 'straight' | 'right' | 'uturn';

/** What the HUD panel shows of the structured session being ridden. */
export interface WorkoutView {
  name: string;
  /** Block being ridden, 1-based. */
  index: number;
  total: number;
  target: string;
  remaining: number;
  next: string;
  progress: number;
}

export interface UiHandlers {
  onStart(center: { lon: number; lat: number }, radius: number, inverted: boolean): void;
  onSearch(query: string): void;
  onPickPlace(hit: PlaceHit): void;
  onGeolocate(): void;
  onDefaultPlace(): void;
  onPlayToggle(): void;
  onStop(): void;
  onPowerDelta(delta: number): void;
  onPower(value: number): void;
  onTargetSpeed(value: number): void;
  onTargetMode(on: boolean): void;
  onGradeOverride(value: number): void;
  onChoose(index: number): void;
  onTurn(side: 'left' | 'straight' | 'right'): void;
  onCamera(settings: Partial<CameraSettings>): void;
  onQuality(id: QualityPreset['id']): void;
  onShadows(on: boolean): void;
  onBocage(on: boolean): void;
  onExportGpx(): void;
  onRouteFile(file: File): void;
  onClearRoute(): void;
  onFullscreen(): void;
  onTrainer(): void;
  onVoice(): void;
  onQuit(): void;
  onMapToggle(collapsed: boolean): void;
  onTab(tab: 'ride' | 'link'): void;
  onIcuConnect(key: string): void;
  onIcuForget(): void;
  onIcuWeek(delta: number): void;
  onIcuToday(): void;
  onIcuLoad(event: IcuEvent): void;
  onWorkoutStop(): void;
}

function must<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Élément #${id} manquant dans index.html`);
  return el as T;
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
  private hud = must('hud');
  private bootStatus = must('boot-status');
  private bootBar = must('boot-bar');
  private bootFill = must('boot-fill');
  private bootPercent = must('boot-percent');
  private pickInfo = must('pick-info');
  private btnStart = must<HTMLButtonElement>('btn-start');
  private searchInput = must<HTMLInputElement>('search-input');
  private searchResults = must('search-results');
  private slRadius = must<HTMLInputElement>('sl-radius');
  private valRadius = must('val-radius');
  private chkSense = must<HTMLInputElement>('chk-sense');

  private stSpeed = must('st-speed');
  private stPower = must('st-power');
  private stCadence = must('st-cadence');
  private stGrade = must('st-grade');
  private stAlt = must('st-alt');
  private stDist = must('st-dist');
  private stTime = must('st-time');
  private stGain = must('st-gain');
  private roadName = must('road-name');

  private simPlay = must<HTMLButtonElement>('sim-play');
  private simPower = must('sim-power');
  private simMode = must('sim-mode');
  private slPower = must<HTMLInputElement>('sl-power');
  private valPower = must('val-power');
  private slSpeed = must<HTMLInputElement>('sl-speed');
  private valSpeed = must('val-speed');
  private chkTarget = must<HTMLInputElement>('chk-target');
  private slGrade = must<HTMLInputElement>('sl-grade');
  private valGrade = must('val-grade');
  private turnLeft = must<HTMLButtonElement>('turn-left');
  private turnStraight = must<HTMLButtonElement>('turn-straight');
  private turnRight = must<HTMLButtonElement>('turn-right');

  private sim = must('sim');
  private simMore = must<HTMLButtonElement>('sim-more');
  private workoutPanel = must('workout');
  private wkName = must('wk-name');
  private wkPos = must('wk-pos');
  private wkTarget = must('wk-target');
  private wkFill = must('wk-fill');
  private wkTime = must('wk-time');
  private wkNext = must('wk-next');
  private turnCountdown = must('turn-countdown');
  private choiceDefault = 'tout droit';
  private choiceSeconds = 0;

  private tabs = must('picker-tabs');
  private tabRide = must('tab-ride');
  private tabLink = must('tab-link');
  private icuKey = must<HTMLInputElement>('icu-key');
  private icuStatus = must('icu-status');
  private icuForget = must<HTMLButtonElement>('icu-forget');
  private icuWeekLabel = must('icu-week-label');
  private icuWeek = must('icu-week');
  private icuDetail = must('icu-detail');
  /** Events of the displayed week, in the order of their rows. */
  private icuRows: Array<{ event: IcuEvent; label: string }> = [];

  private settings = must('settings');
  private slCamDist = must<HTMLInputElement>('sl-camdist');
  private slCamHeight = must<HTMLInputElement>('sl-camheight');
  private slCamPitch = must<HTMLInputElement>('sl-campitch');
  private slFov = must<HTMLInputElement>('sl-fov');
  private valCamDist = must('val-camdist');
  private valCamHeight = must('val-camheight');
  private valCamPitch = must('val-campitch');
  private valFov = must('val-fov');
  private chkShadows = must<HTMLInputElement>('chk-shadows');
  private chkBocage = must<HTMLInputElement>('chk-bocage');
  private bocageStatus = must('bocage-status');
  private qualitySeg = must('quality-seg');
  private trainerStatus = must('trainer-status');

  private toastEl = must('toast');
  private toastTimer: number | null = null;
  private gpxRoute = must('gpx-route');
  private regionLoading = must('region-loading');
  private regionLoadingText = must('region-loading-text');
  private regionBar = must('region-bar');
  private regionFill = must('region-fill');
  private rotateHint = must('rotate-hint');
  private voiceButton = must<HTMLButtonElement>('btn-voice');
  private mapPanel = must('map-panel');
  private btnVoice = this.voiceButton;

  constructor(private handlers: UiHandlers) {
    this.bindStartScreen();
    this.bindSimBar();
    this.bindSettings();
    this.bindConnections();
    this.bindChrome();
    this.setTurns(false, null);
  }

  // ------------------------------------------------------------------ picker

  private bindStartScreen(): void {
    this.btnStart.addEventListener('click', () => {
      if (!this.pick) return;
      this.handlers.onStart(
        { lon: this.pick.lon, lat: this.pick.lat },
        Number(this.slRadius.value),
        this.chkSense.checked,
      );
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
    must('btn-route-clear').addEventListener('click', () => this.handlers.onClearRoute());

    const updateRadius = () => {
      const metres = Number(this.slRadius.value);
      this.valRadius.textContent = `${(metres / 1000).toFixed(1).replace('.', ',')} km`;
    };
    this.slRadius.addEventListener('input', updateRadius);
    updateRadius();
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
    this.btnStart.disabled = message !== null || !this.pick;
    this.bootStatus.textContent = message ?? '';
    if (message === null) this.setStartProgress(null);
  }

  /**
   * Download state of the start-screen load: a 0..1 fraction, `'unknown'`
   * while the server sends no length, or null to hide the bar.
   */
  setStartProgress(value: number | 'unknown' | null): void {
    this.paintBar(this.bootBar, this.bootFill, value);
    this.bootPercent.textContent =
      typeof value === 'number' ? `${Math.round(Math.max(0, Math.min(1, value)) * 100)} %` : '';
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

  showHud(visible: boolean): void {
    this.hud.classList.toggle('hidden', !visible);
  }

  // --------------------------------------------------------------------- sim

  private bindSimBar(): void {
    this.simPlay.addEventListener('click', () => this.handlers.onPlayToggle());
    must('sim-stop').addEventListener('click', () => this.handlers.onStop());
    must('sim-faster').addEventListener('click', () => this.handlers.onPowerDelta(15));
    must('sim-slower').addEventListener('click', () => this.handlers.onPowerDelta(-15));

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
    must('wk-stop').addEventListener('click', () => this.handlers.onWorkoutStop());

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

  setTargetMode(on: boolean): void {
    this.chkTarget.checked = on;
    this.simMode.textContent = on ? 'vitesse imposée' : 'puissance libre';
  }

  setTrainerStatus(text: string): void {
    this.trainerStatus.textContent = text;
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
  }

  paintWorkout(view: WorkoutView): void {
    this.wkName.textContent = view.name;
    this.wkPos.textContent = `Bloc ${view.index}/${view.total}`;
    this.wkTarget.textContent = view.target;
    this.wkTime.textContent = formatDuration(view.remaining);
    this.wkNext.textContent = view.next;
    const progress = Math.max(0, Math.min(1, view.progress));
    this.wkFill.style.width = `${Math.round(progress * 100)}%`;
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
      const tab = target?.dataset.tab as 'ride' | 'link' | undefined;
      if (!tab) return;
      for (const button of Array.from(this.tabs.children)) {
        button.classList.toggle('on', button === target);
      }
      this.tabRide.classList.toggle('hidden', tab !== 'ride');
      this.tabLink.classList.toggle('hidden', tab !== 'link');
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
        power.textContent = formatStepPower(step);
        item.append(time, power);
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
  }

  // ---------------------------------------------------------------- réglages

  private bindSettings(): void {
    const toggle = (show: boolean) => this.settings.classList.toggle('hidden', !show);
    must('btn-settings').addEventListener('click', () => {
      toggle(this.settings.classList.contains('hidden'));
    });
    must('settings-close').addEventListener('click', () => toggle(false));

    const cam = () => {
      const distance = Number(this.slCamDist.value);
      const height = Number(this.slCamHeight.value);
      const pitch = Number(this.slCamPitch.value);
      const fov = Number(this.slFov.value);
      this.valCamDist.textContent = `${distance.toFixed(1).replace('.', ',')} m`;
      this.valCamHeight.textContent = `${height.toFixed(1).replace('.', ',')} m`;
      this.valCamPitch.textContent = `${Math.round(pitch)}°`;
      this.valFov.textContent = `${Math.round(fov)}°`;
      this.handlers.onCamera({ distance, height, pitch, fov });
    };
    for (const input of [this.slCamDist, this.slCamHeight, this.slCamPitch, this.slFov]) {
      input.addEventListener('input', cam);
    }

    this.qualitySeg.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const id = target.dataset.q as QualityPreset['id'] | undefined;
      if (!id) return;
      for (const button of Array.from(this.qualitySeg.children)) {
        button.classList.toggle('on', button === target);
      }
      this.handlers.onQuality(id);
    });

    this.chkShadows.addEventListener('change', () => this.handlers.onShadows(this.chkShadows.checked));
    this.chkBocage.addEventListener('change', () => this.handlers.onBocage(this.chkBocage.checked));
    must('btn-gpx').addEventListener('click', () => this.handlers.onExportGpx());
    must('btn-trainer').addEventListener('click', () => this.handlers.onTrainer());
    must('btn-quit').addEventListener('click', () => this.handlers.onQuit());
  }

  /** Reflect the photo-hedge layer switch and its status line. */
  setBocage(on: boolean): void {
    this.chkBocage.checked = on;
  }

  setBocageStatus(text: string): void {
    this.bocageStatus.textContent = text;
  }

  /** Summary of the imported GPX track, or the default hint when none is loaded. */
  setRouteInfo(text: string | null): void {
    this.gpxRoute.textContent =
      text ?? 'Aucun parcours chargé : chaque carrefour te propose ses directions.';
    this.gpxRoute.classList.toggle('loaded', text !== null);
    must('btn-route-clear').classList.toggle('hidden', text === null);
  }

  setVoiceEnabled(on: boolean): void {
    this.btnVoice.style.opacity = on ? '1' : '0.45';
    this.btnVoice.title = on ? 'Consignes vocales activées' : 'Consignes vocales désactivées';
  }

  private bindChrome(): void {
    must('btn-fullscreen').addEventListener('click', () => this.handlers.onFullscreen());
    this.btnVoice.addEventListener('click', () => this.handlers.onVoice());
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
