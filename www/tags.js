'use strict';

const { PusheeError } = require('./errors');

const MAX_TAGS_PER_REQUEST = 100;
const TAG_KEY_MAX_LENGTH = 64;
const TAG_VALUE_MAX_LENGTH = 256;
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * Client-side check of the contract's tag rules, so an obviously wrong call fails at once instead
 * of as a 422 after a network round trip. The server stays the authority (the 100-tags-per-device
 * total is counted there, after the merge).
 */
function validateTags(tags) {
  if (tags === null || typeof tags !== 'object' || Array.isArray(tags)) {
    throw new PusheeError('invalid_tags', 'Tags must be an object.');
  }
  const keys = Object.keys(tags);
  if (keys.length === 0) {
    throw new PusheeError('invalid_tags', 'At least one tag is required.');
  }
  if (keys.length > MAX_TAGS_PER_REQUEST) {
    throw new PusheeError('invalid_tags', `At most ${MAX_TAGS_PER_REQUEST} tags per call.`);
  }
  for (const key of keys) {
    if (!KEY_PATTERN.test(key)) {
      throw new PusheeError('invalid_tags', 'Tag keys are 1 to 64 characters from A-Z, a-z, 0-9, _ . : -');
    }
    if (key.toLowerCase().startsWith('pushee_')) {
      throw new PusheeError('invalid_tags', 'Tag keys starting with pushee_ are reserved.');
    }
    const value = tags[key];
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new PusheeError('invalid_tags', 'Tag values must be finite numbers.');
      continue;
    }
    if (typeof value !== 'string') {
      throw new PusheeError('invalid_tags', 'Tag values are strings, numbers, booleans or null.');
    }
    if (value.trim().length > TAG_VALUE_MAX_LENGTH) {
      throw new PusheeError('invalid_tags', `Tag values are at most ${TAG_VALUE_MAX_LENGTH} characters.`);
    }
    if (value.includes('\u0000')) {
      throw new PusheeError('invalid_tags', 'Tag values may not contain NUL bytes.');
    }
  }
}

module.exports = { MAX_TAGS_PER_REQUEST, TAG_KEY_MAX_LENGTH, TAG_VALUE_MAX_LENGTH, validateTags };
