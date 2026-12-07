#import <UIKit/UIKit.h>
#import <Cordova/CDVAppDelegate.h>
#import <objc/message.h>

// Forwards the APNs callbacks to the Swift `PusheeNotificationHub` and installs its
// UNUserNotificationCenter delegate when the app finishes launching, so a tap that launched the
// app is not lost. A category on CDVAppDelegate (not on the template's AppDelegate), as
// cordova-ios recommends for plugins; CDVAppDelegate itself does not implement the remote
// notification callbacks since cordova-ios 4, so nothing is overridden. If the app's own
// AppDelegate implements them, it must call super (see the README).
//
// The hub is reached by its runtime name (`@objc(PusheeNotificationHub)`) so this file does not
// depend on the generated `<App>-Swift.h` header.

static id PusheeHub(void) {
  Class hub = NSClassFromString(@"PusheeNotificationHub");
  SEL shared = NSSelectorFromString(@"shared");
  if (hub == nil || ![hub respondsToSelector:shared]) {
    return nil;
  }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
  return [hub performSelector:shared];
#pragma clang diagnostic pop
}

@implementation CDVAppDelegate (Pushee)

+ (void)load {
  [[NSNotificationCenter defaultCenter] addObserverForName:UIApplicationDidFinishLaunchingNotification
                                                    object:nil
                                                     queue:[NSOperationQueue mainQueue]
                                                usingBlock:^(__unused NSNotification *note) {
    id hub = PusheeHub();
    SEL install = NSSelectorFromString(@"install");
    if ([hub respondsToSelector:install]) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
      [hub performSelector:install];
#pragma clang diagnostic pop
    }
  }];
}

- (void)application:(UIApplication *)application didRegisterForRemoteNotificationsWithDeviceToken:(NSData *)deviceToken {
  id hub = PusheeHub();
  SEL didRegister = NSSelectorFromString(@"didRegisterWithDeviceToken:");
  if ([hub respondsToSelector:didRegister]) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
    [hub performSelector:didRegister withObject:deviceToken];
#pragma clang diagnostic pop
  }
}

- (void)application:(UIApplication *)application didFailToRegisterForRemoteNotificationsWithError:(NSError *)error {
  id hub = PusheeHub();
  SEL didFail = NSSelectorFromString(@"didFailToRegister");
  if ([hub respondsToSelector:didFail]) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
    [hub performSelector:didFail];
#pragma clang diagnostic pop
  }
}

// A background (silent) push. Forwarded to the hub, which routes a Pushee silent push to the
// received listener and calls the completion handler. Background delivery needs the
// `remote-notification` background mode (UIBackgroundModes) in the app's Info.plist.
- (void)application:(UIApplication *)application
    didReceiveRemoteNotification:(NSDictionary *)userInfo
          fetchCompletionHandler:(void (^)(UIBackgroundFetchResult))completionHandler {
  id hub = PusheeHub();
  SEL didReceive = NSSelectorFromString(@"didReceiveRemoteNotification:completionHandler:");
  if (![hub respondsToSelector:didReceive]) {
    completionHandler(UIBackgroundFetchResultNoData);
    return;
  }
  void (*send)(id, SEL, NSDictionary *, void (^)(UIBackgroundFetchResult)) = (void *)objc_msgSend;
  send(hub, didReceive, userInfo, completionHandler);
}

@end
