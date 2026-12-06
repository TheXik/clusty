#!/bin/bash
# Byte-exact wire check: compiles the app's pairing and signing code for macOS, recomputes the PLAN
# test vector, then verifies a Swift-made case (pair frame, SAS, auth/approval/mac signatures) with
# the bridge's own Node code. No simulator, no network.
set -euo pipefail
cd "$(dirname "$0")/../.."
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
xcrun swiftc -swift-version 6 -default-isolation MainActor \
  Pajama/Net/Protocol.swift \
  Pajama/Relay/PromptPush.swift \
  Pajama/Pairing/PairingInfo.swift \
  Pajama/Security/Keychain.swift \
  Pajama/Security/WireSign.swift \
  Pajama/Security/DeviceKey.swift \
  Pajama/WatchRelay/WatchWire.swift \
  Pajama/App/QuickReplyRule.swift \
  Pajama/WatchRelay/CustomReplies.swift \
  Pajama/App/ClaudeRecents.swift \
  Pajama/YapLord/YapThread.swift \
  Pajama/Takeover/TakeoverInput.swift \
  Pajama/Voice/PCM16.swift \
  Pajama/Terminal/TerminalText.swift \
  Tests/Protocol/main.swift \
  -o "$out/protocol-checks"
node Tests/Protocol/frame-fixture.ts > "$out/frames.json"
node Tests/Protocol/thread-fixture.ts > "$out/thread.json"
node Tests/Protocol/machine-fixture.ts > "$out/machine.json"
node Tests/Protocol/approval-fixture.ts > "$out/approvals.json"
node Tests/Protocol/tmux-fixture.ts > "$out/tmux.json"
node Tests/Protocol/accounts-fixture.ts > "$out/accounts.json"
node Tests/Protocol/brief-fixture.ts > "$out/brief.json"
node Tests/Protocol/takeover-fixture.ts > "$out/takeover.json"
node Tests/Protocol/voice-fixture.ts > "$out/voice.json"
"$out/protocol-checks" "$out/frames.json" "$out/thread.json" "$out/machine.json" "$out/approvals.json" "$out/tmux.json" "$out/accounts.json" "$out/brief.json" "$out/takeover.json" "$out/voice.json" > "$out/case.json"
node Tests/Protocol/verify.ts < "$out/case.json"
echo "# protocol checks passed"

# v2 relay protocol (CryptoKit Noise XK, vectors, transcript from relay/client).
bash Tests/Relay/run.sh
