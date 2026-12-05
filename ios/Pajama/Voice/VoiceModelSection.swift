import SwiftUI

/// Settings section for the on-device speech model: its state, Download and Delete.
struct VoiceModelSection: View {
    @State private var store = WhisperModelStore.shared
    @State private var confirmDelete = false
    @AppStorage(VoiceConsent.key) private var consent = ""

    var body: some View {
        Section {
            Toggle("Transcribe with OpenAI", isOn: Binding(
                get: { consent == VoiceConsent.allow },
                set: { consent = $0 ? VoiceConsent.allow : VoiceConsent.local }
            ))
            .tint(Theme.moon)
            HStack(spacing: 12) {
                Image(systemName: icon).foregroundStyle(tint).frame(width: 22)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Whisper speech model").font(Theme.mono(14, weight: .semibold))
                    Text(label).font(.caption).foregroundStyle(Theme.dim)
                }
                Spacer()
                if busy { ProgressView().controlSize(.small) }
            }
            if let fraction {
                ProgressView(value: fraction).tint(Theme.moon)
            }
            if canDownload {
                Button("Download (\(WhisperModelStore.gb(WhisperManifest.totalBytes)), Wi-Fi only)") { store.startDownload() }
            }
            if canDelete {
                Button("Delete model", role: .destructive) { confirmDelete = true }
            }
        } header: {
            Text("Voice")
        } footer: {
            Text("With OpenAI on, voice from the mic and your watch is sent to OpenAI through your computer to transcribe it (the computer keeps the key in ~/.pajama/keys/openai). Off, or with no computer online, this model transcribes on this iPhone. Until it is ready, Apple's speech engine is used. It downloads only on Wi-Fi, from a fixed version checked file by file.")
        }
        .listRowBackground(Theme.surface)
        .confirmationDialog("Delete the speech model?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { store.delete() }
        } message: {
            Text("Voice keeps working with Apple's engine. You can download the model again here.")
        }
    }

    private var label: String {
        switch store.state {
        case .notDownloaded: "Not downloaded"
        case let .downloading(f): "Downloading \(Int(f * 100))%"
        case let .waitingForWiFi(f): "Waiting for Wi-Fi, \(Int(f * 100))% done"
        case .verifying: "Checking files"
        case .compiling: "Preparing for the Neural Engine, about 3 minutes"
        case .ready: "Ready"
        case let .failed(message): message
        }
    }

    private var fraction: Double? {
        switch store.state {
        case let .downloading(f), let .waitingForWiFi(f): f
        default: nil
        }
    }

    private var busy: Bool {
        switch store.state {
        case .downloading, .verifying, .compiling: true
        default: false
        }
    }

    private var canDownload: Bool {
        switch store.state {
        case .notDownloaded, .failed: true
        default: false
        }
    }

    private var canDelete: Bool {
        switch store.state {
        case .notDownloaded, .verifying: false
        default: true
        }
    }

    private var icon: String {
        switch store.state {
        case .ready: "checkmark.circle.fill"
        case .failed: "exclamationmark.triangle.fill"
        case .notDownloaded: "arrow.down.circle"
        default: "waveform"
        }
    }

    private var tint: Color {
        switch store.state {
        case .ready: .green
        case .failed: .orange
        default: Theme.moon
        }
    }
}
