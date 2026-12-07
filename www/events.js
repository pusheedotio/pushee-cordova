'use strict';

const { PusheeError } = require('./errors');

/** Contract, `POST /api/v1/sdk/devices/{id}/events`: 1 to 50 events per request. */
const MAX_EVENTS_PER_REQUEST = 50;
const MAX_EVENT_PROPERTIES = 20;
const EVENT_PROPERTY_VALUE_MAX_LENGTH = 256;
const MAX_EVENT_VALUE = 1000000000;
/** Events tracked within this time after an open/click carry that notification id (attribution). */
const ATTRIBUTION_WINDOW_MS = 24 * 60 * 60000;
const NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * Client-side check of the contract's event rules. A 422 rejects the whole batch it is in, so an
 * invalid event must never reach the queue: it would take up to 49 valid events down with it.
 */
function validateCustomEvent(name, properties, value) {
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
    throw new PusheeError('invalid_event', 'Event names are 1 to 64 characters from A-Z, a-z, 0-9, _ . : -');
  }
  if (name.toLowerCase().startsWith('pushee_')) {
    throw new PusheeError('invalid_event', 'Event names starting with pushee_ are reserved.');
  }
  if (properties !== undefined && properties !== null) {
    if (typeof properties !== 'object' || Array.isArray(properties)) {
      throw new PusheeError('invalid_event', 'Event properties must be a flat object.');
    }
    const keys = Object.keys(properties);
    if (keys.length > MAX_EVENT_PROPERTIES) {
      throw new PusheeError('invalid_event', `At most ${MAX_EVENT_PROPERTIES} properties per event.`);
    }
    for (const key of keys) {
      if (!NAME_PATTERN.test(key)) {
        throw new PusheeError('invalid_event', 'Property keys are 1 to 64 characters from A-Z, a-z, 0-9, _ . : -');
      }
      const v = properties[key];
      if (v === null || typeof v === 'boolean') continue;
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) throw new PusheeError('invalid_event', 'Property values must be finite numbers.');
        continue;
      }
      if (typeof v === 'string') {
        if (v.length > EVENT_PROPERTY_VALUE_MAX_LENGTH) {
          throw new PusheeError('invalid_event', `Property values are at most ${EVENT_PROPERTY_VALUE_MAX_LENGTH} characters.`);
        }
        continue;
      }
      throw new PusheeError('invalid_event', 'Property values are strings, numbers, booleans or null (no nested objects or arrays).');
    }
  }
  if (value !== undefined && value !== null) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_EVENT_VALUE) {
      throw new PusheeError('invalid_event', `The event value must be a finite number between -${MAX_EVENT_VALUE} and ${MAX_EVENT_VALUE}.`);
    }
  }
}

/** Builds the wire form of one event; empty or missing optional fields are omitted. */
function buildCustomEvent(name, properties, value, notification) {
  const event = { name };
  if (properties !== undefined && properties !== null && Object.keys(properties).length > 0) event.properties = Object.assign({}, properties);
  if (value !== undefined && value !== null) event.value = value;
  if (notification !== null && notification !== undefined) event.notification = notification;
  return event;
}

module.exports = {
  MAX_EVENTS_PER_REQUEST,
  MAX_EVENT_PROPERTIES,
  EVENT_PROPERTY_VALUE_MAX_LENGTH,
  MAX_EVENT_VALUE,
  ATTRIBUTION_WINDOW_MS,
  validateCustomEvent,
  buildCustomEvent,
};
