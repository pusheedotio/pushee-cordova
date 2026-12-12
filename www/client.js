'use strict';

const { backoffDelay } = require('./backoff');
const { PusheeError } = require('./errors');
const { send } = require('./http');
const { ATTRIBUTION_WINDOW_MS, buildCustomEvent, MAX_EVENTS_PER_REQUEST, validateCustomEvent } = require('./events');
const { unsupported } = require('./liveActivities');
const { createLogger } = require('./log');
const { parsePayload, safeLaunchUrl } = require('./payload');
const { buildRegistrationBody, notificationsEnabled, parseRegistrationResponse } = require('./registration');
const { KEYS, getRandomBytes, randomUUID, loadOrCreateCredentials } = require('./storage');
const { validateTags } = require('./tags');

/** Contract retry rules: after a 402 wait at least one hour before registering this device again. */
const LIMIT_BACKOFF_MS = 60 * 60000;
/** Contract rule 15: a `received` hours later is pointless; queued events are dropped after this. */
const EVENT_TTL_MS = 60 * 60000;
const MAX_QUEUED_EVENTS = 200;
/** Custom events (`trackEvent(name, ...)`) waiting longer than this are dropped. */
const CUSTOM_EVENT_TTL_MS = 24 * 60 * 60000;
/** At most this many custom events wait in the queue; the oldest is dropped first. */
const MAX_QUEUED_CUSTOM_EVENTS = 1000;
/** Calls kept in memory while privacy consent is missing. */
const MAX_DEFERRED_CALLS = 200;
const MAX_UNDELIVERED = 20;

/**
 * The queue-based client: the same behaviour as the Expo SDK's client (registration, identity,
 * tags, delivery and custom events, retries, 401 recovery, 402 back-off and consent mode).
 *
 * deps: { native, fetch, store, now?, random?, randomBytes?, randomUUID?, setTimer?, clearTimer?, logger? }
 *
 * Ops in the queue: { kind: 'identity', externalId, identityHash, hashRefreshed } | { kind: 'tags', tags }
 * | { kind: 'event', notification, type, action, createdAt } | { kind: 'custom', event, createdAt }
 * | { kind: 'inapp_event', message, type, buttonId, createdAt },
 * each with resolve, reject and `reauthed` (re-registered once after a 401).
 */
class PusheeClient {
  constructor(deps) {
    this.native = deps.native;
    this.fetchFn = deps.fetch;
    this.store = deps.store;
    this.now = deps.now || Date.now;
    this.random = deps.random || Math.random;
    this.randomBytes = deps.randomBytes || getRandomBytes;
    this.randomUUID = deps.randomUUID || randomUUID;
    this.setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer || ((h) => clearTimeout(h));
    this.log = deps.logger || createLogger();

    this.options = { appKey: '' };
    this.initPromise = null;
    this.credentials = null;
    this.device = null;
    this.appIdentifier = '';
    this.token = null;
    this.enabled = false;
    this.subscriberId = null;
    this.externalId = null;
    this.identityHash = null;
    this.blockedUntil = 0;
    /** The last notification the user opened or clicked, attached to custom events for 24 hours. */
    this.lastOpened = null;

    this.registerRequested = false;
    /** Set when registration failed permanently and there is no subscriber id to fall back to. */
    this.registrationError = null;
    this.limitLogged = false;
    this.tokenRecoveryTried = false;
    this.identityRefreshDone = false;

    /** Privacy consent (only consulted with `consentRequired`). */
    this.consented = false;
    this.booted = false;
    /** Calls made while consent is missing, replayed in order once it is given. Memory only. */
    this.deferred = [];

    this.queue = [];
    /** The op whose request is on the wire right now. */
    this.inFlight = null;
    this.attempt = 0;
    this.retryTimer = null;
    this.retryNotBefore = 0;
    this.pumping = null;
    this.pumpAgain = false;

    this.receivedListeners = new Set();
    this.openedListeners = new Set();
    this.undeliveredReceived = [];
    this.undeliveredOpened = [];
    this.nativeSubscriptions = [];
    /** Called after every successful registration (the in-app messages controller waits for the first). */
    this.registeredListeners = new Set();
  }

  // ---------------------------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------------------------

  init(options) {
    if (this.initPromise !== null) {
      this.log.warn('init() was called more than once; the first configuration stays in effect.');
      return this.initPromise;
    }
    if (options === null || typeof options !== 'object' || typeof options.appKey !== 'string' || options.appKey.trim() === '') {
      return Promise.reject(new PusheeError('invalid_argument', "init() needs the project's public app key (appKey)."));
    }
    this.options = Object.assign({}, options, { appKey: options.appKey.trim() });
    if (options.logLevel !== undefined) this.log.setLevel(options.logLevel);
    this.initPromise = this.setUp();
    return this.initPromise;
  }

  async requestPermission() {
    const status = await this.native.requestPermission();
    this.updateEnabled(notificationsEnabled(status));
    return notificationsEnabled(status);
  }

  /**
   * Sets the external id (your user id). Pass `identityHash` (HMAC-SHA256 of the external id with
   * the project's identity secret, computed by YOUR server) when the project uses identity verification.
   * Resolves once the server accepted it; while offline the call waits in the queue.
   */
  async login(externalId, options) {
    const opts = options || {};
    if (typeof externalId !== 'string' || externalId.trim() === '') {
      throw new PusheeError('invalid_argument', 'login() needs a non-empty external id; use logout() to clear it.');
    }
    if (externalId.length > 255) throw new PusheeError('invalid_argument', 'The external id is at most 255 characters.');
    const hash = opts.identityHash === undefined || opts.identityHash === null ? null : opts.identityHash;
    if (hash !== null && (typeof hash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hash))) {
      throw new PusheeError('invalid_argument', 'identityHash must be 64 hexadecimal characters.');
    }
    await this.requireInit();
    if (!this.allowed()) return this.deferUntilConsent(() => this.login(externalId, opts));
    await this.persistIdentity(externalId, hash);
    return this.enqueueIdentity(externalId, hash);
  }

  /** Clears the external id and optionally removes user-specific tags. The device stays registered. */
  async logout(options) {
    const opts = options || {};
    const removeTags = Array.isArray(opts.removeTags) ? opts.removeTags : [];
    if (removeTags.length > 0) validateTags(fromKeys(removeTags));
    await this.requireInit();
    if (!this.allowed()) return this.deferUntilConsent(() => this.logout(opts));
    await this.persistIdentity(null, null);
    const identity = this.enqueueIdentity(null, null);
    const removals = removeTags.length > 0 ? this.removeTags(removeTags) : Promise.resolve({});
    await Promise.all([identity, removals]);
  }

  /** Merges tags (`null` removes a key). Resolves with the device's complete tag set. */
  async setTags(tags) {
    validateTags(tags);
    await this.requireInit();
    if (!this.allowed()) return this.deferUntilConsent(() => this.setTags(tags));
    return new Promise((resolve, reject) => {
      this.queue.push({ kind: 'tags', tags: Object.assign({}, tags), resolve, reject, reauthed: false });
      void this.pump();
    });
  }

  removeTags(keys) {
    if (!Array.isArray(keys)) return Promise.reject(new PusheeError('invalid_tags', 'removeTags() needs a list of keys.'));
    return this.setTags(fromKeys(keys));
  }

  /**
   * Tracks a custom event (`purchase`, `level_up`) for this device. Validated locally: an invalid
   * event is rejected at once and never queued. Events are batched (up to 50 per request), wait in
   * memory until the device is registered and the network answers, and are dropped after 24 hours.
   * An event tracked within 24 hours after the user opened a Pushee notification carries that
   * notification's id. Resolves when the server accepted the event.
   *
   * The older form `trackEvent(notificationId, type, action?)` still reports a delivery event;
   * use `trackNotificationEvent` for that.
   */
  async trackEvent(name, second, third) {
    if (typeof second === 'string') {
      return this.trackNotificationEvent(name, second, typeof third === 'string' ? third : null);
    }
    try {
      validateCustomEvent(name, second, third);
    } catch (e) {
      if (e instanceof PusheeError) this.log.warn(`trackEvent: ${e.message} The event was not queued.`);
      throw e;
    }
    await this.requireInit();
    if (!this.allowed()) {
      // Dropped like delivery events: nothing is kept for later without consent.
      this.log.debug('No privacy consent; dropping a custom event.');
      return undefined;
    }
    const event = buildCustomEvent(name, second, third, this.attributedNotification());
    return this.enqueueCustom(event);
  }

  /**
   * Reports a delivery event for a Pushee notification id. The SDK already reports `received`
   * (where the platform allows it) and `clicked` on taps; use this for custom flows only.
   */
  async trackNotificationEvent(notificationId, type, action) {
    const act = action === undefined ? null : action;
    if (typeof notificationId !== 'string' || notificationId === '' || notificationId.length > 64) {
      throw new PusheeError('invalid_argument', 'notificationId must be 1 to 64 characters.');
    }
    if (type !== 'received' && type !== 'opened' && type !== 'clicked') {
      throw new PusheeError('invalid_argument', 'type must be received, opened or clicked.');
    }
    if (act !== null && (typeof act !== 'string' || act === '' || act.length > 64)) {
      throw new PusheeError('invalid_argument', 'action must be 1 to 64 characters.');
    }
    await this.requireInit();
    if (!this.allowed()) {
      // Dropped, not kept: events only matter close to the push.
      this.log.debug(`No privacy consent; dropping a ${type} event.`);
      return undefined;
    }
    if (type !== 'received') this.rememberOpen(notificationId);
    return this.enqueueEvent(notificationId, type, act);
  }

  /** Live Activities are not available in the Cordova SDK: rejects with `unsupported_platform`. */
  enterLiveActivity() {
    return unsupported();
  }

  exitLiveActivity() {
    return unsupported();
  }

  setPushToStartToken() {
    return unsupported();
  }

  removePushToStartToken() {
    return unsupported();
  }

  setupDefaultLiveActivities() {
    return unsupported();
  }

  /**
   * Records the user's privacy consent (persisted in secure storage, never sent). Only has an effect
   * with `consentRequired`. Giving it registers the device and replays the calls made meanwhile;
   * revoking it stops every further request. Nothing is deleted on the server and the device secret
   * is kept, so consent given again resumes as the same device. May be called before `init`.
   */
  async setConsentGiven(given) {
    const value = given === true;
    try {
      await this.store.set(KEYS.consentGiven, value ? '1' : '0');
    } catch (e) {
      this.log.warn('Could not persist the consent decision; it applies to this launch only.');
    }
    if (this.initPromise === null) {
      this.consented = value;
      return;
    }
    await this.initPromise.catch(() => undefined);
    const was = this.consented;
    this.consented = value;
    if (this.options.consentRequired !== true || value === was) return;
    if (!value) {
      if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
      this.retryTimer = null;
      this.log.info('Privacy consent revoked; Pushee sends nothing from now on.');
      return;
    }
    this.log.info('Privacy consent given; registering.');
    if (!this.booted) {
      await this.boot();
    } else {
      this.requestRegistration();
      void this.pump();
    }
    // In order, each after the previous one settled (a login before a logout must stay first).
    const calls = this.deferred;
    this.deferred = [];
    void (async () => {
      for (const call of calls) await call.run().catch(() => undefined);
    })();
  }

  /** Whether privacy consent is given (always `true` without `consentRequired`). */
  isConsentGiven() {
    return this.allowed();
  }

  addNotificationReceivedListener(listener) {
    this.receivedListeners.add(listener);
    const backlog = this.undeliveredReceived;
    this.undeliveredReceived = [];
    backlog.forEach((n) => this.safeCall(listener, n));
    return { remove: () => this.receivedListeners.delete(listener) };
  }

  /** Fires when the user taps a push or one of its action buttons; also for the tap that launched the app. */
  addNotificationOpenedListener(listener) {
    this.openedListeners.add(listener);
    const backlog = this.undeliveredOpened;
    this.undeliveredOpened = [];
    backlog.forEach((e) => this.safeCall(listener, e));
    return { remove: () => this.openedListeners.delete(listener) };
  }

  getSubscriberId() {
    return this.subscriberId;
  }

  /** The device's language tag as the native layer reported it at launch. */
  getLanguage() {
    return this.device !== null && typeof this.device.language === 'string' && this.device.language !== '' ? this.device.language : null;
  }

  /** `listener()` after every successful registration. Returns `{ remove }`. */
  addRegisteredListener(listener) {
    this.registeredListeners.add(listener);
    return { remove: () => this.registeredListeners.delete(listener) };
  }

  /**
   * `GET /sdk/devices/{id}/in-app-messages`, outside the queue: a failure means "use the cache", not
   * "retry later". A 401 registers again (same token and secret) and retries once (contract,
   * Recovering from 401). `If-None-Match` is sent only when the cached list belongs to this subscriber.
   *
   * Resolves with { kind: 'ok', body, etag, subscriberId } | { kind: 'not_modified', subscriberId }
   * | { kind: 'unavailable', retryAfterSeconds, notRegistered? }.
   */
  async fetchInAppMessages(request) {
    if (this.initPromise === null) return { kind: 'unavailable', retryAfterSeconds: null, notRegistered: true };
    await this.initPromise.catch(() => undefined);
    // No request at all without privacy consent; the controller keeps using its cache.
    if (!this.allowed()) return { kind: 'unavailable', retryAfterSeconds: null };
    for (let reauthed = false; ; reauthed = true) {
      const subscriberId = this.subscriberId;
      const credentials = this.credentials;
      if (subscriberId === null || credentials === null) return { kind: 'unavailable', retryAfterSeconds: null, notRegistered: true };
      const query = typeof request.language === 'string' && request.language !== '' ? `?language=${encodeURIComponent(request.language)}` : '';
      const headers = {};
      if (request.etag !== null && request.etag !== undefined && request.etagSubscriberId === subscriberId) headers['If-None-Match'] = request.etag;
      const outcome = await this.call({
        method: 'GET',
        path: `/api/v1/sdk/devices/${encodeURIComponent(subscriberId)}/in-app-messages${query}`,
        deviceSecret: credentials.deviceSecret,
        headers,
      });
      switch (outcome.kind) {
        case 'ok':
          if (outcome.status === 304) return { kind: 'not_modified', subscriberId };
          return { kind: 'ok', body: outcome.body, etag: outcome.etag === undefined ? null : outcome.etag, subscriberId };
        case 'retry':
          return { kind: 'unavailable', retryAfterSeconds: outcome.retryAfterSeconds };
        case 'unauthenticated':
          if (!reauthed && this.token !== null) {
            this.log.warn('The server answered 401 to the in-app messages fetch; registering again and retrying once.');
            this.requestRegistration();
            await this.flush();
            continue;
          }
          this.log.error('The server answered 401 to the in-app messages fetch; using the cached list.');
          return { kind: 'unavailable', retryAfterSeconds: null };
        default:
          this.log.error(`The in-app messages fetch failed with ${outcome.kind === 'fail' ? outcome.status : 402}; using the cached list.`);
          return { kind: 'unavailable', retryAfterSeconds: null };
      }
    }
  }

  /** Queues an in-app message event (impression, click with `button_id`, dismiss). Never throws. */
  trackInAppEvent(messageId, type, buttonId) {
    if (this.initPromise === null) return;
    if (!this.allowed()) {
      // Dropped, not kept, like notification events.
      this.log.debug(`No privacy consent; dropping an in-app ${type} event.`);
      return;
    }
    const op = { kind: 'inapp_event', message: messageId, type, buttonId: type === 'click' && typeof buttonId === 'string' ? buttonId : null };
    void this.enqueueDelivery(op).catch(() => undefined);
  }

  /** Resolves when the queue has nothing left to do right now (tests, and apps that want to wait). */
  async flush() {
    if (this.initPromise !== null) await this.initPromise.catch(() => undefined);
    while (this.pumping !== null) await this.pumping;
  }

  /** Tears down listeners and timers (tests). */
  destroy() {
    this.nativeSubscriptions.forEach((s) => s.remove());
    this.nativeSubscriptions = [];
    if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
    this.retryTimer = null;
  }

  // ---------------------------------------------------------------------------------------------
  // Launch
  // ---------------------------------------------------------------------------------------------

  async setUp() {
    this.nativeSubscriptions.push(
      this.native.addListener('onPushToken', (e) => this.onToken(e && typeof e.token === 'string' ? e.token : '')),
      this.native.addListener('onNotificationReceived', (e) => this.onNativeReceived(e)),
      this.native.addListener('onNotificationOpened', (e) => this.onNativeOpened(e)),
      this.native.addListener('onForeground', () => void this.onForeground()),
    );

    this.device = await this.native.getDeviceInfo();
    this.appIdentifier = this.options.appIdentifier || this.device.appIdentifier;
    if (this.options.consentRequired === true) {
      try {
        this.consented = (await this.store.get(KEYS.consentGiven)) === '1';
      } catch (e) {
        this.consented = false;
      }
    }

    // Buffered before JS listened (cold start from a tap). Listeners were attached first, so the
    // native side either buffered an event or emitted it, never both.
    try {
      for (const e of await this.native.takePendingEvents()) {
        if (e.kind === 'received') this.onNativeReceived(e);
        else this.onNativeOpened(e);
      }
    } catch (e) {
      this.log.warn('Could not read notification events buffered by the native layer.');
    }

    if (!this.allowed()) {
      this.log.info('Waiting for privacy consent (setConsentGiven(true)); nothing is sent or stored until then.');
      return;
    }
    await this.boot();
  }

  /** Everything `setUp` does once consent is not (or no longer) missing. */
  async boot() {
    if (this.booted) return;
    this.booted = true;
    try {
      this.credentials = await loadOrCreateCredentials(this.store, this.randomBytes, this.randomUUID);
    } catch (e) {
      this.registrationError = e instanceof PusheeError ? e : new PusheeError('storage_failed', 'Secure storage failed.');
      this.log.error(this.registrationError.message);
      this.rejectAll(this.registrationError);
      return;
    }
    await this.loadState();

    try {
      if (this.options.requestPermissionOnInit === true) {
        this.enabled = notificationsEnabled(await this.native.requestPermission());
      } else {
        this.enabled = notificationsEnabled(await this.native.getPermissionStatus());
      }
    } catch (e) {
      this.enabled = false;
    }

    try {
      const token = await this.native.getPushToken();
      if (token !== null && token !== '') this.token = token;
    } catch (e) {
      this.log.warn('The push token is not available yet; registration waits for it.');
    }
    if (this.token === null) this.log.info('No push token yet; registering when the platform delivers one.');

    // Rule 7: register on every launch.
    this.requestRegistration();
  }

  async loadState() {
    const read = async (key) => {
      try {
        return await this.store.get(key);
      } catch (e) {
        return null;
      }
    };
    this.subscriberId = await read(KEYS.subscriberId);
    this.externalId = await read(KEYS.externalId);
    this.identityHash = await read(KEYS.identityHash);
    this.blockedUntil = Number((await read(KEYS.blockedUntil)) || 0) || 0;
    const opened = parseLastOpened(await read(KEYS.lastOpened));
    // A tap buffered by the native layer may already have set a newer one during this launch.
    if (opened !== null && (this.lastOpened === null || opened.at > this.lastOpened.at)) this.lastOpened = opened;
    if ((await read(KEYS.identitySynced)) === '0') {
      // A login/logout that never reached the server before the app was killed.
      void this.enqueueIdentity(this.externalId, this.identityHash).catch(() => undefined);
    }
  }

  allowed() {
    return this.options.consentRequired !== true || this.consented;
  }

  /** Keeps `run` until consent is given; the returned promise settles with its result. */
  deferUntilConsent(run) {
    this.log.debug('No privacy consent yet; keeping the call until consent is given.');
    return new Promise((resolve, reject) => {
      this.deferred.push({ run: () => run().then(resolve, reject), drop: reject });
      if (this.deferred.length > MAX_DEFERRED_CALLS) {
        this.deferred.shift().drop(new PusheeError('request_failed', 'Call dropped: too many calls waiting for privacy consent.'));
      }
    });
  }

  requireInit() {
    if (this.initPromise === null) {
      return Promise.reject(new PusheeError('not_initialized', 'Call Pushee.init({ appKey }) first.'));
    }
    return this.initPromise;
  }

  // ---------------------------------------------------------------------------------------------
  // Native callbacks
  // ---------------------------------------------------------------------------------------------

  onToken(token) {
    if (token === '' || token === this.token) return;
    this.token = token;
    this.log.debug('The platform delivered a new push token; registering.');
    this.requestRegistration();
  }

  updateEnabled(value) {
    if (value === this.enabled) return;
    this.enabled = value;
    if (this.credentials !== null) this.requestRegistration();
  }

  async onForeground() {
    try {
      // Rule 13: re-check on every foreground and register again when the value changed.
      this.updateEnabled(notificationsEnabled(await this.native.getPermissionStatus()));
    } catch (e) {
      // ignore
    }
    // Back in the foreground is a good moment to retry, except while a 429's Retry-After runs.
    if (this.retryTimer !== null && this.now() >= this.retryNotBefore) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = null;
      void this.pump();
    }
  }

  platform() {
    return this.device !== null && this.device.platform === 'android' ? 'android' : 'ios';
  }

  onNativeReceived(e) {
    const event = e || {};
    const notification = parsePayload(this.platform(), event.payload || {}, event.title === undefined ? null : event.title, event.body === undefined ? null : event.body);
    if (notification.notificationId !== null && this.initPromise !== null && this.allowed()) {
      void this.enqueueEvent(notification.notificationId, 'received', null).catch(() => undefined);
    }
    if (this.receivedListeners.size === 0) {
      this.undeliveredReceived = this.undeliveredReceived.concat([notification]).slice(-MAX_UNDELIVERED);
    }
    this.receivedListeners.forEach((l) => this.safeCall(l, notification));
  }

  onNativeOpened(e) {
    const event = e || {};
    const notification = parsePayload(this.platform(), event.payload || {}, event.title === undefined ? null : event.title, event.body === undefined ? null : event.body);
    const actionId = typeof event.actionId === 'string' && event.actionId !== '' ? event.actionId : null;
    if (notification.notificationId !== null) this.rememberOpen(notification.notificationId);
    if (notification.notificationId !== null && this.initPromise !== null && this.allowed()) {
      // Sequence step 4: `clicked` when the user taps the push, with `action` for a button.
      // `clicked` implies `opened` and `received` on the server.
      void this.enqueueEvent(notification.notificationId, 'clicked', actionId).catch(() => undefined);
    }
    const opened = { notification, actionId };
    if (this.openedListeners.size === 0) {
      this.undeliveredOpened = this.undeliveredOpened.concat([opened]).slice(-MAX_UNDELIVERED);
    }
    this.openedListeners.forEach((l) => this.safeCall(l, opened));
    if (actionId === null) this.openLaunchUrl(notification.launchUrl);
  }

  /**
   * A tap on the notification body (not on an action button) opens its launch URL, unless the app
   * passed `openLaunchUrl: false`: `http(s)` in the browser or the app's universal / app link
   * handler, any other scheme as a deep link. The native side hands it to the OS
   * (Android `Intent.ACTION_VIEW`, iOS `UIApplication.open`). Unsafe URLs are logged and skipped.
   */
  openLaunchUrl(launchUrl) {
    if (launchUrl === null || this.options.openLaunchUrl === false) return;
    const url = safeLaunchUrl(launchUrl);
    if (url === null) {
      this.log.warn('The notification\'s launch URL is not safe to open; it was skipped.');
      return;
    }
    if (typeof this.native.openUrl !== 'function') return;
    Promise.resolve()
      .then(() => this.native.openUrl(url))
      .catch(() => {
        this.log.warn('Could not open the notification\'s launch URL (no app handles it).');
      });
  }

  /** Remembers an open/click for custom event attribution (also across launches). */
  rememberOpen(notificationId) {
    if (notificationId === '' || notificationId.length > 64) return;
    this.lastOpened = { id: notificationId, at: this.now() };
    Promise.resolve()
      .then(() => this.store.set(KEYS.lastOpened, JSON.stringify(this.lastOpened)))
      .catch(() => {
        this.log.debug('Could not persist the last opened notification; attribution lasts until the app is killed.');
      });
  }

  /** The notification to attribute a custom event to: the last one opened, within 24 hours. */
  attributedNotification() {
    if (this.lastOpened === null) return null;
    const age = this.now() - this.lastOpened.at;
    return age >= 0 && age <= ATTRIBUTION_WINDOW_MS ? this.lastOpened.id : null;
  }

  safeCall(listener, value) {
    try {
      listener(value);
    } catch (e) {
      this.log.error('A notification listener threw an error.');
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Queue
  // ---------------------------------------------------------------------------------------------

  enqueueIdentity(externalId, identityHash) {
    return new Promise((resolve, reject) => {
      this.queue.push({ kind: 'identity', externalId, identityHash, hashRefreshed: false, resolve, reject, reauthed: false });
      void this.pump();
    });
  }

  enqueueEvent(notification, type, action) {
    return this.enqueueDelivery({ kind: 'event', notification, type, action });
  }

  /** Delivery and in-app message events share the cap of MAX_QUEUED_EVENTS and the one-hour TTL. */
  enqueueDelivery(event) {
    return new Promise((resolve, reject) => {
      const events = this.queue.filter((op) => op.kind === 'event' || op.kind === 'inapp_event');
      if (events.length >= MAX_QUEUED_EVENTS) {
        const oldest = events[0];
        this.queue.splice(this.queue.indexOf(oldest), 1);
        oldest.reject(new PusheeError('request_failed', 'Event dropped: too many queued events.'));
      }
      this.queue.push(Object.assign({}, event, { createdAt: this.now(), resolve, reject, reauthed: false }));
      void this.pump();
    });
  }

  enqueueCustom(event) {
    return new Promise((resolve, reject) => {
      const custom = this.queue.filter((op) => op.kind === 'custom');
      if (custom.length >= MAX_QUEUED_CUSTOM_EVENTS) {
        const oldest = custom[0];
        this.queue.splice(this.queue.indexOf(oldest), 1);
        this.log.warn(`More than ${MAX_QUEUED_CUSTOM_EVENTS} custom events are waiting; the oldest was dropped.`);
        oldest.reject(new PusheeError('request_failed', 'Event dropped: too many queued events.'));
      }
      this.queue.push({ kind: 'custom', event, createdAt: this.now(), resolve, reject, reauthed: false });
      void this.pump();
    });
  }

  async persistIdentity(externalId, hash) {
    this.externalId = externalId;
    this.identityHash = hash;
    try {
      if (externalId === null) await this.store.delete(KEYS.externalId);
      else await this.store.set(KEYS.externalId, externalId);
      if (hash === null) await this.store.delete(KEYS.identityHash);
      else await this.store.set(KEYS.identityHash, hash);
      await this.store.set(KEYS.identitySynced, '0');
    } catch (e) {
      this.log.warn('Could not persist the identity; it is sent now but not retried after a restart.');
    }
  }

  requestRegistration() {
    if (this.credentials === null || !this.allowed()) return;
    if (this.blockedUntil > this.now()) {
      this.log.debug('Registration is paused after a subscriber_limit_reached answer.');
      this.failRegistrationIfUnregistered(new PusheeError('subscriber_limit_reached', "The organization's plan admits no more devices.", 402));
      return;
    }
    this.registerRequested = true;
    this.registrationError = null;
    void this.pump();
  }

  pump() {
    if (this.pumping !== null) {
      this.pumpAgain = true;
      return this.pumping;
    }
    // `pumping` is cleared in the same microtask as the last `pumpAgain` check, so a wake-up can
    // never be lost between them. The first `await` always runs before the assignment below.
    this.pumping = (async () => {
      try {
        do {
          this.pumpAgain = false;
          await this.drain();
        } while (this.pumpAgain);
      } finally {
        this.pumping = null;
      }
    })();
    return this.pumping;
  }

  async drain() {
    for (;;) {
      if (!this.allowed()) return;
      if (this.credentials === null) {
        if (this.registrationError !== null) this.rejectAll(this.registrationError);
        return;
      }
      if (this.retryTimer !== null) return;

      if (this.registerRequested && this.token !== null) {
        if (!(await this.registerOnce())) return;
        continue;
      }

      const op = this.queue[0];
      if (op === undefined) return;

      if (this.subscriberId === null) {
        if (this.registrationError !== null) {
          this.rejectAll(this.registrationError);
          continue;
        }
        return; // waiting for a token or a registration retry
      }

      if ((op.kind === 'event' || op.kind === 'inapp_event') && this.now() - op.createdAt > EVENT_TTL_MS) {
        this.queue.shift();
        op.reject(new PusheeError('request_failed', 'Event dropped: it waited longer than an hour.'));
        continue;
      }

      if (op.kind === 'custom') {
        if (!(await this.sendCustomBatch(this.subscriberId, this.credentials))) return;
        continue;
      }

      this.inFlight = op;
      let outcome;
      try {
        outcome = await this.call(this.requestFor(op, this.subscriberId, this.credentials));
      } finally {
        this.inFlight = null;
      }
      if (outcome.kind === 'retry') {
        this.scheduleRetry(outcome.retryAfterSeconds);
        return;
      }
      this.attempt = 0;
      await this.settle(op, outcome);
    }
  }

  /**
   * Sends the custom events at the head of the queue as one batch (at most 50, in order).
   * Returns false when a retry was scheduled (the loop must stop).
   */
  async sendCustomBatch(subscriberId, credentials) {
    const batch = [];
    for (let i = 0; i < this.queue.length && batch.length < MAX_EVENTS_PER_REQUEST; ) {
      const op = this.queue[i];
      if (op.kind !== 'custom') break;
      if (this.now() - op.createdAt > CUSTOM_EVENT_TTL_MS) {
        this.queue.splice(i, 1);
        this.log.debug('A custom event waited longer than 24 hours and was dropped.');
        op.reject(new PusheeError('request_failed', 'Event dropped: it waited longer than 24 hours.'));
        continue;
      }
      batch.push(op);
      i += 1;
    }
    if (batch.length === 0) return true;

    const outcome = await this.call({
      method: 'POST',
      path: `/api/v1/sdk/devices/${encodeURIComponent(subscriberId)}/events`,
      body: { events: batch.map((op) => op.event) },
      deviceSecret: credentials.deviceSecret,
    });
    if (outcome.kind === 'retry') {
      this.scheduleRetry(outcome.retryAfterSeconds);
      return false;
    }
    this.attempt = 0;

    if (outcome.kind === 'unauthenticated' && this.token !== null && batch.some((op) => !op.reauthed)) {
      // Same as the other device routes: register again, then retry the batch once.
      batch.forEach((op) => {
        op.reauthed = true;
      });
      this.log.warn('The server answered 401 to a custom events call; registering again and retrying once.');
      this.registerRequested = true;
      return true;
    }

    batch.forEach((op) => this.queue.splice(this.queue.indexOf(op), 1));
    if (outcome.kind === 'ok') {
      batch.forEach((op) => op.resolve());
      return true;
    }

    let error;
    if (outcome.kind === 'unauthenticated') {
      this.log.error(`The server answered 401 to a custom events call again; ${batch.length} event(s) dropped.`);
      error = new PusheeError('unauthenticated', 'Unauthenticated.', 401);
    } else {
      // 422 rejects the whole batch and stores nothing; retrying the same batch cannot help.
      const status = outcome.kind === 'fail' ? outcome.status : 402;
      const fields = outcome.kind === 'fail' ? outcome.fields : [];
      const list = fields.length > 0 ? ` (fields: ${fields.join(', ')})` : '';
      this.log.error(`The server rejected a batch of ${batch.length} custom event(s) with ${status}${list}; it is dropped, not retried.`);
      error = new PusheeError('request_failed', `Request failed with ${status}.`, status, fields);
    }
    batch.forEach((op) => op.reject(error));
    return true;
  }

  requestFor(op, subscriberId, credentials) {
    const id = encodeURIComponent(subscriberId);
    switch (op.kind) {
      case 'identity': {
        const body = { external_id: op.externalId };
        if (op.identityHash !== null) body.identity_hash = op.identityHash.toLowerCase();
        return { method: 'PUT', path: `/api/v1/sdk/devices/${id}/identity`, body, deviceSecret: credentials.deviceSecret };
      }
      case 'tags':
        return { method: 'PUT', path: `/api/v1/sdk/devices/${id}/tags`, body: { tags: op.tags }, deviceSecret: credentials.deviceSecret };
      case 'inapp_event': {
        const body = { type: op.type };
        if (op.buttonId !== null) body.button_id = op.buttonId;
        return {
          method: 'POST',
          path: `/api/v1/sdk/devices/${id}/in-app-messages/${encodeURIComponent(op.message)}/events`,
          body,
          deviceSecret: credentials.deviceSecret,
        };
      }
      default: {
        const body = { subscriber: subscriberId, notification: op.notification, type: op.type };
        if (op.action !== null) body.action = op.action;
        return { method: 'POST', path: '/api/v1/sdk/events', body, deviceSecret: credentials.deviceSecret };
      }
    }
  }

  async settle(op, outcome) {
    if (outcome.kind === 'unauthenticated') {
      if (!op.reauthed && this.token !== null) {
        // Deactivated device or a secret mismatch: register again (same token, same secret),
        // then retry this call once. A second 401 is final.
        op.reauthed = true;
        this.log.warn(`The server answered 401 to a ${op.kind} call; registering again and retrying once.`);
        this.registerRequested = true;
        return;
      }
      this.queue.shift();
      this.log.error(`The server answered 401 to a ${op.kind} call again; giving up on it.`);
      op.reject(new PusheeError('unauthenticated', 'Unauthenticated.', 401));
      return;
    }

    if (outcome.kind === 'ok') {
      this.queue.shift();
      const body = outcome.body !== null && typeof outcome.body === 'object' ? outcome.body : {};
      if (op.kind === 'identity') {
        await this.markIdentitySynced(op);
        op.resolve({
          id: typeof body.id === 'string' ? body.id : this.subscriberId || '',
          externalId: typeof body.external_id === 'string' ? body.external_id : null,
          identityVerified: body.identity_verified === true,
        });
      } else if (op.kind === 'tags') {
        // A value that does not fit the type the project declared for its key is left out, not
        // refused; the server lists the keys. Log the keys only, never the values.
        const rejected = Array.isArray(body.rejected_tags) ? body.rejected_tags.filter((k) => typeof k === 'string') : [];
        if (rejected.length > 0) {
          this.log.warn(`Tags left out because the value does not fit the type the project declared: ${rejected.join(', ')}.`);
        }
        op.resolve(body.tags !== null && typeof body.tags === 'object' ? body.tags : {});
      } else {
        op.resolve();
      }
      return;
    }

    if (outcome.kind === 'fail' && op.kind === 'identity' && outcome.status === 422 && outcome.fields.includes('identity_hash')) {
      // Contract: a 422 on identity_hash means "ask your server for a fresh hash" (secret rotated),
      // not "retry the same request".
      const provider = this.options.identityHashProvider;
      if (!op.hashRefreshed && typeof provider === 'function' && op.externalId !== null) {
        op.hashRefreshed = true;
        const fresh = await this.fetchHash(op.externalId);
        if (fresh !== null && fresh !== op.identityHash) {
          op.identityHash = fresh;
          if (this.externalId === op.externalId) await this.persistIdentity(op.externalId, fresh);
          return; // retried by the loop
        }
      }
      this.log.error('The server rejected the identity hash (422). Your backend must hand out a hash of the CURRENT identity secret.');
    } else if (outcome.kind === 'fail') {
      const fields = outcome.fields.length > 0 ? ` (fields: ${outcome.fields.join(', ')})` : '';
      this.log.error(`The server rejected a ${op.kind} call with ${outcome.status}${fields}; it is not retried.`);
    }
    this.queue.shift();
    if (op.kind === 'identity') await this.markIdentitySynced(op);
    const status = outcome.kind === 'fail' ? outcome.status : 402;
    const fields = outcome.kind === 'fail' ? outcome.fields : [];
    op.reject(new PusheeError('request_failed', `Request failed with ${status}.`, status, fields));
  }

  async markIdentitySynced(op) {
    // Only when no newer login/logout is waiting behind it.
    if (this.queue.some((o) => o.kind === 'identity')) return;
    if (op.externalId !== this.externalId) return;
    try {
      await this.store.set(KEYS.identitySynced, '1');
    } catch (e) {
      // next launch sends it again, which is harmless
    }
  }

  async fetchHash(externalId) {
    const provider = this.options.identityHashProvider;
    if (typeof provider !== 'function') return null;
    try {
      const hash = await provider(externalId);
      return typeof hash === 'string' && /^[0-9a-fA-F]{64}$/.test(hash) ? hash : null;
    } catch (e) {
      this.log.warn('identityHashProvider threw; continuing without a fresh hash.');
      return null;
    }
  }

  call(request) {
    return send(this.fetchFn, this.options.appKey, request);
  }

  scheduleRetry(retryAfterSeconds) {
    const wait = (retryAfterSeconds === null || retryAfterSeconds === undefined ? 0 : retryAfterSeconds) * 1000;
    const delay = wait + backoffDelay(this.attempt, this.random);
    this.attempt += 1;
    this.retryNotBefore = this.now() + wait;
    this.log.debug(`Request failed temporarily; retrying in ${Math.round(delay / 1000)} s.`);
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = null;
      void this.pump();
    }, delay);
  }

  rejectAll(error) {
    const ops = this.queue.splice(0, this.queue.length);
    ops.forEach((op) => op.reject(error));
  }

  failRegistrationIfUnregistered(error) {
    this.registerRequested = false;
    if (this.subscriberId === null) {
      this.registrationError = error;
      void this.pump();
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Registration
  // ---------------------------------------------------------------------------------------------

  /** One registration attempt. Returns false when a retry was scheduled (the loop must stop). */
  async registerOnce() {
    const credentials = this.credentials;
    const device = this.device;
    const token = this.token;
    this.registerRequested = false;
    const body = buildRegistrationBody({ credentials, device, appIdentifier: this.appIdentifier, token, notificationsEnabled: this.enabled });
    const outcome = await this.call({ method: 'POST', path: '/api/v1/sdk/devices', body });

    switch (outcome.kind) {
      case 'retry':
        this.registerRequested = true;
        this.scheduleRetry(outcome.retryAfterSeconds);
        return false;

      case 'ok': {
        this.attempt = 0;
        const parsed = parseRegistrationResponse(outcome.body);
        if (parsed === null) {
          this.log.error('Registration answered without a subscriber id.');
          this.failRegistrationIfUnregistered(new PusheeError('request_failed', 'Unexpected registration response.', outcome.status));
          return true;
        }
        if (parsed.id !== this.subscriberId) {
          this.subscriberId = parsed.id;
          try {
            await this.store.set(KEYS.subscriberId, parsed.id);
          } catch (e) {
            this.log.warn('Could not persist the subscriber id; it is re-learned at the next launch.');
          }
        }
        if (this.blockedUntil !== 0) {
          this.blockedUntil = 0;
          await Promise.resolve()
            .then(() => this.store.delete(KEYS.blockedUntil))
            .catch(() => undefined);
        }
        await this.refreshIdentityIfNeeded(parsed.identity);
        Array.from(this.registeredListeners).forEach((listener) => {
          try {
            listener();
          } catch (e) {
            this.log.error('A registration listener threw an error.');
          }
        });
        return true;
      }

      case 'limit': {
        this.blockedUntil = this.now() + LIMIT_BACKOFF_MS;
        await Promise.resolve()
          .then(() => this.store.set(KEYS.blockedUntil, String(this.blockedUntil)))
          .catch(() => undefined);
        if (!this.limitLogged) {
          this.limitLogged = true;
          this.log.error(
            `Registration refused with 402, code ${outcome.code}: the organization's plan admits no more devices. Not retried for an hour. (Developer message; do not show it to users.)`,
          );
        }
        this.failRegistrationIfUnregistered(new PusheeError('subscriber_limit_reached', "The organization's plan admits no more devices.", 402));
        return true;
      }

      case 'unauthenticated': {
        if (device.platform === 'android' && !this.tokenRecoveryTried) {
          // The server knows this token with another secret. A new secret never helps; a new
          // token does (contract, Recovering from 401). Once per launch.
          this.tokenRecoveryTried = true;
          this.log.warn('Registration answered 401: the server knows this FCM token with another device secret. Requesting a new FCM token.');
          try {
            await this.native.deletePushToken();
            const fresh = await this.native.getPushToken();
            if (fresh !== null && fresh !== '' && fresh !== token) {
              this.token = fresh;
              this.registerRequested = true;
              return true;
            }
          } catch (e) {
            // fall through
          }
        }
        this.log.error(
          device.platform === 'ios'
            ? 'Registration answered 401: the server knows this APNs token with another device secret (the stored secret was lost or the token was registered elsewhere first). iOS cannot force a new APNs token; this device stays unregistered until the OS rotates its token. Deleting the subscriber in the dashboard frees the token.'
            : 'Registration answered 401 and a new FCM token did not help. Check the app key; deleting the subscriber in the dashboard frees the token.',
        );
        this.failRegistrationIfUnregistered(new PusheeError('unauthenticated', 'Unauthenticated.', 401));
        return true;
      }

      default: {
        const fields = outcome.fields.length > 0 ? ` (fields: ${outcome.fields.join(', ')})` : '';
        // 403 is Cordova-specific: the WebView sends an Origin header, and a project with websites
        // (Web Push) refuses origins that are not one of its site origins.
        const hint =
          outcome.status === 404
            ? ' No app with this platform and identifier exists in the project.'
            : outcome.status === 403
              ? " The project has websites, so it refuses the WebView's Origin; use a Pushee project without websites for this app (see the README)."
              : '';
        this.log.error(`Registration failed with ${outcome.status}${fields}; it is not retried.${hint}`);
        this.failRegistrationIfUnregistered(new PusheeError('request_failed', `Registration failed with ${outcome.status}.`, outcome.status, outcome.fields));
        return true;
      }
    }
  }

  /** Registration answered `identity.verified: false`: identify again, once per launch. */
  async refreshIdentityIfNeeded(identity) {
    if (identity.verified || this.identityRefreshDone || this.externalId === null) return;
    if (this.queue.some((op) => op.kind === 'identity')) return; // a login/logout is already on its way
    this.identityRefreshDone = true;
    const usesVerification = typeof this.options.identityHashProvider === 'function' || this.identityHash !== null;
    if (!identity.required && !usesVerification) return;
    const fetched = await this.fetchHash(this.externalId);
    const hash = fetched !== null ? fetched : this.identityHash;
    if (hash === null) {
      this.log.warn(
        'The project requires identity verification but no identity hash is available. Pass identityHashProvider to init() or an identityHash to login().',
      );
      return;
    }
    if (hash !== this.identityHash) await this.persistIdentity(this.externalId, hash);
    this.queue.unshift({
      kind: 'identity',
      externalId: this.externalId,
      identityHash: hash,
      // The hash was just fetched: a 422 is final for this launch ("once per launch, not in a loop").
      hashRefreshed: true,
      resolve: () => undefined,
      reject: () => undefined,
      reauthed: false,
    });
  }
}

function fromKeys(keys) {
  const out = {};
  keys.forEach((k) => {
    out[k] = null;
  });
  return out;
}

function parseLastOpened(raw) {
  if (raw === null || raw === undefined) return null;
  try {
    const v = JSON.parse(raw);
    return v !== null && typeof v === 'object' && typeof v.id === 'string' && v.id !== '' && typeof v.at === 'number' && Number.isFinite(v.at)
      ? { id: v.id, at: v.at }
      : null;
  } catch (e) {
    return null;
  }
}

module.exports = {
  PusheeClient,
  LIMIT_BACKOFF_MS,
  EVENT_TTL_MS,
  MAX_QUEUED_EVENTS,
  CUSTOM_EVENT_TTL_MS,
  MAX_QUEUED_CUSTOM_EVENTS,
  MAX_DEFERRED_CALLS,
};
