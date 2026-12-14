import Foundation
import Photos
import UIKit
import Network
import ImageIO
import BackgroundTasks

/// Sauvegarde de la pellicule iPhone vers Photo +.
///
/// Pour aller vite sur une grosse photothèque :
///  1. vérification par lots de 40 auprès du site, **sans extraire les fichiers** (nom, taille, date) :
///     ce qui est déjà en ligne est coché tout de suite ;
///  2. jusqu'à 3 éléments préparés en même temps (original extrait tel quel, téléchargé depuis iCloud si besoin,
///     vignette, aperçu, métadonnées) et jusqu'à 8 en cours d'envoi ;
///  3. les originaux partent par la session d'envoi « en arrière-plan » d'iOS, qui continue quand on quitte
///     l'appli ; au-delà de 48 Mo, en morceaux de 16 Mo : après une coupure, seuls les morceaux manquants repartent.
final class BackupEngine: NSObject {
    static let shared = BackupEngine()

    static let processingTaskId = "app.photoplus.mobile.backup"
    static let refreshTaskId = "app.photoplus.mobile.refresh"
    static let multipartMin: Int64 = 48 * 1024 * 1024
    static let checkBatch = 40
    static let parallelPrepare = 3
    static let maxInFlight = 8

    let store = BackupStore.shared
    private let lock = NSLock()
    private let monitor = NWPathMonitor()
    private var path: NWPath?
    private var runTask: Task<Bool, Never>?
    private var stopRequested = false
    private var changeTimer: Timer?
    private var bgCompletion: [String: () -> Void] = [:]
    private var observing = false

    // état lu par l'écran (protégé par `lock` pour ce qui change sur plusieurs fils)
    private(set) var phase = "idle"
    private var activeFiles: [String: Double] = [:]
    private var taskProgress: [Int: Int64] = [:]
    private(set) var total = 0
    private(set) var doneCount = 0
    private(set) var sent = 0
    private(set) var skipped = 0
    private(set) var failed = 0
    private(set) var bytes: Int64 = 0
    private(set) var remainingBytes: Int64 = -1
    private(set) var startedAt: Double = 0

    private lazy var wifiSession: URLSession = makeSession(wifiOnly: true)
    private lazy var anySession: URLSession = makeSession(wifiOnly: false)

    override init() {
        super.init()
        monitor.pathUpdateHandler = { [weak self] p in self?.path = p }
        monitor.start(queue: DispatchQueue(label: "photoplus.net"))
    }

    private func makeSession(wifiOnly: Bool) -> URLSession {
        let id = "app.photoplus.mobile.upload." + (wifiOnly ? "wifi" : "any")
        let c = URLSessionConfiguration.background(withIdentifier: id)
        c.isDiscretionary = false
        c.sessionSendsLaunchEvents = true
        c.allowsCellularAccess = !wifiOnly
        c.allowsExpensiveNetworkAccess = !wifiOnly
        c.allowsConstrainedNetworkAccess = !wifiOnly
        c.httpMaximumConnectionsPerHost = 6
        c.timeoutIntervalForResource = 7 * 24 * 3600
        return URLSession(configuration: c, delegate: self, delegateQueue: nil)
    }

    private func locked<T>(_ f: () -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return f()
    }

    // MARK: lancement de l'appli

    /// Appelé par l'AppDelegate pendant le lancement (obligatoire pour les tâches de fond d'iOS).
    func boot() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: BackupEngine.processingTaskId, using: nil) { task in
            self.handleBackgroundTask(task, budget: 25 * 60)
        }
        BGTaskScheduler.shared.register(forTaskWithIdentifier: BackupEngine.refreshTaskId, using: nil) { task in
            self.handleBackgroundTask(task, budget: 22)
        }
        _ = wifiSession
        _ = anySession
        NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            self.scheduleBackgroundTasks()
            self.keepAliveAfterLeaving()
        }
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            self.startObservingLibrary()
            if self.store.auto { self.start() }
        }
    }

    func handleEventsForBackgroundSession(_ identifier: String, completion: @escaping () -> Void) {
        locked { bgCompletion[identifier] = completion }
        _ = identifier.hasSuffix("wifi") ? wifiSession : anySession
    }

    func scheduleBackgroundTasks() {
        guard store.configured, store.auto else {
            BGTaskScheduler.shared.cancelAllTaskRequests()
            return
        }
        let p = BGProcessingTaskRequest(identifier: BackupEngine.processingTaskId)
        p.requiresNetworkConnectivity = true
        p.requiresExternalPower = false
        p.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(p)
        let r = BGAppRefreshTaskRequest(identifier: BackupEngine.refreshTaskId)
        r.earliestBeginDate = Date(timeIntervalSinceNow: 30 * 60)
        try? BGTaskScheduler.shared.submit(r)
    }

    private func handleBackgroundTask(_ task: BGTask, budget: TimeInterval) {
        scheduleBackgroundTasks()
        let t = Task { await self.runPass(budget: budget) }
        task.expirationHandler = { self.stop() }
        Task {
            let ok = await t.value
            task.setTaskCompleted(success: ok)
        }
    }

    /// Quelques secondes de plus quand on quitte l'appli, pour confier à iOS les envois en préparation.
    private func keepAliveAfterLeaving() {
        guard let current = locked({ runTask }) else { return }
        var id: UIBackgroundTaskIdentifier = .invalid
        id = UIApplication.shared.beginBackgroundTask(withName: "photoplus") {
            self.stop()
            UIApplication.shared.endBackgroundTask(id)
        }
        Task {
            _ = await current.value
            UIApplication.shared.endBackgroundTask(id)
        }
    }

    // MARK: nouvelles photos pendant que l'appli est ouverte

    func startObservingLibrary() {
        guard !observing, authorized else { return }
        observing = true
        PHPhotoLibrary.shared().register(self)
    }

    var authorized: Bool {
        let s = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        return s == .authorized || s == .limited
    }

    // MARK: commandes

    func start() {
        if running { return }
        stopRequested = false
        _ = Task { await self.runPass(budget: 6 * 3600) }
    }

    func stop() {
        stopRequested = true
    }

    var running: Bool { locked { runTask != nil } }

    func networkOk() -> Bool {
        let p = path ?? monitor.currentPath
        guard p.status == .satisfied else { return false }
        return !store.wifiOnly || (!p.isExpensive && !p.isConstrained)
    }

    func status() -> [String: Any] {
        let pend = store.pending()
        let (act, rem, b) = locked { (activeFiles, remainingBytes, bytes) }
        let list: [[String: Any]] = act.sorted { $0.key < $1.key }.map { ["name": $0.key, "progress": $0.value] }
        return [
            "running": running || !pend.isEmpty,
            "phase": phase,
            "active": list,
            "current": list.first?["name"] as? String ?? "",
            "fileProgress": list.first?["progress"] as? Double ?? 0,
            "total": total,
            "done": doneCount,
            "pending": max(0, total - doneCount),
            "inFlight": pend.count,
            "parallel": BackupEngine.parallelPrepare,
            "sent": sent,
            "skipped": skipped,
            "failed": failed,
            "bytes": b,
            "remainingBytes": rem,
            "startedAt": startedAt,
            "lastRun": store.lastRun,
            "lastError": store.lastError,
            "networkOk": networkOk(),
        ]
    }

    private func setActive(_ name: String, _ p: Double?) {
        locked { if let p = p { activeFiles[name] = p } else { activeFiles.removeValue(forKey: name) } }
    }

    private func addBytes(_ n: Int64) {
        locked {
            bytes += n
            if remainingBytes > 0 { remainingBytes = max(0, remainingBytes - n) }
        }
    }

    // MARK: liste de la pellicule

    func fetchAssets() -> PHFetchResult<PHAsset> {
        let o = PHFetchOptions()
        o.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        o.includeAssetSourceTypes = [.typeUserLibrary]
        var preds: [NSPredicate] = []
        if store.videos {
            preds.append(NSPredicate(format: "mediaType == %d OR mediaType == %d", PHAssetMediaType.image.rawValue, PHAssetMediaType.video.rawValue))
        } else {
            preds.append(NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue))
        }
        if store.since > 0 {
            preds.append(NSPredicate(format: "creationDate >= %@", Date(timeIntervalSince1970: store.since / 1000) as NSDate))
        }
        o.predicate = NSCompoundPredicate(andPredicateWithSubpredicates: preds)
        return PHAsset.fetchAssets(with: o)
    }

    func resetCount() { if !running { total = 0; doneCount = 0 } }

    /// Compte ce qui est déjà sauvegardé, sans rien envoyer.
    func count() {
        guard authorized, store.configured, !running else { return }
        let all = fetchAssets()
        let done = store.done()
        var n = 0
        all.enumerateObjects { a, _, _ in if done.contains(a.localIdentifier) { n += 1 } }
        total = all.count
        doneCount = n
    }

    /// Les fichiers d'origine d'un élément : photo (+ RAW) (+ vidéo de la Live Photo), ou vidéo.
    func originals(_ asset: PHAsset) -> [PHAssetResource] {
        let res = PHAssetResource.assetResources(for: asset)
        var picks: [PHAssetResource] = []
        if asset.mediaType == .video {
            if let v = res.first(where: { $0.type == .video }) ?? res.first(where: { $0.type == .fullSizeVideo }) { picks.append(v) }
        } else {
            if let p = res.first(where: { $0.type == .photo }) ?? res.first(where: { $0.type == .fullSizePhoto }) { picks.append(p) }
            if let alt = res.first(where: { $0.type == .alternatePhoto }) { picks.append(alt) }
            if let v = res.first(where: { $0.type == .pairedVideo }) { picks.append(v) }
        }
        return picks
    }

    /// Taille d'un original sans l'extraire (renseignée par Photos ; -1 si inconnue).
    func knownSize(_ r: PHAssetResource) -> Int64 {
        guard r.responds(to: NSSelectorFromString("fileSize")) else { return -1 }
        return (r.value(forKey: "fileSize") as? NSNumber)?.int64Value ?? -1
    }

    // MARK: une passe de sauvegarde

    @discardableResult
    func runPass(budget: TimeInterval) async -> Bool {
        lock.lock()
        if let t = runTask {
            lock.unlock()
            return await t.value
        }
        let t = Task<Bool, Never> { await self.pass(budget: budget) }
        runTask = t
        lock.unlock()
        let ok = await t.value
        locked { runTask = nil }
        return ok
    }

    private func pass(budget: TimeInterval) async -> Bool {
        let t0 = Date()
        locked {
            sent = 0; skipped = 0; failed = 0; bytes = 0; activeFiles = [:]; remainingBytes = -1
            startedAt = Date().timeIntervalSince1970 * 1000
        }
        defer {
            locked { activeFiles = [:] }
            store.lastRun = Date().timeIntervalSince1970 * 1000
        }
        guard store.configured else { phase = "idle"; return true }
        guard authorized else { phase = "no-permission"; return true }
        await reconcilePending()
        phase = "scanning"
        let all = fetchAssets()
        let done = store.done()
        var todo: [PHAsset] = []
        var n = 0
        all.enumerateObjects { a, _, _ in
            if done.contains(a.localIdentifier) { n += 1 } else { todo.append(a) }
        }
        total = all.count
        doneCount = n
        // volume restant (tailles connues par Photos)
        var rem: Int64 = 0
        for a in todo { for r in originals(a) { rem += max(0, knownSize(r)) } }
        locked { remainingBytes = rem }

        var failuresInARow = 0
        var i = 0
        while i < todo.count {
            if stopRequested || Date().timeIntervalSince(t0) > budget { phase = "paused"; return false }
            if !networkOk() { phase = store.wifiOnly ? "waiting-wifi" : "offline"; return false }
            let batch = Array(todo[i..<min(todo.count, i + BackupEngine.checkBatch)])
            i += batch.count

            // 1. vérification rapide du lot (sans rien extraire)
            phase = "checking"
            let toSend: [PHAsset]
            do {
                toSend = try await precheck(batch)
            } catch let e as HttpError {
                store.lastError = e.message
                if [401, 403, 413].contains(e.status) { phase = "error"; return true }
                toSend = batch
            } catch {
                toSend = batch
            }

            // 2. préparation en parallèle (3 à la fois), envois confiés à iOS
            await withTaskGroup(of: Bool.self) { group in
                var inGroup = 0
                var idx = 0
                while true {
                    while inGroup < BackupEngine.parallelPrepare, idx < toSend.count, !stopRequested, failuresInARow < 6 {
                        if !(await roomForMore(t0: t0, budget: budget)) { break }
                        let a = toSend[idx]
                        idx += 1
                        group.addTask { await self.backupSafely(a) }
                        inGroup += 1
                    }
                    guard let ok = await group.next() else { break }
                    inGroup -= 1
                    if ok { failuresInARow = 0 } else { failuresInARow += 1 }
                }
            }
            if failuresInARow >= 6 { phase = "error"; return false }
            if stopRequested { phase = "paused"; return false }
        }
        // attendre la fin des derniers envois (si l'appli reste ouverte)
        phase = "uploading"
        while !store.pending().isEmpty && !stopRequested && Date().timeIntervalSince(t0) < budget {
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
        phase = failed > 0 ? "error" : (store.pending().isEmpty ? "done" : "uploading")
        if failed == 0 { store.lastError = "" }
        return true
    }

    /// Attend qu'il y ait de la place (pas plus de 8 éléments confiés à iOS à la fois : place sur le téléphone).
    private func roomForMore(t0: Date, budget: TimeInterval) async -> Bool {
        while store.pending().count >= BackupEngine.maxInFlight {
            if stopRequested || Date().timeIntervalSince(t0) > budget { return false }
            phase = "uploading"
            try? await Task.sleep(nanoseconds: 300_000_000)
        }
        return !stopRequested && Date().timeIntervalSince(t0) <= budget && networkOk()
    }

    private func backupSafely(_ asset: PHAsset) async -> Bool {
        if store.pending()[asset.localIdentifier] != nil { return true }
        phase = "uploading"
        do {
            try await backup(asset)
            return true
        } catch let e as HttpError {
            locked { failed += 1 }
            store.lastError = e.message
            if [401, 403, 413].contains(e.status) { stop() }
            return false
        } catch {
            if stopRequested { return true }
            locked { failed += 1 }
            store.lastError = error.localizedDescription
            return false
        }
    }

    /// Demande au site, pour tout le lot à la fois, ce qui est déjà en ligne. Renvoie ce qu'il reste à envoyer.
    private func precheck(_ batch: [PHAsset]) async throws -> [PHAsset] {
        var items: [[String: Any]] = []
        var owners: [Int] = []
        var unknown = Set<Int>()
        for (k, a) in batch.enumerated() {
            let date = localIso(a.creationDate ?? Date())
            for r in originals(a) {
                let size = knownSize(r)
                if size < 0 { unknown.insert(k); continue }
                items.append(["name": r.originalFilename, "size": size, "date": date])
                owners.append(k)
            }
        }
        guard !items.isEmpty else { return batch }
        let resp = try await postJson("/api/upload", ["items": items])
        guard let out = resp["items"] as? [[String: Any]], out.count == items.count else { return batch }
        var missing = unknown
        for (j, r) in out.enumerated() where (r["exists"] as? Bool) != true { missing.insert(owners[j]) }
        var left: [PHAsset] = []
        for (k, a) in batch.enumerated() {
            if missing.contains(k) { left.append(a); continue }
            store.markDone(a.localIdentifier, base: "")
            let sz = originals(a).reduce(Int64(0)) { $0 + max(0, knownSize($1)) }
            locked {
                doneCount += 1
                skipped += 1
                if remainingBytes > 0 { remainingBytes = max(0, remainingBytes - sz) }
            }
        }
        return left
    }

    /// Envois perdus (appli fermée de force, téléphone redémarré) : les morceaux encore sur le téléphone repartent,
    /// le reste sera refait.
    private func reconcilePending() async {
        var live = Set<String>()
        for s in [wifiSession, anySession] {
            for t in await s.allTasks {
                if let d = t.taskDescription {
                    let parts = d.split(separator: "|")
                    if parts.count > 1 { live.insert(String(parts[1])) }
                }
            }
        }
        var resubmit: [(String, [String: Any])] = []
        var dropped: [[String: Any]] = []
        store.updatePending { p in
            for (assetId, entry) in p where !live.contains(assetId) {
                let mp = entry["mp"] as? [String: [String: Any]] ?? [:]
                let open = mp.filter { ($0.value["completed"] as? Bool) != true }
                let remaining = entry["remaining"] as? Int ?? 0
                // fichiers ordinaires perdus, ou rien à reprendre : on recommencera
                if open.isEmpty || remaining > open.count {
                    p.removeValue(forKey: assetId)
                    dropped.append(contentsOf: Array(mp.values))
                    continue
                }
                resubmit.append((assetId, entry))
            }
        }
        for f in dropped { removeParts(f) }
        for (assetId, entry) in resubmit {
            let mp = entry["mp"] as? [String: [String: Any]] ?? [:]
            for (b, f) in mp where (f["completed"] as? Bool) != true {
                do {
                    try await resumeMultipart(assetId: assetId, b: b, file: f)
                } catch {
                    store.updatePending { $0.removeValue(forKey: assetId) }
                    removeParts(f)
                }
            }
        }
    }

    private func removeParts(_ f: [String: Any]) {
        for path in (f["files"] as? [String: String] ?? [:]).values { try? FileManager.default.removeItem(atPath: path) }
    }

    struct FileToSend {
        let resource: PHAssetResource
        let name: String
        let url: URL
        let size: Int64
        let kind: String
        let type: String
    }

    private func backup(_ asset: PHAsset) async throws {
        let picks = originals(asset)
        guard !picks.isEmpty else { throw HttpError(status: 0, message: "Aucun original trouvé") }
        let label = picks[0].originalFilename
        setActive(label, 0)
        defer { setActive(label, nil) }

        // 1. extraction des originaux
        var files: [FileToSend] = []
        var handedOver = false
        defer {
            // en cas d'erreur, ne pas laisser de copies sur le téléphone
            if !handedOver { for f in files { try? FileManager.default.removeItem(at: f.url) } }
        }
        for r in picks {
            let url = store.uploadDir.appendingPathComponent(UUID().uuidString + "-" + safe(r.originalFilename))
            let opts = PHAssetResourceRequestOptions()
            opts.isNetworkAccessAllowed = true // original gardé sur iCloud : il est téléchargé
            opts.progressHandler = { p in self.setActive(label, p) }
            try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                PHAssetResourceManager.default().writeData(for: r, toFile: url, options: opts) { err in
                    if let err = err { c.resume(throwing: err) } else { c.resume() }
                }
            }
            if stopRequested { throw CancellationError() }
            let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
            let size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
            let isVideo = r.type == .video || r.type == .fullSizeVideo || r.type == .pairedVideo
            files.append(FileToSend(resource: r, name: r.originalFilename, url: url, size: size, kind: isVideo ? "video" : "image", type: mime(r.originalFilename)))
        }

        // 2. date et métadonnées (comme le site : date EXIF de la photo, sinon date de création)
        var exif: [String: Any] = [:]
        var date = localIso(asset.creationDate ?? Date())
        var dateSource = "appli"
        if files[0].kind == "image", let info = readExif(files[0].url) {
            exif = info.exif
            if let d = info.date { date = d; dateSource = "exif" }
        }
        if exif["width"] == nil { exif["width"] = asset.pixelWidth; exif["height"] = asset.pixelHeight }
        var gps: [String: Double]?
        if let loc = asset.location {
            gps = ["lat": (loc.coordinate.latitude * 1e6).rounded() / 1e6, "lon": (loc.coordinate.longitude * 1e6).rounded() / 1e6]
        }

        // 3. liens d'envoi (le serveur répond « exists » pour ce qui est déjà dans Photo +)
        let body: [String: Any] = ["items": files.map { f -> [String: Any] in
            var o: [String: Any] = ["name": f.name, "size": f.size, "date": date]
            if f.size >= BackupEngine.multipartMin { o["multipart"] = true; o["type"] = f.type }
            return o
        }]
        let resp = try await postJson("/api/upload", body)
        guard let items = resp["items"] as? [[String: Any]], items.count == files.count else { throw HttpError(status: 0, message: "Réponse inattendue du site") }
        if let e = items.first(where: { $0["error"] != nil })?["error"] as? String { throw HttpError(status: 400, message: e) }

        // 4. vignette + aperçu (une fois pour l'élément)
        var thumbs: (Data, Data)?
        if items.contains(where: { ($0["exists"] as? Bool) != true }) {
            thumbs = await derivatives(asset)
        }

        var toSend: [(FileToSend, [String: Any], String)] = []
        var firstBase = ""
        for (i, f) in files.enumerated() {
            let r = items[i]
            let b = r["b"] as? String ?? ""
            if i == 0 { firstBase = b }
            if (r["exists"] as? Bool) == true {
                try? FileManager.default.removeItem(at: f.url)
                continue
            }
            if let th = thumbs, let tu = r["t"] as? String, let pu = r["p"] as? String {
                try await put(tu, data: th.0, type: "image/jpeg")
                try await put(pu, data: th.1, type: "image/jpeg")
            }
            var meta: [String: Any] = [
                "originalName": f.name, "size": f.size, "type": f.type, "kind": f.kind,
                "date": date, "dateSource": dateSource, "source": "appli iPhone",
                "uploadedAt": ISO8601DateFormatter().string(from: Date()),
            ]
            if i == 0 || f.kind == "image" { meta["exif"] = exif }
            if let g = gps { meta["gps"] = g }
            if f.kind == "video" && asset.mediaType == .video { meta["duration"] = asset.duration }
            if f.resource.type == .pairedVideo { meta["livePhotoVideo"] = true }
            if asset.mediaSubtypes.contains(.photoLive) && f.resource.type != .pairedVideo { meta["live"] = true }
            if let mu = r["m"] as? String {
                let d = try JSONSerialization.data(withJSONObject: meta)
                try await put(mu, data: d, type: "application/json")
            }
            toSend.append((f, r, b))
        }

        if toSend.isEmpty {
            store.markDone(asset.localIdentifier, base: firstBase)
            let sz = files.reduce(Int64(0)) { $0 + $1.size }
            locked {
                skipped += 1
                doneCount += 1
                if remainingBytes > 0 { remainingBytes = max(0, remainingBytes - sz) }
            }
            return
        }

        // 5. originaux : session d'envoi d'iOS qui continue en arrière-plan
        let assetId = asset.localIdentifier
        let session = store.wifiOnly ? wifiSession : anySession
        var mpFiles: [String: [String: Any]] = [:]
        var tasks: [URLSessionUploadTask] = []
        for (f, r, b) in toSend {
            if let uploadId = r["uploadId"] as? String, let partSize = (r["partSize"] as? NSNumber)?.int64Value {
                // gros fichier : coupé en morceaux sur le téléphone, chaque morceau part seul
                let parts = try split(f.url, partSize: partSize)
                try? FileManager.default.removeItem(at: f.url)
                var paths: [String: String] = [:]
                for (n, u) in parts.enumerated() { paths[String(n + 1)] = u.path }
                mpFiles[b] = ["name": f.name, "uploadId": uploadId, "count": parts.count, "files": paths, "etags": [String: String]()]
                let urls = try await signParts(b: b, name: f.name, uploadId: uploadId, parts: Array(1...max(1, parts.count)))
                for (n, u) in parts.enumerated() {
                    guard let s = urls[String(n + 1)], let su = URL(string: s) else { throw HttpError(status: 0, message: "Lien de morceau manquant") }
                    var req = URLRequest(url: su)
                    req.httpMethod = "PUT"
                    let task = session.uploadTask(with: req, fromFile: u)
                    task.taskDescription = "mp|\(assetId)|\(b)|\(n + 1)"
                    tasks.append(task)
                }
            } else {
                guard let o = r["o"] as? String, let u = URL(string: o) else { throw HttpError(status: 0, message: "Lien d'envoi manquant") }
                var req = URLRequest(url: u)
                req.httpMethod = "PUT"
                req.setValue(f.type, forHTTPHeaderField: "Content-Type")
                let task = session.uploadTask(with: req, fromFile: f.url)
                task.taskDescription = "f|\(assetId)|\(b)|\(f.url.path)"
                tasks.append(task)
            }
        }
        let count = toSend.count
        let mpCopy = mpFiles
        store.updatePending { p in
            var e: [String: Any] = ["base": firstBase, "remaining": count]
            if !mpCopy.isEmpty { e["mp"] = mpCopy }
            p[assetId] = e
        }
        handedOver = true
        for t in tasks { t.resume() }
    }

    /// Découpe un fichier en morceaux (fichiers séparés : une session d'arrière-plan n'envoie que des fichiers entiers).
    private func split(_ url: URL, partSize: Int64) throws -> [URL] {
        let h = try FileHandle(forReadingFrom: url)
        defer { try? h.close() }
        var out: [URL] = []
        var n = 0
        while true {
            guard let chunk = try h.read(upToCount: Int(partSize)), !chunk.isEmpty else { break }
            n += 1
            let u = url.deletingLastPathComponent().appendingPathComponent(url.lastPathComponent + ".part\(n)")
            try chunk.write(to: u)
            out.append(u)
        }
        return out
    }

    private func signParts(b: String, name: String, uploadId: String, parts: [Int]) async throws -> [String: String] {
        var out: [String: String] = [:]
        var i = 0
        while i < parts.count {
            let group = Array(parts[i..<min(parts.count, i + 200)])
            let r = try await postJson("/api/multipart", ["action": "sign", "b": b, "name": name, "uploadId": uploadId, "parts": group])
            for (k, v) in r["urls"] as? [String: Any] ?? [:] { if let s = v as? String { out[k] = s } }
            i += group.count
        }
        return out
    }

    /// Reprise d'un gros fichier : renvoie seulement les morceaux que le stockage n'a pas reçus.
    private func resumeMultipart(assetId: String, b: String, file f: [String: Any]) async throws {
        guard let name = f["name"] as? String, let uploadId = f["uploadId"] as? String, let count = f["count"] as? Int, count > 0 else {
            throw HttpError(status: 0, message: "Envoi illisible")
        }
        var etags = f["etags"] as? [String: String] ?? [:]
        let r = try await postJson("/api/multipart", ["action": "list", "b": b, "name": name, "uploadId": uploadId])
        for q in r["parts"] as? [[String: Any]] ?? [] {
            if let n = q["n"] as? Int, let e = q["etag"] as? String { etags[String(n)] = e }
        }
        let files = f["files"] as? [String: String] ?? [:]
        let missing = (1...count).filter { etags[String($0)] == nil }
        let known = etags
        store.updatePending { p in
            guard var e = p[assetId], var mp = e["mp"] as? [String: [String: Any]], var one = mp[b] else { return }
            one["etags"] = known
            mp[b] = one
            e["mp"] = mp
            p[assetId] = e
        }
        if missing.isEmpty {
            try await completeMultipart(assetId: assetId, b: b)
            return
        }
        for n in missing {
            guard let path = files[String(n)], FileManager.default.fileExists(atPath: path) else {
                throw HttpError(status: 0, message: "Morceau \(n) perdu")
            }
        }
        let urls = try await signParts(b: b, name: name, uploadId: uploadId, parts: missing)
        let session = store.wifiOnly ? wifiSession : anySession
        for n in missing {
            guard let s = urls[String(n)], let su = URL(string: s), let path = files[String(n)] else { continue }
            var req = URLRequest(url: su)
            req.httpMethod = "PUT"
            let task = session.uploadTask(with: req, fromFile: URL(fileURLWithPath: path))
            task.taskDescription = "mp|\(assetId)|\(b)|\(n)"
            task.resume()
        }
    }

    /// Tous les morceaux sont reçus : le stockage les assemble en un seul fichier, identique à l'original.
    private func completeMultipart(assetId: String, b: String) async throws {
        guard let f = (store.pending()[assetId]?["mp"] as? [String: [String: Any]])?[b],
              let name = f["name"] as? String, let uploadId = f["uploadId"] as? String else { return }
        let etags = f["etags"] as? [String: String] ?? [:]
        let parts: [[String: Any]] = etags.compactMap { k, v in Int(k).map { ["n": $0, "etag": v] } }
        _ = try await postJson("/api/multipart", ["action": "complete", "b": b, "name": name, "uploadId": uploadId, "parts": parts])
        removeParts(f)
        fileFinished(assetId: assetId, base: b, ok: true, error: nil, markMp: b)
    }

    /// Un fichier de l'élément est arrivé (ou a échoué) : quand tous sont là, l'élément est coché.
    private func fileFinished(assetId: String, base: String, ok: Bool, error: String?, markMp: String? = nil) {
        var dropped: [[String: Any]] = []
        let finished: String? = store.updatePending { p in
            guard var entry = p[assetId] else { return nil }
            if !ok {
                if let mp = entry["mp"] as? [String: [String: Any]] { dropped = Array(mp.values) }
                p.removeValue(forKey: assetId)
                return nil
            }
            if let b = markMp, var mp = entry["mp"] as? [String: [String: Any]], var one = mp[b] {
                one["completed"] = true
                mp[b] = one
                entry["mp"] = mp
            }
            let remaining = (entry["remaining"] as? Int ?? 1) - 1
            if remaining <= 0 {
                p.removeValue(forKey: assetId)
                return entry["base"] as? String ?? base
            }
            entry["remaining"] = remaining
            p[assetId] = entry
            return nil
        }
        for f in dropped { removeParts(f) }
        if let b = finished {
            store.markDone(assetId, base: b)
            locked { doneCount += 1; sent += 1 }
        }
        if !ok {
            locked { failed += 1 }
            store.lastError = error ?? "Envoi refusé par le stockage"
        }
    }

    // MARK: vignettes

    private func derivatives(_ asset: PHAsset) async -> (Data, Data)? {
        await withCheckedContinuation { c in
            DispatchQueue.global(qos: .utility).async {
                let o = PHImageRequestOptions()
                o.isSynchronous = true
                o.deliveryMode = .highQualityFormat
                o.isNetworkAccessAllowed = true
                o.resizeMode = .fast
                var img: UIImage?
                PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: 2048, height: 2048), contentMode: .aspectFit, options: o) { i, _ in img = i }
                guard let image = img else { return c.resume(returning: nil) }
                let previewMax: CGFloat = asset.mediaType == .video ? 1280 : 2048
                guard let p = self.jpeg(image, max: previewMax, quality: 0.86), let t = self.jpeg(image, max: 480, quality: 0.8) else { return c.resume(returning: nil) }
                c.resume(returning: (t, p))
            }
        }
    }

    private func jpeg(_ img: UIImage, max: CGFloat, quality: CGFloat) -> Data? {
        let w = img.size.width * img.scale, h = img.size.height * img.scale
        let k = min(1, max / Swift.max(w, h))
        let size = CGSize(width: (w * k).rounded(), height: (h * k).rounded())
        let f = UIGraphicsImageRendererFormat()
        f.scale = 1
        f.opaque = true
        let out = UIGraphicsImageRenderer(size: size, format: f).image { _ in img.draw(in: CGRect(origin: .zero, size: size)) }
        return out.jpegData(compressionQuality: quality)
    }

    private func readExif(_ url: URL) -> (date: String?, exif: [String: Any])? {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [String: Any] else { return nil }
        let ex = props[kCGImagePropertyExifDictionary as String] as? [String: Any] ?? [:]
        let tiff = props[kCGImagePropertyTIFFDictionary as String] as? [String: Any] ?? [:]
        var out: [String: Any] = [:]
        out["make"] = tiff[kCGImagePropertyTIFFMake as String]
        out["model"] = tiff[kCGImagePropertyTIFFModel as String]
        out["software"] = tiff[kCGImagePropertyTIFFSoftware as String]
        out["lens"] = ex[kCGImagePropertyExifLensModel as String]
        out["iso"] = (ex[kCGImagePropertyExifISOSpeedRatings as String] as? [Any])?.first
        out["fNumber"] = ex[kCGImagePropertyExifFNumber as String]
        out["exposure"] = ex[kCGImagePropertyExifExposureTime as String]
        out["focal"] = ex[kCGImagePropertyExifFocalLength as String]
        out["offset"] = ex[kCGImagePropertyExifOffsetTimeOriginal as String]
        out["width"] = props[kCGImagePropertyPixelWidth as String]
        out["height"] = props[kCGImagePropertyPixelHeight as String]
        out = out.filter { !($0.value is NSNull) }
        var date: String?
        if let d = (ex[kCGImagePropertyExifDateTimeOriginal as String] ?? ex[kCGImagePropertyExifDateTimeDigitized as String]) as? String, d.count >= 19, !d.hasPrefix("0000") {
            let c = Array(d)
            date = "\(String(c[0..<4]))-\(String(c[5..<7]))-\(String(c[8..<10]))T\(String(c[11..<19]))"
        }
        return (date, out)
    }

    // MARK: réseau

    struct HttpError: Error {
        let status: Int
        let message: String
    }

    func postJson(_ path: String, _ body: [String: Any], server: String? = nil, key: String? = nil) async throws -> [String: Any] {
        guard let url = URL(string: (server ?? store.server) + path) else { throw HttpError(status: 0, message: "Adresse du site invalide") }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 60
        req.setValue("Bearer \(key ?? store.key)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        if code >= 400 { throw HttpError(status: code, message: obj["error"] as? String ?? "Erreur \(code)") }
        return obj
    }

    private func put(_ url: String, data: Data, type: String) async throws {
        guard let u = URL(string: url) else { return }
        var last: Error?
        for attempt in 1...3 {
            do {
                var req = URLRequest(url: u)
                req.httpMethod = "PUT"
                req.setValue(type, forHTTPHeaderField: "Content-Type")
                let (_, resp) = try await URLSession.shared.upload(for: req, from: data)
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if code >= 200 && code < 300 { return }
                last = HttpError(status: code, message: "Envoi refusé par le stockage (\(code))")
            } catch { last = error }
            try? await Task.sleep(nanoseconds: UInt64(attempt) * 1_500_000_000)
        }
        throw last ?? HttpError(status: 0, message: "Envoi impossible")
    }

    // MARK: utilitaires

    private func safe(_ n: String) -> String {
        String(n.map { $0.isLetter || $0.isNumber || $0 == "." || $0 == "_" || $0 == "-" ? $0 : "_" })
    }

    private func localIso(_ d: Date) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone.current
        f.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
        return f.string(from: d)
    }

    private func mime(_ name: String) -> String {
        switch (name as NSString).pathExtension.lowercased() {
        case "heic": return "image/heic"
        case "heif", "hif": return "image/heif"
        case "jpg", "jpeg": return "image/jpeg"
        case "png": return "image/png"
        case "gif": return "image/gif"
        case "dng": return "image/x-adobe-dng"
        case "mov": return "video/quicktime"
        case "mp4", "m4v": return "video/mp4"
        default: return "application/octet-stream"
        }
    }
}

// MARK: - fin des envois en arrière-plan

extension BackupEngine: URLSessionDataDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        addBytes(bytesSent)
        locked { taskProgress[task.taskIdentifier] = totalBytesSent }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let d = task.taskDescription else { return }
        let parts = d.split(separator: "|", maxSplits: 3).map(String.init)
        guard parts.count == 4 else { return }
        let (kind, assetId, b, extra) = (parts[0], parts[1], parts[2], parts[3])
        let http = task.response as? HTTPURLResponse
        let code = http?.statusCode ?? 0
        let ok = error == nil && code >= 200 && code < 300
        let sentHere = locked { taskProgress.removeValue(forKey: task.taskIdentifier) } ?? 0
        if !ok && sentHere > 0 { locked { bytes = max(0, bytes - sentHere) } }

        if kind == "f" {
            try? FileManager.default.removeItem(atPath: extra)
            fileFinished(assetId: assetId, base: b, ok: ok, error: error?.localizedDescription ?? "Envoi refusé par le stockage (\(code))")
            return
        }
        // morceau d'un gros fichier
        guard ok, let etag = http?.value(forHTTPHeaderField: "ETag"), !etag.isEmpty else {
            // le morceau reste sur le téléphone : il repartira à la prochaine passe
            locked { failed += 1 }
            store.lastError = error?.localizedDescription ?? "Morceau refusé par le stockage (\(code))"
            return
        }
        var donePart: String?
        let allIn: Bool = store.updatePending { p in
            guard var e = p[assetId], var mp = e["mp"] as? [String: [String: Any]], var one = mp[b] else { return false }
            var etags = one["etags"] as? [String: String] ?? [:]
            etags[extra] = etag
            one["etags"] = etags
            donePart = (one["files"] as? [String: String])?[extra]
            mp[b] = one
            e["mp"] = mp
            p[assetId] = e
            return etags.count >= (one["count"] as? Int ?? Int.max)
        }
        if let path = donePart { try? FileManager.default.removeItem(atPath: path) }
        if allIn {
            let sem = DispatchSemaphore(value: 0)
            Task {
                do { try await self.completeMultipart(assetId: assetId, b: b) } catch {
                    // sera retenté à la prochaine passe (les morceaux sont déjà chez le stockage)
                    self.store.lastError = error.localizedDescription
                }
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + 25)
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        guard let id = session.configuration.identifier else { return }
        let done = locked { bgCompletion.removeValue(forKey: id) }
        DispatchQueue.main.async { done?() }
    }
}

// MARK: - nouvelles photos

extension BackupEngine: PHPhotoLibraryChangeObserver {
    func photoLibraryDidChange(_ changeInstance: PHChange) {
        guard store.auto, store.configured else { return }
        DispatchQueue.main.async {
            guard UIApplication.shared.applicationState == .active else { return }
            self.changeTimer?.invalidate()
            self.changeTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: false) { _ in self.start() }
        }
    }
}
