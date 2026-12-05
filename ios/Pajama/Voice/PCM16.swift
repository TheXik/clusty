import Foundation

/// PCM16 little-endian bytes (the bridge's tts frames) to Float32 samples in -1...1 for AVAudioEngine.
/// A frame may end in the middle of a sample: the odd byte waits for the next frame. Pure Foundation,
/// so ios/Tests/Protocol checks it on macOS.
nonisolated struct PCM16Converter: Sendable {
    private var carry: UInt8?

    /// Samples in `data` (plus a byte kept from the last call).
    mutating func floats(_ data: Data) -> [Float] {
        var bytes = [UInt8]()
        bytes.reserveCapacity(data.count + 1)
        if let c = carry { bytes.append(c) }
        carry = nil
        bytes.append(contentsOf: data)
        if bytes.count % 2 == 1 { carry = bytes.removeLast() }
        let n = bytes.count / 2
        var out = [Float](repeating: 0, count: n)
        bytes.withUnsafeBufferPointer { b in
            for i in 0..<n {
                let v = Int16(bitPattern: UInt16(b[2 * i]) | UInt16(b[2 * i + 1]) << 8)
                out[i] = Float(v) / 32768
            }
        }
        return out
    }

    /// A new clip: drop a half sample left from the last one.
    mutating func reset() { carry = nil }

    /// Samples for a duration at 24 kHz (100 ms is 2400).
    static func samples(ms: Int, rate: Double = TtsFrame.sampleRate) -> Int { Int(rate * Double(ms) / 1000) }
}
