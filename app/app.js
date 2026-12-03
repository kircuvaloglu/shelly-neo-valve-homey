'use strict';

const Homey = require('homey');
const mqtt = require('mqtt');

const DEFAULT_PORT = 1883;
const MQTT_RPC_TIMEOUT = 5000;

// Accepts "host", "host:port", "mqtt://host:port", "[ipv6]:port" and bare IPv6
function parseBroker(hostSetting, portSetting) {
  let host = String(hostSetting || '').trim().replace(/^mqtts?:\/\//i, '').replace(/\/.*$/, '');
  let port = parseInt(portSetting, 10);

  const bracketed = host.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketed) {
    host = bracketed[1];
    if (bracketed[2]) port = parseInt(bracketed[2], 10);
  } else if ((host.match(/:/g) || []).length === 1) {
    const [h, p] = host.split(':');
    host = h;
    port = parseInt(p, 10);
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) port = DEFAULT_PORT;
  const urlHost = host.includes(':') ? `[${host}]` : host;
  return { host, port, url: `mqtt://${urlHost}:${port}` };
}

class NeoSmartValveApp extends Homey.App {

  async onInit() {
    this.log('Neo Smart Valve App has been initialized');

    this.mqttClient = null;
    this.messageCount = 0;
    this._subscriptions = new Set();
    this._initRpc();

    this.homey.settings.on('set', key => {
      if (!key.startsWith('mqtt_')) return;
      this.log(`Setting changed: ${key}, reconnecting...`);
      if (this._settingsDebounce) this.homey.clearTimeout(this._settingsDebounce);
      this._settingsDebounce = this.homey.setTimeout(() => this.connectMqtt(), 1000);
    });

    this.connectMqtt();
  }

  async onUninit() {
    this._disconnect();
  }

  _initRpc() {
    if (this._pendingRpc) return;
    this._pendingRpc = new Map();
    this._rpcId = Math.floor(Math.random() * 1e6);
    // Valves publish RPC replies to <src>/rpc
    this._rpcSrc = `homey-neovalve-${Math.random().toString(16).substring(2, 8)}`;
  }

  updateStatus(status) {
    this.mqttStatus = status;
    try {
      this.homey.settings.set('last_mqtt_status', status);
    } catch (err) {
      this.error('Failed to store MQTT status:', err);
    }
    Promise.resolve()
      .then(() => this.homey.api.realtime('mqtt_status', status))
      .catch(() => {});
  }

  _getDevices(exclude) {
    try {
      return this.homey.drivers.getDriver('neo_valve').getDevices().filter(device => device !== exclude);
    } catch (err) {
      return []; // driver not initialized yet
    }
  }

  _disconnect() {
    if (!this.mqttClient) return;
    const client = this.mqttClient;
    this.mqttClient = null;
    this._subscriptions.clear();
    client.removeAllListeners();
    client.on('error', () => {}); // swallow errors while closing
    client.end(true);
  }

  connectMqtt() {
    this._disconnect();

    const hostSetting = this.homey.settings.get('mqtt_host');
    if (!hostSetting) {
      this.log('No MQTT broker configured. Control and polling will use HTTP only.');
      this.updateStatus('Missing Configuration');
      return;
    }

    const broker = parseBroker(hostSetting, this.homey.settings.get('mqtt_port'));
    const user = this.homey.settings.get('mqtt_user');
    const pass = this.homey.settings.get('mqtt_pass');
    const clientId = `homey_neo_valve_${Math.random().toString(16).substring(2, 8)}`;

    this.updateStatus('Connecting...');
    this.log(`Connecting to ${broker.url}`);

    let client;
    try {
      client = mqtt.connect(broker.url, {
        username: user || undefined,
        password: pass || undefined,
        clientId,
        clean: true,
        reconnectPeriod: 10000,
        connectTimeout: 10000,
      });
    } catch (err) {
      this.error('MQTT init error:', err);
      this.updateStatus(`Init Error: ${err.message}`);
      return;
    }
    this.mqttClient = client;

    client.on('connect', () => {
      this.updateStatus('Connected');
      this.log('Connected to MQTT broker');
      this._subscriptions.clear();
      this.updateSubscriptions();
    });

    client.on('message', (topic, message) => this.onMessage(topic, message));

    client.on('error', err => {
      this.updateStatus(`Error: ${err.message}`);
      this.error(`MQTT client error: ${err.message}`);
    });

    client.on('offline', () => {
      this.updateStatus('Offline / Reconnecting');
      this.log('Broker offline, reconnecting');
    });
  }

  // Subscribe to <prefix>/# for every valve, drop the ones no longer used
  updateSubscriptions(exclude) {
    const client = this.mqttClient;
    if (!client || !client.connected) return;

    this._initRpc();
    const wanted = new Set([`${this._rpcSrc}/rpc`]);
    for (const device of this._getDevices(exclude)) {
      const prefix = device.getMqttPrefix();
      if (prefix) wanted.add(`${prefix}/#`);
    }

    for (const topic of wanted) {
      if (this._subscriptions.has(topic)) continue;
      this._subscriptions.add(topic);
      client.subscribe(topic, err => {
        if (err) {
          this._subscriptions.delete(topic);
          this.error(`Subscribe error for ${topic}: ${err.message}`);
        } else {
          this.log(`Subscribed to ${topic}`);
        }
      });
    }

    for (const topic of [...this._subscriptions]) {
      if (wanted.has(topic)) continue;
      this._subscriptions.delete(topic);
      client.unsubscribe(topic, err => {
        if (err) this.error(`Unsubscribe error for ${topic}: ${err.message}`);
        else this.log(`Unsubscribed from ${topic}`);
      });
    }
  }

  publishMqtt(topic, payload) {
    const client = this.mqttClient;
    if (!client || !client.connected) {
      return Promise.reject(new Error('MQTT broker not connected'));
    }
    return new Promise((resolve, reject) => {
      client.publish(topic, payload, { qos: 0, retain: false }, err => (err ? reject(err) : resolve()));
    });
  }

  isMqttConnected() {
    return Boolean(this.mqttClient && this.mqttClient.connected);
  }

  // Shelly RPC call over MQTT: request on <prefix>/rpc, reply on <src>/rpc
  mqttRpc(prefix, method, params = {}) {
    this._initRpc();
    if (!prefix) return Promise.reject(new Error('No MQTT topic prefix'));
    const id = ++this._rpcId;

    return new Promise((resolve, reject) => {
      const timer = this.homey.setTimeout(() => {
        this._pendingRpc.delete(id);
        reject(new Error(`no response to ${method} within ${MQTT_RPC_TIMEOUT / 1000}s`));
      }, MQTT_RPC_TIMEOUT);
      this._pendingRpc.set(id, { resolve, reject, timer });

      this.publishMqtt(`${prefix}/rpc`, JSON.stringify({
        id, src: this._rpcSrc, method, params,
      })).catch(err => {
        this.homey.clearTimeout(timer);
        this._pendingRpc.delete(id);
        reject(err);
      });
    });
  }

  _onRpcReply(raw) {
    let reply;
    try {
      reply = JSON.parse(raw);
    } catch (err) {
      return;
    }
    const pending = reply && this._pendingRpc.get(reply.id);
    if (!pending) return;
    this.homey.clearTimeout(pending.timer);
    this._pendingRpc.delete(reply.id);
    if (reply.error) {
      pending.reject(new Error(reply.error.message || JSON.stringify(reply.error)));
    } else {
      pending.resolve(reply.result === undefined ? null : reply.result);
    }
  }

  onMessage(topic, message) {
    const raw = message.toString();
    this.messageCount++;

    Promise.resolve()
      .then(() => this.homey.api.realtime('mqtt_log', { topic, payload: raw, count: this.messageCount }))
      .catch(() => {});

    if (topic === `${this._rpcSrc}/rpc`) {
      this._onRpcReply(raw);
      return;
    }

    for (const device of this._getDevices()) {
      const prefix = device.getMqttPrefix();
      if (!prefix || !topic.startsWith(`${prefix}/`)) continue;
      try {
        device.onMqttMessage(topic, raw);
      } catch (err) {
        this.error(`Error handling ${topic}:`, err);
      }
    }
  }

}

NeoSmartValveApp.parseBroker = parseBroker;

module.exports = NeoSmartValveApp;
