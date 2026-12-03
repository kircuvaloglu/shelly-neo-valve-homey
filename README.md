# Shelly Neo Smart Water Valve for Homey

Homey app for the Shelly-powered Neo Smart Water Valve (NAS-WV02W). Everything runs on your local network.

Questions and feedback: [Homey Community topic](https://community.homey.app/t/155018).

## Features

* Open and close the valve from Homey or from Flows (local HTTP, no cloud).
* Water flow, pressure, temperature and total water consumption.
* Total consumption shows up in Homey's Energy tab.
* Flow cards for valve state, water flow, pressure and temperature.
* The device shows as unavailable when the valve cannot be reached.

## Setup

1. Connect the Neo Smart Water Valve to your Wi-Fi network and note its IP address (from your router or the Shelly app). Giving it a fixed IP address in your router is recommended.
2. In the Homey app go to Devices → Add Device → Shelly Neo Smart Water Valve and enter the valve's IP address. The app reads the valve's ID and MQTT topic prefix automatically.

The valve can now be opened and closed, and its sensors are read once a minute over HTTP.

### Valves without a reachable web interface

Some units do not answer on port 80. For those, set up MQTT from the Shelly app first (see below), then choose "Add with MQTT topic prefix" when adding the device and enter the valve's topic prefix. Control and sensor updates then go through the MQTT broker.

### Optional: real-time updates over MQTT

For instant sensor updates and triggers, let the valve publish to an MQTT broker:

1. Install the [MQTT Server](https://homey.app/en-us/app/net.weejewel.mqttserver/MQTT-Server/) app on your Homey (or use any other broker on your network).
2. In the valve's web interface (open its IP address in a browser) go to Settings → MQTT, enable MQTT, enter the broker address (e.g. your Homey's IP and port 1883) and enable "Generic status update over MQTT" and "RPC status notifications over MQTT".
3. Open this app's settings in Homey (Apps → Shelly Neo Smart Water Valve → Configure) and enter the same broker address and credentials.

If you change the topic prefix on the valve, update it in the device settings in Homey as well.

## Flow Cards

**Triggers (WHEN):**
* Valve was opened / closed
* Water started / stopped flowing (with flow rate token)
* Water pressure rose above a threshold (fires once when crossing it)
* Water temperature rose above a threshold (fires once when crossing it)

**Conditions (AND):**
* Valve is open / closed
* Water is / is not flowing
* Water pressure is above / below threshold
* Water temperature is above / below threshold

**Actions (THEN):**
* Open the valve
* Close the valve

## Supported Devices
* Neo Smart Water Valve (NAS-WV02W) powered by Shelly.

## Development

The Homey app lives in [`app/`](app).

```bash
cd app
npm install
homey app run --remote   # run on your Homey Pro
```

Behaviour tests (mocked Homey SDK and a fake Shelly device, no hardware needed):

```bash
node test/run.js
```

## License

[MIT](LICENSE)
