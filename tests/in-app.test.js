'use strict';

/**
 * In-app messages (Pushee.inAppMessages): the pure evaluation (triggers, frequency, schedule,
 * priority, language), the decoder's URL and image rules, and the whole flow (session on start and
 * on `resume`, ETag / 304 cache, rendering into a DOM stub, events through the client's queue,
 * actions) against the scripted server of the other tests. The list is the contract's example.
 */

const { describe, it, expect } = require('./support/expect');
const { find, loadContractExamples } = require('./support/contract');
const { rig } = require('./support/harness');
const { createLogger } = require('../www/log');
const {
  conditionHolds,
  decodeInAppList,
  decodeInAppMessage,
  frequencyAllows,
  inAppTexts,
  isAcceptableDeepLink,
  isSafeInAppUrl,
  selectInAppMessage,
} = require('../www/inAppModel');
const { FETCH_INTERVAL_MS, IAM_KEYS, InAppController, REGISTRATION_WAIT_MS, SESSION_TIMEOUT_MS, documentLifecycle } = require('../www/inAppMessages');

const contract = loadContractExamples();
const MESSAGE_ID = '01jd5k1m0n2p3q4r5s6t7v8w9x';
/** The 200 example of GET .../in-app-messages in docs/sdk-contract.md (via the shared fixture). */
const LIST = JSON.parse(JSON.stringify(find(contract, 'GET', '/api/v1/sdk/devices/{{subscriber_id}}/in-app-messages', 200).response).replace(/\{\{in_app_message_id\}\}/g, MESSAGE_ID));
const contractMessage = () => JSON.parse(JSON.stringify(LIST.messages[0]));

/** A message as the server sends it; `over` replaces top-level fields, `content` content fields. */
function wire(id, over, content) {
  const m = contractMessage();
  m.id = id;
  m.triggers = [{ type: 'session_start' }];
  m.frequency = { type: 'every_session', hours: null, max_times: null };
  Object.assign(m, over || {});
  Object.assign(m.content, content || {});
  return m;
}

// ----- DOM stand-in ----------------------------------------------------------------------------

/** A minimal DOM. Setting innerHTML fails the test: message texts must go in with textContent. */
class FakeNode {
  constructor(doc, tag) {
    this.doc = doc;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.text = '';
    this.props = {};
    this.style = { setProperty: (k, v) => (this.props[k] = v) };
  }
  set innerHTML(_) {
    throw new Error('innerHTML must not be used');
  }
  get innerHTML() {
    throw new Error('innerHTML must not be used');
  }
  insertAdjacentHTML() {
    throw new Error('insertAdjacentHTML must not be used');
  }
  get textContent() {
    return this.text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(value) {
    this.children = [];
    this.text = String(value);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return this.attributes[name] === undefined ? null : this.attributes[name];
  }
  appendChild(node) {
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  removeChild(node) {
    this.children.splice(this.children.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  attachShadow() {
    this.shadow = new FakeNode(this.doc, '#shadow');
    this.shadow.adoptedStyleSheets = [];
    return this.shadow;
  }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  click() {
    (this.listeners.click || []).forEach((fn) => fn({ target: this }));
  }
  focus() {
    this.doc.activeElement = this;
  }
  findAll(predicate) {
    const out = [];
    const walk = (n) => {
      if (predicate(n)) out.push(n);
      (n.shadow ? n.children.concat([n.shadow]) : n.children).forEach(walk);
    };
    walk(this);
    return out;
  }
  byClass(cls) {
    return this.findAll((n) => n.className.split(/\s+/).includes(cls));
  }
}

class FakeDocument {
  constructor() {
    this.listeners = {};
    this.activeElement = null;
    this.visibilityState = 'visible';
    this.body = new FakeNode(this, 'body');
  }
  createElement(tag) {
    return new FakeNode(this, tag);
  }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }
  fire(type, event) {
    (this.listeners[type] || []).slice().forEach((fn) => fn(event || {}));
  }
  key(k, extra) {
    this.fire('keydown', Object.assign({ key: k, preventDefault() {} }, extra || {}));
  }
  /** The message hosts currently in the page. */
  hosts() {
    return this.body.children.filter((n) => n.getAttribute('data-pushee-in-app') !== null);
  }
}

// ----- rig -------------------------------------------------------------------------------------

/**
 * The client of the other tests (FakeNative, scripted server, memory store, fake clock) plus an
 * InAppController wired the way www/pushee.js wires it, rendering into a FakeDocument and following
 * the document's `pause` / `resume`.
 */
function iamRig(options) {
  const o = options || {};
  const r = rig(o.platform || 'ios', o.shared);
  const doc = o.doc || new FakeDocument();
  const global = o.global || {};
  const server = r.server;
  server.list = { etag: '"v1"', body: LIST };
  if (!server.inAppPatched) {
    server.inAppPatched = true;
    const original = server.fallback;
    server.fallback = (req) => {
      if (/\/in-app-messages(\?|$)/.test(req.path)) {
        if (server.list.etag !== null && req.headers['If-None-Match'] === server.list.etag) return { status: 304, headers: { ETag: server.list.etag } };
        return { status: 200, body: server.list.body, headers: server.list.etag === null ? {} : { ETag: server.list.etag } };
      }
      if (/\/in-app-messages\/[^/]+\/events$/.test(req.path)) return { status: 204 };
      return original(req);
    };
  }
  const logs = [];
  const controller = new InAppController({
    api: {
      fetch: (request) => r.client.fetchInAppMessages(request),
      sendEvent: (messageId, type, buttonId) => r.client.trackInAppEvent(messageId, type, buttonId),
      setTag: (key, value) => r.client.setTags({ [key]: value }),
      requestPermission: () => r.client.requestPermission(),
      language: () => r.client.getLanguage(),
      onRegistered: (listener) => r.client.addRegisteredListener(listener),
    },
    store: r.store,
    document: doc,
    global,
    openUrl: (url) => r.native.openUrl(url),
    closeLabel: o.closeLabel,
    now: r.clock.now,
    setTimer: r.clock.setTimer,
    clearTimer: r.clock.clearTimer,
    logger: createLogger('debug', (level, message) => logs.push({ level, message })),
  });
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await r.settle();
      await controller.idle();
    }
  };
  return Object.assign(r, {
    doc,
    global,
    controller,
    iamLogs: logs,
    settleAll: settle,
    async start(initOptions) {
      if (o.beforeStart) o.beforeStart(controller);
      await r.init(initOptions);
      await controller.start();
      await settle();
    },
    fetches: () => server.of(/\/in-app-messages(\?|$)/),
    events: () => server.of(/\/in-app-messages\/[^/]+\/events$/).map((q) => Object.assign({ message: q.path.split('/')[7] }, q.body)),
    shadow: () => {
      const hosts = doc.hosts();
      return hosts.length === 0 ? null : hosts[0].shadow;
    },
  });
}

const levelFive = (c) => c.addTrigger('level', 5);

// ----- evaluation ------------------------------------------------------------------------------

describe('in-app trigger conditions', () => {
  const ctx = (triggers, moment) => ({ now: 0, moment: moment === undefined ? null : moment, triggers, sessionStartedAt: 0, session: 1, local: {} });
  const trig = (op, value) => ({ type: 'trigger', key: 'level', op, value: value === undefined ? null : value });

  it('compares eq / neq as strings, numbers in their shortest form', () => {
    expect(conditionHolds(trig('eq', '7'), ctx({ level: 7 }))).toBe(true);
    expect(conditionHolds(trig('eq', 7), ctx({ level: '7' }))).toBe(true);
    expect(conditionHolds(trig('eq', 7), ctx({ level: 7.0 }))).toBe(true);
    expect(conditionHolds(trig('eq', 'true'), ctx({ level: true }))).toBe(true);
    expect(conditionHolds(trig('eq', 7), ctx({}))).toBe(false);
    expect(conditionHolds(trig('neq', 7), ctx({}))).toBe(true);
    expect(conditionHolds(trig('neq', 7), ctx({ level: 8 }))).toBe(true);
    expect(conditionHolds(trig('neq', 7), ctx({ level: '7' }))).toBe(false);
  });

  it('compares gt / lt numerically and never matches a non-number', () => {
    expect(conditionHolds(trig('gt', 4), ctx({ level: 5 }))).toBe(true);
    expect(conditionHolds(trig('gt', 4), ctx({ level: '5.5' }))).toBe(true);
    expect(conditionHolds(trig('gt', 4), ctx({ level: 4 }))).toBe(false);
    expect(conditionHolds(trig('lt', 4), ctx({ level: 3 }))).toBe(true);
    expect(conditionHolds(trig('gt', 4), ctx({ level: 'five' }))).toBe(false);
    expect(conditionHolds(trig('gt', 4), ctx({ level: true }))).toBe(false);
    expect(conditionHolds(trig('lt', 4), ctx({}))).toBe(false);
  });

  it('exists, moments and session time', () => {
    expect(conditionHolds(trig('exists'), ctx({ level: 0 }))).toBe(true);
    expect(conditionHolds(trig('exists'), ctx({}))).toBe(false);
    expect(conditionHolds({ type: 'session_start' }, ctx({}, { type: 'session_start' }))).toBe(true);
    expect(conditionHolds({ type: 'session_start' }, ctx({}, null))).toBe(false);
    expect(conditionHolds({ type: 'event', name: 'checkout_done' }, ctx({}, { type: 'event', name: 'checkout_done' }))).toBe(true);
    expect(conditionHolds({ type: 'event', name: 'checkout_done' }, ctx({}, { type: 'event', name: 'Checkout_done' }))).toBe(false);
    const timed = { now: 29999, moment: null, triggers: {}, sessionStartedAt: 0 };
    expect(conditionHolds({ type: 'session_time', seconds: 30 }, timed)).toBe(false);
    expect(conditionHolds({ type: 'session_time', seconds: 30 }, Object.assign({}, timed, { now: 30000 }))).toBe(true);
  });
});

describe('in-app frequency, schedule and priority', () => {
  const message = (frequency, state) => decodeInAppMessage(wire('m1', { frequency, state: state || { shown_count: 0, last_shown_at: null } }));
  const HOUR = 3600000;

  it('once: never again after a local or a server impression', () => {
    const m = message({ type: 'once', hours: null, max_times: null });
    expect(frequencyAllows(m, undefined, 1, 0)).toBe(true);
    expect(frequencyAllows(m, { count: 1, last: 0, session: 1 }, 2, 0)).toBe(false);
    const seen = message({ type: 'once', hours: null, max_times: null }, { shown_count: 1, last_shown_at: '2026-01-01T00:00:00Z' });
    expect(frequencyAllows(seen, undefined, 1, 0)).toBe(false);
  });

  it('every_session: once per session, capped by max_times (the larger of local and server count)', () => {
    const m = message({ type: 'every_session', hours: null, max_times: 3 });
    expect(frequencyAllows(m, { count: 1, last: 0, session: 4 }, 4, 0)).toBe(false);
    expect(frequencyAllows(m, { count: 1, last: 0, session: 4 }, 5, 0)).toBe(true);
    expect(frequencyAllows(m, { count: 3, last: 0, session: 4 }, 5, 0)).toBe(false);
    const server = message({ type: 'every_session', hours: null, max_times: 3 }, { shown_count: 3, last_shown_at: null });
    expect(frequencyAllows(server, { count: 1, last: 0, session: 1 }, 5, 0)).toBe(false);
  });

  it('interval: the later of the local and the server last-shown time counts', () => {
    const now = Date.parse('2026-06-02T12:00:00Z');
    const m = message({ type: 'interval', hours: 24, max_times: null }, { shown_count: 1, last_shown_at: '2026-06-02T00:00:00Z' });
    expect(frequencyAllows(m, undefined, 1, now)).toBe(false);
    expect(frequencyAllows(m, undefined, 1, now + 12 * HOUR)).toBe(true);
    expect(frequencyAllows(m, { count: 1, last: now, session: 1 }, 2, now + 12 * HOUR)).toBe(false);
  });

  it('respects starts_at / ends_at and picks the highest priority, ties to the smallest id', () => {
    const now = Date.parse('2026-06-02T12:00:00Z');
    const { messages } = decodeInAppList([
      wire('20', { priority: 5 }),
      wire('3', { priority: 5 }),
      wire('b', { priority: 9, ends_at: '2026-06-02T11:00:00Z' }),
      wire('c', { priority: 9, starts_at: '2026-06-03T00:00:00Z' }),
      wire('d', { priority: 1 }),
    ]);
    const ctx = { now, moment: { type: 'session_start' }, triggers: {}, sessionStartedAt: now, session: 1, local: {} };
    expect(selectInAppMessage(messages, ctx).id).toBe('3');
    expect(selectInAppMessage(messages, Object.assign({}, ctx, { moment: null }))).toBeNull();
  });
});

describe('in-app texts and decoding', () => {
  it('falls back de-AT -> de-at -> de -> defaults, field by field', () => {
    const m = decodeInAppMessage(
      wire('m1', {}, {
        title: 'Go Pro',
        body: 'Unlimited projects.',
        localized: { 'de-AT': { title: 'Servus Pro' }, de: { title: 'Jetzt Pro', body: 'Unbegrenzt.', buttons: { later: 'Später' } } },
      }),
    );
    expect(inAppTexts(m.content, 'de-AT')).toEqual({ title: 'Servus Pro', body: 'Unbegrenzt.', buttons: { upgrade: 'Upgrade', later: 'Später' } });
    expect(inAppTexts(m.content, 'de-DE').title).toBe('Jetzt Pro');
    expect(inAppTexts(m.content, 'fr').title).toBe('Go Pro');
    expect(inAppTexts(m.content, null).body).toBe('Unlimited projects.');
  });

  it('skips messages it cannot show and keeps the rest of the list', () => {
    const { messages } = decodeInAppList([
      wire('layout', {}, { layout: 'carousel' }),
      wire('trigger', { triggers: [{ type: 'geofence' }] }),
      wire('action', {}, { buttons: [{ id: 'x', label: 'X', action: { type: 'share' } }] }),
      wire('js', {}, { buttons: [{ id: 'x', label: 'X', action: { type: 'open_url', url: 'javascript:alert(1)' } }] }),
      wire('custom-open', {}, { buttons: [{ id: 'x', label: 'X', action: { type: 'open_url', url: 'myapp://x' } }] }),
      wire('data-link', {}, { buttons: [{ id: 'x', label: 'X', action: { type: 'deep_link', url: 'data:text/html,hi' } }] }),
      wire('empty', {}, { title: null, body: null, image_url: 'http://cdn.example.com/a.png' }),
      wire('ok'),
      wire('ok'),
      'garbage',
    ]);
    expect(messages.map((m) => m.id)).toEqual(['ok']);
  });

  it('loads images only from https and colors only as #RRGGBB(AA)', () => {
    const plain = decodeInAppMessage(wire('m1', {}, { image_url: 'http://cdn.example.com/a.png', colors: { background: 'red;position:fixed', text: '#123456', button_background: '#12345678', button_text: 'url(x)', overlay: null } }));
    expect(plain.content.imageUrl).toBeNull();
    expect(plain.content.colors).toEqual({ background: '#FFFFFF', text: '#123456', buttonBackground: '#12345678', buttonText: '#FFFFFF', overlay: '#00000080' });
  });

  it('opens only http(s) itself and accepts deep links without code or file schemes', () => {
    expect(isSafeInAppUrl('https://example.com')).toBe(true);
    expect(isSafeInAppUrl(' HTTP://example.com')).toBe(true);
    expect(isSafeInAppUrl('myapp://upgrade')).toBe(false);
    expect(isSafeInAppUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeInAppUrl('/relative')).toBe(false);
    expect(isAcceptableDeepLink('myapp://upgrade')).toBe(true);
    ['javascript:x', 'JavaScript:x', 'data:x', 'file:///etc/hosts', 'vbscript:x', 'blob:x', 'nope'].forEach((u) => expect(isAcceptableDeepLink(u)).toBe(false));
  });
});

// ----- flow ------------------------------------------------------------------------------------

describe('in-app messages: session start, fetch and showing', () => {
  it('styles the message with an adopted stylesheet, which a strict style-src CSP allows', async () => {
    globalThis.CSSStyleSheet = class {
      replaceSync(text) {
        this.text = text;
      }
    };
    try {
      const r = iamRig({ beforeStart: levelFive });
      await r.start();
      const shadow = r.shadow();
      expect(shadow.adoptedStyleSheets).toHaveLength(1);
      expect(shadow.adoptedStyleSheets[0].text).toContain('.layer');
      expect(shadow.findAll((n) => n.tagName === 'STYLE')).toHaveLength(0);
    } finally {
      delete globalThis.CSSStyleSheet;
    }
  });

  it('falls back to a <style> element where the WebView has no constructable stylesheets', async () => {
    const r = iamRig({ beforeStart: levelFive });
    await r.start();
    expect(r.shadow().adoptedStyleSheets).toHaveLength(0);
    expect(r.shadow().findAll((n) => n.tagName === 'STYLE')).toHaveLength(1);
  });

  it('fetches with the device language at session start and shows the contract message', async () => {
    const r = iamRig({ beforeStart: levelFive });
    await r.start();
    const fetches = r.fetches();
    expect(fetches).toHaveLength(1);
    expect(fetches[0].path).toBe(`/api/v1/sdk/devices/${r.server.subscriberId}/in-app-messages?language=de-DE`);
    expect(fetches[0].headers['X-Pushee-Device-Secret']).toBe(r.store.items.get('pushee_device_secret'));
    expect(fetches[0].headers['If-None-Match']).toBeUndefined();
    expect(r.controller.current().id).toBe(MESSAGE_ID);
    const shadow = r.shadow();
    expect(shadow.byClass('title')[0].textContent).toBe('Jetzt Pro');
    expect(shadow.byClass('btn').map((b) => b.textContent)).toEqual(['Upgrade', 'Später']);
    expect(shadow.byClass('box')[0].getAttribute('aria-modal')).toBe('true');
    expect(r.events()).toEqual([{ message: MESSAGE_ID, type: 'impression' }]);
    expect(JSON.parse(r.store.items.get(IAM_KEYS.state))).toEqual({ s: 1, m: { [MESSAGE_ID]: [1, r.clock.t, 1] } });
  });

  it('shows nothing when the triggers do not hold, then shows once addTrigger makes them true', async () => {
    const r = iamRig();
    await r.start();
    expect(r.controller.current()).toBeNull();
    r.controller.addTrigger('level', 5);
    await r.settleAll();
    // session_start is a moment: it only held during the session-start evaluation.
    expect(r.controller.current()).toBeNull();
    r.server.list = { etag: '"v2"', body: { messages: [wire('state-only', { triggers: [{ type: 'trigger', key: 'level', op: 'gt', value: 4 }] })] } };
    r.controller.removeTrigger('level');
    r.controller.pause();
    r.doc.fire('pause');
    r.clock.advance(SESSION_TIMEOUT_MS);
    r.doc.fire('resume');
    await r.settleAll();
    expect(r.controller.current()).toBeNull();
    r.controller.resume();
    r.controller.addTriggers({ level: 6, plan: 'free' });
    await r.settleAll();
    expect(r.controller.current().id).toBe('state-only');
    expect(r.controller.getTriggers()).toEqual({ level: 6, plan: 'free' });
  });

  it('sends If-None-Match of the cached list; a 304 keeps it, and the cache survives a restart', async () => {
    const r = iamRig({ beforeStart: levelFive });
    await r.start();
    expect(JSON.parse(r.store.items.get(IAM_KEYS.cache)).etag).toBe('"v1"');
    r.shadow().byClass('close')[0].click();
    r.doc.fire('pause');
    r.clock.advance(SESSION_TIMEOUT_MS);
    r.doc.fire('resume');
    await r.settleAll();
    const second = r.fetches()[1];
    expect(second.headers['If-None-Match']).toBe('"v1"');
    // 304: the cached list stays. Its message is `interval` 24 h, so the new session shows nothing.
    expect(r.controller.messages.map((m) => m.id)).toEqual([MESSAGE_ID]);
    expect(r.controller.current()).toBeNull();

    // A restart with the network down shows the cached list.
    const next = iamRig({ shared: { store: r.store, server: r.server, clock: r.clock }, beforeStart: levelFive });
    r.server.list = { etag: '"v3"', body: { messages: [wire('fresh')] } };
    r.server.once(/\/in-app-messages\?/, 'network-error');
    r.clock.advance(25 * 3600000);
    await next.start();
    expect(next.controller.current().id).toBe(MESSAGE_ID);
    expect(r.server.of(/\/in-app-messages\?/).pop().headers['If-None-Match']).toBe('"v1"');
  });

  it('does not send the cached ETag of another subscriber', async () => {
    const r = iamRig();
    r.store.items.set(IAM_KEYS.cache, JSON.stringify({ etag: '"old"', subscriberId: 'someone-else', messages: [] }));
    await r.start();
    expect(r.fetches()[0].headers['If-None-Match']).toBeUndefined();
  });

  it('registers again after a 401 and retries the fetch once', async () => {
    const r = iamRig({ beforeStart: levelFive });
    r.server.once(/\/in-app-messages\?/, { status: 401, body: contract.examples.unauthenticated });
    await r.start();
    expect(r.fetches()).toHaveLength(2);
    expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(2);
    expect(r.controller.current().id).toBe(MESSAGE_ID);
  });

  it('waits Retry-After after a 429 and fetches at most once a minute', async () => {
    const r = iamRig();
    r.server.once(/\/in-app-messages\?/, { status: 429, body: contract.examples['rate-limited'], headers: { 'Retry-After': '300' } });
    await r.start();
    expect(r.fetches()).toHaveLength(1);
    const resumeNewSession = async (ms) => {
      r.doc.fire('pause');
      r.clock.advance(ms);
      r.doc.fire('resume');
      await r.settleAll();
    };
    expect(r.controller.fetchNotBefore).toBe(r.clock.t + 300000);
    r.clock.advance(299000);
    await r.controller.refresh();
    expect(r.fetches()).toHaveLength(1);
    await resumeNewSession(SESSION_TIMEOUT_MS);
    expect(r.fetches()).toHaveLength(2);
    // At most once a minute, whatever asks.
    await r.controller.refresh();
    r.clock.advance(FETCH_INTERVAL_MS - 1);
    await r.controller.refresh();
    expect(r.fetches()).toHaveLength(2);
    r.clock.advance(1);
    await r.controller.refresh();
    expect(r.fetches()).toHaveLength(3);
  });

  it('waits for the first registration before the session-start evaluation', async () => {
    const r = iamRig({ beforeStart: levelFive });
    r.server.once('/api/v1/sdk/devices', 'network-error');
    await r.start();
    expect(r.fetches()).toHaveLength(0);
    expect(r.clock.timers.some((t) => t.ms === REGISTRATION_WAIT_MS)).toBe(true);
    r.clock.fireNext(); // the client's registration retry
    await r.settleAll();
    expect(r.fetches()).toHaveLength(1);
    expect(r.controller.current().id).toBe(MESSAGE_ID);
  });

  it('fetches nothing and reports nothing without privacy consent', async () => {
    const r = iamRig({ beforeStart: levelFive });
    await r.start({ consentRequired: true });
    expect(r.fetches()).toHaveLength(0);
    expect(r.server.requests).toHaveLength(0);
  });
});

describe('in-app messages: sessions follow pause / resume', () => {
  it('continues the session after a short pause and starts a new one after 30 minutes', async () => {
    const r = iamRig();
    r.server.list = { etag: '"s"', body: { messages: [wire('every')] } };
    await r.start();
    expect(r.controller.current().id).toBe('every');
    r.shadow().byClass('close')[0].click();
    r.doc.fire('pause');
    r.clock.advance(SESSION_TIMEOUT_MS - 1);
    r.doc.fire('resume');
    await r.settleAll();
    expect(r.controller.state.sessions).toBe(1);
    expect(r.controller.current()).toBeNull();
    expect(r.fetches()).toHaveLength(1);

    r.doc.fire('pause');
    r.clock.advance(SESSION_TIMEOUT_MS);
    r.doc.fire('resume');
    await r.settleAll();
    expect(r.controller.state.sessions).toBe(2);
    expect(r.fetches()).toHaveLength(2);
    expect(r.controller.current().id).toBe('every');
    expect(r.events().map((e) => e.type)).toEqual(['impression', 'dismiss', 'impression']);
  });

  it('evaluates a session_time threshold that passed in the background on resume', async () => {
    const r = iamRig();
    r.server.list = { etag: '"t"', body: { messages: [wire('timed', { triggers: [{ type: 'session_time', seconds: 30 }] })] } };
    await r.start();
    expect(r.controller.current()).toBeNull();
    r.doc.fire('pause');
    r.clock.advance(31000);
    await r.settleAll();
    expect(r.controller.current()).toBeNull();
    r.doc.fire('resume');
    await r.settleAll();
    expect(r.controller.current().id).toBe('timed');
  });

  it('starts no session while the WebView loads hidden (background launch) until resume', async () => {
    const doc = new FakeDocument();
    doc.visibilityState = 'hidden';
    const r = iamRig({ doc, beforeStart: levelFive });
    await r.start();
    expect(r.fetches()).toHaveLength(0);
    doc.visibilityState = 'visible';
    doc.fire('resume');
    await r.settleAll();
    expect(r.fetches()).toHaveLength(1);
    expect(r.controller.current().id).toBe(MESSAGE_ID);
  });

  it('documentLifecycle stops listening on remove', () => {
    const doc = new FakeDocument();
    const lifecycle = documentLifecycle(doc);
    const seen = [];
    const sub = lifecycle.subscribe((fg) => seen.push(fg));
    doc.fire('pause');
    expect(lifecycle.isForeground()).toBe(false);
    doc.fire('resume');
    sub.remove();
    doc.fire('pause');
    expect(seen).toEqual([false, true]);
  });
});

describe('in-app messages: buttons, dismissal and actions', () => {
  const withButton = (action, extra) => ({ etag: `"${action.type}:${action.url || ''}"`, body: { messages: [wire('m', extra || {}, { buttons: [{ id: 'go', label: 'Go', style: 'primary', action }] })] } });

  it('a button reports click with button_id, calls the listener first, closes without dismiss', async () => {
    const r = iamRig({ beforeStart: levelFive });
    const clicks = [];
    const dismissed = [];
    r.controller.addClickListener((e) => clicks.push([e, r.native.openedUrls.length]));
    r.controller.addDismissListener((e) => dismissed.push(e));
    const handled = [];
    r.controller.setDeepLinkHandler((url) => handled.push(url));
    await r.start();
    r.shadow().byClass('btn')[0].click();
    await r.settleAll();
    expect(clicks).toEqual([[{ messageId: MESSAGE_ID, buttonId: 'upgrade', action: { type: 'deep_link', url: 'myapp://upgrade' } }, 0]]);
    expect(handled).toEqual(['myapp://upgrade']);
    expect(dismissed).toEqual([]);
    expect(r.doc.hosts()).toHaveLength(0);
    expect(r.events()).toEqual([
      { message: MESSAGE_ID, type: 'impression' },
      { message: MESSAGE_ID, type: 'click', button_id: 'upgrade' },
    ]);
  });

  it('the ×, Escape, the back button, a tap outside and the banner timer report dismiss', async () => {
    const r = iamRig({ beforeStart: levelFive });
    const dismissed = [];
    r.controller.addDismissListener((e) => dismissed.push(e.messageId));
    r.server.list = { etag: '"d"', body: { messages: [wire('modal', { priority: 9 }), wire('banner', { priority: 1 }, { layout: 'banner_top', dismiss_after_seconds: 5 })] } };
    await r.start();
    expect(r.controller.current().id).toBe('modal');
    r.doc.key('Escape');
    expect(r.doc.hosts()).toHaveLength(0);
    expect(r.doc.listeners.keydown).toHaveLength(0);
    expect(r.doc.listeners.backbutton).toHaveLength(0);

    r.controller.state.messages = {};
    r.controller.state.sessions += 1;
    r.controller.evaluate({ type: 'session_start' });
    r.doc.fire('backbutton');
    expect(r.controller.current()).toBeNull();

    r.controller.state.messages = {};
    r.controller.state.sessions += 1;
    r.controller.evaluate({ type: 'session_start' });
    const layer = r.shadow().byClass('layer')[0];
    layer.click();
    expect(r.controller.current()).toBeNull();

    r.controller.state.messages = { modal: { count: 1, last: r.clock.t, session: r.controller.state.sessions + 1 } };
    r.controller.state.sessions += 1;
    r.controller.evaluate({ type: 'session_start' });
    expect(r.controller.current().id).toBe('banner');
    expect(r.shadow().byClass('box')[0].getAttribute('aria-modal')).toBe('false');
    r.clock.advance(5000);
    expect(r.controller.current()).toBeNull();
    await r.settleAll();
    expect(dismissed).toEqual(['modal', 'modal', 'modal', 'banner']);
    expect(r.events().filter((e) => e.type === 'dismiss')).toHaveLength(4);
  });

  it('open_url opens http(s) through the plugin\'s native openUrl', async () => {
    const r = iamRig({ beforeStart: levelFive });
    r.server.list = withButton({ type: 'open_url', url: 'https://example.com/pro' });
    await r.start();
    r.shadow().byClass('btn')[0].click();
    await r.settleAll();
    expect(r.native.openedUrls).toEqual(['https://example.com/pro']);
  });

  it('deep_link: handler, else window.handleOpenURL, else http(s) only through the OS', async () => {
    const r = iamRig({ beforeStart: levelFive });
    r.server.list = withButton({ type: 'deep_link', url: 'myapp://upgrade' });
    await r.start();
    r.shadow().byClass('btn')[0].click();
    await r.settleAll();
    expect(r.native.openedUrls).toEqual([]);
    expect(r.iamLogs.some((l) => l.level === 'warn' && /setDeepLinkHandler/.test(l.message))).toBe(true);

    const own = [];
    r.global.handleOpenURL = (url) => own.push(url);
    r.controller.state.messages = {};
    r.controller.state.sessions += 1;
    r.controller.evaluate({ type: 'session_start' });
    r.shadow().byClass('btn')[0].click();
    expect(own).toEqual(['myapp://upgrade']);

    delete r.global.handleOpenURL;
    r.server.list = withButton({ type: 'deep_link', url: 'https://example.com/app/upgrade' });
    r.controller.fetchNotBefore = 0;
    await r.controller.refresh();
    r.controller.state.messages = {};
    r.controller.state.sessions += 1;
    r.controller.evaluate({ type: 'session_start' });
    r.shadow().byClass('btn')[0].click();
    await r.settleAll();
    expect(r.native.openedUrls).toEqual(['https://example.com/app/upgrade']);
  });

  it('set_tag, request_push_permission and track_event use the existing calls', async () => {
    const r = iamRig({ beforeStart: levelFive });
    r.native.permission = 'notDetermined';
    r.server.list = {
      etag: '"x"',
      body: {
        messages: [
          wire('tag', { priority: 3 }, { buttons: [{ id: 't', label: 'T', action: { type: 'set_tag', key: 'plan', value: 'pro' } }] }),
          wire('perm', { priority: 2, frequency: { type: 'once', hours: null, max_times: null }, triggers: [{ type: 'event', name: 'ask' }] }, { buttons: [{ id: 'p', label: 'P', action: { type: 'request_push_permission' } }] }),
        ],
      },
    };
    await r.start();
    expect(r.controller.current().id).toBe('tag');
    r.shadow().byClass('btn')[0].click();
    await r.settleAll();
    expect(r.server.of(/\/tags$/).map((q) => q.body)).toEqual([{ tags: { plan: 'pro' } }]);

    r.controller.triggerEvent('ask');
    expect(r.controller.current().id).toBe('perm');
    r.shadow().byClass('btn')[0].click();
    await r.settleAll();
    expect(r.native.permission).toBe('granted');

    // track_event evaluates locally: the next message's event trigger holds.
    r.server.list = {
      etag: '"y"',
      body: {
        messages: [
          wire('first', { priority: 2, frequency: { type: 'once', hours: null, max_times: null } }, { buttons: [{ id: 'e', label: 'E', action: { type: 'track_event', name: 'step_two' } }] }),
          wire('second', { priority: 1, triggers: [{ type: 'event', name: 'step_two' }] }),
        ],
      },
    };
    r.controller.fetchNotBefore = 0;
    await r.controller.refresh();
    r.controller.state.sessions += 1;
    r.controller.evaluate({ type: 'session_start' });
    expect(r.controller.current().id).toBe('first');
    r.shadow().byClass('btn')[0].click();
    expect(r.controller.current().id).toBe('second');
    expect(r.server.of(/\/sdk\/devices\/[^/]+\/events$/)).toHaveLength(0); // nothing sent for track_event
  });

  it('pause() skips evaluations instead of queueing them', async () => {
    const r = iamRig({ beforeStart: (c) => c.pause() });
    r.server.list = { etag: '"p"', body: { messages: [wire('ev', { triggers: [{ type: 'event', name: 'go' }] })] } };
    await r.start();
    r.controller.triggerEvent('go');
    expect(r.controller.isPaused()).toBe(true);
    expect(r.controller.current()).toBeNull();
    r.controller.resume();
    expect(r.controller.current()).toBeNull();
    r.controller.triggerEvent('go');
    expect(r.controller.current().id).toBe('ev');
  });

  it('validates trigger keys, values and event names', () => {
    const r = iamRig();
    expect(() => r.controller.addTrigger('bad key', 1)).toThrow();
    expect(() => r.controller.addTrigger('k', 'x'.repeat(257))).toThrow();
    expect(() => r.controller.addTrigger('k', Infinity)).toThrow();
    expect(() => r.controller.addTrigger('k', { nested: true })).toThrow();
    expect(() => r.controller.addTriggers(['k'])).toThrow();
    expect(() => r.controller.triggerEvent('')).toThrow();
    expect(() => r.controller.addClickListener('nope')).toThrow();
  });
});

describe('in-app messages: rendering is XSS-safe', () => {
  it('puts every text in with textContent and builds no elements from it', async () => {
    const r = iamRig({ beforeStart: levelFive, closeLabel: 'Schließen' });
    const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    r.server.list = {
      etag: '"x"',
      body: {
        messages: [
          wire('xss', {}, {
            title: evil,
            body: `${evil}\n"quoted" & 'single'`,
            image_url: 'https://cdn.example.com/a.png" onerror="alert(3)',
            buttons: [{ id: 'b', label: evil, style: 'primary', action: { type: 'dismiss' } }],
            colors: { background: '#fff;background:url(javascript:alert(4))', text: '#111827', button_background: '#4F46E5', button_text: '#FFFFFF', overlay: '#00000080' },
          }),
        ],
      },
    };
    await r.start();
    const shadow = r.shadow();
    expect(shadow.byClass('title')[0].textContent).toBe(evil);
    expect(shadow.byClass('title')[0].children).toHaveLength(0);
    expect(shadow.byClass('btn')[0].textContent).toBe(evil);
    expect(shadow.findAll((n) => n.tagName === 'SCRIPT')).toHaveLength(0);
    const images = shadow.findAll((n) => n.tagName === 'IMG');
    expect(images).toHaveLength(1);
    expect(images[0].src).toBe('https://cdn.example.com/a.png" onerror="alert(3)'); // a property, never markup
    expect(images[0].referrerPolicy).toBe('no-referrer');
    expect(shadow.byClass('layer')[0].props['--l-bg']).toBe('#FFFFFF');
    expect(shadow.byClass('close')[0].getAttribute('aria-label')).toBe('Schließen');
  });
});

describe('client: in-app event queue', () => {
  it('queues impression / click / dismiss with the device secret and drops them after an hour', async () => {
    const r = iamRig();
    await r.start();
    r.server.once(/\/in-app-messages\/[^/]+\/events$/, 'network-error');
    r.client.trackInAppEvent('m-1', 'dismiss', 'ignored');
    await r.settleAll();
    r.clock.advance(61 * 60000);
    await r.settleAll();
    expect(r.events().map((e) => e.type)).toEqual(['dismiss']);
    r.client.trackInAppEvent('m-2', 'click', 'go');
    await r.settleAll();
    const last = r.server.of(/\/in-app-messages\/[^/]+\/events$/).pop();
    expect(last.path).toBe(`/api/v1/sdk/devices/${r.server.subscriberId}/in-app-messages/m-2/events`);
    expect(last.body).toEqual({ type: 'click', button_id: 'go' });
    expect(last.headers['X-Pushee-Device-Secret']).toBe(r.store.items.get('pushee_device_secret'));
  });
});
