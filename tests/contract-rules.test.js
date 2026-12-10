'use strict';

/**
 * Replays contract-rules.json, the canonical SDK contract fixtures (sdks/contract in the Pushee
 * repository, where the server test replays the same cases against the real API): retry rules,
 * tag and event validation, push payload parsing and launch URL safety.
 */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const { describe, it } = require('./support/expect');
const { loadContractExamples } = require('./support/contract');
const { validateCustomEvent } = require('../www/events');
const { classify, send } = require('../www/http');
const { parseAndroidPayload, parseIosPayload, safeLaunchUrl } = require('../www/payload');
const { validateTags } = require('../www/tags');

const rules = JSON.parse(readFileSync(join(__dirname, 'contract-rules.json'), 'utf8'));
const examples = loadContractExamples().examples;

/** The SDK's outcome kinds, in the fixture's words. */
const OUTCOMES = { ok: 'success', retry: 'retry', unauthenticated: 'unauthenticated', limit: 'plan_limit', fail: 'fail' };

describe('contract fixtures: retry rules', () => {
  for (const c of rules.retry.cases) {
    it(c.name, async () => {
      const outcome =
        c.status === null
          ? await send(() => Promise.reject(new Error('offline')), 'pk_test', { method: 'POST', path: '/api/v1/sdk/ping' })
          : classify(c.status, c.body_example !== undefined ? examples[c.body_example] : null, c.retry_after === undefined ? null : c.retry_after);
      assert.equal(OUTCOMES[outcome.kind], c.outcome);
      if (outcome.kind === 'retry') assert.equal(outcome.retryAfterSeconds, c.retry_after_seconds === undefined ? null : c.retry_after_seconds);
      if (outcome.kind === 'limit') assert.equal(outcome.code, c.code);
    });
  }
});

describe('contract fixtures: tag validation', () => {
  for (const c of rules.tags.cases) {
    it(c.name, () => {
      const run = () => validateTags(c.tags);
      if (c.valid) assert.doesNotThrow(run);
      else assert.throws(run);
    });
  }
});

describe('contract fixtures: custom event validation', () => {
  for (const c of rules.events.cases) {
    it(c.name, () => {
      const run = () => validateCustomEvent(c.event.name, c.event.properties, c.event.value);
      if (c.valid) assert.doesNotThrow(run);
      else assert.throws(run);
    });
  }
});

describe('contract fixtures: push payloads', () => {
  function expectParsed(parsed, c) {
    const { data, ...exact } = c.expect;
    assert.deepEqual(
      {
        notification_id: parsed.notificationId,
        title: parsed.title,
        body: parsed.body,
        image: parsed.imageUrl,
        actions: parsed.actions,
        launch_url: parsed.launchUrl,
        silent: parsed.silent,
      },
      exact,
    );
    for (const [key, value] of Object.entries(data)) assert.equal(parsed.data[key], value, `data.${key}`);
  }

  for (const c of rules.payloads.cases) {
    it(`parses the iOS payload of ${c.name}`, () => {
      expectParsed(parseIosPayload(c.ios, null, null), c);
    });

    it(`parses the Android payload of ${c.name}`, () => {
      // The native layer hands over the data map and, for a shown notification, its title and body.
      const notification = c.android.notification || {};
      expectParsed(parseAndroidPayload(c.android.data, notification.title || null, notification.body || null), c);
    });
  }
});

describe('contract fixtures: launch URLs', () => {
  for (const c of rules.launch_urls.cases) {
    it(c.url, () => {
      assert.equal(safeLaunchUrl(c.url) !== null, c.safe);
    });
  }
});
