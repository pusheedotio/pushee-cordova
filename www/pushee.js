'use strict';

/**
 * The Pushee SDK for Cordova, available as `window.Pushee` (and `cordova.plugins.Pushee`).
 * Call `Pushee.init({ appKey })` once, as early as possible (in your `deviceready` handler),
 * so a tap that launched the app is reported. The API mirrors the Pushee React Native / Expo SDK.
 */

const { PusheeClient } = require('./client');
const { PusheeError } = require('./errors');
const { InAppController } = require('./inAppMessages');
const { DEFAULT_LIVE_ACTIVITY_TYPE } = require('./liveActivities');
const { createNativeModule } = require('./native');
const { createSecureStore } = require('./storage');
const { SDK_VERSION } = require('./version');
// Provided by Cordova's module system.
const exec = require('cordova/exec');

let client = null;
let inApp = null;
let inAppOptions = {};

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

/** Opens a URL outside the app: the plugin's native `openUrl` (Android ACTION_VIEW, iOS UIApplication.open). */
function openExternal(url) {
  const native = instance().native;
  if (native !== null && typeof native.openUrl === 'function') return native.openUrl(url);
  window.open(url, '_system');
  return Promise.resolve();
}

function inAppController() {
  if (inApp === null) {
    const c = instance();
    inApp = new InAppController({
      api: {
        fetch: (request) => c.fetchInAppMessages(request),
        sendEvent: (messageId, type, buttonId) => c.trackInAppEvent(messageId, type, buttonId),
        setTag: (key, value) => c.setTags({ [key]: value }),
        requestPermission: () => c.requestPermission(),
        language: () => c.getLanguage(),
        onRegistered: (listener) => c.addRegisteredListener(listener),
      },
      store: c.store,
      openUrl: openExternal,
      closeLabel: inAppOptions.closeLabel,
      logger: c.log,
    });
  }
  return inApp;
}

/**
 * `Pushee.init(options)`, then in-app messages (unless `inAppMessages: false`). They are rendered in
 * the WebView, so no native UI is involved.
 */
function init(options) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  if (opts.inAppMessages !== null && typeof opts.inAppMessages === 'object' && inApp === null) inAppOptions = opts.inAppMessages;
  return instance()
    .init(options)
    .then((result) => {
      if (opts.inAppMessages !== false) void inAppController().start();
      return result;
    });
}

/**
 * In-app messages: shown inside the running app (in the WebView's DOM) when their triggers hold.
 * Triggers and events are local only; nothing is sent to the server.
 */
const inAppMessages = {
  /** Sets a local trigger value (memory only, cleared when the app process ends) and evaluates. */
  addTrigger: (key, value) => inAppController().addTrigger(key, value),
  /** Sets several triggers at once (one evaluation). */
  addTriggers: (triggers) => inAppController().addTriggers(triggers),
  removeTrigger: (key) => inAppController().removeTrigger(key),
  removeTriggers: (keys) => inAppController().removeTriggers(keys),
  clearTriggers: () => inAppController().clearTriggers(),
  getTriggers: () => inAppController().getTriggers(),
  /** Reports an app event for `event` triggers. */
  triggerEvent: (name) => inAppController().triggerEvent(name),
  /** While paused nothing is shown (evaluations are skipped, not queued). */
  pause: () => inAppController().pause(),
  resume: () => inAppController().resume(),
  isPaused: () => inAppController().isPaused(),
  /** Called with `{ messageId, buttonId, action }` before the SDK performs the action. Returns `{ remove }`. */
  addClickListener: (listener) => inAppController().addClickListener(listener),
  /** Called with `{ messageId }` when a message is closed without a button. Returns `{ remove }`. */
  addDismissListener: (listener) => inAppController().addDismissListener(listener),
  /** Handle `deep_link` actions yourself (e.g. with your router); `null` restores the default. */
  setDeepLinkHandler: (handler) => inAppController().setDeepLinkHandler(handler),
};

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
  init,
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
  inAppMessages,
};

module.exports = Pushee;
