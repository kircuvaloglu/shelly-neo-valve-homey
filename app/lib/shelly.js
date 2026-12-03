'use strict';

const HTTP_TIMEOUT = 5000;

// Neo Smart Water Valve (NAS-WV02W) components
const COMPONENTS = {
  VALVE: 'boolean:200', // true = open, false = closed
  FLOW: 'number:200', // flow rate, L/min
  PRESSURE: 'number:201', // water pressure, kPa
  TEMPERATURE: 'number:202', // water temperature, °C
  CONSUMPTION: 'object:200', // { counter: { total } }, m³
};

// Number(null) is 0, so check explicitly
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function normalizeHost(input) {
  let host = String(input || '').trim();
  if (!host) return '';
  host = host.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  if (!/^(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+)(:\d{1,5})?$/.test(host)) {
    throw new Error(`"${input}" is not a valid IP address or host name`);
  }
  return host;
}

// Also accepts "prefix/#", "prefix/status/..." and "prefix/events/rpc"
function normalizePrefix(input) {
  let prefix = String(input || '').trim();
  if (!prefix) return '';
  prefix = prefix
    .replace(/\/#$/, '')
    .replace(/\/(status|events)(\/.*)?$/, '')
    .replace(/^\/+|\/+$/g, '');
  if (!prefix || /[#+]/.test(prefix)) {
    throw new Error(`"${input}" is not a valid MQTT topic prefix (no wildcards, e.g. shellyvalve-aabbcc)`);
  }
  return prefix;
}

async function httpRpc(host, method, params = {}, timeout = HTTP_TIMEOUT) {
  let response;
  try {
    response = await fetch(`http://${host}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 1, method, params }),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error(`${host} did not respond within ${timeout / 1000}s`);
    }
    throw new Error(`Could not connect to ${host}: ${err.cause ? err.cause.message : err.message}`);
  }

  if (response.status === 401) {
    throw new Error('The valve has a password set; authentication is not supported. Disable it in the valve\'s web interface.');
  }

  let data;
  try {
    data = await response.json();
  } catch (err) {
    throw new Error(`${host} did not return a valid Shelly RPC response (HTTP ${response.status})`);
  }

  if (data && data.error) {
    throw new Error(`${method} failed: ${data.error.message || JSON.stringify(data.error)}`);
  }
  if (!response.ok) {
    throw new Error(`${method} failed with HTTP ${response.status}`);
  }
  return data ? data.result : null;
}

module.exports = {
  COMPONENTS,
  toNumber,
  normalizeHost,
  normalizePrefix,
  httpRpc,
};
