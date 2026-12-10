import Foundation
import Photos
import UIKit
import Network
import ImageIO
import BackgroundTasks

/// Sauvegarde de la pellicule iPhone vers Photo +.
///
/// Pour chaque photo ou vidéo :
///  1. l'original est extrait tel quel de la photothèque (HEIC, vidéo HEVC, RAW, et la vidéo d'une Live Photo),
///     téléchargé depuis iCloud si l'iPhone n'en garde qu'une version optimisée ;
///  2. le serveur donne des liens d'envoi (ou répond « exists » si le fichier est déjà dans Photo +) ;
///  3. vignette, aperçu et métadonnées sont envoyés tout de suite (petits) ;
///  4. l'original part par une session d'envoi « en arrière-plan » d'iOS, qui continue même
///     quand on quitte l'appli.
final class BackupEngine: NSObject {
    static let shared = BackupEngine()

    static let processingTaskId = "app.photoplus.mobile.backup"
    static let refreshTaskId = "app.photoplus.mobile.refresh"

    let store = BackupStore.shared
    private let lock = NSLock()
    private let monitor = NWPathMonitor()
    private var path: NWPath?
    private var runTask: Task<Bool, Never>?
    private var stopRequested = false
    private var changeTimer: Timer?
    private var bgCompletion: [String: () -> Void] = [:]
    private var observing = false

    // état lu par l'écran
    private(set) var phase = "idle"
    private(set) var current = ""
    private(set) var fileProgress = 0.0
    private(set) var total = 0
    private(set) var doneCount = 0
    private(set) var sent = 0
    private(set) var skipped = 0
    private(set) var failed = 0
    private(set) var bytes: Int64 = 0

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
        c.timeoutIntervalForResource = 7 * 24 * 3600
        return URLSession(configuration: c, delegate: self, delegateQueue: nil)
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
        lock.lock(); bgCompletion[identifier] = completion; lock.unlock()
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

    /// Quelques secondes de plus quand on quitte l'appli, pour finir de préparer l'élément en cours.
    private func keepAliveAfterLeaving() {
        guard runTask != nil else { return }
        var id: UIBackgroundTaskIdentifier = .invalid
        id = UIApplication.shared.beginBackgroundTask(withName: "photoplus") {
            self.stop()
            UIApplication.shared.endBackgroundTask(id)
        }
        Task {
            _ = await runTask?.value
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
        lock.lock()
        let running = runTask != nil
        lock.unlock()
        if running { return }
        stopRequested = false
        _ = Task { await self.runPass(budget: 6 * 3600) }
    }

    func stop() {
        stopRequested = true
    }

    var running: Bool {
        lock.lock(); defer { lock.unlock() }
        return runTask != nil
    }

    func networkOk() -> Bool {
        let p = path ?? monitor.currentPath
        guard p.status == .satisfied else { return false }
        return !store.wifiOnly || (!p.isExpensive && !p.isConstrained)
    }

    func status() -> [String: Any] {
        let pend = store.pending()
        return [
            "running": running || !pend.isEmpty,
            "phase": phase,
            "current": current,
            "fileProgress": fileProgress,
            "total": total,
            "done": doneCount,
            "pending": max(0, total - doneCount),
            "inFlight": pend.count,
            "sent": sent,
            "skipped": skipped,
            "failed": failed,
            "bytes": bytes,
            "lastRun": store.lastRun,
            "lastError": store.lastError,
            "networkOk": networkOk(),
        ]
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
        lock.lock(); runTask = nil; lock.unlock()
        return ok
    }

    private func pass(budget: TimeInterval) async -> Bool {
        let t0 = Date()
        sent = 0; skipped = 0; failed = 0; bytes = 0; current = ""
        defer {
            current = ""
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
        var failuresInARow = 0
        for asset in todo {
            if stopRequested { phase = "paused"; return false }
            if Date().timeIntervalSince(t0) > budget { phase = "paused"; return false }
            if store.pending()[asset.localIdentifier] != nil { continue }
            // pas plus de 2 éléments en attente d'envoi (place sur le téléphone)
            while store.pending().count >= 2 {
                if stopRequested || Date().timeIntervalSince(t0) > budget { phase = "paused"; return false }
                try? await Task.sleep(nanoseconds: 400_000_000)
            }
            if !networkOk() { phase = store.wifiOnly ? "waiting-wifi" : "offline"; return false }
            phase = "uploading"
            do {
                try await backup(asset)
                failuresInARow = 0
            } catch let e as HttpError {
                failed += 1
                store.lastError = "\(current) : \(e.message)"
                if [401, 403, 413].contains(e.status) { phase = "error"; return true }
                failuresInARow += 1
            } catch {
                if stopRequested { phase = "paused"; return false }
                failed += 1
                store.lastError = "\(current) : \(error.localizedDescription)"
                failuresInARow += 1
            }
            if failuresInARow >= 5 { phase = "error"; return false }
        }
        // attendre la fin des derniers envois (si l'appli reste ouverte)
        while !store.pending().isEmpty && !stopRequested && Date().timeIntervalSince(t0) < budget {
            phase = "uploading"
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
        phase = failed > 0 ? "error" : (store.pending().isEmpty ? "done" : "uploading")
        if failed == 0 { store.lastError = "" }
        return true
    }

    /// Envois perdus (appli fermée de force, téléphone redémarré) : ils seront refaits.
    private func reconcilePending() async {
        var live = Set<String>()
        for s in [wifiSession, anySession] {
            for t in await s.allTasks { if let d = t.taskDescription { live.insert(String(d.split(separator: "|").first ?? "")) } }
        }
        var p = store.pending()
        for k in p.keys where !live.contains(k) { p.removeValue(forKey: k) }
        store.setPending(p)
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
        let res = PHAssetResource.assetResources(for: asset)
        var picks: [PHAssetResource] = []
        if asset.mediaType == .video {
            if let v = res.first(where: { $0.type == .video }) ?? res.first(where: { $0.type == .fullSizeVideo }) { picks.append(v) }
        } else {
            if let p = res.first(where: { $0.type == .photo }) ?? res.first(where: { $0.type == .fullSizePhoto }) { picks.append(p) }
            // RAW + JPEG : le second fichier aussi
            if let alt = res.first(where: { $0.type == .alternatePhoto }) { picks.append(alt) }
            // Live Photo : la vidéo (même nom, .MOV) est réunie à la photo par le site
            if let v = res.first(where: { $0.type == .pairedVideo }) { picks.append(v) }
        }
        guard !picks.isEmpty else { throw HttpError(status: 0, message: "Aucun original trouvé") }
        current = picks[0].originalFilename
        fileProgress = 0

        // 1. extraction des originaux
        var files: [FileToSend] = []
        defer {
            // en cas d'erreur, ne pas laisser de copies sur le téléphone
            if store.pending()[asset.localIdentifier] == nil { for f in files { try? FileManager.default.removeItem(at: f.url) } }
        }
        for r in picks {
            let url = store.uploadDir.appendingPathComponent(UUID().uuidString + "-" + safe(r.originalFilename))
            let opts = PHAssetResourceRequestOptions()
            opts.isNetworkAccessAllowed = true // original gardé sur iCloud : il est téléchargé
            opts.progressHandler = { p in self.fileProgress = p * 0.3 }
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
        let body: [String: Any] = ["items": files.map { ["name": $0.name, "size": $0.size, "date": date] }]
        let resp = try await postJson("/api/upload", body)
        guard let items = resp["items"] as? [[String: Any]], items.count == files.count else { throw HttpError(status: 0, message: "Réponse inattendue du site") }
        if let e = items.first(where: { $0["error"] != nil })?["error"] as? String { throw HttpError(status: 400, message: e) }

        // 4. vignette + aperçu (une fois pour l'élément)
        var thumbs: (Data, Data)?
        if items.contains(where: { ($0["exists"] as? Bool) != true }) {
            thumbs = await derivatives(asset)
        }

        var toSend: [(FileToSend, String, String)] = []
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
            guard let o = r["o"] as? String else { throw HttpError(status: 0, message: "Lien d'envoi manquant") }
            toSend.append((f, o, b))
        }

        if toSend.isEmpty {
            skipped += 1
            store.markDone(asset.localIdentifier, base: firstBase)
            doneCount += 1
            return
        }

        // 5. originaux : session d'envoi d'iOS qui continue en arrière-plan
        var p = store.pending()
        p[asset.localIdentifier] = ["base": firstBase, "remaining": toSend.count, "bytes": toSend.reduce(0) { $0 + $1.0.size }]
        store.setPending(p)
        let session = store.wifiOnly ? wifiSession : anySession
        for (f, o, b) in toSend {
            guard let u = URL(string: o) else { continue }
            var req = URLRequest(url: u)
            req.httpMethod = "PUT"
            req.setValue(f.type, forHTTPHeaderField: "Content-Type")
            let task = session.uploadTask(with: req, fromFile: f.url)
            task.taskDescription = "\(asset.localIdentifier)|\(b)|\(f.url.path)"
            task.resume()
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
        if totalBytesExpectedToSend > 0 { fileProgress = 0.3 + 0.7 * Double(totalBytesSent) / Double(totalBytesExpectedToSend) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let d = task.taskDescription else { return }
        let parts = d.split(separator: "|", maxSplits: 2).map(String.init)
        guard parts.count == 3 else { return }
        let (assetId, base, path) = (parts[0], parts[1], parts[2])
        try? FileManager.default.removeItem(atPath: path)
        let code = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        var p = store.pending()
        guard var entry = p[assetId] else { return }
        if error == nil && code >= 200 && code < 300 {
            bytes += task.countOfBytesSent
            let remaining = (entry["remaining"] as? Int ?? 1) - 1
            if remaining <= 0 {
                p.removeValue(forKey: assetId)
                store.markDone(assetId, base: entry["base"] as? String ?? base)
                doneCount += 1
                sent += 1
            } else {
                entry["remaining"] = remaining
                p[assetId] = entry
            }
        } else {
            // sera refait à la prochaine passe
            p.removeValue(forKey: assetId)
            failed += 1
            store.lastError = error?.localizedDescription ?? "Envoi refusé par le stockage (\(code))"
        }
        store.setPending(p)
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        guard let id = session.configuration.identifier else { return }
        lock.lock()
        let done = bgCompletion.removeValue(forKey: id)
        lock.unlock()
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
