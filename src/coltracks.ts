// Built-in GPX altitudes of the best-known cols.
//
// Every GPX file served from public/parcours/ is read once with the app, so
// its altitudes apply to the matching roads on every ride without loading the
// col route first. The traces stay in the app bundle: no network read, and the
// same percentages on the road whatever the starting point.

import { parseGpx } from './gpx';
import { sameRide, SavedGpxTrack, trackWithElevation } from './gpxelev';

const GPX_FILES = import.meta.glob('../public/parcours/*.gpx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** Altitude tracks of every built-in col GPX, in file order. */
export const BUILTIN_COL_TRACKS: readonly SavedGpxTrack[] = Object.keys(GPX_FILES)
  .sort()
  .flatMap((path) => {
    try {
      const track = trackWithElevation(parseGpx(GPX_FILES[path]));
      return track ? [track] : [];
    } catch {
      return [];
    }
  });

/** True when the track is already one of the built-in col traces. */
export function isBuiltinTrack(track: SavedGpxTrack): boolean {
  return BUILTIN_COL_TRACKS.some((builtin) => sameRide(builtin, track));
}
