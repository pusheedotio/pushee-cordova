'use strict';

/**
 * The JS layer over a mocked `cordova.exec`: the adapter in www/native.js and the public
 * `window.Pushee` object from www/pushee.js, end to end against the fake server.
 */
const Module = require('node:module');

const { describe, it, expect } = require('./support/expect');
const { loadContractExamples } = require('./support/contract');
const { FakeServer, IOS_TOKEN } = require('./support/harness');
const { createNativeModule } = require('../www/native');

const contract = loadContractExamples();

/** The native side of the plugin as JS sees it through cordova.exec. */
class FakeExec {
  constructor(platform) {
    this.platform = platform || 'ios';
    this.calls = [];
    this.secure = new Map();
    this.pending = [];
    this.channel = null;
    this.permission = 'granted';
    this.token = this.platform === 'ios' ? IOS_TOKEN : 'fcm-token';
    this.exec = (success, failure, service, action, args) => {
      this.calls.push({ service, action, args });
      if (service !== 'Pushee') return failure('Class not found');
      const ok = (v) => setImmediate(() => success(v));
      switch (action) {
        case 'getDeviceInfo':
          return ok({
            platform: this.platform,
            appIdentifier: 'com.acme.app',
            timezone: 'Europe/Berlin',
            language: 'de-DE',
            country: 'DE',
            apnsEnvironment: this.platform === 'ios' ? 'sandbox' : null,
            appVersion: '2.0.0',
            osVersion: '17.4.1',
            deviceModel: 'iPhone15,2',
          });
        case 'getPermissionStatus':
        case 'requestPermission':
          return ok(this.permission);
        case 'getPushToken':
          return ok(this.token);
        case 'deletePushToken':
          return ok(null);
        case 'takePendingEvents': {
          const p = this.pending;
          this.pending = [];
          return ok(p);
        }
        case 'secureGet':
          return ok(this.secure.has(args[0]) ? this.secure.get(args[0]) : null);
        case 'secureSet':
          this.secure.set(args[0], args[1]);
          return ok(null);
        case 'secureDelete':
          this.secure.delete(args[0]);
          return ok(null);
        case 'openUrl':
          return ok(null);
        case 'subscribe':
          this.channel = success;
          return undefined;
        default:
          return setImmediate(() => failure({ code: 'unknown_action', message: `Unknown action ${action}` }));
      }
    };
  }

  /** Native → JS over the keepCallback channel. */
  emit(event, data) {
    if (this.channel === null) throw new Error('JS has not subscribed');
    this.channel({ event, data });
  }
}

async function tick(n = 10) {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

describe('native adapter (www/native.js)', () => {
  it('waits for deviceready before the first exec', async () => {
    const fake = new FakeExec();
    let fire;
    const ready = new Promise((r) => {
      fire = r;
    });
    const native = createNativeModule(fake.exec, ready);
    const info = native.getDeviceInfo();
    await tick();
    expect(fake.calls).toHaveLength(0);
    fire();
    await expect(info).resolves.toMatchObject({ platform: 'ios', appIdentifier: 'com.acme.app' });
    expect(fake.calls.map((c) => c.action)).toEqual(['getDeviceInfo']);
  });

  it('maps each call to a Pushee action with its arguments', async () => {
    const fake = new FakeExec();
    const native = createNativeModule(fake.exec, Promise.resolve());
    await native.secureSet('k', 'v');
    await expect(native.secureGet('k')).resolves.toBe('v');
    await native.secureDelete('k');
    await expect(native.secureGet('k')).resolves.toBeNull();
    await expect(native.getPushToken()).resolves.toBe(IOS_TOKEN);
    fake.token = '';
    await expect(native.getPushToken()).resolves.toBeNull();
    await expect(native.takePendingEvents()).resolves.toEqual([]);
    expect(fake.calls.map((c) => [c.service, c.action, c.args])).toEqual([
      ['Pushee', 'secureSet', ['k', 'v']],
      ['Pushee', 'secureGet', ['k']],
      ['Pushee', 'secureDelete', ['k']],
      ['Pushee', 'secureGet', ['k']],
      ['Pushee', 'getPushToken', []],
      ['Pushee', 'getPushToken', []],
      ['Pushee', 'takePendingEvents', []],
    ]);
  });

  it('maps openUrl to the openUrl action with the URL', async () => {
    const fake = new FakeExec('android');
    const native = createNativeModule(fake.exec, Promise.resolve());
    await expect(native.openUrl('https://acme.com/orders/1042')).resolves.toBeUndefined();
    expect(fake.calls.map((c) => [c.service, c.action, c.args])).toEqual([['Pushee', 'openUrl', ['https://acme.com/orders/1042']]]);
  });

  it('turns a native error into an Error with its code', async () => {
    const fake = new FakeExec();
    const native = createNativeModule((s, f, svc) => fake.exec(s, f, svc, 'nope', []), Promise.resolve());
    await expect(native.getDeviceInfo()).rejects.toMatchObject({ code: 'unknown_action' });
  });

  it('opens one subscribe channel and dispatches events by name', async () => {
    const fake = new FakeExec();
    const native = createNativeModule(fake.exec, Promise.resolve());
    const tokens = [];
    const opened = [];
    native.addListener('onPushToken', (e) => tokens.push(e.token));
    const sub = native.addListener('onNotificationOpened', (e) => opened.push(e.actionId));
    await tick();
    expect(fake.calls.filter((c) => c.action === 'subscribe')).toHaveLength(1);
    fake.emit('onPushToken', { token: 'abc' });
    fake.emit('onNotificationOpened', { payload: {}, title: null, body: null, actionId: 'track' });
    sub.remove();
    fake.emit('onNotificationOpened', { payload: {}, title: null, body: null, actionId: 'again' });
    fake.emit('unknownEvent', {});
    expect(tokens).toEqual(['abc']);
    expect(opened).toEqual(['track']);
  });
});

describe('window.Pushee (www/pushee.js) over cordova.exec', () => {
  function loadPushee(fake, server) {
    const originalLoad = Module._load;
    Module._load = function load(request, parent, isMain) {
      if (request === 'cordova/exec') return fake.exec;
      return originalLoad.call(this, request, parent, isMain);
    };
    const path = require.resolve('../www/pushee');
    delete require.cache[path];
    for (const key of Object.keys(require.cache)) if (key.includes('/www/')) delete require.cache[key];
    globalThis.fetch = server.fetch;
    try {
      return require('../www/pushee');
    } finally {
      Module._load = originalLoad;
    }
  }

  it('registers with the secret it stored through secureSet, then reports a tap as clicked', async () => {
    const fake = new FakeExec('ios');
    const server = new FakeServer();
    fake.pending = [{ kind: 'opened', payload: contract.examples['payload-ios'], title: 'Order shipped', body: null, actionId: 'track' }];
    const Pushee = loadPushee(fake, server);
    const opened = [];
    Pushee.addNotificationOpenedListener((e) => opened.push(e));
    await Pushee.init({ appKey: 'pk_test_app_key_0123456789', logLevel: 'silent' });
    await Pushee.flush();
    await tick();
    await Pushee.flush();

    const [registration] = server.of('/api/v1/sdk/devices');
    expect(registration.body.device_secret).toBe(fake.secure.get('pushee_device_secret'));
    expect(registration.body).toMatchObject({ platform: 'ios', token: IOS_TOKEN, app_version: '2.0.0', device_model: 'iPhone15,2', sdk_version: Pushee.SDK_VERSION });
    expect(Pushee.getSubscriberId()).toBe(server.subscriberId);
    expect(fake.secure.get('pushee_subscriber_id')).toBe(server.subscriberId);
    expect(server.of('/api/v1/sdk/events')[0].body).toEqual({ subscriber: server.subscriberId, notification: '01jc5x3k9m2v7n4q8r6t0y1zab', type: 'clicked', action: 'track' });
    expect(opened).toHaveLength(1);
    expect(opened[0].actionId).toBe('track');
    // The subscribe channel was opened before the buffered events were taken (never lost, never doubled).
    const actions = fake.calls.map((c) => c.action);
    expect(actions.indexOf('subscribe')).toBeLessThan(actions.indexOf('takePendingEvents'));

    // A new token from the native side registers again with the same secret.
    fake.emit('onPushToken', { token: 'b'.repeat(64) });
    await tick();
    await Pushee.flush();
    const regs = server.of('/api/v1/sdk/devices');
    expect(regs).toHaveLength(2);
    expect(regs[1].body.device_secret).toBe(registration.body.device_secret);
  });

  it('opens the launch URL of a body tap that launched the app through the openUrl action', async () => {
    const fake = new FakeExec('android');
    const server = new FakeServer();
    const android = contract.examples['payload-android'];
    fake.pending = [{ kind: 'opened', payload: { ...android.data, pushee_url: 'https://acme.com/orders/1042' }, title: 'Order shipped', body: null, actionId: null }];
    const Pushee = loadPushee(fake, server);
    const opened = [];
    Pushee.addNotificationOpenedListener((e) => opened.push(e));
    await Pushee.init({ appKey: 'pk_test_app_key_0123456789', logLevel: 'silent' });
    await tick();
    await Pushee.flush();
    expect(fake.calls.filter((c) => c.action === 'openUrl').map((c) => c.args)).toEqual([['https://acme.com/orders/1042']]);
    expect(opened[0].notification.launchUrl).toBe('https://acme.com/orders/1042');
    expect(opened[0].notification.data.pushee_url).toBe('https://acme.com/orders/1042');
    expect(server.of('/api/v1/sdk/events').map((e) => e.body.type)).toEqual(['clicked']);
  });

  it('exposes the Expo-shaped API and rejects Live Activities with unsupported_platform', async () => {
    const Pushee = loadPushee(new FakeExec('android'), new FakeServer());
    for (const name of [
      'init',
      'setConsentGiven',
      'isConsentGiven',
      'requestPermission',
      'login',
      'logout',
      'setTags',
      'removeTags',
      'trackEvent',
      'trackNotificationEvent',
      'enterLiveActivity',
      'exitLiveActivity',
      'setPushToStartToken',
      'removePushToStartToken',
      'setupDefaultLiveActivities',
      'addNotificationReceivedListener',
      'addNotificationOpenedListener',
      'getSubscriberId',
      'flush',
    ]) {
      expect(typeof Pushee[name]).toBe('function');
    }
    await expect(Pushee.login('user-42')).rejects.toMatchObject({ code: 'not_initialized' });
    await expect(Pushee.enterLiveActivity('order-1', 'DeliveryAttributes', 'ab'.repeat(16))).rejects.toMatchObject({ code: 'unsupported_platform' });
    await expect(Pushee.init({ appKey: '' })).rejects.toBeInstanceOf(Pushee.PusheeError);
  });
});

describe('Cordova specifics', () => {
  const { rig } = require('./support/harness');

  it('does not retry a 403 Origin not allowed and explains it in the log', async () => {
    const r = rig('android');
    r.server.once('/api/v1/sdk/devices', { status: 403, body: { message: 'Origin not allowed.' } });
    await r.init();
    await expect(r.client.setTags({ plan: 'pro' })).rejects.toMatchObject({ code: 'request_failed', status: 403 });
    expect(r.clock.timers).toHaveLength(0);
    expect(r.server.of('/api/v1/sdk/devices')).toHaveLength(1);
    expect(r.logs.some((l) => l.level === 'error' && l.message.includes('without websites'))).toBe(true);
  });
});
