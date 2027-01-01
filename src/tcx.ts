// Ride export for Garmin: a TCX file (Training Center Database v2), the format
// Garmin Connect imports as a recorded activity — the virtual ride "En roue
// libre", with its track, its altitude and, point by point, the heart rate,
// the watts and the cadence when the ride kept them.
//
// Everything is XML written here, by hand: no dependency, and the file stays
// small enough to send from a phone.

import { heartRateStats, TrackPoint } from './gpx';
import { garminTitle } from './fit';

export interface TcxRide {
  /** Ride name, shown by Garmin Connect. */
  name: string;
  points: readonly TrackPoint[];
  /** Ride start, milliseconds since the epoch. */
  start: number;
  /** Moving time, seconds. */
  duration: number;
  /** Metres. */
  distance: number;
  elevationGain: number;
  avgPower: number;
  /** Average cadence of the ride, in rpm; the lap carries it as its Cadence. */
  avgCadence?: number;
  maxSpeed: number;
}

/** How the app signs its activities: "En roue libre" is the virtual ride. */
export const TCX_CREATOR = 'En roue libre';

function escapeXml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
      })[char] ?? char,
  );
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Energy of the ride, in kcal: a kilojoule of work is about a kcal burnt. */
function calories(avgPower: number, duration: number): number {
  return Math.max(0, Math.round((avgPower * duration) / 1000));
}

/**
 * The whole activity in one lap: Garmin accepts a lap per track, but a
 * free ride has none, and one lap keeps every tool that reads the file happy.
 */
export function toTcx(ride: TcxRide): string {
  const points = ride.points;
  const first = points.length > 0 ? points[0].time : ride.start;
  const heart = heartRateStats(points);
  const cadence = ride.avgCadence !== undefined && ride.avgCadence > 0 ? Math.round(ride.avgCadence) : null;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<TrainingCenterDatabase',
    '  xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"',
    '  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    '  xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2"',
    '  xsi:schemaLocation="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2 http://www.garmin.com/xmlschemas/TrainingCenterDatabasev2.xsd">',
    '  <Activities>',
    '    <Activity Sport="Biking">',
    `      <Id>${iso(first)}</Id>`,
    `      <Lap StartTime="${iso(first)}">`,
    `        <TotalTimeSeconds>${Math.max(1, Math.round(ride.duration))}</TotalTimeSeconds>`,
    `        <DistanceMeters>${ride.distance.toFixed(1)}</DistanceMeters>`,
    `        <MaximumSpeed>${ride.maxSpeed.toFixed(2)}</MaximumSpeed>`,
    `        <Calories>${calories(ride.avgPower, ride.duration)}</Calories>`,
  ];
  // Schema order of a Lap: Calories, AverageHeartRateBpm, MaximumHeartRateBpm,
  // Intensity, Cadence, TriggerMethod, Track, Notes, Extensions. A strict
  // reader (Garmin Connect among them) rejects the file in another order.
  if (heart) {
    lines.push('        <AverageHeartRateBpm>');
    lines.push(`          <Value>${heart.avg}</Value>`);
    lines.push('        </AverageHeartRateBpm>');
    lines.push('        <MaximumHeartRateBpm>');
    lines.push(`          <Value>${heart.max}</Value>`);
    lines.push('        </MaximumHeartRateBpm>');
  }
  lines.push('        <Intensity>Active</Intensity>');
  if (cadence !== null) lines.push(`        <Cadence>${Math.min(254, cadence)}</Cadence>`);
  lines.push('        <TriggerMethod>Manual</TriggerMethod>');
  lines.push('        <Track>');

  for (const point of points) {
    lines.push('          <Trackpoint>');
    lines.push(`            <Time>${iso(point.time)}</Time>`);
    lines.push('            <Position>');
    lines.push(`              <LatitudeDegrees>${point.lat.toFixed(6)}</LatitudeDegrees>`);
    lines.push(`              <LongitudeDegrees>${point.lon.toFixed(6)}</LongitudeDegrees>`);
    lines.push('            </Position>');
    lines.push(`            <AltitudeMeters>${point.ele.toFixed(1)}</AltitudeMeters>`);
    if (point.heartRate !== undefined && point.heartRate > 0) {
      lines.push('            <HeartRateBpm>');
      lines.push(`              <Value>${Math.min(254, Math.round(point.heartRate))}</Value>`);
      lines.push('            </HeartRateBpm>');
    }
    if (point.cadence !== undefined) {
      lines.push(`            <Cadence>${Math.min(254, Math.round(point.cadence))}</Cadence>`);
    }
    if (point.power !== undefined) {
      lines.push('            <Extensions>');
      lines.push('              <ns3:TPX>');
      lines.push(`                <ns3:Watts>${Math.round(point.power)}</ns3:Watts>`);
      lines.push('              </ns3:TPX>');
      lines.push('            </Extensions>');
    }
    lines.push('          </Trackpoint>');
  }

  lines.push('        </Track>');
  lines.push('        <Extensions>');
  lines.push('          <ns3:LX>');
  lines.push(`            <ns3:AvgWatts>${Math.round(ride.avgPower)}</ns3:AvgWatts>`);
  lines.push('          </ns3:LX>');
  lines.push('        </Extensions>');
  lines.push('      </Lap>');
  // The schema fixes the order of an Activity: Id, Lap, Notes, Training,
  // Creator, Extensions. Notes before Creator, or a strict reader (Garmin
  // Connect among them) rejects the whole file.
  lines.push(`      <Notes>${escapeXml(ride.name || garminTitle())}</Notes>`);
  lines.push('      <Creator xsi:type="Device_t">');
  lines.push(`        <Name>${escapeXml(TCX_CREATOR)}</Name>`);
  lines.push('        <UnitId>0</UnitId>');
  lines.push('        <ProductID>0</ProductID>');
  lines.push('        <Version>');
  lines.push('          <VersionMajor>1</VersionMajor>');
  lines.push('          <VersionMinor>0</VersionMinor>');
  lines.push('        </Version>');
  lines.push('      </Creator>');
  lines.push('    </Activity>');
  lines.push('  </Activities>');
  lines.push('</TrainingCenterDatabase>');
  lines.push('');
  return lines.join('\n');
}

/** e.g. `EnRoueLibre sortie virtuelle — Le Poiré 2026-12-04 1030.tcx`, in UTC like the track. */
export function tcxFileName(time: number, place?: string | null): string {
  const stamp = iso(time);
  const base = `${garminTitle(place)} ${stamp.slice(0, 10)} ${stamp.slice(11, 16).replace(':', '')}.tcx`;
  return base.replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim();
}
