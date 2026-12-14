import Foundation
import Security

/// Réglages de la sauvegarde (UserDefaults) et lien secret (trousseau, lisible en arrière-plan).
final class BackupStore {
    static let shared = BackupStore()
    static let defaultServer = "https://photo-plus-livid.vercel.app"

    private let ud = UserDefaults.standard
    private let lock = NSLock()

    var server: String {
        get {
            var s = ud.string(forKey: "pp.server") ?? BackupStore.defaultServer
            while s.hasSuffix("/") { s.removeLast() }
            return s
        }
        set { ud.set(newValue, forKey: "pp.server") }
    }
    var key: String {
        get { Keychain.read("pp.key") ?? "" }
        set { Keychain.write("pp.key", newValue) }
    }
    var configured: Bool { !key.isEmpty }
    var auto: Bool {
        get { ud.object(forKey: "pp.auto") as? Bool ?? true }
        set { ud.set(newValue, forKey: "pp.auto") }
    }
    var wifiOnly: Bool {
        get { ud.object(forKey: "pp.wifiOnly") as? Bool ?? true }
        set { ud.set(newValue, forKey: "pp.wifiOnly") }
    }
    var videos: Bool {
        get { ud.object(forKey: "pp.videos") as? Bool ?? true }
        set { ud.set(newValue, forKey: "pp.videos") }
    }
    /// Date à partir de laquelle sauvegarder (ms depuis 1970, 0 = toute la pellicule).
    var since: Double {
        get { ud.double(forKey: "pp.since") }
        set { ud.set(newValue, forKey: "pp.since") }
    }
    var lastRun: Double {
        get { ud.double(forKey: "pp.lastRun") }
        set { ud.set(newValue, forKey: "pp.lastRun") }
    }
    var lastError: String {
        get { ud.string(forKey: "pp.lastError") ?? "" }
        set { ud.set(newValue, forKey: "pp.lastError") }
    }

    // MARK: éléments déjà sauvegardés

    private var dir: URL {
        let d = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("photoplus", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }
    var uploadDir: URL {
        let d = dir.appendingPathComponent("envois", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }
    private var doneURL: URL { dir.appendingPathComponent("done.txt") }
    private var pendingURL: URL { dir.appendingPathComponent("pending.json") }
    private var doneCache: Set<String>?

    func done() -> Set<String> {
        lock.lock(); defer { lock.unlock() }
        if let c = doneCache { return c }
        var out = Set<String>()
        if let txt = try? String(contentsOf: doneURL, encoding: .utf8) {
            for line in txt.split(separator: "\n") {
                let id = line.split(separator: "\t", maxSplits: 1).first.map(String.init) ?? ""
                if !id.isEmpty { out.insert(id) }
            }
        }
        doneCache = out
        return out
    }

    func markDone(_ id: String, base: String) {
        lock.lock(); defer { lock.unlock() }
        doneCache?.insert(id)
        let line = "\(id)\t\(base)\n"
        if let h = try? FileHandle(forWritingTo: doneURL) {
            h.seekToEndOfFile()
            h.write(line.data(using: .utf8)!)
            try? h.close()
        } else {
            try? line.data(using: .utf8)!.write(to: doneURL)
        }
    }

    func resetDone() {
        lock.lock(); defer { lock.unlock() }
        try? FileManager.default.removeItem(at: doneURL)
        doneCache = nil
        lastError = ""
    }

    // MARK: envois en cours (survivent à la fermeture de l'appli)

    /// assetId → { base, remaining, mp? }
    func pending() -> [String: [String: Any]] {
        lock.lock(); defer { lock.unlock() }
        return readPending()
    }

    func setPending(_ p: [String: [String: Any]]) {
        lock.lock(); defer { lock.unlock() }
        writePending(p)
    }

    /// Lecture-modification-écriture atomique (les envois se terminent sur d'autres fils).
    @discardableResult
    func updatePending<T>(_ f: (inout [String: [String: Any]]) -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        var p = readPending()
        let out = f(&p)
        writePending(p)
        return out
    }

    private func readPending() -> [String: [String: Any]] {
        guard let d = try? Data(contentsOf: pendingURL),
              let o = try? JSONSerialization.jsonObject(with: d) as? [String: [String: Any]] else { return [:] }
        return o
    }

    private func writePending(_ p: [String: [String: Any]]) {
        if let d = try? JSONSerialization.data(withJSONObject: p) { try? d.write(to: pendingURL, options: .atomic) }
    }
}

enum Keychain {
    static func write(_ account: String, _ value: String) {
        let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "app.photoplus.mobile", kSecAttrAccount as String: account]
        SecItemDelete(base as CFDictionary)
        if value.isEmpty { return }
        var add = base
        add[kSecValueData as String] = value.data(using: .utf8)!
        // lisible quand le téléphone est verrouillé (sauvegarde de nuit), jamais copié sur un autre appareil
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }

    static func read(_ account: String) -> String? {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "app.photoplus.mobile", kSecAttrAccount as String: account,
                                kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }
}
