import { HatchRest, isHatchRest, normalizeId } from './hatch-rest.js';
import { HatchRestAccessory } from './accessory.js';

export const pluginName = 'homebridge-hatch-white-noise-bluetooth';
export const platformName = 'HatchWhiteNoiseBluetooth';

const SCAN_WINDOW_MS = 60 * 1000;
const RESCAN_DELAY_MS = 5 * 60 * 1000;

export class HatchRestBluetoothPlatform {
  constructor(log, config, api, { loadNoble } = {}) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.hap = api.hap;
    this.loadNoble = loadNoble || (async () => (await import('@abandonware/noble')).default);
    this.cached = new Map(); // accessory UUID -> PlatformAccessory
    this.handlers = new Map(); // accessory UUID -> HatchRestAccessory
    this.devices = new Map(); // accessory UUID -> HatchRest
    this.scanTimer = undefined;
    this.scanning = false;

    this.configured = (this.config.devices || [])
      .filter((d) => d && d.address)
      .map((d) => ({ ...d, id: normalizeId(d.address) }));

    if (!config) {
      log.info(`No configuration found for platform ${platformName}`);
      return;
    }

    api.on('didFinishLaunching', () => {
      this.startBluetooth().catch((e) => {
        log.error(`Could not start Bluetooth: ${e.message}`);
        if (/hci-socket|bindings|\.node\b|Cannot find module|was compiled against/i.test(`${e.message} ${e.stack}`)) {
          log.error(
            "The Bluetooth module didn't build for this Node.js version. In the Homebridge Terminal run: " +
              'npm --prefix /var/lib/homebridge rebuild @abandonware/bluetooth-hci-socket @abandonware/noble',
          );
        }
        log.error(
          `On Linux, give Node access to Bluetooth. Over SSH as your own Pi login (the web Terminal can't sudo): ` +
            `sudo setcap cap_net_raw+eip "$(readlink -f ${process.execPath})"`,
        );
      });
    });
    api.on('shutdown', () => {
      this.devices.forEach((device) => device.stop());
      this.noble?.stopScanning?.();
    });
  }

  configureAccessory(accessory) {
    this.log.info(`Restoring cached accessory ${accessory.displayName}`);
    this.cached.set(accessory.UUID, accessory);
    this.handlerFor(accessory);
  }

  accessoryOptions(name) {
    return {
      hap: this.hap,
      log: this.log,
      name,
      soundAccessoryType: this.config.soundAccessoryType,
      defaultVolume: this.config.defaultVolume,
      defaultBrightness: this.config.defaultBrightness,
    };
  }

  handlerFor(accessory) {
    let handler = this.handlers.get(accessory.UUID);
    if (!handler) {
      handler = new HatchRestAccessory(accessory, this.accessoryOptions(accessory.displayName));
      this.handlers.set(accessory.UUID, handler);
    }
    return handler;
  }

  /** The device ids we expect to find: configured ones, or else the cached ones. */
  expectedIds() {
    if (this.configured.length) {
      return this.configured.map((d) => d.id);
    }
    return [...this.cached.values()].map((a) => a.context.deviceId).filter(Boolean);
  }

  allFound() {
    const expected = this.expectedIds();
    const found = new Set([...this.devices.values()].map((d) => d.deviceId));
    return expected.length > 0 && expected.every((id) => found.has(id));
  }

  async startBluetooth() {
    const setcapHint = `sudo setcap cap_net_raw+eip "$(readlink -f ${process.execPath})"`;
    this.log.info(`Starting Bluetooth (Node ${process.version}, ${process.platform}/${process.arch})`);
    const noble = await this.loadNoble();
    this.noble = noble;
    this.log.info('Bluetooth library loaded, waiting for the adapter...');
    noble.on('warning', (message) => this.log.warn(`Bluetooth: ${message}`));
    noble.on('discover', (peripheral) => this.handleDiscover(peripheral));
    noble.on('stateChange', (state) => {
      this.adapterState = state;
      switch (state) {
        case 'poweredOn':
          this.log.info('Bluetooth adapter is on');
          this.scan();
          break;
        case 'unauthorized':
          this.log.error(
            `Homebridge is not allowed to use Bluetooth. Over SSH as your own Pi login (the web Terminal can't sudo), ` +
              `run: ${setcapHint} and restart Homebridge`,
          );
          break;
        case 'poweredOff':
          this.log.error(
            "Bluetooth adapter is off. Over SSH as your own Pi login (the web Terminal can't sudo), run: " +
              'sudo rfkill unblock bluetooth && sudo hciconfig hci0 up',
          );
          break;
        case 'unsupported':
          this.log.error('No usable Bluetooth LE adapter found on this machine');
          break;
        default:
          this.log.warn(`Bluetooth adapter is ${state}`);
      }
    });
    // noble starts its adapter on the first stateChange listener; check it answered
    setTimeout(() => {
      if (!this.adapterState) {
        this.log.error(
          `The Bluetooth adapter didn't respond within 15s. Check it with: hciconfig -a. ` +
            `If it says "Operation not permitted", run over SSH: ${setcapHint}`,
        );
      }
    }, 15000).unref?.();
    if (noble._state === 'poweredOn') {
      this.adapterState = 'poweredOn';
      this.scan();
    }
  }

  async scan() {
    if (this.scanning || this.allFound()) {
      return;
    }
    clearTimeout(this.scanTimer);
    this.scanning = true;
    this.seen = new Map();
    this.log.info('Scanning for Hatch Rest devices over Bluetooth...');
    try {
      await this.noble.startScanningAsync([], false);
    } catch (e) {
      this.scanning = false;
      this.log.error(`Bluetooth scan failed: ${e.message}`);
      this.scanTimer = setTimeout(() => this.scan(), RESCAN_DELAY_MS);
      return;
    }
    this.scanTimer = setTimeout(() => this.stopScan(), SCAN_WINDOW_MS);
  }

  async stopScan() {
    clearTimeout(this.scanTimer);
    if (!this.scanning) {
      return;
    }
    this.scanning = false;
    await this.noble.stopScanningAsync().catch(() => undefined);
    const seen = this.seen ? this.seen.size : 0;
    this.log.info(`Scan finished: saw ${seen} Bluetooth device${seen === 1 ? '' : 's'}`);
    if (!seen) {
      this.log.warn('Saw no Bluetooth devices at all: the adapter is on but not receiving. Over SSH, try: sudo hciconfig hci0 reset');
    }
    if (!this.devices.size && !this.expectedIds().length) {
      this.log.warn(
        'No Hatch Rest found. Is it plugged in, within range, and not connected to the Hatch app on a phone? ' +
          'Set "debug": true to list every Bluetooth device seen.',
      );
    }
    if (!this.allFound()) {
      const missing = this.expectedIds().filter(
        (id) => ![...this.devices.values()].some((d) => d.deviceId === id),
      );
      if (missing.length) {
        this.log.warn(`Still looking for: ${missing.join(', ')}`);
      }
      this.scanTimer = setTimeout(() => this.scan(), RESCAN_DELAY_MS);
    }
  }

  handleDiscover(peripheral) {
    const ids = [normalizeId(peripheral.address), normalizeId(peripheral.id)].filter(Boolean);
    const label = `${peripheral.address || peripheral.id} "${peripheral.advertisement?.localName || ''}"`;
    if (this.seen && !this.seen.has(peripheral.id)) {
      this.seen.set(peripheral.id, label);
      if (this.config.debug) {
        const mfr = peripheral.advertisement?.manufacturerData?.toString('hex') || '-';
        this.log.info(`Saw ${label} manufacturer data ${mfr}, signal ${peripheral.rssi} dBm`);
      }
    }
    const configuredEntry = this.configured.find((d) => ids.includes(d.id));
    if (this.configured.length && !configuredEntry) {
      if (isHatchRest(peripheral) && !this.warnedSkip?.has(peripheral.id)) {
        (this.warnedSkip ||= new Set()).add(peripheral.id);
        this.log.warn(
          `Saw a Hatch Rest at ${label}, but it isn't in your "devices" list, so it's skipped. ` +
            'Use this address in the list, or remove the list to add every Rest.',
        );
      }
      return;
    }
    if (!configuredEntry && !isHatchRest(peripheral)) {
      return;
    }
    const deviceId = configuredEntry ? configuredEntry.id : ids[0];
    const uuid = this.hap.uuid.generate(`hatch-rest-bluetooth:${deviceId}`);
    if (this.devices.has(uuid)) {
      return;
    }

    const name =
      configuredEntry?.name || this.cached.get(uuid)?.displayName || peripheral.advertisement?.localName || 'Hatch Rest';
    this.log.info(`Found ${name} (${peripheral.address || peripheral.id}, signal ${peripheral.rssi} dBm)`);

    let accessory = this.cached.get(uuid);
    if (!accessory) {
      accessory = new this.api.platformAccessory(name, uuid, this.hap.Categories.FAN);
      accessory.context.deviceId = deviceId;
      this.cached.set(uuid, accessory);
      this.handlerFor(accessory);
      this.api.registerPlatformAccessories(pluginName, platformName, [accessory]);
      this.log.info(`Added ${name} to HomeKit`);
    }
    accessory.context.deviceId = deviceId;

    const stayConnected = this.config.stayConnected !== false;
    const device = new HatchRest(peripheral, {
      name,
      log: this.log,
      stayConnected,
      idleDisconnectSeconds: this.config.idleDisconnectSeconds ?? 30,
      pollIntervalSeconds: this.config.pollIntervalSeconds ?? (stayConnected ? 30 : 300),
    });
    device.deviceId = deviceId;
    this.devices.set(uuid, device);
    this.handlerFor(accessory).attach(device);

    // Some adapters can't connect while scanning
    if (this.allFound()) {
      this.stopScan().finally(() => device.start());
    } else {
      device.start();
    }
  }
}
