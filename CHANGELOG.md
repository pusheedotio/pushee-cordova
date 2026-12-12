## 1.3.0

* Tags: when the project declared a type for a tag key and a value does not fit it, the server leaves that tag out and lists the key in `rejected_tags`. The plugin now logs those keys as a warning (never the values); `setTags` still resolves with the stored tags.

## 1.2.2

* Android: the default `FIREBASE_MESSAGING_VERSION` is 26.0.3 (was 26.0.1); apps can still set their own.
* The type definitions are checked with TypeScript 7.

## 1.2.1

* In-app messages showed nothing under a Content-Security-Policy with `style-src 'self'` (the Cordova
  template default): the SDK's `<style>` element was blocked. The styles now go in a constructed stylesheet
  adopted by the shadow root, with the `<style>` element as fallback for old WebViews.

## 1.2.0

* In-app messages: `Pushee.inAppMessages` (`addTrigger(s)`, `removeTrigger(s)`, `clearTriggers`,
  `getTriggers`, `triggerEvent`, `pause` / `resume` / `isPaused`, `addClickListener`,
  `addDismissListener`, `setDeepLinkHandler`). Fetched at session start (Cordova `resume` after 30
  minutes in the background, or the first foreground) with `If-None-Match`, cached in secure storage,
  evaluated on the device (triggers, schedule, frequency, priority) and rendered in the WebView's DOM
  (shadow root, five layouts, light / dark colors, text-only insertion, https images). Impressions,
  clicks and dismissals go through the event queue. New option `init({ inAppMessages })` (`false`
  turns them off, `{ closeLabel }`). The logic is ported from the Web SDK.
* Android: when the app has no launcher activity, the notification tap intent is limited to the app's own package instead of being an implicit intent.

## 1.1.1

* iOS: builds with cordova-ios 8 (the plugin results are no longer declared optional; `CDVCommandDelegate.send` takes a non-optional result there). cordova-ios 7 keeps working.

## 1.1.0

* Launch URL: a tap on the notification (not on an action button) opens `pushee.url` (iOS) /
  `pushee_url` (Android) through the OS (Android `Intent.ACTION_VIEW`, iOS `UIApplication.open`):
  `http(s)` in the browser or the app's universal / app link handler, other schemes as deep links.
  Unsafe URLs (`javascript:`, `data:`, `file:`, unparsable ...) are logged and skipped. `clicked` is
  reported as before.
* New option `Pushee.init({ openLaunchUrl })` (default `true`) and new field
  `notification.launchUrl` (`string | null`). Android no longer strips `pushee_url` from
  `notification.data`.
* Silent push: new field `notification.silent` (`boolean`). Silent pushes reach the received
  listener with their data; on iOS the plugin now forwards
  `application:didReceiveRemoteNotification:fetchCompletionHandler:` (needs the
  `remote-notification` background mode for background delivery).
* Android foreground notifications: large icon from `pushee_large_icon` (drawable name or https
  URL), `setGroup` from `pushee_group`, and a group summary with `pushee_group_summary` once a
  group has more than one notification.
* New native action `openUrl` on both platforms.
* Fix: Android shows nothing for a silent push (no `notification` block, `pushee_silent`) instead of
  an empty notification.

## 1.0.0

* First release: `cordova-plugin-pushee` for iOS (APNs) and Android (FCM), with the
  API of the React Native / Expo SDK (`init`, consent mode, `login` / `logout` with
  identity verification, tags, custom events with attribution, delivery events,
  listeners) and its queue, retry, 401 and 402 behaviour. The SDK always talks to
  https://pushee.io.
* Live Activity methods reject with `unsupported_platform`.
* iOS `received` is reported in the foreground only (no Notification Service Extension).
