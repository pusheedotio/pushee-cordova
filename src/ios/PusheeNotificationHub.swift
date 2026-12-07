import Foundation
import UIKit
import UserNotifications

/// Owns push handling on iOS: the APNs token (forwarded by the `CDVAppDelegate` category in
/// `CDVAppDelegate+Pushee.m`) and the `UNUserNotificationCenter` delegate. Events reach JS through
/// `PusheePlugin`'s `subscribe` channel; while JS is not listening yet (cold start from a tap) the
/// notification events are buffered and drained by `takePendingEvents`.
///
/// `@objc(PusheeNotificationHub)` gives the class a stable runtime name: the Objective-C category
/// reaches it with `NSClassFromString`, so it needs no generated `<App>-Swift.h` header.
@objc(PusheeNotificationHub)
final class PusheeNotificationHub: NSObject, UNUserNotificationCenterDelegate {
  @objc static let shared = PusheeNotificationHub()

  typealias Sink = (_ event: String, _ data: [String: Any]) -> Void

  private let lock = NSLock()
  private var sink: Sink?
  private var buffer: [[String: Any]] = []
  private var token: String?
  private var tokenWaiters: [(String?) -> Void] = []
  private weak var previousDelegate: UNUserNotificationCenterDelegate?
  private var foregroundObserver: NSObjectProtocol?
  private static let maxBuffered = 50

  // MARK: - Setup

  /// Called when the app finishes launching (and again by the plugin; idempotent), so a tap that
  /// launched the app is delivered to this delegate. Chains the delegate that was set before.
  @objc func install() {
    let center = UNUserNotificationCenter.current()
    if center.delegate !== self {
      previousDelegate = center.delegate
      center.delegate = self
    }
    if foregroundObserver == nil {
      foregroundObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.emit("onForeground", [:], buffered: false)
      }
    }
  }

  func attach(_ sink: @escaping Sink) {
    lock.lock()
    self.sink = sink
    lock.unlock()
  }

  func detach() {
    lock.lock()
    sink = nil
    lock.unlock()
  }

  func takePending() -> [[String: Any]] {
    lock.lock()
    defer { lock.unlock() }
    let pending = buffer
    buffer = []
    return pending
  }

  // MARK: - Token

  @objc func didRegister(deviceToken: Data) {
    // Contract rule 8: lowercase hex of the token bytes.
    let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
    lock.lock()
    let changed = token != hex
    token = hex
    let waiters = tokenWaiters
    tokenWaiters = []
    lock.unlock()
    waiters.forEach { $0(hex) }
    if changed { emit("onPushToken", ["token": hex], buffered: false) }
  }

  @objc func didFailToRegister() {
    lock.lock()
    let waiters = tokenWaiters
    tokenWaiters = []
    lock.unlock()
    waiters.forEach { $0(nil) }
  }

  /// Registers for remote notifications (also without alert permission: iOS issues a token either
  /// way) and completes with the token, or `nil` after a timeout.
  func requestToken(timeout: TimeInterval = 15, completion: @escaping (String?) -> Void) {
    lock.lock()
    if let token = token {
      lock.unlock()
      completion(token)
      return
    }
    // Each waiter sits in exactly one list snapshot (taken under the lock), so it runs once.
    tokenWaiters.append(completion)
    lock.unlock()
    DispatchQueue.main.async {
      UIApplication.shared.registerForRemoteNotifications()
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in
      guard let self = self else { return }
      self.lock.lock()
      let pending = self.tokenWaiters
      self.tokenWaiters = []
      self.lock.unlock()
      pending.forEach { $0(nil) }
    }
  }

  // MARK: - Background (silent) push

  /// `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`, forwarded by the
  /// `CDVAppDelegate` category. A Pushee silent push (`aps` holds `content-available: 1` and no
  /// alert) goes to the received listener with its data; pushes with an alert are left to the
  /// `UNUserNotificationCenter` delegate (no double `received`). The completion handler is called
  /// after a few seconds so the WebView's JavaScript can run while the app is woken in the background.
  /// Needs the `remote-notification` background mode for pushes that arrive in the background.
  @objc(didReceiveRemoteNotification:completionHandler:)
  func didReceiveRemoteNotification(_ userInfo: [AnyHashable: Any], completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
    guard Self.isPushee(userInfo), Self.isSilent(userInfo) else {
      completionHandler(.noData)
      return
    }
    let body: [String: Any] = [
      "payload": Self.jsonSafe(userInfo) as? [String: Any] ?? [:],
      "title": NSNull(),
      "body": NSNull(),
      "actionId": NSNull(),
    ]
    emit("onNotificationReceived", body, buffered: true, kind: "received")
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.backgroundGrace) {
      completionHandler(.newData)
    }
  }

  private static let backgroundGrace: TimeInterval = 5

  /// A background push: `aps.content-available == 1` and no `aps.alert` (contract, "Push options in the payload").
  static func isSilent(_ userInfo: [AnyHashable: Any]) -> Bool {
    guard let aps = userInfo["aps"] as? [String: Any] else { return false }
    let available = (aps["content-available"] as? NSNumber)?.intValue ?? Int(aps["content-available"] as? String ?? "") ?? 0
    return available == 1 && aps["alert"] == nil
  }

  // MARK: - UNUserNotificationCenterDelegate

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    let userInfo = notification.request.content.userInfo
    guard Self.isPushee(userInfo) else {
      if let previous = previousDelegate,
         previous.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:willPresent:withCompletionHandler:))) {
        previous.userNotificationCenter?(center, willPresent: notification, withCompletionHandler: completionHandler)
      } else {
        completionHandler(Self.presentationOptions)
      }
      return
    }
    // Foreground: the only place where a Cordova app can report `received` on iOS (the plugin
    // ships no Notification Service Extension; contract, "Reporting received on iOS").
    emit("onNotificationReceived", Self.event(notification, actionId: nil), buffered: true, kind: "received")
    completionHandler(Self.presentationOptions)
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let userInfo = response.notification.request.content.userInfo
    guard Self.isPushee(userInfo) else {
      if let previous = previousDelegate,
         previous.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:))) {
        previous.userNotificationCenter?(center, didReceive: response, withCompletionHandler: completionHandler)
      } else {
        completionHandler()
      }
      return
    }
    switch response.actionIdentifier {
    case UNNotificationDismissActionIdentifier:
      break
    case UNNotificationDefaultActionIdentifier:
      emit("onNotificationOpened", Self.event(response.notification, actionId: nil), buffered: true, kind: "opened")
    default:
      emit("onNotificationOpened", Self.event(response.notification, actionId: response.actionIdentifier), buffered: true, kind: "opened")
    }
    completionHandler()
  }

  // MARK: - Helpers

  private static var presentationOptions: UNNotificationPresentationOptions {
    if #available(iOS 14.0, *) {
      return [.banner, .list, .sound]
    }
    return [.alert, .sound]
  }

  private func emit(_ name: String, _ body: [String: Any], buffered: Bool, kind: String? = nil) {
    lock.lock()
    let target = sink
    if target == nil, buffered, let kind = kind {
      var entry = body
      entry["kind"] = kind
      buffer.append(entry)
      if buffer.count > Self.maxBuffered { buffer.removeFirst(buffer.count - Self.maxBuffered) }
    }
    lock.unlock()
    target?(name, body)
  }

  static func isPushee(_ userInfo: [AnyHashable: Any]) -> Bool {
    (userInfo["pushee"] as? [String: Any])?["id"] is String
  }

  private static func event(_ notification: UNNotification, actionId: String?) -> [String: Any] {
    let content = notification.request.content
    return [
      "payload": jsonSafe(content.userInfo) as? [String: Any] ?? [:],
      "title": content.title.isEmpty ? NSNull() : content.title,
      "body": content.body.isEmpty ? NSNull() : content.body,
      "actionId": actionId ?? NSNull(),
    ]
  }

  /// `userInfo` as plain JSON types (string keys; strings, numbers, booleans, arrays, objects).
  static func jsonSafe(_ value: Any) -> Any {
    switch value {
    case let dict as [AnyHashable: Any]:
      var out: [String: Any] = [:]
      for (key, item) in dict {
        if let key = key as? String { out[key] = jsonSafe(item) }
      }
      return out
    case let list as [Any]:
      return list.map(jsonSafe)
    case is String, is NSNumber, is NSNull:
      return value
    default:
      return String(describing: value)
    }
  }
}
