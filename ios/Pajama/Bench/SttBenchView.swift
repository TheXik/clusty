#if DEBUG
import Speech
import SwiftUI
import UIKit

/// Debug-only screen for the speech-to-text bench. Reached from Settings ("STT bench") or, with
/// the launch argument `-STTBench 1`, shown instead of the lock screen and started on launch.
/// It reads only the bundled test clips (or Documents/user-clips with `-STTBenchUserClips 1`) and
/// never touches the bridge, keys or terminals. It only transcribes, nothing it hears is run or sent.
struct SttBenchView: View {
    var autoRun = false
    @State private var status = "idle"
    @State private var running = false
    @State private var report: SttBenchReport?

    private var engines: [SttBenchEngine] {
        guard let list = UserDefaults.standard.string(forKey: "STTBenchEngines") else { return SttBenchEngine.allCases }
        let picked = list.split(separator: ",").compactMap { SttBenchEngine(rawValue: $0.trimmingCharacters(in: .whitespaces)) }
        return picked.isEmpty ? SttBenchEngine.allCases : picked
    }

    private var userClips: Bool { UserDefaults.standard.bool(forKey: "STTBenchUserClips") }
    private var clipsDir: URL? { userClips ? SttBenchRunner.userClips : SttBenchRunner.bundledClips }

    var body: some View {
        List {
            Section {
                LabeledContent("Status", value: status).font(Theme.mono(13))
                LabeledContent("Engines", value: engines.map(\.rawValue).joined(separator: ", ")).font(Theme.mono(11))
                LabeledContent("Clips", value: userClips ? "Documents/user-clips" : "bundled").font(Theme.mono(11))
                Button(running ? "Running…" : "Run bench") { start() }.disabled(running)
            } footer: {
                Text("Writes Documents/stt-bench-latest.json (user clips: stt-bench-user-latest.json). WhisperKit uses the verified model from Settings, Voice. Download it there first.")
            }
            .listRowBackground(Theme.surface)
            if let report {
                Section("Results") {
                    ForEach(report.engines, id: \.engine) { e in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(e.engine).font(Theme.mono(14, weight: .semibold))
                            Text("median \(Int(e.medianClipMs ?? 0)) ms, peak \(Int(e.peakFootprintMB)) MB, load \(String(format: "%.1f", e.firstLoadSeconds ?? 0)) s")
                                .font(Theme.mono(11)).foregroundStyle(Theme.dim)
                            let errors = e.results.filter { $0.error != nil }.count
                            if errors > 0 {
                                Text("\(errors) clip errors").font(.caption).foregroundStyle(.orange)
                            }
                            ForEach(e.notes, id: \.self) { Text($0).font(.caption2).foregroundStyle(Theme.dim) }
                        }
                    }
                }
                .listRowBackground(Theme.surface)
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.bg)
        .navigationTitle("STT bench")
        .task { if autoRun { start() } }
    }

    private func start() {
        guard !running, let clips = clipsDir else {
            if clipsDir == nil { status = "no bundled clips" }
            return
        }
        running = true
        UIApplication.shared.isIdleTimerDisabled = true
        var runner = SttBenchRunner(clipsDir: clips, engines: engines)
        runner.clipSet = userClips ? "user-clips" : "bundled"
        let device = UIDevice.current.model + " " + Self.machine()
        let system = UIDevice.current.systemVersion
        Task {
            // Apple's DictationTranscriber (sk-SK) returns empty text without speech permission.
            // Ask here, on screen, before any engine runs. The answer is recorded in the report.
            // A launch from the Mac can land while the iPhone is locked: wait (up to 10 min) until
            // Pajama is on screen so the prompt can show.
            if SFSpeechRecognizer.authorizationStatus() == .notDetermined {
                status = "unlock the iPhone and allow speech recognition"
                let deadline = ContinuousClock.now + .seconds(600)
                while UIApplication.shared.applicationState != .active, ContinuousClock.now < deadline {
                    try? await Task.sleep(for: .seconds(1))
                }
                _ = await SpeechAnalyzerTranscriber.speechAuthorized()
            }
            let r = await runner.run(device: device, systemVersion: system) { msg in
                Task { @MainActor in status = msg }
            }
            report = r
            running = false
            UIApplication.shared.isIdleTimerDisabled = false
        }
    }

    private static func machine() -> String {
        var info = utsname()
        uname(&info)
        return withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }
}
#endif
