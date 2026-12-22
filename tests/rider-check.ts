// Headless checks for the rider profile: values kept sane when read back from
// storage, the wheel circumference and height scale, the 3D model following the
// colours and the wheel size, and the physics using the mass and the wheel.

import * as THREE from 'three';
import { Cyclist, standTarget } from '../src/cyclist';
import { RidePhysics } from '../src/physics';
import {
  BIKE_MASS_KG,
  bodyScale,
  DEFAULT_RIDER,
  normalizeRider,
  wheelOf,
  wheelRadiusM,
} from '../src/rider';

function ride(physics: RidePhysics, seconds: number): void {
  physics.running = true;
  for (let t = 0; t < seconds; t += 1 / 60) physics.update(1 / 60, 4, 100);
}

export function runRiderChecks(): void {
  // A stored profile is trusted only after normalisation.
  const empty = normalizeRider(null);
  if (empty.weightKg !== DEFAULT_RIDER.weightKg || empty.wheelSize !== DEFAULT_RIDER.wheelSize) {
    throw new Error('cycliste : profil vide mal rempli');
  }
  const odd = normalizeRider({
    weightKg: 500,
    heightCm: 20,
    jersey: 'bleu',
    shorts: '#ABCDEF',
    wheelSize: 'pas-une-roue',
  });
  if (odd.weightKg !== 160 || odd.heightCm !== 130) {
    throw new Error(`cycliste : poids/taille non bornés (${odd.weightKg} kg, ${odd.heightCm} cm)`);
  }
  if (odd.jersey !== DEFAULT_RIDER.jersey) {
    throw new Error(`cycliste : couleur invalide acceptée « ${odd.jersey} »`);
  }
  if (odd.shorts !== '#abcdef') {
    throw new Error(`cycliste : couleur valide rejetée « ${odd.shorts} »`);
  }
  if (odd.wheelSize !== DEFAULT_RIDER.wheelSize) {
    throw new Error(`cycliste : taille de roue inconnue acceptée « ${odd.wheelSize} »`);
  }

  const radius = wheelRadiusM(DEFAULT_RIDER);
  const expected = 2110 / 1000 / (2 * Math.PI);
  if (Math.abs(radius - expected) > 1e-9) {
    throw new Error(`cycliste : rayon ${radius} m au lieu de ${expected}`);
  }
  if (wheelOf({ ...DEFAULT_RIDER, wheelSize: '29x2.3' }).circumferenceMm !== 2300) {
    throw new Error('cycliste : 29 × 2,3 non reconnue');
  }
  if (Math.abs(bodyScale({ ...DEFAULT_RIDER, heightCm: 178 }) - 1) > 1e-9) {
    throw new Error('cycliste : la taille de référence ne donne pas une échelle de 1');
  }
  if (bodyScale({ ...DEFAULT_RIDER, heightCm: 130 }) >= bodyScale({ ...DEFAULT_RIDER, heightCm: 200 })) {
    throw new Error('cycliste : la taille ne change pas l’échelle du corps');
  }

  // Weight goes into the physics: the same effort moves a heavy rider less.
  const light = new RidePhysics();
  light.mass = 70 + BIKE_MASS_KG;
  ride(light, 20);
  const heavy = new RidePhysics();
  heavy.mass = 110 + BIKE_MASS_KG;
  ride(heavy, 20);
  if (light.distance <= heavy.distance) {
    throw new Error(
      `cycliste : le poids ne change pas la vitesse (${light.distance.toFixed(1)} m vs ${heavy.distance.toFixed(1)} m)`,
    );
  }

  // A bigger wheel turns slower, so the cadence drops for the same speed.
  const small = new RidePhysics();
  small.mass = 84;
  small.wheelCirc = 2.055;
  ride(small, 20);
  const big = new RidePhysics();
  big.mass = 84;
  big.wheelCirc = 2.3;
  ride(big, 20);
  if (small.cadence <= big.cadence) {
    throw new Error(
      `cycliste : la taille de roue ne change pas la cadence (${small.cadence.toFixed(1)} vs ${big.cadence.toFixed(1)})`,
    );
  }

  // The model wears the chosen colours and the chosen wheels.
  const profile = normalizeRider({ jersey: '#123456', shorts: '#654321', wheelSize: '26x2' });
  const cyclist = new Cyclist(profile);
  const colours = new Set<string>();
  let meshes = 0;
  cyclist.group.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      meshes++;
      const material = obj.material as THREE.MeshStandardMaterial;
      if (material?.color) colours.add(material.color.getHexString());
    }
  });
  if (meshes < 40) throw new Error(`cycliste : ${meshes} pièces seulement`);
  if (!colours.has('123456') || !colours.has('654321')) {
    throw new Error(`cycliste : les couleurs du profil ne sont pas appliquées (${[...colours].join(', ')})`);
  }
  if (Math.abs(cyclist.wheelRadius - 2055 / 1000 / (2 * Math.PI)) > 1e-9) {
    throw new Error(`cycliste : rayon de roue ${cyclist.wheelRadius} m`);
  }

  // Colours are repainted in place: dragging a colour picker must not rebuild
  // the model, and only the height or the wheel size may.
  cyclist.setColours({ ...profile, jersey: '#ff8800' });
  let repainted = 0;
  let pieces = 0;
  cyclist.group.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      pieces++;
      const material = obj.material as THREE.MeshStandardMaterial;
      if (material?.color?.getHexString() === 'ff8800') repainted++;
    }
  });
  if (repainted === 0) throw new Error('cycliste : les couleurs ne se repeignent pas sur place');
  if (pieces !== meshes) {
    throw new Error(`cycliste : le repeint a changé le modèle (${meshes} → ${pieces} pièces)`);
  }
  if (!cyclist.matchesGeometry({ ...profile, jersey: '#ff8800' })) {
    throw new Error('cycliste : une couleur déclenche une reconstruction');
  }
  // Weight now thickens the body, so it has to go through a rebuild.
  if (cyclist.matchesGeometry({ ...profile, weightKg: 60 })) {
    throw new Error('cycliste : un changement de poids ne reconstruit pas le modèle');
  }
  if (cyclist.matchesGeometry({ ...profile, wheelSize: '700x32' })) {
    throw new Error('cycliste : un changement de roue ne reconstruit pas le modèle');
  }

  // Danseuse : assis en croisière sur le plat, debout dans les rampes et sur
  // les efforts appuyés, avec les hanches levées et le buste penché en avant.
  if (standTarget(0, 160) !== 0) {
    throw new Error(`cycliste : debout à plat à 160 W (${standTarget(0, 160)})`);
  }
  if (standTarget(-5, 300) !== 0) {
    throw new Error(`cycliste : debout en descente (${standTarget(-5, 300)})`);
  }
  if (standTarget(3, 160) < 0.2) {
    throw new Error(`cycliste : reste assis dans une rampe à 3 % (${standTarget(3, 160)})`);
  }
  if (standTarget(5, 160) < 0.75) {
    throw new Error(`cycliste : pas assez debout dans une rampe à 5 % (${standTarget(5, 160)})`);
  }
  if (standTarget(7, 160) < 1) {
    throw new Error(`cycliste : pas debout à fond dans une rampe à 7 % (${standTarget(7, 160)})`);
  }
  if (standTarget(0, 360) < 0.8) {
    throw new Error(`cycliste : reste assis à 360 W à plat (${standTarget(0, 360)})`);
  }
  if (standTarget(0, 260) < 0.3) {
    throw new Error(`cycliste : reste assis à 260 W à plat (${standTarget(0, 260)})`);
  }
  const seated = new Cyclist(DEFAULT_RIDER);
  for (let i = 0; i < 180; i++) {
    seated.update(1 / 60, 8, i * 0.1, 0, 0, 0, true, false, 90);
  }
  const standing = new Cyclist(DEFAULT_RIDER);
  for (let i = 0; i < 180; i++) {
    standing.update(1 / 60, 8, i * 0.1, 0, 0, 1, true, false, 90);
  }
  const standPose = (standing as unknown as { stand: number; upper: THREE.Group }).stand;
  const standUpper = (standing as unknown as { upper: THREE.Group }).upper;
  const seatUpper = (seated as unknown as { upper: THREE.Group }).upper;
  if (standPose < 0.98) {
    throw new Error(`cycliste : la danseuse ne monte pas (${standPose.toFixed(2)})`);
  }
  if (standUpper.position.y - seatUpper.position.y < 0.08) {
    throw new Error(
      `cycliste : les hanches ne se lèvent pas assez en danseuse (${(standUpper.position.y - seatUpper.position.y).toFixed(2)} m)`,
    );
  }
  // En danseuse le buste se redresse : le torse, construit penché en avant,
  // bascule vers l'arrière (tilt positif), sans se renverser.
  if (standUpper.rotation.x < 0.2) {
    throw new Error(
      `cycliste : le buste ne se redresse pas assez en danseuse (${standUpper.rotation.x.toFixed(2)} rad)`,
    );
  }
  if (standUpper.rotation.x > 0.36) {
    throw new Error(
      `cycliste : le buste se renverse en arrière en danseuse (${standUpper.rotation.x.toFixed(2)} rad)`,
    );
  }
  // La tête monte avec le buste : elle reste au-dessus de sa position assise.
  const headY = (c: Cyclist) => {
    c.group.updateMatrixWorld(true);
    return (c as unknown as { head: THREE.Group }).head.getWorldPosition(new THREE.Vector3()).y;
  };
  if (headY(standing) - headY(seated) < 0.12) {
    throw new Error(
      `cycliste : la tête ne monte pas assez en danseuse (${(headY(standing) - headY(seated)).toFixed(2)} m)`,
    );
  }
  // The handlebar camera reads the frame's roll and pitch from the cyclist:
  // in a bend the handlebar leans, on a slope it pitches.
  const leaned = new Cyclist(DEFAULT_RIDER);
  for (let i = 0; i < 120; i++) {
    leaned.update(1 / 60, 8, i * 0.1, 0.3, 0.12, 0, true, false, 90);
  }
  if (Math.abs(leaned.barRoll) < 0.2) {
    throw new Error(`cycliste : la vue guidon ne lit pas l'inclinaison (${leaned.barRoll.toFixed(2)} rad)`);
  }
  if (Math.abs(leaned.barPitch) < 0.08) {
    throw new Error(`cycliste : la vue guidon ne lit pas la pente (${leaned.barPitch.toFixed(2)} rad)`);
  }
  leaned.dispose();

  // A taller rider is actually taller on screen.
  const short = new Cyclist({ ...profile, heightCm: 150 });
  const tall = new Cyclist({ ...profile, heightCm: 205 });
  const shortTop = new THREE.Box3().setFromObject(short.group).max.y;
  const tallTop = new THREE.Box3().setFromObject(tall.group).max.y;
  if (tallTop <= shortTop + 0.02) {
    throw new Error(`cycliste : la taille ne change pas le modèle (${shortTop} m vs ${tallTop} m)`);
  }
  short.dispose();
  tall.dispose();
  cyclist.dispose();

  console.log(
    'cycliste : OK (profil borné, roue, échelle, poids, cadence, couleurs, morphologie, hauteur du modèle)',
  );
}
