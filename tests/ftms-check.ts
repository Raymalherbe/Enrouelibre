// Headless check of the FTMS protocol against a fake Bluetooth home trainer:
// the real FtmsTrainer talks to fake characteristics that record every write
// and answer with Control Point indications. It verifies the order of the
// commands (control, start, slope/ERG), that one command is answered before
// the next, the slope bytes, the ERG bytes and the switch between the two.

import { ROLLING_RESISTANCE, WIND_RESISTANCE_CW } from '../src/physics';
import {
  BluetoothLike,
  CharacteristicLike,
  FtmsTrainer,
  TrainerSample,
} from '../src/trainer';

const FTMS_SERVICE = 0x1826;
const INDOOR_BIKE_DATA = 0x2ad2;
const CONTROL_POINT = 0x2ad9;

class FakeCharacteristic implements CharacteristicLike {
  notifications = 0;
  value?: DataView;
  onWrite: ((bytes: Uint8Array) => void) | null = null;
  private listeners: Array<(event: Event) => void> = [];

  async startNotifications(): Promise<unknown> {
    this.notifications++;
    return this;
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    if (type === 'characteristicvaluechanged') this.listeners.push(listener);
  }

  async writeValueWithResponse(value: BufferSource): Promise<void> {
    this.handleWrite(value);
  }

  async writeValue(value: BufferSource): Promise<void> {
    this.handleWrite(value);
  }

  private handleWrite(value: BufferSource): void {
    const view = ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer as ArrayBuffer, value.byteOffset, value.byteLength)
      : new Uint8Array(value as ArrayBuffer);
    this.onWrite?.(view.slice());
  }

  /** Send a notification/indication to the client, like the trainer would. */
  emit(bytes: number[]): void {
    this.value = new DataView(new Uint8Array(bytes).buffer);
    const event = { target: this } as unknown as Event;
    for (const listener of this.listeners) listener(event);
  }
}

class FakeFtms {
  readonly writes: Uint8Array[] = [];
  readonly data = new FakeCharacteristic();
  readonly control = new FakeCharacteristic();
  connected = false;
  gattDisconnected = 0;
  /** When true, the answer to each Control Point write waits for release(). */
  hold = false;
  private heldOpcode: number | null = null;

  constructor() {
    this.control.onWrite = (bytes) => {
      this.writes.push(bytes);
      const opcode = bytes[0] ?? 0;
      if (this.hold) {
        this.heldOpcode = opcode;
        return;
      }
      this.answer(opcode, 0x01);
    };
  }

  /** Answer a Control Point command with an indication (0x80 opcode result). */
  answer(opcode: number, result: number): void {
    queueMicrotask(() => this.control.emit([0x80, opcode, result]));
  }

  /** Answer the command currently held. */
  release(result = 0x01): void {
    const opcode = this.heldOpcode;
    this.heldOpcode = null;
    if (opcode === null) throw new Error('FTMS : aucune commande retenue à acquitter');
    this.answer(opcode, result);
  }

  get bluetooth(): BluetoothLike {
    return {
      requestDevice: async () => ({
        name: 'Faux home trainer',
        gatt: {
          connect: async () => {
            this.connected = true;
            return {
              getPrimaryService: async (service: number) => {
                if (service !== FTMS_SERVICE) {
                  throw new Error(`FTMS : service 0x${service.toString(16)} inconnu`);
                }
                return {
                  getCharacteristic: async (characteristic: number) => {
                    if (characteristic === INDOOR_BIKE_DATA) return this.data;
                    if (characteristic === CONTROL_POINT) return this.control;
                    throw new Error(
                      `FTMS : caractéristique 0x${characteristic.toString(16)} inconnue`,
                    );
                  },
                };
              },
              disconnect: () => {
                this.gattDisconnected++;
              },
            };
          },
        },
      }),
    };
  }
}

function expect(ok: boolean, message: string): void {
  if (!ok) throw new Error(`FTMS : ${message}`);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > timeoutMs) {
      throw new Error(`FTMS : délai dépassé en attendant ${what}`);
    }
    await delay(5);
  }
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join(' ');
}

function gradeOf(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt16(3, true);
}

export async function runFtmsChecks(): Promise<void> {
  const fake = new FakeFtms();
  const trainer = new FtmsTrainer(fake.bluetooth);
  const statuses: string[] = [];
  trainer.onStatus((status) => statuses.push(status));
  const samples: TrainerSample[] = [];
  trainer.onSample((sample) => samples.push(sample));

  // ---- 1. Handshake and order: Request Control, then Start or Resume --------
  fake.hold = true;
  const connecting = trainer.connect();
  await waitFor(() => fake.writes.length === 1, 'Request Control (0x00)');
  expect(
    fake.writes[0].length === 1 && fake.writes[0][0] === 0x00,
    `première commande ${hex(fake.writes[0])} au lieu de Request Control (00)`,
  );
  await delay(25);
  expect(fake.writes.length === 1, 'Start envoyé avant la réponse au Request Control');
  expect(!trainer.connected, 'home trainer marqué connecté avant la prise de contrôle');
  fake.release(0x01);

  await waitFor(() => fake.writes.length === 2, 'Start or Resume (0x07)');
  expect(
    fake.writes[1].length === 1 && fake.writes[1][0] === 0x07,
    `deuxième commande ${hex(fake.writes[1])} au lieu de Start or Resume (07)`,
  );
  await delay(25);
  expect(fake.writes.length === 2, 'commande envoyée avant la réponse au Start');
  fake.release(0x01);
  await connecting;

  expect(trainer.connected, 'home trainer non connecté après le handshake');
  expect(fake.writes.length === 2, 'commande inattendue après le handshake');
  expect(fake.data.notifications === 1, 'notifications Indoor Bike Data non activées');
  expect(fake.control.notifications === 1, 'indications du Control Point non activées');

  // An Indoor Bike Data packet reaches onSample, decoded.
  fake.data.emit([0x44, 0x00, 0xb8, 0x0b, 0xb4, 0x00, 0xdc, 0x00]);
  expect(
    samples.length === 1 &&
      samples[0].speedKmh === 30 &&
      samples[0].cadence === 90 &&
      samples[0].power === 220,
    `échantillon 0x2AD2 non transmis (${JSON.stringify(samples[0])})`,
  );

  // ---- 2. Slope sent as 0x11 at the real percentage, with the model Crr/Cw --
  fake.hold = false;
  const beforeSlope = fake.writes.length;
  trainer.setSimulation(5, ROLLING_RESISTANCE, WIND_RESISTANCE_CW);
  await waitFor(() => fake.writes.length === beforeSlope + 1, 'pente 0x11');
  const slope = fake.writes[beforeSlope];
  expect(
    slope.length === 7 && slope[0] === 0x11,
    `commande de pente ${hex(slope)} au lieu de 11 …`,
  );
  expect(
    new DataView(slope.buffer).getInt16(1, true) === 0,
    `vent non nul dans ${hex(slope)}`,
  );
  expect(gradeOf(slope) === 500, `pente ${gradeOf(slope)} au lieu de 500 (5,00 %)`);
  expect(
    slope[5] === 58 && slope[6] === 25,
    `Crr/Cw ${slope[5]}/${slope[6]} au lieu de 58/25 (${hex(slope)})`,
  );
  await delay(20);

  // ---- 3. One command at a time, latest value wins --------------------------
  fake.hold = true;
  const beforeHeld = fake.writes.length;
  trainer.setSimulation(6, ROLLING_RESISTANCE, WIND_RESISTANCE_CW);
  await waitFor(() => fake.writes.length === beforeHeld + 1, 'pente 6 %');
  expect(gradeOf(fake.writes[beforeHeld]) === 600, 'pente 6 % mal envoyée');
  trainer.setSimulation(-4, ROLLING_RESISTANCE, WIND_RESISTANCE_CW);
  await delay(30);
  expect(
    fake.writes.length === beforeHeld + 1,
    'deuxième pente envoyée avant la réponse à la première',
  );
  fake.release(0x01);
  await waitFor(() => fake.writes.length === beforeHeld + 2, 'dernière pente en attente');
  expect(
    gradeOf(fake.writes[beforeHeld + 1]) === -400,
    `dernière valeur ${gradeOf(fake.writes[beforeHeld + 1])} au lieu de -400 (−4 %)`,
  );
  fake.release(0x01);
  await delay(20);
  expect(fake.writes.length === beforeHeld + 2, 'pente obsolète envoyée après la dernière');

  // ---- 4. ERG: Set Target Power 0x05, one command at a time, latest wins ----
  fake.hold = false;
  const beforeErg = fake.writes.length;
  trainer.setTargetPower(250);
  await waitFor(() => fake.writes.length === beforeErg + 1, 'cible ERG 250 W');
  const erg = fake.writes[beforeErg];
  expect(
    erg.length === 3 && erg[0] === 0x05 && erg[1] === 0xfa && erg[2] === 0x00,
    `ERG 250 W : ${hex(erg)} au lieu de 05 fa 00`,
  );

  await delay(20);
  const beforeRamp = fake.writes.length;
  trainer.setTargetPower(320);
  await waitFor(() => fake.writes.length === beforeRamp + 1, 'cible ERG 320 W');
  const erg2 = fake.writes[beforeRamp];
  expect(
    erg2.length === 3 && erg2[0] === 0x05 && erg2[1] === 0x40 && erg2[2] === 0x01,
    `ERG 320 W : ${hex(erg2)} au lieu de 05 40 01`,
  );
  await delay(20);

  // ---- 5. Turning ERG off switches the trainer back to the slope at once ----
  const beforeBack = fake.writes.length;
  trainer.setSimulation(3, ROLLING_RESISTANCE, WIND_RESISTANCE_CW);
  await waitFor(() => fake.writes.length === beforeBack + 1, 'retour à la pente 0x11');
  const back = fake.writes[beforeBack];
  expect(
    back[0] === 0x11 && gradeOf(back) === 300,
    `retour à la pente : ${hex(back)} au lieu de 11 … 300 (3,00 %)`,
  );
  await delay(20);

  // ---- 6. A refused slope is reported in the settings status ----------------
  fake.hold = true;
  const beforeRefused = fake.writes.length;
  trainer.setSimulation(8, ROLLING_RESISTANCE, WIND_RESISTANCE_CW);
  await waitFor(() => fake.writes.length === beforeRefused + 1, 'pente refusée');
  fake.release(0x04);
  await delay(30);
  expect(
    statuses.some((line) => line.includes('refusé le réglage de pente')),
    `refus non signalé (${statuses.join(' | ')})`,
  );
  fake.hold = false;

  trainer.disconnect();
  expect(!trainer.connected, 'home trainer encore connecté après disconnect');
  expect(fake.gattDisconnected === 1, 'GATT non déconnecté');

  // ---- 7. A refused Request Control stops before Start ----------------------
  const denied = new FakeFtms();
  denied.hold = true;
  const deniedTrainer = new FtmsTrainer(denied.bluetooth);
  const outcome = deniedTrainer.connect().then(
    () => 'connected',
    (error: Error) => error.message,
  );
  await waitFor(() => denied.writes.length === 1, 'Request Control refusé');
  denied.release(0x05);
  const result = await outcome;
  expect(
    result !== 'connected' && /contrôle/i.test(result),
    `connexion acceptée malgré le refus (${result})`,
  );
  expect(denied.writes.length === 1, 'Start envoyé après un Request Control refusé');
  expect(!deniedTrainer.connected, 'home trainer connecté malgré le refus');
  expect(denied.gattDisconnected === 1, 'GATT non libéré après le refus');

  console.log(
    'FTMS : OK (faux home trainer : contrôle 0x00 puis start 0x07, une commande à la fois, pente 0x11 à 5,00 % avec Crr/Cw du modèle, dernière valeur qui gagne, ERG 0x05 250/320 W, retour pente, refus signalé)',
  );
}
