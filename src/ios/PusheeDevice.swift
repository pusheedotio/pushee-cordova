import Foundation
import Security
import UserNotifications

/// Device facts for registration and the Keychain store behind `secureGet` / `secureSet` / `secureDelete`.
enum PusheeDevice {
  /// The machine identifier, e.g. `iPhone15,2` (the simulator reports the simulated device's).
  static func deviceModel() -> String? {
    if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"], !simulated.isEmpty {
      return simulated
    }
    var systemInfo = utsname()
    uname(&systemInfo)
    let machine = withUnsafeBytes(of: &systemInfo.machine) { raw in
      String(decoding: raw.prefix(while: { $0 != 0 }), as: UTF8.self)
    }
    return machine.isEmpty ? nil : machine
  }

  /// Same value as `UIDevice.systemVersion` (e.g. `17.4.1`), callable off the main thread.
  static func osVersion() -> String {
    let v = ProcessInfo.processInfo.operatingSystemVersion
    return v.patchVersion > 0 ? "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)" : "\(v.majorVersion).\(v.minorVersion)"
  }

  /// `sandbox` for builds signed with the development `aps-environment` (Xcode runs, development
  /// builds), `production` for TestFlight / App Store (no embedded profile, or a distribution one).
  static func apnsEnvironment() -> String {
    #if targetEnvironment(simulator)
    return "sandbox"
    #else
    guard
      let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
      let raw = try? Data(contentsOf: url),
      let text = String(data: raw, encoding: .isoLatin1),
      let start = text.range(of: "<?xml"),
      let end = text.range(of: "</plist>", range: start.upperBound..<text.endIndex),
      let plistData = String(text[start.lowerBound..<end.upperBound]).data(using: .isoLatin1),
      let plist = try? PropertyListSerialization.propertyList(from: plistData, options: [], format: nil) as? [String: Any],
      let entitlements = plist["Entitlements"] as? [String: Any],
      let environment = entitlements["aps-environment"] as? String
    else {
      return "production"
    }
    return environment == "development" ? "sandbox" : "production"
    #endif
  }

  static func info() -> [String: Any] {
    let region: String?
    if #available(iOS 16, *) {
      region = Locale.current.region?.identifier
    } else {
      region = Locale.current.regionCode
    }
    return [
      "platform": "ios",
      "appIdentifier": Bundle.main.bundleIdentifier ?? "",
      "timezone": TimeZone.current.identifier,
      "language": Locale.preferredLanguages.first ?? NSNull(),
      "country": (region?.count == 2 ? region : nil) ?? NSNull(),
      "apnsEnvironment": apnsEnvironment(),
      // Sanitised in JS; an invalid value is not sent.
      "appVersion": (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? NSNull(),
      "osVersion": osVersion(),
      "deviceModel": deviceModel() ?? NSNull(),
    ]
  }

  /// Contract rule 13: authorized, provisional and ephemeral count as enabled (mapped in JS).
  static func status(_ status: UNAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .provisional: return "provisional"
    case .ephemeral: return "ephemeral"
    case .notDetermined: return "notDetermined"
    @unknown default: return "denied"
    }
  }
}

/// Generic-password items of service `pushee`, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`:
/// readable while the phone is locked after the first unlock (registration and events can run in
/// the background) and never restored onto another phone from a backup (contract, Storage).
enum PusheeKeychain {
  static let service = "pushee"

  enum Failure: Error {
    case status(OSStatus)
  }

  private static func base(_ key: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: key,
    ]
  }

  static func get(_ key: String) throws -> String? {
    var query = base(key)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = item as? Data else { throw Failure.status(status) }
    return String(data: data, encoding: .utf8)
  }

  static func set(_ key: String, _ value: String) throws {
    let data = Data(value.utf8)
    let update: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    var status = SecItemUpdate(base(key) as CFDictionary, update as CFDictionary)
    if status == errSecItemNotFound {
      var add = base(key)
      add[kSecValueData as String] = data
      add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      status = SecItemAdd(add as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw Failure.status(status) }
  }

  static func delete(_ key: String) throws {
    let status = SecItemDelete(base(key) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.status(status) }
  }
}
