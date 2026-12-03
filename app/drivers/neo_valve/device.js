'use strict';

const Homey = require('homey');
const {
  COMPONENTS, toNumber, normalizeHost, normalizePrefix, httpRpc,
} = require('../../lib/shelly');

const POLL_INTERVAL = 60 * 1000;
const CONFIRM_DELAY = 3000; // re-read the valve state after a command
const MQTT_RPC_TIMEOUT = 5000;
const MAX_FAILED_POLLS = 3; // mark unavailable after this many failed polls in a row
const REQUIRED_CAPABILITIES = ['onoff', 'measure_temperature', 'measure_pressure', 'meter_water', 'measure_water'];

class NeoValveDevice extends Homey.Device {

  async onInit() {
    this._pendingRpc = new Map();
    this._rpcId = Math.floor(Math.random() * 1e6);
    this._failedPolls = 0;

    for (const cap of REQUIRED_CAPABILITIES) {
      if (!this.hasCapability(cap)) {
        this.log(`Adding missing capability: ${cap}`);
        await this.addCapability(cap).catch(this.error);
      }
    }

    if (this.getClass() !== 'watervalve') {
      await this.setClass('watervalve').catch(this.error);
    }

    await this._migrateSettings();

    this.registerCapabilityListener('onoff', this.onCapabilityOnoff.bind(this));

    this.homey.app.updateSubscriptions();

    this._pollTimer = this.homey.setInterval(() => this.poll(), POLL_INTERVAL);
    this.poll();
  }

  async onUninit() {
    this._stop();
  }

  async onDeleted() {
    this._stop();
    this.homey.app.updateSubscriptions(this);
  }

  _stop() {
    if (this._pollTimer) this.homey.clearInterval(this._pollTimer);
    if (this._confirmTimer) this.homey.clearTimeout(this._confirmTimer);
    this._pollTimer = null;
    this._confirmTimer = null;
    for (const [id, pending] of this._pendingRpc) {
      this.homey.clearTimeout(pending.timer);
      pending.reject(new Error('Device removed'));
      this._pendingRpc.delete(id);
    }
  }

  // v0.0.1 stored a status topic ("shelly/valve/status") instead of the topic prefix.
  // Read the prefix from the valve, or derive it from the old setting.
  async _migrateSettings() {
    if (this.getSetting('mqtt_prefix')) return;

    let prefix = '';
    const host = this._getHost();
    if (host) {
      try {
        const cfg = await httpRpc(host, 'Mqtt.GetConfig');
        if (cfg && cfg.topic_prefix) prefix = cfg.topic_prefix;
      } catch (err) {
        this.log('Could not read MQTT prefix from valve:', err.message);
      }
    }
    if (!prefix) {
      try {
        prefix = normalizePrefix(this.getSetting('mqtt_topic_status'));
      } catch (err) {
        prefix = '';
      }
    }
    if (prefix) {
      this.log(`MQTT topic prefix: ${prefix}`);
      await this.setSettings({ mqtt_prefix: prefix }).catch(this.error);
    }
  }

  _getHost() {
    try {
      return normalizeHost(this.getSetting('device_ip'));
    } catch (err) {
      return '';
    }
  }

  getMqttPrefix() {
    try {
      return normalizePrefix(this.getSetting('mqtt_prefix'));
    } catch (err) {
      return '';
    }
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('device_ip')) normalizeHost(newSettings.device_ip);
    if (changedKeys.includes('mqtt_prefix')) normalizePrefix(newSettings.mqtt_prefix);

    if (changedKeys.includes('device_ip') || changedKeys.includes('mqtt_prefix')) {
      this._failedPolls = 0;
      // New values are saved after onSettings returns
      this.homey.setTimeout(() => {
        this.homey.app.updateSubscriptions();
        this.poll();
      }, 500);
    }
  }

  // Communication

  // HTTP first, MQTT as fallback
  async rpc(method, params = {}) {
    const errors = [];
    const host = this._getHost();

    if (host) {
      try {
        return await httpRpc(host, method, params);
      } catch (err) {
        errors.push(`HTTP: ${err.message}`);
      }
    }

    if (this.getMqttPrefix()) {
      try {
        return await this._mqttRpc(method, params);
      } catch (err) {
        errors.push(`MQTT: ${err.message}`);
      }
    }

    if (errors.length === 0) {
      throw new Error('No IP address or MQTT topic prefix configured. Open the device settings.');
    }
    throw new Error(errors.join(' / '));
  }

  _mqttRpc(method, params) {
    const prefix = this.getMqttPrefix();
    const id = ++this._rpcId;
    // The reply arrives on <src>/rpc
    const src = `${prefix}/homey`;

    return new Promise((resolve, reject) => {
      const timer = this.homey.setTimeout(() => {
        this._pendingRpc.delete(id);
        reject(new Error(`no response to ${method} within ${MQTT_RPC_TIMEOUT / 1000}s`));
      }, MQTT_RPC_TIMEOUT);
      this._pendingRpc.set(id, { resolve, reject, timer });

      this.homey.app.publishMqtt(`${prefix}/rpc`, JSON.stringify({
        id, src, method, params,
      })).catch(err => {
        this.homey.clearTimeout(timer);
        this._pendingRpc.delete(id);
        reject(err);
      });
    });
  }

  onMqttMessage(topic, raw) {
    const prefix = this.getMqttPrefix();
    const subTopic = topic.slice(prefix.length + 1);

    if (subTopic === 'online') {
      if (raw.trim() === 'false') {
        this.setUnavailable('The valve reported it went offline').catch(this.error);
      } else {
        this._markReachable();
      }
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      return;
    }
    if (!payload || typeof payload !== 'object') return;

    // Reply to our own RPC call
    if (subTopic === 'homey/rpc') {
      const pending = this._pendingRpc.get(payload.id);
      if (!pending) return;
      this.homey.clearTimeout(pending.timer);
      this._pendingRpc.delete(payload.id);
      if (payload.error) {
        pending.reject(new Error(payload.error.message || JSON.stringify(payload.error)));
      } else {
        pending.resolve(payload.result === undefined ? null : payload.result);
      }
      return;
    }

    if (subTopic === 'events/rpc') {
      if ((payload.method === 'NotifyStatus' || payload.method === 'NotifyFullStatus') && payload.params) {
        this._markReachable();
        for (const [key, status] of Object.entries(payload.params)) {
          if (key !== 'ts') this._applyComponentStatus(key, status);
        }
      }
      return;
    }

    if (subTopic.startsWith('status/')) {
      this._markReachable();
      this._applyComponentStatus(subTopic.slice('status/'.length), payload);
    }
  }

  async poll() {
    try {
      let offset = 0;
      for (;;) {
        const result = await this.rpc('Shelly.GetComponents', { include: ['status'], offset });
        const components = result && Array.isArray(result.components) ? result.components : [];
        for (const comp of components) {
          this._applyComponentStatus(comp.key, comp.status);
        }
        offset += components.length;
        if (components.length === 0 || !result.total || offset >= result.total) break;
      }
      this._markReachable();
    } catch (err) {
      this._failedPolls++;
      this.log(`Poll failed (${this._failedPolls}/${MAX_FAILED_POLLS}): ${err.message}`);
      if (this._failedPolls >= MAX_FAILED_POLLS) {
        this.setUnavailable(`Valve not reachable: ${err.message}`).catch(this.error);
      }
    }
  }

  _markReachable() {
    this._failedPolls = 0;
    if (!this.getAvailable()) this.setAvailable().catch(this.error);
  }

  // Valve control

  async onCapabilityOnoff(value) {
    this.log(`Sending ${value ? 'OPEN' : 'CLOSE'} to valve`);
    try {
      await this.rpc('Boolean.Set', { id: 200, value });
    } catch (err) {
      this.error(`Failed to ${value ? 'open' : 'close'} valve:`, err.message);
      throw new Error(`Could not ${value ? 'open' : 'close'} the valve. ${err.message}`);
    }

    this._markReachable();
    this._setValveState(value);

    // Check the real state a few seconds later
    if (this._confirmTimer) this.homey.clearTimeout(this._confirmTimer);
    this._confirmTimer = this.homey.setTimeout(() => {
      this._confirmTimer = null;
      this.poll();
    }, CONFIRM_DELAY);
  }

  // Status handling

  _applyComponentStatus(key, status) {
    if (!status || typeof status !== 'object') return;

    switch (key) {
      case COMPONENTS.VALVE:
        if (typeof status.value === 'boolean') this._setValveState(status.value);
        break;

      case COMPONENTS.FLOW: {
        const flow = toNumber(status.value);
        if (flow !== null) this._updateFlow(flow);
        break;
      }

      case COMPONENTS.PRESSURE: {
        const kPa = toNumber(status.value);
        if (kPa !== null) {
          this._updateMeasurement('measure_pressure', Math.round(kPa * 10), 'triggerHighPressure'); // kPa → mbar
        }
        break;
      }

      case COMPONENTS.TEMPERATURE: {
        const temperature = toNumber(status.value);
        if (temperature !== null) {
          this._updateMeasurement('measure_temperature', temperature, 'triggerHighTemperature');
        }
        break;
      }

      case COMPONENTS.CONSUMPTION: {
        const counter = status.value && status.value.counter;
        const total = counter ? toNumber(counter.total) : null;
        if (total !== null) this._setValue('meter_water', total);
        break;
      }

      default:
        break;
    }
  }

  _setValue(capability, value) {
    if (this.getCapabilityValue(capability) === value) return;
    this.setCapabilityValue(capability, value).catch(this.error);
  }

  _setValveState(open) {
    const previous = this.getCapabilityValue('onoff');
    this._setValue('onoff', open);
    // null = first reading after start-up
    if (previous !== null && previous !== open) {
      this.driver.triggerValveChanged(this, open);
    }
  }

  _updateFlow(flow) {
    const previous = this.getCapabilityValue('measure_water');
    this._setValue('measure_water', flow);
    if (previous === null) return;
    if (previous <= 0 && flow > 0) this.driver.triggerWaterFlowing(this, flow);
    else if (previous > 0 && flow <= 0) this.driver.triggerWaterStopped(this);
  }

  _updateMeasurement(capability, value, triggerMethod) {
    const previous = this.getCapabilityValue(capability);
    this._setValue(capability, value);
    if (previous !== null && previous !== value) {
      this.driver[triggerMethod](this, value, previous);
    }
  }

}

module.exports = NeoValveDevice;
