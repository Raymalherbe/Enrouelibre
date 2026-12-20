// Checks for road tunnels (`tunnel=*`): the road keeps the hill over it and
// passes through a straight bore instead of climbing the DEM, the terrain
// stays the hill, the darkness ramps in from the portals, and only open ends
// get a portal frame. No browser: plain maths and a fake DEM.

import { angleDiffDeg, LocalProjection } from '../src/geo';
import { isTunnel, RoadGraph } from '../src/graph';
import { HeightField } from '../src/height';
import type { RawWay } from '../src/osm';
import { RidePhysics } from '../src/physics';
import { RideController } from '../src/ride';
import {
  TUNNEL_DARK_RAMP,
  TUNNEL_HEIGHT,
  tunnelDarknessOf,
  tunnelPointAt,
  tunnelPortals,
  tunnelSpanFor,
} from '../src/tunnels';

const PROJ = new LocalProjection(6.0303, 45.0553);
const DT = 1 / 60;

/** A ridge between x = -40 and x = 40: 30 m high at the top, ground at 100 m outside. */
const ridge = (x: number): number => 100 + 30 * Math.max(0, 1 - (x * x) / 1600);
const ground = (x: number, _z: number): number => ridge(x);

function fieldOf(height: (x: number, z: number) => number): HeightField {
  const elev = {
    sample: (lon: number, lat: number) => {
      const p = PROJ.toWorld(lon, lat);
      return height(p.x, p.z);
    },
  };
  return new HeightField(
    elev as unknown as ConstructorParameters<typeof HeightField>[0],
    PROJ,
  );
}

type WayDef = { id: number; pts: [number, number][]; tags?: Record<string, string> };

function ways(defs: WayDef[]): RawWay[] {
  return defs.map((def) => ({
    id: def.id,
    tags: def.tags ?? { highway: 'residential' },
    coords: def.pts.map(([x, z]) => PROJ.toGeo(x, z)),
  }));
}

export function runTunnelChecks(): void {
  // 1. The tag is read as a tunnel, and only as a tunnel: "no" is a plain road.
  if (!isTunnel({ tunnel: 'yes' }) || !isTunnel({ tunnel: 'building_passage' })) {
    throw new Error('tunnel : tunnel=yes/building_passage doit être un tunnel');
  }
  if (isTunnel({ tunnel: 'no' }) || isTunnel({})) {
    throw new Error('tunnel : une route sans tunnel (ou tunnel=no) ne doit pas être un tunnel');
  }

  // 2. Graph: the tunnel edge carries the flag; the approaches do not.
  const defs: WayDef[] = [
    { id: 50, pts: [[-100, 0], [-60, 0]] },
    { id: 51, pts: [[-60, 0], [0, 0], [60, 0]], tags: { highway: 'secondary', tunnel: 'yes' } },
    { id: 52, pts: [[60, 0], [100, 0]] },
  ];
  const graph = RoadGraph.build(ways(defs), PROJ);
  const bore = graph.edges.find((edge) => edge.wayId === 51);
  if (!bore || !bore.tunnel) throw new Error('tunnel : la route tunnel=yes n’est pas marquée comme tunnel');
  if (graph.edges.filter((edge) => edge.tunnel).length !== 1) {
    throw new Error('tunnel : une seule route doit porter le drapeau tunnel');
  }
  const ends = tunnelPortals(graph, bore);
  if (!ends.a || !ends.b) throw new Error('tunnel : les deux extrémités doivent être des portails');

  // A tunnel split in two edges keeps a single opening at each outer end.
  const chained = RoadGraph.build(
    ways([
      { id: 60, pts: [[-60, 0], [0, 0]], tags: { highway: 'secondary', tunnel: 'yes' } },
      { id: 61, pts: [[0, 0], [60, 0]], tags: { highway: 'secondary', tunnel: 'yes' } },
    ]),
    PROJ,
  );
  const first = chained.edges.find((edge) => edge.wayId === 60)!;
  const second = chained.edges.find((edge) => edge.wayId === 61)!;
  const firstEnds = tunnelPortals(chained, first);
  const secondEnds = tunnelPortals(chained, second);
  if (!firstEnds.a || firstEnds.b || secondEnds.a || !secondEnds.b) {
    throw new Error('tunnel : un tunnel en deux tronçons doit garder un seul portail par bout');
  }

  // 3. The bore is a straight floor between the portals, whatever the hill.
  const span = tunnelSpanFor(bore, ground, ends.a, ends.b);
  if (!span) throw new Error('tunnel : aucun boyau calculé');
  for (let i = 0; i < span.pts.length; i++) {
    if (Math.abs(span.ys[i] - 100) > 0.05) {
      throw new Error(`tunnel : plancher à ${span.ys[i].toFixed(1)} m au lieu de 100 m`);
    }
  }
  const mid = tunnelPointAt(span, 0, 0);
  if (!mid || Math.abs(mid.y - 100) > 0.05) {
    throw new Error(`tunnel : plancher au milieu à ${String(mid?.y)} m, attendu 100 m`);
  }
  if (span.halfWidth < bore.width / 2 + 0.5) {
    throw new Error('tunnel : le boyau doit contenir la chaussée et un trottoir');
  }

  // 4. Height field: the terrain keeps the hill, the tunnel edge rides the floor.
  const hf = fieldOf(ground);
  hf.setTunnels([span]);
  if (Math.abs((hf.groundAt(0, 0) ?? 0) - 130) > 0.2) {
    throw new Error(`tunnel : le MNT ne garde pas la colline (${String(hf.groundAt(0, 0))} m)`);
  }
  if (Math.abs((hf.terrainAt(0, 0) ?? 0) - 130) > 0.2) {
    throw new Error(`tunnel : le terrain a été creusé sur le tunnel (${String(hf.terrainAt(0, 0))} m)`);
  }
  const onBore = hf.at(0, 0, bore.id);
  if (onBore === null || Math.abs(onBore - 100) > 0.05) {
    throw new Error(`tunnel : plancher lu à ${String(onBore)} m par le vélo, attendu 100 m`);
  }
  if (Math.abs((hf.at(-80, 0) ?? 0) - 100) > 0.05) {
    throw new Error('tunnel : la route d’approche doit garder son niveau');
  }
  const beside = hf.at(0, 25, bore.id);
  if (beside === null || beside < 110) {
    throw new Error(`tunnel : à 25 m de l’axe, la hauteur devrait être la colline (${String(beside)} m)`);
  }
  if (hf.tunnelDarknessAt(0, 0) < 0.99) {
    throw new Error('tunnel : le milieu du boyau doit être dans le noir');
  }

  // 5. Darkness ramps in from the portal and stays 0 outside the tube.
  if (tunnelDarknessOf([span], -60, 0) > 0.001) {
    throw new Error('tunnel : l’entrée du portail ne doit pas être dans le noir');
  }
  const halfway = tunnelDarknessOf([span], -60 + TUNNEL_DARK_RAMP / 2, 0);
  if (!(halfway > 0.2 && halfway < 0.8)) {
    throw new Error(`tunnel : l’obscurité doit monter progressivement (${halfway.toFixed(2)} à mi-pente)`);
  }
  if (tunnelDarknessOf([span], 0, 25) !== 0) {
    throw new Error('tunnel : hors du boyau, l’obscurité doit rester nulle');
  }
  const short = { ...span, length: 12, portalB: true, portalA: true };
  if (tunnelDarknessOf([short], 0, 0, 9) >= 0.99 && span.length < 2 * TUNNEL_DARK_RAMP) {
    // Only long bores may go fully dark; a 12 m passage keeps a portal in sight.
    throw new Error('tunnel : un passage court ne doit pas être complètement noir');
  }

  // 6. Ride through: the bike crosses the ridge at floor level, not over the hill.
  const crossing = (heightField: HeightField): { min: number; max: number } => {
    const physics = new RidePhysics();
    physics.running = true;
    physics.targetMode = true;
    physics.targetSpeedKmh = 20;
    physics.speed = 6;
    const ride = new RideController(graph, heightField, physics, {
      onIntersection: () => {},
      onIntersectionCleared: () => {},
      onRoadChanged: () => {},
    });
    const near = graph.nearest({ x: -90, z: 0 });
    if (!near) throw new Error('tunnel : aucune route au départ');
    const dir: 1 | -1 = Math.abs(angleDiffDeg(near.pose.bearing, 90)) < 90 ? 1 : -1;
    ride.startAt(near.edgeId, near.s, dir);
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < Math.round(32 / DT); i++) {
      if (ride.awaitingChoice) ride.take(0);
      physics.update(DT, 0, 100);
      const pose = ride.update(DT);
      if (Math.abs(pose.x) < 50) {
        min = Math.min(min, pose.altitude);
        max = Math.max(max, pose.altitude);
      }
    }
    return { min, max };
  };

  const withBore = crossing(hf);
  const withoutBore = crossing(fieldOf(ground));
  if (withBore.min < 99.4 || withBore.max > 101.2) {
    throw new Error(
      `tunnel : le vélo varie de ${withBore.min.toFixed(1)} à ${withBore.max.toFixed(1)} m dans le boyau, attendu ~100 m`,
    );
  }
  if (withoutBore.max < 110) {
    throw new Error(
      `tunnel : référence sans boyau à ${withoutBore.max.toFixed(1)} m, le banc de test ne prouve rien`,
    );
  }

  console.log(
    `tunnels : OK (plancher à ${onBore.toFixed(1)} m sous une colline à 130 m, hauteur libre ${TUNNEL_HEIGHT.toFixed(1)} m, ` +
      `vélo de ${withBore.min.toFixed(1)} à ${withBore.max.toFixed(1)} m, ${withoutBore.max.toFixed(1)} m sans boyau, ` +
      `obscurité à mi-portail ${halfway.toFixed(2)})`,
  );
}
