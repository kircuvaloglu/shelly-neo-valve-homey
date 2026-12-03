'use strict';

const Homey = require('homey');
const { normalizeHost, normalizePrefix, httpRpc } = require('../../lib/shelly');

class NeoValveDriver extends Homey.Driver {

  async onInit() {
    // Triggers
    this._triggerValveOn = this.homey.flow.getDeviceTriggerCard('valve_turned_on');
    this._triggerValveOff = this.homey.flow.getDeviceTriggerCard('valve_turned_off');
    this._triggerWaterFlowing = this.homey.flow.getDeviceTriggerCard('water_flowing');
    this._triggerWaterStopped = this.homey.flow.getDeviceTriggerCard('water_stopped');
    this._triggerHighPressure = this.homey.flow.getDeviceTriggerCard('high_pressure');
    this._triggerHighTemp = this.homey.flow.getDeviceTriggerCard('high_temperature');

    // Only fire when the value crosses the threshold.
    this._triggerHighPressure.registerRunListener(async (args, state) => {
      return state.previous <= args.pressure && state.value > args.pressure;
    });
    this._triggerHighTemp.registerRunListener(async (args, state) => {
      return state.previous <= args.temperature && state.value > args.temperature;
    });

    // Conditions
    this.homey.flow.getConditionCard('valve_is_open')
      .registerRunListener(async args => args.device.getCapabilityValue('onoff') === true);

    this.homey.flow.getConditionCard('water_is_flowing')
      .registerRunListener(async args => {
        const flow = args.device.getCapabilityValue('measure_water');
        return typeof flow === 'number' && flow > 0;
      });

    this.homey.flow.getConditionCard('pressure_above')
      .registerRunListener(async args => {
        const pressure = args.device.getCapabilityValue('measure_pressure');
        return typeof pressure === 'number' && pressure > args.pressure;
      });

    this.homey.flow.getConditionCard('temperature_above')
      .registerRunListener(async args => {
        const temp = args.device.getCapabilityValue('measure_temperature');
        return typeof temp === 'number' && temp > args.temperature;
      });

    // Actions
    this.homey.flow.getActionCard('open_valve')
      .registerRunListener(async args => args.device.triggerCapabilityListener('onoff', true));

    this.homey.flow.getActionCard('close_valve')
      .registerRunListener(async args => args.device.triggerCapabilityListener('onoff', false));
  }

  // Called by devices

  triggerValveChanged(device, open) {
    const card = open ? this._triggerValveOn : this._triggerValveOff;
    card.trigger(device).catch(device.error);
  }

  triggerWaterFlowing(device, flowRate) {
    this._triggerWaterFlowing.trigger(device, { flow_rate: flowRate }).catch(device.error);
  }

  triggerWaterStopped(device) {
    this._triggerWaterStopped.trigger(device).catch(device.error);
  }

  triggerHighPressure(device, value, previous) {
    this._triggerHighPressure.trigger(device, { current_pressure: value }, { value, previous }).catch(device.error);
  }

  triggerHighTemperature(device, value, previous) {
    this._triggerHighTemp.trigger(device, { current_temperature: value }, { value, previous }).catch(device.error);
  }

  // Pairing

  async onPair(session) {
    let found = null;

    session.setHandler('connect', async ({ address, prefix }) => {
      found = prefix !== undefined
        ? await this._connectMqtt(prefix)
        : await this._connectHttp(address);
      return {
        name: found.name, id: found.info.id, model: found.info.model, mqttEnabled: found.mqttEnabled,
      };
    });

    session.setHandler('list_devices', async () => (found ? [{
      name: found.name,
      data: { id: found.info.mac || found.info.id },
      settings: found.settings,
    }] : []));
  }

  async _connectHttp(address) {
    const host = normalizeHost(address);
    if (!host) throw new Error('Enter the IP address of the valve');

    let info;
    try {
      info = await httpRpc(host, 'Shelly.GetDeviceInfo');
    } catch (err) {
      throw new Error(`${err.message}. If the valve's web interface is not reachable, add it with its MQTT topic prefix instead.`);
    }
    if (!info || !info.id) throw new Error(`${host} is not a Shelly Gen2+ device`);

    let mqttPrefix = info.id;
    let mqttEnabled = false;
    try {
      const mqtt = await httpRpc(host, 'Mqtt.GetConfig');
      if (mqtt) {
        mqttEnabled = mqtt.enable === true;
        if (mqtt.topic_prefix) mqttPrefix = mqtt.topic_prefix;
      }
    } catch (err) {
      this.log('Could not read MQTT config:', err.message);
    }

    return {
      info,
      name: info.name || 'Neo Smart Valve',
      mqttEnabled,
      settings: { device_ip: host, mqtt_prefix: mqttPrefix },
    };
  }

  // For valves without a reachable web interface: talk to the valve through the broker.
  async _connectMqtt(input) {
    const prefix = normalizePrefix(input);
    if (!prefix) throw new Error('Enter the MQTT topic prefix of the valve');
    if (!this.homey.app.isMqttConnected()) {
      throw new Error('Homey is not connected to an MQTT broker. Set up the broker in the app settings first.');
    }

    let info;
    try {
      info = await this.homey.app.mqttRpc(prefix, 'Shelly.GetDeviceInfo');
    } catch (err) {
      throw new Error(`The valve did not answer on "${prefix}" (${err.message}). Check the topic prefix and that the valve uses the same broker.`);
    }
    if (!info || !info.id) throw new Error(`No Shelly device answered on "${prefix}"`);

    return {
      info,
      name: info.name || 'Neo Smart Valve',
      mqttEnabled: true,
      settings: { device_ip: '', mqtt_prefix: prefix },
    };
  }
}

module.exports = NeoValveDriver;
