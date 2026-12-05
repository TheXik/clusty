import AVFoundation
import Foundation
import Observation

/// Push-to-talk recorder: AAC m4a, 16 kHz mono, at most 60 s per clip.
@MainActor
@Observable
final class VoiceRecorder: NSObject {
    enum Failure: LocalizedError {
        case micDenied, couldNotStart

        var errorDescription: String? {
            switch self {
            case .micDenied: "Microphone access is off. Turn it on in Settings > Privacy."
            case .couldNotStart: "Couldn't start the microphone"
            }
        }
    }

    static let maxSeconds: TimeInterval = 60

    private(set) var isRecording = false
    /// Between `start()` being called and the mic actually running (permission, session setup).
    private(set) var isStarting = false
    /// 0...1, smoothed input level for the listening animation.
    private(set) var level: Double = 0
    private(set) var startedAt: Date?

    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private var meterTask: Task<Void, Never>?
    /// `cancel()` arrived while starting. `start()` honours it once the mic is up.
    @ObservationIgnored private var cancelRequested = false
    @ObservationIgnored private var interruptionObserver: (any NSObjectProtocol)?
    /// Called when the 60 s cap stops a clip by itself.
    @ObservationIgnored var onAutoStop: ((URL) -> Void)?
    /// Called when the system interrupts the clip (a call, Siri). The clip is discarded.
    @ObservationIgnored var onInterrupted: (() -> Void)?

    override init() {
        super.init()
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
        ) { [weak self] note in
            let began = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
                .flatMap(AVAudioSession.InterruptionType.init(rawValue:)) == .began
            guard began else { return }
            MainActor.assumeIsolated {
                guard let self, self.isRecording || self.isStarting else { return }
                self.cancel()
                self.onInterrupted?()
            }
        }
    }

    func start() async throws {
        guard !isRecording, !isStarting else { return }
        isStarting = true
        cancelRequested = false
        defer {
            isStarting = false
            cancelRequested = false
        }
        guard await AVAudioApplication.requestRecordPermission() else { throw Failure.micDenied }
        if cancelRequested { throw CancellationError() }

        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.playAndRecord, mode: .default, options: [])
        try audio.setActive(true)

        let url = FileManager.default.temporaryDirectory.appendingPathComponent("yap-\(UUID().uuidString).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
        ]
        let rec = try AVAudioRecorder(url: url, settings: settings)
        rec.delegate = self
        rec.isMeteringEnabled = true
        guard !cancelRequested, rec.record(forDuration: Self.maxSeconds) else {
            rec.deleteRecording()
            try? audio.setActive(false, options: .notifyOthersOnDeactivation)
            throw cancelRequested ? CancellationError() : Failure.couldNotStart
        }
        recorder = rec
        isRecording = true
        startedAt = Date()
        startMetering()
    }

    /// Stops and returns the clip, or nil when it was too short to mean anything.
    func stop() -> URL? {
        guard let rec = recorder else { return nil }
        let wasRunning = rec.isRecording
        let duration = rec.currentTime
        // Always stop: it finalizes the m4a even when the cap already ended it (the delegate
        // ignores this because `finish()` clears `recorder` first).
        rec.stop()
        finish()
        if wasRunning, duration < 0.4 {
            try? FileManager.default.removeItem(at: rec.url)
            return nil
        }
        return rec.url
    }

    /// Discards the clip. Also works while the mic is still starting.
    func cancel() {
        if isStarting, recorder == nil {
            cancelRequested = true
            return
        }
        guard let rec = recorder else { return }
        rec.stop()
        rec.deleteRecording()
        finish()
    }

    private func finish() {
        meterTask?.cancel()
        meterTask = nil
        recorder = nil
        isRecording = false
        startedAt = nil
        level = 0
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func startMetering() {
        meterTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, let rec = self.recorder else { return }
                rec.updateMeters()
                // -50 dB (quiet room) ... 0 dB mapped to 0...1, smoothed.
                let db = Double(rec.averagePower(forChannel: 0))
                let target = max(0, min(1, (db + 50) / 50))
                self.level = self.level * 0.6 + target * 0.4
                try? await Task.sleep(for: .milliseconds(60))
            }
        }
    }
}

extension VoiceRecorder: AVAudioRecorderDelegate {
    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        let url = recorder.url
        Task { @MainActor in
            // Only the 60 s cap ends a recording on its own. `stop()` clears `recorder` first.
            guard self.recorder?.url == url else { return }
            self.finish()
            if flag { self.onAutoStop?(url) }
        }
    }
}

/// Speaks Yap Lord's replies. Plays on the watch, so AirPods connected to the watch get it.
@MainActor
@Observable
final class Speaker: NSObject {
    private(set) var isSpeaking = false

    @ObservationIgnored private let synth = AVSpeechSynthesizer()

    override init() {
        super.init()
        synth.delegate = self
        synth.usesApplicationAudioSession = true
    }

    func speak(_ text: String) {
        let audio = AVAudioSession.sharedInstance()
        try? audio.setCategory(.playback, mode: .voicePrompt, options: [.duckOthers])
        try? audio.setActive(true)
        if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
        let u = AVSpeechUtterance(string: text)
        u.voice = AVSpeechSynthesisVoice(language: AVSpeechSynthesisVoice.currentLanguageCode())
        u.rate = AVSpeechUtteranceDefaultSpeechRate * 1.05
        isSpeaking = true
        synth.speak(u)
    }

    func stop() {
        if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
        isSpeaking = false
    }
}

extension Speaker: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in
            self.isSpeaking = false
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.isSpeaking = false }
    }
}
