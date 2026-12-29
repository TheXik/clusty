#!/bin/bash
# Builds Clusty. Internal names stay PajamaBridge (bundle id, executable, Swift module).
#
# Developer build (as before): release Swift build, installs ~/Applications/Clusty.app, and the app
# starts the bridge from the repo checkout. --embed also puts dist/clusty-<version>-darwin-<arch>
# inside as Contents/MacOS/clusty (the app then runs that, unless Settings say "Repo checkout").
#   mac/PajamaBridge/build.sh [--test] [--embed]
#
# Release build: never installs anything. Embeds dist/clusty-<version>-darwin-<arch> as
# Contents/MacOS/clusty, signs everything with the hardened runtime (Developer ID when the keychain
# has one, else ad-hoc with a loud warning), makes dist/Clusty-<version>-macos-<arch>.dmg, and
# notarizes plus staples it when notary credentials are set (docs/RELEASING.md).
#   mac/PajamaBridge/build.sh --release [--arch arm64|x86_64] [--version 1.2.3] [--test]
#
# Release environment (all optional):
#   CLUSTY_VERSION            version (default: dist/VERSION, else bridge/package.json)
#   CLUSTY_BUILD_NUMBER       CFBundleVersion (default: the version)
#   CLUSTY_DEVELOPER_ID       signing identity (default: the first "Developer ID Application" in the keychain)
#   NOTARY_PROFILE            notarytool keychain profile (xcrun notarytool store-credentials), or
#   NOTARY_KEY_PATH, NOTARY_KEY_ID, NOTARY_ISSUER   an App Store Connect API key (.p8)
#   NOTARIZE=0                skip notarization even when credentials exist
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$DIR/../.." && pwd)"
APP_NAME="Clusty"
DEST="$HOME/Applications/$APP_NAME.app"
ICON_SRC="$DIR/../../design/clusty/clusty-icon-macos-1024.png"

MODE=dev
RUN_TESTS=0
EMBED=0
ARCH="$(uname -m)"
VERSION="${CLUSTY_VERSION:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --test) RUN_TESTS=1 ;;
    --release) MODE=release ;;
    --embed) EMBED=1 ;;
    --arch) ARCH="$2"; shift ;;
    --version) VERSION="$2"; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
case "$ARCH" in
  arm64) BUN_ARCH=arm64 ;;
  x86_64) BUN_ARCH=x64 ;;
  *) echo "--arch is arm64 or x86_64" >&2; exit 2 ;;
esac
if [[ -z "$VERSION" ]]; then
  if [[ -f "$REPO/dist/VERSION" ]]; then VERSION="$(tr -d '[:space:]' < "$REPO/dist/VERSION")"
  else VERSION="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$REPO/bridge/package.json" | head -1)"; fi
fi

cd "$DIR"
if [[ $RUN_TESTS == 1 ]]; then
  swift test
fi
if [[ $MODE == release ]]; then
  # Release staging lives in dist/, never in ~/Applications.
  STAGE_ROOT="$REPO/dist/.build/mac-$ARCH"
  # CLUSTY_RELEASE leaves the test stand-in (PAJAMA_BRIDGE_COMMAND) out of the shipped app.
  swift build -c release --product PajamaBridge --arch "$ARCH" -Xswiftc -DCLUSTY_RELEASE
  BIN_DIR="$(swift build -c release --arch "$ARCH" --show-bin-path)"
  ! grep -q PAJAMA_BRIDGE_COMMAND "$BIN_DIR/PajamaBridge" || { echo "the release build still has the test stand-in" >&2; exit 1; }
else
  STAGE_ROOT="$DIR/.build"
  swift build -c release --product PajamaBridge
  BIN_DIR="$(swift build -c release --show-bin-path)"
fi
mkdir -p "$STAGE_ROOT"
STAGE="$STAGE_ROOT/$APP_NAME.app"

rm -rf "$STAGE"
mkdir -p "$STAGE/Contents/MacOS" "$STAGE/Contents/Resources"
cp "$BIN_DIR/PajamaBridge" "$STAGE/Contents/MacOS/PajamaBridge"
# The mood images (SwiftPM resource bundle). Bundle.module finds it in Contents/Resources.
ditto "$BIN_DIR/PajamaBridge_PajamaBridge.bundle" "$STAGE/Contents/Resources/PajamaBridge_PajamaBridge.bundle"
cp "$DIR/Info.plist" "$STAGE/Contents/Info.plist"
printf 'APPL????' > "$STAGE/Contents/PkgInfo"

# The bridge itself: the standalone clusty binary (bridge/scripts/build-binary.mjs).
CLUSTY_BIN="$REPO/dist/clusty-$VERSION-darwin-$BUN_ARCH"
if [[ $MODE == release || $EMBED == 1 ]]; then
  if [[ ! -x "$CLUSTY_BIN" ]]; then
    echo "Missing $CLUSTY_BIN. Build it first: (cd bridge && bun scripts/build-binary.mjs --version $VERSION --target darwin-$BUN_ARCH)" >&2
    exit 1
  fi
  cp "$CLUSTY_BIN" "$STAGE/Contents/MacOS/clusty"
  chmod 755 "$STAGE/Contents/MacOS/clusty"
fi
if [[ $MODE == release ]]; then
  /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$STAGE/Contents/Info.plist"
  /usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${CLUSTY_BUILD_NUMBER:-$VERSION}" "$STAGE/Contents/Info.plist"
else
  # Developer build only: the default repo folder (Settings). Never in a release, so no path ships.
  plutil -insert ClustyRepoPath -string "$REPO" "$STAGE/Contents/Info.plist"
fi

# App icon: every size of the macOS master into an .icns.
ICONSET="$STAGE_ROOT/Clusty.iconset"
rm -rf "$ICONSET"
mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z "$s" "$s" "$ICON_SRC" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2))
  sips -z "$d" "$d" "$ICON_SRC" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$STAGE/Contents/Resources/Clusty.icns"

if [[ $MODE == release ]]; then
  # ---------- release: hardened runtime, Developer ID when present, DMG, notarization ----------
  ENT="$DIR/entitlements"
  DEV_ID="${CLUSTY_DEVELOPER_ID:-}"
  if [[ -z "$DEV_ID" ]]; then
    DEV_ID="$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)"
  fi
  if [[ -n "$DEV_ID" ]] && security find-identity -v -p codesigning | grep -qF "\"$DEV_ID\""; then
    SIGN=(--sign "$DEV_ID" --timestamp)
    SIGNED=developer-id
    echo "Signing with $DEV_ID (hardened runtime)."
  else
    SIGN=(--sign - --timestamp=none)
    SIGNED=adhoc
    echo "------------------------------------------------------------------------" >&2
    echo "NOT SIGNED FOR DISTRIBUTION: no \"Developer ID Application\" identity in the keychain." >&2
    echo "Missing: a Developer ID Application certificate (Apple Developer Program, created by the" >&2
    echo "Account Holder) with its private key in this keychain, or CLUSTY_DEVELOPER_ID naming one." >&2
    echo "Signing ad-hoc with the hardened runtime instead. Gatekeeper blocks this DMG on other Macs" >&2
    echo "(right click, Open, or xattr -d com.apple.quarantine). Notarization is skipped." >&2
    echo "------------------------------------------------------------------------" >&2
  fi
  # Inside out: the bridge binary first (JIT entitlements), then the app.
  codesign --force "${SIGN[@]}" --options runtime --entitlements "$ENT/clusty.entitlements" "$STAGE/Contents/MacOS/clusty"
  codesign --force "${SIGN[@]}" --options runtime --entitlements "$ENT/app.entitlements" "$STAGE"
  codesign --verify --strict --deep "$STAGE"
  codesign -dv "$STAGE" 2>&1 | grep -E "^(Identifier|TeamIdentifier|CodeDirectory)" || true
  # The embedded bridge must still start under the hardened runtime (an Intel build on Apple silicon
  # only when Rosetta is there).
  if [[ "$ARCH" == "$(uname -m)" ]] || arch -x86_64 /usr/bin/true 2>/dev/null; then
    "$STAGE/Contents/MacOS/clusty" --version
  else
    echo "Note: cannot run the $ARCH clusty on this Mac (no Rosetta), skipped its --version check."
  fi

  DMG_NAME="$APP_NAME-$VERSION-macos-$ARCH.dmg"
  DMG="$REPO/dist/$DMG_NAME"
  DMG_SRC="$STAGE_ROOT/dmg"
  rm -rf "$DMG_SRC" "$DMG"
  mkdir -p "$DMG_SRC"
  ditto "$STAGE" "$DMG_SRC/$APP_NAME.app"
  ln -s /Applications "$DMG_SRC/Applications"
  hdiutil create -volname "$APP_NAME $VERSION" -srcfolder "$DMG_SRC" -fs HFS+ -format UDZO -ov "$DMG" >/dev/null
  if [[ $SIGNED == developer-id ]]; then
    codesign --force --sign "$DEV_ID" --timestamp "$DMG"
  fi

  NOTARY=()
  if [[ -n "${NOTARY_PROFILE:-}" ]]; then
    NOTARY=(--keychain-profile "$NOTARY_PROFILE")
  elif [[ -n "${NOTARY_KEY_PATH:-}" && -n "${NOTARY_KEY_ID:-}" && -n "${NOTARY_ISSUER:-}" ]]; then
    NOTARY=(--key "$NOTARY_KEY_PATH" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER")
  fi
  if [[ $SIGNED != developer-id ]]; then
    echo "Notarization skipped: it needs a Developer ID signature."
  elif [[ "${NOTARIZE:-1}" == 0 ]]; then
    echo "Notarization skipped: NOTARIZE=0."
  elif [[ ${#NOTARY[@]} -eq 0 ]]; then
    echo "Notarization skipped: set NOTARY_PROFILE, or NOTARY_KEY_PATH + NOTARY_KEY_ID + NOTARY_ISSUER."
  else
    echo "Submitting $DMG_NAME to Apple's notary service (waits for the verdict)..."
    xcrun notarytool submit "$DMG" "${NOTARY[@]}" --wait
    xcrun stapler staple "$DMG"
    xcrun stapler validate "$DMG"
    spctl --assess --type open --context context:primary-signature -v "$DMG" || true
  fi

  (cd "$REPO/dist" && shasum -a 256 "$DMG_NAME" > "$DMG_NAME.sha256")
  echo "Built $DMG ($SIGNED, $(du -h "$DMG" | cut -f1))"
  exit 0
fi

# Sign with a stable identity. macOS privacy grants (Screen Recording, Automation) follow the signing
# certificate, so they survive rebuilds. Ad-hoc signing pins them to one build's cdhash, every rebuild loses them.
# CLUSTY_SIGN_IDENTITY overrides. No hardened runtime: the app is not notarized, and the runtime would need an
# Apple Events entitlement for the iTerm2 focus lookup.
# Default: the first "Apple Development" identity in the keychain (one per developer Mac).
IDENTITY="${CLUSTY_SIGN_IDENTITY:-$(security find-identity -v -p codesigning | sed -n 's/.*"\(Apple Development: [^"]*\)".*/\1/p' | head -1)}"
if security find-identity -v -p codesigning | grep -qF "\"$IDENTITY\""; then
  DEV_SIGN=(--sign "$IDENTITY")
else
  echo "WARNING: signing identity \"$IDENTITY\" not found, signing ad-hoc." >&2
  echo "WARNING: macOS will forget Screen Recording and Automation grants after every rebuild." >&2
  DEV_SIGN=(--sign -)
fi
if [[ -f "$STAGE/Contents/MacOS/clusty" ]]; then
  codesign --force "${DEV_SIGN[@]}" --timestamp=none "$STAGE/Contents/MacOS/clusty"
fi
codesign --force "${DEV_SIGN[@]}" --timestamp=none "$STAGE"
codesign --verify --strict "$STAGE"
codesign -d -r- "$STAGE" 2>&1 | grep designated

if pgrep -f "$DEST/Contents/MacOS/PajamaBridge" >/dev/null 2>&1; then
  echo "Note: $APP_NAME is running. Quit it and open it again to use the new build."
fi
if [[ -d "$HOME/Applications/Pajama Bridge.app" ]]; then
  echo "Note: the old ~/Applications/Pajama Bridge.app is still there. Quit it and delete it when Clusty works."
fi
mkdir -p "$HOME/Applications"
rm -rf "$DEST"
ditto "$STAGE" "$DEST"
echo "Installed $DEST"
