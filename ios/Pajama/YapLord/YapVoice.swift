import Foundation
import Observation

/// Talk mode for the Yap Lord screen. Listens with `LiveDictation`, ends an utterance after a short
/// pause, hands it to `onUtterance` (agent.say, source "phone-talk"), then listens again for the
/// follow-up until `stopTalking()`. Hands-free means any speech near the phone (Y1), so: the microphone
/// is off while an approval is pending (`isPaused`), talk mode ends after a minute of silence, and a
/// session ends after 10 minutes. The bridge's gate never treats "phone-talk" as dictation.
/// Replies are spoken by `ReplyVoice` (the bridge's OpenAI voice, else an Apple voice). Starting to talk
/// is barge-in: it silences a reply at once. While talking, the microphone is off whenever a reply plays,
/// so Yap Lord never hears its own voice. A reply that lands mid-sentence waits until that sentence is sent.
@Observable
final class YapVoice {
    let dictation = LiveDictation()
    let speaker = ReplyVoice()
    private(set) var talking = false
    /// What the current utterance has so far, for the live caption.
    var heard: String { dictation.transcript }
    var failure: LiveDictation.Failure? { dictation.failure }

    @ObservationIgnored var onUtterance: ((String) -> Void)?
    /// True while the microphone must stay off (an approval is on screen: reading it aloud must not
    /// become the next utterance). Words in progress are dropped, not sent.
    @ObservationIgnored var isPaused: () -> Bool = { false }
    /// Why talk mode ended by itself, for the caption. Nil while talking or after a manual stop.
    private(set) var endedBecause: String?
    @ObservationIgnored private var startedAt = ContinuousClock.now
    @ObservationIgnored private var heardAt = ContinuousClock.now
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var queue: [ReplyVoice.Line] = []

    /// Silence that ends an utterance.
    static let pause: Duration = .milliseconds(1600)
    /// Silence that ends talk mode.
    static let idleStop: Duration = .seconds(60)
    /// The longest a talk session runs.
    static let sessionCap: Duration = .seconds(600)

    /// Ends talk mode by itself (silence, session cap). Whatever is half-heard is not sent.
    private func end(_ why: String) {
        endedBecause = why
        talking = false
        loop?.cancel()
        loop = nil
        dictation.cancel()
        let due = queue
        queue = []
        due.forEach { speaker.speak($0.text, tts: $0.tts) }
    }

    func startTalking() {
        guard !talking else { return }
        speaker.stop()
        queue = []
        endedBecause = nil
        startedAt = .now
        heardAt = .now
        talking = true
        loop = Task { [weak self] in await self?.run() }
    }

    /// Stops listening. Words already heard are still sent. Replies still due are spoken.
    func stopTalking() {
        guard talking else { return }
        talking = false
        loop?.cancel()
        loop = nil
        switch dictation.phase {
        case .listening:
            Task {
                let text = await dictation.stop()
                if !isPaused() { send(text) }
            }
        case .preparing:
            dictation.cancel()
        case .idle, .finishing:
            break
        }
        let due = queue
        queue = []
        due.forEach { speaker.speak($0.text, tts: $0.tts) }
    }

    /// A reply to speak (`agent.msg` with `speak`). `tts`: the bridge streams this sentence's audio.
    func say(_ text: String, tts: String? = nil) {
        if talking { queue.append(.init(text: text, tts: tts)) } else { speaker.speak(text, tts: tts) }
    }

    /// Screen gone: silence everything.
    func shutDown() {
        talking = false
        loop?.cancel()
        loop = nil
        queue = []
        dictation.cancel()
        speaker.stop()
    }

    private func send(_ text: String) {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { onUtterance?(t) }
    }

    private func run() async {
        while talking && !Task.isCancelled {
            // Replies first, with the microphone off.
            while talking && (speaker.isSpeaking || !queue.isEmpty) {
                if !speaker.isSpeaking, !queue.isEmpty {
                    let next = queue.removeFirst()
                    speaker.speak(next.text, tts: next.tts)
                }
                try? await Task.sleep(for: .milliseconds(150))
            }
            guard talking, !Task.isCancelled else { return }
            // Waiting for and hearing a reply is not silence on the user's side.
            heardAt = .now
            // An approval is open: the microphone stays off until it is answered.
            while talking && !Task.isCancelled && isPaused() {
                try? await Task.sleep(for: .milliseconds(250))
                heardAt = .now
            }
            guard talking, !Task.isCancelled else { return }
            if ContinuousClock.now - startedAt >= Self.sessionCap { end("Talk mode ends after 10 minutes. Tap to talk again."); return }
            await dictation.start()
            guard talking, dictation.phase == .listening else {
                // Permission refused, no microphone, or stopped while the model loaded.
                talking = false
                return
            }
            var last = ""
            var since = ContinuousClock.now
            var ended = false
            while talking && !Task.isCancelled && dictation.phase == .listening {
                try? await Task.sleep(for: .milliseconds(200))
                guard talking, dictation.phase == .listening else { break }
                // Nonstop speech (a TV) never pauses long enough to end an utterance: the cap holds anyway.
                if ContinuousClock.now - startedAt >= Self.sessionCap { end("Talk mode ends after 10 minutes. Tap to talk again."); return }
                if isPaused() {
                    // An approval appeared mid-sentence: drop it, listen again once it is answered.
                    dictation.cancel()
                    ended = true
                    break
                }
                let now = dictation.transcript
                if now != last {
                    last = now
                    since = .now
                    heardAt = .now
                } else if now.isEmpty {
                    if ContinuousClock.now - heardAt >= Self.idleStop { end("Talk mode stopped after a minute of silence."); return }
                    if ContinuousClock.now - startedAt >= Self.sessionCap { end("Talk mode ends after 10 minutes. Tap to talk again."); return }
                    // Nothing said yet and a reply is due: let it play, then listen again.
                    if !queue.isEmpty {
                        dictation.cancel()
                        ended = true
                    }
                } else if ContinuousClock.now - since >= Self.pause {
                    let text = await dictation.stop()
                    // Answered by an approval that popped up while finishing: never send it.
                    if !isPaused() { send(text) }
                    heardAt = .now
                    ended = true
                }
                if ended { break }
            }
            if !ended && talking {
                // Something else ended the microphone (a call, Siri, an error): keep what was heard, stop talking.
                if !isPaused() { send(dictation.transcript) }
                talking = false
                return
            }
        }
    }
}
