'use strict';
// Behaviour tests for the Neo valve app with a mocked Homey SDK and a fake Shelly HTTP server.
const Module = require('module');
const http = require('http');
const assert = require('assert');
const path = require('path');

const APP = path.resolve(process.argv[2] || path.join(__dirname, '..', 'app'));

// Mock homey sdk
class Card {
  constructor(id) { this.id = id; this.fired = []; this.listener = null; }
  registerRunListener(fn) { this.listener = fn; return this; }
  async trigger(device, tokens, state) {
    if (this.listener && !(await this.listener({ ...(this.args || {}), device }, state))) return;
    this.fired.push({ tokens, state });
  }
}
function makeHomey() {
  const cards = {};
  const card = id => (cards[id] = cards[id] || new Card(id));
  const timers = new Set();
  return {
    cards,
    flow: { getDeviceTriggerCard: card, getConditionCard: card, getActionCard: card },
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); timers.add(t); return t; },
    clearTimeout: t => clearTimeout(t),
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); timers.add(t); return t; },
    clearInterval: t => clearInterval(t),
    clearAll: () => timers.forEach(t => { clearTimeout(t); clearInterval(t); }),
    settings: { store: {}, on() {}, get(k) { return this.store[k]; }, set(k, v) { this.store[k] = v; } },
    api: { realtime: async () => {} },
  };
}
class Base { log() {} error() {} }
class Device extends Base {
  constructor(homey, driver, settings) {
    super();
    this.homey = homey; this.driver = driver;
    this._settings = { ...settings }; this._caps = {}; this._available = true; this._class = 'other';
    this._listeners = {};
  }
  hasCapability(c) { return c in this._caps; }
  async addCapability(c) { this._caps[c] = null; }
  getCapabilityValue(c) { return this._caps[c] === undefined ? null : this._caps[c]; }
  async setCapabilityValue(c, v) { this._caps[c] = v; }
  getClass() { return this._class; }
  async setClass(c) { this._class = c; }
  getSetting(k) { return this._settings[k]; }
  getSettings() { return this._settings; }
  async setSettings(s) { Object.assign(this._settings, s); }
  getAvailable() { return this._available; }
  async setAvailable() { this._available = true; }
  async setUnavailable(msg) { this._available = false; this.unavailableMessage = msg; }
  registerCapabilityListener(c, fn) { this._listeners[c] = fn; }
  async triggerCapabilityListener(c, v) { await this._listeners[c](v, {}); this._caps[c] = v; }
}
const HomeyMock = { App: Base, Driver: Base, Device };
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'homey') return HomeyMock;
  return origLoad.call(this, req, ...rest);
};

const NeoDevice = require(path.join(APP, 'drivers/neo_valve/device.js'));
const NeoDriver = require(path.join(APP, 'drivers/neo_valve/driver.js'));
const NeoApp = require(path.join(APP, 'app.js'));

// Fake shelly http server
const shelly = {
  valve: true, flow: 0, kpa: 634.3, temp: 11.7, total: 39.911, calls: [], fail: false,
};
function components() {
  return [
    { key: 'boolean:200', status: { value: shelly.valve } },
    { key: 'number:200', status: { value: shelly.flow } },
    { key: 'number:201', status: { value: shelly.kpa } },
    { key: 'number:202', status: { value: shelly.temp } },
    { key: 'object:200', status: { value: { counter: { total: shelly.total } } } },
    { key: 'sys', status: { uptime: 5 } },
  ];
}
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => (body += c));
  req.on('end', () => {
    const { id, method, params } = JSON.parse(body);
    shelly.calls.push({ method, params });
    if (shelly.fail) { res.destroy(); return; }
    let result = null;
    if (method === 'Shelly.GetComponents') {
      const all = components(); const off = params.offset || 0;
      result = { components: all.slice(off, off + 2), offset: off, total: all.length, cfg_rev: 1 }; // paginated by 2
    } else if (method === 'Boolean.Set') { shelly.valve = params.value; result = null; }
    else if (method === 'Shelly.GetDeviceInfo') result = { id: 'neowatervalve-b08184e1b0ac', mac: 'B08184E1B0AC', model: 'NAS-WV02W', gen: 3, name: null };
    else if (method === 'Mqtt.GetConfig') result = { enable: true, topic_prefix: 'neowatervalve-b08184e1b0ac' };
    else { res.end(JSON.stringify({ id, error: { code: -105, message: 'Method not found' } })); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ id, src: 'x', result }));
  });
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (err) { console.log(`  ✗ ${name}\n    ${err.stack.split('\n').slice(0, 3).join('\n    ')}`); process.exitCode = 1; }
}

async function makeSetup(settings, appOpts = {}) {
  const homey = makeHomey();
  const app = Object.create(NeoApp.prototype);
  app.homey = homey; app.log = () => {}; app.error = () => {};
  app.messageCount = 0; app._subscriptions = new Set();
  app.published = [];
  app.mqttClient = appOpts.connected ? {
    connected: true, subs: [],
    subscribe(t, cb) { this.subs.push(t); cb(); },
    unsubscribe(t, cb) { this.subs = this.subs.filter(x => x !== t); cb(); },
    publish(t, p, o, cb) { app.published.push({ t, p: JSON.parse(p) }); cb(); },
  } : null;
  homey.app = app;
  const driver = new NeoDriver(); driver.homey = homey; await driver.onInit();
  const devices = [];
  driver.getDevices = () => devices;
  homey.drivers = { getDriver: () => driver };
  const device = new NeoDevice(homey, driver, settings);
  devices.push(device);
  await device.onInit();
  return { homey, app, driver, device };
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${server.address().port}`;

  console.log('lib');
  const lib = require(path.join(APP, 'lib/shelly.js'));
  await test('normalizePrefix', () => {
    assert.strictEqual(lib.normalizePrefix('shelly/valve/status'), 'shelly/valve');
    assert.strictEqual(lib.normalizePrefix('neowatervalve-x/#'), 'neowatervalve-x');
    assert.strictEqual(lib.normalizePrefix('neowatervalve-x/events/rpc'), 'neowatervalve-x');
    assert.strictEqual(lib.normalizePrefix(''), '');
    assert.throws(() => lib.normalizePrefix('a/+/b'));
  });
  await test('normalizeHost', () => {
    assert.strictEqual(lib.normalizeHost(' http://192.168.3.168/ '), '192.168.3.168');
    assert.strictEqual(lib.normalizeHost('valve.local:8080'), 'valve.local:8080');
    assert.throws(() => lib.normalizeHost('192.168.1.1; rm -rf'));
  });
  await test('toNumber rejects null', () => {
    assert.strictEqual(lib.toNumber(null), null);
    assert.strictEqual(lib.toNumber('4.5'), 4.5);
  });
  await test('parseBroker', () => {
    assert.strictEqual(NeoApp.parseBroker('192.168.3.10:1884', 1883).url, 'mqtt://192.168.3.10:1884');
    assert.strictEqual(NeoApp.parseBroker('mqtt://broker.local', '').url, 'mqtt://broker.local:1883');
    assert.strictEqual(NeoApp.parseBroker('fe80::1', 1883).url, 'mqtt://[fe80::1]:1883');
    assert.strictEqual(NeoApp.parseBroker('[fe80::1]:1999', 1883).url, 'mqtt://[fe80::1]:1999');
  });

  console.log('HTTP device');
  {
    const { homey, device } = await makeSetup({ device_ip: host, mqtt_topic_status: 'shelly/valve/status' });
    await test('migrates v0.0.1 settings: prefix read from the valve', () => assert.strictEqual(device.getSetting('mqtt_prefix'), 'neowatervalve-b08184e1b0ac'));
    await test('class is watervalve', () => assert.strictEqual(device.getClass(), 'watervalve'));
    await sleep(200);
    await test('initial poll reads all pages, pressure in mbar', () => {
      assert.strictEqual(device.getCapabilityValue('onoff'), true);
      assert.strictEqual(device.getCapabilityValue('measure_pressure'), 6343);
      assert.strictEqual(device.getCapabilityValue('measure_temperature'), 11.7);
      assert.strictEqual(device.getCapabilityValue('meter_water'), 39.911);
      assert.strictEqual(device.getCapabilityValue('measure_water'), 0);
    });
    await test('no triggers on first reading', () => {
      for (const id of ['valve_turned_on', 'valve_turned_off', 'high_pressure', 'water_flowing']) {
        assert.strictEqual(homey.cards[id].fired.length, 0, id);
      }
    });
    await test('close via HTTP fires "closed" trigger', async () => {
      await device.triggerCapabilityListener('onoff', false);
      assert.strictEqual(shelly.valve, false);
      assert.strictEqual(homey.cards.valve_turned_off.fired.length, 1);
      await device.poll();
      assert.strictEqual(homey.cards.valve_turned_off.fired.length, 1, 'poll must not fire again');
    });
    await test('pressure trigger fires once on crossing 7000', async () => {
      homey.cards.high_pressure.args = { pressure: 7000 };
      shelly.kpa = 690; await device.poll(); // 6900
      shelly.kpa = 710; await device.poll(); // 7100 crossing
      shelly.kpa = 720; await device.poll(); // 7200 still above
      shelly.kpa = 730; await device.poll();
      assert.strictEqual(homey.cards.high_pressure.fired.length, 1);
      assert.deepStrictEqual(homey.cards.high_pressure.fired[0].tokens, { current_pressure: 7100 });
    });
    await test('water flowing / stopped', async () => {
      shelly.flow = 3.2; await device.poll();
      shelly.flow = 4; await device.poll();
      shelly.flow = 0; await device.poll();
      assert.strictEqual(homey.cards.water_flowing.fired.length, 1);
      assert.strictEqual(homey.cards.water_stopped.fired.length, 1);
    });
    await test('unreachable valve: command throws, state unchanged', async () => {
      shelly.fail = true;
      const before = device.getCapabilityValue('onoff');
      await assert.rejects(device.triggerCapabilityListener('onoff', true), /Could not open the valve/);
      assert.strictEqual(device.getCapabilityValue('onoff'), before);
    });
    await test('unavailable after 3 failed polls, available again after success', async () => {
      await device.poll(); await device.poll(); await device.poll();
      assert.strictEqual(device.getAvailable(), false);
      shelly.fail = false;
      await device.poll();
      assert.strictEqual(device.getAvailable(), true);
    });
    await test('settings validation rejects bad IP', async () => {
      await assert.rejects(device.onSettings({ newSettings: { device_ip: 'a b' }, changedKeys: ['device_ip'] }));
    });
    await device.onDeleted();
    homey.clearAll();
  }

  console.log('MQTT-only device');
  {
    const { homey, app, device } = await makeSetup({ device_ip: '', mqtt_topic_status: 'neo-1/#' }, { connected: true });
    await test('migrates v0.0.1 settings: prefix from old topic, then subscribes', () => {
      assert.strictEqual(device.getSetting('mqtt_prefix'), 'neo-1');
      assert.deepStrictEqual(app.mqttClient.subs.sort(), [`${app._rpcSrc}/rpc`, 'neo-1/#'].sort());
    });
    await sleep(20);
    await test('poll goes out as MQTT RPC', () => {
      const p = app.published.find(x => x.p.method === 'Shelly.GetComponents');
      assert.ok(p); assert.strictEqual(p.t, 'neo-1/rpc'); assert.strictEqual(p.p.src, app._rpcSrc);
    });
    await test('status topics update capabilities', () => {
      app.onMessage('neo-1/status/boolean:200', Buffer.from('{"value":true}'));
      app.onMessage('neo-1/status/number:201', Buffer.from('{"value":500,"source":"x"}'));
      app.onMessage('neo-1/status/number:202', Buffer.from('{"value":14.2}'));
      assert.strictEqual(device.getCapabilityValue('onoff'), true);
      assert.strictEqual(device.getCapabilityValue('measure_pressure'), 5000);
      assert.strictEqual(device.getCapabilityValue('measure_temperature'), 14.2);
    });
    await test('NotifyStatus events update + trigger', () => {
      app.onMessage('neo-1/events/rpc', Buffer.from(JSON.stringify({ method: 'NotifyStatus', params: { ts: 1, 'boolean:200': { id: 200, value: false }, 'number:200': { id: 200, value: 0 } } })));
      assert.strictEqual(device.getCapabilityValue('onoff'), false);
      assert.strictEqual(homey.cards.valve_turned_off.fired.length, 1);
    });
    await test('other topics / garbage ignored', () => {
      app.onMessage('neo-10/status/boolean:200', Buffer.from('{"value":true}'));
      app.onMessage('neo-1/status/number:201', Buffer.from('<img src=x onerror=alert(1)>'));
      app.onMessage('neo-1/status/number:201', Buffer.from('{"value":null}'));
      assert.strictEqual(device.getCapabilityValue('onoff'), false);
      assert.strictEqual(device.getCapabilityValue('measure_pressure'), 5000);
    });
    await test('open via MQTT waits for the RPC response', async () => {
      const pending = device.triggerCapabilityListener('onoff', true);
      await sleep(10);
      const req = app.published.filter(x => x.p.method === 'Boolean.Set').pop();
      assert.deepStrictEqual(req.p.params, { id: 200, value: true });
      app.onMessage(`${app._rpcSrc}/rpc`, Buffer.from(JSON.stringify({ id: req.p.id, src: 'neo-1', result: null })));
      await pending;
      assert.strictEqual(device.getCapabilityValue('onoff'), true);
      assert.strictEqual(homey.cards.valve_turned_on.fired.length, 1);
    });
    await test('MQTT RPC error is reported', async () => {
      const pending = device.triggerCapabilityListener('onoff', false);
      await sleep(10);
      const req = app.published.filter(x => x.p.method === 'Boolean.Set').pop();
      app.onMessage(`${app._rpcSrc}/rpc`, Buffer.from(JSON.stringify({ id: req.p.id, error: { code: -103, message: 'Invalid argument' } })));
      await assert.rejects(pending, /Invalid argument/);
      assert.strictEqual(device.getCapabilityValue('onoff'), true);
    });
    await test('broker disconnected: command throws instead of silently succeeding', async () => {
      app.mqttClient.connected = false;
      await assert.rejects(device.triggerCapabilityListener('onoff', false), /MQTT broker not connected/);
      assert.strictEqual(device.getCapabilityValue('onoff'), true);
      app.mqttClient.connected = true;
    });
    await test('online=false marks unavailable', () => {
      app.onMessage('neo-1/online', Buffer.from('false'));
      assert.strictEqual(device.getAvailable(), false);
      app.onMessage('neo-1/online', Buffer.from('true'));
      assert.strictEqual(device.getAvailable(), true);
    });
    await test('deleting the device unsubscribes', async () => {
      await device.onDeleted();
      assert.deepStrictEqual(app.mqttClient.subs, [`${app._rpcSrc}/rpc`]);
    });
    homey.clearAll();
  }

  console.log('pairing');
  {
    const { homey, app, driver } = await makeSetup({ device_ip: '', mqtt_prefix: 'other-valve' }, { connected: true });
    driver.log = () => {};
    const handlers = {};
    await driver.onPair({ setHandler: (n, fn) => (handlers[n] = fn) });
    await test('connect + list_devices', async () => {
      const info = await handlers.connect({ address: `http://${host}/` });
      assert.strictEqual(info.mqttEnabled, true);
      const list = await handlers.list_devices();
      assert.strictEqual(list.length, 1);
      assert.deepStrictEqual(list[0].data, { id: 'B08184E1B0AC' });
      assert.deepStrictEqual(list[0].settings, { device_ip: host, mqtt_prefix: 'neowatervalve-b08184e1b0ac' });
    });
    await test('connect to unreachable host fails with a message', async () => {
      await assert.rejects(handlers.connect({ address: '127.0.0.1:1' }), /Could not connect.*MQTT topic prefix instead/);
    });
    await test('connect with MQTT prefix only (no web interface)', async () => {
      const pending = handlers.connect({ prefix: ' neowatervalve-c0ffee/# ' });
      await sleep(10);
      const req = app.published.filter(x => x.p.method === 'Shelly.GetDeviceInfo').pop();
      assert.strictEqual(req.t, 'neowatervalve-c0ffee/rpc');
      app.onMessage(`${app._rpcSrc}/rpc`, Buffer.from(JSON.stringify({ id: req.p.id, result: { id: 'neowatervalve-c0ffee', mac: 'C0FFEE', model: 'S3XT-0S' } })));
      const info = await pending;
      assert.strictEqual(info.model, 'S3XT-0S');
      const list = await handlers.list_devices();
      assert.deepStrictEqual(list[0].data, { id: 'C0FFEE' });
      assert.deepStrictEqual(list[0].settings, { device_ip: '', mqtt_prefix: 'neowatervalve-c0ffee' });
    });
    await test('MQTT pairing without broker gives a clear error', async () => {
      app.mqttClient.connected = false;
      await assert.rejects(handlers.connect({ prefix: 'neowatervalve-c0ffee' }), /not connected to an MQTT broker/);
      app.mqttClient.connected = true;
    });
    await test('MQTT pairing with wrong prefix times out with a message', async () => {
      await assert.rejects(handlers.connect({ prefix: 'nobody-here' }), /did not answer on "nobody-here"/);
    });
    homey.clearAll();
  }

  server.close();
  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
  process.exit(process.exitCode || 0);
})();
