// Checks for the environment chosen before leaving: the sun, the seasons, the
// hour of the device and the light each weather gives. Pure maths, no browser.

import {
  dayOfYear,
  deviceHour,
  EnvChoice,
  resolveLook,
  seasonOf,
  sunPosition,
  weatherFromCode,
} from '../src/environment';

function expect(ok: boolean, message: string): void {
  if (!ok) throw new Error(`ambiance : ${message}`);
}

function look(
  weather: EnvChoice['weather'],
  season: EnvChoice['season'],
  hour: number,
  date: Date,
) {
  return resolveLook({ mode: 'manual', weather, season, hour }, 45, date);
}

export function runEnvironmentChecks(): void {
  const june = new Date(Date.UTC(2026, 5, 15, 12, 0, 0));
  const december = new Date(Date.UTC(2026, 11, 15, 12, 0, 0));

  expect(dayOfYear(june) === 166, `jour de l'année ${dayOfYear(june)} au lieu de 166`);

  // The sun: high at noon in June, low in December, due south in the north.
  const summerNoon = sunPosition(12, 45, dayOfYear(june));
  const winterNoon = sunPosition(12, 45, dayOfYear(december));
  expect(summerNoon.elevation > 60, `soleil d'été à ${summerNoon.elevation.toFixed(0)}°`);
  expect(winterNoon.elevation < 30, `soleil d'hiver à ${winterNoon.elevation.toFixed(0)}°`);
  expect(
    Math.abs(summerNoon.azimuth - 180) < 8,
    `soleil de midi au cap ${summerNoon.azimuth.toFixed(0)}°`,
  );
  expect(summerNoon.elevation > winterNoon.elevation + 20, 'été et hiver au même soleil');
  const midnight = sunPosition(0, 45, dayOfYear(june));
  expect(midnight.elevation < -8, `soleil à minuit ${midnight.elevation.toFixed(0)}°`);

  // The seasons, both hemispheres.
  // June stays spring until the solstice (21 June) in the north.
  expect(seasonOf(june, 45) === 'spring', 'mi-juin au nord');
  expect(seasonOf(new Date(Date.UTC(2026, 6, 10)), 45) === 'summer', 'juillet au nord');
  expect(seasonOf(new Date(Date.UTC(2026, 6, 10)), -45) === 'winter', 'juillet au sud');
  // Real season dates: December stays autumn until the solstice.
  expect(seasonOf(december, 45) === 'autumn', 'début décembre au nord');
  expect(seasonOf(new Date(Date.UTC(2026, 11, 21)), 45) === 'winter', 'solstice d’hiver au nord');
  expect(seasonOf(new Date(Date.UTC(2026, 11, 21)), -45) === 'summer', 'solstice au sud');
  expect(seasonOf(new Date(Date.UTC(2026, 2, 20)), 45) === 'spring', 'équinoxe de printemps au nord');
  expect(seasonOf(new Date(Date.UTC(2026, 5, 21)), 45) === 'summer', 'solstice d’été au nord');
  expect(seasonOf(new Date(Date.UTC(2026, 8, 23)), 45) === 'autumn', 'équinoxe d’automne au nord');
  expect(seasonOf(new Date(Date.UTC(2026, 9, 15)), 45) === 'autumn', 'octobre au nord');
  expect(seasonOf(new Date(Date.UTC(2026, 3, 15)), 45) === 'spring', 'avril au nord');

  // The hour is the one on the rider's device, minutes included — not a solar
  // hour that would disagree with the phone's clock.
  const evening = new Date(2026, 5, 15, 19, 30, 0);
  expect(
    Math.abs(deviceHour(evening) - 19.5) < 1e-9,
    `heure de l’appareil ${deviceHour(evening)} au lieu de 19,5`,
  );
  const afterMidnight = new Date(2026, 5, 16, 0, 15, 0);
  expect(
    Math.abs(deviceHour(afterMidnight) - 0.25) < 1e-9,
    `heure de l’appareil ${deviceHour(afterMidnight)} au lieu de 0,25`,
  );

  // Daylight, night and the weather actually change the sky and the light.
  const day = look('clear', 'summer', 12, june);
  const night = look('clear', 'summer', 0, june);
  expect(day.sunIntensity > night.sunIntensity * 3, 'la nuit est aussi claire que le jour');
  expect(night.night > 0.9, 'minuit est compté comme le jour');
  expect(day.night < 0.05, 'midi est compté comme la nuit');
  expect(day.snowCover < 0.01, 'de la neige au sol en été');
  expect(day.skyTop !== night.skyTop, 'ciel identique de jour et de nuit');

  const fog = look('fog', 'autumn', 12, june);
  expect(fog.fogDensity > day.fogDensity * 5, 'brouillard plus clair qu\'un ciel dégagé');
  expect(fog.precipitation === 'none', 'le brouillard tombe comme de la pluie');
  expect(fog.leafTint > 0.5, "l'automne ne jaunit pas les feuilles");

  const rain = look('rain', 'summer', 12, june);
  expect(rain.precipitation === 'rain', 'la pluie ne tombe pas');
  expect(rain.sunIntensity < day.sunIntensity * 0.5, 'plein soleil sous la pluie');

  const snow = look('snow', 'winter', 12, june);
  expect(snow.precipitation === 'snow', 'la neige ne tombe pas');
  expect(snow.snowCover > 0.9, 'pas de neige au sol par temps de neige');
  expect(snow.groundTint[2] > snow.groundTint[0], 'sol d\'hiver pas froid');

  const overcast = look('overcast', 'summer', 12, june);
  expect(overcast.sunIntensity < day.sunIntensity * 0.5, 'couvert aussi lumineux que clair');
  expect(overcast.fogDensity > day.fogDensity, 'couvert sans brume');
  expect(day.cloudCover < 0.3, `ciel clair trop nuageux (${day.cloudCover})`);
  expect(overcast.cloudCover > 0.8, `ciel couvert sans nuages (${overcast.cloudCover})`);
  expect(look('cloudy', 'summer', 12, june).cloudCover > day.cloudCover, 'nuageux comme clair');

  // Open-Meteo's WMO codes land on the right sky.
  expect(weatherFromCode(0) === 'clear', 'code 0');
  expect(weatherFromCode(2) === 'cloudy', 'code 2');
  expect(weatherFromCode(3) === 'overcast', 'code 3');
  expect(weatherFromCode(45) === 'fog', 'code 45');
  expect(weatherFromCode(63) === 'rain', 'code 63');
  expect(weatherFromCode(73) === 'snow', 'code 73');
  expect(weatherFromCode(81) === 'rain', 'code 81');
  expect(weatherFromCode(95) === 'rain', 'code 95');
  expect(weatherFromCode(1) === 'clear', 'code 1');

  console.log('ambiance : OK (soleil, saisons, heure de l’appareil, ciel et codes météo)');
}
