// Checks for the aerial photo draped on the terrain: the square around the
// rider, its tile placement and the tile addresses of every imagery service.
// Pure maths only: no browser and no network here.

import { HEDGE_SOURCES, hedgeSourceAt, hedgeSourceTileUrl } from '../src/bocage';
import { LocalProjection } from '../src/geo';
import {
  MID_PIXELS,
  MID_SPAN,
  MID_ZOOM,
  PHOTO_PIXELS,
  PHOTO_SPAN,
  WIDE_PIXELS,
  WIDE_SPAN,
  WIDE_ZOOM,
  photoRegion,
} from '../src/groundphoto';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`photo du terrain : ${message}`);
}

export function runGroundPhotoChecks(): void {
  const proj = new LocalProjection(6.0303, 45.0553);
  const region = photoRegion(proj, 0, 0);
  check(region !== null, 'aucune photo pour Bourg-d’Oisans');
  if (!region) return;
  check(region.source.id === 'fr', `mauvaise source (${region.source.id})`);
  check(region.span === PHOTO_SPAN && PHOTO_SPAN === 1024, 'côté du carré faux');
  check(region.x0 === -512 && region.z0 === -512, 'bords du carré faux');
  check(region.lat0 > 0.7 && region.lat0 < 0.8, 'latitude d’origine fausse');
  check(region.lnRange > 0, 'étendue Mercator négative');
  check(region.pxSpanX > 0 && region.pxSpanY > 0, 'étendue en pixels fausse');
  check(region.tiles.length >= 16 && region.tiles.length <= 64, `${region.tiles.length} tuiles`);

  // The tiles must cover the whole canvas, edges included.
  const minDx = Math.min(...region.tiles.map((tile) => tile.dx));
  const minDy = Math.min(...region.tiles.map((tile) => tile.dy));
  const maxDx = Math.max(...region.tiles.map((tile) => tile.dx + tile.dw));
  const maxDy = Math.max(...region.tiles.map((tile) => tile.dy + tile.dh));
  check(minDx <= 0.01 && minDy <= 0.01, 'coins haut-gauche hors photo');
  check(maxDx >= PHOTO_PIXELS - 0.01 && maxDy >= PHOTO_PIXELS - 0.01, 'coins bas-droite hors photo');
  check(
    region.tiles.every((tile) => tile.dw > 20 && tile.dh > 20 && Math.abs(tile.dw - tile.dh) < 0.5),
    'tuile déformée',
  );

  // The map centre falls in the middle of the texture (Mercator latitude).
  const latCentre = (45.0553 * Math.PI) / 180;
  const lnCentre = Math.log(Math.tan(Math.PI / 4 + latCentre / 2));
  const v = (lnCentre - region.lnSouth) / region.lnRange;
  check(Math.abs(v - 0.5) < 0.01, `centre de la photo décalé (v=${v.toFixed(3)})`);

  // A square centred elsewhere moves with the rider.
  const moved = photoRegion(proj, 100, 50);
  check(moved !== null && moved.x0 === -412 && moved.z0 === -462, 'carré mal recentré');
  check(moved !== null && moved.lat0 === region.lat0, 'latitude d’origine changée');

  // No aerial service outside the covered countries: the procedural ground stays.
  const ocean = new LocalProjection(-30, 20);
  check(photoRegion(ocean, 0, 0) === null, 'photo inventée au milieu de l’océan');
  check(hedgeSourceAt(45.0553, 6.0303)?.id === 'fr', 'source française non trouvée');
  check(hedgeSourceAt(20, -30) === null, 'source trouvée en plein océan');

  // Every service accepts the ground-photo zoom (one lower than the hedge scan).
  const byId = (id: string) => HEDGE_SOURCES.find((source) => source.id === id)!;
  const fr = hedgeSourceTileUrl(byId('fr'), 67731, 47121, 17);
  check(fr.includes('TILEMATRIX=17') && fr.includes('TILECOL=67731') && fr.includes('TILEROW=47121'), 'URL IGN z17 fausse');
  check(fr.includes('ORTHOIMAGERY.ORTHOPHOTOS'), 'couche IGN fausse');
  const ch = hedgeSourceTileUrl(byId('ch'), 1, 2, 17);
  check(ch.includes('/3857/17/1/2.jpeg'), `URL swisstopo z17 fausse (${ch})`);
  const nl = hedgeSourceTileUrl(byId('nl'), 3, 4, 17);
  check(nl.includes('LAYERS=Actueel_ortho25') && nl.includes('CRS=EPSG:3857') && nl.includes('WIDTH=256'), 'URL PDOK fausse');
  const es = hedgeSourceTileUrl(byId('es'), 5, 6, 17);
  check(es.includes('TILEMATRIX=17') && es.includes('TILECOL=5') && es.includes('TILEROW=6'), 'URL PNOA fausse');
  const at = hedgeSourceTileUrl(byId('at'), 7, 8, 17);
  check(at.includes('/google3857/17/8/7.jpeg'), `URL basemap.at fausse (${at})`);
  // The scan keeps its own zoom when none is given.
  check(hedgeSourceTileUrl(byId('fr'), 1, 2).includes('TILEMATRIX=18'), 'zoom du bocage changé');

  // The mid photo covers the valley and inner slopes: 4 km, about 4 m per pixel.
  const mid = photoRegion(proj, 0, 0, MID_SPAN, MID_ZOOM, MID_PIXELS);
  check(mid !== null, 'aucune photo intermédiaire pour Bourg-d’Oisans');
  if (mid) {
    check(mid.span === 4096 && mid.pixels === 1024, 'taille de la photo intermédiaire fausse');
    check(mid.tiles.length >= 16 && mid.tiles.length <= 49, `${mid.tiles.length} tuiles intermédiaires`);
    const mMinDx = Math.min(...mid.tiles.map((tile) => tile.dx));
    const mMinDy = Math.min(...mid.tiles.map((tile) => tile.dy));
    const mMaxDx = Math.max(...mid.tiles.map((tile) => tile.dx + tile.dw));
    const mMaxDy = Math.max(...mid.tiles.map((tile) => tile.dy + tile.dh));
    check(mMinDx <= 0.01 && mMinDy <= 0.01, 'photo intermédiaire : coin haut-gauche vide');
    check(mMaxDx >= MID_PIXELS - 0.01 && mMaxDy >= MID_PIXELS - 0.01, 'photo intermédiaire : coin bas-droite vide');
    const frMid = hedgeSourceTileUrl(mid.source, mid.tiles[0].tx, mid.tiles[0].ty, MID_ZOOM);
    check(frMid.includes('TILEMATRIX=15'), 'URL IGN z15 fausse');
  }

  // The wide photo covers the whole far relief (11.2 km) with few z13 tiles.
  const wide = photoRegion(proj, 0, 0, WIDE_SPAN, WIDE_ZOOM, WIDE_PIXELS);
  check(wide !== null, 'aucune photo large pour Bourg-d’Oisans');
  if (wide) {
    check(wide.span === 11264 && wide.span > 11200, 'étendue de la photo large fausse');
    check(wide.pixels === WIDE_PIXELS && wide.pixels === 1024, 'taille de la photo large fausse');
    check(wide.tiles.length >= 9 && wide.tiles.length <= 36, `${wide.tiles.length} tuiles larges`);
    const wMinDx = Math.min(...wide.tiles.map((tile) => tile.dx));
    const wMinDy = Math.min(...wide.tiles.map((tile) => tile.dy));
    const wMaxDx = Math.max(...wide.tiles.map((tile) => tile.dx + tile.dw));
    const wMaxDy = Math.max(...wide.tiles.map((tile) => tile.dy + tile.dh));
    check(wMinDx <= 0.01 && wMinDy <= 0.01, 'photo large : coin haut-gauche vide');
    check(wMaxDx >= WIDE_PIXELS - 0.01 && wMaxDy >= WIDE_PIXELS - 0.01, 'photo large : coin bas-droite vide');
    const frWide = hedgeSourceTileUrl(wide.source, wide.tiles[0].tx, wide.tiles[0].ty, WIDE_ZOOM);
    check(frWide.includes('TILEMATRIX=13'), 'URL IGN z13 fausse');
  }

  console.log(
    'photo du terrain : OK (carré proche z17, photo intermédiaire z15, photo large z13, tuiles et coordonnées, adresses des cinq services)',
  );
}
