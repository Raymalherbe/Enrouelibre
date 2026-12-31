// Extra Bluetooth sensors, kept apart from the FTMS trainer: a heart-rate belt
// (service 0x180D) and a crank cadence sensor (Cycling Speed and Cadence,
// service 0x1816). A rider may have any mix of the three.
//
// Chrome on Android speaks Web Bluetooth; every device is a little different,
// so a failed connection only reports itself and leaves the simulation alone.

interface CharacteristicLike {
  value?: DataView;
  startNotifications(): Promise<unknown>;
  addEventListener(type: string, listener: (event: Event) => void): void;
}

interface ServiceLike {
  getCharacteristic(characteristic: number): Promise<CharacteristicLike>;
}

interface ServerLike {
  getPrimaryService(service: number): Promise<ServiceLike>;
  disconnect(): void;
}

interface DeviceLike {
  name?: string;
  gatt?: { connect(): Promise<ServerLike> };
  addEventListener?(type: string, listener: () => void): void;
}

interface BluetoothLike {
  requestDevice(options: unknown): Promise<DeviceLike>;
}

function bluetooth(): BluetoothLike | null {
  const nav = navigator as Navigator & { bluetooth?: BluetoothLike };
  return nav.bluetooth ?? null;
}

/** True in Chrome on Android; false in an Android WebView (URL-to-APK apps). */
export function hasWebBluetooth(): boolean {
  return bluetooth() !== null;
}

const HEART_RATE_SERVICE = 0x180d;
const HEART_RATE_MEASUREMENT = 0x2a37;
const CSC_SERVICE = 0x1816;
const CSC_MEASUREMENT = 0x2a5b;

abstract class BleSensor {
  connected = false;
  name = '';
  protected server: ServerLike | null = null;
  protected listeners: Array<(value: number) => void> = [];
  protected status: Array<(status: string) => void> = [];
  private dropListeners: Array<() => void> = [];

  onSample(listener: (value: number) => void): void {
    this.listeners.push(listener);
  }

  onStatus(listener: (status: string) => void): void {
    this.status.push(listener);
  }

  /** The link dropped on its own (out of range, Bluetooth off). */
  onDisconnect(listener: () => void): void {
    this.dropListeners.push(listener);
  }

  disconnect(): void {
    const server = this.server;
    this.server = null;
    // Cleared first: the server may fire its disconnect event right away.
    this.connected = false;
    server?.disconnect();
  }

  private onDropped = (): void => {
    // A disconnect we asked for has already set `connected` to false.
    if (!this.connected) return;
    this.server = null;
    this.connected = false;
    this.dropListeners.forEach((fn) => fn());
  };

  protected emit(value: number): void {
    this.listeners.forEach((fn) => fn(value));
  }

  protected async open(
    service: number,
    characteristic: number,
    label: string,
  ): Promise<CharacteristicLike> {
    const bt = bluetooth();
    if (!bt) {
      throw new Error(
        "Web Bluetooth n'est pas disponible. Utilise Chrome sur Android (HTTPS ou localhost).",
      );
    }
    const device = await bt.requestDevice({
      filters: [{ services: [service] }],
      optionalServices: [service],
    });
    if (!device.gatt) throw new Error('Périphérique sans GATT.');
    this.name = device.name ?? label;
    this.status.forEach((fn) => fn(`Connexion à ${this.name}…`));
    const server = await device.gatt.connect();
    this.server = server;
    const primary = await server.getPrimaryService(service);
    const char = await primary.getCharacteristic(characteristic);
    await char.startNotifications();
    device.addEventListener?.('gattserverdisconnected', this.onDropped);
    this.connected = true;
    return char;
  }
}

/** A chest strap or an optical sensor: beats per minute. */
export class HeartRateSensor extends BleSensor {
  override name = 'Cardio';
  private bpm = 0;

  async connect(): Promise<void> {
    const char = await this.open(HEART_RATE_SERVICE, HEART_RATE_MEASUREMENT, 'Cardio');
    char.addEventListener('characteristicvaluechanged', (event: Event) => {
      const view = (event.target as unknown as { value?: DataView }).value;
      if (view) this.parse(view);
    });
  }

  private parse(view: DataView): void {
    if (view.byteLength < 2) return;
    const flags = view.getUint8(0);
    const bpm =
      flags & 0x01 && view.byteLength >= 3 ? view.getUint16(1, true) : view.getUint8(1);
    if (bpm < 25 || bpm > 250) return;
    this.bpm = bpm;
    this.emit(bpm);
  }

  get value(): number {
    return this.bpm;
  }
}

/** A crank sensor on the Cycling Speed and Cadence profile: revolutions/min. */
export class CadenceSensor extends BleSensor {
  override name = 'Cadence';
  private lastRevs: number | null = null;
  private lastTime: number | null = null;

  async connect(): Promise<void> {
    const char = await this.open(CSC_SERVICE, CSC_MEASUREMENT, 'Cadence');
    char.addEventListener('characteristicvaluechanged', (event: Event) => {
      const view = (event.target as unknown as { value?: DataView }).value;
      if (view) this.parse(view);
    });
  }

  private parse(view: DataView): void {
    if (view.byteLength < 1) return;
    const flags = view.getUint8(0);
    let offset = 1;
    if (flags & 0x01) offset += 6; // wheel revolutions present: skip them
    if ((flags & 0x02) === 0) return; // no crank data in this frame
    if (offset + 4 > view.byteLength) return;
    const revs = view.getUint16(offset, true);
    const time = view.getUint16(offset + 2, true);

    if (this.lastRevs !== null && this.lastTime !== null) {
      let turns = revs - this.lastRevs;
      if (turns < 0) turns += 0x10000;
      let ticks = time - this.lastTime;
      if (ticks < 0) ticks += 0x10000;
      // A frame with no new crank turn is not a stopped rider: some sensors
      // notify on every wheel event or on a timer between two crank pulses.
      // Keep the last revolution as the reference; the ride's silence timeout
      // turns a crank that really stopped to 0.
      if (turns === 0) return;
      if (ticks > 0) {
        const rpm = (turns * 60 * 1024) / ticks;
        // A crank cannot turn that fast: a gap in the notifications is not a
        // reading, and one turn over a long pause is not a cadence either.
        if (rpm >= 0 && rpm <= 220 && ticks < 4096) this.emit(rpm);
      }
    }
    this.lastRevs = revs;
    this.lastTime = time;
  }

  override disconnect(): void {
    super.disconnect();
    this.lastRevs = null;
    this.lastTime = null;
  }
}
