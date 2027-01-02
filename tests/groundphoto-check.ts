// Checks for the aerial photo draped on the terrain: the square around the
// rider, its tile placement and the tile addresses of every imagery service.
// Pure maths only: no browser and no network here.

import { HEDGE_SOURCES, hedgeSourceAt, hedgeSourceTileUrl } from '../src/bocage';
import { LocalProjection } from '../src/geo';
import {
  CLOSE_PIXELS,
  CLOSE_SPAN,
  CLOSE_ZOOM,
  MID_PIXELS,
  MID_SPAN,
  MID_ZOOM,
  PHOTO_PIXELS,
  PHOTO_SPAN,
  PHOTO_ZOOM,
  SHARP_PIXELS,
  SHARP_SPAN,
  SHARP_ZOOM,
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

  // The close photo at the rider's feet: 192 m, the full z19 detail (0.19 m/px).
  const close = photoRegion(proj, 0, 0, CLOSE_SPAN, CLOSE_ZOOM, CLOSE_PIXELS);
  check(close !== null, 'aucune photo proche pour Bourg-d’Oisans');
  if (close) {
    check(close.span === 192 && close.pixels === 1024, 'taille de la photo proche fausse');
    check(close.tiles.length >= 16 && close.tiles.length <= 25, `${close.tiles.length} tuiles proches`);
    const cMinDx = Math.min(...close.tiles.map((tile) => tile.dx));
    const cMinDy = Math.min(...close.tiles.map((tile) => tile.dy));
    const cMaxDx = Math.max(...close.tiles.map((tile) => tile.dx + tile.dw));
    const cMaxDy = Math.max(...close.tiles.map((tile) => tile.dy + tile.dh));
    check(cMinDx <= 0.01 && cMinDy <= 0.01, 'photo proche : coin haut-gauche vide');
    check(cMaxDx >= CLOSE_PIXELS - 0.01 && cMaxDy >= CLOSE_PIXELS - 0.01, 'photo proche : coin bas-droite vide');
    const frClose = hedgeSourceTileUrl(close.source, close.tiles[0].tx, close.tiles[0].ty, CLOSE_ZOOM);
    check(frClose.includes('TILEMATRIX=19'), 'URL IGN z19 fausse');
  }

  // The sharp photo between the close-up and the near one: 384 m, 1024 px
  // (~0.37 m per pixel) and at most 25 tiles: light on a phone.
  const sharp = photoRegion(proj, 0, 0, SHARP_SPAN, SHARP_ZOOM, SHARP_PIXELS);
  check(sharp !== null, 'aucune photo nette pour Bourg-d’Oisans');
  if (sharp) {
    check(sharp.span === 384 && sharp.pixels === 1024, 'taille de la photo nette fausse');
    check(sharp.tiles.length >= 12 && sharp.tiles.length <= 25, `${sharp.tiles.length} tuiles nettes`);
    const sMinDx = Math.min(...sharp.tiles.map((tile) => tile.dx));
    const sMinDy = Math.min(...sharp.tiles.map((tile) => tile.dy));
    const sMaxDx = Math.max(...sharp.tiles.map((tile) => tile.dx + tile.dw));
    const sMaxDy = Math.max(...sharp.tiles.map((tile) => tile.dy + tile.dh));
    check(sMinDx <= 0.01 && sMinDy <= 0.01, 'photo nette : coin haut-gauche vide');
    check(sMaxDx >= SHARP_PIXELS - 0.01 && sMaxDy >= SHARP_PIXELS - 0.01, 'photo nette : coin bas-droite vide');
    const frSharp = hedgeSourceTileUrl(sharp.source, sharp.tiles[0].tx, sharp.tiles[0].ty, SHARP_ZOOM);
    check(frSharp.includes('TILEMATRIX=18'), 'URL IGN z18 fausse');
  }

  // The mid photo covers the valley and inner slopes: 3.2 km, about 2 m per pixel.
  const mid = photoRegion(proj, 0, 0, MID_SPAN, MID_ZOOM, MID_PIXELS);
  check(mid !== null, 'aucune photo intermédiaire pour Bourg-d’Oisans');
  if (mid) {
    check(mid.span === 3200 && mid.pixels === 1536, 'taille de la photo intermédiaire fausse');
    check(mid.tiles.length >= 36 && mid.tiles.length <= 100, `${mid.tiles.length} tuiles intermédiaires`);
    const mMinDx = Math.min(...mid.tiles.map((tile) => tile.dx));
    const mMinDy = Math.min(...mid.tiles.map((tile) => tile.dy));
    const mMaxDx = Math.max(...mid.tiles.map((tile) => tile.dx + tile.dw));
    const mMaxDy = Math.max(...mid.tiles.map((tile) => tile.dy + tile.dh));
    check(mMinDx <= 0.01 && mMinDy <= 0.01, 'photo intermédiaire : coin haut-gauche vide');
    check(mMaxDx >= MID_PIXELS - 0.01 && mMaxDy >= MID_PIXELS - 0.01, 'photo intermédiaire : coin bas-droite vide');
    const frMid = hedgeSourceTileUrl(mid.source, mid.tiles[0].tx, mid.tiles[0].ty, MID_ZOOM);
    check(frMid.includes('TILEMATRIX=16'), 'URL IGN z16 fausse');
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

  // The shaders map world z straight to the texture: no log(tan(...)) per
  // pixel, which loses its digits on phone GPUs and even in software
  // renderers (the close photo vanished). The straight mapping must stay
  // within half a pixel of the Mercator tile placement on every layer.
  const layers: Array<[string, number, number, number]> = [
    ['rapprochée', CLOSE_SPAN, CLOSE_ZOOM, CLOSE_PIXELS],
    ['nette', SHARP_SPAN, SHARP_ZOOM, SHARP_PIXELS],
    ['proche', PHOTO_SPAN, PHOTO_ZOOM, PHOTO_PIXELS],
    ['intermédiaire', MID_SPAN, MID_ZOOM, MID_PIXELS],
    ['large', WIDE_SPAN, WIDE_ZOOM, WIDE_PIXELS],
  ];
  for (const [name, span, zoom, pixels] of layers) {
    const layer = photoRegion(proj, 0, 0, span, zoom, pixels);
    check(layer !== null, `photo ${name} absente`);
    if (!layer) continue;
    let worst = 0;
    for (const t of [0.25, 0.5, 0.75]) {
      const south = proj.toGeo(0, layer.z0 + t * span);
      const ln = Math.log(Math.tan(Math.PI / 4 + (south.lat * Math.PI) / 360));
      const mercatorV = (ln - layer.lnSouth) / layer.lnRange;
      const straightV = 1 - t;
      worst = Math.max(worst, Math.abs(mercatorV - straightV) * pixels);
    }
    check(
      worst < 0.5,
      `photo ${name} : écart de ${worst.toFixed(2)} px entre Mercator et le repère direct`,
    );
  }

  console.log(
    'photo du terrain : OK (photo rapprochée z19 192 m, photo nette z18 384 m allégée, carré proche z17, photo intermédiaire z16, photo large z13, tuiles et coordonnées, repère direct au demi-pixel près, adresses des cinq services)',
  );
}
