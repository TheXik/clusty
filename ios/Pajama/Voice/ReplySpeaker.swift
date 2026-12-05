import AVFoundation
import Foundation
import Observation

/// Speaks Yap Lord's replies on the iPhone with AVSpeechSynthesizer: the fallback when the Mac has no
/// OpenAI voice or is offline (ROUND8 D). Uses the best installed premium or enhanced voice for the
/// device language. Plays through the current output route, so connected AirPods get it. Sentences
/// queue in order instead of cutting each other off.
@Observable
final class ReplySpeaker: NSObject {
    private(set) var isSpeaking = false

    @ObservationIgnored private let synth = AVSpeechSynthesizer()
    /// Utterances handed to the synthesizer and not finished yet.
    @ObservationIgnored private var live: Set<ObjectIdentifier> = []

    override init() {
        super.init()
        synth.delegate = self
        synth.usesApplicationAudioSession = true
    }

    func speak(_ text: String) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        if live.isEmpty {
            let audio = AVAudioSession.sharedInstance()
            // Playback (not playAndRecord) keeps AirPods on their high quality route.
            try? audio.setCategory(.playback, mode: .voicePrompt, options: [.duckOthers])
            try? audio.setActive(true)
        }
        let u = AVSpeechUtterance(string: clean)
        u.voice = Self.bestVoice()
        u.rate = AVSpeechUtteranceDefaultSpeechRate * 1.05
        live.insert(ObjectIdentifier(u))
        isSpeaking = true
        synth.speak(u)
    }

    /// The best installed voice for the device language: premium, then enhanced, the exact language
    /// (en-US) before the same language elsewhere (en-GB). Novelty voices never. Nil means the system default.
    static func bestVoice(language: String = AVSpeechSynthesisVoice.currentLanguageCode()) -> AVSpeechSynthesisVoice? {
        if let c = picked, c.language == language { return c.voice }
        let v = pickVoice(language: language)
        picked = (language, v)
        return v
    }

    /// Picked once per language (speechVoices() is slow to list).
    private static var picked: (language: String, voice: AVSpeechSynthesisVoice?)?

    private static func pickVoice(language: String) -> AVSpeechSynthesisVoice? {
        let base = language.split(separator: "-").first.map(String.init) ?? language
        func rank(_ v: AVSpeechSynthesisVoice) -> Int? {
            guard !v.voiceTraits.contains(.isNoveltyVoice), !v.voiceTraits.contains(.isPersonalVoice) else { return nil }
            let exact = v.language == language
            guard exact || v.language.hasPrefix(base + "-") || v.language == base else { return nil }
            let q = switch v.quality {
            case .premium: 2
            case .enhanced: 1
            default: 0
            }
            return q * 2 + (exact ? 1 : 0)
        }
        let best = AVSpeechSynthesisVoice.speechVoices()
            .compactMap { v in rank(v).map { (v, $0) } }
            .max { a, b in a.1 != b.1 ? a.1 < b.1 : a.0.name > b.0.name }
        if let best, best.0.quality == .premium || best.0.quality == .enhanced { return best.0 }
        return AVSpeechSynthesisVoice(language: language) ?? best?.0
    }

    /// "Ava (Premium)" for the settings line.
    static var voiceLabel: String {
        guard let v = bestVoice() else { return "system voice" }
        let q = switch v.quality {
        case .premium: " (Premium)"
        case .enhanced: " (Enhanced)"
        default: ""
        }
        return v.name + q
    }

    func stop() {
        guard !live.isEmpty || synth.isSpeaking else { return }
        live.removeAll()
        synth.stopSpeaking(at: .immediate)
        settle()
    }

    fileprivate func finished(_ id: ObjectIdentifier) {
        guard live.remove(id) != nil else { return }
        settle()
    }

    private func settle() {
        guard live.isEmpty else { return }
        isSpeaking = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

extension ReplySpeaker: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(utterance)
        Task { @MainActor in self.finished(id) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(utterance)
        Task { @MainActor in self.finished(id) }
    }
}
