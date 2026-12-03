'use strict';

const Homey = require('homey');
const { normalizeHost, httpRpc } = require('../../lib/shelly');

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

    session.setHandler('connect', async ({ address }) => {
      const host = normalizeHost(address);
      if (!host) throw new Error('Enter the IP address of the valve');

      const info = await httpRpc(host, 'Shelly.GetDeviceInfo');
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

      found = {
        name: info.name || 'Neo Smart Valve',
        data: { id: info.mac || info.id },
        settings: { device_ip: host, mqtt_prefix: mqttPrefix },
      };

      return {
        name: found.name, id: info.id, model: info.model, mqttEnabled,
      };
    });

    session.setHandler('list_devices', async () => (found ? [found] : []));
  }

}

module.exports = NeoValveDriver;
