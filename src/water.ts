// Water widths along an OSM waterway centreline. A river is not a stream: the
// ribbon drawn for it must be as wide as the real bed, or every watercourse
// looks like the same blue thread across the landscape.

/** Widest half width accepted, so a mis-tagged river cannot flood a valley. */
const MAX_HALF = 40;

/**
 * Half width of the water ribbon for a `waterway` way, in metres.
 *
 * A `width` tag wins (it is the full width on OSM). Without one, the type gives
 * a typical French bed: a river is tens of metres wide, a stream a couple of
 * metres, a ditch barely one.
 */
export function waterHalfWidth(tags: Record<string, string>): number {
  const tagged = Number.parseFloat((tags.width ?? '').replace(',', '.'));
  if (Number.isFinite(tagged) && tagged > 0) {
    return Math.max(0.5, Math.min(MAX_HALF, tagged / 2));
  }
  switch (tags.waterway) {
    case 'river':
      return 9;
    case 'canal':
      return 5.5;
    case 'stream':
      return 1.4;
    case 'brook':
      return 1.1;
    case 'drain':
      return 0.9;
    case 'ditch':
      return 0.8;
    default:
      return 1.2;
  }
}
