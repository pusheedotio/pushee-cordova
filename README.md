# cordova-plugin-pushee

[![CI](https://github.com/pusheedotio/pushee-cordova/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/pusheedotio/pushee-cordova/actions/workflows/ci.yml)

Pushee push notifications for Cordova apps on iOS (APNs) and Android (Firebase Cloud Messaging). The JavaScript API mirrors the [React Native / Expo SDK](https://pushee.io/docs/quickstart-expo). Docs: <https://pushee.io/docs/quickstart-cordova>.

Requirements: Cordova CLI 12+, cordova-ios 7+, cordova-android 12+, a Pushee project with an iOS app (APNs key uploaded) and/or an Android app (FCM service account uploaded).

## Quickstart

1. **Install the plugin.**

   ```sh
   cordova plugin add cordova-plugin-pushee
   ```

2. **Android: add Firebase.** Create an Android app in the Firebase console with your application id, download `google-services.json` and put it next to `config.xml`, then reference it in `config.xml`:

   ```xml
   <platform name="android">
     <resource-file src="google-services.json" target="app/google-services.json" />
   </platform>
   ```

   The plugin enables Kotlin (`GradlePluginKotlinEnabled`) and the Google Services Gradle plugin (`GradlePluginGoogleServicesEnabled`) and adds `com.google.firebase:firebase-messaging` (override the version with `--variable FIREBASE_MESSAGING_VERSION=...` when you install; the default is an example, check the current release).

3. **Android: exclude the Pushee store from Auto Backup** (contract, Storage). Add the rules to your app, for example `res/xml/pushee_data_extraction_rules.xml` and `res/xml/pushee_backup_rules.xml`, copied with `<resource-file>` and referenced from the manifest with `<edit-config>`:

   ```xml
   <!-- res/xml/pushee_data_extraction_rules.xml (Android 12+) -->
   <data-extraction-rules>
     <cloud-backup><exclude domain="sharedpref" path="pushee_secure.xml" /></cloud-backup>
     <device-transfer><exclude domain="sharedpref" path="pushee_secure.xml" /></device-transfer>
   </data-extraction-rules>

   <!-- res/xml/pushee_backup_rules.xml (Android 11 and older) -->
   <full-backup-content>
     <exclude domain="sharedpref" path="pushee_secure.xml" />
   </full-backup-content>
   ```

   ```xml
   <!-- config.xml -->
   <edit-config file="app/src/main/AndroidManifest.xml" mode="merge" target="/manifest/application" xmlns:android="http://schemas.android.com/apk/res/android">
     <application android:dataExtractionRules="@xml/pushee_data_extraction_rules" android:fullBackupContent="@xml/pushee_backup_rules" />
   </edit-config>
   ```

   If your app already has backup rules, add the two `exclude` lines to them instead. (The values are encrypted with a key that stays in the AndroidKeyStore, so a restored copy cannot be decrypted on another phone; the SDK then refuses to register instead of creating a new secret. Excluding the file avoids that state.)

4. **iOS: the Push Notifications capability.** The plugin adds `aps-environment` (`development` for Debug, `production` for Release) to the entitlements. Enable Push Notifications for the App ID in your Apple developer account and use a provisioning profile that includes it.

5. **Allow the Pushee server in your Content-Security-Policy** (`connect-src https://pushee.io`). The SDK talks to Pushee with the WebView's `fetch`. In-app messages are styled with a constructed stylesheet, so `style-src` needs no `'unsafe-inline'` on WebViews with constructable stylesheets (Android System WebView 73+, iOS 16.4+); older WebViews fall back to a `<style>` element, which needs it.

6. **Use a Pushee project without websites** (see [The WebView sends an Origin](#the-webview-sends-an-origin)).

7. **Initialise** in your `deviceready` handler:

   ```js
   document.addEventListener('deviceready', async () => {
     await Pushee.init({ appKey: 'pk_...' });
     await Pushee.requestPermission();

     Pushee.addNotificationOpenedListener(({ notification, actionId }) => {
       const link = notification.data.deep_link;
       if (link) openRoute(link);
     });
   });
   ```

8. Send a push from the dashboard or the REST API ([REST API reference](https://pushee.io/docs/rest-api)).

TypeScript: `types/index.d.ts` declares the global `Pushee` (and `window.Pushee`); `import Pushee = require('cordova-plugin-pushee')` works too. The same object is also at `cordova.plugins.Pushee`.

## What the SDK does for you

Following the Pushee device API contract, with the same code paths as the Expo SDK (the JavaScript is a port of its client, and the test suites are ports of its tests):

- **Device secret.** Generated once with `crypto.getRandomValues` (32 bytes, base64url), stored natively (iOS Keychain, service `pushee`, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`; Android AES-256-GCM with a key in the AndroidKeyStore, SharedPreferences file `pushee_secure`) and read back **before** the first registration. Never in `localStorage`. A storage read error never leads to a new secret. `device_id` is a random UUID (`crypto.randomUUID`, or built from `getRandomValues`).
- **Registration on every launch**, on every new push token and when the notification permission changes (checked on every resume). Sends the APNs token as lowercase hex on iOS, the FCM token on Android, `apns_environment` from the embedded provisioning profile, timezone, language, country, `notifications_enabled`, `device_id`, `sdk_version`, `app_version`, `os_version` and `device_model` (values outside the server's format are left out).
- **Retries.** Network errors, timeouts and 5xx: exponential backoff with jitter (1 s, 2 s, 4 s ... capped at 5 min; retried early on resume). 429: waits at least `Retry-After`. 403 / 404 / 422 / other 4xx: no retry, logged once with the field names. **402 `subscriber_limit_reached`:** logged once at error level, no registration for one hour (persisted); a known device keeps working.
- **401.** Identity, tags, events: registers again with the same token and secret, retries once, then gives up. Registration: on Android it asks FCM for a new token once; on iOS the app cannot fix it (the OS has to rotate the token) and the SDK says so in the log. The secret is never regenerated.
- **Offline queue.** `login` / `logout` / `setTags` / events wait in an in-memory queue until the device is registered and the network answers. A login/logout that never reached the server is persisted and sent again at the next launch. Delivery events older than one hour are dropped (at most 200 queued); custom events older than 24 hours are dropped (at most 1000 queued, sent in batches of up to 50).
- **Identity verification**, **custom events** with 24-hour attribution and **privacy consent mode**: exactly as in the Expo SDK, see below.
- **Logging.** Never logs the device secret, push tokens, the app key, identity hashes, external ids or response bodies. Default level `warn`.

| Platform, state | What the user sees | `received` | `clicked` |
| --- | --- | --- | --- |
| iOS, foreground | Banner (the plugin presents it) | yes | on tap / button |
| iOS, background | Notification (image and buttons only with your own Notification Service Extension) | no | on tap / button |
| Android, foreground | Notification built by the plugin: buttons from `pushee_actions`, large icon, group and group summary, channel `pushee_default` | yes | on tap / button |
| Android, background | Notification shown by the system, **no action buttons** | no | on tap |

- **Launch URL.** A tap on the notification itself (not on an action button) opens the notification's launch URL through the OS (Android `Intent.ACTION_VIEW`, iOS `UIApplication.open`): `http(s)` in the browser or your app's universal / app link handler, any other scheme as a deep link. Unsafe URLs (`javascript:`, `data:`, `file:` and similar, or unparsable ones) are logged and skipped. The URL is also in `notification.launchUrl` (and, on Android, in `notification.data.pushee_url`). Pass `init({ openLaunchUrl: false })` to open it yourself. `clicked` is reported as before.
- **Silent pushes** show nothing and reach `addNotificationReceivedListener` with `notification.silent === true` and the `data`. On iOS that needs the **Remote notifications** background mode (`UIBackgroundModes` → `remote-notification` in your Info.plist) for pushes that arrive in the background; the plugin forwards `application:didReceiveRemoteNotification:fetchCompletionHandler:` from a `CDVAppDelegate` category (call `super` if your `AppDelegate` implements it) and finishes it after about 5 seconds. iOS throttles background pushes and may drop them.
- **Android display options** (foreground notifications only; FCM shows background ones itself): `pushee_large_icon` (a drawable name or an https URL, downloaded with a 5 s timeout), `pushee_group` and, once a group has more than one notification, a summary with `pushee_group_summary`.

The plugin ships **no Notification Service Extension**: on iOS, `received` is reported only for pushes that arrive while the app is in the foreground (and for silent pushes), and images and action buttons of background pushes need an extension you add yourself (the Swift SDK's `PusheeNotificationService` library does that job, see the [Swift SDK](https://pushee.io/docs/quickstart-swift)). The Android foreground notification shows no image (the URL is in `notification.imageUrl`).

## API

| Call | |
| --- | --- |
| `Pushee.init({ appKey, appIdentifier?, identityHashProvider?, requestPermissionOnInit?, logLevel?, consentRequired?, openLaunchUrl?, inAppMessages? })` | Once per launch, after `deviceready`. `inAppMessages: false` turns in-app messages off; `{ closeLabel }` labels the × button. |
| `Pushee.setConsentGiven(given)` / `Pushee.isConsentGiven()` | Records the user's privacy consent (persisted, may be called before `init`). Only matters with `consentRequired: true`. |
| `Pushee.requestPermission(): Promise<boolean>` | iOS alert/sound/badge; Android 13+ `POST_NOTIFICATIONS`. Registers again when the answer changed. |
| `Pushee.login(externalId, { identityHash? })` | `PUT /sdk/devices/{id}/identity`. Resolves `{ id, externalId, identityVerified }`. |
| `Pushee.logout({ removeTags? })` | Clears the external id (and the given tags). The device stays registered. |
| `Pushee.setTags(tags)` / `Pushee.removeTags(keys)` | Merge; `null` removes. Validated locally. Resolves the full tag set. |
| `Pushee.trackEvent(name, properties?, value?)` | Custom event (`POST /sdk/devices/{id}/events`). |
| `Pushee.trackNotificationEvent(notificationId, type, action?)` | Delivery event (`received`, `opened`, `clicked`); the SDK already reports `received` and `clicked`. |
| `Pushee.enterLiveActivity` / `exitLiveActivity` / `setPushToStartToken` / `removePushToStartToken` / `setupDefaultLiveActivities` | **Not available**: reject with `unsupported_platform` (see [Live Activities](#live-activities)). |
| `Pushee.addNotificationReceivedListener(fn)` | Foreground and silent pushes (`notification.silent`). Returns `{ remove() }`. |
| `Pushee.addNotificationOpenedListener(fn)` | Taps and buttons, including the tap that launched the app (delivered to the first listener). `notification.launchUrl` is the launch URL or `null`. |
| `Pushee.getSubscriberId()` | `null` until registered. Safe to send to your backend. |
| `Pushee.flush()` | Resolves when queued work that can run now is done. |
| `Pushee.inAppMessages.*` | In-app messages: triggers, events, pause / resume, listeners, deep link handler (see [In-app messages](#in-app-messages)). |

Errors are `Pushee.PusheeError` with `code` (`not_initialized`, `invalid_argument`, `invalid_tags`, `invalid_event`, `unauthenticated`, `subscriber_limit_reached`, `request_failed`, `storage_failed`, `unsupported_platform`), `status` and `fields` (422 field names).

### Custom events

```js
await Pushee.trackEvent('purchase', { sku: 'A-1', price: 9.99, gift: false }, 9.99);
await Pushee.trackEvent('level_up');
```

Name 1 to 64 characters from `[A-Za-z0-9_.:-]`, not starting with `pushee_`; at most 20 flat properties (strings up to 256 characters, numbers, booleans, `null`); `value` between -1 000 000 000 and 1 000 000 000. Invalid events reject at once with `invalid_event` and are never queued (a 422 would drop the whole batch). Events tracked within 24 hours after the user opened a Pushee notification carry its id (attribution).

### Privacy consent (GDPR)

```js
await Pushee.init({ appKey: 'pk_...', consentRequired: true });
Pushee.login(userId);               // kept until consent; resolves after it was sent
await Pushee.setConsentGiven(true); // persisted; registers now
```

Until consent is given the SDK makes no request to Pushee and stores nothing it would send (no device secret, no device id). `login`, `logout`, `setTags` and `removeTags` are kept in memory (at most 200) and replayed in order; events are dropped. Revoking stops every further request; nothing is deleted on the server and the device secret is kept. Erasure is done by your backend with the REST key (`DELETE /api/v1/users/{external_id}` or `DELETE /api/v1/subscribers/{id}`).

### Identity verification

Your **server** computes `identity_hash = hex(HMAC-SHA256(identity secret, external id))` for the signed-in user ([server snippets](https://pushee.io/docs/sdk-node#identity-hash)); never put the identity secret in the app.

```js
await Pushee.init({
  appKey: 'pk_...',
  identityHashProvider: async (externalId) => (await api.get('/me/pushee-identity-hash')).hash,
});
await Pushee.login(String(user.id), { identityHash });
```

When registration answers `identity.verified: false` for a signed-in user, the SDK identifies again once per launch with a hash from `identityHashProvider` (or the stored one). A 422 on `identity_hash` asks the provider once for a fresh hash (identity secret rotated).

### In-app messages

In-app messages ([docs](https://pushee.io/docs/in-app-messages)) are fetched, evaluated and rendered in the WebView itself: no native UI, nothing to set up. `Pushee.init()` starts them (`inAppMessages: false` turns them off).

```js
await Pushee.init({ appKey: 'pk_...', inAppMessages: { closeLabel: 'Close' } });

Pushee.inAppMessages.addTrigger('level', 5);
Pushee.inAppMessages.addTriggers({ plan: 'free', cart_items: 3 });
Pushee.inAppMessages.triggerEvent('checkout_done');

Pushee.inAppMessages.addClickListener(({ messageId, buttonId, action }) => {});
Pushee.inAppMessages.addDismissListener(({ messageId }) => {});
Pushee.inAppMessages.setDeepLinkHandler((url) => router.navigate(new URL(url).pathname));
```

Also: `removeTrigger(key)`, `removeTriggers(keys)`, `clearTriggers()`, `getTriggers()`, `pause()`, `resume()`, `isPaused()`. Listeners return `{ remove() }`.

- **Sessions** follow Cordova's `pause` / `resume` events: a session starts on the first foreground of the process and again after 30 minutes in the background. The list is fetched at session start (at most once a minute, `If-None-Match` of the cached list, the device language) and cached in the same secure storage as the device secret, so messages show offline.
- **Rendering:** plain DOM in a shadow root on top of the app (your CSS does not reach in), clear of the notch and home indicator (`env(safe-area-inset-*)`; use `viewport-fit=cover` for full-bleed). Colors follow `prefers-color-scheme`. Texts go in as text only, images load only from `https` (allow your image host in `img-src` if you have a CSP), colors only as `#RRGGBB(AA)`. The ×, a tap outside a modal or card, Escape, Android's back button and `dismiss_after_seconds` (banners) close a message (`dismiss`).
- **Actions:** `open_url` (http(s) only) opens outside the app through the plugin's native URL opening. `deep_link` goes to `setDeepLinkHandler`, else to `window.handleOpenURL` (the custom URL scheme convention, e.g. cordova-plugin-customurlscheme), else, for an http(s) URL, to the OS (your universal / app links or the browser); a custom-scheme deep link without a handler is not opened. `request_push_permission` calls `requestPermission()`, `set_tag` calls `setTags()`, `track_event` is an `event` trigger (local only). Impressions, clicks and dismissals go through the SDK's queue (retried, dropped after an hour).

### Live Activities

Live Activities need ActivityKit types declared in Swift inside the app (and a widget extension), which a Cordova plugin cannot bridge. Every Live Activity method rejects with `unsupported_platform` on both platforms. Register Live Activity tokens from native code with the [Swift SDK](https://pushee.io/docs/quickstart-swift) if you need them.

## The WebView sends an Origin

The plugin calls Pushee with the WebView's `fetch`, and a WebView request carries an `Origin` header (`app://localhost` or `ionic://localhost` on iOS, `https://localhost` on Android, depending on your scheme settings). On a Pushee project **with websites** (Web Push), the SDK routes refuse an `Origin` that is not one of those websites' site origins (`403 Origin not allowed.`), and a browser origin may only register its own web app. So:

- Put the Cordova app in a Pushee project **without websites** (the check does not apply there). Native requests from the Swift, Flutter and Expo SDKs send no `Origin` and are not affected.
- The SDK does not retry a 403 and logs a hint at error level.
- CORS is not an issue: `/api/v1/sdk/*` answers preflights for any origin.

## Native parts

- **iOS** (`src/ios`, Swift + one Objective-C file): `PusheePlugin` (the `Pushee` service), `PusheeNotificationHub` (the `UNUserNotificationCenter` delegate, chaining the delegate that was set before; buffers taps until JS subscribes), `PusheeDevice` (device facts, Keychain). The APNs token comes from a category on `CDVAppDelegate` (`CDVAppDelegate+Pushee.m`) that implements `application:didRegisterForRemoteNotificationsWithDeviceToken:` and forwards it; this is the approach cordova-ios recommends for plugins (extend `CDVAppDelegate`, not the template's `AppDelegate`). Unlike phonegap-plugin-push and cordova-plugin-firebasex it does not swizzle. **If your own `AppDelegate` implements these two methods, call `super`**, otherwise the plugin never sees the token. Another push plugin that swizzles them can take them away too: use one push plugin per app.
- **Why it does not wrap the Swift SDK:** the Swift SDK is a Swift Package (Cordova's CocoaPods-based iOS build cannot link it without extra tooling), and it has its own registration queue, which would duplicate the JavaScript one this plugin shares with the Expo SDK. The native layer is therefore the same thin bridge as the Expo module's.
- **Android** (`src/android`, Kotlin): `PusheePlugin`, `PusheeMessagingService` (FCM: `onNewToken`, foreground notifications with action buttons, `received`), `PusheeHub` (taps from the launch intent and `onNewIntent`, buffered until JS subscribes), `PusheeSecureStore` (AndroidKeyStore AES-GCM; not the deprecated androidx security-crypto).

## Not verified

- Nothing native was run on a device or simulator. The Swift and Objective-C sources were type-checked with the iOS 26.5 simulator SDK (deployment targets 11, 13 and 15) against **stub** Cordova headers that mirror cordova-ios 7's `CDVPlugin` / `CDVPluginResult` / `CDVInvokedUrlCommand` / `CDVAppDelegate`; the Kotlin sources were compiled with `kotlinc` against `android-35`, androidx core 1.13.1, firebase-messaging 26.0.1 and cordova-android's framework 14.0.1 (no Gradle build, no device).
- Firebase behaviour (background messages shown by the system without `onMessageReceived`, intent extras of a tap), cordova-android's `onRequestPermissionsResult` / `PluginResult` null messages, and the timing of `UIApplicationDidFinishLaunchingNotification` relative to a cold-start tap are taken from the platform documentation, not tested.
- Launch URL opening, the large icon download, group summaries and iOS background pushes were not run on a device.
- The `FIREBASE_MESSAGING_VERSION` default is an example; check the current release.
- In-app messages are unit-tested against a DOM stub; rendering, safe-area insets, focus and the back button were not run in a real WebView.

## Development

```sh
npm test       # node's built-in test runner, no npm install needed
npm run lint   # type-checks types/index.d.ts (needs TypeScript)
```

`tests/contract-examples.json` (the contract's example blocks) and `tests/contract-rules.json` (retry rules, tag and event validation, payload parsing, launch URLs) are copies of the contract fixtures every Pushee SDK replays; the maintainers keep them in sync with the API.
