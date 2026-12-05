#if DEBUG
import AVFoundation
import Darwin
import Foundation
import Speech
import UIKit
import WhisperKit

// Speech-to-text bench, Debug builds only. Runs every engine over the clips bundled from
// ios/PajamaBench/Clips and writes Documents/stt-bench-latest.json. Nothing here is reachable in
// Release: the file, its screen and the clips are all Debug-only.
//
// It only transcribes and scores. It never talks to the bridge or the agent: the bench screen
// replaces the Face ID gate, so the app never unlocks and never connects while it runs.
// The reference lines are real commands. They are never executed or sent anywhere.
//
// Start it from the Mac without touching the phone:
//   xcrun devicectl device process launch --device <id> --terminate-existing com.lukashellesch.pajama -- -STTBench 1
// Optional: -STTBenchEngines apple-en,whisperkit-turbo   (comma list, default all)
// Optional: -STTBenchUserClips 1   clips from Documents/user-clips/ (manifest.json there, same format),
//   pushed by ios/PajamaBench/push_user_clips.sh. Writes Documents/stt-bench-user-latest.json.
//
// WhisperKit uses the production model store only: the pinned revision, every file checked against
// WhisperManifest before it loads (security review 2, Y5). Download it in Settings first.

nonisolated enum SttBenchEngine: String, CaseIterable, Sendable {
    case appleEN = "apple-en"
    case appleSK = "apple-sk"
    case whisperTurbo = "whisperkit-turbo"
    case whisperTurboPrompt = "whisperkit-turbo-prompt"

    var whisperModel: String? {
        switch self {
        case .whisperTurbo, .whisperTurboPrompt: WhisperManifest.variant
        default: nil
        }
    }
}

/// Group and tab titles, used only as the decoder prompt of whisperkit-turbo-prompt. Production passes no hints.
nonisolated let sttBenchHints = [
    "Ideas", "Notes", "DOCS", "PERSONAL", "Acme", "BILLING", "SERVER", "PRODUCT",
    "NEW APP IDEAS", "DEVBOX", "Claude",
]

nonisolated struct SttBenchManifest: Decodable, Sendable {
    struct Clip: Decodable, Sendable {
        var id: String
        var lang: String
        var reference: String
        var jargon: [String]
        var seconds: Double
        var files: [String: String]
    }
    var clips: [Clip]
}

nonisolated struct SttBenchClipResult: Codable, Sendable {
    var clip: String
    var variant: String
    var lang: String
    var audioSeconds: Double
    var text: String
    var latencyMs: Double
    var error: String?
}

nonisolated struct SttBenchEngineResult: Codable, Sendable {
    var engine: String
    var model: String?
    var notes: [String] = []
    /// Model files on disk after download (WhisperKit). Apple models are system managed: nil.
    var modelBytesOnDisk: Int64?
    var downloadSeconds: Double?
    var downloadedThisRun: Bool?
    /// First load in this process. On the very first run of a model this includes the Core ML / ANE compile.
    var firstLoadSeconds: Double?
    var firstLoadWasFirstEver: Bool?
    /// Load again after unloading (compiled model cached by the OS).
    var warmLoadSeconds: Double?
    var firstClipMs: Double?
    var medianClipMs: Double?
    var meanClipMs: Double?
    var p90ClipMs: Double?
    var baselineFootprintMB: Double
    var peakFootprintMB: Double
    var runSeconds: Double
    var cpuSeconds: Double
    /// task_energy delta from TASK_POWER_INFO_V2 (nJ converted to J). Process CPU/GPU billing only, ANE work is likely not included.
    var taskEnergyJoules: Double?
    var thermalStart: String
    var thermalEnd: String
    var results: [SttBenchClipResult] = []
}

nonisolated struct SttBenchReport: Codable, Sendable {
    /// "bundled" (TTS clips in the app) or "user-clips" (Documents/user-clips).
    var clipSet: String = "bundled"
    var device: String
    var systemVersion: String
    var startedAt: Date
    var finishedAt: Date?
    var speechAuthorization: String
    var lowPowerMode: Bool
    var engines: [SttBenchEngineResult] = []
    var errors: [String] = []
}

// MARK: - Process probes

nonisolated enum SttProbe {
    /// One send right for the whole process (task_self_trap adds a reference per call).
    static let task: mach_port_t = mach_task_self_

    static func footprintBytes() -> UInt64 {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(task, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return kr == KERN_SUCCESS ? info.phys_footprint : 0
    }

    struct Power { var cpuNs: UInt64; var energyNj: UInt64 }

    static func power() -> Power? {
        var info = task_power_info_v2()
        var count = mach_msg_type_number_t(MemoryLayout<task_power_info_v2>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(task, task_flavor_t(TASK_POWER_INFO_V2), $0, &count)
            }
        }
        guard kr == KERN_SUCCESS else { return nil }
        // total_user and total_system are Mach absolute time ticks, not nanoseconds.
        var tb = mach_timebase_info_data_t()
        mach_timebase_info(&tb)
        let ticks = info.cpu_energy.total_user + info.cpu_energy.total_system
        let ns = tb.denom == 0 ? ticks : ticks * UInt64(tb.numer) / UInt64(tb.denom)
        #if targetEnvironment(simulator)
        // task_energy is missing from the simulator SDK's task_power_info_v2.
        return Power(cpuNs: ns, energyNj: 0)
        #else
        return Power(cpuNs: ns, energyNj: info.task_energy)
        #endif
    }

    static func thermal() -> String {
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: "nominal"
        case .fair: "fair"
        case .serious: "serious"
        case .critical: "critical"
        @unknown default: "unknown"
        }
    }
}

/// Samples phys_footprint every 25 ms on a background queue and keeps the peak.
nonisolated final class SttPeakSampler: @unchecked Sendable {
    private let lock = NSLock()
    private var peak: UInt64 = 0
    private var timer: DispatchSourceTimer?

    func start() {
        lock.withLock { peak = SttProbe.footprintBytes() }
        let t = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        t.schedule(deadline: .now(), repeating: .milliseconds(25))
        t.setEventHandler { [weak self] in
            guard let self else { return }
            let now = SttProbe.footprintBytes()
            lock.withLock { if now > peak { peak = now } }
        }
        timer = t
        t.resume()
    }

    func stop() -> UInt64 {
        timer?.cancel()
        timer = nil
        let now = SttProbe.footprintBytes()
        return lock.withLock { max(peak, now) }
    }
}

// MARK: - Runner

nonisolated struct SttBenchRunner: Sendable {
    typealias Progress = @Sendable (String) -> Void

    let clipsDir: URL
    let engines: [SttBenchEngine]

    var clipSet = "bundled"

    static var bundledClips: URL? { Bundle.main.url(forResource: "Clips", withExtension: nil) }

    static var documents: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0] }
    static var userClips: URL { documents.appending(path: "user-clips") }

    /// Variant keys in a stable order: the bundled three first, then any others (user clips use "phone").
    static func variants(_ clip: SttBenchManifest.Clip) -> [String] {
        let fixed = ["clean", "cafe", "airpods"]
        return fixed.filter { clip.files[$0] != nil } + clip.files.keys.filter { !fixed.contains($0) }.sorted()
    }

    static func clipCount(_ m: SttBenchManifest) -> Int { m.clips.reduce(0) { $0 + variants($1).count } }

    @concurrent
    func run(device: String, systemVersion: String, progress: @escaping Progress) async -> SttBenchReport {
        var report = SttBenchReport(
            clipSet: clipSet,
            device: device,
            systemVersion: systemVersion,
            startedAt: Date(),
            speechAuthorization: Self.speechAuth(),
            lowPowerMode: ProcessInfo.processInfo.isLowPowerModeEnabled
        )
        let manifest: SttBenchManifest
        do {
            let data = try Data(contentsOf: clipsDir.appending(path: "manifest.json"))
            manifest = try JSONDecoder().decode(SttBenchManifest.self, from: data)
        } catch {
            report.errors.append("manifest: \(error)")
            report.finishedAt = Date()
            save(report)
            return report
        }
        var turbo: WhisperKit?
        for engine in engines {
            progress("\(engine.rawValue): starting")
            let result: SttBenchEngineResult
            switch engine {
            case .appleEN:
                result = await runApple(engine, locale: Locale(identifier: "en-US"), manifest: manifest, progress: progress)
            case .appleSK:
                result = await runApple(engine, locale: Locale(identifier: "sk-SK"), manifest: manifest, progress: progress)
            case .whisperTurbo:
                let (r, kit) = await runWhisper(engine, manifest: manifest, keep: engines.contains(.whisperTurboPrompt), progress: progress)
                result = r
                turbo = kit
            case .whisperTurboPrompt:
                result = await runWhisperPrompt(reuse: turbo, manifest: manifest, progress: progress)
                if let turbo { await turbo.unloadModels() }
                turbo = nil
            }
            report.engines.append(result)
            save(report)
            // Let freed memory settle before the next engine measures its baseline.
            try? await Task.sleep(for: .seconds(2))
        }
        if let turbo { await turbo.unloadModels() }
        report.finishedAt = Date()
        save(report)
        progress("done")
        return report
    }

    // MARK: Apple SpeechAnalyzer (the production path, same class)

    private func runApple(_ engine: SttBenchEngine, locale: Locale, manifest: SttBenchManifest, progress: Progress) async -> SttBenchEngineResult {
        let baseline = SttProbe.footprintBytes()
        let sampler = SttPeakSampler()
        sampler.start()
        let p0 = SttProbe.power()
        let t0 = Date()
        let thermal0 = SttProbe.thermal()
        var notes: [String] = []

        // Which module the production class will pick for this locale, and whether its asset was installed.
        var modelLabel = "unsupported"
        var downloadSeconds: Double?
        var downloaded: Bool?
        if SpeechTranscriber.isAvailable, let loc = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
            modelLabel = "SpeechTranscriber \(loc.identifier)"
            let m = SpeechTranscriber(locale: loc, preset: .transcription)
            notes.append("asset status before: \(await AssetInventory.status(forModules: [m]))")
            (downloadSeconds, downloaded) = await Self.installAsset(m, notes: &notes)
        } else if let loc = await DictationTranscriber.supportedLocale(equivalentTo: locale) {
            modelLabel = "DictationTranscriber \(loc.identifier)"
            let m = DictationTranscriber(locale: loc, preset: .shortDictation)
            notes.append("asset status before: \(await AssetInventory.status(forModules: [m]))")
            (downloadSeconds, downloaded) = await Self.installAsset(m, notes: &notes)
        } else {
            notes.append("no SpeechTranscriber or DictationTranscriber locale for \(locale.identifier)")
        }
        if !SpeechTranscriber.isAvailable { notes.append("SpeechTranscriber.isAvailable is false on this device") }

        let transcriber = SpeechAnalyzerTranscriber(locale: locale)
        var results: [SttBenchClipResult] = []
        for clip in manifest.clips {
            for variant in Self.variants(clip) {
                guard let name = clip.files[variant] else { continue }
                let url = clipsDir.appending(path: name)
                let s = ContinuousClock.now
                var text = ""
                var err: String?
                do { text = try await transcriber.transcribe(fileURL: url, hints: []) } catch { err = "\(error)" }
                let ms = Self.ms(ContinuousClock.now - s)
                results.append(.init(clip: clip.id, variant: variant, lang: clip.lang, audioSeconds: clip.seconds, text: text, latencyMs: ms, error: err))
                progress("\(engine.rawValue): \(results.count)/\(Self.clipCount(manifest))")
            }
        }
        if engine == .appleSK, results.allSatisfy({ $0.text.isEmpty }), let first = manifest.clips.first,
           let name = first.files[Self.variants(first)[0]] {
            notes.append(await Self.dictationProbe(locale: locale, url: clipsDir.appending(path: name)))
        }
        let peak = sampler.stop()
        let p1 = SttProbe.power()
        var r = SttBenchEngineResult(
            engine: engine.rawValue,
            model: modelLabel,
            notes: notes + ["Apple models are system managed, download size not visible to the app", "no contextualStrings, like production",
                            "speech authorization at engine start: \(Self.speechAuth())"],
            downloadSeconds: downloadSeconds,
            downloadedThisRun: downloaded,
            baselineFootprintMB: Self.mb(baseline),
            peakFootprintMB: Self.mb(peak),
            runSeconds: Date().timeIntervalSince(t0),
            cpuSeconds: Self.cpu(p0, p1),
            taskEnergyJoules: Self.energy(p0, p1),
            thermalStart: thermal0,
            thermalEnd: SttProbe.thermal(),
            results: results
        )
        Self.fillLatency(&r)
        return r
    }

    /// Why DictationTranscriber returns nothing: counts every result (volatile too) for one clip with a
    /// progressive preset, and records the formats involved.
    private static func dictationProbe(locale: Locale, url: URL) async -> String {
        guard let loc = await DictationTranscriber.supportedLocale(equivalentTo: locale) else { return "probe: no locale" }
        let m = DictationTranscriber(locale: loc, preset: .progressiveShortDictation)
        let formats = await m.availableCompatibleAudioFormats.map { "\($0.sampleRate)/\($0.channelCount)/\($0.commonFormat.rawValue)" }
        let best = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [m])
        let analyzer = SpeechAnalyzer(modules: [m])
        let tally = HeardText()
        let counts = SttProbeCounts()
        let collector = Task {
            do {
                for try await r in m.results {
                    counts.add(final: r.isFinal)
                    if r.isFinal { tally.add(String(r.text.characters), isFinal: true) } else { counts.volatile = String(r.text.characters) }
                }
            } catch { counts.error = "\(error)" }
        }
        var endText = "nil"
        var fileFormat = "?"
        do {
            let file = try AVAudioFile(forReading: url)
            fileFormat = "\(file.processingFormat.sampleRate)/\(file.processingFormat.channelCount)"
            if let end = try await analyzer.analyzeSequence(from: file) {
                endText = "\(end.seconds)"
                try await analyzer.finalizeAndFinish(through: end)
            } else {
                await analyzer.cancelAndFinishNow()
            }
        } catch {
            counts.error = "\(error)"
            await analyzer.cancelAndFinishNow()
        }
        let wait = Task { try? await Task.sleep(for: .seconds(10)); collector.cancel() }
        await collector.value
        wait.cancel()
        return "probe progressiveShortDictation \(loc.identifier): \(counts.summary), end=\(endText), file=\(fileFormat), best=\(best.map { "\($0.sampleRate)/\($0.channelCount)" } ?? "nil"), compatible=\(formats), final='\(tally.text)'"
    }

    private static func installAsset(_ module: any SpeechModule, notes: inout [String]) async -> (Double?, Bool?) {
        let s = ContinuousClock.now
        do {
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
                try await request.downloadAndInstall()
                return (ms(ContinuousClock.now - s) / 1000, true)
            }
            return (ms(ContinuousClock.now - s) / 1000, false)
        } catch {
            notes.append("asset install failed: \(error)")
            return (nil, nil)
        }
    }

    // MARK: WhisperKit

    private func runWhisper(_ engine: SttBenchEngine, manifest: SttBenchManifest, keep: Bool, progress: Progress) async -> (SttBenchEngineResult, WhisperKit?) {
        let model = engine.whisperModel!
        let baseline = SttProbe.footprintBytes()
        let sampler = SttPeakSampler()
        sampler.start()
        let p0 = SttProbe.power()
        let t0 = Date()
        let thermal0 = SttProbe.thermal()
        var notes: [String] = []
        var r = SttBenchEngineResult(engine: engine.rawValue, model: model, baselineFootprintMB: Self.mb(baseline), peakFootprintMB: 0,
                                     runSeconds: 0, cpuSeconds: 0, thermalStart: thermal0, thermalEnd: thermal0)
        var kit: WhisperKit?
        do {
            progress("\(engine.rawValue): waiting for the verified model (Settings, Voice)")
            let folders = try await Self.verifiedModel()
            notes.append("pinned \(WhisperManifest.modelRepo)@\(WhisperManifest.modelRevision.prefix(12)), tokenizer \(WhisperManifest.tokenizerRepo)@\(WhisperManifest.tokenizerRevision.prefix(12)), SHA-256 verified")
            // Free the production copy so the bench measures its own load and memory.
            await WhisperEngine.shared.unload()
            try? await Task.sleep(for: .seconds(2))
            r.modelBytesOnDisk = Self.dirBytes(folders.model)
            r.downloadedThisRun = false
            let marker = Self.documents.appending(path: "stt-bench-loaded-\(model)")
            let firstEver = !FileManager.default.fileExists(atPath: marker.path)

            progress("\(engine.rawValue): loading")
            let ls = ContinuousClock.now
            let k = try await WhisperEngine.makeKit(folders)
            r.firstLoadSeconds = Self.ms(ContinuousClock.now - ls) / 1000
            r.firstLoadWasFirstEver = firstEver
            FileManager.default.createFile(atPath: marker.path, contents: Data())

            await k.unloadModels()
            let ws = ContinuousClock.now
            try await k.loadModels()
            r.warmLoadSeconds = Self.ms(ContinuousClock.now - ws) / 1000
            kit = k

            r.results = await transcribeAll(k, engine: engine, manifest: manifest, prompt: nil, progress: progress)
        } catch {
            notes.append("failed: \(error)")
        }
        let peak = sampler.stop()
        let p1 = SttProbe.power()
        r.peakFootprintMB = Self.mb(peak)
        r.runSeconds = Date().timeIntervalSince(t0)
        r.cpuSeconds = Self.cpu(p0, p1)
        r.taskEnergyJoules = Self.energy(p0, p1)
        r.thermalEnd = SttProbe.thermal()
        r.notes = notes + ["production decoding options: auto-detect limited to en and sk, temperature 0, no prompt", "peak includes both loads and the clip run"]
        Self.fillLatency(&r)
        if !keep, let kit { await kit.unloadModels() }
        return (r, keep ? kit : nil)
    }

    /// The turbo model again, now with the jargon as a decoder prompt (Whisper's "initial prompt").
    private func runWhisperPrompt(reuse: WhisperKit?, manifest: SttBenchManifest, progress: Progress) async -> SttBenchEngineResult {
        let engine = SttBenchEngine.whisperTurboPrompt
        let baseline = SttProbe.footprintBytes()
        let sampler = SttPeakSampler()
        sampler.start()
        let p0 = SttProbe.power()
        let t0 = Date()
        let thermal0 = SttProbe.thermal()
        var r = SttBenchEngineResult(engine: engine.rawValue, model: engine.whisperModel, baselineFootprintMB: Self.mb(baseline), peakFootprintMB: 0,
                                     runSeconds: 0, cpuSeconds: 0, thermalStart: thermal0, thermalEnd: thermal0)
        if let kit = reuse, let tokenizer = kit.tokenizer {
            let promptText = " " + (sttBenchHints + ["useEffect", "server.ts", "package.json", "npm", "nginx", "--force", "--dry-run", "rm -rf"]).joined(separator: ", ")
            let tokens = tokenizer.encode(text: promptText).filter { $0 < tokenizer.specialTokens.specialTokenBegin }
            r.notes = ["reuses the loaded turbo model, load numbers are on whisperkit-turbo", "prompt: \(promptText)"]
            r.results = await transcribeAll(kit, engine: engine, manifest: manifest, prompt: tokens, progress: progress)
        } else {
            r.notes = ["skipped: whisperkit-turbo did not load in this run"]
        }
        r.peakFootprintMB = Self.mb(sampler.stop())
        let p1 = SttProbe.power()
        r.runSeconds = Date().timeIntervalSince(t0)
        r.cpuSeconds = Self.cpu(p0, p1)
        r.taskEnergyJoules = Self.energy(p0, p1)
        r.thermalEnd = SttProbe.thermal()
        Self.fillLatency(&r)
        return r
    }

    private func transcribeAll(_ kit: WhisperKit, engine: SttBenchEngine, manifest: SttBenchManifest, prompt: [Int]?, progress: Progress) async -> [SttBenchClipResult] {
        var options = WhisperEngine.options
        options.promptTokens = prompt
        var results: [SttBenchClipResult] = []
        for clip in manifest.clips {
            for variant in Self.variants(clip) {
                guard let name = clip.files[variant] else { continue }
                let path = clipsDir.appending(path: name).path
                let s = ContinuousClock.now
                var text = ""
                var err: String?
                do {
                    let out = try await kit.transcribe(audioPath: path, decodeOptions: options)
                    text = out.map(\.text).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
                } catch {
                    err = "\(error)"
                }
                let ms = Self.ms(ContinuousClock.now - s)
                results.append(.init(clip: clip.id, variant: variant, lang: clip.lang, audioSeconds: clip.seconds, text: text, latencyMs: ms, error: err))
                progress("\(engine.rawValue): \(results.count)/\(Self.clipCount(manifest))")
            }
        }
        return results
    }

    /// The production store's verified folders. Waits up to 10 minutes for a running download or the
    /// first Neural Engine compile. Never downloads by itself and never loads unverified files.
    private static func verifiedModel() async throws -> WhisperFolders {
        let deadline = ContinuousClock.now + .seconds(600)
        while ContinuousClock.now < deadline {
            let (folders, state, problem) = await MainActor.run {
                (WhisperModelStore.shared.readyFolders(), WhisperModelStore.shared.state, WhisperModelStore.shared.lastProblem)
            }
            if let folders { return folders }
            switch state {
            case .notDownloaded, .failed:
                throw SttBenchError.modelNotReady("\(state), last file problem: \(problem ?? "none")")
            default:
                try await Task.sleep(for: .seconds(2))
            }
        }
        throw SttBenchError.modelNotReady("timed out")
    }

    // MARK: Helpers

    private func save(_ report: SttBenchReport) {
        let latest = clipSet == "user-clips" ? "stt-bench-user-latest.json" : "stt-bench-latest.json"
        let prefix = clipSet == "user-clips" ? "stt-bench-user-" : "stt-bench-"
        let enc = JSONEncoder()
        enc.outputFormatting = [.prettyPrinted, .sortedKeys]
        enc.dateEncodingStrategy = .iso8601
        guard let data = try? enc.encode(report) else { return }
        let stamp = ISO8601DateFormatter().string(from: report.startedAt).replacingOccurrences(of: ":", with: "-")
        try? data.write(to: Self.documents.appending(path: "\(prefix)\(stamp).json"), options: .atomic)
        try? data.write(to: Self.documents.appending(path: latest), options: .atomic)
    }

    private static func fillLatency(_ r: inout SttBenchEngineResult) {
        let ok = r.results.filter { $0.error == nil }.map(\.latencyMs)
        guard !ok.isEmpty else { return }
        r.firstClipMs = r.results.first?.latencyMs
        let sorted = ok.sorted()
        r.medianClipMs = sorted[sorted.count / 2]
        r.meanClipMs = ok.reduce(0, +) / Double(ok.count)
        r.p90ClipMs = sorted[min(sorted.count - 1, Int(Double(sorted.count) * 0.9))]
    }

    static func speechAuth() -> String {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: "authorized"
        case .denied: "denied"
        case .restricted: "restricted"
        case .notDetermined: "notDetermined"
        @unknown default: "unknown"
        }
    }

    private static func ms(_ d: Duration) -> Double {
        Double(d.components.seconds) * 1000 + Double(d.components.attoseconds) / 1e15
    }

    private static func mb(_ bytes: UInt64) -> Double { (Double(bytes) / 1_048_576 * 10).rounded() / 10 }

    private static func cpu(_ a: SttProbe.Power?, _ b: SttProbe.Power?) -> Double {
        guard let a, let b, b.cpuNs >= a.cpuNs else { return 0 }
        return Double(b.cpuNs - a.cpuNs) / 1e9
    }

    private static func energy(_ a: SttProbe.Power?, _ b: SttProbe.Power?) -> Double? {
        guard let a, let b, b.energyNj >= a.energyNj, b.energyNj > 0 else { return nil }
        return Double(b.energyNj - a.energyNj) / 1e9
    }

    static func dirBytes(_ url: URL) -> Int64 {
        guard let e = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey]) else { return 0 }
        var total: Int64 = 0
        for case let f as URL in e {
            let v = try? f.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            if v?.isRegularFile == true { total += Int64(v?.fileSize ?? 0) }
        }
        return total
    }
}
nonisolated final class SttProbeCounts: @unchecked Sendable {
    private let lock = NSLock()
    private var all = 0
    private var finals = 0
    private var _volatile = ""
    private var _error = ""
    func add(final: Bool) { lock.withLock { all += 1; if final { finals += 1 } } }
    var volatile: String { get { lock.withLock { _volatile } } set { lock.withLock { _volatile = newValue } } }
    var error: String { get { lock.withLock { _error } } set { lock.withLock { _error = newValue } } }
    var summary: String { lock.withLock { "\(all) results (\(finals) final), last volatile='\(_volatile)', error='\(_error)'" } }
}

nonisolated enum SttBenchError: LocalizedError {
    case modelNotReady(String)

    var errorDescription: String? {
        switch self {
        case .modelNotReady(let state): "Speech model not ready (\(state)). Download it in Settings, Voice."
        }
    }
}
#endif
