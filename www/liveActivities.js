'use strict';

const { PusheeError } = require('./errors');

/**
 * Live Activities need ActivityKit types declared in Swift inside the app, which a Cordova
 * plugin cannot bridge. Every Live Activity method rejects with `unsupported_platform`
 * on both platforms; register Live Activity tokens from native Swift code with the Pushee
 * Swift SDK instead (docs/live-activities.md).
 */
const DEFAULT_LIVE_ACTIVITY_TYPE = 'PusheeLiveActivityAttributes';

function unsupported() {
  return Promise.reject(
    new PusheeError('unsupported_platform', 'Live Activities are not available in the Cordova SDK; use the Pushee Swift SDK from native code.'),
  );
}

module.exports = { DEFAULT_LIVE_ACTIVITY_TYPE, unsupported };
