import AVFoundation
import Foundation
import Speech
import UIKit

/// Turns a recorded clip into text. The relay depends on this protocol only, so tests or a
/// different engine can stand in.
nonisolated protocol WatchSpeechTranscribing: Sendable {
    /// - Parameters:
    ///   - fileURL: an audio file AVAudioFile can read (the watch sends AAC m4a, 16 kHz mono).
    ///   - hints: ignored. Tab titles are set by programs in the terminal, so they never steer the
    ///     recognizer (security review 2, WatchRelay.swift:399). Kept for source compatibility.
    func transcribe(fileURL: URL, hints: [String]) async throws -> String
}

/// The production transcriber for watch clips: OpenAI through the Mac first (`CloudSpeech`), then
/// WhisperKit when the pinned model is verified and ready, Apple's SpeechAnalyzer otherwise.
nonisolated final class VoiceTranscriber: WatchSpeechTranscribing {
    private let apple: SpeechAnalyzerTranscriber

    /// - Parameter fallbackLocale: the language for Apple's engine. WhisperKit detects English or Slovak itself.
    init(fallbackLocale: Locale = .current) {
        apple = SpeechAnalyzerTranscriber(locale: fallbackLocale)
    }

    func transcribe(fileURL: URL, hints _: [String]) async throws -> String {
        if let clip = try? Data(contentsOf: fileURL), let text = await CloudSpeech.transcribe(m4a: clip) {
            return text
        }
        let folders = await MainActor.run {
            WhisperModelStore.shared.noteVoiceUse()
            return WhisperModelStore.shared.readyFolders()
        }
        if let folders {
            do {
                return try await WhisperEngine.shared.transcribe(fileURL: fileURL, folders: folders)
            } catch {
                // Fall through to Apple's engine so the clip is not lost.
            }
        }
        return try await apple.transcribe(fileURL: fileURL, hints: [])
    }
}

nonisolated enum WatchTranscriberError: LocalizedError {
    case unsupportedLocale(String)
    case speechNotAllowed
    case timedOut

    var errorDescription: String? {
        switch self {
        case .unsupportedLocale(let id): "Speech recognition does not support \(id) on this iPhone."
        case .speechNotAllowed: "Open Clusty on your iPhone and allow speech recognition."
        case .timedOut: "Speech recognition took too long."
        }
    }
}

/// On-device transcription with the iOS 26 SpeechAnalyzer. Prefers SpeechTranscriber and
/// falls back to DictationTranscriber when the locale or device is not supported by it.
/// The first use of a locale downloads its model (system managed, then cached).
/// No contextual strings: the hints argument is ignored (see `WatchSpeechTranscribing`).
nonisolated final class SpeechAnalyzerTranscriber: WatchSpeechTranscribing {
    private let locale: Locale

    /// - Parameter locale: the language spoken on the watch. Defaults to the phone's locale.
    init(locale: Locale = .current) {
        self.locale = locale
    }

    func transcribe(fileURL: URL, hints _: [String]) async throws -> String {
        if SpeechTranscriber.isAvailable,
           let loc = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
            let module = SpeechTranscriber(locale: loc, preset: .transcription)
            return try await Self.run(module, results: module.results, fileURL: fileURL)
        }
        if let loc = await DictationTranscriber.supportedLocale(equivalentTo: locale) {
            // DictationTranscriber returns empty text without speech permission (bench run 1, sk-SK).
            guard await Self.speechAuthorized() else { throw WatchTranscriberError.speechNotAllowed }
            let module = DictationTranscriber(locale: loc, preset: .shortDictation)
            return try await Self.run(module, results: module.results, fileURL: fileURL)
        }
        throw WatchTranscriberError.unsupportedLocale(locale.identifier)
    }

    /// Asks only while Pajama is on screen. In the background the prompt cannot show, so a clip
    /// that arrives then reports the error and the next in-app voice use asks.
    static func speechAuthorized() async -> Bool {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return true
        case .notDetermined:
            let active = await MainActor.run { UIApplication.shared.applicationState == .active }
            guard active else { return false }
            return await withCheckedContinuation { c in
                SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) }
            }
        default: return false
        }
    }

    /// Installs the locale's model when the system does not have it yet (AssetInventory).
    static func installAssets(_ module: any SpeechModule) async throws {
        if await AssetInventory.status(forModules: [module]) == .installed { return }
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
            try await request.downloadAndInstall()
        }
    }

    private static func run<R: AsyncSequence & Sendable>(
        _ module: any SpeechModule,
        results: R,
        fileURL: URL
    ) async throws -> String where R.Element: SpeechModuleResult & Sendable, R.Element: TextResult {
        try await installAssets(module)
        let analyzer = SpeechAnalyzer(modules: [module])
        let heard = HeardText()

        // Collect results while the analyzer runs. Keep non-final results too: DictationTranscriber's
        // .shortDictation preset reports its whole text as one result with isFinal false, even after
        // finalizeAndFinish, so a finals-only collector got "" for every Slovak clip.
        let collector = Task<Void, any Error> {
            for try await result in results {
                heard.add(String(result.text.characters), isFinal: result.isFinal)
            }
        }
        let work = Task<Void, any Error> {
            do {
                let file = try AVAudioFile(forReading: fileURL)
                if let end = try await analyzer.analyzeSequence(from: file) {
                    try await analyzer.finalizeAndFinish(through: end)
                } else {
                    await analyzer.cancelAndFinishNow()
                }
                try await collector.value
            } catch {
                await analyzer.cancelAndFinishNow()
                collector.cancel()
                throw error
            }
        }
        // A run that never finishes must not hold the clip forever. Whichever ends first wins:
        // the analysis, or `timeout`, which cancels it and keeps what was already final.
        let outcome: Result<Void, any Error> = await withCheckedContinuation { c in
            let once = OnceFlag()
            Task {
                let r: Result<Void, any Error>
                do { try await work.value; r = .success(()) } catch { r = .failure(error) }
                if once.claim() { c.resume(returning: r) }
            }
            Task {
                try? await Task.sleep(for: timeout)
                guard once.claim() else { return }
                heard.markTimedOut()
                work.cancel()
                collector.cancel()
                Task { await analyzer.cancelAndFinishNow() }
                c.resume(returning: .failure(WatchTranscriberError.timedOut))
            }
        }
        let text = heard.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if case let .failure(error) = outcome, !(heard.timedOut && !text.isEmpty) { throw error }
        return text
    }

    /// Longest a single file may take in Apple's analyzer.
    static let timeout: Duration = .seconds(45)
}

/// True for the first caller only.
nonisolated final class OnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func claim() -> Bool { lock.withLock { defer { done = true }; return !done } }
}

/// Text collected from the analyzer's results, shared with its watchdog. Final results are kept in
/// order. A non-final result is the current guess for the words after them: it is replaced by the
/// next result and kept only when nothing final follows it.
nonisolated final class HeardText: @unchecked Sendable {
    private let lock = NSLock()
    private var finals = ""
    private var pending = ""
    private var expired = false

    var text: String { lock.withLock { finals + pending } }
    var timedOut: Bool { lock.withLock { expired } }
    func add(_ s: String, isFinal: Bool) {
        lock.withLock {
            if isFinal {
                finals += s
                pending = ""
            } else {
                pending = s
            }
        }
    }
    func markTimedOut() { lock.withLock { expired = true } }
}

/// Both transcriber result types expose `text`. This tiny protocol lets one code path read it.
nonisolated protocol TextResult {
    var text: AttributedString { get }
}

extension SpeechTranscriber.Result: TextResult {}
extension DictationTranscriber.Result: TextResult {}
