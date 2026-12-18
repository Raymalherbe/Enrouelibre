// Home trainer interface.
//
// The ride is driven by `SimulatedTrainer` when no hardware is connected.
// `FtmsTrainer` is a real Web Bluetooth implementation of the FTMS profile
// (service 0x1826): it reads the Indoor Bike Data characteristic (0x2AD2) and
// writes simulation parameters to the Control Point (0x2AD9) so the trainer's
// resistance follows the real slope of the road.
//
// The Control Point is a small request/response protocol: the client subscribes
// to its indications, requests control (0x00), starts the machine (0x07), then
// sends one command at a time and waits for its answer (0x80, op code, result).
// A trainer ignores setpoints until control is granted; sending them faster than
// it answers made the slope and the gear changes intermittent.

import { clamp } from './geo';

export interface TrainerSample {
  power?: number;
  cadence?: number;
  speedKmh?: number;
  heartRate?: number;
}

export interface TrainerLink {
  readonly kind: 'simulated' | 'ftms';
  readonly name: string;
  readonly connected: boolean;
  connect(): Promise<void>;
  disconnect(): void;
  setSimulation(gradePercent: number, crr?: number, cw?: number): void;
  /** Hold a power target (ERG) while a structured session drives the blocks. */
  setTargetPower?(watts: number): void;
  onSample(listener: (sample: TrainerSample) => void): void;
  onStatus(listener: (status: string) => void): void;
}

const FTMS_SERVICE = 0x1826;
const INDOOR_BIKE_DATA = 0x2ad2;
const CONTROL_POINT = 0x2ad9;

const OP_REQUEST_CONTROL = 0x00;
const OP_START_RESUME = 0x07;
const OP_SET_TARGET_POWER = 0x05;
const OP_SET_SIMULATION = 0x11;
const OP_RESPONSE = 0x80;
const RESULT_SUCCESS = 0x01;
const RESULT_CONTROL_NOT_PERMITTED = 0x05;

/** Largest grade sent to a trainer, in percent. */
const MAX_GRADE = 20;
/** Minimum gap between two brake updates from the ride loop. */
const MIN_SEND_GAP_MS = 120;
/** Wait for the Control Point indication before assuming the trainer has none. */
const CONTROL_REPLY_TIMEOUT_MS = 900;

/** Defaults match the ride's physics model: Crr and ½·ρ·CdA (in kg/m). */
const DEFAULT_CRR = 0.0058;
const DEFAULT_CW = 0.245;

/** FTMS op code 0x11 — Set Indoor Bike Simulation Parameters. */
export function encodeSimulation(gradePercent: number, crr: number, cw: number): ArrayBuffer {
  const buffer = new ArrayBuffer(7);
  const view = new DataView(buffer);
  view.setUint8(0, OP_SET_SIMULATION);
  view.setInt16(1, 0, true); // wind speed, 0.001 m/s
  view.setInt16(3, Math.round(clamp(gradePercent, -MAX_GRADE, MAX_GRADE) * 100), true); // grade, 0.01 %
  view.setUint8(5, Math.round(clamp(crr, 0, 0.0254) / 0.0001)); // Crr, 0.0001
  view.setUint8(6, Math.round(clamp(cw, 0, 2.55) / 0.01)); // Cw, 0.01 kg/m
  return buffer;
}

/** FTMS op code 0x05 — Set Target Power (ERG), in watts. */
export function encodeTargetPower(watts: number): ArrayBuffer {
  const buffer = new ArrayBuffer(3);
  const view = new DataView(buffer);
  view.setUint8(0, OP_SET_TARGET_POWER);
  view.setInt16(1, Math.round(clamp(watts, 0, 2000)), true);
  return buffer;
}

/** Parse an Indoor Bike Data packet (0x2AD2) into a sample. */
export function decodeIndoorBikeData(view: DataView): TrainerSample | null {
  if (view.byteLength < 2) return null;
  const flags = view.getUint16(0, true);
  let offset = 2;
  const sample: TrainerSample = {};

  const u16 = () => {
    if (offset + 2 > view.byteLength) return null;
    const v = view.getUint16(offset, true);
    offset += 2;
    return v;
  };
  const s16 = () => {
    if (offset + 2 > view.byteLength) return null;
    const v = view.getInt16(offset, true);
    offset += 2;
    return v;
  };
  const skip = (n: number) => {
    offset += n;
  };

  // Bit 0 is inverted: clear means instantaneous speed is present.
  if ((flags & 0x0001) === 0) {
    const speed = u16();
    if (speed !== null) sample.speedKmh = speed * 0.01;
  }
  if (flags & 0x0002) skip(2); // average speed
  if (flags & 0x0004) {
    const cadence = u16();
    if (cadence !== null) sample.cadence = cadence * 0.5;
  }
  if (flags & 0x0008) skip(2); // average cadence
  if (flags & 0x0010) skip(3); // total distance
  if (flags & 0x0020) skip(2); // resistance level
  if (flags & 0x0040) {
    const power = s16();
    if (power !== null) sample.power = Math.max(0, power);
  }
  if (flags & 0x0080) skip(2); // average power
  if (flags & 0x0100) skip(5); // expended energy
  if (flags & 0x0200) skip(1); // heart rate
  if (flags & 0x0400) skip(1); // metabolic equivalent
  if (flags & 0x0800) skip(2); // elapsed time
  if (flags & 0x1000) skip(2); // remaining time

  return sample;
}

/** No hardware: the simulation bar drives everything. */
export class SimulatedTrainer implements TrainerLink {
  readonly kind = 'simulated' as const;
  readonly name = 'Simulation';
  readonly connected = true;
  private listeners: Array<(s: TrainerSample) => void> = [];
  private status: Array<(s: string) => void> = [];

  async connect(): Promise<void> {
    this.status.forEach((fn) => fn('Simulation active — aucun matériel connecté.'));
  }

  disconnect(): void {
    /* nothing to release */
  }

  setSimulation(): void {
    /* the physics model already applies the real grade */
  }

  onSample(listener: (sample: TrainerSample) => void): void {
    this.listeners.push(listener);
  }

  onStatus(listener: (status: string) => void): void {
    this.status.push(listener);
  }

  emit(sample: TrainerSample): void {
    this.listeners.forEach((fn) => fn(sample));
  }
}

export interface CharacteristicLike {
  startNotifications(): Promise<unknown>;
  addEventListener(type: string, listener: (event: Event) => void): void;
  writeValueWithResponse?(value: BufferSource): Promise<void>;
  writeValue(value: BufferSource): Promise<void>;
}

export interface BluetoothLike {
  requestDevice(options: unknown): Promise<{
    name?: string;
    gatt?: {
      connect(): Promise<{
        getPrimaryService(service: number): Promise<{
          getCharacteristic(characteristic: number): Promise<CharacteristicLike>;
        }>;
        disconnect(): void;
      }>;
    };
  }>;
}

type DesiredCommand =
  | { kind: 'sim'; grade: number; crr: number; cw: number }
  | { kind: 'erg'; watts: number };

interface PendingReply {
  opcode: number;
  finish: (result: number | null) => void;
}

function resultMessage(result: number): string {
  if (result === 0x02) return 'opération non reconnue';
  if (result === 0x03) return 'paramètre refusé';
  if (result === 0x04) return 'opération refusée';
  if (result === RESULT_CONTROL_NOT_PERMITTED) return 'contrôle refusé (une autre app tient le home trainer ?)';
  return `code ${result}`;
}

export class FtmsTrainer implements TrainerLink {
  readonly kind = 'ftms' as const;
  name = 'Home trainer';
  connected = false;
  private controlPoint: CharacteristicLike | null = null;
  private gatt: { disconnect(): void } | null = null;
  private listeners: Array<(s: TrainerSample) => void> = [];
  private status: Array<(s: string) => void> = [];
  /** Control Point indications are enabled and answered. */
  private indications = true;
  /** Request Control succeeded: the trainer accepts setpoints. */
  private controlled = false;
  private pending: PendingReply | null = null;
  private desired: DesiredCommand | null = null;
  private lastKey = '';
  private lastKind: DesiredCommand['kind'] | null = null;
  private lastSentAt = 0;
  private sending = false;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;

  /** `bluetoothSource` replaces `navigator.bluetooth`, for the protocol tests. */
  constructor(private readonly bluetoothSource?: BluetoothLike | null) {}

  private get bluetooth(): BluetoothLike | null {
    if (this.bluetoothSource !== undefined) return this.bluetoothSource;
    const nav = navigator as Navigator & { bluetooth?: BluetoothLike };
    return nav.bluetooth ?? null;
  }

  async connect(): Promise<void> {
    const bluetooth = this.bluetooth;
    if (!bluetooth) {
      throw new Error(
        "Web Bluetooth n'est pas disponible. Utilise Chrome sur Android (HTTPS ou localhost).",
      );
    }
    const device = await bluetooth.requestDevice({
      filters: [{ services: [FTMS_SERVICE] }],
      optionalServices: [FTMS_SERVICE],
    });
    if (!device.gatt) throw new Error('Périphérique sans GATT.');
    this.name = device.name ?? 'Home trainer';
    this.status.forEach((fn) => fn(`Connexion à ${this.name}…`));

    const server = await device.gatt.connect();
    this.gatt = server;
    const service = await server.getPrimaryService(FTMS_SERVICE);

    const data = await service.getCharacteristic(INDOOR_BIKE_DATA);
    await data.startNotifications();
    data.addEventListener('characteristicvaluechanged', (event: Event) => {
      const target = event.target as unknown as { value?: DataView };
      if (!target.value) return;
      const sample = decodeIndoorBikeData(target.value);
      if (sample) this.listeners.forEach((fn) => fn(sample));
    });

    const control = await service.getCharacteristic(CONTROL_POINT);
    this.controlPoint = control;
    this.indications = true;
    try {
      await control.startNotifications();
      control.addEventListener('characteristicvaluechanged', (event: Event) => {
        const target = event.target as unknown as { value?: DataView };
        const view = target.value;
        if (!view || view.byteLength < 3 || view.getUint8(0) !== OP_RESPONSE) return;
        const opcode = view.getUint8(1);
        const result = view.getUint8(2);
        if (this.pending && this.pending.opcode === opcode) this.pending.finish(result);
      });
    } catch {
      // Some clones refuse the Control Point notifications: writes still work,
      // there is just no answer to wait for.
      this.indications = false;
    }

    const request = await this.writeAndWait(
      OP_REQUEST_CONTROL,
      new Uint8Array([OP_REQUEST_CONTROL]).buffer,
    );
    if (request !== null && request !== RESULT_SUCCESS) {
      this.gatt?.disconnect();
      this.gatt = null;
      this.controlPoint = null;
      this.pending = null;
      throw new Error(`Échec de prise de contrôle : ${resultMessage(request)}.`);
    }
    this.controlled = request === RESULT_SUCCESS || request === null;

    // Start or Resume: harmless when already running, and some trainers wait
    // for it before they follow the simulation parameters.
    const started = await this.writeAndWait(
      OP_START_RESUME,
      new Uint8Array([OP_START_RESUME]).buffer,
    );
    if (started !== null && started !== RESULT_SUCCESS) {
      this.status.forEach((fn) => fn(`Démarrage refusé (${resultMessage(started)}).`));
    }

    this.connected = true;
    this.lastKey = '';
    this.lastKind = null;
    this.lastSentAt = 0;
    this.desired = null;
    this.status.forEach((fn) => fn(`Connecté : ${this.name}`));
    this.pump();
  }

  disconnect(): void {
    this.pending?.finish(-1);
    if (this.pumpTimer !== null) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    this.gatt?.disconnect();
    this.gatt = null;
    this.controlPoint = null;
    this.connected = false;
    this.controlled = false;
    this.desired = null;
    this.lastKey = '';
    this.lastKind = null;
    this.status.forEach((fn) => fn('Home trainer déconnecté.'));
  }

  onSample(listener: (sample: TrainerSample) => void): void {
    this.listeners.push(listener);
  }

  onStatus(listener: (status: string) => void): void {
    this.status.push(listener);
  }

  /** Queue the real slope; the latest value wins while a write is in flight. */
  setSimulation(
    gradePercent: number,
    crr = DEFAULT_CRR,
    cw = DEFAULT_CW,
  ): void {
    if (!this.connected || !this.controlled) return;
    this.desired = { kind: 'sim', grade: gradePercent, crr, cw };
    this.pump();
  }

  /** Queue the ERG target; the latest value wins while a write is in flight. */
  setTargetPower(watts: number): void {
    if (!this.connected || !this.controlled) return;
    this.desired = { kind: 'erg', watts };
    this.pump();
  }

  /** One Control Point write at a time, newest value first. */
  private pump(): void {
    if (!this.connected || !this.controlled || this.sending) return;
    const want = this.desired;
    if (!want) return;
    this.desired = null;

    const buffer =
      want.kind === 'sim'
        ? encodeSimulation(want.grade, want.crr, want.cw)
        : encodeTargetPower(want.watts);
    const key = Array.from(new Uint8Array(buffer)).join(',');
    if (key === this.lastKey) return;

    const now = performance.now();
    if (this.lastKind === want.kind && now - this.lastSentAt < MIN_SEND_GAP_MS) {
      this.desired = want;
      if (this.pumpTimer === null) {
        this.pumpTimer = setTimeout(
          () => {
            this.pumpTimer = null;
            this.pump();
          },
          Math.max(1, MIN_SEND_GAP_MS - (now - this.lastSentAt)),
        );
      }
      return;
    }

    const opcode = want.kind === 'sim' ? OP_SET_SIMULATION : OP_SET_TARGET_POWER;
    this.lastKey = key;
    this.lastKind = want.kind;
    this.lastSentAt = now;
    this.sending = true;
    void this.writeAndWait(opcode, buffer)
      .then((result) => {
        if (result === -1) {
          // GATT write failed: let the next frame try the same value again.
          this.lastKey = '';
          this.status.forEach((fn) => fn('Le home trainer a refusé une commande.'));
        } else if (result === RESULT_CONTROL_NOT_PERMITTED) {
          this.controlled = false;
          this.status.forEach((fn) =>
            fn('Le home trainer a retiré le contrôle : reconnecte-le.'),
          );
        } else if (result !== null && result !== RESULT_SUCCESS) {
          this.status.forEach((fn) =>
            fn(
              want.kind === 'sim'
                ? `Le home trainer a refusé le réglage de pente (${resultMessage(result)}).`
                : `Le home trainer a refusé la puissance cible (${resultMessage(result)}).`,
            ),
          );
        }
      })
      .catch(() => {
        this.status.forEach((fn) => fn('Écriture refusée par le home trainer.'));
      })
      .finally(() => {
        this.sending = false;
        this.pump();
      });
  }

  /**
   * Write one Control Point command and resolve with its FTMS result code,
   * `null` when the trainer sends no indication, or `-1` on a GATT failure.
   */
  private writeAndWait(opcode: number, buffer: ArrayBuffer): Promise<number | null> {
    return new Promise((resolve) => {
      const control = this.controlPoint;
      if (!control) {
        resolve(-1);
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (result: number | null) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (this.pending && this.pending.finish === finish) this.pending = null;
        resolve(result);
      };
      if (this.indications) {
        this.pending = { opcode, finish };
        timer = setTimeout(() => {
          // The trainer accepted the write but never indicates: stop waiting
          // for answers instead of slowing every later command.
          this.indications = false;
          finish(null);
        }, CONTROL_REPLY_TIMEOUT_MS);
      }
      const write = control.writeValueWithResponse
        ? control.writeValueWithResponse(buffer)
        : control.writeValue(buffer);
      write
        .then(() => {
          if (!this.indications) finish(null);
        })
        .catch(() => finish(-1));
    });
  }
}
