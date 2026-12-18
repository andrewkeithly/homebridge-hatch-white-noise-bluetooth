import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as hapNodejs from 'hap-nodejs';
import { commandsFor, parseFeedback, isHatchRest, TX_UUID, FEEDBACK_UUID } from '../lib/hatch-rest.js';
import { hsToRgb, rgbToHs, toByte, toPercent } from '../lib/colors.js';
import { HatchRestBluetoothPlatform } from '../lib/platform.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- a simulated Hatch Rest ----------
class FakeRest {
  constructor() {
    this.state = { r: 255, g: 0, b: 0, brightness: 0, track: 5, volume: 0, power: false };
    this.writes = [];
  }
  feedback() {
    const s = this.state;
    return Buffer.from([0, 0, 0, 0, 0, 0x43, s.r, s.g, s.b, s.brightness, 0x53, s.track, s.volume, 0x50, s.power ? 0x00 : 0xc0]);
  }
  write(cmd) {
    this.writes.push(cmd);
    const n = (i) => parseInt(cmd.slice(i, i + 2), 16);
    switch (cmd.slice(0, 2)) {
      case 'SI': this.state.power = n(2) === 1; break;
      case 'SN': this.state.track = n(2); break;
      case 'SV': this.state.volume = n(2); break;
      case 'SC': Object.assign(this.state, { r: n(2), g: n(4), b: n(6), brightness: n(8) }); break;
      default: throw new Error(`bad command ${cmd}`);
    }
  }
}

class FakeCharacteristic extends EventEmitter {
  constructor(uuid, rest) {
    super();
    this.uuid = uuid;
    this.rest = rest;
    this.properties = uuid === FEEDBACK_UUID ? ['read'] : ['write'];
  }
  async readAsync() { return this.rest.feedback(); }
  async writeAsync(data) { this.rest.write(data.toString('utf8')); }
  async subscribeAsync() {}
}

class FakePeripheral extends EventEmitter {
  constructor(rest) {
    super();
    this.rest = rest;
    this.id = 'f35311aabbcc';
    this.address = 'f3:53:11:aa:bb:cc';
    this.rssi = -60;
    this.advertisement = { localName: 'Hatch Rest', manufacturerData: Buffer.from([0x34, 0x04, 1]) };
  }
  async connectAsync() {}
  async disconnectAsync() { this.emit('disconnect'); }
  async discoverSomeServicesAndCharacteristicsAsync() {
    return { characteristics: [new FakeCharacteristic(TX_UUID, this.rest), new FakeCharacteristic(FEEDBACK_UUID, this.rest)] };
  }
}

class FakeNoble extends EventEmitter {
  _state = 'unknown';
  constructor(peripheral) {
    super();
    this.peripheral = peripheral;
    // Like noble: the adapter starts when the first stateChange listener is added
    this.on('newListener', (event) => {
      if (event === 'stateChange' && this._state === 'unknown') {
        process.nextTick(() => { this._state = 'poweredOn'; this.emit('stateChange', 'poweredOn'); });
      }
    });
  }
  async startScanningAsync() { setTimeout(() => this.emit('discover', this.peripheral), 5); }
  async stopScanningAsync() {}
}

const quietLog = Object.assign(() => {}, { info() {}, warn() {}, error: console.error, debug() {} });

// ---------- unit tests ----------
test('parses feedback', () => {
  const rest = new FakeRest();
  rest.state = { r: 1, g: 2, b: 3, brightness: 4, track: 3, volume: 99, power: true };
  assert.deepEqual(parseFeedback(rest.feedback()), rest.state);
  assert.throws(() => parseFeedback(Buffer.alloc(15)));
});

test('detects a Hatch Rest', () => {
  assert.ok(isHatchRest(new FakePeripheral(new FakeRest())));
  assert.ok(!isHatchRest({ address: '11:22:33:44:55:66', advertisement: { localName: 'Speaker' } }));
});

test('builds commands', () => {
  const off = { r: 0, g: 0, b: 0, brightness: 0, track: 5, volume: 0, power: false };
  assert.deepEqual(
    commandsFor(off, { soundOn: true, volume: 77, lightOn: false, r: 255, g: 0, b: 0, brightness: 128 }),
    ['SN03', 'SV4d', 'SI01'],
  );
  const on = { r: 255, g: 0, b: 0, brightness: 128, track: 3, volume: 77, power: true };
  assert.deepEqual(commandsFor(on, { soundOn: false, lightOn: false }), ['SI00']);
  assert.deepEqual(
    commandsFor(on, { soundOn: false, volume: 77, lightOn: true, r: 255, g: 0, b: 0, brightness: 128 }),
    ['SN00'],
  );
  // never sends the rainbow-gradient color by accident
  assert.deepEqual(
    commandsFor(on, { soundOn: true, volume: 77, lightOn: true, r: 254, g: 254, b: 254, brightness: 10 }),
    ['SCffffff0a'],
  );
});

test('color conversions round-trip', () => {
  for (const [h, s] of [[0, 100], [120, 100], [240, 50], [30, 80], [300, 25]]) {
    const back = rgbToHs(hsToRgb(h, s));
    assert.ok(Math.abs(back.hue - h) <= 2, `hue ${h} -> ${back.hue}`);
    assert.ok(Math.abs(back.saturation - s) <= 1, `sat ${s} -> ${back.saturation}`);
  }
  for (let p = 0; p <= 100; p++) assert.equal(toPercent(toByte(p)), p);
});

// ---------- end to end through HAP ----------
test('HomeKit controls drive the Rest over Bluetooth', async () => {
  const { Service, Characteristic } = hapNodejs;
  const rest = new FakeRest();
  const noble = new FakeNoble(new FakePeripheral(rest));
  const api = Object.assign(new EventEmitter(), {
    hap: hapNodejs,
    platformAccessory: class extends hapNodejs.Accessory {
      constructor(name, uuid) { super(name, uuid); this.displayName = name; this.context = {}; }
    },
    registered: [],
    registerPlatformAccessories(_p, _n, accessories) { this.registered.push(...accessories); },
  });
  const platform = new HatchRestBluetoothPlatform(quietLog, { platform: 'HatchWhiteNoiseBluetooth' }, api, {
    loadNoble: async () => noble,
  });
  api.emit('didFinishLaunching');
  await sleep(100);

  assert.equal(api.registered.length, 1);
  const accessory = api.registered[0];
  const sound = accessory.getServiceById(Service.Fan, 'sound');
  const light = accessory.getServiceById(Service.Lightbulb, 'light');
  assert.ok(sound && light);

  // Starts reflecting the device: off
  assert.equal(await sound.getCharacteristic(Characteristic.On).handleGetRequest(), false);

  // Turn White Noise on -> track 3 at default volume, even though track 5 was selected
  await sound.getCharacteristic(Characteristic.On).handleSetRequest(true);
  await sleep(500);
  assert.equal(rest.state.power, true);
  assert.equal(rest.state.track, 3);
  assert.equal(rest.state.volume, toByte(30));
  assert.equal(rest.state.brightness, 0, 'light stays off');

  // Volume
  await sound.getCharacteristic(Characteristic.RotationSpeed).handleSetRequest(60);
  await sleep(500);
  assert.equal(rest.state.volume, toByte(60));

  // Light: Home app sends hue and saturation separately; they should coalesce
  rest.writes = [];
  await light.getCharacteristic(Characteristic.On).handleSetRequest(true);
  await light.getCharacteristic(Characteristic.Hue).handleSetRequest(240);
  await light.getCharacteristic(Characteristic.Saturation).handleSetRequest(100);
  await light.getCharacteristic(Characteristic.Brightness).handleSetRequest(40);
  await sleep(500);
  assert.deepEqual(
    { r: rest.state.r, g: rest.state.g, b: rest.state.b, brightness: rest.state.brightness },
    { r: 0, g: 0, b: 255, brightness: toByte(40) },
  );
  assert.deepEqual(rest.writes, [`SC0000ff${toByte(40).toString(16)}`]);

  // Sound off keeps the light on
  await sound.getCharacteristic(Characteristic.On).handleSetRequest(false);
  await sleep(500);
  assert.equal(rest.state.power, true);
  assert.equal(rest.state.track, 0);

  // Light off too -> device powers off
  await light.getCharacteristic(Characteristic.On).handleSetRequest(false);
  await sleep(500);
  assert.equal(rest.state.power, false);

  // Changes made on the device (e.g. the Hatch app) show up in HomeKit after a poll
  rest.state = { r: 0, g: 255, b: 0, brightness: 255, track: 3, volume: 128, power: true };
  const device = [...platform.devices.values()][0];
  await device.refresh();
  assert.equal(await sound.getCharacteristic(Characteristic.On).handleGetRequest(), true);
  assert.equal(await sound.getCharacteristic(Characteristic.RotationSpeed).handleGetRequest(), 50);
  assert.equal(await light.getCharacteristic(Characteristic.Hue).handleGetRequest(), 120);
  assert.equal(await light.getCharacteristic(Characteristic.Brightness).handleGetRequest(), 100);

  api.emit('shutdown');
});

test('recovers when the link drops right after connecting (weak signal)', async () => {
  const { HatchRest } = await import('../lib/hatch-rest.js');
  const rest = new FakeRest();
  const peripheral = new FakePeripheral(rest);
  let attempts = 0;
  peripheral.state = 'disconnected';
  peripheral.connectAsync = async function () {
    attempts++;
    this.state = 'connected';
    if (attempts === 1) {
      // controller says connected, then HCI 0x3e drops the link
      setTimeout(() => { this.state = 'disconnected'; this.emit('disconnect'); }, 150);
    }
  };
  const realDiscover = peripheral.discoverSomeServicesAndCharacteristicsAsync.bind(peripheral);
  peripheral.discoverSomeServicesAndCharacteristicsAsync = function (...args) {
    // noble never answers discovery on the dead link
    return attempts === 1 ? new Promise(() => {}) : realDiscover(...args);
  };
  const device = new HatchRest(peripheral, { log: quietLog, name: 'Test Rest' });
  const started = Date.now();
  device.start();
  await new Promise((resolve, reject) => {
    device.once('state', resolve);
    setTimeout(() => reject(new Error('did not recover within 5s')), 5000);
  });
  device.stop();
  assert.equal(attempts, 2);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started}ms`);
});
