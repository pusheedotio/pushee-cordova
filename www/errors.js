'use strict';

/**
 * Error codes: not_initialized, invalid_tags, invalid_event, invalid_argument, unauthenticated,
 * subscriber_limit_reached, not_registered, request_failed, storage_failed, unsupported_platform
 * (Live Activities: Cordova has no ActivityKit bridge).
 */
class PusheeError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {number|null} [status] HTTP status when the error came from the server.
   * @param {string[]} [fields] Field names from a 422 `errors` object (never the submitted values).
   */
  constructor(code, message, status, fields) {
    super(message);
    this.name = 'PusheeError';
    this.code = code;
    this.status = status === undefined ? null : status;
    this.fields = fields === undefined ? [] : fields;
  }
}

module.exports = { PusheeError };
