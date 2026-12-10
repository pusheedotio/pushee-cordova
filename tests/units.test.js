'use strict';

const { readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const { describe, it, expect } = require('./support/expect');
const { CONTRACT_PATH, contractAvailable, FIXTURE_PATH, loadContractExamples, parseContract } = require('./support/contract');
const { MemoryStore } = require('./support/harness');
const { base64url, generateDeviceSecret, loadOrCreateCredentials, randomUUID } = require('../www/storage');
const { validateTags } = require('../www/tags');
const { SDK_VERSION } = require('../www/version');

const ROOT = join(__dirname, '..');

describe('android messaging service', () => {
  // The Kotlin service has no JVM test harness here, so its silent-push guard is checked in source:
  // a silent push (no `notification` block, `pushee_silent`) must show nothing (contract, push options).
  it('returns before show() for a silent push or one without title and body', () => {
    const source = readFileSync(join(ROOT, 'src', 'android', 'PusheeMessagingService.kt'), 'utf8');
    const received = source.slice(source.indexOf('override fun onMessageReceived'), source.indexOf('companion object'));
    expect(received).toMatch(/if \(data\["pushee_silent"\] == "true" \|\| \(title == null && body == null\)\) return\s*show\(this,/);
  });
});

// The Kotlin / Swift / Objective-C sources have no test harness in this package: their payload
// handling is checked in source (the decision logic itself lives in www/payload.js and is unit-tested).
const read = (...parts) => readFileSync(join(ROOT, 'src', ...parts), 'utf8');
const between = (source, from, to) => source.slice(source.indexOf(from), to === undefined ? undefined : source.indexOf(to, source.indexOf(from)));
const JS_UNSAFE = require('node:fs').readFileSync(join(ROOT, 'www', 'payload.js'), 'utf8').match(/UNSAFE_SCHEMES = \[([^\]]*)\]/)[1].match(/'([a-z]+)'/g).map((q) => q.slice(1, -1)).sort();

describe('android display options (PusheeMessagingService.show)', () => {
  const source = read('android', 'PusheeMessagingService.kt');
  const show = between(source, 'fun show(', 'fun groupSummaryTag');

  it('reports received (with the data) before skipping a silent push', () => {
    const received = between(source, 'override fun onMessageReceived', 'companion object');
    expect(received.indexOf('PusheeHub.emitReceived(data, title, body)')).toBeGreaterThan(-1);
    expect(received.indexOf('PusheeHub.emitReceived(')).toBeLessThan(received.indexOf('data["pushee_silent"] == "true"'));
  });

  it('sets the large icon from pushee_large_icon: an https download with a short timeout, else a drawable name', () => {
    expect(show).toMatch(/largeIcon\(context, data\["pushee_large_icon"\]\)\?\.let \{ builder\.setLargeIcon\(it\) \}/);
    const icon = between(source, 'private fun largeIcon(', 'private fun drawableBitmap(');
    expect(icon).toMatch(/startsWith\("https:\/\/", ignoreCase = true\)\) downloadBitmap\(value\) else drawableBitmap\(context, value\)/);
    expect(icon).toMatch(/catch \(e: Exception\) \{\s*null/);
    expect(source).toMatch(/resources\.getIdentifier\(name, "drawable", context\.packageName\)/);
    const download = between(source, 'private fun downloadBitmap(');
    expect(download).toMatch(/connectTimeout = ICON_TIMEOUT_MS/);
    expect(download).toMatch(/readTimeout = ICON_TIMEOUT_MS/);
    expect(source).toMatch(/ICON_TIMEOUT_MS = 5000/);
  });

  it('groups by pushee_group and posts a summary once the group has more than one notification', () => {
    expect(show).toMatch(/val group = data\["pushee_group"\]\?\.takeIf \{ it\.isNotEmpty\(\) \}/);
    expect(show).toMatch(/if \(group != null\) builder\.setGroup\(group\)/);
    expect(show).toMatch(/notify\(tag, notificationId, builder\.build\(\)\)\s*if \(group != null\) showGroupSummary\(context, channel, group, data\["pushee_group_summary"\]\)/);
    const summary = between(source, 'private fun showGroupSummary(', 'private fun largeIcon(');
    expect(summary).toMatch(/Build\.VERSION_CODES\.M\) return/);
    expect(summary).toMatch(/manager\.activeNotifications\.count/);
    expect(summary).toMatch(/if \(active < 2\) return/);
    expect(summary).toMatch(/\.setGroupSummary\(true\)/);
    expect(summary).toMatch(/NotificationCompat\.InboxStyle\(\)/);
    expect(summary).toMatch(/style\.setSummaryText\(text\)/);
    expect(summary).toMatch(/notify\(summaryTag, summaryTag\.hashCode\(\), builder\.build\(\)\)/);
    expect(source).toMatch(/fun groupSummaryTag\(group: String\): String = "pushee_group:\$group"/);
  });
});

describe('launch URL (native)', () => {
  it('Android opens it with Intent.ACTION_VIEW after the same scheme check as JS', () => {
    const plugin = read('android', 'PusheePlugin.kt');
    expect(plugin).toMatch(/"openUrl" -> openUrl\(args\.optString\(0, ""\), callbackContext\)/);
    const open = between(plugin, 'private fun openUrl(', '// Device and permission');
    expect(open).toMatch(/if \(!PusheeHub\.isOpenableUrl\(url\)\) return fail\(callbackContext, "invalid_argument"\)/);
    expect(open).toMatch(/Intent\(Intent\.ACTION_VIEW, Uri\.parse\(url\)\)/);
    expect(open).toMatch(/ActivityNotFoundException/);
    const hub = read('android', 'PusheeHub.kt');
    const kotlinUnsafe = hub.match(/UNSAFE_SCHEMES = setOf\(([^)]*)\)/)[1].match(/"([a-z]+)"/g).map((q) => q.slice(1, -1)).sort();
    expect(kotlinUnsafe).toEqual(JS_UNSAFE);
  });

  it('Android keeps pushee_url in the tap extras (all data keys are copied)', () => {
    const source = read('android', 'PusheeMessagingService.kt');
    expect(source).toMatch(/for \(\(key, value\) in data\) launch\.putExtra\(key, value\)/);
    const hub = read('android', 'PusheeHub.kt');
    expect(hub).toMatch(/private val MARKERS = setOf\(EXTRA_OPENED, EXTRA_ACTION_ID, EXTRA_TITLE, EXTRA_BODY, EXTRA_NOTIFICATION_TAG\)/);
  });

  it('iOS opens it with UIApplication.open after the same scheme check as JS', () => {
    const plugin = read('ios', 'PusheePlugin.swift');
    expect(plugin).toMatch(/@objc\(openUrl:\)/);
    expect(plugin).toMatch(/let url = PusheePlugin\.openableURL\(raw\) else \{\s*return fail\(command, "invalid_argument"\)/);
    expect(plugin).toMatch(/UIApplication\.shared\.open\(url, options: \[:\]\)/);
    const swiftUnsafe = plugin.match(/unsafeSchemes: Set<String> = \[([^\]]*)\]/)[1].match(/"([a-z]+)"/g).map((q) => q.slice(1, -1)).sort();
    expect(swiftUnsafe).toEqual(JS_UNSAFE);
  });
});

describe('iOS background (silent) push', () => {
  it('forwards application:didReceiveRemoteNotification:fetchCompletionHandler: to the hub', () => {
    const category = read('ios', 'CDVAppDelegate+Pushee.m');
    expect(category).toMatch(/didReceiveRemoteNotification:\(NSDictionary \*\)userInfo\s*fetchCompletionHandler:/);
    expect(category).toMatch(/NSSelectorFromString\(@"didReceiveRemoteNotification:completionHandler:"\)/);
    // Without the hub the completion handler still runs.
    expect(category).toMatch(/completionHandler\(UIBackgroundFetchResultNoData\);\s*return;/);
  });

  it('routes only Pushee silent pushes to received and always calls the completion handler', () => {
    const hub = read('ios', 'PusheeNotificationHub.swift');
    expect(hub).toMatch(/@objc\(didReceiveRemoteNotification:completionHandler:\)/);
    const handler = between(hub, 'func didReceiveRemoteNotification(', 'private static let backgroundGrace');
    expect(handler).toMatch(/guard Self\.isPushee\(userInfo\), Self\.isSilent\(userInfo\) else \{\s*completionHandler\(\.noData\)\s*return/);
    expect(handler).toMatch(/emit\("onNotificationReceived", body, buffered: true, kind: "received"\)/);
    expect(handler).toMatch(/completionHandler\(\.newData\)/);
    const silent = between(hub, 'static func isSilent(', '// MARK: - UNUserNotificationCenterDelegate');
    expect(silent).toMatch(/available == 1 && aps\["alert"\] == nil/);
  });
});

describe('package', () => {
  it('sends the package and plugin.xml version as sdk_version', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const pluginXml = readFileSync(join(ROOT, 'plugin.xml'), 'utf8');
    expect(SDK_VERSION).toBe(pkg.version);
    expect(pluginXml).toMatch(new RegExp(`<plugin[^>]*\\sversion="${SDK_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    expect(pluginXml).toMatch(new RegExp(`<plugin[^>]*\\sid="${pkg.cordova.id}"`));
    expect(SDK_VERSION).toMatch(/^[0-9A-Za-z.+_-]{1,32}$/);
  });

  it('lists every www/*.js file as a js-module, and only the entry clobbers window.Pushee', () => {
    const pluginXml = readFileSync(join(ROOT, 'plugin.xml'), 'utf8');
    const modules = [...pluginXml.matchAll(/<js-module src="www\/([^"]+)" name="([^"]+)"\s*(\/>|>([\s\S]*?)<\/js-module>)/g)];
    const files = readdirSync(join(ROOT, 'www')).filter((f) => f.endsWith('.js')).sort();
    expect(modules.map((m) => m[1]).sort()).toEqual(files);
    for (const m of modules) {
      // localRequire('./client') resolves to `<plugin id>.client`: the module name must be the file name.
      expect(m[2]).toBe(m[1].replace(/\.js$/, ''));
      const clobbers = /<clobbers /.test(m[4] || '');
      expect(clobbers).toBe(m[1] === 'pushee.js');
    }
    expect(pluginXml).toContain('<clobbers target="Pushee" />');
  });

  it('only requires flat sibling modules (cordova module ids) or cordova/exec', () => {
    for (const file of readdirSync(join(ROOT, 'www'))) {
      const src = readFileSync(join(ROOT, 'www', file), 'utf8');
      for (const [, id] of src.matchAll(/require\('([^']+)'\)/g)) {
        expect(/^\.\/[A-Za-z]+$/.test(id) || id === 'cordova/exec').toBe(true);
      }
    }
  });
});

describe('contract fixture', () => {
  // tests/contract-examples.json is the same copy of the example blocks of docs/sdk-contract.md that
  // every client SDK tests against (canonical: sdks/contract/fixtures). Inside the monorepo this
  // fails when the copy is stale. Refresh every copy with: node sdks/contract/sync.mjs
  const maybe = contractAvailable() ? it : it.skip;
  maybe('equals the example blocks of docs/sdk-contract.md', () => {
    const fresh = parseContract(readFileSync(CONTRACT_PATH, 'utf8'));
    if (process.env.UPDATE_CONTRACT_FIXTURES === '1') {
      writeFileSync(FIXTURE_PATH, JSON.stringify(fresh, null, 2) + '\n');
    }
    expect(loadContractExamples()).toEqual(fresh);
  });
});

describe('device secret', () => {
  it('encodes base64url without padding', () => {
    expect(base64url(new Uint8Array([0xfb, 0xff]))).toBe('-_8');
    expect(base64url(new Uint8Array([102, 111, 111, 98, 97, 114]))).toBe('Zm9vYmFy');
  });

  it('never returns a secret with fewer than 8 distinct characters', () => {
    let calls = 0;
    const secret = generateDeviceSecret((n) => (++calls === 1 ? new Uint8Array(n) : new Uint8Array(n).map((_, i) => i * 7)));
    expect(calls).toBe(2);
    expect(new Set(secret).size).toBeGreaterThanOrEqual(8);
  });

  it('uses crypto.getRandomValues for a 43-character secret', () => {
    const secret = generateDeviceSecret();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('builds a version 4 UUID from getRandomValues when crypto.randomUUID is missing', () => {
    const original = globalThis.crypto.randomUUID;
    try {
      Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true, writable: true });
      const id = randomUUID();
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      Object.defineProperty(globalThis.crypto, 'randomUUID', { value: original, configurable: true, writable: true });
    }
  });

  it('keeps an existing secret and device id', async () => {
    const store = new MemoryStore();
    const a = await loadOrCreateCredentials(store);
    const b = await loadOrCreateCredentials(store);
    expect(b).toEqual(a);
    expect(a.deviceId).toMatch(/^[A-Za-z0-9-]{8,64}$/);
  });
});

describe('tag validation', () => {
  const many = {};
  for (let i = 0; i < 101; i++) many[`k${i}`] = 'v';
  it.each([
    [{}, 'empty'],
    [many, 'more than 100 keys'],
    [{ 'bad key': 'v' }, 'space in key'],
    [{ ['k'.repeat(65)]: 'v' }, 'key too long'],
    [{ PUSHEE_x: 'v' }, 'reserved prefix, any case'],
    [{ k: 'v'.repeat(257) }, 'value too long'],
    [{ k: { nested: true } }, 'nested object'],
    [{ k: ['a'] }, 'array'],
    [{ k: Number.NaN }, 'NaN'],
    [{ k: 'a\u0000b' }, 'NUL byte'],
  ])('rejects %j (%s)', (tags) => {
    expect(() => validateTags(tags)).toThrow();
  });

  it("accepts the contract's value types", () => {
    const hundred = {};
    for (let i = 0; i < 100; i++) hundred[`k${i}`] = null;
    expect(() => validateTags({ plan: 'pro', logged_in: true, level: 7, removed: null, 'a.b:c-d_e': '   ' })).not.toThrow();
    expect(() => validateTags(hundred)).not.toThrow();
  });
});
