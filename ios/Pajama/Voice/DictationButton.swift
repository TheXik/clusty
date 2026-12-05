import SwiftUI
import UIKit

/// Mic button that dictates into a text binding with `LiveDictation`. Tap to listen, tap again to
/// stop. Words land after whatever was already typed. It never sends: the user still taps send.
/// Typing or sending while it listens stops it, so late words never refill a cleared field.
struct DictationButton: View {
    @Environment(AppModel.self) private var model
    @Binding var text: String
    var size: CGFloat = 34

    @State private var dictation = LiveDictation()
    /// The field's text when listening started. Dictated words go after it.
    @State private var base = ""
    /// The last value this button wrote, to tell its own writes from the user's.
    @State private var written: String?
    @State private var showFailure = false
    /// The one-time "Voice is sent to OpenAI" question, before the first cloud use.
    @State private var askConsent = false

    var body: some View {
        Button(action: toggle) {
            ZStack {
                Circle()
                    .fill(listening ? Color.red.opacity(0.85) : Color.white.opacity(0.08))
                if dictation.phase == .preparing || dictation.phase == .finishing {
                    ProgressView().controlSize(.small).tint(Theme.text)
                } else {
                    Image(systemName: listening ? "stop.fill" : "mic.fill")
                        .font(.system(size: listening ? 13 : 15, weight: .bold))
                        .foregroundStyle(listening ? .white : Theme.text)
                        .symbolEffect(.pulse, isActive: listening)
                }
            }
            .frame(width: size, height: size)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(listening ? "Stop dictation" : "Dictate")
        .onChange(of: dictation.transcript) { _, heard in
            guard dictation.isActive, !heard.isEmpty else { return }
            let joined = base.isEmpty || base.hasSuffix(" ") || base.hasSuffix("\n") ? base + heard : base + " " + heard
            written = joined
            text = joined
        }
        .onChange(of: text) { _, now in
            // The user typed or sent while listening: they took over, stop without touching the field.
            if dictation.isActive, now != written { dictation.cancel() }
        }
        .onChange(of: dictation.failure) { _, f in
            if f != nil { showFailure = true }
        }
        .onDisappear { dictation.cancel() }
        .sheet(isPresented: $askConsent) {
            VoiceConsentSheet {
                askConsent = false
                begin()
            }
        }
        .alert("Dictation", isPresented: $showFailure, presenting: dictation.failure) { f in
            if f.needsSettings {
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                }
            }
            Button("OK", role: .cancel) {}
        } message: { f in
            Text(f.message)
        }
    }

    private var listening: Bool { dictation.phase == .listening }

    private func begin() {
        guard dictation.phase == .idle else { return }
        base = text
        written = text
        Task { await dictation.start() }
    }

    private func toggle() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        switch dictation.phase {
        case .idle:
            if VoiceConsent.undecided && model.canCloudTranscribe {
                askConsent = true
            } else {
                begin()
            }
        case .listening:
            Task { await dictation.stop() }
        case .preparing:
            dictation.cancel()
        case .finishing:
            break
        }
    }
}
