'use strict';

/**
 * The bridge to the plugin's native halves (src/ios/PusheePlugin.swift, src/android/PusheePlugin.kt),
 * shaped like the Expo module's native interface so the client is the same code.
 *
 * Actions of the `Pushee` service:
 * - getDeviceInfo → { platform, appIdentifier, timezone, language, country, apnsEnvironment, appVersion, osVersion, deviceModel }
 * - getPermissionStatus / requestPermission → 'granted' | 'denied' | 'notDetermined' | 'provisional' | 'ephemeral'
 * - getPushToken → string | null (iOS: APNs token as lowercase hex; Android: FCM registration token)
 * - deletePushToken (Android: FirebaseMessaging.deleteToken(); iOS: no-op)
 * - takePendingEvents → [{ kind: 'received' | 'opened', payload, title, body, actionId }]
 *   (iOS `received` also covers a silent background push: payload only, title and body null)
 * - secureGet [key] → string | null, secureSet [key, value], secureDelete [key]
 * - openUrl [url]: hands a notification's launch URL to the OS (Android Intent.ACTION_VIEW,
 *   iOS UIApplication.open); fails with `invalid_argument` / `no_handler`
 * - subscribe: one keepCallback channel delivering { event, data } for onPushToken,
 *   onNotificationReceived, onNotificationOpened and onForeground. Until it is open, the
 *   native side buffers notification events for takePendingEvents.
 */

const SERVICE = 'Pushee';

function nativeError(e) {
  const err = new Error(e !== null && typeof e === 'object' && typeof e.message === 'string' ? e.message : typeof e === 'string' ? e : 'Native call failed.');
  if (e !== null && typeof e === 'object' && typeof e.code === 'string') err.code = e.code;
  return err;
}

/** Resolves on `deviceready` (Cordova fires late listeners at once). Outside Cordova (tests) at once. */
function deviceReady() {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return Promise.resolve();
  return new Promise((resolve) => document.addEventListener('deviceready', () => resolve(), false));
}

/**
 * @param {(success: Function, failure: Function, service: string, action: string, args: unknown[]) => void} exec
 * @param {Promise<void>} [ready]
 */
function createNativeModule(exec, ready) {
  const whenReady = ready === undefined ? deviceReady() : ready;
  const listeners = new Map();
  let subscribed = false;

  const call = (action, args) =>
    whenReady.then(
      () =>
        new Promise((resolve, reject) => {
          exec(
            (result) => resolve(result === undefined ? null : result),
            (error) => reject(nativeError(error)),
            SERVICE,
            action,
            args === undefined ? [] : args,
          );
        }),
    );

  const dispatch = (message) => {
    if (message === null || typeof message !== 'object' || typeof message.event !== 'string') return;
    const set = listeners.get(message.event);
    if (set === undefined) return;
    Array.from(set).forEach((listener) => listener(message.data === undefined || message.data === null ? {} : message.data));
  };

  const subscribe = () => {
    if (subscribed) return;
    subscribed = true;
    void whenReady.then(() =>
      exec(dispatch, () => {
        subscribed = false;
      }, SERVICE, 'subscribe', []),
    );
  };

  return {
    getDeviceInfo: () => call('getDeviceInfo'),
    getPermissionStatus: () => call('getPermissionStatus'),
    requestPermission: () => call('requestPermission'),
    getPushToken: () => call('getPushToken').then((t) => (typeof t === 'string' && t !== '' ? t : null)),
    deletePushToken: () => call('deletePushToken').then(() => undefined),
    takePendingEvents: () => call('takePendingEvents').then((list) => (Array.isArray(list) ? list : [])),
    secureGet: (key) => call('secureGet', [key]).then((v) => (typeof v === 'string' ? v : null)),
    secureSet: (key, value) => call('secureSet', [key, value]).then(() => undefined),
    secureDelete: (key) => call('secureDelete', [key]).then(() => undefined),
    openUrl: (url) => call('openUrl', [url]).then(() => undefined),
    addListener(eventName, listener) {
      const set = listeners.get(eventName) || new Set();
      set.add(listener);
      listeners.set(eventName, set);
      subscribe();
      return { remove: () => set.delete(listener) };
    },
  };
}

module.exports = { SERVICE, createNativeModule, deviceReady };
