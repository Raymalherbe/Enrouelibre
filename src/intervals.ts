// intervals.icu: the athlete's calendar read straight from the browser.
//
// A personal API key is enough (Basic auth, username `API_KEY`, password the
// key) and intervals.icu answers with CORS headers, so nothing passes through a
// server of ours. Athlete id `0` means "the athlete the key belongs to", so the
// key is the only thing to ask for. The key stays in the phone's local storage.

/** A power target of one workout block, as intervals.icu writes it. */
export interface IcuWorkoutPower {
  value?: number;
  start?: number;
  end?: number;
  /** `%ftp`, `power_zone`, `w`… */
  units?: string;
}

/** A heart-rate target of one workout block, as intervals.icu writes it. */
export interface IcuWorkoutHr {
  value?: number;
  start?: number;
  end?: number;
  /** `hr_zone`, `%lthr`, `%hr`, `bpm`… */
  units?: string;
}

export interface IcuWorkoutCadence {
  value?: number;
  start?: number;
  end?: number;
  units?: string;
}

/** One block of a structured workout (a ramp, a steady block, a repeat group). */
export interface IcuWorkoutStep {
  duration?: number;
  distance?: number;
  power?: IcuWorkoutPower;
  /** The same target resolved in watts (`resolve=true`). */
  _power?: IcuWorkoutPower;
  hr?: IcuWorkoutHr;
  /** The same target resolved in bpm (`resolve=true`). */
  _hr?: IcuWorkoutHr;
  cadence?: IcuWorkoutCadence;
  reps?: number;
  steps?: IcuWorkoutStep[];
  text?: string;
  warmup?: boolean;
  ramp?: boolean;
}

export interface IcuWorkoutDoc {
  steps?: IcuWorkoutStep[];
  duration?: number;
  target?: string;
  /** The athlete's FTP used for % targets (`resolve=true`). */
  ftp?: number;
}

export interface IcuSportSettings {
  /** `Ride`, `EBikeRide`, `VirtualRide`… */
  types?: string[];
  ftp?: number;
  max_hr?: number;
  lthr?: number;
  weight?: number;
}

/** The athlete's own numbers, as intervals.icu knows them. */
export interface IcuAthlete {
  ftp: number | null;
  maxHr: number | null;
  weightKg: number | null;
}

interface IcuAthleteResponse {
  icu_ftp?: number;
  weight?: number;
  icu_hr_zones?: number[];
  sportSettings?: IcuSportSettings[];
}

export interface IcuEvent {
  id?: number | string;
  start_date_local?: string;
  category?: string;
  type?: string;
  name?: string;
  description?: string;
  moving_time?: number;
  planned_duration?: number;
  elapsed_time?: number;
  icu_training_load?: number;
  icu_ftp?: number;
  distance?: number;
  /** Structured session: the blocks the ride follows. */
  workout_doc?: IcuWorkoutDoc;
}

export const ICU_API = 'https://intervals.icu/api/v1';
export const ICU_KEY_STORAGE = 'enrouelibre.icu-key';

/** Local date as `2026-12-03`, the format every interval query uses. */
export function isoDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** Monday of the week holding `date`, at local midnight. */
export function mondayOf(date: Date): Date {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  copy.setDate(copy.getDate() - ((copy.getDay() + 6) % 7));
  return copy;
}

export function addDays(date: Date, days: number): Date {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  copy.setDate(copy.getDate() + days);
  return copy;
}

export interface IcuDay {
  iso: string;
  /** `lun. 1 déc.` */
  label: string;
  today: boolean;
  events: IcuEvent[];
}

/** Planned workouts and races: the entries a ride can follow. */
export function isTraining(event: IcuEvent): boolean {
  const category = (event.category ?? 'WORKOUT').toUpperCase();
  return category === 'WORKOUT' || category === 'RACE';
}

export function eventTitle(event: IcuEvent): string {
  const name = event.name?.trim();
  return name && name.length > 0 ? name : (event.type ?? 'Séance');
}

/** `1 h 30`, `45 min`, or null when intervals.icu gives no duration. */
export function formatIcuDuration(seconds: number | undefined): string | null {
  if (!seconds || seconds <= 0) return null;
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${String(rest).padStart(2, '0')}`;
}

export function eventDuration(event: IcuEvent): number | undefined {
  return event.moving_time ?? event.planned_duration ?? event.elapsed_time;
}

/** One week of days, Monday first, each keeping the events planned that day. */
export function weekDays(
  weekStart: Date,
  events: readonly IcuEvent[],
  today: Date = new Date(),
): IcuDay[] {
  const todayIso = isoDay(today);
  return Array.from({ length: 7 }, (_, index) => {
    const date = addDays(weekStart, index);
    const iso = isoDay(date);
    return {
      iso,
      label: date.toLocaleDateString('fr-FR', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
      }),
      today: iso === todayIso,
      events: events.filter(
        (event) => isTraining(event) && (event.start_date_local ?? '').slice(0, 10) === iso,
      ),
    };
  });
}

/** Workout descriptions arrive as HTML: readable text only. */
export function plainDescription(html: string | undefined): string {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li)>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The athlete's FTP, max heart rate and weight, so the Utilisateur tab can be
 * filled from intervals.icu instead of by hand. The Ride sport settings win
 * over the account defaults: that is where the bike FTP lives.
 */
export async function fetchIcuAthlete(key: string): Promise<IcuAthlete> {
  const response = await fetch(`${ICU_API}/athlete/0`, {
    headers: {
      Authorization: `Basic ${btoa(`API_KEY:${key}`)}`,
      Accept: 'application/json',
    },
  });
  if (response.status === 401) throw new Error('clé API refusée');
  if (!response.ok) throw new Error(`intervals.icu a répondu ${response.status}`);
  const data = (await response.json()) as IcuAthleteResponse;
  const sports = Array.isArray(data.sportSettings) ? data.sportSettings : [];
  const ride =
    sports.find((sport) => (sport.types ?? []).some((type) => /ride|bike|cycl/i.test(type))) ??
    sports[0];
  const zones = Array.isArray(data.icu_hr_zones)
    ? data.icu_hr_zones.filter((value) => Number.isFinite(value))
    : [];
  const positive = (value: number | undefined) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  return {
    ftp: positive(ride?.ftp) ?? positive(data.icu_ftp),
    maxHr: positive(ride?.max_hr) ?? (zones.length > 0 ? Math.round(zones[zones.length - 1]) : null),
    weightKg: positive(ride?.weight) ?? positive(data.weight),
  };
}

/**
 * The planned workouts of one week. Throws a readable French message: a refused
 * key is told apart from a network failure, since the fix is not the same.
 */
export async function fetchIcuEvents(
  key: string,
  oldest: string,
  newest: string,
): Promise<IcuEvent[]> {
  const response = await fetch(
    // `resolve=true` asks intervals.icu for the target watts and the FTP
    // itself, so the ride does not have to guess them from the percentages.
    `${ICU_API}/athlete/0/events?oldest=${oldest}&newest=${newest}&resolve=true`,
    {
      headers: {
        Authorization: `Basic ${btoa(`API_KEY:${key}`)}`,
        Accept: 'application/json',
      },
    },
  );
  if (response.status === 401) throw new Error('clé API refusée');
  if (!response.ok) throw new Error(`intervals.icu a répondu ${response.status}`);
  const data: unknown = await response.json();
  if (!Array.isArray(data)) throw new Error('réponse inattendue d’intervals.icu');
  return data as IcuEvent[];
}
