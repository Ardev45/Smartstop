const fs = require('fs');
const path = require('path');

function parseAllowedDevicesFromEnv() {
  const json = process.env.ALLOWED_DEVICE_IDS_JSON;
  if (json) {
    try {
      const arr = JSON.parse(json);
      return Array.isArray(arr) ? arr.map(String) : [];
    } catch (_) {
      return [];
    }
  }
  const csv = process.env.ALLOWED_DEVICE_IDS || '';
  if (!csv) return [];
  return csv.split(',').map(s => s.trim()).filter(Boolean);
}

function parseAllowedDevicesFromFile() {
  const filePath = process.env.ALLOWED_DEVICES_FILE;
  if (!filePath) return [];
  try {
    const abs = path.isAbsolute(filePath) ? filePath : path.join(process.cwd(), filePath);
    const content = fs.readFileSync(abs, 'utf8');
    const data = JSON.parse(content);
    return Array.isArray(data) ? data.map(String) : [];
  } catch (_) {
    return [];
  }
}

const allowedDevices = new Set([
  ...parseAllowedDevicesFromEnv(),
  ...parseAllowedDevicesFromFile()
]);

function isDeviceConfigured() {
  return allowedDevices.size > 0;
}

function isDeviceAllowed(deviceId) {
  if (!isDeviceConfigured()) return true; // no list configured → allow all
  if (!deviceId) return false;
  return allowedDevices.has(String(deviceId));
}

function getRateLimitIdentity(req) {
  const deviceId = req.headers['x-device-id'];
  if (deviceId) return `device:${deviceId}`;
  return `ip:${req.ip}`;
}

module.exports = {
  isDeviceAllowed,
  isDeviceConfigured,
  getRateLimitIdentity
}; 