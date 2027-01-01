// Summary charts: the altitude profile coloured by slope, the speed, power,
// cadence and heart-rate curves, and the time spent in each zone. A finger
// or the mouse moves one cursor across every chart, with the figures of the
// point under it.

import { gradeColor } from './climb';
import type { TrackPoint } from './gpx';
import type { RiderProfile } from './rider';
import {
  buildRideChart,
  rideZoneTimes,
  type RideChartData,
  type RideChartSample,
  type ZoneTime,
} from './ridechart';

const VIEW_W = 1000;
/** Most points drawn per curve: a long ride stays light on a phone. */
const MAX_RENDER_POINTS = 420;

interface ChartHandle {
  line: HTMLElement;
  dot: HTMLElement;
  colour: (sample: RideChartSample) => string;
  yOf: (sample: RideChartSample) => number | null;
  height: number;
}

function fr(value: number, digits = 1): string {
  return Number.isFinite(value) ? value.toFixed(digits).replace('.', ',') : '0';
}

function clock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function sampleIndexes(count: number): number[] {
  if (count <= MAX_RENDER_POINTS) return Array.from({ length: count }, (_, index) => index);
  const out: number[] = [];
  for (let i = 0; i < MAX_RENDER_POINTS; i++) {
    out.push(Math.round((i * (count - 1)) / (MAX_RENDER_POINTS - 1)));
  }
  return out;
}

function niceCeil(value: number, fallback: number, step: number): number {
  if (!(value > 0)) return fallback;
  return Math.max(fallback, Math.ceil(value / step) * step);
}

function maxOf(
  samples: readonly RideChartSample[],
  pick: (sample: RideChartSample) => number | null,
): number | null {
  let max: number | null = null;
  for (const sample of samples) {
    const value = pick(sample);
    if (value === null) continue;
    if (max === null || value > max) max = value;
  }
  return max;
}

export class SummaryCharts {
  private data: RideChartData | null = null;
  private handles: ChartHandle[] = [];
  private plots: HTMLElement | null = null;
  private readout: HTMLElement | null = null;
  private dragging = false;

  constructor(private container: HTMLElement) {}

  clear(): void {
    this.data = null;
    this.handles = [];
    this.plots = null;
    this.readout = null;
    this.dragging = false;
    this.container.replaceChildren();
  }

  /** Draw the charts of one ride; hidden when the track is too short. */
  show(points: readonly TrackPoint[], profile: RiderProfile): void {
    this.clear();
    const data = buildRideChart(points);
    if (data.samples.length < 2 || data.distance <= 0) return;
    this.data = data;
    const total = data.distance;
    const rendered = sampleIndexes(data.samples.length).map((index) => data.samples[index]);
    const x = (d: number): number => (Math.max(0, Math.min(total, d)) / total) * VIEW_W;

    const readout = document.createElement('div');
    readout.className = 'rc-readout';
    readout.textContent = 'Glisse le doigt sur les graphiques pour lire les valeurs.';
    this.readout = readout;

    const plots = document.createElement('div');
    plots.className = 'rc-plots';
    this.plots = plots;

    this.addAltitude(plots, rendered, x, data, total);
    const maxSpeed = data.samples.reduce((max, sample) => Math.max(max, sample.speed), 0);
    this.addCurve(plots, rendered, x, {
      title: 'Vitesse',
      hint: `max ${fr(maxSpeed)} km/h`,
      colour: '#45d1ff',
      value: (sample) => sample.speed,
      low: 0,
      high: niceCeil(maxSpeed, 20, 10),
    });
    if (data.hasPower) {
      const maxPower = maxOf(data.samples, (sample) => sample.power);
      if (maxPower !== null) {
        this.addCurve(plots, rendered, x, {
          title: 'Puissance',
          hint: `max ${Math.round(maxPower)} W`,
          colour: '#b6f24a',
          value: (sample) => sample.power,
          low: 0,
          high: niceCeil(maxPower, 100, 50),
        });
      }
    }
    if (data.hasCadence) {
      const maxCadence = maxOf(data.samples, (sample) => sample.cadence);
      if (maxCadence !== null) {
        this.addCurve(plots, rendered, x, {
          title: 'Cadence',
          hint: `max ${Math.round(maxCadence)} rpm`,
          colour: '#ffb347',
          value: (sample) => sample.cadence,
          low: 0,
          high: niceCeil(maxCadence, 80, 20),
        });
      }
    }
    if (data.hasHeart) {
      const maxHeart = maxOf(data.samples, (sample) => sample.heartRate);
      let minHeart: number | null = null;
      for (const sample of data.samples) {
        if (sample.heartRate === null) continue;
        if (minHeart === null || sample.heartRate < minHeart) minHeart = sample.heartRate;
      }
      if (maxHeart !== null && minHeart !== null) {
        const low = Math.max(0, Math.floor(minHeart / 10) * 10 - 5);
        const high = Math.max(low + 20, Math.ceil(maxHeart / 10) * 10 + 5);
        this.addCurve(plots, rendered, x, {
          title: 'Fréquence cardiaque',
          hint: `max ${Math.round(maxHeart)} bpm`,
          colour: '#ff6b6b',
          value: (sample) => sample.heartRate,
          low,
          high,
        });
      }
    }

    const axis = document.createElement('div');
    axis.className = 'rc-axis';
    for (const metres of [0, total / 2, total]) {
      const tick = document.createElement('span');
      tick.textContent = `${fr(metres / 1000)} km`;
      axis.append(tick);
    }

    const zones = this.zonesView(data, profile);
    this.container.append(readout, plots, axis);
    if (zones) this.container.append(zones);

    // The cursor follows the finger, and the mouse over the charts.
    plots.addEventListener('pointerdown', (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      this.dragging = true;
      try {
        plots.setPointerCapture(event.pointerId);
      } catch {
        // Capture is a comfort: the cursor still follows the finger.
      }
      this.moveCursor(event);
    });
    plots.addEventListener('pointermove', (event: PointerEvent) => {
      if (this.dragging || event.pointerType === 'mouse') this.moveCursor(event);
    });
    const stop = (): void => {
      this.dragging = false;
    };
    plots.addEventListener('pointerup', stop);
    plots.addEventListener('pointercancel', stop);
  }

  /** The altitude profile, filled and stroked with the colour of each slope. */
  private addAltitude(
    plots: HTMLElement,
    rendered: readonly RideChartSample[],
    x: (d: number) => number,
    data: RideChartData,
    total: number,
  ): void {
    const height = 120;
    const top = 8;
    const bottom = 112;
    const span = Math.max(1, data.maxEle - data.minEle);
    const low = data.minEle;
    const high = data.maxEle + Math.max(2, span * 0.05);
    const y = (ele: number): number => bottom - ((ele - low) / Math.max(1, high - low)) * (bottom - top);

    const points: string[] = [];
    const stops: string[] = [];
    for (let i = 0; i < rendered.length; i++) {
      const sample = rendered[i];
      points.push(`${x(sample.d).toFixed(1)},${y(sample.ele).toFixed(1)}`);
      if (i + 1 < rendered.length) {
        const next = rendered[i + 1];
        const grade = next.d > sample.d ? ((next.ele - sample.ele) / (next.d - sample.d)) * 100 : 0;
        const colour = gradeColor(grade);
        stops.push(
          `<stop offset="${((sample.d / total) * 100).toFixed(2)}%" stop-color="${colour}"/>` +
            `<stop offset="${((next.d / total) * 100).toFixed(2)}%" stop-color="${colour}"/>`,
        );
      }
    }
    if (stops.length === 0) {
      const colour = gradeColor(0);
      stops.push(`<stop offset="0%" stop-color="${colour}"/><stop offset="100%" stop-color="${colour}"/>`);
    }
    const body =
      `<defs><linearGradient id="rc-alt-grad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${VIEW_W}" y2="0">${stops.join('')}</linearGradient></defs>` +
      `<line x1="0" y1="${bottom}" x2="${VIEW_W}" y2="${bottom}" stroke="rgba(255,255,255,.09)" vector-effect="non-scaling-stroke"/>` +
      `<polygon points="0,${bottom} ${points.join(' ')} ${VIEW_W},${bottom}" fill="url(#rc-alt-grad)" opacity="0.3"/>` +
      `<polyline points="${points.join(' ')}" fill="none" stroke="url(#rc-alt-grad)" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/>`;
    const plot = this.figure(plots, {
      cls: 'rc-alt',
      title: "Profil d'altitude",
      hint: `${Math.round(data.minEle)}–${Math.round(data.maxEle)} m`,
      height,
      body,
    });
    this.addHandle(plot, height, (sample) => y(sample.ele), (sample) => gradeColor(sample.grade));
  }

  /** One line of a figure: speed, power, cadence or heart rate. */
  private addCurve(
    plots: HTMLElement,
    rendered: readonly RideChartSample[],
    x: (d: number) => number,
    options: {
      title: string;
      hint: string;
      colour: string;
      value: (sample: RideChartSample) => number | null;
      low: number;
      high: number;
    },
  ): void {
    const height = 64;
    const top = 8;
    const bottom = 56;
    const y = (value: number): number =>
      bottom - ((value - options.low) / Math.max(1e-6, options.high - options.low)) * (bottom - top);
    let linePath = '';
    let areaPath = '';
    let run: { x: number; y: number }[] = [];
    const flush = (): void => {
      if (run.length === 0) return;
      if (run.length === 1) {
        linePath += `M${run[0].x.toFixed(1)} ${run[0].y.toFixed(1)}l0.01 0`;
        run = [];
        return;
      }
      linePath += run
        .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`)
        .join('');
      areaPath +=
        `M${run[0].x.toFixed(1)} ${bottom}` +
        run.map((point) => `L${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join('') +
        `L${run[run.length - 1].x.toFixed(1)} ${bottom}Z`;
      run = [];
    };
    for (const sample of rendered) {
      const value = options.value(sample);
      if (value === null) {
        flush();
        continue;
      }
      run.push({ x: x(sample.d), y: y(value) });
    }
    flush();
    if (linePath === '') return;

    const body =
      `<line x1="0" y1="${bottom}" x2="${VIEW_W}" y2="${bottom}" stroke="rgba(255,255,255,.09)" vector-effect="non-scaling-stroke"/>` +
      (areaPath ? `<path d="${areaPath}" fill="${options.colour}" opacity="0.13"/>` : '') +
      `<path d="${linePath}" fill="none" stroke="${options.colour}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/>`;
    const plot = this.figure(plots, {
      cls: 'rc-small',
      title: options.title,
      hint: options.hint,
      height,
      body,
    });
    this.addHandle(
      plot,
      height,
      (sample) => {
        const value = options.value(sample);
        return value === null ? null : y(value);
      },
      () => options.colour,
    );
  }

  /** Caption, plot box and the hidden cursor line and dot of one chart. */
  private figure(
    plots: HTMLElement,
    options: { cls: string; title: string; hint: string; height: number; body: string },
  ): HTMLElement {
    const figure = document.createElement('figure');
    figure.className = `rc-chart ${options.cls}`;
    const caption = document.createElement('figcaption');
    const title = document.createElement('b');
    title.textContent = options.title;
    const hint = document.createElement('span');
    hint.textContent = options.hint;
    caption.append(title, hint);

    const plot = document.createElement('div');
    plot.className = 'rc-plot';
    const holder = document.createElement('div');
    holder.innerHTML = `<svg viewBox="0 0 ${VIEW_W} ${options.height}" preserveAspectRatio="none" aria-hidden="true">${options.body}</svg>`;
    const svg = holder.firstElementChild;
    if (svg) plot.append(svg);
    const line = document.createElement('i');
    line.className = 'rc-cursor';
    const dot = document.createElement('i');
    dot.className = 'rc-dot';
    plot.append(line, dot);
    figure.append(caption, plot);
    plots.append(figure);
    return plot;
  }

  private addHandle(
    plot: HTMLElement,
    height: number,
    yOf: (sample: RideChartSample) => number | null,
    colour: (sample: RideChartSample) => string,
  ): void {
    const line = plot.querySelector<HTMLElement>('.rc-cursor');
    const dot = plot.querySelector<HTMLElement>('.rc-dot');
    if (!line || !dot) return;
    this.handles.push({ line, dot, colour, yOf, height });
  }

  /** Time spent in the power and heart-rate zones, under the curves. */
  private zonesView(data: RideChartData, profile: RiderProfile): HTMLElement | null {
    const zones = rideZoneTimes(data, profile);
    const wrap = document.createElement('div');
    wrap.className = 'rc-zones';
    if (zones.power.length > 0) {
      wrap.append(this.zoneGroup('Zones de puissance', `FTP ${zones.ftp} W`, zones.power));
    }
    if (zones.heart && zones.heart.length > 0) {
      wrap.append(this.zoneGroup('Zones de fréquence cardiaque', `FC max ${zones.fcMax} bpm`, zones.heart));
    }
    return wrap.childElementCount > 0 ? wrap : null;
  }

  private zoneGroup(title: string, note: string, zones: readonly ZoneTime[]): HTMLElement {
    const section = document.createElement('section');
    section.className = 'rc-zone-group';
    const heading = document.createElement('h4');
    const label = document.createElement('span');
    label.textContent = title;
    const small = document.createElement('small');
    small.textContent = note;
    heading.append(label, small);

    const bar = document.createElement('div');
    bar.className = 'rc-zone-bar';
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `${title} : temps passé par zone`);
    for (const zone of zones) {
      if (zone.seconds <= 0) continue;
      const part = document.createElement('span');
      part.style.width = `${zone.share.toFixed(2)}%`;
      part.style.background = zone.color;
      part.title = `${zone.name} · ${clock(zone.seconds)}`;
      bar.append(part);
    }

    const list = document.createElement('ul');
    list.className = 'rc-zone-list';
    for (const zone of zones) {
      const row = document.createElement('li');
      const swatch = document.createElement('i');
      swatch.style.background = zone.color;
      const name = document.createElement('b');
      name.textContent = zone.name;
      const range = document.createElement('span');
      range.textContent = zone.range;
      const time = document.createElement('em');
      time.textContent = clock(zone.seconds);
      const share = document.createElement('small');
      share.textContent = `${Math.round(zone.share)} %`;
      row.append(swatch, name, range, time, share);
      list.append(row);
    }
    section.append(heading, bar, list);
    return section;
  }

  /** Move the cursor to the point under the finger or the mouse. */
  private moveCursor(event: PointerEvent): void {
    const data = this.data;
    const plots = this.plots;
    const readout = this.readout;
    if (!data || !plots || !readout) return;
    const rect = plots.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const target = ratio * data.distance;
    const samples = data.samples;
    let lo = 0;
    let hi = samples.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].d <= target) lo = mid;
      else hi = mid;
    }
    const sample =
      target - samples[lo].d <= samples[hi].d - target ? samples[lo] : samples[hi];
    const percent = (sample.d / data.distance) * 100;
    for (const handle of this.handles) {
      handle.line.style.left = `${percent.toFixed(2)}%`;
      handle.line.classList.add('on');
      const y = handle.yOf(sample);
      if (y === null) {
        handle.dot.classList.remove('on');
        continue;
      }
      handle.dot.style.left = `${percent.toFixed(2)}%`;
      handle.dot.style.top = `${((y / handle.height) * 100).toFixed(2)}%`;
      handle.dot.style.background = handle.colour(sample);
      handle.dot.classList.add('on');
    }
    const parts: string[] = [
      `${fr(sample.d / 1000, 2)} km`,
      `${Math.round(sample.ele)} m`,
      `${sample.grade >= 0 ? '+' : ''}${fr(sample.grade)} %`,
      clock(sample.t),
      `${fr(sample.speed)} km/h`,
    ];
    if (sample.power !== null) parts.push(`${Math.round(sample.power)} W`);
    if (sample.cadence !== null) parts.push(`${Math.round(sample.cadence)} rpm`);
    if (sample.heartRate !== null) parts.push(`${Math.round(sample.heartRate)} bpm`);
    readout.textContent = parts.join(' · ');
  }
}
