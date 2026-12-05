import SwiftUI
import UIKit

/// Yap Lord: one persistent thread with the agent on the Mac. Talk or type, it plans, hands tasks to
/// terminals (hand-off cards) and reports back. Approvals still arrive as the usual ApprovalSheet.
/// Everything the model or a terminal wrote is shown verbatim (no Markdown, no links).
struct YapLordScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var phase
    @State private var voice = YapVoice()
    @State private var draft = ""
    @State private var sending = false
    @State private var confirmReset = false
    @State private var showFailure = false
    @State private var anchor: Int?
    @AppStorage("yap.speakReplies") private var speakReplies = true
    /// "openai": the Mac's OpenAI voice when it has a key (ROUND8 D). "apple": always the phone's voice.
    @AppStorage("yap.voice") private var voiceChoice = "openai"
    @FocusState private var typing: Bool
    /// The one-time "Voice is sent to OpenAI" question, before the first cloud use.
    @State private var askVoiceConsent = false

    var body: some View {
        thread
            .background(NightBackground())
            .navigationTitle("Assistant")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
            .safeAreaInset(edge: .bottom, spacing: 0) { composer }
            .sheet(isPresented: $askVoiceConsent) {
                VoiceConsentSheet {
                    askVoiceConsent = false
                    typing = false
                    voice.startTalking()
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                // ROUND5: what every Claude needs or does, on top. Tap opens the Briefing tab.
                BriefingCard().padding(.horizontal, 14).padding(.top, 6).padding(.bottom, 4)
            }
            .confirmationDialog("Start a new thread?", isPresented: $confirmReset, titleVisibility: .visible) {
                Button("New thread", role: .destructive) {
                    voice.shutDown()
                    Task { await model.yapReset() }
                }
            } message: {
                Text("The assistant starts fresh and forgets this conversation. The old thread is archived on your computer.")
            }
            .alert("Talk", isPresented: $showFailure, presenting: voice.failure) { f in
                if f.needsSettings {
                    Button("Open Settings") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                    }
                }
                Button("OK", role: .cancel) {}
            } message: { f in
                Text(f.message)
            }
            .onAppear {
                // Hands-free: the bridge's gate never counts "phone-talk" as dictation (Y1).
                voice.onUtterance = { text in Task { _ = await model.yapSay(text, source: "phone-talk") } }
                // Any approval still listed, even one past its local expiry, keeps the mic off until the
                // bridge resolves or cancels it (the sheet and the pause always agree).
                voice.isPaused = { !model.approvals.isEmpty }
                model.onAgentSpeech = { text, tts in if speakReplies { voice.say(text, tts: tts) } }
                model.onTtsFrame = { f in voice.speaker.receive(f) }
                voice.speaker.onStop = { model.yapVoiceStop() }
                model.yapWantsVoice = speakReplies && voiceChoice == "openai"
                model.yapOpened()
                Task { await model.loadBrains() }
            }
            .onDisappear {
                voice.shutDown()
                model.yapClosed()
            }
            .onChange(of: phase) { _, p in
                // The app closes its socket in the background, so stop listening too. Inactive (Face ID
                // for an approval, Control Center) keeps talk mode.
                if p == .background { voice.shutDown() }
            }
            .onChange(of: voice.failure) { _, f in if f != nil { showFailure = true } }
            .onChange(of: speakReplies) { _, on in
                if !on { voice.speaker.stop() }
                model.yapWantsVoice = on && voiceChoice == "openai"
            }
            .onChange(of: voiceChoice) { _, v in model.yapWantsVoice = speakReplies && v == "openai" }
            .task {
                // The agent keeps screen summaries warm for 15 min after a ping. Renew while open.
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(600))
                    model.yapMarkActive()
                }
            }
    }

    // MARK: Thread

    @ViewBuilder
    private var thread: some View {
        let items = model.yap.items.filter(\.isShown)
        if !model.yap.loaded {
            VStack(spacing: 14) {
                ClustyMascot(mood: model.yapError == nil ? .thinking : .angry, size: 92)
                if let err = model.yapError {
                    Text("The thread did not load.").font(.headline).foregroundStyle(Theme.text)
                    Text(err).font(.footnote).foregroundStyle(Theme.dim).multilineTextAlignment(.center).padding(.horizontal, 40)
                    Button("Try again") { Task { await model.yapLoadLatest() } }.buttonStyle(.glass)
                } else if !model.connection.isOnline {
                    Text(model.connection.label).font(Theme.mono(14)).foregroundStyle(Theme.dim)
                } else {
                    ProgressView().tint(Theme.dim)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if items.isEmpty {
            VStack(spacing: 14) {
                ClustyMascot(mood: .happy, size: 104)
                Text("Tell the assistant what you want done.").font(.title3.weight(.semibold)).foregroundStyle(Theme.text)
                Text("It plans, hands each task to a terminal and reports back here. You approve anything it types.")
                    .font(.subheadline).foregroundStyle(Theme.dim).multilineTextAlignment(.center)
            }
            .padding(32)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if model.yap.more { olderRow }
                    ForEach(items) { item in
                        ThreadRow(item: item).id(item.seq)
                    }
                }
                .scrollTargetLayout()
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
            }
            // Tracking the visible item keeps the reading position when an older page lands above it.
            .scrollPosition(id: $anchor, anchor: .top)
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
        }
    }

    /// Scrolling up to it loads the page before the oldest item.
    private var olderRow: some View {
        HStack {
            Spacer()
            if model.yapLoadingOlder {
                ProgressView().controlSize(.small).tint(Theme.dim)
            } else {
                Button("Load earlier messages") { Task { await model.yapLoadOlder() } }
                    .font(.footnote.weight(.medium))
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.dim)
            }
            Spacer()
        }
        .padding(.vertical, 6)
        .onAppear { Task { await model.yapLoadOlder() } }
    }

    // MARK: Composer

    private var composer: some View {
        VStack(spacing: 8) {
            if !model.connection.isOnline && model.yap.loaded {
                Label("Offline. Showing the thread as last loaded.", systemImage: "moon.zzz.fill")
                    .font(.caption).foregroundStyle(.orange)
            }
            if voice.talking || voice.speaker.isSpeaking {
                VoiceCaption(talking: voice.talking, speaking: voice.speaker.isSpeaking,
                             phase: voice.dictation.phase, heard: voice.heard) {
                    voice.speaker.stop()
                }
                if voice.talking && !model.approvals.isEmpty {
                    Label("Microphone off while an approval is open.", systemImage: "mic.slash")
                        .font(.caption).foregroundStyle(Theme.dim)
                }
            } else if let why = voice.endedBecause {
                Label(why, systemImage: "mic.slash").font(.caption).foregroundStyle(Theme.dim)
            }
            HStack(alignment: .bottom, spacing: 10) {
                TextField("Message the assistant", text: $draft, axis: .vertical)
                    .lineLimit(1...5)
                    .focused($typing)
                    .font(.body)
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .background(Theme.surface, in: .rect(cornerRadius: 20))
                    .overlay(RoundedRectangle(cornerRadius: 20).stroke(Theme.hairline))
                    .submitLabel(.send)
                    .onSubmit(sendDraft)
                if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Button(action: sendDraft) {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(.black)
                            .frame(width: 44, height: 44)
                            .background(Theme.moon, in: .circle)
                    }
                    .buttonStyle(.plain)
                    .disabled(sending || !model.connection.isOnline)
                    .accessibilityLabel("Send")
                } else {
                    TalkButton(talking: voice.talking, busy: voice.dictation.phase == .preparing) {
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        if voice.talking { voice.stopTalking() } else if VoiceConsent.undecided && model.canCloudTranscribe {
                            askVoiceConsent = true
                        } else {
                            typing = false
                            voice.startTalking()
                        }
                    }
                    .disabled(!model.connection.isOnline && !voice.talking)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background(.ultraThinMaterial)
    }

    /// Which voice speaks right now: "Voice: OpenAI marin" or "Voice: Apple · Ava (Premium)".
    private var voiceLine: String {
        if model.yapBridgeVoice { return "Voice: OpenAI marin" }
        return "Voice: Apple · \(ReplySpeaker.voiceLabel)"
    }

    /// OpenAI picked but this Mac has no key: why the Apple voice speaks. A row of its own, since a menu
    /// cuts a long picker title at two lines.
    private var noBridgeVoice: Bool {
        voiceChoice == "openai" && !model.yapBridgeVoice && model.connection.isOnline && !model.features.contains(BridgeFeature.voice)
    }

    private func sendDraft() {
        let text = draft
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !sending else { return }
        sending = true
        Task {
            if await model.yapSay(text) { draft = "" }
            sending = false
        }
    }

    // MARK: Toolbar

    /// "Yap Lord", or with several machines a picker for whose thread is on screen.
    @ViewBuilder
    private var title: some View {
        if model.hasSeveralMachines {
            Menu {
                ForEach(model.links) { l in
                    Button {
                        voice.shutDown()
                        model.yapSwitch(to: l)
                    } label: {
                        Label(model.label(for: l), systemImage: l === model.current ? "checkmark" : "desktopcomputer")
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text("Assistant · \(model.machineName)").font(.headline)
                    Image(systemName: "chevron.down").font(.caption2.weight(.bold))
                }
                .foregroundStyle(Theme.text)
            }
        } else {
            Text("Assistant").font(.headline).foregroundStyle(Theme.text)
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        // One Yap Lord thread per machine: the picker chooses whose thread is on screen.
        ToolbarItem(placement: .principal) {
            VStack(spacing: 1) {
                title
                BrainMenu()
            }
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        }
        ToolbarItem(placement: .topBarTrailing) {
            if let s = model.agentStatus, s.state != "idle" {
                AgentStateChip(state: s.state)
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                Toggle(isOn: $speakReplies) { Label("Speak replies", systemImage: "speaker.wave.2") }
                Picker(selection: $voiceChoice) {
                    Text("OpenAI marin").tag("openai")
                    Text("Apple").tag("apple")
                } label: {
                    Label(voiceLine, systemImage: "waveform")
                }
                .pickerStyle(.menu)
                .disabled(!speakReplies)
                if speakReplies && noBridgeVoice {
                    Text("No OpenAI key on \(model.machineName)")
                }
                Divider()
                Button(role: .destructive) { confirmReset = true } label: {
                    Label("New thread", systemImage: "square.and.pencil")
                }
                .disabled(!model.connection.isOnline)
            } label: {
                Image(systemName: "ellipsis")
            }
            .accessibilityLabel("Assistant options")
        }
    }
}

// MARK: - Rows

private extension ThreadItem {
    /// Unknown kinds from a newer bridge are skipped, not shown raw.
    var isShown: Bool {
        switch kind {
        case .user, .agent, .note: !(text ?? "").isEmpty
        case .handoff: true
        case .other: false
        }
    }

    var date: Date { Date(timeIntervalSince1970: at / 1000) }
}

private struct ThreadRow: View {
    let item: ThreadItem

    var body: some View {
        switch item.kind {
        case .user: UserBubble(item: item)
        case .agent: AgentBubble(text: item.text ?? "")
        case .handoff: HandoffCard(item: item)
        case .note: NoteRow(text: item.text ?? "")
        case .other: EmptyView()
        }
    }
}

private struct UserBubble: View {
    let item: ThreadItem
    var body: some View {
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 4) {
                Text(verbatim: HiddenChars.reveal(item.text ?? "", allowNewlines: true))
                    .font(.body)
                    .foregroundStyle(.black)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .background(Theme.moon.opacity(0.92), in: .rect(cornerRadius: 18))
                    .textSelection(.enabled)
                if item.source == "watch" {
                    Label("from your watch", systemImage: "applewatch")
                        .font(.caption2).foregroundStyle(Theme.dim)
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("You said: \(item.text ?? "")")
    }
}

private struct AgentBubble: View {
    let text: String
    var body: some View {
        HStack {
            // Model text can be steered by terminal output: hidden and bidi scalars show as <U+XXXX>,
            // so text copied from here is exactly what was on screen.
            Text(verbatim: HiddenChars.reveal(text, allowNewlines: true))
                .font(.body)
                .foregroundStyle(Theme.text)
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(Theme.surface, in: .rect(cornerRadius: 18))
                .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.hairline))
                .textSelection(.enabled)
            Spacer(minLength: 48)
        }
        .accessibilityLabel("Assistant: \(text)")
    }
}

private struct NoteRow: View {
    let text: String
    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "info.circle")
            Text(verbatim: HiddenChars.reveal(text))
        }
        .font(.caption)
        .foregroundStyle(Theme.dim)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
    }
}

/// A task Yap Lord handed to a terminal. Tap opens that terminal.
private struct HandoffCard: View {
    @Environment(AppModel.self) private var model
    @Environment(AppNav.self) private var nav
    let item: ThreadItem

    var body: some View {
        // The session the lieutenant watches is authoritative (a tab can move or be renumbered), on the
        // machine whose thread this is (the screen shows the selected machine's thread and tree).
        let tab = item.sessionId.flatMap { sid in model.tree.tabs.first { $0.sessions.contains { $0.id == sid } } }
            ?? item.tabId.flatMap { model.tab($0) }
        let card = VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "arrow.turn.down.right").font(.caption.weight(.bold)).foregroundStyle(Theme.dim)
                Text("Hand-off").font(Theme.mono(11, weight: .semibold)).foregroundStyle(Theme.dim)
                Spacer()
                HandoffChip(status: item.handoffStatus, raw: item.status)
            }
            // Labels are sanitized by the agent. Anything hidden that still arrives is shown as <U+XXXX>.
            Text(verbatim: HiddenChars.reveal(item.task.flatMap { $0.isEmpty ? nil : $0 } ?? "Task"))
                .font(.headline)
                .foregroundStyle(Theme.text)
                .lineLimit(3)
            HStack(spacing: 6) {
                Image(systemName: "terminal").font(.caption)
                Text(verbatim: tab.map { HiddenChars.reveal($0.title) } ?? "Terminal closed")
                    .font(Theme.mono(12))
                    .lineLimit(1)
                Spacer()
                if let u = item.updatedAt {
                    Text(Date(timeIntervalSince1970: u / 1000), style: .relative)
                        .font(.caption2).monospacedDigit()
                }
                if tab != nil {
                    Image(systemName: "chevron.right").font(.caption2.weight(.bold))
                }
            }
            .foregroundStyle(Theme.dim)
            if let summary = item.summary, !summary.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    // The summary is read from the terminal screen: untrusted, labeled as such.
                    Label("from terminal", systemImage: "eye")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.dim)
                    Text(verbatim: HiddenChars.reveal(summary))
                        .font(.subheadline)
                        .foregroundStyle(Theme.text.opacity(0.85))
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(Theme.terminalBG), in: .rect(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.hairline))
            }
        }
        .padding(14)
        .background(Theme.surfaceHi, in: .rect(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(HandoffChip.color(item.handoffStatus).opacity(0.35), lineWidth: 1))

        if let tab {
            // Terminals open in the Claudes tab.
            Button { nav.open(.terminal(slot: model.current?.slot ?? "", tabId: tab.id)) } label: { card }
                .buttonStyle(.plain)
                .accessibilityHint("Opens the terminal")
        } else {
            card
        }
    }
}

struct HandoffChip: View {
    let status: HandoffStatus?
    let raw: String?

    static func color(_ s: HandoffStatus?) -> Color {
        switch s {
        case .sent: Theme.dim
        case .working: ClaudeStatus.working.color
        case .waiting: ClaudeStatus.waiting.color
        case .done: ClaudeStatus.done.color
        case .failed: ClaudeStatus.error.color
        case nil: Theme.dim
        }
    }

    private var label: String {
        switch status {
        case .sent: "sent"
        case .working: "working"
        case .waiting: "needs you"
        case .done: "done"
        case .failed: "stopped"
        case nil: raw ?? "unknown"
        }
    }

    var body: some View {
        let c = Self.color(status)
        Text(verbatim: label)
            .font(Theme.mono(11, weight: .semibold))
            .foregroundStyle(c)
            .padding(.horizontal, 9).padding(.vertical, 4)
            .background(c.opacity(0.13), in: .capsule)
            .overlay(Capsule().stroke(c.opacity(0.25), lineWidth: 0.5))
            .accessibilityLabel("Status \(label)")
    }
}

private struct AgentStateChip: View {
    let state: String
    var body: some View {
        let c: Color = state == "acting" ? ClaudeStatus.working.color : state == "listening" ? ClaudeStatus.done.color : Theme.moon
        HStack(spacing: 5) {
            Circle().fill(c).frame(width: 6, height: 6)
            Text(verbatim: state).font(Theme.mono(11, weight: .semibold)).foregroundStyle(c)
        }
        .padding(.horizontal, 8).padding(.vertical, 4)
        .background(c.opacity(0.12), in: .capsule)
        .accessibilityLabel("The assistant is \(state)")
    }
}

// MARK: - Voice

private struct TalkButton: View {
    let talking: Bool
    let busy: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle().fill(talking ? Color.red.opacity(0.9) : Theme.moon)
                if busy {
                    ProgressView().controlSize(.small).tint(talking ? .white : .black)
                } else {
                    Image(systemName: talking ? "stop.fill" : "waveform")
                        .font(.system(size: 17, weight: .bold))
                        .foregroundStyle(talking ? .white : .black)
                        .symbolEffect(.pulse, isActive: talking)
                }
            }
            .frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(talking ? "Stop talking" : "Talk to the assistant")
        .accessibilityHint(talking ? "" : "Keeps listening for follow-ups until you tap stop")
    }
}

private struct VoiceCaption: View {
    let talking: Bool
    let speaking: Bool
    let phase: LiveDictation.Phase
    let heard: String
    let stopSpeaking: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            if speaking {
                Image(systemName: "speaker.wave.2.fill").foregroundStyle(Theme.moon)
                    .symbolEffect(.variableColor.iterative, isActive: true)
                Text("Speaking").font(.caption.weight(.semibold)).foregroundStyle(Theme.dim)
                Spacer()
                Button("Quiet", action: stopSpeaking).font(.caption.weight(.semibold)).buttonStyle(.plain).foregroundStyle(Theme.moon)
            } else {
                Image(systemName: "mic.fill").foregroundStyle(.red)
                    .symbolEffect(.pulse, isActive: phase == .listening)
                Text(verbatim: caption)
                    .font(.caption)
                    .foregroundStyle(heard.isEmpty ? Theme.dim : Theme.text)
                    .lineLimit(3)
                Spacer()
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Theme.surface, in: .rect(cornerRadius: 14))
    }

    private var caption: String {
        switch phase {
        case .preparing: return "Getting ready"
        case .finishing: return heard.isEmpty ? "Sending" : heard
        default: return heard.isEmpty ? "Listening. Pause to send, tap stop when you are done." : heard
        }
    }
}

// MARK: - Brain (ROUND8 C)

/// "Brain: Claude Haiku 5.5" under the title, always. A tap lists the brains this Mac offers with their
/// models. One without its API key is disabled with the "Add key" help. The line shows what the bridge
/// reports (hello, every agent.status, the agent.brain reply), never what was tapped.
struct BrainMenu: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let current = model.brain
        let name = current?.displayName ?? (model.connection.isOnline ? "Claude" : "not connected")
        if model.brainSwitchable {
            Menu {
                Section("The assistant thinks with") {
                    if model.brains.isEmpty {
                        Button {} label: { Label("Loading the brains on \(model.machineName)", systemImage: "hourglass") }.disabled(true)
                    }
                    ForEach(model.brains) { b in
                        let on = b.provider == current?.provider
                        Button {
                            Task { await model.setBrain(b) }
                        } label: {
                            Label {
                                // Menu rows expose only their title to VoiceOver: the lock goes in the title,
                                // where the key goes in the subtitle.
                                Text(b.needsKey ? "\(b.displayName), needs key" : b.displayName)
                                if !b.needsKey { Text(b.model) }
                            } icon: {
                                Image(systemName: on ? "checkmark" : b.needsKey ? "key.slash" : "brain")
                            }
                        }
                        .disabled(b.needsKey || on || !model.connection.isOnline)
                        .accessibilityIdentifier("brain-\(b.provider)")
                    }
                }
                // Where each missing key goes and why the Mac refused it, as rows of their own (a menu
                // row's subtitle is cut when its title wraps, and VoiceOver skips it).
                let locked = model.brains.filter(\.needsKey)
                if !locked.isEmpty {
                    Section("Keys stay on the computer, mode 600") {
                        ForEach(locked) { b in
                            Text("\(BrainName.providerLabel(b.provider)): \(b.keyHelp ?? "")")
                        }
                    }
                }
            } label: {
                line(name, chevron: true)
            }
            .disabled(model.brainBusy)
            .accessibilityIdentifier("brain-menu")
            .accessibilityLabel("Brain: \(name)")
            .accessibilityHint("Pick the model the assistant thinks with")
        } else {
            line(name, chevron: false)
                .accessibilityIdentifier("brain-menu")
        }
    }

    private func line(_ name: String, chevron: Bool) -> some View {
        HStack(spacing: 4) {
            if model.brainBusy { ProgressView().controlSize(.mini).tint(Theme.dim) }
            Text("Brain: \(name)").font(Theme.mono(11, weight: .semibold)).lineLimit(1)
            if chevron { Image(systemName: "chevron.down").font(.system(size: 8, weight: .heavy)).opacity(0.7) }
        }
        .foregroundStyle(Theme.moon)
    }
}
