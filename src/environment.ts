// Weather, time of day and season at the place picked on the start screen.
//
// Nothing here downloads scenery: the sky colours, the sun, the fog, the rain,
// the snow and the season tints are computed from a handful of numbers. The
// only request is a tiny JSON to Open-Meteo when the rider keeps the live
// weather (about 1 kB, no image, no tile).

export type WeatherKind = 'clear' | 'cloudy' | 'overcast' | 'rain' | 'snow' | 'fog';
export type SeasonKind = 'spring' | 'summer' | 'autumn' | 'winter';

export const WEATHER_ORDER: WeatherKind[] = [
  'clear',
  'cloudy',
  'overcast',
  'rain',
  'snow',
  'fog',
];

export const SEASON_ORDER: SeasonKind[] = ['spring', 'summer', 'autumn', 'winter'];

export const WEATHER_LABELS: Record<WeatherKind, string> = {
  clear: 'Ensoleillé',
  cloudy: 'Nuageux',
  overcast: 'Couvert',
  rain: 'Pluie',
  snow: 'Neige',
  fog: 'Brouillard',
};

export const WEATHER_ICONS: Record<WeatherKind, string> = {
  clear: '☀️',
  cloudy: '⛅',
  overcast: '☁️',
  rain: '🌧️',
  snow: '❄️',
  fog: '🌫️',
};

export const SEASON_LABELS: Record<SeasonKind, string> = {
  spring: 'Printemps',
  summer: 'Été',
  autumn: 'Automne',
  winter: 'Hiver',
};

export interface EnvChoice {
  /** `live` follows the real weather and the hour of the rider's device. */
  mode: 'live' | 'manual';
  weather: WeatherKind;
  season: SeasonKind;
  /** Hour of the rider's device, in hours (0–24). */
  hour: number;
}

export interface EnvLook {
  /** Bearing of the sun, degrees clockwise from north. */
  sunAzimuth: number;
  /** Height of the sun above the horizon, degrees. */
  sunElevation: number;
  sunColor: number;
  sunIntensity: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  skyTop: number;
  skyBottom: number;
  fogColor: number;
  fogDensity: number;
  exposure: number;
  precipitation: 'none' | 'rain' | 'snow';
  /** 0 bare ground, 1 covered in snow. */
  snowCover: number;
  /** 0 green leaves, 1 the warm colours of autumn. */
  leafTint: number;
  /** Multiplier applied to the terrain's own colours. */
  groundTint: [number, number, number];
  /** 0 broad daylight, 1 night. */
  night: number;
  /** Cloud layer of the sky: 0 blue sky, 1 fully covered. */
  cloudCover: number;
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

function smoothstep(t: number): number {
  const k = clamp01(t);
  return k * k * (3 - 2 * k);
}

function mixHex(a: number, b: number, t: number): number {
  const k = clamp01(t);
  const ar = (a >> 16) & 0xff;
  const ag = (a >> 8) & 0xff;
  const ab = a & 0xff;
  const br = (b >> 16) & 0xff;
  const bg = (b >> 8) & 0xff;
  const bb = b & 0xff;
  const r = Math.round(ar + (br - ar) * k);
  const g = Math.round(ag + (bg - ag) * k);
  const blue = Math.round(ab + (bb - ab) * k);
  return (r << 16) | (g << 8) | blue;
}

interface WeatherLook {
  /** Multiplier on the sunlight. */
  sun: number;
  /** Multiplier on the ambient light. */
  hemi: number;
  fog: number;
  grey: number;
  greyMix: number;
  exposure: number;
  /** Cloud layer drawn by the sky shader: 0 blue, 1 fully covered. */
  cloud: number;
}

const WEATHER: Record<WeatherKind, WeatherLook> = {
  // Fog densities are light enough to keep the real mountains readable: a
  // clear day barely hazes the far ridge, cloudy and overcast soften it, and
  // only real fog hides the valley (heavy at 500 m).
  clear: { sun: 1, hemi: 1, fog: 0.00006, grey: 0x000000, greyMix: 0, exposure: 1, cloud: 0.14 },
  cloudy: { sun: 0.62, hemi: 1.12, fog: 0.0002, grey: 0x93a3b0, greyMix: 0.35, exposure: 1, cloud: 0.55 },
  overcast: { sun: 0.45, hemi: 1.3, fog: 0.0003, grey: 0x7d8a95, greyMix: 0.5, exposure: 0.98, cloud: 0.92 },
  rain: { sun: 0.38, hemi: 1.2, fog: 0.0005, grey: 0x6a7681, greyMix: 0.6, exposure: 0.98, cloud: 0.95 },
  snow: { sun: 0.45, hemi: 1.3, fog: 0.00045, grey: 0xaebac4, greyMix: 0.5, exposure: 1.02, cloud: 0.9 },
  fog: { sun: 0.4, hemi: 1.2, fog: 0.0032, grey: 0xa9b3ba, greyMix: 0.45, exposure: 1, cloud: 0.45 },
};

const GROUND_TINT: Record<SeasonKind, [number, number, number]> = {
  spring: [1, 1.04, 0.94],
  summer: [1, 1, 1],
  autumn: [1.14, 0.9, 0.7],
  winter: [0.9, 0.95, 1.06],
};

/** Day of the year, 1-based, in UTC. */
export function dayOfYear(date: Date): number {
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  return Math.floor((date.getTime() - start) / 86_400_000);
}

/**
 * The hour on the rider's own clock, minutes included: what the phone or the
 * watch says. The light follows it, so a 19:30 ride is the evening the rider
 * actually lives in — not a solar hour an hour off in winter.
 */
export function deviceHour(date: Date): number {
  return date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
}

/** The season at that latitude: the southern hemisphere has it the other way. */
export function seasonOf(date: Date, latitude: number): SeasonKind {
  // The real season dates, the equinoxes and solstices of the north: winter on
  // 21 December, spring on 20 March, summer on 21 June, autumn on 23 September.
  // December is not winter yet for most of the month.
  const md = (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
  const north: SeasonKind =
    md >= 1221 || md < 320
      ? 'winter'
      : md < 621
        ? 'spring'
        : md < 923
          ? 'summer'
          : 'autumn';
  if (latitude >= 0) return north;
  const flipped: Record<SeasonKind, SeasonKind> = {
    winter: 'summer',
    summer: 'winter',
    spring: 'autumn',
    autumn: 'spring',
  };
  return flipped[north];
}

/**
 * Where the sun stands, from the hour, the latitude and the day of the year.
 * A textbook declination / hour-angle computation: close enough to light a
 * landscape, and it needs no network.
 */
export function sunPosition(
  hour: number,
  latitude: number,
  day: number,
): { azimuth: number; elevation: number } {
  const rad = Math.PI / 180;
  const decl = 23.44 * Math.sin((2 * Math.PI * (284 + day)) / 365) * rad;
  const lat = latitude * rad;
  const h = ((hour - 12) * 15) * rad;
  const sinEl = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(h);
  const elevation = Math.asin(Math.min(1, Math.max(-1, sinEl))) / rad;
  const azSouth = Math.atan2(
    Math.sin(h),
    Math.cos(h) * Math.sin(lat) - Math.tan(decl) * Math.cos(lat),
  );
  // From south-westwards to a compass bearing: 0 north, 90 east.
  const azimuth = (((180 + azSouth / rad) % 360) + 360) % 360;
  return { azimuth, elevation };
}

/** The light and the sky a choice gives, for a place and a date. */
export function resolveLook(
  choice: EnvChoice,
  latitude: number,
  date: Date = new Date(),
): EnvLook {
  const { azimuth, elevation } = sunPosition(choice.hour, latitude, dayOfYear(date));
  const weather = WEATHER[choice.weather];
  const daylight = smoothstep((elevation + 4) / 12);
  const dusk =
    Math.exp(-Math.pow(elevation / 7, 2)) * clamp01((elevation + 10) / 10);

  let skyTop = mixHex(0x0a1220, 0x2f6ea8, daylight);
  let skyBottom = mixHex(0x1b2637, 0xd6e7f3, daylight);
  skyTop = mixHex(skyTop, 0x3b4b74, dusk * 0.55);
  skyBottom = mixHex(skyBottom, 0xf0a45e, dusk * 0.8);
  skyTop = mixHex(skyTop, weather.grey, weather.greyMix * 0.8);
  skyBottom = mixHex(skyBottom, weather.grey, weather.greyMix);

  const fogColor = mixHex(skyBottom, 0x0b1018, 0.12 * (1 - daylight));
  const sunColor = mixHex(
    mixHex(0x9fb6ff, 0xfff4e0, daylight),
    0xffa860,
    dusk * 0.8,
  );
  const snowCover =
    choice.weather === 'snow' ? 1 : choice.season === 'winter' ? 0.45 : 0;
  const leafTint =
    choice.season === 'autumn' ? 0.85 : choice.season === 'winter' ? 0.15 : 0.3;

  // Night keeps its own light: a moon and a floor of ambient sky, added on top
  // of the weather whatever it is. Without them a cloudy night in December left
  // nothing but a black screen to ride in.
  const night = 1 - daylight;
  const hemiSkyNight = mixHex(mixHex(skyBottom, 0x2a3442, 0.3 * night), 0x5a6b8c, 0.6 * night);
  const hemiGroundNight = mixHex(mixHex(0x151a12, 0x3a4a2c, daylight), 0x3c4434, 0.6 * night);

  return {
    sunAzimuth: azimuth,
    sunElevation: elevation,
    sunColor,
    // Moonlight, so the road and the rider stay readable at night; by day the
    // term is zero and the sun is exactly what it was.
    sunIntensity: (0.3 + 2.0 * daylight) * weather.sun + 0.45 * night,
    hemiSky: hemiSkyNight,
    hemiGround: hemiGroundNight,
    hemiIntensity: (0.5 + 0.7 * daylight) * weather.hemi + 3.8 * night,
    skyTop,
    skyBottom,
    fogColor,
    fogDensity: weather.fog * (1 + 0.5 * (1 - daylight)),
    exposure: (1.0 + 0.05 * daylight) * weather.exposure,
    precipitation:
      choice.weather === 'rain' ? 'rain' : choice.weather === 'snow' ? 'snow' : 'none',
    snowCover,
    leafTint,
    groundTint: GROUND_TINT[choice.season],
    night: 1 - daylight,
    cloudCover: weather.cloud,
  };
}

/** WMO weather code of Open-Meteo, and its cloud cover, as a sky we can draw. */
export function weatherFromCode(code: number, cloudCover = 0): WeatherKind {
  if (code === 0 || code === 1) return 'clear';
  if (code === 2) return 'cloudy';
  if (code === 3) return 'overcast';
  if (code === 45 || code === 48) return 'fog';
  if (code >= 71 && code <= 77) return 'snow';
  if (code === 85 || code === 86) return 'snow';
  if (code >= 51 && code <= 67) return 'rain';
  if (code >= 80 && code <= 82) return 'rain';
  if (code >= 95) return 'rain';
  return cloudCover > 75 ? 'overcast' : cloudCover > 35 ? 'cloudy' : 'clear';
}

export interface LiveWeather {
  weather: WeatherKind;
  temperature: number;
  at: number;
}

/** The weather now at a place, from Open-Meteo (no key, a small JSON). */
export async function fetchLiveWeather(
  latitude: number,
  longitude: number,
): Promise<LiveWeather> {
  const url =
    'https://api.open-meteo.com/v1/forecast?' +
    `latitude=${latitude.toFixed(3)}&longitude=${longitude.toFixed(3)}` +
    '&current=temperature_2m,weather_code,cloud_cover&timezone=auto';
  const response = await fetch(url);
  if (!response.ok) throw new Error(`météo : HTTP ${response.status}`);
  const data = (await response.json()) as {
    current?: { temperature_2m?: number; weather_code?: number; cloud_cover?: number };
  };
  const current = data.current;
  if (!current || current.weather_code === undefined) throw new Error('météo : réponse vide');
  return {
    weather: weatherFromCode(current.weather_code, current.cloud_cover ?? 0),
    temperature: current.temperature_2m ?? 0,
    at: Date.now(),
  };
}
