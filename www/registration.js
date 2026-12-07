'use strict';

const { SDK_VERSION } = require('./version');

/**
 * Contract rule 13: iOS `authorized`, `provisional` and `ephemeral` count as enabled; Android reports
 * `granted` only when `NotificationManagerCompat.areNotificationsEnabled()` (POST_NOTIFICATIONS on 13+,
 * and the user's system setting).
 */
function notificationsEnabled(status) {
  return status === 'granted' || status === 'provisional' || status === 'ephemeral';
}

const VERSION = /^[0-9A-Za-z.+_-]{1,32}$/;
const DEVICE_MODEL = /^[0-9A-Za-z .,+_()-]{1,64}$/;

/** `app_version` / `os_version` as the server accepts them, or `null` (not sent). */
function sanitizeVersion(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  return VERSION.test(v) ? v : null;
}

/** `device_model` as the server accepts it, or `null` (not sent). */
function sanitizeDeviceModel(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  return DEVICE_MODEL.test(v) ? v : null;
}

/** Body of `POST /api/v1/sdk/devices`. Unknown optional values are omitted, never sent as null. */
function buildRegistrationBody(input) {
  const credentials = input.credentials;
  const device = input.device;
  const body = {
    device_secret: credentials.deviceSecret,
    platform: device.platform,
    app_identifier: input.appIdentifier,
    token: device.platform === 'ios' ? input.token.trim().toLowerCase() : input.token.trim(),
    device_id: credentials.deviceId,
    sdk_version: SDK_VERSION,
  };
  if (device.platform === 'ios') {
    // Rule 9: a missing value means production on the server; the native layer reads the
    // provisioning profile, and defaults to production when there is none (App Store builds).
    body.apns_environment = device.apnsEnvironment || 'production';
  }
  body.notifications_enabled = input.notificationsEnabled;
  if (device.timezone) body.timezone = device.timezone;
  if (device.language) body.language = device.language;
  if (device.country) body.country = device.country;
  // The server answers 422 to a value outside its format, which would fail the whole registration:
  // such a value is left out instead.
  const appVersion = sanitizeVersion(device.appVersion);
  if (appVersion !== null) body.app_version = appVersion;
  const osVersion = sanitizeVersion(device.osVersion);
  if (osVersion !== null) body.os_version = osVersion;
  const deviceModel = sanitizeDeviceModel(device.deviceModel);
  if (deviceModel !== null) body.device_model = deviceModel;
  return body;
}

/** `{ id, identity: { required, verified } }` or `null` without a subscriber id. */
function parseRegistrationResponse(body) {
  if (body === null || typeof body !== 'object') return null;
  const id = body.id;
  if (typeof id !== 'string' || id === '') return null;
  const i = body.identity !== null && typeof body.identity === 'object' ? body.identity : {};
  return { id, identity: { required: i.required === true, verified: i.verified === true } };
}

module.exports = { notificationsEnabled, buildRegistrationBody, sanitizeVersion, sanitizeDeviceModel, parseRegistrationResponse };
