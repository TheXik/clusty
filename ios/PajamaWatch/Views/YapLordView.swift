import SwiftUI
import WatchKit

enum YapCopy {
    static func title(_ s: YapState) -> String {
        switch s {
        case .idle: "Hold to yap"
        case .listening: "I'm all ears"
        case .sending: "Beaming it over"
        case .thinking: "Cooking…"
        case .acting: "Bossing terminals around"
        }
    }

    static func hint(_ s: YapState, toggled: Bool) -> String {
        switch s {
        case .idle: "or tap once to keep talking"
        case .listening: toggled ? "Tap to send" : "Let go to send"
        case .sending: "Your iPhone is transcribing"
        case .thinking: "Assistant is thinking"
        case .acting: "Hands on the keyboards"
        }
    }
}

/// Yap Lord: one huge push-to-talk button. Hold to talk and let go to send, or tap once to start
/// and tap again to send. The phone transcribes, the agent answers, the watch speaks the reply.
struct YapLordView: View {
    @Environment(WatchStore.self) private var store
    let autoStart: Bool

    /// Press state machine. Hold vs tap is decided on release, and only once the mic runs.
    private enum Phase: Equatable {
        case idle
        /// Mic starting. `releasedAfter` is set if the finger lifted before it was ready,
        /// `tappedAgain` if a second tap came in meanwhile (stop as soon as it runs).
        case starting(pressedAt: Date, releasedAfter: TimeInterval?, tappedAgain: Bool)
        /// Recording while the finger is down.
        case holding(pressedAt: Date)
        /// Recording hands-free after a tap. The next tap sends.
        case toggled
        /// Finger down on the tap that will send.
        case toggledPressed
    }

    @State private var phase: Phase = .idle
    /// True while a finger is on the orb. Resets by itself when the system cancels the touch.
    @GestureState private var fingerDown = false
    /// Set by `onEnded`, so a reset of `fingerDown` without it means "cancelled", not "released".
    @State private var endedAt: Date?
    @State private var didAutoStart = false
    @State private var localError: String?
    @State private var draft = ""

    /// A press shorter than this is a tap (toggle mode), longer is hold-to-talk.
    private let tapThreshold: TimeInterval = 0.35

    private var toggled: Bool { phase == .toggled || phase == .toggledPressed }

    var body: some View {
        let state = store.yap
        ScrollView {
            VStack(spacing: 6) {
                bigButton(state)
                    .padding(.top, 2)
                Text(YapCopy.title(state))
                    .font(.system(size: 16, weight: .bold, design: .rounded))
                    .foregroundStyle(WatchTheme.moon)
                    .contentTransition(.numericText())
                Text(localError ?? store.yapDetail ?? YapCopy.hint(state, toggled: toggled))
                    .font(.system(size: 11))
                    .foregroundStyle(localError == nil ? WatchTheme.dim : WatchTheme.deny)
                    .multilineTextAlignment(.center)
                    .lineLimit(3)

                if store.heldClip != nil {
                    HStack(spacing: 6) {
                        Button("Discard", role: .destructive) { store.discardHeldClip() }
                        Button("Send") { store.sendHeldClip() }
                            .tint(WatchTheme.approve)
                    }
                    .font(.system(size: 14, weight: .bold))
                }

                if !store.transcript.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(store.transcript.suffix(4)) { line in
                            // Centered and capped at two lines, so nothing runs past the round edge.
                            Text(line.text)
                                .font(.system(size: 12))
                                .foregroundStyle(line.who == .me ? WatchTheme.dim : WatchTheme.text)
                                .multilineTextAlignment(.center)
                                .lineLimit(2)
                                .minimumScaleFactor(0.8)
                                .frame(maxWidth: .infinity, alignment: .center)
                        }
                    }
                    .padding(.top, 6)
                    .padding(.horizontal, 8)
                }

                // Goes to Yap Lord as `say`, never straight into a terminal.
                TextField("Type or dictate", text: $draft)
                    .onSubmit {
                        store.say(draft)
                        draft = ""
                    }
                    .padding(.top, 4)
            }
            .animation(.snappy, value: state)
        }
        .navigationTitle(store.machine?.name ?? "Assistant")
        .onAppear {
            store.recorder.onAutoStop = { url in store.holdClip(url) }
            // A clip already running (this screen was replaced) stays stoppable with a tap.
            if phase == .idle, store.recorder.isRecording { phase = .toggled }
            // Once per screen, so closing the approval card never restarts the mic.
            if autoStart, !didAutoStart {
                didAutoStart = true
                begin(pressedAt: Date(), releasedAfter: 0)
            }
        }
        // Any stop from outside (60 s cap, leaving the screen) resets the press state.
        .onChange(of: store.recorder.isRecording) { _, recording in
            if !recording, phase != .idle, !isStarting { phase = .idle }
        }
    }

    private var isStarting: Bool {
        if case .starting = phase { return true }
        return false
    }

    // MARK: Button

    private func bigButton(_ state: YapState) -> some View {
        YapOrb(state: state, level: store.recorder.level)
            .frame(width: 118, height: 118)
            .contentShape(.circle)
            // Touch down and up from a zero-distance drag. `fingerDown` also resets when the system
            // cancels the touch, and only a real lift calls `onEnded`.
            .gesture(
                DragGesture(minimumDistance: 0)
                    .updating($fingerDown) { _, down, _ in down = true }
                    .onEnded { _ in endedAt = Date() }
            )
            .onChange(of: fingerDown) { _, down in
                if down {
                    endedAt = nil
                    pressDown()
                } else {
                    // `onEnded` and the state reset land in the same update, order not guaranteed.
                    Task {
                        try? await Task.sleep(for: .milliseconds(30))
                        let lifted = endedAt.map { Date().timeIntervalSince($0) < 1 } ?? false
                        pressUp(cancelled: !lifted)
                    }
                }
            }
            .accessibilityLabel(store.recorder.isRecording ? "Stop and send" : "Talk to the assistant")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { accessibilityTap() }
    }

    private func pressDown() {
        switch phase {
        case .idle:
            if store.speaker.isSpeaking { store.speaker.stop() }
            if store.recorder.isRecording {
                // Mic already on (screen was replaced): this tap will send.
                phase = .toggledPressed
            } else {
                begin(pressedAt: Date(), releasedAfter: nil)
            }
        case .starting(let p, let released?, _):
            phase = .starting(pressedAt: p, releasedAfter: released, tappedAgain: true)
        case .toggled:
            phase = .toggledPressed
        default:
            break
        }
    }

    /// `cancelled`: the system took the touch (scroll, sheet). Never sends, at worst the mic stays
    /// on hands-free so the next tap sends.
    private func pressUp(cancelled: Bool) {
        let now = Date()
        switch phase {
        case .starting(let p, nil, let again):
            phase = .starting(pressedAt: p, releasedAfter: cancelled ? 0 : now.timeIntervalSince(p), tappedAgain: again)
        case .holding(let p):
            if cancelled || now.timeIntervalSince(p) < tapThreshold {
                phase = .toggled
            } else {
                stopAndSend()
            }
        case .toggledPressed:
            if cancelled { phase = .toggled } else { stopAndSend() }
        default:
            break
        }
    }

    private func accessibilityTap() {
        if store.recorder.isRecording { stopAndSend() } else if phase == .idle { begin(pressedAt: Date(), releasedAfter: 0) }
    }

    /// Starts the mic, then decides the mode from what the finger did meanwhile.
    private func begin(pressedAt: Date, releasedAfter: TimeInterval?) {
        guard phase == .idle, !store.recorder.isRecording, !store.recorder.isStarting else { return }
        localError = nil
        phase = .starting(pressedAt: pressedAt, releasedAfter: releasedAfter, tappedAgain: false)
        store.setListening(true)
        Task {
            do {
                try await store.recorder.start()
            } catch is CancellationError {
                phase = .idle
                store.setListening(false)
                return
            } catch {
                phase = .idle
                store.setListening(false)
                localError = error.localizedDescription
                WKInterfaceDevice.current().play(.failure)
                return
            }
            WKInterfaceDevice.current().play(.start)
            switch phase {
            case .starting(_, _, true):
                // Tapped twice before the mic was ready: nothing worth sending.
                store.recorder.cancel()
                store.setListening(false)
                phase = .idle
                localError = "Too short, hold a bit longer"
            case .starting(let p, nil, _):
                phase = .holding(pressedAt: p)
            case .starting(_, let held?, _) where held < tapThreshold:
                phase = .toggled
            case .starting:
                // A long press that ended before the mic was ready: nothing was recorded.
                store.recorder.cancel()
                store.setListening(false)
                phase = .idle
                localError = "Keep holding until you feel the tap"
            default:
                // Left the screen while starting.
                store.recorder.cancel()
                store.setListening(false)
            }
        }
    }

    private func stopAndSend() {
        phase = .idle
        guard store.recorder.isRecording || store.recorder.isStarting else {
            store.setListening(false)
            return
        }
        let url = store.recorder.stop()
        WKInterfaceDevice.current().play(.stop)
        store.setListening(false)
        if let url {
            store.sendClip(url)
        } else {
            localError = "Too short, hold a bit longer"
        }
    }
}

/// The orb: a sleepy moon when idle, sound rings when listening, orbiting stars while thinking,
/// a busy spinning ring while acting.
struct YapOrb: View {
    let state: YapState
    let level: Double

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: state == .idle)) { ctx in
            let t = ctx.date.timeIntervalSinceReferenceDate
            ZStack {
                switch state {
                case .listening:
                    ForEach(0..<3, id: \.self) { i in
                        let phase = (t * 0.9 + Double(i) / 3).truncatingRemainder(dividingBy: 1)
                        Circle()
                            .stroke(WatchTheme.moon.opacity(0.55 * (1 - phase)), lineWidth: 3)
                            .scaleEffect(0.7 + phase * (0.45 + level * 0.5))
                    }
                case .sending, .thinking:
                    ForEach(0..<5, id: \.self) { i in
                        let a = t * (state == .sending ? 3.2 : 1.8) + Double(i) * .pi * 2 / 5
                        Image(systemName: "star.fill")
                            .font(.system(size: 8 + CGFloat(i % 2) * 3))
                            .foregroundStyle(WatchTheme.moon.opacity(0.85))
                            .offset(x: cos(a) * 54, y: sin(a) * 54)
                    }
                case .acting:
                    Circle()
                        .trim(from: 0, to: 0.7)
                        .stroke(WatchTheme.moon, style: StrokeStyle(lineWidth: 4, lineCap: .round))
                        .rotationEffect(.radians(t * 5))
                        .padding(2)
                case .idle:
                    EmptyView()
                }

                Circle()
                    .fill(state == .listening ? WatchTheme.moon : WatchTheme.moon.opacity(0.2))
                    .scaleEffect(state == .listening ? 0.74 + level * 0.12 : (state == .idle ? 0.82 : 0.7))
                    .shadow(color: WatchTheme.moon.opacity(state == .idle ? 0.15 : 0.5), radius: 10)

                face(t: t)
            }
        }
    }

    @ViewBuilder private func face(t: TimeInterval) -> some View {
        switch state {
        case .idle:
            VStack(spacing: 0) {
                Image(systemName: "mic.fill").font(.system(size: 34, weight: .semibold))
                Image("YapLordCrown")
                    .renderingMode(.template)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 18, height: 18)
                    .opacity(0.85)
                    .accessibilityHidden(true)
            }
            .foregroundStyle(WatchTheme.moon)
        case .listening:
            Image(systemName: "waveform")
                .font(.system(size: 36, weight: .bold))
                .foregroundStyle(.black)
                .symbolEffect(.variableColor.iterative)
        case .sending:
            Image(systemName: "paperplane.fill").font(.system(size: 30, weight: .bold)).foregroundStyle(WatchTheme.moon)
                .offset(y: sin(t * 8) * 2)
        case .thinking:
            Image(systemName: "brain.head.profile").font(.system(size: 34, weight: .semibold)).foregroundStyle(WatchTheme.moon)
                .scaleEffect(1 + sin(t * 4) * 0.05)
        case .acting:
            Image(systemName: "bolt.fill").font(.system(size: 34, weight: .bold)).foregroundStyle(WatchTheme.moon)
                .rotationEffect(.degrees(sin(t * 10) * 8))
        }
    }
}
