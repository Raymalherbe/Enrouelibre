// Headless checks for the intervals.icu calendar: the week shown in the
// Connexions tab must put each planned workout on its own local day, mark
// today, and leave the other days empty. No network: only the pure helpers.

import {
  addDays,
  eventDuration,
  eventTitle,
  formatIcuDuration,
  isoDay,
  mondayOf,
  plainDescription,
  weekDays,
  type IcuEvent,
} from '../src/intervals';

export function runIntervalsChecks(): void {
  // Wednesday 2 December 2026, 10:00 local.
  const today = new Date(2026, 11, 2, 10, 0, 0);
  if (isoDay(today) !== '2026-12-02') {
    throw new Error(`connexions : jour ISO ${isoDay(today)} au lieu de 2026-12-02`);
  }

  const monday = mondayOf(today);
  if (isoDay(monday) !== '2026-11-30') {
    throw new Error(`connexions : lundi ${isoDay(monday)} au lieu de 2026-11-30`);
  }
  if (isoDay(addDays(monday, 6)) !== '2026-12-06') {
    throw new Error('connexions : la semaine ne finit pas le dimanche');
  }

  const events: IcuEvent[] = [
    {
      id: 1,
      category: 'WORKOUT',
      type: 'Ride',
      name: 'Endurance Z2',
      start_date_local: '2026-12-02T07:00:00',
      moving_time: 5400,
      icu_training_load: 62,
      description: '<p>2 h souple<br>cadence 85</p>',
    },
    {
      id: 2,
      category: 'WORKOUT',
      type: 'Ride',
      name: 'Seuil 3 x 8',
      start_date_local: '2026-12-04T08:30:00',
      planned_duration: 3600,
    },
    {
      id: 3,
      category: 'NOTE',
      name: 'Repos',
      start_date_local: '2026-12-02T09:00:00',
    },
    {
      id: 4,
      category: 'RACE',
      type: 'Ride',
      start_date_local: '2026-12-06T09:00:00',
    },
  ];

  const days = weekDays(monday, events, today);
  if (days.length !== 7) throw new Error(`connexions : ${days.length} jours au lieu de 7`);
  const byDay = new Map(days.map((day) => [day.iso, day]));

  const wednesday = byDay.get('2026-12-02')!;
  if (!wednesday.today) throw new Error('connexions : le jour du jour n’est pas marqué');
  if (wednesday.events.length !== 1 || wednesday.events[0].id !== 1) {
    throw new Error('connexions : la note du jour est comptée comme une séance');
  }
  if (byDay.get('2026-12-04')!.events.length !== 1) {
    throw new Error('connexions : la séance du vendredi est perdue');
  }
  if (byDay.get('2026-12-06')!.events.length !== 1) {
    throw new Error('connexions : la course du dimanche est perdue');
  }
  if (byDay.get('2026-12-01')!.events.length !== 0 || byDay.get('2026-12-01')!.today) {
    throw new Error('connexions : une journée vide est mal rendue');
  }

  if (eventTitle(events[3]) !== 'Ride') {
    throw new Error('connexions : une séance sans nom doit prendre son sport');
  }
  if (eventDuration(events[1]) !== 3600 || formatIcuDuration(3600) !== '1 h') {
    throw new Error('connexions : durée planifiée mal lue');
  }
  if (formatIcuDuration(5400) !== '1 h 30' || formatIcuDuration(1800) !== '30 min') {
    throw new Error('connexions : durée affichée illisible');
  }
  if (plainDescription(events[0].description) !== '2 h souple cadence 85') {
    throw new Error(`connexions : description HTML « ${plainDescription(events[0].description)} »`);
  }

  console.log(
    'connexions : OK (lundi, semaine ISO, séances par jour, aujourd’hui, notes ignorées, durées, description)',
  );
}
