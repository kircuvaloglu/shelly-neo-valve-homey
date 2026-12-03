'use strict';

const Homey = require('homey');
const mqtt = require('mqtt');

const DEFAULT_PORT = 1883;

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

    const wanted = new Set();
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

  onMessage(topic, message) {
    const raw = message.toString();
    this.messageCount++;

    Promise.resolve()
      .then(() => this.homey.api.realtime('mqtt_log', { topic, payload: raw, count: this.messageCount }))
      .catch(() => {});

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
