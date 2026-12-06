#!/bin/bash
# v2 relay protocol checks: compiles the app's relay code (CryptoKit only) for macOS, runs the spec's
# reference vectors and the cacophony Noise XK vector, replays a transcript made by relay/client, then
# lets relay/client verify what Swift made. No simulator, no network.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [ ! -d ../relay/node_modules/@noble ]; then
  echo "relay/node_modules missing: run 'npm ci --omit=dev' in relay/" >&2
  exit 1
fi
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
xcrun swiftc -swift-version 6 -default-isolation MainActor \
  Pajama/Relay/RelayBytes.swift \
  Pajama/Relay/Noise.swift \
  Pajama/Relay/RelayKeys.swift \
  Pajama/Relay/RelayPush.swift \
  Pajama/Relay/PromptPush.swift \
  Pajama/Relay/RelaySession.swift \
  Pajama/Pairing/PairingInfo.swift \
  Pajama/Security/Keychain.swift \
  Tests/Relay/main.swift \
  -o "$out/relay-checks"
node Tests/Relay/fixture.ts > "$out/transcript.json"
"$out/relay-checks" "$out/transcript.json" > "$out/case.json"
node Tests/Relay/verify.ts < "$out/case.json"
echo "# relay checks passed"
