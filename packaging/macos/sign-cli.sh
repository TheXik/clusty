#!/bin/bash
# Signs the standalone macOS clusty binaries (dist/clusty-<v>-darwin-*) with the Developer ID and the
# hardened runtime, then notarizes them (zip upload, a bare binary cannot be stapled, Gatekeeper
# checks the ticket online). Run after bridge/scripts/build-binary.mjs and before packaging/package.sh.
# Without a "Developer ID Application" identity it changes nothing and says what is missing: the
# binaries keep Bun's ad-hoc signature, which works for curl and Homebrew installs (no quarantine)
# but makes the macOS firewall ask before `clusty serve` accepts connections.
# Environment: CLUSTY_DEVELOPER_ID, NOTARY_PROFILE or NOTARY_KEY_PATH + NOTARY_KEY_ID + NOTARY_ISSUER, NOTARIZE=0.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VERSION="${1:-$(tr -d '[:space:]' < "$ROOT/dist/VERSION")}"
ENT="$ROOT/mac/PajamaBridge/entitlements/clusty.entitlements"

DEV_ID="${CLUSTY_DEVELOPER_ID:-$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)}"
if [[ -z "$DEV_ID" ]]; then
  echo "sign-cli: no \"Developer ID Application\" identity, the CLI binaries stay ad-hoc signed." >&2
  exit 0
fi
NOTARY=()
if [[ -n "${NOTARY_PROFILE:-}" ]]; then NOTARY=(--keychain-profile "$NOTARY_PROFILE")
elif [[ -n "${NOTARY_KEY_PATH:-}" && -n "${NOTARY_KEY_ID:-}" && -n "${NOTARY_ISSUER:-}" ]]; then NOTARY=(--key "$NOTARY_KEY_PATH" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER"); fi

for arch in arm64 x64; do
  bin="$ROOT/dist/clusty-$VERSION-darwin-$arch"
  [[ -f "$bin" ]] || continue
  codesign --force --sign "$DEV_ID" --timestamp --options runtime --entitlements "$ENT" "$bin"
  codesign --verify --strict "$bin"
  (cd "$ROOT/dist" && shasum -a 256 "$(basename "$bin")" > "$(basename "$bin").sha256")
  echo "signed $(basename "$bin")"
  if [[ ${#NOTARY[@]} -gt 0 && "${NOTARIZE:-1}" != 0 ]]; then
    zip="$ROOT/dist/.build/$(basename "$bin").zip"
    mkdir -p "$(dirname "$zip")"
    ditto -c -k "$bin" "$zip"
    xcrun notarytool submit "$zip" "${NOTARY[@]}" --wait
  fi
done
