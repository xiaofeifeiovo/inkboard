import Foundation
import Security

/// API keys for OpenAI-compatible servers, stored per provider ID in the login keychain (never in
/// UserDefaults). Falls back to reading legacy keys stored by base URL so existing configs keep
/// working seamlessly. Note: the app is ad-hoc signed, so after a rebuild macOS may ask once
/// whether Inkboard may read the stored key.
enum APIKeychain {
    private static let service = "local.inkboard.api-key"

    static func key(for providerID: String, legacyBaseURL: URL? = nil) -> String? {
        if let stored = read(account: providerAccount(providerID)) { return stored }
        if let legacyBaseURL, let legacy = read(account: legacyBaseURL.absoluteString) { return legacy }
        return nil
    }

    /// An empty key removes the stored key for this provider.
    static func setKey(_ key: String, for providerID: String, label: String) {
        let account = providerAccount(providerID)
        let query = baseQuery(account: account)
        guard !key.isEmpty else {
            SecItemDelete(query as CFDictionary)
            return
        }
        let data = Data(key.utf8)
        if SecItemUpdate(query as CFDictionary, [kSecValueData: data] as CFDictionary) == errSecItemNotFound {
            var add = query
            add[kSecValueData] = data
            add[kSecAttrLabel] = "Inkboard API Key（\(label)）"
            SecItemAdd(add as CFDictionary, nil)
        }
    }

    static func removeKey(for providerID: String) {
        SecItemDelete(baseQuery(account: providerAccount(providerID)) as CFDictionary)
    }

    private static func providerAccount(_ providerID: String) -> String {
        "provider:\(providerID)"
    }

    private static func read(account: String) -> String? {
        var query = baseQuery(account: account)
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private static func baseQuery(account: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account]
    }
}
