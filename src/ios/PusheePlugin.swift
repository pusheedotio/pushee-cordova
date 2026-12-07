import Foundation
import UIKit
import UserNotifications

/// The `Pushee` service of `cordova.exec` on iOS. All wire logic (registration, retries, queue)
/// lives in the plugin's JavaScript; this class only exposes what JS cannot do itself: the APNs
/// token, notification permission and events, device facts and the Keychain.
@objc(PusheePlugin)
class PusheePlugin: CDVPlugin {
  private var subscribeCallbackId: String?

  override func pluginInitialize() {
    super.pluginInitialize()
    // Usually already installed by the CDVAppDelegate category at launch; idempotent.
    PusheeNotificationHub.shared.install()
  }

  override func dispose() {
    PusheeNotificationHub.shared.detach()
    super.dispose()
  }

  // MARK: - Events

  /// One keepCallback channel for onPushToken, onNotificationReceived, onNotificationOpened and onForeground.
  @objc(subscribe:)
  func subscribe(_ command: CDVInvokedUrlCommand) {
    subscribeCallbackId = command.callbackId
    PusheeNotificationHub.shared.attach { [weak self] event, data in
      guard let self = self, let callbackId = self.subscribeCallbackId else { return }
      let result: CDVPluginResult? = CDVPluginResult(status: .ok, messageAs: ["event": event, "data": data])
      result?.setKeepCallbackAs(true)
      self.commandDelegate.send(result, callbackId: callbackId)
    }
    let result: CDVPluginResult? = CDVPluginResult(status: .noResult)
    result?.setKeepCallbackAs(true)
    commandDelegate.send(result, callbackId: command.callbackId)
  }

  @objc(takePendingEvents:)
  func takePendingEvents(_ command: CDVInvokedUrlCommand) {
    commandDelegate.send(CDVPluginResult(status: .ok, messageAs: PusheeNotificationHub.shared.takePending()), callbackId: command.callbackId)
  }

  // MARK: - Device and permission

  @objc(getDeviceInfo:)
  func getDeviceInfo(_ command: CDVInvokedUrlCommand) {
    commandDelegate.send(CDVPluginResult(status: .ok, messageAs: PusheeDevice.info()), callbackId: command.callbackId)
  }

  @objc(getPermissionStatus:)
  func getPermissionStatus(_ command: CDVInvokedUrlCommand) {
    UNUserNotificationCenter.current().getNotificationSettings { settings in
      self.commandDelegate.send(CDVPluginResult(status: .ok, messageAs: PusheeDevice.status(settings.authorizationStatus)), callbackId: command.callbackId)
    }
  }

  @objc(requestPermission:)
  func requestPermission(_ command: CDVInvokedUrlCommand) {
    let center = UNUserNotificationCenter.current()
    center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in
      center.getNotificationSettings { settings in
        self.commandDelegate.send(CDVPluginResult(status: .ok, messageAs: PusheeDevice.status(settings.authorizationStatus)), callbackId: command.callbackId)
      }
    }
  }

  // MARK: - Token

  @objc(getPushToken:)
  func getPushToken(_ command: CDVInvokedUrlCommand) {
    PusheeNotificationHub.shared.requestToken { token in
      let result: CDVPluginResult
      if let token = token {
        result = CDVPluginResult(status: .ok, messageAs: token)
      } else {
        // `null` for JS: registration waits for the onPushToken event.
        result = CDVPluginResult(status: .ok)
      }
      self.commandDelegate.send(result, callbackId: command.callbackId)
    }
  }

  /// iOS cannot force a new APNs token (contract, Recovering from 401).
  @objc(deletePushToken:)
  func deletePushToken(_ command: CDVInvokedUrlCommand) {
    commandDelegate.send(CDVPluginResult(status: .ok), callbackId: command.callbackId)
  }

  // MARK: - Launch URL

  /// Hands a notification's launch URL to the OS (`UIApplication.open`): `http(s)` opens Safari or the
  /// app's universal link handler, any other scheme is a deep link. JS already filtered it; checked again.
  @objc(openUrl:)
  func openUrl(_ command: CDVInvokedUrlCommand) {
    guard let raw = command.argument(at: 0) as? String, let url = PusheePlugin.openableURL(raw) else {
      return fail(command, "invalid_argument")
    }
    DispatchQueue.main.async {
      UIApplication.shared.open(url, options: [:]) { opened in
        if opened {
          self.commandDelegate.send(CDVPluginResult(status: .ok), callbackId: command.callbackId)
        } else {
          self.fail(command, "no_handler")
        }
      }
    }
  }

  private static let unsafeSchemes: Set<String> = ["javascript", "data", "file", "vbscript", "blob", "about", "content", "intent"]

  /// The URL when it may be opened: a scheme that is not unsafe, no credentials, a host for `http(s)`.
  static func openableURL(_ raw: String) -> URL? {
    guard !raw.isEmpty, raw.count <= 2048,
          raw.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value != 0x7f }),
          let url = URL(string: raw), let scheme = url.scheme?.lowercased(),
          !unsafeSchemes.contains(scheme), url.user == nil, url.password == nil else { return nil }
    if (scheme == "http" || scheme == "https") && (url.host ?? "").isEmpty { return nil }
    return url
  }

  // MARK: - Keychain

  @objc(secureGet:)
  func secureGet(_ command: CDVInvokedUrlCommand) {
    guard let key = command.argument(at: 0) as? String, !key.isEmpty else { return fail(command, "invalid_argument") }
    commandDelegate.run(inBackground: {
      do {
        let result: CDVPluginResult
        if let value = try PusheeKeychain.get(key) {
          result = CDVPluginResult(status: .ok, messageAs: value)
        } else {
          result = CDVPluginResult(status: .ok)
        }
        self.commandDelegate.send(result, callbackId: command.callbackId)
      } catch {
        self.fail(command, "storage_failed")
      }
    })
  }

  @objc(secureSet:)
  func secureSet(_ command: CDVInvokedUrlCommand) {
    guard let key = command.argument(at: 0) as? String, !key.isEmpty, let value = command.argument(at: 1) as? String else {
      return fail(command, "invalid_argument")
    }
    commandDelegate.run(inBackground: {
      do {
        try PusheeKeychain.set(key, value)
        self.commandDelegate.send(CDVPluginResult(status: .ok), callbackId: command.callbackId)
      } catch {
        self.fail(command, "storage_failed")
      }
    })
  }

  @objc(secureDelete:)
  func secureDelete(_ command: CDVInvokedUrlCommand) {
    guard let key = command.argument(at: 0) as? String, !key.isEmpty else { return fail(command, "invalid_argument") }
    commandDelegate.run(inBackground: {
      do {
        try PusheeKeychain.delete(key)
        self.commandDelegate.send(CDVPluginResult(status: .ok), callbackId: command.callbackId)
      } catch {
        self.fail(command, "storage_failed")
      }
    })
  }

  /// Errors carry a code only: never the key's value, the token or an OS message.
  private func fail(_ command: CDVInvokedUrlCommand, _ code: String) {
    commandDelegate.send(CDVPluginResult(status: .error, messageAs: ["code": code, "message": "Pushee native call failed (\(code))."]), callbackId: command.callbackId)
  }
}
