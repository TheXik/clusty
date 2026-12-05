import CryptoKit
import Foundation
import Network
import Observation

/// Where a fully verified model lives. Only handed out by `WhisperModelStore.readyFolders()`.
nonisolated struct WhisperFolders: Sendable, Equatable {
    var model: URL
    var tokenizer: URL
}

/// Downloads, verifies and keeps the pinned WhisperKit model (`WhisperManifest`).
///
/// - Source: Hugging Face at a fixed commit for the model and for the tokenizer, never `main`.
/// - Wi-Fi only: a background URLSession that may not use cellular, expensive or constrained networks.
///   It keeps going while Pajama is suspended and resumes broken files from resume data.
/// - Storage: Application Support/WhisperModel/<revision>, excluded from iCloud backup, with
///   NSFileProtectionCompleteUntilFirstUserAuthentication. Not `.complete`: a watch clip can arrive
///   while the iPhone is locked, and the relay must still read the model then. The files hold no user
///   data, only public weights, so readable after the first unlock is the right class.
/// - Integrity: every file is checked against its committed SHA-256 before anything loads. A file that
///   does not match is deleted and downloaded again. Files not in the manifest are removed. A full hash
///   runs once per process, later loads in the same process re-check size, inode and modification date.
@Observable
final class WhisperModelStore {
    static let shared = WhisperModelStore()

    enum State: Equatable {
        case notDownloaded
        case downloading(Double)
        case waitingForWiFi(Double)
        case verifying
        /// First load: Core ML compiles the model for the Neural Engine. Apple's engine is used meanwhile.
        case compiling
        case ready
        case failed(String)
    }

    private(set) var state: State = .notDownloaded
    private(set) var onWiFi = false
    /// The last file problem found by a check (path and reason), for Settings and the bench.
    private(set) var lastProblem: String?

    var isReady: Bool { state == .ready }

    @ObservationIgnored private var session: URLSession!
    @ObservationIgnored private let delegate = WhisperDownloadDelegate()
    /// Local path of a file being downloaded, with its bytes received so far.
    @ObservationIgnored private var inFlight: [String: Int64] = [:]
    /// Files hashed and matched in this process.
    @ObservationIgnored private var verified: [String: WhisperFingerprint] = [:]
    @ObservationIgnored private var retries: [String: Int] = [:]
    @ObservationIgnored private var hashing = false
    @ObservationIgnored private var compileTask: Task<Void, Never>?
    @ObservationIgnored private let monitor = NWPathMonitor()

    static let sessionId = "com.lukashellesch.pajama.whisper-model"
    private static let requestedKey = "whisper.downloadRequested"
    private static let voiceUsedKey = "whisper.voiceUsed"
    private static let userDeletedKey = "whisper.userDeleted"
    private static let compiledKey = "whisper.compiledRevision"
    private static let maxRetries = 3

    // MARK: Paths

    nonisolated static var base: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appending(path: "WhisperModel")
    }
    nonisolated static var root: URL { base.appending(path: WhisperManifest.modelRevision) }
    nonisolated static var resumeDir: URL { base.appending(path: "resume") }
    nonisolated static var folders: WhisperFolders {
        WhisperFolders(model: root.appending(path: "model/\(WhisperManifest.variant)"), tokenizer: root.appending(path: "tokenizer"))
    }

    // MARK: Lifecycle

    private init() {
        let config = URLSessionConfiguration.background(withIdentifier: Self.sessionId)
        config.allowsCellularAccess = false
        config.allowsExpensiveNetworkAccess = false
        config.allowsConstrainedNetworkAccess = false
        config.isDiscretionary = false
        config.sessionSendsLaunchEvents = false
        config.httpMaximumConnectionsPerHost = 4
        session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)

        monitor.pathUpdateHandler = { path in
            let wifi = path.status == .satisfied && path.usesInterfaceType(.wifi) && !path.isExpensive && !path.isConstrained
            Task { @MainActor in WhisperModelStore.shared.networkChanged(wifi: wifi) }
        }
        monitor.start(queue: .global(qos: .utility))
        Self.prepareBase()
        // Files on disk are not "not downloaded" until the first check says so.
        if WhisperManifest.files.contains(where: { FileManager.default.fileExists(atPath: Self.root.appending(path: $0.local).path) }) {
            state = .verifying
        }
        Task { await reattach() }
    }

    /// Picks up downloads that ran while Pajama was suspended or killed, then checks what is on disk.
    private func reattach() async {
        for t in await session.allTasks {
            guard let path = t.taskDescription else { continue }
            if t.state == .running || t.state == .suspended {
                inFlight[path] = t.countOfBytesReceived
                if t.state == .suspended { t.resume() }
            }
        }
        if !inFlight.isEmpty { updateProgress() }
        await verifyPresent()
    }

    // MARK: User actions

    /// Settings "Download", or the automatic start on Wi-Fi after the first voice use.
    func startDownload() {
        UserDefaults.standard.set(true, forKey: Self.requestedKey)
        UserDefaults.standard.set(false, forKey: Self.userDeletedKey)
        retries = [:]
        let missing = WhisperManifest.files.filter { verified[$0.local] == nil }.reduce(Int64(0)) { $0 + $1.size }
        if let free = Self.freeBytes(), free < missing + 300_000_000 {
            state = .failed("Needs about \(Self.gb(missing + 300_000_000)) free on this iPhone.")
            UserDefaults.standard.set(false, forKey: Self.requestedKey)
            return
        }
        if case .failed = state { state = .notDownloaded }
        Task { await verifyPresent() }
    }

    /// Settings "Delete". Also stops a running download. Voice falls back to Apple's engine.
    func delete() {
        UserDefaults.standard.set(false, forKey: Self.requestedKey)
        UserDefaults.standard.set(true, forKey: Self.userDeletedKey)
        UserDefaults.standard.removeObject(forKey: Self.compiledKey)
        compileTask?.cancel()
        compileTask = nil
        inFlight = [:]
        verified = [:]
        retries = [:]
        state = .notDownloaded
        let session = self.session!
        Task {
            for t in await session.allTasks { t.cancel() }
            await WhisperEngine.shared.unload()
            try? FileManager.default.removeItem(at: Self.root)
            try? FileManager.default.removeItem(at: Self.resumeDir)
            Self.prepareBase()
        }
    }

    /// Every voice use calls this. The first one arms the automatic download, which starts on Wi-Fi.
    func noteVoiceUse() {
        UserDefaults.standard.set(true, forKey: Self.voiceUsedKey)
        autoStartIfWanted()
    }

    /// The verified folders when the model is ready, else nil (the caller uses Apple's engine).
    func readyFolders() -> WhisperFolders? {
        guard state == .ready else { return nil }
        for f in WhisperManifest.files {
            guard let known = verified[f.local], WhisperFingerprint.of(Self.root.appending(path: f.local)) == known else {
                // Changed on disk since it was hashed: hash everything again before any load.
                verified = [:]
                state = .verifying
                Task { await verifyPresent() }
                return nil
            }
        }
        return Self.folders
    }

    // MARK: Verification

    /// Hashes every file on disk that is not verified yet, deletes what does not match, then either
    /// finishes (all verified) or downloads what is missing (when a download was asked for).
    private func verifyPresent() async {
        guard !hashing else { return }
        hashing = true
        let todo = WhisperManifest.files.filter { verified[$0.local] == nil && inFlight[$0.local] == nil }
        let onDisk = todo.filter { FileManager.default.fileExists(atPath: Self.root.appending(path: $0.local).path) }
        if !onDisk.isEmpty, inFlight.isEmpty { state = .verifying }
        let results = await Self.check(onDisk, removeStrays: inFlight.isEmpty)
        hashing = false
        var unreadable: [String] = []
        for (path, result) in results {
            switch result {
            case let .ok(fp):
                verified[path] = fp
            case let .mismatch(why):
                lastProblem = "\(path): \(why), deleted"
                try? FileManager.default.removeItem(at: Self.root.appending(path: path))
            case let .unreadable(why):
                lastProblem = "\(path): \(why)"
                unreadable.append(path)
            }
        }
        // A read error is not corruption: keep the file, report it, and do not download over it.
        if !unreadable.isEmpty {
            state = .failed("\(unreadable.count) model files could not be read. \(lastProblem ?? "")")
            return
        }
        advance()
    }

    private func advance() {
        let missing = WhisperManifest.files.filter { verified[$0.local] == nil }
        if missing.isEmpty {
            UserDefaults.standard.set(false, forKey: Self.requestedKey)
            try? FileManager.default.removeItem(at: Self.resumeDir)
            finishVerified()
            return
        }
        guard UserDefaults.standard.bool(forKey: Self.requestedKey) else {
            if inFlight.isEmpty, !isFailed { state = .notDownloaded }
            return
        }
        for f in missing where inFlight[f.local] == nil { enqueue(f) }
        updateProgress()
    }

    private func finishVerified() {
        if UserDefaults.standard.string(forKey: Self.compiledKey) == WhisperManifest.modelRevision {
            state = .ready
            return
        }
        guard compileTask == nil else { return }
        state = .compiling
        let folders = Self.folders
        compileTask = Task {
            do {
                try await WhisperEngine.shared.compile(folders)
                guard !Task.isCancelled else { return }
                UserDefaults.standard.set(WhisperManifest.modelRevision, forKey: Self.compiledKey)
                state = .ready
            } catch {
                guard !Task.isCancelled else { return }
                state = .failed("The speech model did not load: \(error.localizedDescription)")
            }
            compileTask = nil
        }
    }

    // MARK: Downloads

    private func enqueue(_ f: WhisperManifest.File) {
        let task: URLSessionDownloadTask
        let resumeFile = Self.resumeFile(for: f.local)
        if let data = try? Data(contentsOf: resumeFile) {
            try? FileManager.default.removeItem(at: resumeFile)
            task = session.downloadTask(withResumeData: data)
        } else {
            task = session.downloadTask(with: Self.remoteURL(f))
        }
        task.taskDescription = f.local
        task.countOfBytesClientExpectsToReceive = f.size
        inFlight[f.local] = 0
        task.resume()
    }

    nonisolated static func remoteURL(_ f: WhisperManifest.File) -> URL {
        let (repo, rev) = f.isTokenizer
            ? (WhisperManifest.tokenizerRepo, WhisperManifest.tokenizerRevision)
            : (WhisperManifest.modelRepo, WhisperManifest.modelRevision)
        return URL(string: "https://huggingface.co/\(repo)/resolve/\(rev)/\(f.remote)")!
    }

    /// From the delegate: bytes received per file.
    fileprivate func received(_ bytes: [String: Int64]) {
        for (path, n) in bytes where inFlight[path] != nil { inFlight[path] = n }
        updateProgress()
    }

    /// From the delegate: a file landed at its final path. Hash it before it counts.
    fileprivate func landed(_ path: String) {
        guard inFlight.removeValue(forKey: path) != nil,
              let f = WhisperManifest.files.first(where: { $0.local == path }) else { return }
        Task {
            switch await Self.check([f], removeStrays: false)[path] {
            case let .ok(fp):
                verified[path] = fp
                advance()
            case let .mismatch(why):
                lastProblem = "\(path): \(why), deleted"
                try? FileManager.default.removeItem(at: Self.root.appending(path: path))
                retry(f, reason: "A model file did not match its checksum.")
            case let .unreadable(why):
                lastProblem = "\(path): \(why)"
                retry(f, reason: "A model file could not be read.")
            case nil:
                retry(f, reason: "A model file was not checked.")
            }
        }
    }

    /// From the delegate: a transfer ended without a file.
    fileprivate func transferFailed(_ path: String, message: String, cancelled: Bool) {
        guard inFlight.removeValue(forKey: path) != nil,
              let f = WhisperManifest.files.first(where: { $0.local == path }) else { return }
        if cancelled && !UserDefaults.standard.bool(forKey: Self.requestedKey) { return }
        retry(f, reason: message)
    }

    private func retry(_ f: WhisperManifest.File, reason: String) {
        let n = (retries[f.local] ?? 0) + 1
        retries[f.local] = n
        guard n <= Self.maxRetries, UserDefaults.standard.bool(forKey: Self.requestedKey) else {
            UserDefaults.standard.set(false, forKey: Self.requestedKey)
            let session = self.session!
            Task { for t in await session.allTasks { t.cancel() } }
            inFlight = [:]
            state = .failed("\(reason) Tap Download to try again.")
            return
        }
        enqueue(f)
        updateProgress()
    }

    private func updateProgress() {
        guard !inFlight.isEmpty else { return }
        let done = WhisperManifest.files.reduce(Int64(0)) { sum, f in
            if verified[f.local] != nil { return sum + f.size }
            return sum + min(inFlight[f.local] ?? 0, f.size)
        }
        let fraction = min(1, Double(done) / Double(WhisperManifest.totalBytes))
        state = onWiFi ? .downloading(fraction) : .waitingForWiFi(fraction)
    }

    private func networkChanged(wifi: Bool) {
        onWiFi = wifi
        updateProgress()
        autoStartIfWanted()
    }

    private func autoStartIfWanted() {
        let d = UserDefaults.standard
        guard onWiFi, state == .notDownloaded, d.bool(forKey: Self.voiceUsedKey), !d.bool(forKey: Self.userDeletedKey),
              !d.bool(forKey: Self.requestedKey), !hashing else { return }
        startDownload()
    }

    private var isFailed: Bool {
        if case .failed = state { return true }
        return false
    }

    // MARK: Files (off the main actor)

    nonisolated static func prepareBase() {
        let fm = FileManager.default
        let protection: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        try? fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: protection)
        try? fm.setAttributes(protection, ofItemAtPath: base.path)
        try? fm.setAttributes(protection, ofItemAtPath: root.path)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var b = base
        try? b.setResourceValues(values)
        // Older pins are never loaded again.
        for old in (try? fm.contentsOfDirectory(at: base, includingPropertiesForKeys: nil)) ?? []
        where old.lastPathComponent != WhisperManifest.modelRevision && old.lastPathComponent != "resume" {
            try? fm.removeItem(at: old)
        }
    }

    nonisolated static func resumeFile(for path: String) -> URL {
        let name = SHA256.hash(data: Data(path.utf8)).map { String(format: "%02x", $0) }.joined().prefix(24)
        return resumeDir.appending(path: "\(name).resume")
    }

    /// Moves a finished download into place with the store's protection class. Runs on the delegate
    /// queue, because the temporary file is gone once the delegate method returns.
    nonisolated static func place(_ location: URL, at path: String) throws {
        let fm = FileManager.default
        let dest = root.appending(path: path)
        try fm.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true,
                               attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        try? fm.removeItem(at: dest)
        try fm.moveItem(at: location, to: dest)
        // A moved file keeps the class it had in the temporary folder, so set it here.
        try fm.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: dest.path)
    }

    nonisolated static func saveResumeData(_ data: Data, for path: String) {
        let fm = FileManager.default
        try? fm.createDirectory(at: resumeDir, withIntermediateDirectories: true,
                                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        try? data.write(to: resumeFile(for: path), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    /// Size and SHA-256 of each file against the manifest.
    /// With `removeStrays`, files in the store that the manifest does not list are deleted.
    @concurrent
    nonisolated static func check(_ files: [WhisperManifest.File], removeStrays: Bool) async -> [String: WhisperFileCheck] {
        var out: [String: WhisperFileCheck] = [:]
        for f in files { out[f.local] = checkOne(f) }
        if removeStrays { removeStrayFiles() }
        return out
    }

    nonisolated static func checkOne(_ f: WhisperManifest.File) -> WhisperFileCheck {
        let url = root.appending(path: f.local)
        // Files placed by other means (the Mac bench push) get the store's class too. Set before
        // the fingerprint, so a metadata change can never look like a changed file later.
        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                                               ofItemAtPath: url.path)
        guard let before = WhisperFingerprint.of(url) else { return .unreadable("no file attributes") }
        guard before.size == f.size else { return .mismatch("size \(before.size), expected \(f.size)") }
        let digest: String
        switch sha256(url) {
        case let .success(d): digest = d
        case let .failure(e): return .unreadable("read failed: \(e.localizedDescription)")
        }
        guard digest == f.sha256 else { return .mismatch("SHA-256 \(digest.prefix(12)), expected \(f.sha256.prefix(12))") }
        guard WhisperFingerprint.of(url) == before else { return .unreadable("changed while hashing") }
        return .ok(before)
    }

    /// Deletes files in the store that the manifest does not list.
    nonisolated static func removeStrayFiles() {
        let known = Set(WhisperManifest.files.map(\.local))
        let fm = FileManager.default
        // Relative paths straight from the enumerator, so /var and /private/var never disagree.
        let all = (fm.enumerator(atPath: root.path)?.allObjects as? [String]) ?? []
        for rel in all where !known.contains(rel) {
            let url = root.appending(path: rel)
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else { continue }
            try? fm.removeItem(at: url)
        }
    }

    /// SHA-256 of a file, read in 4 MB chunks. `read(upToCount:)` returns nil at the end of the file,
    /// so nil and empty both mean done. Only a thrown error is a failure.
    nonisolated static func sha256(_ url: URL) -> Result<String, any Error> {
        let h: FileHandle
        do { h = try FileHandle(forReadingFrom: url) } catch { return .failure(error) }
        defer { try? h.close() }
        var hasher = SHA256()
        while true {
            let more: Bool
            do {
                more = try autoreleasepool {
                    guard let chunk = try h.read(upToCount: 4 << 20), !chunk.isEmpty else { return false }
                    hasher.update(data: chunk)
                    return true
                }
            } catch {
                return .failure(error)
            }
            if !more { break }
        }
        return .success(hasher.finalize().map { String(format: "%02x", $0) }.joined())
    }

    nonisolated static func freeBytes() -> Int64? {
        let v = try? base.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return v?.volumeAvailableCapacityForImportantUsage
    }

    nonisolated static func gb(_ bytes: Int64) -> String {
        String(format: "%.1f GB", Double(bytes) / 1_000_000_000)
    }
}

/// The outcome of checking one file against the manifest.
nonisolated enum WhisperFileCheck: Sendable {
    case ok(WhisperFingerprint)
    /// Wrong size or wrong SHA-256: the content is not the pinned file. The only case that deletes.
    case mismatch(String)
    /// Missing, or could not be read (protection class, I/O). Not ready, but never deleted for this.
    case unreadable(String)
}

/// Size, inode and modification date: a cheap "unchanged since hashed" check.
nonisolated struct WhisperFingerprint: Sendable, Equatable {
    var size: Int64
    var inode: UInt64
    var modified: Date

    static func of(_ url: URL) -> WhisperFingerprint? {
        guard let a = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = (a[.size] as? NSNumber)?.int64Value,
              let inode = (a[.systemFileNumber] as? NSNumber)?.uint64Value,
              let modified = a[.modificationDate] as? Date else { return nil }
        return WhisperFingerprint(size: size, inode: inode, modified: modified)
    }
}

/// URLSession delegate for the background model download. Called on the session's own queue.
nonisolated final class WhisperDownloadDelegate: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var bytes: [String: Int64] = [:]
    private var lastPost = Date.distantPast

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let path = downloadTask.taskDescription else { return }
        let snapshot: [String: Int64]? = lock.withLock {
            bytes[path] = totalBytesWritten
            guard Date().timeIntervalSince(lastPost) > 0.4 else { return nil }
            lastPost = Date()
            return bytes
        }
        if let snapshot { Task { @MainActor in WhisperModelStore.shared.received(snapshot) } }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let path = downloadTask.taskDescription else { return }
        lock.withLock { _ = bytes.removeValue(forKey: path) }
        let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            Task { @MainActor in WhisperModelStore.shared.transferFailed(path, message: "The download server answered \(status).", cancelled: false) }
            return
        }
        do {
            try WhisperModelStore.place(location, at: path)
            Task { @MainActor in WhisperModelStore.shared.landed(path) }
        } catch {
            let message = error.localizedDescription
            Task { @MainActor in WhisperModelStore.shared.transferFailed(path, message: message, cancelled: false) }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        guard let error, let path = task.taskDescription else { return }
        lock.withLock { _ = bytes.removeValue(forKey: path) }
        let ns = error as NSError
        if let data = ns.userInfo[NSURLSessionDownloadTaskResumeData] as? Data {
            WhisperModelStore.saveResumeData(data, for: path)
        }
        let cancelled = ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled
        let message = error.localizedDescription
        Task { @MainActor in WhisperModelStore.shared.transferFailed(path, message: message, cancelled: cancelled) }
    }
}
