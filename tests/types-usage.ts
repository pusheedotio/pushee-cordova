// Compile-only check of types/index.d.ts (npm run lint). Not shipped, not executed.
/// <reference path="../types/index.d.ts" />

async function usage(): Promise<void> {
  await Pushee.init({
    appKey: 'pk_live_...',
    logLevel: 'info',
    consentRequired: true,
    openLaunchUrl: false,
    identityHashProvider: async (externalId: string) => (externalId === '' ? null : 'a'.repeat(64)),
  });
  await window.Pushee.setConsentGiven(true);
  const consent: boolean = Pushee.isConsentGiven();
  const granted: boolean = await Pushee.requestPermission();
  const identity: PusheeCordova.IdentityResult = await Pushee.login('user-42', { identityHash: null });
  const verified: boolean = identity.identityVerified;
  const tags: Record<string, string> = await Pushee.setTags({ plan: 'pro', level: 7, beta: true, old: null });
  await Pushee.removeTags(['old']);
  await Pushee.trackEvent('purchase', { sku: 'A-1', price: 9.99, gift: false, coupon: null }, 9.99);
  await Pushee.trackEvent('level_up');
  await Pushee.trackNotificationEvent('01jc5x3k9m2v7n4q8r6t0y1zab', 'opened');
  const opened = Pushee.addNotificationOpenedListener((event) => {
    const link: string | undefined = event.notification.data.deep_link;
    const action: string | null = event.actionId;
    const launchUrl: string | null = event.notification.launchUrl;
    void link;
    void action;
    void launchUrl;
  });
  opened.remove();
  Pushee.addNotificationReceivedListener((n: PusheeCordova.PusheeNotification) => void n.actions.map((a) => a.id));
  Pushee.addNotificationReceivedListener((n) => {
    const silent: boolean = n.silent;
    void silent;
  });
  try {
    await Pushee.enterLiveActivity('order-1', 'DeliveryAttributes', 'ab');
  } catch (e) {
    if (e instanceof Pushee.PusheeError && e.code === 'unsupported_platform') {
      const status: number | null = e.status;
      void status;
    }
  }
  await Pushee.init({ appKey: 'pk_live_...', inAppMessages: { closeLabel: 'Schließen' } });
  await Pushee.init({ appKey: 'pk_live_...', inAppMessages: false });
  Pushee.inAppMessages.addTrigger('level', 5);
  Pushee.inAppMessages.addTriggers({ plan: 'free', cart_items: 3, beta: true });
  Pushee.inAppMessages.removeTrigger('level');
  Pushee.inAppMessages.removeTriggers(['plan']);
  const triggers: Record<string, PusheeCordova.InAppTriggerValue> = Pushee.inAppMessages.getTriggers();
  Pushee.inAppMessages.clearTriggers();
  Pushee.inAppMessages.triggerEvent('checkout_done');
  Pushee.inAppMessages.pause();
  const paused: boolean = Pushee.inAppMessages.isPaused();
  Pushee.inAppMessages.resume();
  const click = Pushee.inAppMessages.addClickListener(({ messageId, buttonId, action }) => {
    const url: string | null = action.type === 'open_url' || action.type === 'deep_link' ? action.url : null;
    void [messageId, buttonId, url];
  });
  click.remove();
  Pushee.inAppMessages.addDismissListener(({ messageId }) => void messageId).remove();
  Pushee.inAppMessages.setDeepLinkHandler((url: string) => void url);
  Pushee.inAppMessages.setDeepLinkHandler(null);
  void [triggers, paused];
  const id: string | null = Pushee.getSubscriberId();
  await Pushee.logout({ removeTags: ['plan'] });
  await Pushee.flush();
  void [consent, granted, verified, tags, id, Pushee.SDK_VERSION];
}

void usage;

export {};
