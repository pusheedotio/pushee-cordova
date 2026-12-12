'use strict';

const { describe, it, expect, jest } = require('./support/expect');
/** Retry rules, 401 recovery, 402, storage, identity refresh, events and listeners (contract "Required client behaviour"). */
const { loadContractExamples } = require('./support/contract');
const { APP_KEY, FakeNative, IOS_TOKEN, MemoryStore, rig } = require('./support/harness');
const { BACKOFF_CAP_MS, backoffDelay, parseRetryAfter } = require('../www/backoff');
const { EVENT_TTL_MS, LIMIT_BACKOFF_MS } = require('../www/client');
const { classify } = require('../www/http');
const contract = loadContractExamples();
const LIMIT_BODY = contract.examples['subscriber-limit-reached'];
const RATE_LIMITED = contract.examples['rate-limited'];
const UNAUTH = contract.examples.unauthenticated;
const HASH = '86a7fc2883ace458e6fe1fb45d4672e7a35adc38383b0e1b0870cd6a42d1ddd8';
describe('retry rules', () => {
    it('backs off exponentially with jitter, capped at five minutes', () => {
        expect(backoffDelay(0, () => 0)).toBe(500);
        expect(backoffDelay(0, () => 1)).toBe(1000);
        expect(backoffDelay(1, () => 1)).toBe(2000);
        expect(backoffDelay(2, () => 1)).toBe(4000);
        expect(backoffDelay(30, () => 1)).toBe(BACKOFF_CAP_MS);
        expect(backoffDelay(30, () => 0)).toBe(BACKOFF_CAP_MS / 2);
    });
    it('reads Retry-After as integer seconds only', () => {
        expect(parseRetryAfter('30')).toBe(30);
        expect(parseRetryAfter(' 7 ')).toBe(7);
        expect(parseRetryAfter('Wed, 21 Oct 2015 07:28:00 GMT')).toBeNull();
        expect(parseRetryAfter(null)).toBeNull();
    });
    it('classifies statuses as the contract\'s table says', () => {
        expect(classify(201, {}, null).kind).toBe('ok');
        expect(classify(204, null, null).kind).toBe('ok');
        expect(classify(500, null, null)).toEqual({ kind: 'retry', status: 500, retryAfterSeconds: null });
        expect(classify(503, null, null).kind).toBe('retry');
        expect(classify(429, RATE_LIMITED, '12')).toEqual({ kind: 'retry', status: 429, retryAfterSeconds: 12 });
        expect(classify(401, UNAUTH, null)).toEqual({ kind: 'unauthenticated' });
        expect(classify(402, LIMIT_BODY, null)).toEqual({ kind: 'limit', code: 'subscriber_limit_reached' });
        expect(classify(404, { message: 'Not found.' }, null)).toEqual({ kind: 'fail', status: 404, fields: [] });
        expect(classify(422, { message: 'x', errors: { token: ['x'] } }, null)).toEqual({ kind: 'fail', status: 422, fields: ['token'] });
        expect(classify(413, null, null).kind).toBe('fail');
    });
    it('retries registration after network errors and 5xx with growing delays', async () => {
        const r = rig('ios');
        r.server.once('/api/v1/sdk/devices', 'network-error').once('/api/v1/sdk/devices', { status: 503 }).once('/api/v1/sdk/devices', 'network-error');
        await r.init();
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(1);
        const delays = [];
        for (let i = 0; i < 3; i++) {
            delays.push(r.clock.fireNext());
            await r.settle();
        }
        expect(delays).toEqual([1000, 2000, 4000]);
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(4);
        expect(r.client.getSubscriberId()).toBe(r.server.subscriberId);
        expect(r.clock.timers).toHaveLength(0);
    });
    it('waits at least Retry-After seconds after a 429, then retries', async () => {
        const r = rig('ios');
        r.server.once('/api/v1/sdk/devices', { status: 429, body: RATE_LIMITED, headers: { 'Retry-After': '30' } });
        await r.init();
        r.clock.advance(29_999);
        await r.settle();
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(1);
        // Coming to the foreground does not shortcut a running Retry-After.
        r.native.emit('onForeground', {});
        await r.settle();
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(1);
        r.clock.advance(1_001);
        await r.settle();
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(2);
    });
    it('retries a network failure early when the app comes to the foreground', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once(/tags$/, 'network-error');
        const tags = r.client.setTags({ plan: 'pro' });
        await r.settle();
        expect(r.clock.timers).toHaveLength(1);
        r.native.emit('onForeground', {});
        await r.settle();
        await expect(tags).resolves.toEqual({ plan: 'pro' });
        expect(r.clock.timers).toHaveLength(0);
    });
    it('does not retry 404 and 422 on registration and fails waiting calls', async () => {
        for (const status of [404, 422]) {
            const r = rig('ios');
            r.server.once('/api/v1/sdk/devices', { status, body: status === 404 ? { message: 'Not found.' } : { message: 'x', errors: { token: ['x'] } } });
            await r.init();
            await expect(r.client.setTags({ plan: 'pro' })).rejects.toMatchObject({ code: 'request_failed', status });
            expect(r.clock.timers).toHaveLength(0);
            expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(1);
            expect(r.logs.some((l) => l.level === 'error' && l.message.includes(String(status)))).toBe(true);
        }
    });
});
describe('402 subscriber_limit_reached', () => {
    it('does not retry for an hour, logs once at error level with the code, and fails waiting calls', async () => {
        const r = rig('ios');
        r.server.once('/api/v1/sdk/devices', { status: 402, body: LIMIT_BODY });
        await r.init();
        await expect(r.client.setTags({ plan: 'pro' })).rejects.toMatchObject({ code: 'subscriber_limit_reached' });
        expect(r.clock.timers).toHaveLength(0);
        const errors = r.logs.filter((l) => l.level === 'error' && l.message.includes('subscriber_limit_reached'));
        expect(errors).toHaveLength(1);
        // A token callback within the hour does not register again.
        r.native.emit('onPushToken', { token: 'b'.repeat(64) });
        await r.settle();
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(1);
        expect(Number(r.store.items.get('pushee_registration_blocked_until'))).toBe(r.clock.t + LIMIT_BACKOFF_MS);
    });
    it('skips registration on a launch within the hour and registers on the first launch after it', async () => {
        const first = rig('ios');
        first.server.once('/api/v1/sdk/devices', { status: 402, body: LIMIT_BODY });
        await first.init();
        first.clock.advance(LIMIT_BACKOFF_MS - 1);
        const soon = rig('ios', { store: first.store, server: first.server, clock: first.clock });
        await soon.init();
        expect(first.server.of('/api/v1/sdk/devices')).toHaveLength(1);
        first.clock.advance(1);
        const later = rig('ios', { store: first.store, server: first.server, clock: first.clock });
        await later.init();
        expect(first.server.of('/api/v1/sdk/devices')).toHaveLength(2);
        expect(later.client.getSubscriberId()).toBe(first.server.subscriberId);
        expect(first.store.items.has('pushee_registration_blocked_until')).toBe(false);
    });
    it('keeps identity, tags and events working for a known device', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once('/api/v1/sdk/devices', { status: 402, body: LIMIT_BODY });
        r.native.emit('onPushToken', { token: 'c0ffee00'.repeat(8) });
        await r.settle();
        await expect(r.client.setTags({ plan: 'pro' })).resolves.toEqual({ plan: 'pro' });
    });
});
describe('401 recovery', () => {
    it('re-registers with the same token and secret, then retries the failed call once', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once(/tags$/, { status: 401, body: UNAUTH });
        await expect(r.client.setTags({ plan: 'pro' })).resolves.toEqual({ plan: 'pro' });
        const regs = r.server.of('/api/v1/sdk/devices');
        expect(regs).toHaveLength(2);
        expect(regs[1].body).toEqual(regs[0].body);
        expect(r.server.of(/tags$/)).toHaveLength(2);
    });
    it('gives up after the second 401 instead of looping', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once(/tags$/, { status: 401, body: UNAUTH }).once(/tags$/, { status: 401, body: UNAUTH });
        await expect(r.client.setTags({ plan: 'pro' })).rejects.toMatchObject({ code: 'unauthenticated' });
        await r.settle();
        expect(r.server.of(/tags$/)).toHaveLength(2);
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(2);
    });
    it('Android: a 401 on registration asks FCM for a new token and registers with the SAME secret', async () => {
        const r = rig('android');
        r.native.nextTokenAfterDelete = 'fcm-new-token:APA91b-rotated';
        r.server.once('/api/v1/sdk/devices', { status: 401, body: UNAUTH });
        await r.init();
        const regs = r.server.of('/api/v1/sdk/devices');
        expect(r.native.deletedTokens).toBe(1);
        expect(regs).toHaveLength(2);
        expect(regs[1].body.token).toBe('fcm-new-token:APA91b-rotated');
        expect(regs[1].body.device_secret).toBe(regs[0].body.device_secret);
        expect(r.client.getSubscriberId()).toBe(r.server.subscriberId);
    });
    it('iOS: a 401 on registration never regenerates the secret and explains the lockout', async () => {
        const r = rig('ios');
        r.server.once('/api/v1/sdk/devices', { status: 401, body: UNAUTH });
        await r.init();
        const secret = r.store.items.get('pushee_device_secret');
        expect(r.native.deletedTokens).toBe(0);
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(1);
        expect(r.logs.some((l) => l.level === 'error' && l.message.includes('cannot force a new APNs token'))).toBe(true);
        await expect(r.client.setTags({ a: 'b' })).rejects.toMatchObject({ code: 'unauthenticated' });
        const next = rig('ios', { store: r.store, server: r.server });
        await next.init();
        expect(r.store.items.get('pushee_device_secret')).toBe(secret);
    });
});
describe('device secret storage', () => {
    it('persists the secret and device id before the first registration request', async () => {
        const store = new MemoryStore();
        const r = rig('ios', { store });
        const order = [];
        const set = store.set.bind(store);
        store.set = async (k, v) => {
            order.push(`store:${k}`);
            return set(k, v);
        };
        const fetch = r.server.fetch;
        r.server.fetch = async (url, init) => {
            order.push(`fetch:${url.replace(/^https:\/\/[^/]+/, '')}`);
            return fetch(url, init);
        };
        r.client.fetchFn = r.server.fetch;
        await r.init();
        expect(order.indexOf('store:pushee_device_secret')).toBeLessThan(order.indexOf('fetch:/api/v1/sdk/devices'));
        expect(order.indexOf('store:pushee_device_id')).toBeLessThan(order.indexOf('fetch:/api/v1/sdk/devices'));
    });
    it('does not register when the secret cannot be written, and tries again next launch', async () => {
        const store = new MemoryStore();
        store.failWrites = true;
        const r = rig('ios', { store });
        await r.init();
        expect(r.server.requests).toHaveLength(0);
        await expect(r.client.setTags({ a: 'b' })).rejects.toMatchObject({ code: 'storage_failed' });
        store.failWrites = false;
        const next = rig('ios', { store, server: r.server });
        await next.init();
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(1);
    });
    it('never generates a new secret when reading storage fails', async () => {
        const store = new MemoryStore();
        const first = rig('ios', { store });
        await first.init();
        const secret = store.items.get('pushee_device_secret');
        store.failReads = true;
        const second = rig('ios', { store, server: first.server });
        await second.init();
        expect(store.items.get('pushee_device_secret')).toBe(secret);
        expect(first.server.of('/api/v1/sdk/devices')).toHaveLength(1);
    });
    it('keeps the secrets in the native Keychain / Keystore through the secure* actions, never localStorage', async () => {
        const { createSecureStore } = require('../www/storage');
        const calls = [];
        const native = {
            secureGet: async (key) => { calls.push(['get', key]); return 'v'; },
            secureSet: async (key, value) => { calls.push(['set', key, value]); },
            secureDelete: async (key) => { calls.push(['delete', key]); },
        };
        const store = createSecureStore(native);
        await store.set('k', 'v');
        await expect(store.get('k')).resolves.toBe('v');
        await store.delete('k');
        expect(calls).toEqual([['set', 'k', 'v'], ['get', 'k'], ['delete', 'k']]);
        const sources = require('node:fs').readdirSync(require('node:path').join(__dirname, '..', 'www'))
            .map((f) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'www', f), 'utf8'));
        expect(sources.some((src) => /localStorage\.|sessionStorage\.|indexedDB\./.test(src))).toBe(false);
    });
});
describe('identity verification', () => {
    it('identifies again with a fresh hash when registration says verified: false for a signed-in user', async () => {
        const r = rig('ios');
        const provider = jest.fn(async () => HASH);
        await r.init({ identityHashProvider: provider });
        await r.client.login('user-42', { identityHash: HASH });
        r.server.identity = { required: true, verified: false };
        const next = rig('ios', { store: r.store, server: r.server });
        await next.init({ identityHashProvider: provider });
        expect(provider).toHaveBeenCalledWith('user-42');
        const calls = r.server.of(/identity$/);
        expect(calls).toHaveLength(2);
        expect(calls[1].body).toEqual({ external_id: 'user-42', identity_hash: HASH });
    });
    it('does nothing when verified is true or nobody is signed in', async () => {
        const r = rig('ios');
        r.server.identity = { required: true, verified: false };
        await r.init({ identityHashProvider: async () => HASH });
        expect(r.server.of(/identity$/)).toHaveLength(0);
    });
    it('asks the provider for a fresh hash once after a 422 on identity_hash (secret rotated)', async () => {
        const r = rig('ios');
        const fresh = 'f'.repeat(64);
        const provider = jest.fn(async () => fresh);
        await r.init({ identityHashProvider: provider });
        r.server.once(/identity$/, { status: 422, body: { message: 'Identity hash is invalid.', errors: { identity_hash: ['Identity hash is invalid.'] } } });
        await expect(r.client.login('user-42', { identityHash: HASH })).resolves.toMatchObject({ identityVerified: true });
        expect(r.server.of(/identity$/).map((c) => c.body.identity_hash)).toEqual([HASH, fresh]);
    });
    it('sends a login that was queued offline again at the next launch', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once(/identity$/, 'network-error');
        void r.client.login('user-7');
        await r.settle();
        expect(r.store.items.get('pushee_identity_synced')).toBe('0');
        // App killed before the retry; next launch.
        const next = rig('ios', { store: r.store, server: r.server });
        await next.init();
        expect(r.server.of(/identity$/).map((c) => c.body)).toEqual([{ external_id: 'user-7' }, { external_id: 'user-7' }]);
        expect(r.store.items.get('pushee_identity_synced')).toBe('1');
    });
    it('logout clears the external id and removes the given tags', async () => {
        const r = rig('ios');
        await r.init();
        await r.client.login('user-42');
        await r.client.logout({ removeTags: ['plan'] });
        expect(r.server.of(/identity$/).at(-1).body).toEqual({ external_id: null });
        expect(r.server.of(/tags$/).at(-1).body).toEqual({ tags: { plan: null } });
        expect(r.store.items.has('pushee_external_id')).toBe(false);
    });
});
describe('offline queue', () => {
    it('holds calls made before registration finished and sends them in order afterwards', async () => {
        const r = rig('ios');
        r.native.token = null; // the APNs token arrives later
        await r.init();
        const tags = r.client.setTags({ plan: 'pro' });
        const login = r.client.login('user-1');
        await r.settle();
        expect(r.server.requests).toHaveLength(0);
        r.native.emit('onPushToken', { token: IOS_TOKEN });
        await Promise.all([tags, login]);
        expect(r.server.requests.map((q) => q.path.split('/').pop())).toEqual(['devices', 'tags', 'identity']);
    });
    it('drops events that waited longer than the TTL', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once('/api/v1/sdk/events', 'network-error');
        const event = r.client.trackEvent('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'received').catch((e) => e);
        await r.settle();
        r.clock.advance(EVENT_TTL_MS + 1);
        await r.settle();
        await expect(event).resolves.toMatchObject({ code: 'request_failed' });
        expect(r.server.of('/api/v1/sdk/events')).toHaveLength(1);
    });
    it('re-registers when notifications were turned off in system settings (on foreground)', async () => {
        const r = rig('android');
        await r.init();
        r.native.permission = 'denied';
        r.native.emit('onForeground', {});
        await r.settle();
        const regs = r.server.of('/api/v1/sdk/devices');
        expect(regs).toHaveLength(2);
        expect(regs[1].body).toMatchObject({ notifications_enabled: false });
        r.native.emit('onForeground', {});
        await r.settle();
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(2);
    });
    it('requires init before other calls', async () => {
        const r = rig('ios');
        await expect(r.client.setTags({ a: 'b' })).rejects.toMatchObject({ code: 'not_initialized' });
        await expect(r.client.init({ appKey: '' })).rejects.toMatchObject({ code: 'invalid_argument' });
    });
});
describe('notification listeners', () => {
    const ios = contract.examples['payload-ios'];
    it('delivers a tap that launched the app to a listener added later, and reports clicked once', async () => {
        const native = new FakeNative('ios');
        native.pending = [{ kind: 'opened', payload: ios, title: null, body: null, actionId: null }];
        const r = rig('ios', { native });
        await r.init();
        const opened = jest.fn();
        r.client.addNotificationOpenedListener(opened);
        expect(opened).toHaveBeenCalledWith({ notification: expect.objectContaining({ notificationId: '01jc5x3k9m2v7n4q8r6t0y1zab', data: { order_id: '1042', deep_link: 'acme://orders/1042' } }), actionId: null });
        expect(r.server.of('/api/v1/sdk/events').map((e) => e.body)).toEqual([{ subscriber: r.server.subscriberId, notification: '01jc5x3k9m2v7n4q8r6t0y1zab', type: 'clicked' }]);
    });
    it('calls received listeners and survives a throwing listener', async () => {
        const r = rig('ios');
        await r.init();
        const good = jest.fn();
        r.client.addNotificationReceivedListener(() => {
            throw new Error('app bug');
        });
        const sub = r.client.addNotificationReceivedListener(good);
        r.native.emit('onNotificationReceived', { payload: ios, title: 'Order shipped', body: 'Your order #1042 is on its way.', actionId: null });
        expect(good).toHaveBeenCalledTimes(1);
        sub.remove();
        r.native.emit('onNotificationReceived', { payload: ios, title: null, body: null, actionId: null });
        expect(good).toHaveBeenCalledTimes(1);
    });
    it('opens the launch URL of a body tap through the native side and still reports clicked once', async () => {
        const r = rig('ios');
        await r.init();
        const opened = jest.fn();
        r.client.addNotificationOpenedListener(opened);
        const payload = { ...ios, pushee: { ...ios.pushee, url: 'https://acme.com/orders/1042' } };
        r.native.emit('onNotificationOpened', { payload, title: 'Order shipped', body: null, actionId: null });
        await r.settle();
        expect(r.native.openedUrls).toEqual(['https://acme.com/orders/1042']);
        expect(opened).toHaveBeenCalledWith({ notification: expect.objectContaining({ launchUrl: 'https://acme.com/orders/1042' }), actionId: null });
        expect(r.server.of('/api/v1/sdk/events').map((e) => e.body.type)).toEqual(['clicked']);
    });
    it('does not open the launch URL for an action button tap', async () => {
        const r = rig('android');
        await r.init();
        const android = contract.examples['payload-android'];
        r.native.emit('onNotificationOpened', { payload: { ...android.data, pushee_url: 'acme://orders/1042' }, title: null, body: null, actionId: 'track' });
        await r.settle();
        expect(r.native.openedUrls).toEqual([]);
        expect(r.server.of('/api/v1/sdk/events').map((e) => e.body)).toEqual([{ subscriber: r.server.subscriberId, notification: android.data.pushee_id, type: 'clicked', action: 'track' }]);
    });
    it('leaves the launch URL to the app with openLaunchUrl: false', async () => {
        const r = rig('android');
        await r.init({ openLaunchUrl: false });
        const opened = jest.fn();
        r.client.addNotificationOpenedListener(opened);
        const android = contract.examples['payload-android'];
        r.native.emit('onNotificationOpened', { payload: { ...android.data, pushee_url: 'acme://orders/1042' }, title: null, body: null, actionId: null });
        await r.settle();
        expect(r.native.openedUrls).toEqual([]);
        expect(opened).toHaveBeenCalledWith({ notification: expect.objectContaining({ launchUrl: 'acme://orders/1042' }), actionId: null });
        expect(r.server.of('/api/v1/sdk/events')).toHaveLength(1);
    });
    it('refuses an unsafe launch URL and logs it, without failing the tap', async () => {
        const r = rig('android');
        await r.init();
        const android = contract.examples['payload-android'];
        r.native.emit('onNotificationOpened', { payload: { ...android.data, pushee_url: 'javascript:alert(1)' }, title: null, body: null, actionId: null });
        await r.settle();
        expect(r.native.openedUrls).toEqual([]);
        expect(r.logs.some((l) => l.level === 'warn' && l.message.includes('not safe to open'))).toBe(true);
        expect(r.server.of('/api/v1/sdk/events')).toHaveLength(1);
    });
    it('logs when no app can open the launch URL', async () => {
        const r = rig('ios');
        await r.init();
        r.native.openUrlFails = true;
        const payload = { ...ios, pushee: { ...ios.pushee, url: 'acme://orders/1042' } };
        r.native.emit('onNotificationOpened', { payload, title: null, body: null, actionId: null });
        await r.settle();
        expect(r.logs.some((l) => l.level === 'warn' && l.message.includes('Could not open'))).toBe(true);
    });
    it('opens the launch URL of a tap that launched the app once init has run', async () => {
        const native = new FakeNative('ios');
        const payload = { ...ios, pushee: { ...ios.pushee, url: 'https://acme.com/orders/1042' } };
        native.pending = [{ kind: 'opened', payload, title: null, body: null, actionId: null }];
        const r = rig('ios', { native });
        await r.init();
        expect(native.openedUrls).toEqual(['https://acme.com/orders/1042']);
    });
    it('delivers a silent Android push to received listeners with silent: true and reports received as before', async () => {
        const r = rig('android');
        await r.init();
        const received = jest.fn();
        r.client.addNotificationReceivedListener(received);
        r.native.emit('onNotificationReceived', { payload: { pushee_id: '01jc5x3k9m2v7n4q8r6t0y1zab', pushee_silent: 'true', order_id: '1042' }, title: null, body: null, actionId: null });
        await r.settle();
        expect(received).toHaveBeenCalledWith(expect.objectContaining({ silent: true, data: { order_id: '1042' }, title: null, body: null }));
        expect(r.server.of('/api/v1/sdk/events').map((e) => e.body.type)).toEqual(['received']);
    });
    it('delivers a buffered iOS background push to received listeners with silent: true', async () => {
        const native = new FakeNative('ios');
        native.pending = [{ kind: 'received', payload: { aps: { 'content-available': 1 }, order_id: '1042', pushee: { id: '01jc5x3k9m2v7n4q8r6t0y1zab' } }, title: null, body: null, actionId: null }];
        const r = rig('ios', { native });
        await r.init();
        const received = jest.fn();
        r.client.addNotificationReceivedListener(received);
        expect(received).toHaveBeenCalledWith(expect.objectContaining({ notificationId: '01jc5x3k9m2v7n4q8r6t0y1zab', silent: true, data: { order_id: '1042' } }));
    });
    it('does not report events for pushes without a Pushee id', async () => {
        const r = rig('ios');
        await r.init();
        r.native.emit('onNotificationOpened', { payload: { aps: { alert: { title: 'x' } } }, title: null, body: null, actionId: null });
        await r.settle();
        expect(r.server.of('/api/v1/sdk/events')).toHaveLength(0);
    });
});
describe('logging', () => {
    it('never logs the device secret, the push token, the app key or an identity hash', async () => {
        const r = rig('android');
        r.native.nextTokenAfterDelete = 'fcm-rotated-token-secretish';
        r.server
            .once('/api/v1/sdk/devices', { status: 401, body: UNAUTH })
            .once('/api/v1/sdk/devices', 'network-error')
            .once('/api/v1/sdk/devices', { status: 429, headers: { 'Retry-After': '1' }, body: RATE_LIMITED });
        await r.init({ identityHashProvider: async () => HASH });
        for (let i = 0; i < 3; i++) {
            if (r.clock.timers.length > 0)
                r.clock.fireNext();
            await r.settle();
        }
        r.server.once(/identity$/, { status: 422, body: { message: 'Identity hash is invalid.', errors: { identity_hash: ['x'] } } });
        await r.client.login('user-42', { identityHash: HASH }).catch(() => undefined);
        r.server.once(/tags$/, { status: 422, body: { message: 'x', errors: { tags: ['x'] } } });
        await r.client.setTags({ plan: 'pro' }).catch(() => undefined);
        r.server.once('/api/v1/sdk/devices', { status: 402, body: LIMIT_BODY });
        const third = 'another-fcm-token';
        r.native.emit('onPushToken', { token: third });
        await r.settle();
        expect(r.logs.length).toBeGreaterThan(3);
        const secret = r.store.items.get('pushee_device_secret');
        const forbidden = [secret, APP_KEY, HASH, 'fcm-token-example', 'fcm-rotated-token-secretish', third, 'user-42'];
        for (const { message } of r.logs)
            for (const f of forbidden)
                expect(message).not.toContain(f);
    });
});
describe('rejected_tags', () => {
    it('logs the left-out keys as a warning and still resolves with the stored tags', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once(/tags$/, { status: 200, body: { tags: { plan: 'pro' }, rejected_tags: ['level', 7, 'signup'] } });
        await expect(r.client.setTags({ plan: 'pro', level: 'abc', signup: 'x' })).resolves.toEqual({ plan: 'pro' });
        const warnings = r.logs.filter((l) => l.level === 'warn').map((l) => l.message);
        expect(warnings.length).toBe(1);
        expect(warnings[0]).toContain('level, signup');
        expect(warnings[0]).not.toContain('abc');
    });
    it('ignores a missing or malformed rejected_tags', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once(/tags$/, { status: 200, body: { tags: {}, rejected_tags: 'garbage' } });
        await expect(r.client.setTags({ plan: 'pro' })).resolves.toEqual({});
        expect(r.logs.filter((l) => l.level === 'warn').length).toBe(0);
    });
});
