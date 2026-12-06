#!/bin/bash
# End-to-end without a simulator: the app's Net/, Pairing/ and Security/ code, compiled for macOS
# with software keys, pairs, authenticates, snapshots and subscribes against a real bridge
# (throwaway PAJAMA_HOME, port 7897 or $PAJAMA_IOS_E2E_PORT). Needs iTerm2 and Tailscale running.
set -euo pipefail
cd "$(dirname "$0")/../.."
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
xcrun swiftc -swift-version 6 -default-isolation MainActor \
  -enable-upcoming-feature NonisolatedNonsendingByDefault -enable-upcoming-feature InferIsolatedConformances \
  Pajama/Net/Protocol.swift \
  Pajama/Relay/PromptPush.swift \
  Pajama/Net/BridgeClient.swift \
  Pajama/Pairing/PairingInfo.swift \
  Pajama/Security/Keychain.swift \
  Pajama/Security/WireSign.swift \
  Tests/Bridge/main.swift \
  -o "$out/bridge-e2e"
node Tests/Bridge/e2e.ts "$out/bridge-e2e"
