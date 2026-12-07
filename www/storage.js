'use strict';

const { PusheeError } = require('./errors');

const KEYS = {
  deviceSecret: 'pushee_device_secret',
  deviceId: 'pushee_device_id',
  subscriberId: 'pushee_subscriber_id',
  externalId: 'pushee_external_id',
  identityHash: 'pushee_identity_hash',
  /** '0' while a login/logout has not reached the server yet; it is sent again at the next launch. */
  identitySynced: 'pushee_identity_synced',
  blockedUntil: 'pushee_registration_blocked_until',
  /** JSON `{ id, at }`: the last notification the user opened, for custom event attribution. */
  lastOpened: 'pushee_last_opened_notification',
  /** Local only, never sent: the privacy consent decision, '1' / '0'. */
  consentGiven: 'pushee_consent_given',
};

/**
 * The key-value store behind the SDK: the native plugin's Keychain (iOS, service "pushee",
 * kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly) and AndroidKeyStore-encrypted
 * SharedPreferences (Android, excluded from Auto Backup by the app, see the README).
 * Never localStorage: the WebView's storage is neither encrypted nor excluded from backups.
 */
function createSecureStore(native) {
  return {
    get: (key) => native.secureGet(key),
    set: (key, value) => native.secureSet(key, value),
    delete: (key) => native.secureDelete(key),
  };
}

function cryptoApi() {
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (c === undefined || typeof c.getRandomValues !== 'function') {
    throw new PusheeError('storage_failed', 'No cryptographically secure random generator (crypto.getRandomValues) is available.');
  }
  return c;
}

/** CSPRNG bytes from the WebView's `crypto.getRandomValues`. */
function getRandomBytes(n) {
  return cryptoApi().getRandomValues(new Uint8Array(n));
}

/** A random (version 4) UUID: `crypto.randomUUID` where the WebView has it, else built from 16 CSPRNG bytes. */
function randomUUID() {
  const c = cryptoApi();
  if (typeof c.randomUUID === 'function') return c.randomUUID();
  const b = getRandomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64url(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64URL[(n >> 18) & 63] + BASE64URL[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += BASE64URL[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += BASE64URL[n & 63];
  }
  return out;
}

/** 32 CSPRNG bytes as base64url: 43 characters from [A-Za-z0-9_-] (contract rule 1). */
function generateDeviceSecret(randomBytes) {
  const rnd = randomBytes === undefined ? getRandomBytes : randomBytes;
  for (;;) {
    const secret = base64url(rnd(32));
    // The server rejects secrets with fewer than 8 different characters; 32 random bytes
    // practically never hit that, but never send something the server would refuse.
    if (new Set(secret).size >= 8) return secret;
  }
}

/**
 * Loads the device secret and device id, creating them on first launch. The new values are written
 * and read back BEFORE the caller may register (contract rule 2): a secret that only exists in memory
 * would be lost when the app is killed, and the server would hold a hash nobody can match.
 *
 * A storage READ error is never treated as "no secret": regenerating the secret for a token the server
 * already knows locks the device out (rule 3). The caller skips registration and tries next launch.
 */
async function loadOrCreateCredentials(store, randomBytes, uuid) {
  const rnd = randomBytes === undefined ? getRandomBytes : randomBytes;
  const makeUuid = uuid === undefined ? randomUUID : uuid;
  let deviceSecret;
  let deviceId;
  try {
    deviceSecret = await store.get(KEYS.deviceSecret);
    deviceId = await store.get(KEYS.deviceId);
  } catch (e) {
    throw new PusheeError('storage_failed', 'Secure storage could not be read; registration is skipped until the next launch.');
  }

  try {
    if (deviceSecret === null || deviceSecret === undefined) {
      const fresh = generateDeviceSecret(rnd);
      await store.set(KEYS.deviceSecret, fresh);
      deviceSecret = await store.get(KEYS.deviceSecret);
      if (deviceSecret !== fresh) throw new Error('read-back mismatch');
    }
    if (deviceId === null || deviceId === undefined) {
      const freshId = makeUuid();
      await store.set(KEYS.deviceId, freshId);
      deviceId = await store.get(KEYS.deviceId);
      if (deviceId !== freshId) throw new Error('read-back mismatch');
    }
  } catch (e) {
    throw new PusheeError('storage_failed', 'The device secret could not be stored; registration is skipped until the next launch.');
  }
  return { deviceSecret, deviceId };
}

module.exports = { KEYS, createSecureStore, getRandomBytes, randomUUID, base64url, generateDeviceSecret, loadOrCreateCredentials };
