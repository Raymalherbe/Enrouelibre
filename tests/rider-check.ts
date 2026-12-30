// Headless checks for the rider profile: values kept sane when read back from
// storage, the wheel circumference and height scale, the 3D model following the
// colours and the wheel size, and the physics using the mass and the wheel.

import * as THREE from 'three';
import { Cyclist, standTarget } from '../src/cyclist';
import {
  exportWardrobe,
  parseWardrobeBackup,
  type JerseyImage,
  type WardrobeState,
} from '../src/jersey';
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

  // Danseuse : assis en croisière sur le plat, debout dans les rampes et au
  // sprint sur le plat, avec les hanches levées et avancées, les fesses
  // au-dessus de la selle et les bras au-dessus du guidon.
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
  // Sur le plat, un effort appuyé sans sprint le laisse assis (position aéro).
  if (standTarget(0, 360) !== 0) {
    throw new Error(`cycliste : debout sur le plat à 360 W sans sprint (${standTarget(0, 360)})`);
  }
  if (standTarget(0, 260) !== 0) {
    throw new Error(`cycliste : debout sur le plat à 260 W (${standTarget(0, 260)})`);
  }
  // Le sprint sur le plat le met debout, entier vers 2,5 fois sa FTP.
  if (standTarget(0, 520) < 0.2) {
    throw new Error(`cycliste : reste assis au sprint à 520 W (${standTarget(0, 520)})`);
  }
  if (standTarget(0, 630) < 0.8) {
    throw new Error(`cycliste : pas debout au sprint à 630 W (${standTarget(0, 630)})`);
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
  if (standUpper.position.y - seatUpper.position.y < 0.13) {
    throw new Error(
      `cycliste : les hanches ne se lèvent pas assez en danseuse (${(standUpper.position.y - seatUpper.position.y).toFixed(2)} m)`,
    );
  }
  // L'avant du vélo est -Z : les hanches avancent vers le boîtier de pédalier.
  if (seatUpper.position.z - standUpper.position.z < 0.12) {
    throw new Error(
      `cycliste : les hanches n'avancent pas assez en danseuse (${(seatUpper.position.z - standUpper.position.z).toFixed(2)} m)`,
    );
  }
  // En danseuse le buste se redresse un peu : le torse, construit penché en
  // avant, bascule vers l'arrière (tilt positif), sans se renverser.
  if (standUpper.rotation.x < 0.03) {
    throw new Error(
      `cycliste : le buste ne se redresse pas en danseuse (${standUpper.rotation.x.toFixed(2)} rad)`,
    );
  }
  if (standUpper.rotation.x > 0.2) {
    throw new Error(
      `cycliste : le buste se redresse trop en danseuse (${standUpper.rotation.x.toFixed(2)} rad)`,
    );
  }
  // Fesses et selle : sur un tour de pédale, le point le plus bas du cuissard
  // au-dessus de la selle garde une garde visible avec le haut de la selle.
  const bike = standing as unknown as {
    materials: { shorts: THREE.Material; black: THREE.Material };
    arms: Array<{ upper: THREE.Mesh; fore: THREE.Mesh; joint: THREE.Mesh }>;
  };
  const world = new THREE.Vector3();
  let saddleTop = -Infinity;
  let saddleMinZ = Infinity;
  let saddleMaxZ = -Infinity;
  standing.group.updateMatrixWorld(true);
  standing.group.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh) || obj.material !== bike.materials.black) return;
    const geometry = obj.geometry as THREE.SphereGeometry;
    if (geometry.parameters?.radius !== 0.078) return;
    const positions = geometry.getAttribute('position');
    for (let i = 0; i < positions.count; i++) {
      world.fromBufferAttribute(positions, i).applyMatrix4(obj.matrixWorld);
      saddleTop = Math.max(saddleTop, world.y);
      saddleMinZ = Math.min(saddleMinZ, world.z);
      saddleMaxZ = Math.max(saddleMaxZ, world.z);
    }
  });
  let lowest = Infinity;
  const buttGap = () => {
    standing.group.updateMatrixWorld(true);
    lowest = Infinity;
    standing.group.traverse((obj) => {
      // Le cuissard est la coque (tore de révolution) ; les cuisses et les
      // gants partagent sa matière mais passent sous la selle.
      if (!(obj instanceof THREE.Mesh) || obj.material !== bike.materials.shorts) return;
      if (obj.geometry.type !== 'LatheGeometry') return;
      const positions = obj.geometry.getAttribute('position');
      for (let i = 0; i < positions.count; i++) {
        world.fromBufferAttribute(positions, i).applyMatrix4(obj.matrixWorld);
        if (world.z >= saddleMinZ && world.z <= saddleMaxZ) lowest = Math.min(lowest, world.y);
      }
    });
    return lowest - saddleTop;
  };
  for (let i = 0; i < 120; i++) {
    standing.update(1 / 60, 8, (180 + i) * 0.1, 0, 0, 1, true, false, 90);
  }
  let minGap = Infinity;
  for (let i = 0; i < 24; i++) {
    standing.update(1 / 60, 8, (300 + i) * 0.1, 0, 0, 1, true, false, 90);
    minGap = Math.min(minGap, buttGap());
  }
  if (minGap < 0.05) {
    throw new Error(
      `cycliste : les fesses touchent encore la selle en danseuse (garde ${(minGap * 100).toFixed(1)} cm, cuissard ${lowest.toFixed(3)} m, selle ${saddleTop.toFixed(3)} m)`,
    );
  }
  // Les bras restent au-dessus du guidon : le coude est haut au-dessus du
  // cintre et les bras gardent leur longueur assise, sans s'étirer.
  for (const arm of bike.arms) {
    if (arm.joint.position.y < 1.0) {
      throw new Error(
        `cycliste : le coude passe sous le guidon en danseuse (${arm.joint.position.y.toFixed(2)} m)`,
      );
    }
    if (arm.upper.scale.y > 0.35 || arm.fore.scale.y > 0.28) {
      throw new Error(
        `cycliste : les bras s'étirent en danseuse (${arm.upper.scale.y.toFixed(2)} + ${arm.fore.scale.y.toFixed(2)} m)`,
      );
    }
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
  // En danseuse, plus il force, plus le buste se penche vers l'avant.
  const climbUpper = (power: number) => {
    const c = new Cyclist(DEFAULT_RIDER);
    for (let i = 0; i < 180; i++) {
      c.update(1 / 60, 8, i * 0.1, 0, 0.05, standTarget(5, power), true, false, 90, power);
    }
    return (c as unknown as { upper: THREE.Group }).upper;
  };
  const softClimb = climbUpper(160);
  const hardClimb = climbUpper(330);
  if (hardClimb.rotation.x > softClimb.rotation.x - 0.1) {
    throw new Error(
      `cycliste : en danseuse le buste ne se penche pas plus en forçant (${softClimb.rotation.x.toFixed(2)} puis ${hardClimb.rotation.x.toFixed(2)} rad)`,
    );
  }

  // Assis, sur le plat, quand il pousse fort sans sprint (400 W, 1,6 fois sa
  // FTP) : position aéro, buste bas vers l'avant sur la selle, mains sur les
  // cocottes ou déjà vers le bas du guidon.
  const aero = new Cyclist(DEFAULT_RIDER);
  for (let i = 0; i < 180; i++) {
    aero.update(1 / 60, 8, i * 0.1, 0, 0, standTarget(0, 400), true, false, 90, 400);
  }
  const aeroParts = aero as unknown as { upper: THREE.Group; arms: Array<{ hand: THREE.Vector3 }> };
  if (Math.abs(aeroParts.upper.position.y - seatUpper.position.y) > 0.005) {
    throw new Error('cycliste : la position aéro assise quitte la selle');
  }
  if (aeroParts.upper.rotation.x > -0.15) {
    throw new Error(
      `cycliste : pas de position aéro assis à 400 W (${aeroParts.upper.rotation.x.toFixed(2)} rad)`,
    );
  }
  for (const arm of aeroParts.arms) {
    if (arm.hand.y > 0.95 || arm.hand.y < 0.7) {
      throw new Error(
        `cycliste : les mains ne sont ni sur les cocottes ni en bas du guidon (${arm.hand.y.toFixed(2)} m)`,
      );
    }
  }

  // Sprint sur le plat (630 W, 2,5 fois sa FTP) : debout, buste penché vers
  // l'avant, mains en bas du guidon, coudes au-dessus du cintre.
  const sprint = new Cyclist(DEFAULT_RIDER);
  for (let i = 0; i < 180; i++) {
    sprint.update(1 / 60, 8, i * 0.1, 0, 0, standTarget(0, 630), true, false, 90, 630);
  }
  const sprintParts = sprint as unknown as {
    stand: number;
    upper: THREE.Group;
    arms: Array<{ hand: THREE.Vector3; joint: THREE.Mesh }>;
  };
  if (sprintParts.stand < 0.98) {
    throw new Error('cycliste : pas debout au sprint');
  }
  if (sprintParts.upper.rotation.x > -0.22) {
    throw new Error(
      `cycliste : le buste ne se penche pas assez au sprint (${sprintParts.upper.rotation.x.toFixed(2)} rad)`,
    );
  }
  for (const arm of sprintParts.arms) {
    if (arm.hand.y > 0.74) {
      throw new Error(
        `cycliste : les mains ne sont pas en bas du guidon au sprint (${arm.hand.y.toFixed(2)} m)`,
      );
    }
    if (arm.joint.position.y < 0.92) {
      throw new Error(
        `cycliste : le coude passe sous le cintre au sprint (${arm.joint.position.y.toFixed(2)} m)`,
      );
    }
  }

  // Danseuse : le vélo se balance sous le coureur, le buste contre-bascule
  // pour rester au-dessus du cadre, les hanches suivent le coup de pédale et
  // le corps monte à chaque poussée.
  {
    const dancer = new Cyclist(DEFAULT_RIDER);
    const parts = dancer as unknown as {
      leanGroup: THREE.Group;
      upper: THREE.Group;
    };
    for (let i = 0; i < 180; i++) {
      dancer.update(1 / 60, 8, i * 0.1, 0, 0, 1, true, false, 90);
    }
    let rollMin = Infinity;
    let rollMax = -Infinity;
    let netMin = Infinity;
    let netMax = -Infinity;
    let sideMin = Infinity;
    let sideMax = -Infinity;
    let riseMin = Infinity;
    let riseMax = -Infinity;
    for (let i = 0; i < 80; i++) {
      dancer.update(1 / 60, 8, (180 + i) * 0.1, 0, 0, 1, true, false, 90);
      const roll = parts.leanGroup.rotation.z;
      const net = roll + parts.upper.rotation.z;
      rollMin = Math.min(rollMin, roll);
      rollMax = Math.max(rollMax, roll);
      netMin = Math.min(netMin, net);
      netMax = Math.max(netMax, net);
      sideMin = Math.min(sideMin, parts.upper.position.x);
      sideMax = Math.max(sideMax, parts.upper.position.x);
      riseMin = Math.min(riseMin, parts.upper.position.y);
      riseMax = Math.max(riseMax, parts.upper.position.y);
    }
    const rollSwing = rollMax - rollMin;
    const netSwing = netMax - netMin;
    if (rollSwing < 0.1) {
      throw new Error(
        `cycliste : le vélo ne se balance pas assez en danseuse (${rollSwing.toFixed(3)} rad)`,
      );
    }
    if (rollSwing > 0.2) {
      throw new Error(
        `cycliste : le vélo se balance trop en danseuse (${rollSwing.toFixed(3)} rad)`,
      );
    }
    if (netSwing > rollSwing * 0.35) {
      throw new Error(
        `cycliste : le buste suit trop la selle au lieu de rester sur le cadre (${netSwing.toFixed(3)} rad)`,
      );
    }
    if (sideMax - sideMin < 0.03) {
      throw new Error(
        `cycliste : les hanches ne suivent pas le coup de pédale (${(sideMax - sideMin).toFixed(3)} m)`,
      );
    }
    if (riseMax - riseMin < 0.008) {
      throw new Error(
        `cycliste : le corps ne monte pas à chaque poussée (${(riseMax - riseMin).toFixed(3)} m)`,
      );
    }
    dancer.dispose();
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

  // The dressing goes out to a file and comes back whole: both pictures, the
  // framing, the worn jersey and the socks picture.
  const bytes = (...values: number[]): ArrayBuffer => new Uint8Array(values).buffer;
  const wardrobe: WardrobeState = {
    items: [
      {
        id: 'j1',
        name: 'Maillot jaune',
        added: 1234,
        cutBackground: true,
        zoom: 1.5,
        shift: -0.2,
        shiftX: 0.1,
        front: { name: 'devant.png', data: bytes(0, 1, 2, 250, 255), mime: 'image/png' },
        back: { name: 'dos.webp', data: bytes(9, 8, 7), mime: 'image/webp' },
      },
      {
        id: 'j2',
        name: 'Sans dos',
        added: 2345,
        cutBackground: false,
        zoom: 1,
        shift: 0,
        shiftX: 0,
        front: { name: 'seul.jpg', data: bytes(4, 5, 6), mime: 'image/jpeg' },
        back: null,
      },
    ],
    activeId: 'j2',
    socks: { name: 'chaussettes.png', data: bytes(11, 12), mime: 'image/png' },
  };
  const sameImage = (a: JerseyImage | null, b: JerseyImage | null): boolean => {
    if (a === null || b === null) return a === b;
    if (a.name !== b.name || a.mime !== b.mime || a.data.byteLength !== b.data.byteLength) {
      return false;
    }
    const left = new Uint8Array(a.data);
    const right = new Uint8Array(b.data);
    return left.every((value, index) => value === right[index]);
  };
  const restored = parseWardrobeBackup(exportWardrobe(wardrobe));
  if (restored.items.length !== 2 || restored.activeId !== 'j2' || !sameImage(restored.socks, wardrobe.socks)) {
    throw new Error('dressing : sauvegarde relue incomplète');
  }
  const [first, second] = restored.items;
  if (
    first.id !== 'j1' ||
    first.name !== 'Maillot jaune' ||
    first.zoom !== 1.5 ||
    first.shift !== -0.2 ||
    first.shiftX !== 0.1 ||
    !first.cutBackground ||
    !sameImage(first.front, wardrobe.items[0].front) ||
    !sameImage(first.back, wardrobe.items[0].back)
  ) {
    throw new Error('dressing : cadrage ou images perdus à la sauvegarde');
  }
  if (second.back !== null || !sameImage(second.front, wardrobe.items[1].front)) {
    throw new Error('dressing : maillot sans dos abîmé à la sauvegarde');
  }
  // A foreign or truncated file is refused, not read as an empty dressing.
  const refused = (text: string): boolean => {
    try {
      parseWardrobeBackup(text);
      return false;
    } catch {
      return true;
    }
  };
  if (
    !refused('pas du json') ||
    !refused('{"format":"autre"}') ||
    !refused(JSON.stringify({ format: 'enrouelibre.dressing', version: 99, items: [] })) ||
    !refused(JSON.stringify({ format: 'enrouelibre.dressing', version: 1, items: 'non' }))
  ) {
    throw new Error('dressing : fichier étranger accepté');
  }

  console.log(
    'cycliste : OK (profil borné, roue, échelle, poids, cadence, couleurs, morphologie, hauteur du modèle, sauvegarde du dressing)',
  );
}
