'use strict';

const { describe, it, expect, jest } = require('./support/expect');
/**
 * Privacy consent mode (`init({ consentRequired: true })` + `setConsentGiven`): nothing is sent or
 * stored for sending before consent, identity and tag calls are replayed after it, revoking stops
 * every request and keeps the device secret.
 */
const { IOS_TOKEN, rig } = require('./support/harness');
const { PusheeError } = require('../www/errors');
describe('privacy consent', () => {
    it('sends and stores nothing before consent', async () => {
        const r = rig('ios');
        await r.init({ consentRequired: true });
        r.native.emit('onPushToken', { token: 'b'.repeat(64) });
        r.native.emit('onNotificationReceived', { payload: { pushee: { id: 'n1' } }, title: null, body: null, actionId: null });
        r.native.emit('onForeground', {});
        await r.client.trackEvent('n1', 'opened');
        await r.settle();
        expect(r.server.requests).toEqual([]);
        expect(r.store.items.has('pushee_device_secret')).toBe(false);
        expect(r.store.items.has('pushee_device_id')).toBe(false);
        expect(r.client.isConsentGiven()).toBe(false);
        expect(r.client.getSubscriberId()).toBeNull();
    });
    it('keeps login and tags in memory and replays them after consent', async () => {
        const r = rig('ios');
        await r.init({ consentRequired: true });
        const login = r.client.login('user-42');
        const tags = r.client.setTags({ plan: 'pro' });
        // Invalid input still fails at once.
        await expect(r.client.setTags({ pushee_x: '1' })).rejects.toBeInstanceOf(PusheeError);
        await r.settle();
        expect(r.server.requests).toEqual([]);
        expect(r.store.items.has('pushee_external_id')).toBe(false);
        await r.client.setConsentGiven(true);
        await expect(login).resolves.toMatchObject({ externalId: 'user-42' });
        await expect(tags).resolves.toEqual({ plan: 'pro' });
        await r.settle();
        const paths = r.server.requests.map((q) => q.path);
        expect(paths[0]).toBe('/api/v1/sdk/devices');
        expect(paths).toEqual(expect.arrayContaining([expect.stringMatching(/identity$/), expect.stringMatching(/tags$/)]));
        expect(r.store.items.get('pushee_consent_given')).toBe('1');
        expect(r.client.isConsentGiven()).toBe(true);
    });
    it('drops custom events until consent (Live Activities are unsupported either way)', async () => {
        const r = rig('ios');
        await r.init({ consentRequired: true });
        await r.client.trackEvent('purchase', { sku: 'A-1' }, 9.99);
        await expect(r.client.enterLiveActivity('order-42', 'DeliveryAttributes', 'ab'.repeat(16))).rejects.toMatchObject({ code: 'unsupported_platform' });
        await r.settle();
        expect(r.server.requests).toEqual([]);
        await r.client.setConsentGiven(true);
        await r.settle();
        const paths = r.server.requests.map((q) => q.path);
        expect(paths.some((path) => path.includes('live-activities'))).toBe(false);
        expect(paths.some((path) => path.endsWith('/events'))).toBe(false);
    });
    it('remembers consent across launches', async () => {
        const first = rig('ios');
        await first.client.setConsentGiven(true); // before init is fine
        await first.init({ consentRequired: true });
        expect(first.server.of('/api/v1/sdk/devices')).toHaveLength(1);
        const next = rig('ios', { store: first.store, server: first.server });
        await next.init({ consentRequired: true });
        expect(first.server.of('/api/v1/sdk/devices')).toHaveLength(2);
    });
    it('revoking stops every request and keeps the secret; consent again resumes as the same device', async () => {
        const r = rig('ios');
        await r.init({ consentRequired: true });
        await r.client.setConsentGiven(true);
        await r.settle();
        const secret = r.store.items.get('pushee_device_secret');
        expect(secret).toBeDefined();
        const before = r.server.requests.length;
        await r.client.setConsentGiven(false);
        r.native.emit('onPushToken', { token: 'c'.repeat(64) });
        r.native.permission = 'denied';
        r.native.emit('onForeground', {});
        await r.client.trackEvent('n1', 'opened');
        const tags = r.client.setTags({ plan: 'free' });
        await r.settle();
        expect(r.server.requests).toHaveLength(before);
        expect(r.store.items.get('pushee_device_secret')).toBe(secret);
        expect(r.store.items.get('pushee_consent_given')).toBe('0');
        await r.client.setConsentGiven(true);
        await expect(tags).resolves.toEqual({ plan: 'free' });
        await r.settle();
        const regs = r.server.of('/api/v1/sdk/devices');
        const last = regs.at(-1).body;
        expect(last.device_secret).toBe(secret);
        expect(last.token).toBe('c'.repeat(64));
        expect(r.server.of('/api/v1/sdk/events')).toHaveLength(0);
    });
    it('changes nothing without consentRequired', async () => {
        const r = rig('ios');
        await r.init();
        expect(r.client.isConsentGiven()).toBe(true);
        expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(1);
        expect(r.server.of('/api/v1/sdk/devices')[0].body.token).toBe(IOS_TOKEN);
    });
});
