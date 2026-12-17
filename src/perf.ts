// Automatic graphics quality and frame counting.
//
// Kept free of Three.js and the DOM so the headless test can check the steps
// and the slow-frame detection. The ride loop feeds every frame interval and
// applies the quality returned by `reducedQuality` when the level goes up.

import { QualityPreset } from './config';

/** Highest automatic step: shadows off, lowest resolution and view distance. */
export const AUTO_QUALITY_LEVELS = 3;
/** Below this smoothed frame rate, the automatic quality steps down. */
export const AUTO_LOW_FPS = 28;
/** Frames are averaged over this window before any change, in milliseconds. */
const WINDOW_MS = 2500;
/** Wait after a change before measuring again, in milliseconds. */
const COOLDOWN_MS = 4000;
/** A longer frame counts as this much at most, so one hitch stays a hitch. */
const MAX_FRAME_MS = 250;
/** A frame this long (tab in the background) is not a game frame at all. */
const SKIP_FRAME_MS = 1000;

/**
 * The chosen preset with its shadows, resolution and display distance lowered
 * by `level` steps (0 keeps the preset as it is). Geometry density is left
 * alone: rebuilding the terrain while riding would cost another freeze.
 */
export function reducedQuality(base: QualityPreset, level: number): QualityPreset {
  const lvl = Math.max(0, Math.min(AUTO_QUALITY_LEVELS, Math.round(level)));
  if (lvl === 0) return base;
  const ratio = [1, 0.72, 0.52, 0.38][lvl];
  const detail = [1, 0.8, 0.65, 0.5][lvl];
  const drop = [0, 1, 2, 3][lvl];
  return {
    ...base,
    shadows: false,
    maxPixelRatio: Math.max(0.5, Math.round(base.maxPixelRatio * ratio * 100) / 100),
    viewRadius: Math.max(1, base.viewRadius - drop),
    detailRadius: Math.max(380, Math.round((base.detailRadius * detail) / 10) * 10),
  };
}

/**
 * Watches frame intervals and steps the automatic quality down while the game
 * stays slow. It never steps back up on its own: the rider takes over by
 * choosing a quality preset or switching the automatic quality off and on.
 */
export class AutoQuality {
  level = 0;
  private windowMs = 0;
  private windowFrames = 0;
  private elapsed = 0;
  private lastChange = -COOLDOWN_MS;

  /** One rendered frame of `dtMs`; returns the new level when it changes. */
  frame(dtMs: number): number | null {
    if (!Number.isFinite(dtMs) || dtMs <= 0 || dtMs > SKIP_FRAME_MS) return null;
    const dt = Math.min(dtMs, MAX_FRAME_MS);
    this.elapsed += dt;
    this.windowMs += dt;
    this.windowFrames++;
    if (this.elapsed - this.lastChange < COOLDOWN_MS) {
      if (this.windowMs >= WINDOW_MS) {
        this.windowMs = 0;
        this.windowFrames = 0;
      }
      return null;
    }
    if (this.windowMs < WINDOW_MS) return null;
    const fps = (this.windowFrames * 1000) / this.windowMs;
    this.windowMs = 0;
    this.windowFrames = 0;
    if (fps < AUTO_LOW_FPS && this.level < AUTO_QUALITY_LEVELS) {
      this.level++;
      this.lastChange = this.elapsed;
      return this.level;
    }
    return null;
  }

  /** Back to the chosen preset, with a fresh measurement window. */
  reset(): void {
    this.level = 0;
    this.windowMs = 0;
    this.windowFrames = 0;
    this.lastChange = this.elapsed - COOLDOWN_MS;
  }
}
