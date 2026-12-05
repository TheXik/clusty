import SwiftUI

/// The machine's saved prompts (its prompts folder, the same files the desktop picker reads).
/// Loaded fresh every time it opens, so a prompt added on the Mac shows up right away.
struct PromptsSheet: View {
    var load: () async throws -> [SavedPrompt]
    var onPick: (SavedPrompt) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var prompts: [SavedPrompt]?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Group {
                if let error {
                    ContentUnavailableView("Could not load prompts", systemImage: "exclamationmark.triangle", description: Text(error))
                } else if let prompts, prompts.isEmpty {
                    ContentUnavailableView("No saved prompts", systemImage: "text.quote", description: Text("Add a .txt file to the prompts folder on your computer."))
                } else if let prompts {
                    List(prompts) { p in
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onPick(p)
                            dismiss()
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(p.label).font(.headline).foregroundStyle(Theme.text)
                                Text(p.text).font(Theme.mono(12)).foregroundStyle(.secondary).lineLimit(2)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                } else {
                    ProgressView()
                }
            }
            .navigationTitle("Prompts")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
            }
        }
        .task {
            do { prompts = try await load() } catch { self.error = error.localizedDescription }
        }
    }
}
