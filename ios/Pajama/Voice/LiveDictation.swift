import AVFoundation
import Foundation
import Observation
import Speech

/// Dictation: microphone, the iOS 26 SpeechAnalyzer for the live preview, then the final text.
/// Same engine choice as the watch clip transcriber (`SpeechAnalyzerTranscriber`):
/// SpeechTranscriber first, DictationTranscriber when the locale or device lacks it.
///
/// The audio is kept at 16 kHz and, on `stop()`, replaced by a better transcript: OpenAI through the
/// Mac first (`CloudSpeech`, the clip goes to the bridge and from there to OpenAI), then the pinned
/// WhisperKit model when it is ready. If both fail or take too long, Apple's text stays.
///
/// Reusable on purpose: the terminal composer uses it now, the Yap Lord screen will use it next.
/// It only produces text. Sending it anywhere is always the caller's explicit step.
@Observable
final class LiveDictation {
    enum Phase: Equatable { case idle, preparing, listening, finishing }

    enum Failure: Equatable {
        case micDenied
        case speechDenied
        case noMicrophone
        case unsupportedLocale(String)
        case other(String)

        var message: String {
            switch self {
            case .micDenied: "Clusty can't use the microphone. You can allow it in Settings."
            case .speechDenied: "Speech recognition is off for Clusty. You can allow it in Settings."
            case .noMicrophone: "No microphone is available right now."
            case let .unsupportedLocale(id): "Dictation does not support \(id) on this iPhone."
            case let .other(text): text
            }
        }

        /// The user can fix it in the Settings app.
        var needsSettings: Bool { self == .micDenied || self == .speechDenied }
    }

    private(set) var phase: Phase = .idle
    /// Text the recognizer has settled on since `start()`.
    private(set) var finalText = ""
    /// The current guess for the words still being spoken. Replaced as it refines.
    private(set) var volatileText = ""
    private(set) var failure: Failure?

    /// Everything heard so far, settled text plus the live guess.
    var transcript: String { (finalText + volatileText).trimmingCharacters(in: .whitespacesAndNewlines) }
    var isActive: Bool { phase != .idle }

    /// The settled text came from OpenAI or WhisperKit (true) or Apple's engine (false). Set by `stop()`.
    private(set) var refinedByWhisper = false
    /// A machine can transcribe with OpenAI, checked at `start()`.
    private var cloud = false

    private let locale: Locale
    private var run: DictationRun?
    private var whisper: WhisperFolders?
    private var reader: Task<Void, Never>?
    private var interruption: (any NSObjectProtocol)?

    /// - Parameter locale: the spoken language. Defaults to the phone's locale.
    init(locale: Locale = .current) {
        self.locale = locale
    }

    /// Asks for microphone and speech permission when needed, then listens until `stop()` or `cancel()`.
    func start() async {
        guard phase == .idle else { return }
        failure = nil
        finalText = ""
        volatileText = ""
        refinedByWhisper = false
        phase = .preparing
        let store = WhisperModelStore.shared
        store.noteVoiceUse()
        whisper = store.readyFolders()
        cloud = CloudSpeech.bridge != nil && VoiceConsent.allowsCloud
        if let folders = whisper { Task { await WhisperEngine.shared.preload(folders) } }
        do {
            guard await DictationRun.micAllowed() else { throw Failure.micDenied }
            guard await DictationRun.speechAllowed() else { throw Failure.speechDenied }
            let r = try await DictationRun.begin(locale: locale, keepAudio: whisper != nil || cloud)
            // cancel() may have run while the model loaded.
            guard phase == .preparing else { await r.cancel(); return }
            run = r
            phase = .listening
            observeInterruptions()
            reader = Task { [weak self] in
                do {
                    for try await piece in r.pieces {
                        guard let self else { return }
                        if piece.isFinal {
                            finalText += piece.text
                            volatileText = ""
                        } else {
                            volatileText = piece.text
                        }
                    }
                } catch is CancellationError {
                } catch {
                    guard let self, phase == .listening else { return }
                    failure = .other(error.localizedDescription)
                    cancel()
                }
            }
        } catch let f as Failure {
            failure = f
            phase = .idle
        } catch {
            failure = .other(error.localizedDescription)
            phase = .idle
        }
    }

    /// Stops listening and waits for the last words to settle. Returns the full transcript.
    @discardableResult
    func stop() async -> String {
        guard let r = run, phase == .listening else {
            if phase == .preparing { phase = .idle }
            return transcript
        }
        phase = .finishing
        await r.finish()
        // The results end once the analyzer finishes. Never wait more than 3 s for that.
        let reader = self.reader
        let watchdog = Task { try? await Task.sleep(for: .seconds(3)); reader?.cancel() }
        await reader?.value
        watchdog.cancel()
        volatileText = ""
        let samples = r.takeAudio()
        if cloud, samples.count >= 16_000 / 3, let text = await CloudSpeech.transcribe(samples: samples), phase == .finishing {
            finalText = text
            refinedByWhisper = true
        } else if let folders = whisper, let text = await Self.refine(samples, folders: folders), phase == .finishing {
            finalText = text
            refinedByWhisper = true
        }
        tearDown()
        return transcript
    }

    /// WhisperKit's text for the recorded audio, or nil to keep Apple's (too short, empty, error or over 20 s).
    private static func refine(_ samples: [Float], folders: WhisperFolders) async -> String? {
        guard samples.count >= 16_000 / 3 else { return nil }
        let job = Task { try await WhisperEngine.shared.transcribe(samples: samples, folders: folders) }
        let watchdog = Task { try? await Task.sleep(for: .seconds(20)); job.cancel() }
        defer { watchdog.cancel() }
        guard let text = try? await job.value, !text.isEmpty else { return nil }
        return text
    }

    /// Stops now and drops the words still in flight. What already settled stays in `finalText`.
    func cancel() {
        let r = run
        reader?.cancel()
        volatileText = ""
        tearDown()
        if let r { Task { await r.cancel() } }
    }

    private func tearDown() {
        run = nil
        whisper = nil
        cloud = false
        reader = nil
        if let interruption { NotificationCenter.default.removeObserver(interruption) }
        interruption = nil
        phase = .idle
    }

    /// A call or Siri takes the microphone: end cleanly and keep what was heard.
    private func observeInterruptions() {
        interruption = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
        ) { [weak self] note in
            let began = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
                .flatMap(AVAudioSession.InterruptionType.init(rawValue:)) == .began
            guard began else { return }
            MainActor.assumeIsolated { _ = Task { await self?.stop() } }
        }
    }
}

extension LiveDictation.Failure: Error {}

/// One listening session: the audio engine, the analyzer and its result stream. Lives off the main
/// actor because the microphone tap runs on the audio thread.
nonisolated final class DictationRun: @unchecked Sendable {
    struct Piece: Sendable {
        var text: String
        var isFinal: Bool
    }

    let pieces: AsyncThrowingStream<Piece, any Error>
    private let analyzer: SpeechAnalyzer
    private let input: AsyncStream<AnalyzerInput>.Continuation
    private let engine = AVAudioEngine()
    private var converter: AVAudioConverter?
    private var target: AVAudioFormat?
    /// 16 kHz mono copy of the audio for WhisperKit, only when `keepAudio`.
    private var whisperConverter: AVAudioConverter?
    private let whisperFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)
    private let audioLock = NSLock()
    private var audio: [Float] = []
    /// Ten minutes at 16 kHz (about 38 MB). Longer dictation keeps Apple's text.
    private static let maxSamples = 16_000 * 600
    private var audioOverflow = false

    private init(analyzer: SpeechAnalyzer, pieces: AsyncThrowingStream<Piece, any Error>,
                 input: AsyncStream<AnalyzerInput>.Continuation) {
        self.analyzer = analyzer
        self.pieces = pieces
        self.input = input
    }

    // MARK: Permissions

    static func micAllowed() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default: return await AVAudioApplication.requestRecordPermission()
        }
    }

    static func speechAllowed() async -> Bool {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return true
        case .notDetermined:
            return await withCheckedContinuation { c in
                SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) }
            }
        default: return false
        }
    }

    // MARK: Start and stop

    /// - Parameter keepAudio: also keep a 16 kHz copy of the audio for `takeAudio()`.
    static func begin(locale: Locale, keepAudio: Bool = false) async throws -> DictationRun {
        let module: any SpeechModule
        let pieces: AsyncThrowingStream<Piece, any Error>
        if SpeechTranscriber.isAvailable, let loc = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
            let m = SpeechTranscriber(locale: loc, preset: .progressiveTranscription)
            module = m
            pieces = stream(m.results)
        } else if let loc = await DictationTranscriber.supportedLocale(equivalentTo: locale) {
            let m = DictationTranscriber(locale: loc, preset: .progressiveLongDictation)
            module = m
            pieces = stream(m.results)
        } else {
            throw LiveDictation.Failure.unsupportedLocale(locale.identifier)
        }
        // The first use of a locale downloads its model (system managed, then cached).
        try await SpeechAnalyzerTranscriber.installAssets(module)

        let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module])
        let analyzer = SpeechAnalyzer(modules: [module])
        try await analyzer.prepareToAnalyze(in: format)
        let (inputs, cont) = AsyncStream.makeStream(of: AnalyzerInput.self)
        let run = DictationRun(analyzer: analyzer, pieces: pieces, input: cont)
        do {
            try run.startMicrophone(target: format, keepAudio: keepAudio)
            try await analyzer.start(inputSequence: inputs)
        } catch {
            await run.cancel()
            throw error
        }
        return run
    }

    /// Ends the input and lets the analyzer settle the last words.
    func finish() async {
        stopMicrophone()
        input.finish()
        do { try await analyzer.finalizeAndFinishThroughEndOfInput() } catch { await analyzer.cancelAndFinishNow() }
    }

    func cancel() async {
        stopMicrophone()
        input.finish()
        await analyzer.cancelAndFinishNow()
        audioLock.withLock { audio = [] }
    }

    /// The kept 16 kHz audio, once. Empty when it was not kept or ran past the cap.
    func takeAudio() -> [Float] {
        audioLock.withLock {
            defer { audio = [] }
            return audioOverflow ? [] : audio
        }
    }

    // MARK: Microphone

    private func startMicrophone(target: AVAudioFormat?, keepAudio: Bool) throws {
        let session = AVAudioSession.sharedInstance()
        // AirPods and other Bluetooth headsets: HFP input. Without it the iPhone's own microphone is
        // used even with AirPods in. (High quality Bluetooth recording needs mode default and an
        // input plus output category, so it does not apply to this record session.)
        do {
            try session.setCategory(.record, mode: .measurement, options: [.duckOthers, .allowBluetoothHFP])
        } catch {
            try session.setCategory(.record, mode: .measurement, options: [.duckOthers])
        }
        try session.setActive(true, options: .notifyOthersOnDeactivation)
        let node = engine.inputNode
        let natural = node.outputFormat(forBus: 0)
        guard natural.sampleRate > 0, natural.channelCount > 0 else { throw LiveDictation.Failure.noMicrophone }
        let goal = target ?? natural
        self.target = goal
        converter = goal == natural ? nil : AVAudioConverter(from: natural, to: goal)
        if keepAudio, let whisperFormat { whisperConverter = AVAudioConverter(from: natural, to: whisperFormat) }
        let cont = input
        node.installTap(onBus: 0, bufferSize: 4096, format: natural) { [self] buffer, _ in
            if let out = convert(buffer) { cont.yield(AnalyzerInput(buffer: out)) }
            if whisperConverter != nil { keep(buffer) }
        }
        engine.prepare()
        try engine.start()
    }

    private func stopMicrophone() {
        if engine.isRunning {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// Appends the buffer to the WhisperKit copy, converted to 16 kHz mono float.
    private func keep(_ buffer: AVAudioPCMBuffer) {
        guard let whisperConverter, let whisperFormat,
              let out = Self.resample(buffer, with: whisperConverter, to: whisperFormat),
              let data = out.floatChannelData else { return }
        let samples = UnsafeBufferPointer(start: data[0], count: Int(out.frameLength))
        audioLock.withLock {
            guard !audioOverflow else { return }
            if audio.count + samples.count > Self.maxSamples { audioOverflow = true; audio = []; return }
            audio.append(contentsOf: samples)
        }
    }

    /// The analyzer wants its own format (usually 16 kHz mono). The tap delivers the hardware format.
    private func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let converter, let target else { return buffer }
        return Self.resample(buffer, with: converter, to: target)
    }

    private static func resample(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter, to target: AVAudioFormat) -> AVAudioPCMBuffer? {
        let ratio = target.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return nil }
        nonisolated(unsafe) var fed = false
        nonisolated(unsafe) let source = buffer
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, inputStatus in
            if fed {
                inputStatus.pointee = .noDataNow
                return nil
            }
            fed = true
            inputStatus.pointee = .haveData
            return source
        }
        return status == .error || out.frameLength == 0 ? nil : out
    }

    // MARK: Results

    /// Both transcriber result types read the same way (`TextResult`, defined with the watch transcriber).
    private static func stream<R: AsyncSequence & Sendable>(_ results: R) -> AsyncThrowingStream<Piece, any Error>
    where R.Element: SpeechModuleResult & Sendable, R.Element: TextResult {
        AsyncThrowingStream { cont in
            let task = Task {
                do {
                    for try await r in results {
                        cont.yield(Piece(text: String(r.text.characters), isFinal: r.isFinal))
                    }
                    cont.finish()
                } catch {
                    cont.finish(throwing: error)
                }
            }
            cont.onTermination = { _ in task.cancel() }
        }
    }
}
