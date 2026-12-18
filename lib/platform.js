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
          `On Linux, give Node access to Bluetooth: sudo setcap cap_net_raw+eip "$(readlink -f ${process.execPath})"`,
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
    const noble = await this.loadNoble();
    this.noble = noble;
    noble.on('discover', (peripheral) => this.handleDiscover(peripheral));
    noble.on('stateChange', (state) => {
      this.log.debug(`Bluetooth adapter is ${state}`);
      if (state === 'poweredOn') {
        this.scan();
      } else if (state === 'unauthorized') {
        this.log.error('Homebridge is not allowed to use Bluetooth on this machine');
      }
    });
    if (noble.state === 'poweredOn' || noble._state === 'poweredOn') {
      this.scan();
    }
  }

  async scan() {
    if (this.scanning || this.allFound()) {
      return;
    }
    clearTimeout(this.scanTimer);
    this.scanning = true;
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
    if (!this.devices.size && !this.expectedIds().length) {
      this.log.warn('No Hatch Rest found. Is it powered, in range, and not connected to a phone?');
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
    const configuredEntry = this.configured.find((d) => ids.includes(d.id));
    if (this.configured.length ? !configuredEntry : !isHatchRest(peripheral)) {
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
