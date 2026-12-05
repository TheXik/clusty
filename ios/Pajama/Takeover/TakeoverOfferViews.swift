import SwiftUI

/// "Claude needs you: sign in to <host>" across the top of every screen. Tap opens the offer sheet.
struct TakeoverBanner: View {
    @Environment(AppModel.self) private var model
    let pending: PendingTakeover

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "person.badge.key.fill")
                .font(.title3)
                .foregroundStyle(ClaudeStatus.waiting.color)
            VStack(alignment: .leading, spacing: 2) {
                Text("Claude needs you")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.text)
                Text(pending.offer.headline)
                    .font(Theme.mono(13, weight: .medium))
                    .foregroundStyle(Theme.moon)
                    .lineLimit(1)
                    .truncationMode(.head)
            }
            Spacer(minLength: 4)
            Button {
                withAnimation(.snappy) { model.snoozeTakeover(pending) }
            } label: {
                Image(systemName: "xmark").font(.footnote.weight(.bold)).foregroundStyle(Theme.dim)
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .padding(.vertical, -11).padding(.trailing, -8)
            .accessibilityLabel("Not now")
        }
        .padding(.horizontal, 16).padding(.vertical, 11)
        .frame(maxWidth: 440)
        .contentShape(.rect)
        .onTapGesture { model.showTakeoverOffer(pending) }
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 20))
        .padding(.horizontal, 16)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("takeover-banner")
        .accessibilityAction(named: "Open") { model.showTakeoverOffer(pending) }
    }
}

/// The offer: the site in large text, the exact origin under it, fixed words for why, then Take over (Face ID)
/// or Not now. The only words from the page are its title, labeled as the page's own. When another debugger
/// (Claude in Chrome) holds the tab, Take over needs a second, explicit confirm and goes out as shared.
struct TakeoverOfferSheet: View {
    @Environment(AppModel.self) private var model
    let pending: PendingTakeover
    @State private var working = false
    /// The bridge said another debugger holds the tab after the offer was made.
    @State private var learnedOther = false
    @State private var confirmShared = false

    private var offer: TakeoverOffer { pending.offer }
    private var shared: Bool { offer.otherDebugger || learnedOther }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    Label("Claude needs you", systemImage: "hand.raised.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(ClaudeStatus.waiting.color)
                    Spacer()
                    if let exp = offer.expiry {
                        Text(exp, style: .timer).font(Theme.mono(12)).monospacedDigit().foregroundStyle(Theme.dim)
                            .accessibilityLabel("Offer expires soon")
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(offer.reason.lead)
                        .font(.title3)
                        .foregroundStyle(Theme.dim)
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: offer.isSecure ? "lock.fill" : "lock.open.fill")
                            .foregroundStyle(offer.isSecure ? ClaudeStatus.done.color : ClaudeStatus.waiting.color)
                        Text(offer.site)
                            .font(.system(size: 34, weight: .bold, design: .rounded))
                            .foregroundStyle(Theme.text)
                            .lineLimit(2)
                            .minimumScaleFactor(0.5)
                            .accessibilityIdentifier("takeover-offer-site")
                    }
                    Text(offer.origin)
                        .font(Theme.mono(13))
                        .foregroundStyle(Theme.dim)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("takeover-offer-origin")
                }

                if shared {
                    Label("Another tool (Claude in Chrome) is controlling this tab and could read what you type.",
                          systemImage: "exclamationmark.triangle.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(ClaudeStatus.waiting.color)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(ClaudeStatus.waiting.color.opacity(0.12), in: .rect(cornerRadius: 12))
                        .accessibilityIdentifier("takeover-other-debugger")
                }

                VStack(alignment: .leading, spacing: 10) {
                    row("Why", offer.reason.why)
                    if let title = offer.title {
                        row("Page says", HiddenChars.reveal(title))
                    }
                    row("Where", "Chrome on \(model.machineName(on: pending.slot))")
                    if !offer.allow.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("May also go to").font(.subheadline).foregroundStyle(Theme.dim)
                            ForEach(offer.allow, id: \.self) { o in
                                Text(o).font(Theme.mono(12)).foregroundStyle(Theme.text)
                            }
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("takeover-offer-allow")
                    }
                }

                Text("You get this one tab for up to 3 minutes. Claude is paused on it while you type. Nothing you see or type is saved.")
                    .font(.footnote)
                    .foregroundStyle(Theme.dim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(22)
        }
        .safeAreaInset(edge: .bottom) {
            HStack(spacing: 12) {
                Button {
                    model.snoozeTakeover(pending)
                } label: {
                    Text("Not now").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.glass)
                Button {
                    if shared { confirmShared = true } else { start(shared: false) }
                } label: {
                    Label("Take over", systemImage: "faceid").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.glassProminent)
                .tint(Theme.moon.opacity(0.9))
                .foregroundStyle(.black)
                .disabled(offer.isExpired)
            }
            .disabled(working)
            .overlay { if working { ProgressView() } }
            .padding(.horizontal, 22).padding(.bottom, 12).padding(.top, 8)
            .background(Theme.bg)
        }
        .confirmationDialog("Share this tab with another tool?", isPresented: $confirmShared, titleVisibility: .visible) {
            Button("Share and take over", role: .destructive) { start(shared: true) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Claude in Chrome stays attached to \(offer.site) and could read what you type there, passwords included.")
        }
        // The shared-control warning must be readable without dragging the sheet up first.
        .presentationDetents(shared ? [.large] : [.medium, .large])
        .presentationBackground(Theme.bg)
        .interactiveDismissDisabled(working)
    }

    private func start(shared: Bool) {
        working = true
        Task {
            let r = await model.acceptTakeover(pending, shared: shared)
            working = false
            if r == .needsShared {
                learnedOther = true
                confirmShared = true
            }
        }
    }

    private func row(_ k: String, _ v: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(k).font(.subheadline).foregroundStyle(Theme.dim).frame(width: 86, alignment: .leading)
            Text(v).font(.subheadline.weight(.medium)).foregroundStyle(Theme.text).lineLimit(3)
        }
    }
}
