// The freewheel of the bike, heard when the rider stops pedalling: the pawls of
// the hub click as it turns (the faster the wheel, the quicker the clicks, until
// they blur into a buzz) over the soft whirr of the wheel. Web Audio, built on
// the first tap — browsers only let sound start from a gesture.

import { clamp } from './geo';

/** Reference wheel: the pawl rate is read off a 700 x 25 turn. */
const WHEEL_CIRC = 2.1;
/** Engagements per wheel revolution of a typical freehub. */
const PAWLS_PER_TURN = 13;

export class FreewheelSound {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private whirrLevel: GainNode | null = null;
  private clickBuffer: AudioBuffer | null = null;
  private nextClick = 0;

  /** Start (or resume) the audio graph. Call it from a tap. */
  unlock(): void {
    const ctx = this.open();
    if (ctx && ctx.state === 'suspended') void ctx.resume();
  }

  private open(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    const ctx = new Ctor();
    const master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);
    this.master = master;

    // A pawl: a very short, hard noise burst.
    const frames = Math.max(8, Math.round(ctx.sampleRate * 0.005));
    const click = ctx.createBuffer(1, frames, ctx.sampleRate);
    const samples = click.getChannelData(0);
    for (let i = 0; i < frames; i++) {
      const t = i / frames;
      samples[i] = (Math.random() * 2 - 1) * Math.exp(-t * 9) * 0.9;
    }
    this.clickBuffer = click;

    // The hub whirr: looped noise, narrowed to the band of a spinning wheel.
    const whirr = ctx.createBuffer(1, Math.round(ctx.sampleRate * 1.2), ctx.sampleRate);
    const noise = whirr.getChannelData(0);
    for (let i = 0; i < noise.length; i++) noise[i] = Math.random() * 2 - 1;
    const source = ctx.createBufferSource();
    source.buffer = whirr;
    source.loop = true;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 850;
    band.Q.value = 1.1;
    const level = ctx.createGain();
    level.gain.value = 0;
    source.connect(band).connect(level).connect(master);
    source.start();
    this.whirrLevel = level;

    this.ctx = ctx;
    return ctx;
  }

  /** Play the freewheel at the speed of the wheels, while the rider coasts. */
  update(speed: number, coasting: boolean): void {
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return;
    if (!coasting || speed <= 0.6) {
      master.gain.setTargetAtTime(0, ctx.currentTime, 0.1);
      this.whirrLevel?.gain.setTargetAtTime(0, ctx.currentTime, 0.1);
      return;
    }
    if (ctx.state === 'suspended') void ctx.resume();

    // Faster wheels are louder; a crawl is barely heard.
    const level = clamp((speed - 0.6) / 9, 0, 1);
    master.gain.setTargetAtTime(0.5 * (0.25 + 0.75 * level), ctx.currentTime, 0.1);
    this.whirrLevel?.gain.setTargetAtTime(0.05 + 0.09 * level, ctx.currentTime, 0.15);

    const rate = clamp((speed / WHEEL_CIRC) * PAWLS_PER_TURN, 5, 95);
    const now = ctx.currentTime;
    if (this.nextClick < now) this.nextClick = now;
    const horizon = now + 0.25;
    while (this.nextClick < horizon) {
      const source = ctx.createBufferSource();
      source.buffer = this.clickBuffer;
      // Pawls never tick like a metronome: a little scatter, and a lighter
      // click now and then.
      source.playbackRate.value = 0.85 + Math.random() * 0.3;
      source.connect(master);
      source.start(this.nextClick);
      this.nextClick += (1 / rate) * (0.94 + Math.random() * 0.12);
    }
  }

  /** Cut the sound: the ride stopped, or the page went to the background. */
  silence(): void {
    const ctx = this.ctx;
    if (!ctx || !this.master) return;
    this.master.gain.setTargetAtTime(0, ctx.currentTime, 0.05);
    this.whirrLevel?.gain.setTargetAtTime(0, ctx.currentTime, 0.05);
  }
}
