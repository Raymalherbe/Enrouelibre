// Built-in GPX routes of the best-known cols, served with the app from
// public/parcours/. Choosing one on the start screen loads it like an imported
// GPX file: the cyclist follows the trace, the roads take the altitudes of the
// file and the junctions along the way are announced.

export interface ColRoute {
  /** File under public/parcours/. */
  file: string;
  /** Name read from the GPX and shown in the start screen list. */
  name: string;
  /** Menu line: name, length and average grade. */
  label: string;
}

export const COL_ROUTES: readonly ColRoute[] = [
  {
    file: 'alpe-d-huez.gpx',
    name: "Alpe d'Huez depuis Bourg-d'Oisans",
    label: "Alpe d'Huez depuis Bourg-d'Oisans — 13,7 km · 8,1 %",
  },
  {
    file: 'mont-ventoux.gpx',
    name: 'Mont Ventoux depuis Bédoin',
    label: 'Mont Ventoux depuis Bédoin — 21,5 km · 7,4 %',
  },
  {
    file: 'col-du-tourmalet.gpx',
    name: 'Col du Tourmalet depuis Sainte-Marie-de-Campan',
    label: 'Col du Tourmalet depuis Sainte-Marie-de-Campan — 17,0 km · 7,5 %',
  },
  {
    file: 'col-du-galibier.gpx',
    name: 'Col du Galibier depuis Saint-Michel-de-Maurienne',
    label: 'Col du Galibier depuis Saint-Michel-de-Maurienne — 35,6 km · 5,4 %',
  },
  {
    file: 'col-d-izoard.gpx',
    name: "Col d'Izoard depuis Briançon",
    label: "Col d'Izoard depuis Briançon — 19,2 km · 6,0 %",
  },
  {
    file: 'col-de-l-iseran.gpx',
    name: "Col de l'Iseran depuis Val-d'Isère",
    label: "Col de l'Iseran depuis Val-d'Isère — 16,2 km · 5,8 %",
  },
  {
    file: 'col-de-la-madeleine.gpx',
    name: 'Col de la Madeleine depuis La Chambre',
    label: 'Col de la Madeleine depuis La Chambre — 19,3 km · 7,9 %',
  },
  {
    file: 'col-d-aubisque.gpx',
    name: "Col d'Aubisque depuis Laruns",
    label: "Col d'Aubisque depuis Laruns — 17,1 km · 7,0 %",
  },
  {
    file: 'col-de-peyresourde.gpx',
    name: 'Col de Peyresourde depuis Bagnères-de-Luchon',
    label: 'Col de Peyresourde depuis Bagnères-de-Luchon — 13,6 km · 6,9 %',
  },
  {
    file: 'hautacam.gpx',
    name: 'Hautacam depuis Ayros-Arbouix',
    label: 'Hautacam depuis Ayros-Arbouix — 13,0 km · 7,9 %',
  },
  {
    file: 'col-de-la-bonette.gpx',
    name: 'Col de la Bonette depuis Saint-Étienne-de-Tinée',
    label: 'Col de la Bonette depuis Saint-Étienne-de-Tinée — 24,8 km · 6,3 %',
  },
  {
    file: 'col-de-la-croix-de-fer.gpx',
    name: 'Col de la Croix de Fer depuis Saint-Jean-de-Maurienne',
    label: 'Col de la Croix de Fer depuis Saint-Jean-de-Maurienne — 29,2 km · 5,1 %',
  },
  {
    file: 'col-d-aspin.gpx',
    name: "Col d'Aspin depuis Arreau",
    label: "Col d'Aspin depuis Arreau — 12,7 km · 6,2 %",
  },
  {
    file: 'cormet-de-roselend.gpx',
    name: 'Cormet de Roselend depuis Beaufort',
    label: 'Cormet de Roselend depuis Beaufort — 20,4 km · 6,1 %',
  },
];
