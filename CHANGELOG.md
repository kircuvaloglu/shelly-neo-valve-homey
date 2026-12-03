# Changelog

## v1.0.2
- Added a link to the Homey Community topic.

## v1.0.1
- Valves without a reachable web interface can be added with only their MQTT topic prefix. Control and sensor updates then go through the MQTT broker.

## v1.0.0
- Pairing asks for the valve's IP address and reads its ID and MQTT topic prefix from the valve. The same valve can no longer be added twice.
- Opening or closing goes over HTTP, with RPC over MQTT as fallback. An error is shown when the command does not reach the valve, instead of the wrong state.
- MQTT updates now work for all sensors and the valve state. Pressure is in mbar everywhere.
- "Valve was opened/closed" also fires for commands from Homey and no longer fires when Homey restarts.
- Pressure and temperature triggers fire once when the threshold is crossed. Triggers include the measured value as a token.
- The device shows as unavailable when the valve cannot be reached.
- The "MQTT Status Topic" device setting is replaced by "MQTT topic prefix". Existing devices are updated automatically.
- Fixed MQTT messages being shown as HTML on the settings page.
- Uses Homey's Water Valve device class (Homey v12 or later).

## v0.0.1
- First release: open and close the valve over local HTTP, flow, pressure, temperature and water consumption over MQTT, Flow cards.
