'use strict';

const { describe, it, expect, jest } = require('./support/expect');
/** Custom events: `trackEvent(name, properties?, value?)` and `POST /api/v1/sdk/devices/{id}/events`. */
const { loadContractExamples } = require('./support/contract');
const { APP_KEY, IOS_TOKEN, rig } = require('./support/harness');
const { CUSTOM_EVENT_TTL_MS, MAX_QUEUED_CUSTOM_EVENTS } = require('../www/client');
const { ATTRIBUTION_WINDOW_MS, MAX_EVENTS_PER_REQUEST, validateCustomEvent } = require('../www/events');
const contract = loadContractExamples();
const UNAUTH = contract.examples.unauthenticated;
const IOS_PAYLOAD = contract.examples['payload-ios'];
const OPENED_ID = '01jc5x3k9m2v7n4q8r6t0y1zab';
const EVENTS = /^\/api\/v1\/sdk\/devices\/[^/]+\/events$/;
const RATE_LIMITED = contract.examples['rate-limited'];
const bodies = (r) => r.server.of(EVENTS).map((q) => q.body.events);
describe('custom event validation', () => {
    const invalid = [
        ['empty name', '', undefined, undefined],
        ['65-character name', 'a'.repeat(65), undefined, undefined],
        ['name with a space', 'level up', undefined, undefined],
        ['name with a non-ASCII letter', 'kauf_ä', undefined, undefined],
        ['reserved prefix', 'pushee_open', undefined, undefined],
        ['reserved prefix, other case', 'PuShEe_x', undefined, undefined],
        ['non-string name', 42, undefined, undefined],
        ['21 properties', 'x', Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, i])), undefined],
        ['property key with a slash', 'x', { 'a/b': 1 }, undefined],
        ['65-character property key', 'x', { ['k'.repeat(65)]: 1 }, undefined],
        ['nested object', 'x', { cart: { sku: 'A-1' } }, undefined],
        ['array value', 'x', { skus: ['A-1'] }, undefined],
        ['257-character string', 'x', { note: 'n'.repeat(257) }, undefined],
        ['NaN property', 'x', { n: Number.NaN }, undefined],
        ['properties as array', 'x', [1, 2], undefined],
        ['value above 1e9', 'x', undefined, 1_000_000_000.01],
        ['value below -1e9', 'x', undefined, -1_000_000_001],
        ['infinite value', 'x', undefined, Infinity],
        ['NaN value', 'x', undefined, Number.NaN],
        ['string value', 'x', undefined, '9.99'],
    ];
    it.each(invalid)('rejects %s locally, logs it and sends nothing', async (_label, name, properties, value) => {
        const r = rig('ios');
        await r.init();
        const before = r.logs.length;
        await expect(r.client.trackEvent(name, properties, value)).rejects.toMatchObject({ code: 'invalid_event' });
        await r.settle();
        expect(r.server.of(EVENTS)).toHaveLength(0);
        expect(r.logs.slice(before).some((l) => l.level === 'warn' && l.message.includes('not queued'))).toBe(true);
    });
    it('accepts the limits themselves', () => {
        expect(() => validateCustomEvent('a'.repeat(64), undefined, undefined)).not.toThrow();
        expect(() => validateCustomEvent('A.b:c-d_9', undefined, undefined)).not.toThrow();
        expect(() => validateCustomEvent('mypushee_x', undefined, undefined)).not.toThrow();
        expect(() => validateCustomEvent('x', Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i])), undefined)).not.toThrow();
        expect(() => validateCustomEvent('x', { s: 's'.repeat(256), n: -1.5, b: false, z: null }, undefined)).not.toThrow();
        expect(() => validateCustomEvent('x', {}, 1_000_000_000)).not.toThrow();
        expect(() => validateCustomEvent('x', null, -1_000_000_000)).not.toThrow();
    });
    it('rejects an invalid event even before init', async () => {
        const r = rig('ios');
        await expect(r.client.trackEvent('pushee_x')).rejects.toMatchObject({ code: 'invalid_event' });
        await expect(r.client.trackEvent('ok')).rejects.toMatchObject({ code: 'not_initialized' });
    });
});
describe('POST /api/v1/sdk/devices/{id}/events', () => {
    it('sends the event with the app key and device secret to the device route', async () => {
        const r = rig('ios');
        await r.init();
        await expect(r.client.trackEvent('purchase', { sku: 'A-1', price: 9.99, gift: false, coupon: null }, 9.99)).resolves.toBeUndefined();
        await r.client.trackEvent('level_up');
        const sent = r.server.of(EVENTS);
        expect(sent).toHaveLength(2);
        expect(sent[0].method).toBe('POST');
        expect(sent[0].url).toBe(`https://pushee.io/api/v1/sdk/devices/${r.server.subscriberId}/events`);
        expect(sent[0].headers).toMatchObject({
            'X-Pushee-App-Key': APP_KEY,
            'X-Pushee-Device-Secret': r.store.items.get('pushee_device_secret'),
            'Content-Type': 'application/json',
            Accept: 'application/json',
        });
        expect(bodies(r)).toEqual([
            [{ name: 'purchase', properties: { sku: 'A-1', price: 9.99, gift: false, coupon: null }, value: 9.99 }],
            [{ name: 'level_up' }],
        ]);
    });
    it('omits empty properties and a missing value', async () => {
        const r = rig('ios');
        await r.init();
        await r.client.trackEvent('x', {}, null);
        expect(bodies(r)).toEqual([[{ name: 'x' }]]);
    });
    it('holds events until the device is registered and sends them in batches of at most 50, in order', async () => {
        const r = rig('ios');
        r.native.token = null;
        await r.init();
        const calls = Array.from({ length: 120 }, (_, i) => r.client.trackEvent(`e${i}`));
        await r.settle();
        expect(r.server.requests).toHaveLength(0);
        r.native.emit('onPushToken', { token: IOS_TOKEN });
        await Promise.all(calls);
        const batches = bodies(r);
        expect(batches.map((b) => b.length)).toEqual([MAX_EVENTS_PER_REQUEST, MAX_EVENTS_PER_REQUEST, 20]);
        expect(batches.flat().map((e) => e.name)).toEqual(Array.from({ length: 120 }, (_, i) => `e${i}`));
        expect(r.server.requests[0].path).toBe('/api/v1/sdk/devices');
    });
    it('drops the whole batch on 422, logs once and does not retry', async () => {
        const r = rig('ios');
        r.native.token = null;
        await r.init();
        const a = r.client.trackEvent('a').catch((e) => e);
        const b = r.client.trackEvent('b').catch((e) => e);
        r.server.once(EVENTS, { status: 422, body: { message: 'The events.0.name field is invalid.', errors: { 'events.0.name': ['x'] } } });
        r.native.emit('onPushToken', { token: IOS_TOKEN });
        await r.settle();
        await expect(a).resolves.toMatchObject({ code: 'request_failed', status: 422, fields: ['events.0.name'] });
        await expect(b).resolves.toMatchObject({ code: 'request_failed', status: 422 });
        expect(r.server.of(EVENTS)).toHaveLength(1);
        expect(r.clock.timers).toHaveLength(0);
        expect(r.logs.filter((l) => l.level === 'error' && l.message.includes('422'))).toHaveLength(1);
        // The queue carries on with the next event.
        await r.client.trackEvent('c');
        expect(bodies(r).at(-1)).toEqual([{ name: 'c' }]);
    });
    it('retries the same batch after 5xx and network errors with growing backoff', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once(EVENTS, { status: 503 }).once(EVENTS, 'network-error');
        const done = r.client.trackEvent('purchase', { sku: 'A-1' }, 5);
        await r.settle();
        expect(r.server.of(EVENTS)).toHaveLength(1);
        const delays = [];
        for (let i = 0; i < 2; i++) {
            delays.push(r.clock.fireNext());
            await r.settle();
        }
        await expect(done).resolves.toBeUndefined();
        expect(delays).toEqual([1000, 2000]);
        const sent = bodies(r);
        expect(sent).toHaveLength(3);
        expect(new Set(sent.map((b) => JSON.stringify(b))).size).toBe(1);
        expect(r.clock.timers).toHaveLength(0);
    });
    it('waits at least Retry-After seconds after a 429', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once(EVENTS, { status: 429, body: RATE_LIMITED, headers: { 'Retry-After': '20' } });
        const done = r.client.trackEvent('x');
        await r.settle();
        r.clock.advance(19_999);
        await r.settle();
        expect(r.server.of(EVENTS)).toHaveLength(1);
        r.clock.advance(1_001);
        await r.settle();
        await expect(done).resolves.toBeUndefined();
        expect(r.server.of(EVENTS)).toHaveLength(2);
    });
    it('registers again after a 401 and retries the batch once; a second 401 is final', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once(EVENTS, { status: 401, body: UNAUTH });
        await r.client.trackEvent('x');
        expect(r.server.requests.map((q) => q.path.split('/').pop())).toEqual(['devices', 'events', 'devices', 'events']);
        r.server.once(EVENTS, { status: 401, body: UNAUTH }).once(EVENTS, { status: 401, body: UNAUTH });
        await expect(r.client.trackEvent('y')).rejects.toMatchObject({ code: 'unauthenticated' });
        expect(r.server.of(EVENTS)).toHaveLength(4);
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(3);
    });
    it('drops events that waited longer than 24 hours', async () => {
        const r = rig('ios');
        await r.init();
        r.server.once(EVENTS, 'network-error');
        const old = r.client.trackEvent('old').catch((e) => e);
        await r.settle();
        r.clock.advance(CUSTOM_EVENT_TTL_MS + 1); // fires the retry; the event is too old by then
        await r.settle();
        const fresh = r.client.trackEvent('fresh');
        await r.settle();
        await expect(old).resolves.toMatchObject({ code: 'request_failed' });
        await expect(fresh).resolves.toBeUndefined();
        expect(bodies(r)).toEqual([[{ name: 'old' }], [{ name: 'fresh' }]]);
    });
    it('keeps at most MAX_QUEUED_CUSTOM_EVENTS waiting and drops the oldest first', async () => {
        const r = rig('ios');
        r.native.token = null;
        await r.init();
        const calls = Array.from({ length: MAX_QUEUED_CUSTOM_EVENTS + 2 }, (_, i) => r.client.trackEvent(`e${i}`).catch((e) => e));
        await r.settle();
        await expect(calls[0]).resolves.toMatchObject({ code: 'request_failed' });
        await expect(calls[1]).resolves.toMatchObject({ code: 'request_failed' });
        r.native.emit('onPushToken', { token: IOS_TOKEN });
        await Promise.all(calls);
        const names = bodies(r).flat().map((e) => e.name);
        expect(names).toHaveLength(MAX_QUEUED_CUSTOM_EVENTS);
        expect(names[0]).toBe('e2');
    });
    it('keeps reporting delivery events through the deprecated trackEvent form', async () => {
        const r = rig('ios');
        await r.init();
        await r.client.trackEvent('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'opened');
        expect(r.server.of('/api/v1/sdk/events').map((q) => q.body)).toEqual([{ subscriber: r.server.subscriberId, notification: '01ARZ3NDEKTSV4RRFFQ69G5FAV', type: 'opened' }]);
        expect(r.server.of(EVENTS)).toHaveLength(0);
    });
});
describe('notification attribution', () => {
    it('attaches the notification the user opened to events within 24 hours, not after', async () => {
        const r = rig('ios');
        await r.init();
        await r.client.trackEvent('before');
        r.native.emit('onNotificationOpened', { payload: IOS_PAYLOAD, title: null, body: null, actionId: null });
        await r.settle();
        await r.client.trackEvent('purchase', { sku: 'A-1' }, 9.99);
        r.clock.t += ATTRIBUTION_WINDOW_MS;
        await r.client.trackEvent('edge');
        r.clock.t += 1;
        await r.client.trackEvent('late');
        expect(bodies(r).flat()).toEqual([
            { name: 'before' },
            { name: 'purchase', properties: { sku: 'A-1' }, value: 9.99, notification: OPENED_ID },
            { name: 'edge', notification: OPENED_ID },
            { name: 'late' },
        ]);
    });
    it('uses the most recent open, including one reported through trackNotificationEvent, but not received', async () => {
        const r = rig('ios');
        await r.init();
        r.native.emit('onNotificationOpened', { payload: IOS_PAYLOAD, title: null, body: null, actionId: 'track' });
        await r.client.trackNotificationEvent('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'clicked');
        await r.client.trackNotificationEvent('01BX5ZZKBKACTAV9WEVGEMMVRZ', 'received');
        await r.client.trackEvent('x');
        expect(bodies(r).flat()).toEqual([{ name: 'x', notification: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }]);
    });
    it('remembers the open across launches (persisted) and attributes the tap that launched the app', async () => {
        const first = rig('ios');
        await first.init();
        first.native.emit('onNotificationOpened', { payload: IOS_PAYLOAD, title: null, body: null, actionId: null });
        await first.settle();
        expect(JSON.parse(first.store.items.get('pushee_last_opened_notification'))).toEqual({ id: OPENED_ID, at: first.clock.t });
        first.clock.t += 60 * 60_000;
        const next = rig('ios', { store: first.store, server: first.server, clock: first.clock });
        await next.init();
        await next.client.trackEvent('after_restart');
        expect(bodies(next).flat().at(-1)).toEqual({ name: 'after_restart', notification: OPENED_ID });
    });
    it('does not attribute events that are only queued (the time of tracking counts)', async () => {
        const r = rig('ios');
        r.native.token = null;
        await r.init();
        const early = r.client.trackEvent('early');
        await r.settle();
        r.native.emit('onNotificationOpened', { payload: IOS_PAYLOAD, title: null, body: null, actionId: null });
        const late = r.client.trackEvent('late');
        r.native.emit('onPushToken', { token: IOS_TOKEN });
        await Promise.all([early, late]);
        expect(bodies(r).flat()).toEqual([{ name: 'early' }, { name: 'late', notification: OPENED_ID }]);
    });
});
