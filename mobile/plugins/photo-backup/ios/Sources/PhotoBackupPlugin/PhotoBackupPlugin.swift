import Foundation
import Capacitor
import Photos
import UIKit

/// Pont entre l'écran de l'appli (www/) et la sauvegarde native. Mêmes méthodes que la version Android.
@objc(PhotoBackupPlugin)
public class PhotoBackupPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PhotoBackupPlugin"
    public let jsName = "PhotoBackup"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getConfig", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setConfig", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "testConnection", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "permission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "askPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetDone", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keepAwake", returnType: CAPPluginReturnPromise),
    ]

    private var engine: BackupEngine { BackupEngine.shared }
    private var store: BackupStore { BackupStore.shared }

    override public func load() {
        engine.startObservingLibrary()
    }

    private func config() -> [String: Any] {
        [
            "platform": "ios",
            "server": store.server,
            "hasKey": store.configured,
            "auto": store.auto,
            "wifiOnly": store.wifiOnly,
            "videos": store.videos,
            "cameraOnly": true,
            "since": store.since,
        ]
    }

    @objc func getConfig(_ call: CAPPluginCall) { call.resolve(config()) }

    @objc func getKey(_ call: CAPPluginCall) { call.resolve(["key": store.key]) }

    @objc func setConfig(_ call: CAPPluginCall) {
        if let s = call.getString("server") { store.server = s }
        if let k = call.getString("key") { store.key = k }
        if let v = call.getBool("auto") { store.auto = v }
        if let v = call.getBool("wifiOnly") { store.wifiOnly = v }
        if let v = call.getBool("videos") { store.videos = v; engine.resetCount() }
        if let v = call.getDouble("since") { store.since = v; engine.resetCount() }
        engine.scheduleBackgroundTasks()
        DispatchQueue.global().async { self.engine.count() }
        call.resolve(config())
    }

    @objc func testConnection(_ call: CAPPluginCall) {
        let server = (call.getString("server") ?? BackupStore.defaultServer).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let key = call.getString("key") ?? ""
        Task {
            do {
                _ = try await engine.postJson("/api/upload", ["items": []], server: server, key: key)
                call.resolve(["ok": true])
            } catch let e as BackupEngine.HttpError {
                call.resolve(["ok": false, "status": e.status, "error": e.message])
            } catch {
                call.resolve(["ok": false, "error": "Site injoignable : \(error.localizedDescription)"])
            }
        }
    }

    private func permState() -> String {
        switch PHPhotoLibrary.authorizationStatus(for: .readWrite) {
        case .authorized: return "granted"
        case .limited: return "limited"
        case .notDetermined: return "prompt"
        default: return "denied"
        }
    }

    @objc func permission(_ call: CAPPluginCall) { call.resolve(["photos": permState()]) }

    @objc func askPermission(_ call: CAPPluginCall) {
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { _ in
            DispatchQueue.main.async {
                self.engine.startObservingLibrary()
                call.resolve(["photos": self.permState()])
            }
        }
    }

    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) }
            call.resolve()
        }
    }

    @objc func start(_ call: CAPPluginCall) {
        engine.start()
        call.resolve()
    }

    @objc func stop(_ call: CAPPluginCall) {
        engine.stop()
        call.resolve()
    }

    @objc func status(_ call: CAPPluginCall) {
        DispatchQueue.global().async {
            if self.engine.total == 0 { self.engine.count() }
            var s = self.engine.status()
            s["permission"] = self.permState()
            call.resolve(s)
        }
    }

    /// Écran allumé pendant le gros import : appli au premier plan = aucune limite d'iOS, envoi bien plus rapide.
    @objc func keepAwake(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        DispatchQueue.main.async {
            UIApplication.shared.isIdleTimerDisabled = on
            call.resolve()
        }
    }

    @objc func resetDone(_ call: CAPPluginCall) {
        store.resetDone()
        DispatchQueue.global().async { self.engine.count() }
        call.resolve()
    }
}

/// Appelé par l'AppDelegate de l'appli (par son nom, sans import) pendant le lancement :
/// iOS exige que les tâches de fond soient déclarées avant la fin du démarrage.
@objc(PhotoBackupBoot)
public class PhotoBackupBoot: NSObject {
    @objc public static func register() {
        BackupEngine.shared.boot()
    }

    @objc public static func handleEvents(_ identifier: String, completion: @escaping @convention(block) () -> Void) {
        BackupEngine.shared.handleEventsForBackgroundSession(identifier, completion: completion)
    }
}
