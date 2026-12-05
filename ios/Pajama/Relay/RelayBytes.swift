import Foundation

/// Byte helpers for the v2 relay protocol (docs/relay-protocol.md section 1). Self-contained so the
/// Notification Service Extension and the test runners can compile it without the rest of the app.
nonisolated enum RelayBytes {
    enum Failure: Error, Equatable {
        case fieldTooLong
        case badBase64
        case badHex
    }

    /// `lp(x)`: 2-byte big-endian length, then the bytes.
    static func lp(_ x: Data) throws -> Data {
        guard x.count <= 0xffff else { throw Failure.fieldTooLong }
        var out = Data([UInt8(x.count >> 8), UInt8(x.count & 0xff)])
        out.append(x)
        return out
    }

    static func lp(_ s: String) throws -> Data { try lp(Data(s.utf8)) }

    /// Concatenation of `lp` of every field.
    static func lps(_ fields: [Data]) throws -> Data {
        var out = Data()
        for f in fields { out.append(try lp(f)) }
        return out
    }

    static func u32be(_ n: UInt32) -> Data {
        Data([UInt8(n >> 24), UInt8((n >> 16) & 0xff), UInt8((n >> 8) & 0xff), UInt8(n & 0xff)])
    }

    static func readU32be(_ d: Data, at off: Int = 0) -> UInt32 {
        let b = [UInt8](d)
        return (UInt32(b[off]) << 24) | (UInt32(b[off + 1]) << 16) | (UInt32(b[off + 2]) << 8) | UInt32(b[off + 3])
    }

    static func hex(_ d: Data) -> String {
        let digits = Array("0123456789abcdef".utf8)
        var out = [UInt8]()
        out.reserveCapacity(d.count * 2)
        for b in d {
            out.append(digits[Int(b >> 4)])
            out.append(digits[Int(b & 0x0f)])
        }
        return String(decoding: out, as: UTF8.self)
    }

    static func fromHex(_ s: String) throws -> Data {
        let chars = Array(s.utf8)
        guard chars.count % 2 == 0 else { throw Failure.badHex }
        func nibble(_ c: UInt8) throws -> UInt8 {
            switch c {
            case 48...57: return c - 48
            case 97...102: return c - 87
            case 65...70: return c - 55
            default: throw Failure.badHex
            }
        }
        var out = Data(capacity: chars.count / 2)
        var i = 0
        while i < chars.count {
            out.append(try nibble(chars[i]) << 4 | nibble(chars[i + 1]))
            i += 2
        }
        return out
    }

    /// base64url without padding (RFC 4648 section 5).
    static func b64url(_ d: Data) -> String {
        d.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Strict base64url: only `[A-Za-z0-9_-]`, no padding, a length base64 allows.
    static func fromB64urlStrict(_ s: String) throws -> Data {
        guard !s.isEmpty, s.utf8.allSatisfy({ isB64urlChar($0) }), s.utf8.count % 4 != 1 else { throw Failure.badBase64 }
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.utf8.count % 4 != 0 { b += "=" }
        guard let d = Data(base64Encoded: b) else { throw Failure.badBase64 }
        return d
    }

    /// Standard or url-safe base64, padding optional (what the reference client's `fromB64` accepts).
    static func fromB64Lenient(_ s: String) throws -> Data {
        var t = s
        while t.hasSuffix("=") { t.removeLast() }
        guard s.utf8.count - t.utf8.count <= 2 else { throw Failure.badBase64 }
        t = t.replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        if t.isEmpty { return Data() }
        return try fromB64urlStrict(t)
    }

    static func isB64urlChar(_ c: UInt8) -> Bool {
        (65...90).contains(c) || (97...122).contains(c) || (48...57).contains(c) || c == 45 || c == 95
    }

    /// A zero-based copy. Data slices keep their parent's indices, which breaks index arithmetic.
    static func rebased(_ d: Data) -> Data { d.withUnsafeBytes { Data($0) } }

    /// Constant time for equal lengths.
    static func equal(_ a: Data, _ b: Data) -> Bool {
        guard a.count == b.count else { return false }
        var d: UInt8 = 0
        for (x, y) in zip(a, b) { d |= x ^ y }
        return d == 0
    }

    static func random(_ n: Int) -> Data {
        var g = SystemRandomNumberGenerator()
        return Data((0..<n).map { _ in UInt8.random(in: 0...255, using: &g) })
    }
}
