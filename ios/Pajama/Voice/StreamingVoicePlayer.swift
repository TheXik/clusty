import AVFoundation
import Foundation

/// Plays Yap Lord's streamed voice (ROUND8 D): one long-lived AVAudioEngine with one AVAudioPlayerNode.
/// PCM16 at 24 kHz mono arrives in tts frames, becomes Float32 buffers that are scheduled back to back,
/// and a clip starts playing once about 100 ms are held (or its last frame came), so network jitter
/// does not cut words. The audio session is set up like ReplySpeaker's: playback with voicePrompt and
/// ducking, which keeps AirPods on their high quality route. `stop()` drops every scheduled buffer at once.
final class StreamingVoicePlayer {
    /// Held before a clip starts.
    static let prebuffer = PCM16Converter.samples(ms: 100)

    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: TtsFrame.sampleRate, channels: 1, interleaved: false)!
    private var converter = PCM16Converter()
    private var held: [Float] = []
    private var started = false
    /// Buffers scheduled and not played back yet.
    private var pending = 0
    /// Bumped by `stop()`: completions of dropped buffers are ignored.
    private var generation = 0
    nonisolated(unsafe) private var configObserver: NSObjectProtocol?

    init() {
        engine.attach(node)
        engine.connect(node, to: engine.mainMixerNode, format: format)
        // Dictation or a route change reconfigures the hardware and stops the engine: `begin()` starts it again.
        configObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.engineStopped() }
        }
    }

    deinit {
        if let configObserver { NotificationCenter.default.removeObserver(configObserver) }
    }

    /// True while the engine runs. A clip whose engine stopped under it counts as played.
    var isRunning: Bool { engine.isRunning }
    /// Everything handed to the player has been heard.
    var isDrained: Bool { pending == 0 && held.isEmpty }

    /// Before a clip: the audio session and the engine are on. False when the hardware refused.
    func begin() -> Bool {
        converter.reset()
        held = []
        started = false
        let audio = AVAudioSession.sharedInstance()
        do {
            if audio.category != .playback || audio.mode != .voicePrompt {
                try audio.setCategory(.playback, mode: .voicePrompt, options: [.duckOthers])
            }
            try audio.setActive(true)
            if !engine.isRunning {
                engine.prepare()
                try engine.start()
            }
            return true
        } catch {
            return false
        }
    }

    /// PCM16 bytes of the current clip, in order.
    func append(_ pcm: Data) {
        let samples = converter.floats(pcm)
        guard !samples.isEmpty else { return }
        if started {
            schedule(samples)
        } else {
            held += samples
            if held.count >= Self.prebuffer { startPlaying() }
        }
    }

    /// The clip's last frame came: play what is held even when it is under the prebuffer.
    func endOfClip() {
        if !started && !held.isEmpty { startPlaying() }
    }

    /// Barge-in: everything scheduled or held is dropped now.
    func stop() {
        generation += 1
        node.stop()
        pending = 0
        held = []
        started = false
        converter.reset()
    }

    /// Nothing more to say: the engine pauses and other audio comes back to full volume.
    func idle() {
        stop()
        if engine.isRunning { engine.pause() }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func startPlaying() {
        let samples = held
        held = []
        started = true
        schedule(samples)
        if !node.isPlaying { node.play() }
    }

    private func schedule(_ samples: [Float]) {
        guard let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let ch = buf.floatChannelData else { return }
        buf.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { src in
            if let base = src.baseAddress { ch[0].update(from: base, count: samples.count) }
        }
        pending += 1
        let gen = generation
        // Called on an audio thread: hop to the main actor before touching state.
        node.scheduleBuffer(buf, completionCallbackType: .dataPlayedBack) { @Sendable [weak self] _ in
            Task { @MainActor in self?.played(gen) }
        }
    }

    private func played(_ gen: Int) {
        guard gen == generation, pending > 0 else { return }
        pending -= 1
    }

    private func engineStopped() {
        guard !engine.isRunning else { return }
        // The scheduled audio is gone with the engine: nothing is pending any more.
        generation += 1
        pending = 0
        started = false
    }
}
