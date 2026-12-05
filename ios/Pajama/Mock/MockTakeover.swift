import Foundation
import UIKit

/// The mock bridge's Chrome tab for `-mock` (screenshots, the UI test): a sign-in form drawn here and
/// streamed as real binary takeover frames (header + JPEG through `ServerEvent.decodeBinary`), with a
/// blinking caret, taps that focus its fields, typing that fills them and Enter that signs in.
final class MockTakeoverTab {
    static let origin = "https://accounts.example.com"
    static let offerId = "mOcKtAkEoVeR0000000001"
    static let redirect = "https://login.example.com"
    /// `-screen takeover-shared`: Claude in Chrome is still attached, so the phone must confirm sharing.
    static var sampleOffer: TakeoverOffer {
        TakeoverOffer(id: offerId, origin: origin, site: "example.com", tabId: 7, title: "Sign in to Example Cloud", reason: .signIn,
                      allow: [redirect], otherDebugger: LaunchOptions.screen == "takeover-shared",
                      expiresAt: ((Date().timeIntervalSince1970 + 600) * 1000).rounded())
    }

    /// CSS pixels of the fake viewport. The JPEG is drawn at 2x like a Retina screencast.
    static let viewport = CGSize(width: 390, height: 760)
    private static let email = CGRect(x: 24, y: 236, width: 342, height: 50)
    private static let password = CGRect(x: 24, y: 322, width: 342, height: 50)
    private static let button = CGRect(x: 24, y: 410, width: 342, height: 50)

    private enum Field { case none, email, password }

    let id: String
    private let emit: (ServerEvent) -> Void
    private var field: Field = .none
    private var emailText = ""
    private var passwordCount = 0
    private var marked = ""
    private var scrollY: CGFloat = 0
    private var signedIn = false
    private var seq = 0
    private var ticker: Task<Void, Never>?
    private var ended = false

    init(id: String, emit: @escaping (ServerEvent) -> Void) {
        self.id = id
        self.emit = emit
    }

    func start() {
        emit(.takeoverOrigin(TakeoverOriginEvent(id: id, origin: Self.origin)))
        ticker = Task {
            // The first frame takes a moment, so the "Connecting" placeholder is real.
            try? await Task.sleep(for: .milliseconds(LaunchOptions.screen == "takeover-connecting" ? 60_000 : 500))
            var n = 0
            while !Task.isCancelled && !ended {
                pushFrame(caret: n % 6 < 3)
                n += 1
                try? await Task.sleep(for: .milliseconds(83)) // about 12 fps
            }
        }
        Task {
            try? await Task.sleep(for: .seconds(TakeoverWire.hardLimit))
            end(.timeout)
        }
    }

    func stop() {
        ended = true
        ticker?.cancel()
    }

    func end(_ reason: TakeoverEndReason) {
        guard !ended else { return }
        stop()
        emit(.takeoverEnd(TakeoverEnd(id: id, reason: reason)))
    }

    // MARK: Input

    func tap(nx: Double, ny: Double) {
        let p = CGPoint(x: nx * Self.viewport.width, y: ny * Self.viewport.height + scrollY)
        if signedIn { return }
        if Self.email.contains(p) { focus(.email) } else if Self.password.contains(p) { focus(.password) } else if Self.button.contains(p) { signIn() } else { focus(.none) }
    }

    func scroll(dy: Double) { scrollY = min(140, max(0, scrollY + dy)) }

    func text(_ s: String) {
        marked = ""
        switch field {
        case .email: emailText += s
        case .password: passwordCount += s.count
        case .none: break
        }
    }

    func compose(_ s: String) { marked = s }

    func key(_ k: TakeoverKey) {
        switch k {
        case .backspace:
            if field == .email, !emailText.isEmpty { emailText.removeLast() }
            if field == .password { passwordCount = max(0, passwordCount - 1) }
        case .tab: focus(field == .email ? .password : .email)
        // Enter in an empty email field stays there, so a test sees that typed text arrived.
        case .enter: field == .email ? focus(emailText.isEmpty ? .email : .password) : signIn()
        default: break
        }
    }

    private func focus(_ f: Field) {
        field = f
        marked = ""
        let kind: TakeoverFocusKind = switch f { case .none: .none; case .email: .text; case .password: .password }
        emit(.takeoverFocus(TakeoverFocus(id: id, kind: kind)))
    }

    private func signIn() {
        guard !emailText.isEmpty, passwordCount > 0 else { focus(emailText.isEmpty ? .email : .password); return }
        signedIn = true
        focus(.none)
        // Like a real sign-in: a same-site redirect the offer listed, which the top bar shows and flashes.
        emit(.takeoverOrigin(TakeoverOriginEvent(id: id, origin: Self.redirect)))
        Task {
            try? await Task.sleep(for: .milliseconds(1400))
            end(.done)
        }
    }

    // MARK: Frames

    private func pushFrame(caret: Bool) {
        seq += 1
        guard let jpeg = render(caret: caret).jpegData(compressionQuality: 0.72) else { return }
        let px = Self.viewport.width * 2, py = Self.viewport.height * 2
        let data = TakeoverFrame.encode(id: id, seq: seq, w: Int(px), h: Int(py), deviceW: Self.viewport.width,
                                        deviceH: Self.viewport.height, offsetTop: 0, jpeg: jpeg)
        emit(ServerEvent.decodeBinary(data))
    }

    private func render(caret: Bool) -> UIImage {
        let fmt = UIGraphicsImageRendererFormat()
        fmt.scale = 2
        return UIGraphicsImageRenderer(size: Self.viewport, format: fmt).image { ctx in
            let g = ctx.cgContext
            UIColor(red: 0.97, green: 0.97, blue: 0.98, alpha: 1).setFill()
            g.fill(CGRect(origin: .zero, size: Self.viewport))
            g.translateBy(x: 0, y: -scrollY)
            func draw(_ s: String, _ p: CGPoint, _ size: CGFloat, _ w: UIFont.Weight = .regular, _ c: UIColor = .black) {
                (s as NSString).draw(at: p, withAttributes: [.font: UIFont.systemFont(ofSize: size, weight: w), .foregroundColor: c])
            }
            let ink = UIColor(red: 0.1, green: 0.11, blue: 0.14, alpha: 1)
            let gray = UIColor(red: 0.42, green: 0.45, blue: 0.5, alpha: 1)
            let blue = UIColor(red: 0.16, green: 0.42, blue: 0.95, alpha: 1)
            // Logo
            blue.setFill()
            UIBezierPath(roundedRect: CGRect(x: 24, y: 56, width: 44, height: 44), cornerRadius: 12).fill()
            draw("E", CGPoint(x: 38, y: 62), 26, .bold, .white)
            if signedIn {
                draw("Signed in", CGPoint(x: 24, y: 130), 30, .bold, ink)
                draw("Welcome back, \(emailText.isEmpty ? "friend" : emailText)", CGPoint(x: 24, y: 176), 16, .regular, gray)
                UIColor(red: 0.2, green: 0.7, blue: 0.4, alpha: 1).setFill()
                UIBezierPath(ovalIn: CGRect(x: 24, y: 230, width: 64, height: 64)).fill()
                draw("✓", CGPoint(x: 41, y: 238), 40, .bold, .white)
                return
            }
            draw("Sign in", CGPoint(x: 24, y: 124), 30, .bold, ink)
            draw("to continue to Example Cloud", CGPoint(x: 24, y: 168), 16, .regular, gray)
            func fieldBox(_ r: CGRect, label: String, value: String, placeholder: String, focused: Bool) {
                draw(label, CGPoint(x: r.minX, y: r.minY - 22), 13, .semibold, gray)
                let path = UIBezierPath(roundedRect: r, cornerRadius: 10)
                UIColor.white.setFill(); path.fill()
                (focused ? blue : UIColor(white: 0.82, alpha: 1)).setStroke()
                path.lineWidth = focused ? 2.5 : 1
                path.stroke()
                let font = UIFont.systemFont(ofSize: 18)
                let shown = value.isEmpty ? placeholder : value
                let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: value.isEmpty ? UIColor(white: 0.65, alpha: 1) : ink]
                let at = CGPoint(x: r.minX + 14, y: r.midY - font.lineHeight / 2)
                (shown as NSString).draw(at: at, withAttributes: attrs)
                if focused && caret {
                    let w = value.isEmpty ? 0 : (value as NSString).size(withAttributes: attrs).width
                    blue.setFill()
                    g.fill(CGRect(x: at.x + w + 1, y: r.midY - 11, width: 2, height: 22))
                }
            }
            fieldBox(Self.email, label: "Email", value: emailText + marked, placeholder: "you@example.com", focused: field == .email)
            fieldBox(Self.password, label: "Password", value: String(repeating: "•", count: passwordCount), placeholder: "Password",
                     focused: field == .password)
            blue.setFill()
            UIBezierPath(roundedRect: Self.button, cornerRadius: 10).fill()
            draw("Sign in", CGPoint(x: Self.button.midX - 30, y: Self.button.midY - 11), 18, .semibold, .white)
            draw("Forgot password?", CGPoint(x: 24, y: 482), 15, .medium, blue)
            draw("Example Cloud · Privacy · Terms", CGPoint(x: 24, y: 690), 12, .regular, gray)
        }
    }
}
