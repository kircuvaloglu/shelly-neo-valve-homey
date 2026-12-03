Control and monitor the Shelly-powered Neo Smart Water Valve (NAS-WV02W) on your local network, without the cloud.

Open and close the valve from Homey or from Flows, and follow its sensors: current water flow, water pressure, water temperature and total water consumption. Total consumption also appears in Homey's Energy tab.

Setup: add the valve in Homey (Devices > Add Device) and enter its IP address. The valve is then controlled over HTTP and its sensors are read once a minute.

If the valve's web interface is not reachable, set up MQTT from the Shelly app and add the valve with its MQTT topic prefix instead.

For real-time updates, enable MQTT on the valve (in its web interface) and point it to an MQTT broker, for example the MQTT Server app on your Homey. Then enter the same broker in this app's settings.

Flow cards
When: the valve was opened or closed; water started or stopped flowing; water pressure or temperature rose above a threshold.
And: the valve is open or closed; water is or is not flowing; pressure or temperature is above or below a threshold.
Then: open the valve; close the valve.

Questions and feedback: https://community.homey.app/t/155018
