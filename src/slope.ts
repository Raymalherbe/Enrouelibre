// The grade the rider sees: the altitude gained over the last metres of track,
// not a difference taken six metres ahead and six metres behind along the
// heading.
//
// The central difference read the DEM on both sides of the rider. On a hairpin
// the sample behind lands on the leg below and the one ahead on the leg above,
// so the gradient came out doubled; on a fold of the terrain it swung by tens
// of percent from one metre to the next. A bike computer shows the average over
// the last seconds: this is the same idea, counted in metres ridden.

/** Metres of track the grade is averaged over. */
export const GRADE_WINDOW = 40;
/** Below this much track the average means nothing: the caller keeps the local slope. */
const GRADE_MINIMUM = 20;
/** One station every this many metres. */
const SAMPLE_STEP = 2;
/** Track kept, so the window is always covered. */
const KEEP = GRADE_WINDOW + 30;

interface Sample {
  distance: number;
  altitude: number;
}

export class SlopeTrail {
  private samples: Sample[] = [];
  /** Current position, fresher than the last station. */
  private head: Sample | null = null;

  clear(): void {
    this.samples.length = 0;
    this.head = null;
  }

  /** Altitude reached at `distance` metres from the start of the trail. */
  add(distance: number, altitude: number): void {
    const last = this.samples[this.samples.length - 1];
    if (last && distance - last.distance < SAMPLE_STEP) {
      // Same station: refresh its height instead of piling up points a few
      // centimetres apart, which would weight one metre of road more than the
      // rest of the window.
      this.head = { distance, altitude };
    } else {
      this.samples.push({ distance, altitude });
      this.head = { distance, altitude };
    }
    const cutoff = distance - KEEP;
    let drop = 0;
    while (drop < this.samples.length - 2 && this.samples[drop].distance < cutoff) drop++;
    if (drop > 0) this.samples.splice(0, drop);
  }

  /** Percent, positive uphill; null until enough track has been covered. */
  percent(): number | null {
    const head = this.head;
    if (!head) return null;
    let base = this.samples[this.samples.length - 1];
    for (const sample of this.samples) {
      if (head.distance - sample.distance <= GRADE_WINDOW) {
        base = sample;
        break;
      }
    }
    const run = head.distance - base.distance;
    if (run < GRADE_MINIMUM) return null;
    return (100 * (head.altitude - base.altitude)) / run;
  }
}
