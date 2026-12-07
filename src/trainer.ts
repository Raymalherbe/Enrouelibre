// Home trainer interface.
//
// The ride is driven by `SimulatedTrainer` when no hardware is connected.
// `FtmsTrainer` is a real Web Bluetooth implementation of the FTMS profile
// (service 0x1826): it reads the Indoor Bike Data characteristic (0x2AD2) and
// writes simulation parameters to the Control Point (0x2AD9) so the trainer's
// resistance follows the real slope of the road.
//
// It is EXPERIMENTAL and untested against physical hardware from this build:
// Chrome on Android supports Web Bluetooth, but every trainer implements a
// slightly different subset. See README.md for what needs verifying.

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

interface BluetoothLike {
  requestDevice(options: unknown): Promise<{
    name?: string;
    gatt?: {
      connect(): Promise<{
        getPrimaryService(service: number): Promise<{
          getCharacteristic(characteristic: number): Promise<{
            startNotifications(): Promise<unknown>;
            addEventListener(type: string, listener: (event: Event) => void): void;
            writeValueWithResponse?(value: BufferSource): Promise<void>;
            writeValue(value: BufferSource): Promise<void>;
          }>;
        }>;
        disconnect(): void;
      }>;
    };
  }>;
}

export class FtmsTrainer implements TrainerLink {
  readonly kind = 'ftms' as const;
  name = 'Home trainer';
  connected = false;
  private controlPoint: {
    writeValueWithResponse?(value: BufferSource): Promise<void>;
    writeValue(value: BufferSource): Promise<void>;
  } | null = null;
  private gatt: { disconnect(): void } | null = null;
  private listeners: Array<(s: TrainerSample) => void> = [];
  private status: Array<(s: string) => void> = [];
  private lastSimulation = { grade: 0, crr: 0.004, cw: 0.51, at: 0 };
  private lastTarget = { watts: 0, at: 0 };

  private get bluetooth(): BluetoothLike | null {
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
      if (target.value) this.parseIndoorBikeData(target.value);
    });

    const control = await service.getCharacteristic(CONTROL_POINT);
    this.controlPoint = control;
    // Request control (opcode 0x00)
    await this.writeControl(new Uint8Array([0x00]).buffer);
    this.connected = true;
    this.status.forEach((fn) => fn(`Connecté : ${this.name}`));
  }

  disconnect(): void {
    this.gatt?.disconnect();
    this.gatt = null;
    this.controlPoint = null;
    this.connected = false;
    this.status.forEach((fn) => fn('Home trainer déconnecté.'));
  }

  onSample(listener: (sample: TrainerSample) => void): void {
    this.listeners.push(listener);
  }

  onStatus(listener: (status: string) => void): void {
    this.status.push(listener);
  }

  /** FTMS opcode 0x11 — Set Indoor Bike Simulation Parameters. */
  async setSimulation(gradePercent: number, crr = 0.004, cw = 0.51): Promise<void> {
    if (!this.controlPoint || !this.connected) return;
    const now = performance.now();
    // The grade is sent at most once a second unless it really moved; a gear
    // change moves the brake coefficients at once, so a shift is felt now.
    const sameBrake =
      Math.abs(gradePercent - this.lastSimulation.grade) < 0.3 &&
      Math.abs(crr - this.lastSimulation.crr) < 0.0002 &&
      Math.abs(cw - this.lastSimulation.cw) < 0.01;
    if (now - this.lastSimulation.at < 1000 && sameBrake) return;
    this.lastSimulation = { grade: gradePercent, crr, cw, at: now };
    const buffer = new ArrayBuffer(7);
    const view = new DataView(buffer);
    view.setUint8(0, 0x11); // opcode
    view.setInt16(1, 0, true); // wind speed, 0.001 m/s
    view.setInt16(3, Math.round(clamp(gradePercent, -20, 20) * 100), true); // grade, 0.01 %
    view.setUint8(5, Math.round(clamp(crr, 0, 0.0254) / 0.0001)); // Crr, 0.0001
    view.setUint8(6, Math.round(clamp(cw, 0, 2.55) / 0.01)); // Cw, 0.01 kg/m
    try {
      await this.writeControl(buffer);
    } catch {
      this.status.forEach((fn) => fn("Le home trainer a refusé le réglage de pente."));
    }
  }

  /** FTMS opcode 0x05 — Set Target Power: the trainer holds these watts (ERG). */
  async setTargetPower(watts: number): Promise<void> {
    if (!this.controlPoint || !this.connected) return;
    const now = performance.now();
    if (now - this.lastTarget.at < 800 && Math.abs(watts - this.lastTarget.watts) < 3) {
      return;
    }
    this.lastTarget = { watts, at: now };
    const buffer = new ArrayBuffer(3);
    const view = new DataView(buffer);
    view.setUint8(0, 0x05); // opcode
    view.setInt16(1, Math.round(clamp(watts, 0, 2000)), true);
    try {
      await this.writeControl(buffer);
    } catch {
      this.status.forEach((fn) => fn("Le home trainer a refusé la puissance cible du bloc."));
    }
  }

  private async writeControl(buffer: ArrayBuffer): Promise<void> {
    const control = this.controlPoint;
    if (!control) return;
    if (control.writeValueWithResponse) await control.writeValueWithResponse(buffer);
    else await control.writeValue(buffer);
  }

  /** FTMS Indoor Bike Data (0x2AD2) — field order is defined by the flags. */
  private parseIndoorBikeData(view: DataView): void {
    if (view.byteLength < 2) return;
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

    // Bit 0 clear => instantaneous speed present.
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

    this.listeners.forEach((fn) => fn(sample));
  }
}
