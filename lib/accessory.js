import { hsToRgb, rgbToHs, toByte, toPercent } from './colors.js';

const DEBOUNCE_MS = 80;

/**
 * A Hatch Rest in Apple Home as two controls on one accessory:
 *   White Noise (fan or light tile): on/off plays White Noise, the slider is volume
 *   Light (color light): on/off, brightness and color
 *
 * The sound is always White Noise: turning it on switches away from any
 * other track chosen in the Hatch app.
 */
export class HatchRestAccessory {
  constructor(accessory, { hap, log, name, soundAccessoryType = 'fan', defaultVolume = 30, defaultBrightness = 50 }) {
    this.accessory = accessory;
    this.hap = hap;
    this.log = log;
    this.name = name || accessory.displayName;
    this.defaultVolume = clampPercent(defaultVolume) || 30;
    this.defaultBrightness = clampPercent(defaultBrightness) || 50;
    this.device = undefined;
    this.lastStateAt = 0;
    this.changeSeq = 0;
    this.flushTimer = undefined;
    // true from a HomeKit change until the device has confirmed it
    this.busy = false;

    const cached = accessory.context.desired || {};
    this.desired = {
      soundOn: false,
      lightOn: false,
      volume: clampPercent(cached.volume) || this.defaultVolume,
      brightness: clampPercent(cached.brightness) || this.defaultBrightness,
      hue: Number.isFinite(cached.hue) ? cached.hue : 30,
      saturation: Number.isFinite(cached.saturation) ? cached.saturation : 100,
    };

    const { Service, Characteristic } = hap;
    const useLightForSound = soundAccessoryType === 'light';
    const SoundService = useLightForSound ? Service.Lightbulb : Service.Fan;
    this.SoundLevel = useLightForSound ? Characteristic.Brightness : Characteristic.RotationSpeed;

    // Drop a sound service left over from a different soundAccessoryType
    for (const service of [...accessory.services]) {
      if (service.subtype === 'sound' && service.UUID !== SoundService.UUID) {
        accessory.removeService(service);
      }
    }

    accessory
      .getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Hatch')
      .setCharacteristic(Characteristic.Model, 'Rest (Bluetooth)');

    this.sound = this.getService(SoundService, 'sound', `${this.name} White Noise`);
    this.light = this.getService(Service.Lightbulb, 'light', `${this.name} Light`);
    this.sound.setPrimaryService?.(true);

    this.sound
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.get('soundOn'))
      .onSet((on) => this.setSoundOn(on));
    this.sound
      .getCharacteristic(this.SoundLevel)
      .setProps({ minValue: 0, maxValue: 100, minStep: 1 })
      .onGet(() => this.get('volume'))
      .onSet((level) => this.setVolume(level));

    this.light
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.get('lightOn'))
      .onSet((on) => this.setLightOn(on));
    this.light
      .getCharacteristic(Characteristic.Brightness)
      .onGet(() => this.get('brightness'))
      .onSet((level) => this.setBrightness(level));
    this.light
      .getCharacteristic(Characteristic.Hue)
      .onGet(() => this.get('hue'))
      .onSet((hue) => this.setColor({ hue: Number(hue) }));
    this.light
      .getCharacteristic(Characteristic.Saturation)
      .onGet(() => this.get('saturation'))
      .onSet((saturation) => this.setColor({ saturation: Number(saturation) }));
  }

  getService(ServiceType, subtype, displayName) {
    const { Characteristic } = this.hap;
    let service = this.accessory.getServiceById(ServiceType, subtype);
    if (!service) {
      service = this.accessory.addService(ServiceType, displayName, subtype);
      if (Characteristic.ConfiguredName) {
        service.addOptionalCharacteristic?.(Characteristic.ConfiguredName);
        service.setCharacteristic(Characteristic.ConfiguredName, displayName);
      }
    }
    return service;
  }

  attach(device) {
    this.device = device;
    this.accessory
      .getService(this.hap.Service.AccessoryInformation)
      .setCharacteristic(this.hap.Characteristic.SerialNumber, device.address || 'unknown');
    device.on('state', (state) => this.handleState(state));
    if (device.state) {
      this.handleState(device.state);
    }
  }

  get reachable() {
    if (!this.device || !this.lastStateAt) {
      return false;
    }
    const maxAge = Math.max(3 * (this.device.pollMs || 30000), 2 * 60 * 1000);
    return Date.now() - this.lastStateAt < maxAge;
  }

  get(key) {
    if (!this.reachable) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.desired[key];
  }

  setSoundOn(on) {
    if (on) {
      this.desired.soundOn = true;
      if (!this.desired.volume) {
        this.desired.volume = this.defaultVolume;
      }
      this.log.info(`${this.name}: White Noise on at ${this.desired.volume}%`);
    } else {
      this.desired.soundOn = false;
      this.log.info(`${this.name}: White Noise off`);
    }
    this.changed();
  }

  setVolume(level) {
    const volume = clampPercent(level);
    if (volume === 0) {
      // HomeKit sends On=false alongside a 0 level, which stops the sound
      return;
    }
    this.desired.volume = volume;
    this.desired.soundOn = true;
    this.changed();
  }

  setLightOn(on) {
    this.desired.lightOn = Boolean(on);
    if (on && !this.desired.brightness) {
      this.desired.brightness = this.defaultBrightness;
    }
    this.log.info(`${this.name}: light ${on ? 'on' : 'off'}`);
    this.changed();
  }

  setBrightness(level) {
    const brightness = clampPercent(level);
    if (brightness === 0) {
      return;
    }
    this.desired.brightness = brightness;
    this.desired.lightOn = true;
    this.changed();
  }

  setColor(color) {
    Object.assign(this.desired, color);
    this.changed();
  }

  /** Coalesce bursts (HomeKit sends hue and saturation separately) into one write. */
  changed() {
    this.changeSeq++;
    this.busy = true;
    this.accessory.context.desired = { ...this.desired };
    this.pushValues();
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flush(), DEBOUNCE_MS);
  }

  async flush() {
    if (!this.device) {
      this.busy = false;
      this.log.warn(`${this.name}: not found over Bluetooth yet, ignoring the change`);
      return;
    }
    const seq = this.changeSeq;
    const d = this.desired;
    const target = {
      soundOn: d.soundOn,
      volume: Math.max(1, toByte(d.volume)),
      lightOn: d.lightOn,
      brightness: Math.max(1, toByte(d.brightness)),
      ...hsToRgb(d.hue, d.saturation),
    };
    try {
      const state = await this.device.apply(target);
      if (seq === this.changeSeq) {
        this.busy = false;
        this.handleState(state, true);
      }
    } catch (e) {
      if (seq === this.changeSeq) {
        this.busy = false;
      }
      this.log.error(`${this.name}: could not update over Bluetooth: ${e.message}`);
    }
  }

  handleState(state, force = false) {
    this.lastStateAt = Date.now();
    // Don't let an older reading undo a change that hasn't been sent yet
    if (!force && this.busy) {
      return;
    }
    const d = this.desired;
    d.soundOn = state.power && state.track !== 0;
    if (state.volume > 0) {
      d.volume = Math.max(1, toPercent(state.volume));
    }
    d.lightOn = state.power && state.brightness > 0;
    if (state.brightness > 0) {
      d.brightness = Math.max(1, toPercent(state.brightness));
      if (state.r || state.g || state.b) {
        const { hue, saturation } = rgbToHs(state);
        // Pure white has no hue; keep the last one
        if (saturation > 0) {
          d.hue = hue;
        }
        d.saturation = saturation;
      }
    }
    this.accessory.context.desired = { ...d };
    this.pushValues();
  }

  pushValues() {
    const { Characteristic } = this.hap;
    const d = this.desired;
    this.sound.updateCharacteristic(Characteristic.On, d.soundOn);
    this.sound.updateCharacteristic(this.SoundLevel, d.volume);
    this.light.updateCharacteristic(Characteristic.On, d.lightOn);
    this.light.updateCharacteristic(Characteristic.Brightness, d.brightness);
    this.light.updateCharacteristic(Characteristic.Hue, d.hue);
    this.light.updateCharacteristic(Characteristic.Saturation, d.saturation);
  }
}

function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(number)));
}
