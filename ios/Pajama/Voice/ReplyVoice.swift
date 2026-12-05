import Foundation
import Observation

/// Yap Lord's spoken replies, one sentence after the other (ROUND8 D). A sentence with a `tts` id plays
/// the OpenAI voice the bridge streams in tts frames (`StreamingVoicePlayer`). A sentence without one,
/// or whose audio does not come in time, or that the bridge could not voice before any audio played,
/// is spoken by the best installed Apple voice (`ReplySpeaker`). Frames are kept per id as they arrive,
/// also while talk mode holds the sentence back. `stop()` is barge-in: silence now, queue flushed, and
/// `onStop` tells the bridge to stop voicing.
@Observable
final class ReplyVoice {
    struct Line: Equatable {
        var text: String
        var tts: String?
    }

    private(set) var isSpeaking = false

    @ObservationIgnored let apple = ReplySpeaker()
    @ObservationIgnored let stream = StreamingVoicePlayer()
    /// Barge-in reached a sentence the bridge voices: send `voice.stop`.
    @ObservationIgnored var onStop: (() -> Void)?

    /// Waiting for the first audio of a sentence before the Apple voice takes over.
    static let firstAudioWait: Duration = .seconds(4)
    /// A sentence whose audio stops coming this long ends there.
    static let stallWait: Duration = .seconds(5)
    /// Clips kept for sentences not played yet. Older ones are dropped.
    static let maxClips = 12

    private final class Clip {
        var chunks: [Data] = []
        var last = false
        var error: String?
        var bytes = 0
    }

    @ObservationIgnored private var lines: [Line] = []
    @ObservationIgnored private var clips: [String: Clip] = [:]
    @ObservationIgnored private var clipOrder: [String] = []
    /// Ids played, timed out or stopped: late frames for them are ignored.
    @ObservationIgnored private var finished: [String] = []
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var streaming = false

    func speak(_ text: String, tts: String? = nil) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        lines.append(Line(text: clean, tts: tts))
        isSpeaking = true
        if loop == nil { loop = Task { [weak self] in await self?.run() } }
    }

    /// A tts frame from the bridge. Kept until its sentence plays.
    func receive(_ f: TtsFrame) {
        guard !finished.contains(f.id) else { return }
        let c: Clip
        if let have = clips[f.id] { c = have } else {
            c = Clip()
            clips[f.id] = c
            clipOrder.append(f.id)
            while clipOrder.count > Self.maxClips { forget(clipOrder.removeFirst()) }
        }
        // About 3 minutes of audio at most per sentence.
        guard c.bytes < 8 << 20 else { return }
        if !f.pcm.isEmpty { c.chunks.append(f.pcm); c.bytes += f.pcm.count }
        if f.last { c.last = true; c.error = f.error }
    }

    /// Barge-in: everything stops now and nothing queued plays.
    func stop() {
        let bridgeVoiced = streaming || lines.contains { $0.tts != nil }
        loop?.cancel()
        loop = nil
        for l in lines { if let id = l.tts { forget(id) } }
        lines = []
        for id in clipOrder { markFinished(id) }
        clips = [:]
        clipOrder = []
        stream.idle()
        apple.stop()
        streaming = false
        isSpeaking = false
        if bridgeVoiced { onStop?() }
    }

    private func forget(_ id: String) {
        clips[id] = nil
        clipOrder.removeAll { $0 == id }
        markFinished(id)
    }

    private func markFinished(_ id: String) {
        finished.append(id)
        if finished.count > 64 { finished.removeFirst(finished.count - 64) }
    }

    private func run() async {
        while !Task.isCancelled, !lines.isEmpty {
            let line = lines.removeFirst()
            if let id = line.tts {
                streaming = true
                let played = await playStream(id)
                streaming = false
                if played || Task.isCancelled { continue }
            }
            apple.speak(line.text)
            while !Task.isCancelled && apple.isSpeaking { try? await Task.sleep(for: .milliseconds(50)) }
        }
        guard !Task.isCancelled else { return }
        stream.idle()
        isSpeaking = false
        loop = nil
    }

    /// Plays one streamed sentence. False when no audio came (in time, or the bridge failed first): the
    /// caller speaks the text with the Apple voice instead.
    private func playStream(_ id: String) async -> Bool {
        defer { forget(id) }
        guard stream.begin() else { return false }
        let clock = ContinuousClock()
        var lastNew = clock.now
        var any = false
        while !Task.isCancelled {
            if let c = clips[id] {
                if !c.chunks.isEmpty {
                    let new = c.chunks
                    c.chunks.removeAll(keepingCapacity: true)
                    for d in new { stream.append(d) }
                    any = true
                    lastNew = clock.now
                }
                if c.last { break }
            }
            let waited = clock.now - lastNew
            if !any && waited > Self.firstAudioWait { return false }
            if any && waited > Self.stallWait { break }
            try? await Task.sleep(for: .milliseconds(20))
        }
        if Task.isCancelled { return true }
        guard any else { return false }
        stream.endOfClip()
        while !Task.isCancelled && stream.isRunning && !stream.isDrained {
            try? await Task.sleep(for: .milliseconds(20))
        }
        return true
    }
}
