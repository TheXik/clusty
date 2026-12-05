import SwiftUI
import UIKit

/// Full screen while the phone drives one Chrome tab: the live frame (pinch to zoom), taps and swipes
/// back to the page, the real origin and the time left on top, a native text field when the page wants text.
struct TakeoverView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var phase
    let session: TakeoverSession

    var body: some View {
        VStack(spacing: 0) {
            topBar
            ZStack(alignment: .bottomLeading) {
                Color.black
                if let image = session.image {
                    TakeoverCanvas(image: image, deviceH: session.deviceH,
                                   onTap: { session.tap(nx: $0, ny: $1) },
                                   onScroll: { session.scroll(nx: $0, ny: $1, dy: $2) })
                        .accessibilityIdentifier("takeover-frame")
                } else if !session.isEnded {
                    connecting
                }
                if !session.isEnded { meter.padding(10) }
            }
            .clipped()
            if session.focus.wantsKeyboard && !session.isEnded {
                TakeoverTextField(kind: session.focus, generation: session.fieldGeneration,
                                  onOps: { session.type($0) }, onKey: { session.key($0) })
                    .frame(height: 44)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(Theme.surface)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        .overlay { if let reason = session.endReason { endCard(reason) } }
        .overlay(alignment: .bottom) {
            if let err = session.inputError {
                Text(err)
                    .font(.footnote.weight(.medium))
                    .padding(.horizontal, 14).padding(.vertical, 9)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.bottom, 70)
                    .task(id: err) {
                        try? await Task.sleep(for: .seconds(2.5))
                        session.inputError = nil
                    }
            }
        }
        .animation(.snappy, value: session.focus)
        .animation(.smooth, value: session.isEnded)
        .onChange(of: phase) { _, p in if p == .background { session.end(.disconnected) } }
    }

    // MARK: Top bar

    private var topBar: some View {
        VStack(spacing: 4) {
            HStack(spacing: 10) {
                Image(systemName: session.currentIsSecure ? "lock.fill" : "lock.open.fill")
                    .font(.headline)
                    .foregroundStyle(session.currentIsSecure ? ClaudeStatus.done.color : ClaudeStatus.waiting.color)
                    .accessibilityLabel(session.currentIsSecure ? "Secure page" : "Not encrypted, local page")
                VStack(alignment: .leading, spacing: 0) {
                    // The tab's CURRENT origin (takeover.origin), never only the offered one.
                    Text(session.currentHost)
                        .font(.system(size: 22, weight: .bold, design: .rounded))
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                        .minimumScaleFactor(0.55)
                        .truncationMode(.head)
                        .accessibilityIdentifier("takeover-origin")
                    Text("Chrome on \(session.machineName)")
                        .font(.caption)
                        .foregroundStyle(Theme.dim)
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                countdown
                Button {
                    session.finish(ok: true)
                } label: {
                    Text("Done").font(.headline).padding(.horizontal, 4)
                }
                .buttonStyle(.glassProminent)
                .tint(Theme.moon.opacity(0.9))
                .foregroundStyle(.black)
                .accessibilityIdentifier("takeover-done")
            }
            Text(session.originChanges > 0 && session.currentOrigin != session.offer.origin
                 ? "Now on \(session.currentOrigin). You control this tab."
                 : "You control this tab. Claude waits until you tap Done.")
                .font(.caption2)
                .foregroundStyle(Theme.dim)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 14).padding(.top, 6).padding(.bottom, 8)
        .background(Theme.surface)
        .overlay {
            // A flash on every origin change: the place you type into just moved.
            OriginFlash(trigger: session.originChanges).allowsHitTesting(false)
        }
    }

    private var countdown: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            let left = max(0, session.endsAt.timeIntervalSince(ctx.date))
            let s = Int(left.rounded(.up))
            Text(String(format: "%d:%02d", s / 60, s % 60))
                .font(Theme.mono(15, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(left <= 30 ? ClaudeStatus.waiting.color : Theme.text)
                .padding(.horizontal, 9).padding(.vertical, 5)
                .background(Theme.surfaceHi, in: .capsule)
                .accessibilityLabel("\(s / 60) minutes \(s % 60) seconds left")
                .accessibilityIdentifier("takeover-countdown")
        }
    }

    // MARK: Frame area

    private var connecting: some View {
        VStack(spacing: 14) {
            RoundedRectangle(cornerRadius: 14)
                .fill(Theme.surface)
                .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.hairline))
                .overlay {
                    VStack(spacing: 10) {
                        ProgressView().tint(Theme.moon)
                        Text("Connecting to Chrome").font(.subheadline.weight(.medium)).foregroundStyle(Theme.text)
                        Text(session.offer.host).font(Theme.mono(12)).foregroundStyle(Theme.dim)
                    }
                }
                .aspectRatio(0.62, contentMode: .fit)
                .padding(28)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("takeover-connecting")
    }

    /// Live state: fps of the frames and the round trip of the last input.
    private var meter: some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
            let stale = session.lastFrameAt.map { ctx.date.timeIntervalSince($0) > 2 } ?? true
            HStack(spacing: 6) {
                Circle().fill(stale ? ClaudeStatus.waiting.color : ClaudeStatus.done.color).frame(width: 6, height: 6)
                Text(meterText(stale: stale && session.image != nil))
                    .font(Theme.mono(10, weight: .medium))
                    .foregroundStyle(Theme.text.opacity(0.85))
            }
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(Theme.surfaceHi.opacity(0.92), in: .capsule)
            .overlay(Capsule().stroke(Theme.hairline))
            .accessibilityIdentifier("takeover-meter")
        }
        .allowsHitTesting(false)
    }

    private func meterText(stale: Bool) -> String {
        if session.image == nil { return "connecting" }
        if stale { return "no new frames" }
        var parts = ["\(session.fps) fps"]
        if let ms = session.latencyMs { parts.append("\(ms) ms") }
        return parts.joined(separator: " · ")
    }

    // MARK: End

    private func endCard(_ reason: TakeoverEndReason) -> some View {
        VStack(spacing: 14) {
            Image(systemName: reason == .done ? "checkmark.circle.fill" : "xmark.octagon.fill")
                .font(.system(size: 44))
                .foregroundStyle(reason == .done ? ClaudeStatus.done.color : ClaudeStatus.waiting.color)
            Text(reason.message)
                .font(.headline)
                .foregroundStyle(Theme.text)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("takeover-end-reason")
            Button("Close") { model.closeTakeover() }
                .buttonStyle(.glass)
        }
        .padding(28)
        .frame(maxWidth: 340)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.black.opacity(0.6))
        .task {
            try? await Task.sleep(for: .seconds(2.5))
            if !Task.isCancelled { model.closeTakeover() }
        }
    }
}

/// A short amber pulse over the top bar each time `trigger` changes.
private struct OriginFlash: View {
    let trigger: Int
    @State private var on = false

    var body: some View {
        Rectangle()
            .fill(ClaudeStatus.waiting.color.opacity(on ? 0.35 : 0))
            .onChange(of: trigger) { _, _ in
                withAnimation(.easeOut(duration: 0.15)) { on = true }
                withAnimation(.easeIn(duration: 0.9).delay(0.3)) { on = false }
            }
    }
}

// MARK: - Frame canvas (UIScrollView: pinch zoom, pan, exact tap mapping)

/// The frame, aspect-correct. One finger: tap to click, drag to scroll the page (when not zoomed in).
/// Two fingers: pinch to zoom, or drag together to scroll the page. Zoomed in, one finger pans the view.
struct TakeoverCanvas: UIViewRepresentable {
    let image: UIImage
    let deviceH: Double
    let onTap: (Double, Double) -> Void
    let onScroll: (Double, Double, Double) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> FrameScrollView {
        let v = FrameScrollView()
        v.coordinator = context.coordinator
        context.coordinator.attach(to: v)
        return v
    }

    func updateUIView(_ v: FrameScrollView, context: Context) {
        let c = context.coordinator
        c.onTap = onTap
        c.onScroll = onScroll
        c.deviceH = deviceH
        v.show(image)
    }

    final class FrameScrollView: UIScrollView, UIScrollViewDelegate {
        let imageView = UIImageView()
        weak var coordinator: Coordinator?
        private var imageSize: CGSize = .zero

        override init(frame: CGRect) {
            super.init(frame: frame)
            delegate = self
            minimumZoomScale = 1
            maximumZoomScale = 4
            bouncesZoom = true
            showsVerticalScrollIndicator = false
            showsHorizontalScrollIndicator = false
            contentInsetAdjustmentBehavior = .never
            backgroundColor = .black
            panGestureRecognizer.maximumNumberOfTouches = 1
            imageView.contentMode = .scaleToFill
            imageView.isUserInteractionEnabled = true
            imageView.isAccessibilityElement = true
            imageView.accessibilityTraits = .image
            imageView.accessibilityLabel = "Live view of the Chrome tab"
            imageView.accessibilityIdentifier = "takeover-image"
            addSubview(imageView)
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        /// Swaps the frame. A new page size refits the view, a frame of the same size keeps zoom and pan.
        func show(_ img: UIImage) {
            imageView.image = img
            if img.size != imageSize {
                imageSize = img.size
                setZoomScale(1, animated: false)
                setNeedsLayout()
            }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard zoomScale == 1 || imageView.frame.isEmpty else { center(); return }
            let fit = TakeoverGeometry.aspectFit(imageSize, in: bounds.size)
            imageView.frame = CGRect(origin: .zero, size: fit.size)
            contentSize = fit.size
            center()
        }

        private func center() {
            let w = imageView.frame.width, h = imageView.frame.height
            contentInset = UIEdgeInsets(top: max(0, (bounds.height - h) / 2), left: max(0, (bounds.width - w) / 2),
                                        bottom: 0, right: 0)
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }
        func scrollViewDidZoom(_ scrollView: UIScrollView) {
            center()
            coordinator?.zoomChanged(zoomScale)
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var onTap: ((Double, Double) -> Void)?
        var onScroll: ((Double, Double, Double) -> Void)?
        var deviceH: Double = 0
        private weak var view: FrameScrollView?
        private let onePan = UIPanGestureRecognizer()
        private let twoPan = UIPanGestureRecognizer()
        private var startPoint: (Double, Double) = (0.5, 0.5)
        private var lastY: CGFloat = 0
        private var zoomAtStart: CGFloat = 1

        func attach(to v: FrameScrollView) {
            view = v
            let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
            v.imageView.addGestureRecognizer(tap)
            onePan.addTarget(self, action: #selector(panned(_:)))
            onePan.maximumNumberOfTouches = 1
            onePan.delegate = self
            v.imageView.addGestureRecognizer(onePan)
            twoPan.addTarget(self, action: #selector(panned(_:)))
            twoPan.minimumNumberOfTouches = 2
            twoPan.maximumNumberOfTouches = 2
            twoPan.delegate = self
            v.addGestureRecognizer(twoPan)
        }

        func zoomChanged(_ z: CGFloat) {
            // Zoomed in, one finger moves the view, not the page.
            onePan.isEnabled = z <= 1.01
        }

        @objc private func tapped(_ g: UITapGestureRecognizer) {
            guard let iv = view?.imageView,
                  let p = TakeoverGeometry.normalized(g.location(in: iv), in: iv.bounds.size) else { return }
            onTap?(p.nx, p.ny)
        }

        @objc private func panned(_ g: UIPanGestureRecognizer) {
            guard let v = view else { return }
            let iv = v.imageView
            switch g.state {
            case .began:
                let p = TakeoverGeometry.normalized(g.location(in: iv), in: iv.bounds.size) ?? (0.5, 0.5)
                startPoint = (p.nx, p.ny)
                lastY = g.translation(in: iv).y
                zoomAtStart = v.zoomScale
            case .changed:
                let y = g.translation(in: iv).y
                defer { lastY = y }
                // Two fingers that pinch are zooming, not scrolling.
                if g === twoPan, abs(v.zoomScale - zoomAtStart) > 0.02 { return }
                let dy = TakeoverGeometry.wheelDelta(fingerDy: y - lastY, imageHeight: iv.bounds.height, deviceH: deviceH)
                if abs(dy) >= 1 { onScroll?(startPoint.0, startPoint.1, dy) }
            default: break
            }
        }

        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            g === twoPan && other is UIPinchGestureRecognizer
        }
    }
}

// MARK: - Native text field (diffs typing into takeover.text, .key and .compose)

/// The page's focused field, mirrored. It starts empty for every new focus. What it shows is only ever in
/// this view's memory, cleared when the field goes away.
struct TakeoverTextField: UIViewRepresentable {
    let kind: TakeoverFocusKind
    let generation: Int
    let onOps: ([TakeoverOp]) -> Void
    let onKey: (TakeoverKey) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> Field {
        let f = Field()
        let c = context.coordinator
        f.delegate = c
        f.addTarget(c, action: #selector(Coordinator.changed(_:)), for: .editingChanged)
        f.onEmptyBackspace = { [weak c] in c?.onKey?(.backspace) }
        f.borderStyle = .none
        f.backgroundColor = UIColor(Theme.surfaceHi)
        f.layer.cornerRadius = 12
        f.textColor = Theme.terminalFG
        f.font = .monospacedSystemFont(ofSize: 17, weight: .regular)
        f.autocorrectionType = .no
        f.autocapitalizationType = .none
        f.spellCheckingType = .no
        f.smartQuotesType = .no
        f.smartDashesType = .no
        f.smartInsertDeleteType = .no
        f.returnKeyType = .go
        f.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 12, height: 1))
        f.leftViewMode = .always
        f.accessibilityIdentifier = "takeover-field"
        f.inputAccessoryView = c.keyBar(width: 320)
        return f
    }

    func updateUIView(_ f: Field, context: Context) {
        let c = context.coordinator
        c.onOps = onOps
        c.onKey = onKey
        if c.kind != kind {
            c.kind = kind
            c.generation = -1 // a new kind always starts a fresh, focused field
            f.isSecureTextEntry = kind == .password
            switch kind {
            case .password: f.textContentType = .password; f.placeholder = "Password"; f.keyboardType = .default
            case .otp: f.textContentType = .oneTimeCode; f.placeholder = "Code"; f.keyboardType = .asciiCapable
            default: f.textContentType = .username; f.placeholder = "Type here"; f.keyboardType = .emailAddress
            }
            f.reloadInputViews()
        }
        // A new focus on the page brings the keyboard up once. Hiding it afterwards is the user's call.
        if c.generation != generation {
            c.generation = generation
            c.reset(f)
            f.focusSoon()
        }
    }

    static func dismantleUIView(_ f: Field, coordinator: Coordinator) {
        coordinator.reset(f)
        f.resignFirstResponder()
    }

    final class Field: UITextField {
        var onEmptyBackspace: (() -> Void)?
        /// Asked for the keyboard before it was on screen (the field slides in with its transition).
        private var wantsFocus = false

        func focusSoon() {
            wantsFocus = true
            if window != nil { DispatchQueue.main.async { [weak self] in self?.takeFocus() } }
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil && wantsFocus { DispatchQueue.main.async { [weak self] in self?.takeFocus() } }
        }

        private var tries = 0

        /// A cover or a sheet that is still animating can refuse the keyboard: a few retries, then the user taps.
        private func takeFocus() {
            guard wantsFocus, window != nil else { return }
            if isFirstResponder || becomeFirstResponder() { wantsFocus = false; tries = 0; return }
            tries += 1
            if tries < 12 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in self?.takeFocus() } }
        }

        /// Backspace in an empty field still deletes in the page (it may hold text from before).
        override func deleteBackward() {
            if (text ?? "").isEmpty && markedTextRange == nil { onEmptyBackspace?() }
            super.deleteBackward()
        }
    }

    final class Coordinator: NSObject, UITextFieldDelegate {
        var onOps: (([TakeoverOp]) -> Void)?
        var onKey: ((TakeoverKey) -> Void)?
        var kind: TakeoverFocusKind?
        var generation = -1
        /// What the page field got from this phone since the field was reset. Memory only.
        private var sent = ""
        private var composing = false

        func reset(_ f: UITextField) {
            f.text = ""
            sent = ""
            composing = false
        }

        @objc func changed(_ f: UITextField) {
            let full = f.text ?? ""
            if let marked = f.markedTextRange {
                let a = f.offset(from: f.beginningOfDocument, to: marked.start)
                let b = f.offset(from: f.beginningOfDocument, to: marked.end)
                let u = Array(full.utf16)
                guard a >= 0, b <= u.count, a <= b, let range = Range(NSRange(location: a, length: b - a), in: full) else { return }
                let confirmed = String(decoding: Array(u[0..<a]) + Array(u[b...]), as: UTF16.self)
                var ops = TakeoverTyping.diff(sent: sent, now: confirmed)
                sent = confirmed
                let caret = f.selectedTextRange.map { f.offset(from: marked.start, to: $0.start) }
                ops.append(TakeoverTyping.compose(text: full, marked: range, caretUTF16: caret))
                composing = true
                onOps?(ops)
            } else {
                var ops = TakeoverTyping.diff(sent: sent, now: full)
                // A composition that was cancelled (nothing committed) must be cleared on the page too.
                if composing && ops.isEmpty { ops = [.compose("", selStart: 0, selEnd: 0)] }
                composing = false
                sent = full
                if !ops.isEmpty { onOps?(ops) }
            }
        }

        /// The caret stays at the end, so the page field and this one never disagree about where text goes.
        func textFieldDidChangeSelection(_ f: UITextField) {
            guard f.markedTextRange == nil, let sel = f.selectedTextRange, sel.start != f.endOfDocument || !sel.isEmpty else { return }
            f.selectedTextRange = f.textRange(from: f.endOfDocument, to: f.endOfDocument)
        }

        func textFieldShouldReturn(_ f: UITextField) -> Bool {
            onKey?(.enter)
            return false
        }

        func keyBar(width: CGFloat) -> UIToolbar {
            let bar = UIToolbar(frame: CGRect(x: 0, y: 0, width: width, height: 44))
            func item(_ symbol: String, _ label: String, _ key: TakeoverKey) -> UIBarButtonItem {
                let i = UIBarButtonItem(image: UIImage(systemName: symbol), primaryAction: UIAction { [weak self] _ in self?.onKey?(key) })
                i.accessibilityLabel = label
                return i
            }
            let flex = UIBarButtonItem(systemItem: .flexibleSpace)
            bar.items = [
                item("arrow.right.to.line", "Tab", .tab), flex,
                item("arrow.left", "Left", .arrowLeft), item("arrow.up", "Up", .arrowUp),
                item("arrow.down", "Down", .arrowDown), item("arrow.right", "Right", .arrowRight), flex,
                item("escape", "Escape", .escape), item("return", "Enter", .enter),
            ]
            return bar
        }
    }
}
