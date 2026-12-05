import CoreGraphics
import Foundation

/// Pure geometry and typing rules of the takeover screen, kept free of UIKit so ios/Tests/Protocol checks them.
nonisolated enum TakeoverGeometry {
    /// The rect an image of `image` size takes when fitted (aspect-correct, centered) into `bounds`.
    static func aspectFit(_ image: CGSize, in bounds: CGSize) -> CGRect {
        guard image.width > 0, image.height > 0, bounds.width > 0, bounds.height > 0 else { return .zero }
        let scale = min(bounds.width / image.width, bounds.height / image.height)
        let size = CGSize(width: image.width * scale, height: image.height * scale)
        return CGRect(x: (bounds.width - size.width) / 2, y: (bounds.height - size.height) / 2, width: size.width, height: size.height)
    }

    /// A point in the image view's own coordinates (zoom and pan already undone by UIKit) to 0...1 of the
    /// frame image. Nil outside the image, so a tap on the black border never clicks the page edge.
    static func normalized(_ p: CGPoint, in imageSize: CGSize) -> (nx: Double, ny: Double)? {
        guard imageSize.width > 0, imageSize.height > 0,
              p.x >= 0, p.y >= 0, p.x <= imageSize.width, p.y <= imageSize.height else { return nil }
        return (Double(p.x / imageSize.width), Double(p.y / imageSize.height))
    }

    /// Finger travel (points on the image view, already divided by the zoom) to a wheel delta in CSS
    /// pixels. Dragging up scrolls the page down (positive), like a touch screen.
    static func wheelDelta(fingerDy: CGFloat, imageHeight: CGFloat, deviceH: Double) -> Double {
        guard imageHeight > 0, deviceH > 0, fingerDy.isFinite else { return 0 }
        return -Double(fingerDy / imageHeight) * deviceH
    }
}

/// One thing the phone sends while a takeover runs. Text and scroll merge with their neighbours, so a
/// fast typist or a long swipe costs one round trip per burst instead of one per letter.
nonisolated enum TakeoverOp: Equatable, Sendable {
    case tap(nx: Double, ny: Double)
    case scroll(nx: Double, ny: Double, dy: Double)
    case text(String)
    case key(TakeoverKey)
    case compose(String, selStart: Int, selEnd: Int)
    case done(ok: Bool)

    /// `next` folded into `self`, or nil when they must stay two requests.
    func merged(with next: TakeoverOp) -> TakeoverOp? {
        switch (self, next) {
        case let (.text(a), .text(b)) where (a + b).unicodeScalars.count <= TakeoverWire.maxText:
            return .text(a + b)
        case let (.scroll(x, y, a), .scroll(_, _, b)):
            return .scroll(nx: x, ny: y, dy: max(-5000, min(5000, a + b)))
        case (.compose, .compose):
            return next // only the newest marked text matters
        default:
            return nil
        }
    }

    func request(id: String) -> ClientRequest {
        switch self {
        case let .tap(nx, ny): .takeoverTap(id: id, nx: nx, ny: ny)
        case let .scroll(nx, ny, dy): .takeoverScroll(id: id, nx: nx, ny: ny, dy: dy)
        case let .text(s): .takeoverText(id: id, s: s)
        case let .key(k): .takeoverKey(id: id, name: k)
        case let .compose(s, a, b): .takeoverCompose(id: id, s: s, selStart: a, selEnd: b)
        case let .done(ok): .takeoverDone(id: id, ok: ok)
        }
    }
}

nonisolated enum TakeoverTyping {
    /// What to send so the page field, which got `sent` so far, ends up with `now` as well: Backspaces for
    /// the characters that changed, then the new text. Characters, not UTF-16 units, because one
    /// Backspace in Chrome removes one character.
    static func diff(sent: String, now: String) -> [TakeoverOp] {
        let a = Array(sent), b = Array(now)
        var common = 0
        while common < a.count, common < b.count, a[common] == b[common] { common += 1 }
        var ops = Array(repeating: TakeoverOp.key(.backspace), count: a.count - common)
        let added = String(b[common...])
        ops += TakeoverWire.chunks(added).map { TakeoverOp.text($0) }
        return ops
    }

    /// The marked (IME) range of `text` as the bridge wants it: the marked string and the caret inside it,
    /// in UTF-16 offsets.
    static func compose(text: String, marked: Range<String.Index>, caretUTF16: Int?) -> TakeoverOp {
        let s = TakeoverWire.printable(String(text[marked]))
        let len = s.utf16.count
        let caret = max(0, min(len, caretUTF16 ?? len))
        return .compose(s, selStart: caret, selEnd: caret)
    }
}
