'use strict';

/** Live Activities need ActivityKit types declared in Swift; the Cordova SDK rejects every call. */
const { describe, it, expect } = require('./support/expect');
const { rig } = require('./support/harness');
const { PusheeError } = require('../www/errors');
const { DEFAULT_LIVE_ACTIVITY_TYPE } = require('../www/liveActivities');

describe('Live Activities', () => {
  it.each(['ios', 'android'])('reject with unsupported_platform on %s and send nothing', async (platform) => {
    const r = rig(platform);
    await r.init();
    const before = r.server.requests.length;
    const calls = [
      r.client.enterLiveActivity('order-1042', 'DeliveryAttributes', 'ab'.repeat(16)),
      r.client.exitLiveActivity('order-1042'),
      r.client.setPushToStartToken('DeliveryAttributes', 'ab'.repeat(16)),
      r.client.removePushToStartToken('DeliveryAttributes'),
      r.client.setupDefaultLiveActivities(),
    ];
    for (const call of calls) {
      await expect(call).rejects.toBeInstanceOf(PusheeError);
      await expect(call).rejects.toMatchObject({ code: 'unsupported_platform' });
    }
    await r.settle();
    expect(r.server.requests).toHaveLength(before);
  });

  it('keeps the default type name of the other SDKs', () => {
    expect(DEFAULT_LIVE_ACTIVITY_TYPE).toBe('PusheeLiveActivityAttributes');
  });
});
