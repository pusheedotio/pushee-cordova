'use strict';

/**
 * In-app messages: sessions, fetching, the cache, evaluation and showing (docs/in-app-messages.md,
 * "What the SDK does"). The algorithm follows the Web SDK (public/sdk/pushee-web.js) and the Expo
 * SDK's controller; sessions follow the app's lifecycle (Cordova's `pause` / `resume` document
 * events), like the mobile SDKs: a session starts on the first foreground of the process and again
 * after 30 minutes in the background.
 *
 * Knows nothing about Cordova itself: the HTTP calls (the client's, with its device auth, retry rules,
 * 401 re-registration and 429 handling), the lifecycle, the URL opener and the renderer are injected,
 * so everything runs in unit tests with a fake clock and a DOM stub.
 */

const { PusheeError } = require('./errors');
const { createLogger } = require('./log');
const { decodeInAppList, isSafeInAppUrl, NAME, selectInAppMessage, sessionTimeThresholds, TRIGGER_VALUE_MAX_LENGTH } = require('./inAppModel');
const { renderInAppMessage } = require('./inAppView');

const SESSION_TIMEOUT_MS = 30 * 60000;
/** At most one fetch a minute. */
const FETCH_INTERVAL_MS = 60000;
/** A device that is not registered yet waits this long for its registration before evaluating from cache. */
const REGISTRATION_WAIT_MS = 10000;
/** Per-message state entries kept (most recently shown first). */
const MAX_STATE_ENTRIES = 200;

/** Secure storage keys (the SDK's Keychain / AndroidKeyStore store, like every other SDK value). */
const IAM_KEYS = {
  cache: 'pushee_iam_cache',
  state: 'pushee_iam_state',
};

/** Cordova's lifecycle: `pause` (to the background) and `resume` (back) on `document`. */
function documentLifecycle(doc) {
  const d = doc || (typeof document !== 'undefined' ? document : undefined);
  // JavaScript runs once the app launched; an iOS background launch (silent push) may load the
  // WebView without the app on screen, which the hidden document tells apart.
  let foreground = d === undefined || d.visibilityState !== 'hidden';
  return {
    isForeground: () => foreground,
    subscribe(listener) {
      if (d === undefined || typeof d.addEventListener !== 'function') return { remove: () => undefined };
      const onPause = () => {
        foreground = false;
        listener(false);
      };
      const onResume = () => {
        foreground = true;
        listener(true);
      };
      d.addEventListener('pause', onPause, false);
      d.addEventListener('resume', onResume, false);
      return {
        remove() {
          d.removeEventListener('pause', onPause, false);
          d.removeEventListener('resume', onResume, false);
        },
      };
    },
  };
}

function invalid(message) {
  return new PusheeError('invalid_argument', message);
}

function checkTriggerKey(key) {
  if (typeof key !== 'string' || !NAME.test(key)) throw invalid('Trigger keys are 1 to 64 characters from A-Z, a-z, 0-9, _ . : -');
}

function checkTriggerValue(value) {
  const ok = typeof value === 'number' ? Number.isFinite(value) : typeof value === 'string' ? value.length <= TRIGGER_VALUE_MAX_LENGTH : typeof value === 'boolean';
  if (!ok) throw invalid(`Trigger values are strings of at most ${TRIGGER_VALUE_MAX_LENGTH} characters, finite numbers or booleans.`);
}

async function loadCache(store) {
  const text = await store.get(IAM_KEYS.cache);
  if (text === null || text === undefined) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.messages)) return null;
    return {
      etag: typeof parsed.etag === 'string' ? parsed.etag : null,
      subscriberId: typeof parsed.subscriberId === 'string' ? parsed.subscriberId : null,
      messages: parsed.messages,
    };
  } catch (e) {
    return null;
  }
}

async function loadState(store) {
  const empty = { sessions: 0, messages: {} };
  const text = await store.get(IAM_KEYS.state);
  if (text === null || text === undefined) return empty;
  try {
    const parsed = JSON.parse(text);
    const messages = {};
    const m = parsed !== null && typeof parsed === 'object' && parsed.m !== null && typeof parsed.m === 'object' ? parsed.m : {};
    Object.keys(m).forEach((id) => {
      const entry = m[id];
      if (!Array.isArray(entry) || entry.length !== 3) return;
      const [count, last, session] = entry;
      if (typeof count !== 'number' || typeof session !== 'number' || (last !== null && typeof last !== 'number')) return;
      messages[id] = { count, last, session };
    });
    return { sessions: typeof parsed.s === 'number' ? parsed.s : 0, messages };
  } catch (e) {
    return empty;
  }
}

/** Compactly (`[count, last, session]` per id), keeping the most recently shown entries. */
function serializeState(state) {
  const m = {};
  Object.keys(state.messages)
    .map((id) => [id, state.messages[id]])
    .sort(([, a], [, b]) => (b.last || 0) - (a.last || 0))
    .slice(0, MAX_STATE_ENTRIES)
    .forEach(([id, s]) => {
      m[id] = [s.count, s.last, s.session];
    });
  return JSON.stringify({ s: state.sessions, m });
}

/**
 * deps: {
 *   api: { fetch({ etag, etagSubscriberId, language }), sendEvent(messageId, type, buttonId),
 *          setTag(key, value), requestPermission(), language(), onRegistered(listener) },
 *   store, lifecycle?, openUrl(url), render?, closeLabel?, document?, global?, now?, setTimer?, clearTimer?, logger?
 * }
 */
class InAppController {
  constructor(deps) {
    this.api = deps.api;
    this.store = deps.store;
    this.lifecycle = deps.lifecycle || documentLifecycle(deps.document);
    this.openUrl = deps.openUrl;
    this.render = deps.render || ((message, handlers) => renderInAppMessage(message, handlers, deps.document));
    this.global = deps.global || (typeof window !== 'undefined' ? window : globalThis);
    this.closeLabel = typeof deps.closeLabel === 'string' && deps.closeLabel !== '' ? deps.closeLabel : 'Close';
    this.now = deps.now || Date.now;
    this.setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer || ((h) => clearTimeout(h));
    this.log = deps.logger || createLogger();

    this.messages = [];
    this.rawMessages = [];
    this.etag = null;
    this.cacheSubscriberId = null;
    /** Persisted: the session counter and, per message, { count, last, session }. */
    this.state = { sessions: 0, messages: {} };
    /** Memory only: cleared when the app process ends. */
    this.triggers = {};

    this.startPromise = null;
    this.subscriptions = [];
    this.foreground = false;
    this.sessionStartedAt = null;
    this.backgroundSince = null;
    this.sessionTimers = [];
    /** A `session_time` timer fired while the app was in the background. */
    this.missedTimer = false;
    this.fetchNotBefore = 0;
    this.registrationWait = null;

    this.paused = false;
    /** { message, view, timer } of the message on screen. */
    this.showing = null;
    this.clickListeners = new Set();
    this.dismissListeners = new Set();
    this.deepLinkHandler = null;

    this.persistChain = Promise.resolve();
    this.inFlight = new Set();
  }

  // ---------------------------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------------------------

  /** Loads the cache and the local state, then follows the app's lifecycle. Idempotent. */
  start() {
    if (this.startPromise === null) this.startPromise = this.track(this.setUp());
    return this.startPromise;
  }

  /** Sets a local trigger value (memory only) and evaluates. */
  addTrigger(key, value) {
    checkTriggerKey(key);
    checkTriggerValue(value);
    this.triggers[key] = value;
    this.evaluate(null);
  }

  /** Sets several triggers at once (one evaluation). */
  addTriggers(triggers) {
    if (triggers === null || typeof triggers !== 'object' || Array.isArray(triggers)) throw invalid('addTriggers() needs an object.');
    Object.keys(triggers).forEach((key) => {
      checkTriggerKey(key);
      checkTriggerValue(triggers[key]);
    });
    Object.assign(this.triggers, triggers);
    this.evaluate(null);
  }

  removeTrigger(key) {
    if (!Object.prototype.hasOwnProperty.call(this.triggers, key)) return;
    delete this.triggers[key];
    this.evaluate(null);
  }

  removeTriggers(keys) {
    let changed = false;
    (Array.isArray(keys) ? keys : []).forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(this.triggers, key)) {
        delete this.triggers[key];
        changed = true;
      }
    });
    if (changed) this.evaluate(null);
  }

  clearTriggers() {
    if (Object.keys(this.triggers).length === 0) return;
    this.triggers = {};
    this.evaluate(null);
  }

  getTriggers() {
    return Object.assign({}, this.triggers);
  }

  /** Reports an app event for `event` triggers. Local only: nothing is sent to the server. */
  triggerEvent(name) {
    if (typeof name !== 'string' || !NAME.test(name)) throw invalid('Event names are 1 to 64 characters from A-Z, a-z, 0-9, _ . : -');
    this.evaluate({ type: 'event', name });
  }

  /** While paused nothing new is shown; evaluations are skipped, not queued. A message on screen stays. */
  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
  }

  isPaused() {
    return this.paused;
  }

  /** `listener({ messageId, buttonId, action })` before the SDK performs the action. Returns `{ remove }`. */
  addClickListener(listener) {
    if (typeof listener !== 'function') throw invalid('A listener must be a function.');
    this.clickListeners.add(listener);
    return { remove: () => this.clickListeners.delete(listener) };
  }

  /** `listener({ messageId })` after the ×, a tap outside, the back button or the timer closed a message. */
  addDismissListener(listener) {
    if (typeof listener !== 'function') throw invalid('A listener must be a function.');
    this.dismissListeners.add(listener);
    return { remove: () => this.dismissListeners.delete(listener) };
  }

  /** Handles `deep_link` actions in the app (e.g. with your router); `null` restores the default. */
  setDeepLinkHandler(handler) {
    this.deepLinkHandler = typeof handler === 'function' ? handler : null;
  }

  /** The message on screen, if any (tests, debugging). */
  current() {
    return this.showing === null ? null : this.showing.message;
  }

  /** Resolves when the work started so far (loading, fetching, persisting) has finished. */
  async idle() {
    while (this.inFlight.size > 0) await Promise.all(Array.from(this.inFlight));
    await this.persistChain;
  }

  /** Stops following the lifecycle and clears timers (tests). */
  destroy() {
    this.subscriptions.forEach((s) => s.remove());
    this.subscriptions = [];
    this.clearSessionTimers();
    if (this.registrationWait !== null) this.clearTimer(this.registrationWait);
    this.registrationWait = null;
    this.close();
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle and sessions
  // ---------------------------------------------------------------------------------------------

  async setUp() {
    try {
      this.state = await loadState(this.store);
      const cache = await loadCache(this.store);
      if (cache !== null) {
        const decoded = decodeInAppList(cache.messages);
        this.messages = decoded.messages;
        this.rawMessages = decoded.raw;
        this.etag = cache.etag;
        this.cacheSubscriberId = cache.subscriberId;
      }
    } catch (e) {
      this.log.warn('Could not read the cached in-app messages.');
    }
    this.subscriptions.push(
      this.lifecycle.subscribe((foreground) => this.onLifecycle(foreground)),
      this.api.onRegistered(() => this.onRegistered()),
    );
    if (this.lifecycle.isForeground()) this.onLifecycle(true);
  }

  onLifecycle(foreground) {
    if (!foreground) {
      if (this.foreground) {
        this.foreground = false;
        this.backgroundSince = this.now();
      }
      return;
    }
    if (this.foreground) return;
    this.foreground = true;
    const isNewSession = this.sessionStartedAt === null || (this.backgroundSince !== null && this.now() - this.backgroundSince >= SESSION_TIMEOUT_MS);
    this.backgroundSince = null;
    if (isNewSession) {
      void this.track(this.startSession());
    } else if (this.missedTimer) {
      this.missedTimer = false;
      this.evaluate(null);
    }
  }

  async startSession() {
    this.state.sessions += 1;
    const session = this.state.sessions;
    this.sessionStartedAt = this.now();
    this.missedTimer = false;
    this.persistState();
    this.scheduleSessionTimers();
    this.log.debug(`In-app messages: session ${session} started.`);

    const result = await this.refresh();
    if (this.state.sessions !== session) return; // a newer session took over meanwhile
    if (result === 'not_registered') {
      // A fresh install registers right now: wait a little for it instead of evaluating an empty cache.
      if (this.registrationWait !== null) this.clearTimer(this.registrationWait);
      this.registrationWait = this.setTimer(() => {
        this.registrationWait = null;
        if (this.state.sessions === session) this.evaluate({ type: 'session_start' });
      }, REGISTRATION_WAIT_MS);
      return;
    }
    this.evaluate({ type: 'session_start' });
  }

  onRegistered() {
    if (this.registrationWait === null) return;
    this.clearTimer(this.registrationWait);
    this.registrationWait = null;
    const session = this.state.sessions;
    void this.track(
      this.refresh().then(() => {
        if (this.state.sessions === session) this.evaluate({ type: 'session_start' });
      }),
    );
  }

  scheduleSessionTimers() {
    this.clearSessionTimers();
    const started = this.sessionStartedAt;
    if (started === null) return;
    sessionTimeThresholds(this.messages).forEach((threshold) => {
      const remaining = started + threshold - this.now();
      if (remaining <= 0) return; // already holds at every evaluation from now on
      this.sessionTimers.push(this.setTimer(() => this.onSessionTimer(), remaining));
    });
  }

  clearSessionTimers() {
    this.sessionTimers.forEach((t) => this.clearTimer(t));
    this.sessionTimers = [];
  }

  onSessionTimer() {
    if (!this.foreground) {
      this.missedTimer = true;
      return;
    }
    this.evaluate(null);
  }

  // ---------------------------------------------------------------------------------------------
  // Fetch and cache
  // ---------------------------------------------------------------------------------------------

  /** Resolves with 'done' (the list is current or the cache is used) or 'not_registered'. */
  async refresh() {
    const now = this.now();
    if (now < this.fetchNotBefore) return 'done'; // fetched less than a minute ago, or Retry-After runs
    this.fetchNotBefore = now + FETCH_INTERVAL_MS;
    let outcome;
    try {
      outcome = await this.api.fetch({ etag: this.etag, etagSubscriberId: this.cacheSubscriberId, language: this.api.language() });
    } catch (e) {
      outcome = { kind: 'unavailable', retryAfterSeconds: null };
    }
    switch (outcome.kind) {
      case 'ok': {
        const body = outcome.body;
        if (body === null || typeof body !== 'object' || !Array.isArray(body.messages)) {
          this.log.warn('The in-app messages answer had no message list; keeping the cached one.');
          return 'done';
        }
        const decoded = decodeInAppList(body.messages);
        this.messages = decoded.messages;
        this.rawMessages = decoded.raw;
        this.etag = outcome.etag;
        this.cacheSubscriberId = outcome.subscriberId;
        this.scheduleSessionTimers();
        const text = JSON.stringify({ etag: this.etag, subscriberId: this.cacheSubscriberId, messages: this.rawMessages });
        this.persist(() => this.store.set(IAM_KEYS.cache, text), 'Could not store the in-app messages cache.');
        return 'done';
      }
      case 'not_modified':
        return 'done';
      default:
        if (outcome.notRegistered === true) {
          this.fetchNotBefore = 0; // nothing was sent
          return 'not_registered';
        }
        if (outcome.retryAfterSeconds !== null && outcome.retryAfterSeconds !== undefined) {
          this.fetchNotBefore = Math.max(this.fetchNotBefore, now + outcome.retryAfterSeconds * 1000);
        }
        this.log.debug('In-app messages could not be fetched; using the cached list.');
        return 'done';
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Evaluation and showing
  // ---------------------------------------------------------------------------------------------

  evaluate(moment) {
    if (this.sessionStartedAt === null || !this.foreground || this.paused || this.showing !== null) return;
    const message = selectInAppMessage(this.messages, {
      now: this.now(),
      moment,
      triggers: this.triggers,
      sessionStartedAt: this.sessionStartedAt,
      session: this.state.sessions,
      local: this.state.messages,
    });
    if (message !== null) this.show(message);
  }

  show(message) {
    const shown = { message, view: null, timer: null };
    this.showing = shown;
    try {
      shown.view = this.render(message, {
        language: this.api.language(),
        closeLabel: this.closeLabel,
        onButton: (buttonId) => this.handleButton(shown, buttonId),
        onDismiss: () => this.handleDismiss(shown),
      });
    } catch (e) {
      // No DOM to render into (yet): not shown, not counted.
      this.log.error('An in-app message could not be rendered.');
      this.showing = null;
      return;
    }
    const previous = this.state.messages[message.id];
    this.state.messages[message.id] = { count: (previous ? previous.count : 0) + 1, last: this.now(), session: this.state.sessions };
    this.persistState();
    this.api.sendEvent(message.id, 'impression', null);

    const seconds = message.content.dismissAfterSeconds;
    if (seconds !== null && (message.content.layout === 'banner_top' || message.content.layout === 'banner_bottom')) {
      shown.timer = this.setTimer(() => {
        shown.timer = null;
        this.handleDismiss(shown);
      }, seconds * 1000);
    }
    this.log.debug(`In-app messages: showing ${message.id}.`);
  }

  /** A button: report `click`, call the listeners, close (no extra `dismiss`), then act. */
  handleButton(shown, buttonId) {
    if (this.showing !== shown) return; // already closed
    const button = shown.message.content.buttons.find((b) => b.id === buttonId);
    if (button === undefined) return;
    this.api.sendEvent(shown.message.id, 'click', buttonId);
    this.notify(this.clickListeners, { messageId: shown.message.id, buttonId, action: button.action });
    // Closing first lets a `track_event` action show the next message.
    this.close();
    this.perform(button.action);
  }

  handleDismiss(shown) {
    if (this.showing !== shown) return;
    this.api.sendEvent(shown.message.id, 'dismiss', null);
    this.close();
    this.notify(this.dismissListeners, { messageId: shown.message.id });
  }

  notify(listeners, event) {
    Array.from(listeners).forEach((listener) => {
      try {
        listener(event);
      } catch (e) {
        this.log.error('An in-app message listener threw an error.');
      }
    });
  }

  perform(action) {
    const failed = (what) => () => this.log.warn(`In-app message action ${what} failed.`);
    switch (action.type) {
      case 'open_url':
        // Outside the app (the system browser), and only http(s) (the decoder refuses the rest).
        if (isSafeInAppUrl(action.url)) void Promise.resolve().then(() => this.openUrl(action.url)).catch(failed('open_url'));
        return;
      case 'deep_link':
        this.openDeepLink(action.url);
        return;
      case 'request_push_permission':
        void Promise.resolve().then(() => this.api.requestPermission()).catch(failed('request_push_permission'));
        return;
      case 'set_tag':
        void Promise.resolve().then(() => this.api.setTag(action.key, action.value)).catch(failed('set_tag'));
        return;
      case 'track_event':
        this.evaluate({ type: 'event', name: action.name });
        return;
      default:
        return; // dismiss: closing was all
    }
  }

  /**
   * `deep_link`: the handler from setDeepLinkHandler(); else the app's own URL handler
   * (`window.handleOpenURL`, the Cordova custom URL scheme convention); else, for an http(s) URL,
   * the OS (the app's universal / app links, or the browser). Other schemes without a handler are
   * not opened.
   */
  openDeepLink(url) {
    const own = this.deepLinkHandler !== null ? this.deepLinkHandler : typeof this.global.handleOpenURL === 'function' ? this.global.handleOpenURL : null;
    if (own !== null) {
      try {
        own(url);
      } catch (e) {
        this.log.warn('In-app message action deep_link failed (the handler threw).');
      }
      return;
    }
    if (isSafeInAppUrl(url)) {
      void Promise.resolve()
        .then(() => this.openUrl(url))
        .catch(() => this.log.warn('In-app message action deep_link failed.'));
      return;
    }
    this.log.warn('An in-app message deep link with a custom scheme needs Pushee.inAppMessages.setDeepLinkHandler() (or window.handleOpenURL); it was not opened.');
  }

  close() {
    const shown = this.showing;
    if (shown === null) return;
    this.showing = null;
    if (shown.timer !== null) this.clearTimer(shown.timer);
    shown.timer = null;
    try {
      if (shown.view !== null && typeof shown.view.close === 'function') shown.view.close();
    } catch (e) {
      this.log.error('Closing an in-app message failed.');
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Persistence
  // ---------------------------------------------------------------------------------------------

  persistState() {
    const text = serializeState(this.state);
    this.persist(() => this.store.set(IAM_KEYS.state, text), 'Could not store the in-app message state.');
  }

  /** Writes run one after another, in order. */
  persist(write, warning) {
    this.persistChain = this.persistChain.then(write).catch(() => this.log.warn(warning));
  }

  track(promise) {
    this.inFlight.add(promise);
    const done = () => this.inFlight.delete(promise);
    promise.then(done, done);
    return promise;
  }
}

module.exports = {
  SESSION_TIMEOUT_MS,
  FETCH_INTERVAL_MS,
  REGISTRATION_WAIT_MS,
  MAX_STATE_ENTRIES,
  IAM_KEYS,
  InAppController,
  documentLifecycle,
  loadState,
  serializeState,
};
