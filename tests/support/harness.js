'use strict';

const { PusheeClient } = require('../../www/client');
const { createLogger } = require('../../www/log');

const IOS_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const ANDROID_TOKEN = 'fcm-token-example:APA91bH-example_registration.token';
const APP_KEY = 'pk_test_app_key_0123456789';

/** The native module as the client sees it (what www/native.js builds over cordova.exec). */
class FakeNative {
  constructor(platform) {
    const p = platform === undefined ? 'ios' : platform;
    this.device = {
      platform: p,
      appIdentifier: 'com.acme.app',
      timezone: 'Europe/Berlin',
      language: 'de-DE',
      country: 'DE',
      apnsEnvironment: p === 'ios' ? 'sandbox' : null,
    };
    this.permission = 'granted';
    this.token = p === 'ios' ? IOS_TOKEN : ANDROID_TOKEN;
    this.pending = [];
    this.deletedTokens = 0;
    this.nextTokenAfterDelete = null;
    this.listeners = new Map();
    this.openedUrls = [];
    this.openUrlFails = false;
  }

  async getDeviceInfo() {
    return Object.assign({}, this.device);
  }
  async getPermissionStatus() {
    return this.permission;
  }
  async requestPermission() {
    if (this.permission === 'notDetermined') this.permission = 'granted';
    return this.permission;
  }
  async getPushToken() {
    return this.token;
  }
  async deletePushToken() {
    this.deletedTokens += 1;
    this.token = this.nextTokenAfterDelete;
  }
  async openUrl(url) {
    if (this.openUrlFails) throw new Error('no_handler');
    this.openedUrls.push(url);
  }
  async takePendingEvents() {
    const p = this.pending;
    this.pending = [];
    return p;
  }
  addListener(eventName, listener) {
    const set = this.listeners.get(eventName) || new Set();
    set.add(listener);
    this.listeners.set(eventName, set);
    return { remove: () => set.delete(listener) };
  }
  emit(eventName, payload) {
    const set = this.listeners.get(eventName);
    if (set !== undefined) set.forEach((l) => l(payload));
  }
}

/** A scripted Pushee server: replies are taken from per-route queues, then from the default handler. */
class FakeServer {
  constructor() {
    this.requests = [];
    this.scripted = [];
    this.subscriberId = '01jc5x3k9m2v7n4q8r6t0y1zab';
    this.identity = { required: false, verified: false };
    this.fallback = (req) => {
      if (req.path === '/api/v1/sdk/devices') return { status: 201, body: { id: this.subscriberId, identity: Object.assign({}, this.identity) } };
      if (req.path.endsWith('/identity')) {
        const b = req.body;
        return { status: 200, body: { id: this.subscriberId, external_id: b.external_id, identity_verified: b.identity_hash !== undefined && b.external_id !== null } };
      }
      if (req.path.endsWith('/tags')) {
        const tags = {};
        Object.entries(req.body.tags)
          .filter(([, v]) => v !== null && String(v).trim() !== '')
          .map(([k, v]) => [k, String(v)])
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .forEach(([k, v]) => {
            tags[k] = v;
          });
        return { status: 200, body: { tags } };
      }
      if (req.path === '/api/v1/sdk/events') return { status: 204 };
      if (/^\/api\/v1\/sdk\/devices\/[^/]+\/events$/.test(req.path)) {
        return { status: 200, body: { accepted: req.body.events.length } };
      }
      return { status: 404, body: { message: 'Not found.' } };
    };
    this.fetch = async (url, init) => {
      const path = url.replace(/^https?:\/\/[^/]+/, '');
      const req = { method: init.method, url, path, headers: init.headers, body: init.body === undefined ? undefined : JSON.parse(init.body) };
      this.requests.push(req);
      const i = this.scripted.findIndex((s) => s.match(req));
      const reply = i >= 0 ? this.scripted.splice(i, 1)[0].reply : this.fallback(req);
      if (reply === 'network-error') throw new TypeError('Network request failed');
      const text = reply.body === undefined ? '' : JSON.stringify(reply.body);
      const headers = {};
      Object.entries(reply.headers || {}).forEach(([k, v]) => {
        headers[k.toLowerCase()] = v;
      });
      return { status: reply.status, headers: { get: (n) => (headers[n.toLowerCase()] === undefined ? null : headers[n.toLowerCase()]) }, text: async () => text };
    };
  }

  /** Queue a one-off reply for requests whose path matches. */
  once(path, reply) {
    const match = (r) => (typeof path === 'string' ? r.path === path : path.test(r.path));
    this.scripted.push({ match, reply });
    return this;
  }

  of(path) {
    return this.requests.filter((r) => (typeof path === 'string' ? r.path === path : path.test(r.path)));
  }
}

/** Stands in for the native Keychain / Keystore behind the secure* actions. */
class MemoryStore {
  constructor() {
    this.items = new Map();
    this.failReads = false;
    this.failWrites = false;
    this.writes = [];
  }
  async get(key) {
    if (this.failReads) throw new Error('keychain locked');
    return this.items.has(key) ? this.items.get(key) : null;
  }
  async set(key, value) {
    if (this.failWrites) throw new Error('keychain full');
    this.writes.push(key);
    this.items.set(key, value);
  }
  async delete(key) {
    this.items.delete(key);
  }
}

class Clock {
  constructor() {
    this.t = 1700000000000;
    this.timers = [];
    this.now = () => this.t;
    this.setTimer = (fn, ms) => {
      const timer = { at: this.t + ms, fn, ms };
      this.timers.push(timer);
      return timer;
    };
    this.clearTimer = (h) => {
      this.timers = this.timers.filter((t) => t !== h);
    };
  }
  /** Moves time forward and fires due timers. */
  advance(ms) {
    this.t += ms;
    const due = this.timers.filter((t) => t.at <= this.t);
    this.timers = this.timers.filter((t) => t.at > this.t);
    due.forEach((t) => t.fn());
  }
  /** Fires the next timer, whatever its delay; returns its delay. */
  fireNext() {
    const next = this.timers.slice().sort((a, b) => a.at - b.at)[0];
    if (next === undefined) throw new Error('no timer pending');
    this.advance(next.at - this.t);
    return next.ms;
  }
}

function rig(platform, shared) {
  const s = shared || {};
  const native = s.native || new FakeNative(platform === undefined ? 'ios' : platform);
  const server = s.server || new FakeServer();
  const store = s.store || new MemoryStore();
  const clock = s.clock || new Clock();
  const logs = [];
  const logger = createLogger('debug', (level, message) => logs.push({ level, message }));
  const client = new PusheeClient({
    native,
    fetch: server.fetch,
    store,
    now: clock.now,
    random: () => 1,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    logger,
  });
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await client.flush();
      await new Promise((r) => setImmediate(r));
    }
  };
  return {
    client,
    native,
    server,
    store,
    clock,
    logs,
    settle,
    async init(options) {
      await client.init(Object.assign({ appKey: APP_KEY, logLevel: 'debug' }, options || {}));
      await settle();
    },
  };
}

module.exports = { IOS_TOKEN, ANDROID_TOKEN, APP_KEY, FakeNative, FakeServer, MemoryStore, Clock, rig };
