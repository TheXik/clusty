#!/bin/bash
# Compiles the watch link's pure code with the checks in main.swift and runs them on macOS.
set -euo pipefail
cd "$(dirname "$0")/../.."
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
xcrun swiftc -swift-version 6 \
  Pajama/WatchRelay/WatchWire.swift \
  Pajama/WatchRelay/WatchApprovalBook.swift \
  Pajama/WatchRelay/WatchClaudeGate.swift \
  PajamaWatch/Model/WatchHomeModel.swift \
  PajamaWatch/Tests/main.swift \
  -o "$out/watch-checks"
"$out/watch-checks"

# Relay checks (ROUND4): the gated Claude shortcuts as the app sends them, against the app's own
# request encoding (Protocol.swift and what it needs, read only).
xcrun swiftc -swift-version 6 -default-isolation MainActor \
  Pajama/Net/Protocol.swift \
  Pajama/Relay/PromptPush.swift \
  Pajama/Pairing/PairingInfo.swift \
  Pajama/Security/Keychain.swift \
  Pajama/Security/WireSign.swift \
  Pajama/Security/DeviceKey.swift \
  Pajama/WatchRelay/WatchWire.swift \
  Pajama/WatchRelay/WatchClaudeGate.swift \
  Pajama/WatchRelay/WatchClaudeRunner.swift \
  PajamaWatch/Tests/Relay/main.swift \
  -o "$out/relay-checks"
"$out/relay-checks"
