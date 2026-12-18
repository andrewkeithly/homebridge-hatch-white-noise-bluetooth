import { EventEmitter } from 'node:events';

/**
 * Bluetooth LE protocol for the original Hatch Rest (the Bluetooth-only model).
 *
 * Commands are ASCII strings written to the TX characteristic:
 *   SIxx        power, 01 = on, 00 = off
 *   SNxx        sound track (03 = White Noise, 00 = no sound)
 *   SVxx        volume 00-ff
 *   SCrrggbbxx  light color and brightness, each 00-ff
 *
 * The feedback characteristic returns the current state:
 *   [5]='C' [6..8]=r,g,b [9]=brightness  [10]='S' [11]=track [12]=volume
 *   [13]='P' [14]=power flags (top two bits set = off)
 */
export const TX_UUID = '022400025efd47eb9c1ade53f7a2b232';
export const FEEDBACK_UUID = '022600025efd47eb9c1ade53f7a2b232';
export const REST_SERVICE_UUID = '022400015efd47eb9c1ade53f7a2b232';
export const HATCH_MANUFACTURER_ID = 1076;
export const HATCH_MAC_PREFIX = 'f35311';

export const Track = { None: 0, WhiteNoise: 3 };

const COMMAND_GAP_MS = 120;
const SETTLE_MS = 250;
// A Pi's built-in radio at a weak signal can need 40s+ to establish a link
const CONNECT_TIMEOUT_MS = 90 * 1000;
const STEP_TIMEOUT_MS = 15 * 1000;
const LINK_DROP_RETRY_MS = 1000;

class LinkDroppedError extends Error {
  constructor() {
    super('Link dropped right after connecting (weak signal)');
    this.retryQuickly = true;
  }
}
const IO_TIMEOUT_MS = 10 * 1000;
const MIN_RECONNECT_MS = 5000;
const MAX_RECONNECT_MS = 5 * 60 * 1000;

export function normalizeId(value) {
  return String(value || '').toLowerCase().replace(/[^0-9a-f]/g, '');
}

/** True when a noble peripheral looks like a Hatch Rest. */
export function isHatchRest(peripheral) {
  const adv = peripheral.advertisement || {};
  const data = adv.manufacturerData;
  if (data && data.length >= 2 && data.readUInt16LE(0) === HATCH_MANUFACTURER_ID) {
    return true;
  }
  if ((adv.serviceUuids || []).map(normalizeId).includes(REST_SERVICE_UUID)) {
    return true;
  }
  if (normalizeId(peripheral.address).startsWith(HATCH_MAC_PREFIX)) {
    return true;
  }
  return /hatch/i.test(adv.localName || '');
}

export function parseFeedback(buffer) {
  if (!buffer || buffer.length < 15) {
    throw new Error(`Feedback too short (${buffer ? buffer.length : 0} bytes)`);
  }
  if (buffer[5] !== 0x43 || buffer[10] !== 0x53 || buffer[13] !== 0x50) {
    throw new Error(`Unexpected feedback layout: ${buffer.toString('hex')}`);
  }
  return {
    r: buffer[6],
    g: buffer[7],
    b: buffer[8],
    brightness: buffer[9],
    track: buffer[11],
    volume: buffer[12],
    power: (buffer[14] & 0xc0) === 0,
  };
}

const hex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');

export const command = {
  power: (on) => `SI${on ? '01' : '00'}`,
  track: (track) => `SN${hex(track)}`,
  volume: (volume) => `SV${hex(volume)}`,
  color: ({ r, g, b }, brightness) => {
    // 254,254,254 switches the Rest into its rainbow gradient mode
    if (r === 254 && g === 254 && b === 254) {
      r = g = b = 255;
    }
    return `SC${hex(r)}${hex(g)}${hex(b)}${hex(brightness)}`;
  },
};

/**
 * The commands that move the device from `state` towards `target`.
 * target: { soundOn, volume (1-255), lightOn, r, g, b, brightness (1-255) }
 */
export function commandsFor(state, target) {
  const power = target.soundOn || target.lightOn;
  if (!power) {
    return state.power ? [command.power(false)] : [];
  }
  const commands = [];
  if (target.soundOn) {
    if (state.track !== Track.WhiteNoise) {
      commands.push(command.track(Track.WhiteNoise));
    }
    if (state.volume !== target.volume) {
      commands.push(command.volume(target.volume));
    }
  } else if (state.track !== Track.None) {
    commands.push(command.track(Track.None));
  }
  const brightness = target.lightOn ? target.brightness : 0;
  if (
    state.brightness !== brightness ||
    (brightness > 0 && (state.r !== target.r || state.g !== target.g || state.b !== target.b))
  ) {
    commands.push(command.color(target, brightness));
  }
  if (!state.power) {
    commands.push(command.power(true));
  }
  return commands;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * One Hatch Rest, reached through a noble peripheral.
 * Emits 'state' with the parsed feedback and 'connected' / 'disconnected'.
 */
export class HatchRest extends EventEmitter {
  constructor(peripheral, options = {}) {
    super();
    this.peripheral = peripheral;
    this.name = options.name || peripheral.advertisement?.localName || 'Hatch Rest';
    this.log = options.log || console;
    this.stayConnected = options.stayConnected !== false;
    this.idleDisconnectMs = (options.idleDisconnectSeconds ?? 30) * 1000;
    this.pollMs = (options.pollIntervalSeconds ?? 30) * 1000;
    this.state = undefined;
    this.connected = false;
    this.tx = undefined;
    this.feedback = undefined;
    this.queue = Promise.resolve();
    this.connecting = undefined;
    this.reconnectDelay = MIN_RECONNECT_MS;
    this.timers = {};
    this.stopped = false;

    peripheral.on('disconnect', () => this.handleDisconnect());
  }

  get address() {
    return this.peripheral.address && this.peripheral.address !== 'unknown'
      ? this.peripheral.address
      : this.peripheral.id;
  }

  start() {
    this.schedulePoll(0);
  }

  stop() {
    this.stopped = true;
    Object.values(this.timers).forEach(clearTimeout);
    if (this.connected) {
      this.peripheral.disconnectAsync().catch(() => undefined);
    }
  }

  /** Serialize all Bluetooth work so commands never interleave. A stuck link is reset. */
  run(task) {
    const guarded = async () => {
      try {
        return await task();
      } catch (e) {
        if (this.connected && /timed out/i.test(e.message)) {
          this.log.warn(`${this.name}: ${e.message}, reconnecting`);
          await this.reset();
        }
        throw e;
      }
    };
    const result = this.queue.then(guarded, guarded);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async connect() {
    if (this.connected) {
      return;
    }
    if (!this.connecting) {
      this.connecting = this.doConnect().finally(() => {
        this.connecting = undefined;
      });
    }
    return this.connecting;
  }

  async doConnect() {
    const started = Date.now();
    const peripheral = this.peripheral;
    try {
      // A link left over from an earlier attempt that finished late: reuse it
      if (peripheral.state !== 'connected') {
        this.log.info(`${this.name}: connecting (can take up to a minute when the signal is weak)...`);
        await withTimeout(peripheral.connectAsync(), CONNECT_TIMEOUT_MS, 'Connection timed out');
      }
      this.clearStaleListeners();
      // At a weak signal the controller often reports "connected" and then drops the
      // link within milliseconds (HCI 0x3e). noble keeps going on the dead link, so
      // stop as soon as it drops rather than waiting for a timeout.
      let onDrop;
      const dropped = new Promise((_, reject) => {
        onDrop = () => reject(new LinkDroppedError());
        peripheral.once('disconnect', onDrop);
      });
      dropped.catch(() => undefined);
      let characteristics;
      try {
        ({ characteristics } = await Promise.race([
          withTimeout(
            peripheral.discoverSomeServicesAndCharacteristicsAsync([], [TX_UUID, FEEDBACK_UUID]),
            STEP_TIMEOUT_MS,
            'Service discovery timed out',
          ),
          dropped,
        ]));
      } finally {
        peripheral.removeListener('disconnect', onDrop);
      }
      this.tx = characteristics.find((c) => normalizeId(c.uuid) === TX_UUID);
      this.feedback = characteristics.find((c) => normalizeId(c.uuid) === FEEDBACK_UUID);
      if (!this.tx || !this.feedback) {
        throw new Error('This device does not look like a Hatch Rest (characteristics not found)');
      }
      if ((this.feedback.properties || []).includes('notify')) {
        this.feedback.removeAllListeners('data');
        this.feedback.on('data', (data) => this.handleFeedback(data));
        // The Rest then reports its state every second; reads still work without it
        await withTimeout(this.feedback.subscribeAsync(), IO_TIMEOUT_MS, 'Subscribe timed out').catch((e) => {
          this.log.debug(`${this.name}: could not subscribe to updates (${e.message})`);
        });
      }
    } catch (e) {
      await this.reset();
      throw e;
    }
    this.connected = true;
    this.reconnectDelay = MIN_RECONNECT_MS;
    this.log.info(`${this.name}: connected in ${Math.round((Date.now() - started) / 1000)}s`);
    this.emit('connected');
  }

  /** Drop a half-made or broken link so the next attempt starts clean. */
  async reset() {
    try {
      this.peripheral.cancelConnect?.();
    } catch {
      // nothing to cancel
    }
    if (this.peripheral.state === 'connected' || this.peripheral.state === 'connecting' || this.connected) {
      await withTimeout(this.peripheral.disconnectAsync(), IO_TIMEOUT_MS, 'Disconnect timed out').catch(() => undefined);
    }
    this.connected = false;
    this.tx = undefined;
    this.clearStaleListeners();
  }

  /**
   * noble keeps the listeners of a request we gave up on. On the next connection
   * a leftover 'servicesDiscover' listener starts a second discovery, and noble then
   * routes replies to that second set of characteristic objects, so reads and
   * subscribes on ours never complete. Only our own requests add these listeners.
   */
  clearStaleListeners() {
    const p = this.peripheral;
    for (const event of ['connect', 'servicesDiscover', 'rssiUpdate']) {
      p.removeAllListeners?.(event);
    }
    for (const service of p.services || []) {
      service.removeAllListeners?.();
      for (const characteristic of service.characteristics || []) {
        characteristic.removeAllListeners?.();
        for (const descriptor of characteristic.descriptors || []) {
          descriptor.removeAllListeners?.();
        }
      }
    }
    if (this.feedback) {
      this.feedback = undefined;
    }
  }

  handleDisconnect() {
    const wasConnected = this.connected;
    this.connected = false;
    this.tx = undefined;
    this.clearStaleListeners();
    if (wasConnected) {
      this.log.info(`${this.name}: disconnected`);
      this.emit('disconnected');
    }
    // A drop during an attempt is retried by that attempt
    if (wasConnected && this.stayConnected && !this.stopped) {
      this.schedulePoll(MIN_RECONNECT_MS);
    }
  }

  handleFeedback(data) {
    try {
      const state = parseFeedback(data);
      this.state = state;
      this.emit('state', state);
      return state;
    } catch (e) {
      this.log.debug(`${this.name}: ignoring feedback (${e.message})`);
      return undefined;
    }
  }

  async readState() {
    const data = await withTimeout(this.feedback.readAsync(), IO_TIMEOUT_MS, 'Read timed out');
    const state = this.handleFeedback(data);
    if (!state) {
      throw new Error(`Could not read state from ${this.name}`);
    }
    return state;
  }

  /** Connect if needed and read the current state. */
  refresh() {
    return this.run(async () => {
      await this.connect();
      const state = await this.readState();
      this.scheduleIdleDisconnect();
      return state;
    });
  }

  /** Bring the device to `target` (see commandsFor). Retries once after re-reading. */
  apply(target) {
    return this.run(async () => {
      await this.connect();
      let state = await this.readState();
      for (let pass = 0; pass < 3; pass++) {
        const commands = commandsFor(state, target);
        if (!commands.length) {
          break;
        }
        for (const cmd of commands) {
          this.log.debug(`${this.name}: -> ${cmd}`);
          await withTimeout(this.tx.writeAsync(Buffer.from(cmd, 'utf8'), false), IO_TIMEOUT_MS, 'Write timed out');
          await delay(COMMAND_GAP_MS);
        }
        await delay(SETTLE_MS);
        state = await this.readState();
      }
      this.scheduleIdleDisconnect();
      return state;
    });
  }

  scheduleIdleDisconnect() {
    clearTimeout(this.timers.idle);
    if (this.stayConnected) {
      return;
    }
    this.timers.idle = setTimeout(() => {
      this.run(async () => {
        if (this.connected) {
          this.log.debug(`${this.name}: disconnecting while idle`);
          await this.peripheral.disconnectAsync().catch(() => undefined);
        }
      });
    }, this.idleDisconnectMs);
  }

  schedulePoll(ms) {
    clearTimeout(this.timers.poll);
    if (this.stopped) {
      return;
    }
    this.timers.poll = setTimeout(async () => {
      try {
        await this.refresh();
        this.schedulePoll(this.pollMs);
      } catch (e) {
        if (e.retryQuickly) {
          this.log.info(`${this.name}: ${e.message}, retrying`);
          this.schedulePoll(LINK_DROP_RETRY_MS);
          return;
        }
        this.log.warn(
          `${this.name}: ${e.message}. Retrying in ${Math.round(this.reconnectDelay / 1000)}s`,
        );
        const retry = this.reconnectDelay;
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_MS);
        this.schedulePoll(retry);
      }
    }, ms);
  }
}
