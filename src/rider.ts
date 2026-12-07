// The rider's own settings: weight, height, kit colours and wheel size. They are
// kept on the phone and drive both the 3D cyclist and the physics (mass, wheel
// circumference for the cadence), so the model and the numbers agree.

import { clamp } from './geo';

export interface WheelSize {
  id: string;
  label: string;
  /** Rolling circumference in millimetres, the value bike computers use. */
  circumferenceMm: number;
}

export const WHEEL_SIZES: readonly WheelSize[] = [
  { id: '700x25', label: '700 × 25 — route', circumferenceMm: 2110 },
  { id: '700x32', label: '700 × 32 — gravel', circumferenceMm: 2155 },
  { id: '650bx47', label: '650 B × 47 — 27,5"', circumferenceMm: 2100 },
  { id: '26x2', label: '26 × 2,0 — VTT', circumferenceMm: 2055 },
  { id: '29x2.3', label: '29 × 2,3 — VTT', circumferenceMm: 2300 },
];

export interface RiderProfile {
  /** Rider only, in kilograms: the bike and gear are added for the physics. */
  weightKg: number;
  heightCm: number;
  /** Functional threshold power, in watts: the reference of the power zones. */
  ftpW: number;
  /** Max heart rate, in bpm: the five heart-rate zones are cut from it. */
  fcMax: number;
  jersey: string;
  shorts: string;
  socks: string;
  shoes: string;
  frame: string;
  /** Rims and spokes. */
  rim: string;
  /** Hair at the nape, 0 (rasé) to 100 (long); and its colour. */
  hairLength: number;
  hairColour: string;
  /** Beard, 0 (rasé de près) to 100 (barbe pleine); and its colour. */
  beardLength: number;
  beardColour: string;
  /** Sunglasses, worn or not, and their frame colour. */
  glasses: boolean;
  glassesColour: string;
  wheelSize: string;
  /** Rim height in millimetres: a shallow climbing rim to a deep aero one. */
  rimDepthMm: number;
}

export const DEFAULT_RIDER: RiderProfile = {
  weightKg: 75,
  heightCm: 178,
  ftpW: 250,
  fcMax: 190,
  jersey: '#2f6fd0',
  shorts: '#141a24',
  socks: '#f2f4f7',
  shoes: '#e6e9ee',
  frame: '#e7eaee',
  rim: '#20242a',
  hairLength: 40,
  hairColour: '#2b2119',
  beardLength: 0,
  beardColour: '#2b2119',
  glasses: true,
  glassesColour: '#141a20',
  wheelSize: '700x25',
  rimDepthMm: 45,
};

export const RIDER_STORAGE = 'enrouelibre.rider';

/** Height the model was drawn for: every other height scales the body from it. */
export const REFERENCE_HEIGHT_CM = 178;

const HEX = /^#[0-9a-f]{6}$/i;

function hexColour(value: unknown, fallback: string): string {
  return typeof value === 'string' && HEX.test(value.trim()) ? value.trim().toLowerCase() : fallback;
}

function number(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? clamp(Math.round(value), min, max)
    : fallback;
}

/** Any stored or half-filled profile becomes a complete, valid one. */
export function normalizeRider(raw: Partial<RiderProfile> | null | undefined): RiderProfile {
  const source = raw ?? {};
  const wheelSize = WHEEL_SIZES.some((size) => size.id === source.wheelSize)
    ? String(source.wheelSize)
    : DEFAULT_RIDER.wheelSize;
  return {
    weightKg: number(source.weightKg, DEFAULT_RIDER.weightKg, 35, 160),
    heightCm: number(source.heightCm, DEFAULT_RIDER.heightCm, 130, 215),
    ftpW: number(source.ftpW, DEFAULT_RIDER.ftpW, 80, 600),
    fcMax: number(source.fcMax, DEFAULT_RIDER.fcMax, 120, 230),
    jersey: hexColour(source.jersey, DEFAULT_RIDER.jersey),
    shorts: hexColour(source.shorts, DEFAULT_RIDER.shorts),
    socks: hexColour(source.socks, DEFAULT_RIDER.socks),
    shoes: hexColour(source.shoes, DEFAULT_RIDER.shoes),
    frame: hexColour(source.frame, DEFAULT_RIDER.frame),
    rim: hexColour(source.rim, DEFAULT_RIDER.rim),
    hairLength: number(source.hairLength, DEFAULT_RIDER.hairLength, 0, 100),
    hairColour: hexColour(source.hairColour, DEFAULT_RIDER.hairColour),
    beardLength: number(source.beardLength, DEFAULT_RIDER.beardLength, 0, 100),
    beardColour: hexColour(source.beardColour, DEFAULT_RIDER.beardColour),
    glasses: typeof source.glasses === 'boolean' ? source.glasses : DEFAULT_RIDER.glasses,
    glassesColour: hexColour(source.glassesColour, DEFAULT_RIDER.glassesColour),
    wheelSize,
    rimDepthMm: number(source.rimDepthMm, DEFAULT_RIDER.rimDepthMm, 15, 65),
  };
}

export function wheelOf(profile: RiderProfile): WheelSize {
  return WHEEL_SIZES.find((size) => size.id === profile.wheelSize) ?? WHEEL_SIZES[0];
}

/** Wheel radius in metres, from the rolling circumference. */
export function wheelRadiusM(profile: RiderProfile): number {
  return wheelOf(profile).circumferenceMm / 1000 / (2 * Math.PI);
}

/** Factor applied to the body drawn for `REFERENCE_HEIGHT_CM`. */
export function bodyScale(profile: RiderProfile): number {
  return clamp(profile.heightCm / REFERENCE_HEIGHT_CM, 0.8, 1.15);
}

/**
 * The five heart-rate zones, cut from the max heart rate on the usual 50 to
 * 100 % bands. They are shown in the Utilisateur tab and give the estimated
 * heart target of a power block when no belt measures the real one.
 */
export interface HrZone {
  name: string;
  low: number;
  high: number;
}

export function hrZones(fcMax: number): HrZone[] {
  const bands = [0.5, 0.6, 0.7, 0.8, 0.9, 1];
  return bands.slice(0, 5).map((low, index) => ({
    name: `Z${index + 1}`,
    low: Math.round(fcMax * low),
    high: Math.round(fcMax * bands[index + 1]),
  }));
}

/** Bike + shoes + helmet + bottles: what the physics adds to the rider. */
export const BIKE_MASS_KG = 9;

export function loadRider(storage: Storage | null = safeStorage()): RiderProfile {
  try {
    const raw = storage?.getItem(RIDER_STORAGE);
    if (!raw) return { ...DEFAULT_RIDER };
    return normalizeRider(JSON.parse(raw) as Partial<RiderProfile>);
  } catch {
    return { ...DEFAULT_RIDER };
  }
}

export function saveRider(profile: RiderProfile, storage: Storage | null = safeStorage()): void {
  try {
    storage?.setItem(RIDER_STORAGE, JSON.stringify(profile));
  } catch {
    /* navigation privée : le profil ne vit que le temps de la session */
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
