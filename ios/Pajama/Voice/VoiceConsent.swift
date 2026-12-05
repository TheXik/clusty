import SwiftUI

/// Whether voice may go to OpenAI through the computer (the bridge's `stt`). Asked once, before the
/// first cloud use, and changeable in Settings, Voice. Until it is "allow", every clip (phone mic and
/// watch) is transcribed on this iPhone only.
enum VoiceConsent {
    static let key = "voice.cloudConsent"
    static let allow = "allow"
    static let local = "local"

    /// "" until the user answered the sheet once.
    static var choice: String { UserDefaults.standard.string(forKey: key) ?? "" }
    static var allowsCloud: Bool { choice == allow }
    static var undecided: Bool { choice != allow && choice != local }
}

/// The one-time question. Allow or On-device only, both stored in AppStorage.
struct VoiceConsentSheet: View {
    @AppStorage(VoiceConsent.key) private var choice = ""
    /// Called after either answer, so the caller can start listening.
    var done: () -> Void

    var body: some View {
        VStack(spacing: 18) {
            ClustyMascot(mood: .thinking, size: 96)
                .padding(.top, 20)
            Text("Before you talk")
                .font(.title2.weight(.semibold))
                .foregroundStyle(Theme.text)
            Text("Voice is sent to OpenAI through your computer to transcribe it.")
                .font(.body)
                .foregroundStyle(Theme.text)
                .multilineTextAlignment(.center)
            Text("On-device only keeps every recording on this iPhone. It can be slower and less accurate. You can change this later in Settings, Voice.")
                .font(.footnote)
                .foregroundStyle(Theme.dim)
                .multilineTextAlignment(.center)
            Spacer(minLength: 0)
            VStack(spacing: 10) {
                Button {
                    choice = VoiceConsent.allow
                    done()
                } label: {
                    Text("Allow").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.glassProminent)
                .tint(Theme.moon.opacity(0.9))
                .foregroundStyle(.black)
                Button {
                    choice = VoiceConsent.local
                    done()
                } label: {
                    Text("On-device only").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.glass)
            }
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 20)
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.bg)
        .interactiveDismissDisabled()
    }
}
