import AVFoundation
import Foundation

/// Speech to text through the computer. The clip goes to the bridge as AAC (`stt`), the bridge sends it
/// to OpenAI with the key it keeps (bridge/src/voice/stt.ts) and answers with the text. Much better on
/// mixed languages than the on-device engines, which stay as the fallback when no machine is online,
/// the computer has no OpenAI key (no `stt` in its hello features) or the user chose On-device only.
enum CloudSpeech {
    /// Set by `AppModel`: the bridge to use right now, or nil when none can transcribe.
    /// Async because the watch path may wake its machine first.
    static var bridge: (() async -> (any BridgeService)?)?

    /// The bridge's limit for decoded audio (stt.ts MAX_AUDIO_BYTES).
    static let maxBytes = 760 * 1024

    /// The text, or nil to fall back to the on-device engine (no machine, too long, any error).
    static func transcribe(m4a data: Data) async -> String? {
        // Nothing leaves the iPhone until the user allowed it once (VoiceConsentSheet).
        guard VoiceConsent.allowsCloud, !data.isEmpty, data.count <= maxBytes, let get = bridge, let b = await get() else { return nil }
        guard let r = try? await b.request(.stt(audio: data.base64EncodedString(), format: "m4a"), as: SttReply.self) else { return nil }
        let text = r.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : text
    }

    /// Dictation audio (16 kHz mono) in pieces of at most a minute, each cut at the quietest moment
    /// of its last 4 s so no word is split, transcribed one after the other. Nil when any piece fails.
    static func transcribe(samples: [Float]) async -> String? {
        var parts: [String] = []
        for range in pieces(samples.count, quietest: { quietest(samples, in: $0) }) {
            let piece = Array(samples[range])
            // Encoding takes a moment for a long piece, so it runs off the main thread.
            guard let clip = await Task.detached(operation: { m4a(piece) }).value, let text = await transcribe(m4a: clip) else { return nil }
            parts.append(text)
        }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    nonisolated static let pieceSamples = 16_000 * 60
    nonisolated static let searchSamples = 16_000 * 4

    /// Sample ranges covering `count`. `quietest` picks the cut inside the window it is given.
    nonisolated static func pieces(_ count: Int, quietest: (Range<Int>) -> Int) -> [Range<Int>] {
        var out: [Range<Int>] = []
        var start = 0
        while count - start > pieceSamples {
            let end = start + pieceSamples
            let cut = quietest((end - searchSamples)..<end)
            out.append(start..<cut)
            start = cut
        }
        if start < count { out.append(start..<count) }
        return out
    }

    /// Start of the 100 ms window with the least energy inside `window`.
    nonisolated static func quietest(_ samples: [Float], in window: Range<Int>) -> Int {
        let step = 1_600
        var best = window.upperBound
        var bestEnergy = Float.infinity
        var i = window.lowerBound
        while i + step <= window.upperBound {
            var e: Float = 0
            for j in i..<(i + step) { e += samples[j] * samples[j] }
            if e < bestEnergy { bestEnergy = e; best = i + step / 2 }
            i += step
        }
        return best
    }

    /// 16 kHz mono float samples as an AAC m4a clip (about 8 KB per second).
    nonisolated static func m4a(_ samples: [Float], sampleRate: Double = 16_000) -> Data? {
        guard !samples.isEmpty,
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let channel = buffer.floatChannelData?[0] else { return nil }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { channel.update(from: $0.baseAddress!, count: samples.count) }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("stt-\(UUID().uuidString).m4a")
        defer { try? FileManager.default.removeItem(at: url) }
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 32_000,
        ]
        do {
            // The file is closed (and its header written) when `file` goes out of scope.
            do {
                let file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
                try file.write(from: buffer)
            }
            return try Data(contentsOf: url)
        } catch {
            return nil
        }
    }
}

nonisolated struct SttReply: Decodable, Sendable {
    var text: String
}
