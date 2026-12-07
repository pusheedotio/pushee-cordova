// Type definitions for cordova-plugin-pushee 1.1.0. The API mirrors @pushee/react-native-expo.

declare namespace PusheeCordova {
  /** Log levels, from most to least verbose. `silent` turns the SDK's logging off. */
  type PusheeLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

  type PusheeErrorCode =
    | 'not_initialized'
    | 'invalid_tags'
    | 'invalid_event'
    | 'invalid_argument'
    | 'unauthenticated'
    | 'subscriber_limit_reached'
    | 'not_registered'
    | 'request_failed'
    | 'storage_failed'
    /** Every Live Activity method: Cordova has no ActivityKit bridge. */
    | 'unsupported_platform';

  interface PusheeInitOptions {
    /** The project's public app key (`pk_...`). Public by design: it ships in every build. */
    appKey: string;
    /** Override the iOS bundle id / Android application id. Defaults to the running app's. */
    appIdentifier?: string;
    /**
     * Fetches a fresh identity hash for `externalId` from YOUR backend (never compute it in the app).
     * Called when registration answers `identity.verified: false` for the signed-in user, and once
     * after the server rejected a stored hash (identity secret rotated). Return `null` if unavailable.
     */
    identityHashProvider?: (externalId: string) => Promise<string | null>;
    /** Ask for notification permission during `init`. Default `false`: call `requestPermission()` yourself. */
    requestPermissionOnInit?: boolean;
    /** Default `warn`. Secrets, tokens and the app key are never logged at any level. */
    logLevel?: PusheeLogLevel;
    /**
     * Privacy consent mode (e.g. GDPR). When `true`, the SDK sends nothing (no registration, no events,
     * no identity or tag calls) and stores nothing it would send until `setConsentGiven(true)` is called,
     * now or on an earlier launch. `login`, `logout`, `setTags` and `removeTags` made before are kept in
     * memory and replayed. Default `false`.
     */
    consentRequired?: boolean;
    /**
     * Open a notification's launch URL when the user taps the notification (not an action button):
     * `http(s)` in the browser or the app's universal / app link handler, any other scheme as a deep
     * link through the OS. Unsafe URLs (`javascript:`, `data:`, `file:`, ...) are never opened.
     * Default `true`; pass `false` to handle `notification.launchUrl` yourself.
     */
    openLaunchUrl?: boolean;
  }

  interface PusheeAction {
    id: string;
    title: string;
  }

  /** A Pushee push, normalised from the iOS `userInfo` or the Android FCM `data` map. */
  interface PusheeNotification {
    /** The Pushee notification id (`pushee.id` / `pushee_id`); `null` for pushes not sent by Pushee. */
    notificationId: string | null;
    title: string | null;
    body: string | null;
    imageUrl: string | null;
    /** The customer's `data` keys, as strings. */
    data: Record<string, string>;
    actions: PusheeAction[];
    /** The launch URL (`pushee.url` / `pushee_url`), or `null`. On Android it is also kept in `data.pushee_url`. */
    launchUrl: string | null;
    /** `true` for a silent push: nothing was shown, only its `data` is delivered to the received listener. */
    silent: boolean;
  }

  interface PusheeNotificationOpenedEvent {
    notification: PusheeNotification;
    /** The id of the tapped action button, or `null` when the notification itself was tapped. */
    actionId: string | null;
  }

  type PusheeEventType = 'received' | 'opened' | 'clicked';

  type TagValue = string | number | boolean | null;

  /** A custom event property value. Nested objects and arrays are not allowed. */
  type EventPropertyValue = string | number | boolean | null;

  interface IdentityResult {
    id: string;
    externalId: string | null;
    identityVerified: boolean;
  }

  interface Subscription {
    remove(): void;
  }

  class PusheeError extends Error {
    readonly code: PusheeErrorCode;
    /** HTTP status when the error came from the server. */
    readonly status: number | null;
    /** Field names from a 422 `errors` object (never the submitted values). */
    readonly fields: string[];
    constructor(code: PusheeErrorCode, message: string, status?: number | null, fields?: string[]);
  }

  interface PusheeStatic {
    readonly SDK_VERSION: string;
    readonly DEFAULT_LIVE_ACTIVITY_TYPE: string;
    readonly PusheeError: typeof PusheeError;
    /** Call once, as early as possible (in your `deviceready` handler), so a tap that launched the app is reported. */
    init(options: PusheeInitOptions): Promise<void>;
    /**
     * Records the user's privacy consent (persisted). Only matters with `init({ consentRequired: true })`.
     * `true` registers the device and replays the calls made meanwhile; `false` stops every further
     * request (nothing is deleted on the server; the device secret is kept).
     */
    setConsentGiven(given: boolean): Promise<void>;
    /** Whether privacy consent is given (always `true` without `consentRequired`). */
    isConsentGiven(): boolean;
    /** Asks for notification permission. Resolves `true` when notifications can be shown. */
    requestPermission(): Promise<boolean>;
    login(externalId: string, options?: { identityHash?: string | null }): Promise<IdentityResult>;
    logout(options?: { removeTags?: string[] }): Promise<void>;
    setTags(tags: Record<string, TagValue>): Promise<Record<string, string>>;
    removeTags(keys: string[]): Promise<Record<string, string>>;
    /**
     * Tracks a custom event, e.g. `trackEvent('purchase', { sku: 'A-1' }, 9.99)`. Validated locally
     * (an invalid event rejects at once and is never queued), batched, queued until the device is
     * registered, and attributed to a Pushee notification opened in the last 24 hours.
     */
    trackEvent(name: string, properties?: Record<string, EventPropertyValue> | null, value?: number | null): Promise<void>;
    /** @deprecated Use `trackNotificationEvent(notificationId, type, action)`. */
    trackEvent(notificationId: string, type: PusheeEventType, action?: string | null): Promise<void>;
    /** Reports `received` / `opened` / `clicked` for a Pushee notification id (the SDK already reports `received` and `clicked`). */
    trackNotificationEvent(notificationId: string, type: PusheeEventType, action?: string | null): Promise<void>;
    /** Not available in the Cordova SDK: rejects with `unsupported_platform`. */
    enterLiveActivity(activityId: string, activityType: string, token: string): Promise<void>;
    /** Not available in the Cordova SDK: rejects with `unsupported_platform`. */
    exitLiveActivity(activityId: string): Promise<void>;
    /** Not available in the Cordova SDK: rejects with `unsupported_platform`. */
    setPushToStartToken(activityType: string, token: string): Promise<void>;
    /** Not available in the Cordova SDK: rejects with `unsupported_platform`. */
    removePushToStartToken(activityType: string): Promise<void>;
    /** Not available in the Cordova SDK: rejects with `unsupported_platform`. */
    setupDefaultLiveActivities(): Promise<void>;
    addNotificationReceivedListener(listener: (notification: PusheeNotification) => void): Subscription;
    /** Fires when the user taps a push or one of its action buttons; also for the tap that launched the app. */
    addNotificationOpenedListener(listener: (event: PusheeNotificationOpenedEvent) => void): Subscription;
    /** The subscriber id once the device is registered, else `null`. Safe to send to YOUR backend. */
    getSubscriberId(): string | null;
    /** Resolves when queued work that can run right now has finished. */
    flush(): Promise<void>;
  }
}

declare const Pushee: PusheeCordova.PusheeStatic;

interface Window {
  Pushee: PusheeCordova.PusheeStatic;
}

declare module 'cordova-plugin-pushee' {
  const Pushee: PusheeCordova.PusheeStatic;
  export = Pushee;
}
