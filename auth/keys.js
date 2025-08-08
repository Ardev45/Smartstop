const fs = require('fs');
const path = require('path');

function parseAllowedKeysFromEnv() {
  const fromJson = process.env.ALLOWED_API_KEYS_JSON;
  if (fromJson) {
    try {
      const arr = JSON.parse(fromJson);
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }
  const fromCsv = process.env.ALLOWED_API_KEYS || '';
  if (!fromCsv) return [];
  return fromCsv
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(entry => {
      const [key, deviceId] = entry.split(':');
      return { key, deviceId: deviceId && deviceId.trim() ? deviceId.trim() : undefined };
    });
}

function parseAllowedKeysFromFile() {
  const filePath = process.env.ALLOWED_KEYS_FILE;
  if (!filePath) return [];
  try {
    const abs = path.isAbsolute(filePath) ? filePath : path.join(process.cwd(), filePath);
    const content = fs.readFileSync(abs, 'utf8');
    const data = JSON.parse(content);
    return Array.isArray(data) ? data : [];
  } catch (_) {
    return [];
  }
}

const allowedEntries = [...parseAllowedKeysFromEnv(), ...parseAllowedKeysFromFile()];
const keyToDeviceSet = new Map();
for (const { key, deviceId } of allowedEntries) {
  if (!key) continue;
  if (!keyToDeviceSet.has(key)) keyToDeviceSet.set(key, new Set());
  if (deviceId) keyToDeviceSet.get(key).add(deviceId);
}

function hasAnyKeysConfigured() {
  return keyToDeviceSet.size > 0;
}

function isKeyAllowed(providedKey, providedDeviceId) {
  if (!providedKey) return false;
  if (keyToDeviceSet.has(providedKey)) {
    const set = keyToDeviceSet.get(providedKey);
    // If no device IDs bound to this key, any device is allowed
    if (!set || set.size === 0) return true;
    // If device IDs are bound, require match
    return providedDeviceId ? set.has(providedDeviceId) : false;
  }
  // Fallback to single token if set and no explicit list configured
  if (!hasAnyKeysConfigured() && process.env.API_ACCESS_TOKEN) {
    return providedKey === process.env.API_ACCESS_TOKEN;
  }
  return false;
}

function getRateLimitIdentity(req) {
  const apiKey = req.headers['x-api-key'];
  if (apiKey) return `key:${apiKey}`;
  // Fall back to device id or IP
  const deviceId = req.headers['x-device-id'];
  if (deviceId) return `device:${deviceId}`;
  return `ip:${req.ip}`;
}

module.exports = {
  hasAnyKeysConfigured,
  isKeyAllowed,
  getRateLimitIdentity
}; 