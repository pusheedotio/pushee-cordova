'use strict';

/**
 * The Pushee SDK for Cordova, available as `window.Pushee` (and `cordova.plugins.Pushee`).
 * Call `Pushee.init({ appKey })` once, as early as possible (in your `deviceready` handler),
 * so a tap that launched the app is reported. The API mirrors the Pushee React Native / Expo SDK.
 */

const { PusheeClient } = require('./client');
const { PusheeError } = require('./errors');
const { DEFAULT_LIVE_ACTIVITY_TYPE } = require('./liveActivities');
const { createNativeModule } = require('./native');
const { createSecureStore } = require('./storage');
const { SDK_VERSION } = require('./version');
// Provided by Cordova's module system.
const exec = require('cordova/exec');

let client = null;

function instance() {
  if (client === null) {
    const native = createNativeModule(exec);
    client = new PusheeClient({
      native,
      fetch: (input, init) => fetch(input, init),
      store: createSecureStore(native),
    });
  }
  return client;
}

/**
 * `trackEvent(name, properties?, value?)` tracks a custom event; the older form
 * `trackEvent(notificationId, type, action?)` still reports a delivery event.
 */
function trackEvent(name, second, third) {
  return instance().trackEvent(name, second, third);
}

const Pushee = {
  SDK_VERSION,
  DEFAULT_LIVE_ACTIVITY_TYPE,
  PusheeError,
  init: (options) => instance().init(options),
  /**
   * Records the user's privacy consent (persisted). Only matters with `init({ consentRequired: true })`.
   * `true` registers the device and replays the calls made meanwhile; `false` stops every further
   * request (nothing is deleted on the server; the device secret is kept).
   */
  setConsentGiven: (given) => instance().setConsentGiven(given),
  /** Whether privacy consent is given (always `true` without `consentRequired`). */
  isConsentGiven: () => instance().isConsentGiven(),
  /** Asks for notification permission. Resolves `true` when notifications can be shown. */
  requestPermission: () => instance().requestPermission(),
  login: (externalId, options) => instance().login(externalId, options),
  logout: (options) => instance().logout(options),
  setTags: (tags) => instance().setTags(tags),
  removeTags: (keys) => instance().removeTags(keys),
  trackEvent,
  /** Reports `received` / `opened` / `clicked` for a Pushee notification id (the SDK already reports `received` and `clicked`). */
  trackNotificationEvent: (notificationId, type, action) => instance().trackNotificationEvent(notificationId, type, action === undefined ? null : action),
  /** Not available in the Cordova SDK: rejects with `unsupported_platform`. */
  enterLiveActivity: () => instance().enterLiveActivity(),
  exitLiveActivity: () => instance().exitLiveActivity(),
  setPushToStartToken: () => instance().setPushToStartToken(),
  removePushToStartToken: () => instance().removePushToStartToken(),
  setupDefaultLiveActivities: () => instance().setupDefaultLiveActivities(),
  addNotificationReceivedListener: (listener) => instance().addNotificationReceivedListener(listener),
  addNotificationOpenedListener: (listener) => instance().addNotificationOpenedListener(listener),
  /** The subscriber id once the device is registered, else `null`. Safe to send to YOUR backend. */
  getSubscriberId: () => instance().getSubscriberId(),
  /** Resolves when queued work that can run right now has finished. */
  flush: () => instance().flush(),
};

module.exports = Pushee;
