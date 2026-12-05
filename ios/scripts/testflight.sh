#!/bin/bash
# Archives Clusty (app, widgets, watch app) in Release and uploads it to TestFlight (internal and external testers).
# Signs and uploads with the App Store Connect API key from ~/.appstoreconnect/clusty.env (made by
# pajama-asc-key.sh, outside the repo). The build number is the time, so every run is new.
set -euo pipefail
cd "$(dirname "$0")/.."
env_file="$HOME/.appstoreconnect/clusty.env"
[ -f "$env_file" ] || { echo "No $env_file. Run pajama-asc-key.sh first."; exit 1; }
# shellcheck disable=SC1090
source "$env_file"
auth=(-allowProvisioningUpdates -authenticationKeyPath "$ASC_KEY_PATH" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")
build="$(date +%Y%m%d%H%M)"
out=build/testflight
rm -rf "$out"
mkdir -p "$out"
xcodegen generate >/dev/null
# One xcodebuild at a time in this folder.
until mkdir build/.xcb.lock 2>/dev/null; do sleep 5; done
trap 'rmdir build/.xcb.lock' EXIT
xcodebuild -project Pajama.xcodeproj -scheme Pajama -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath build/dd -skipPackagePluginValidation \
  -archivePath "$out/Clusty.xcarchive" "${auth[@]}" \
  CURRENT_PROJECT_VERSION="$build" archive
xcodebuild -exportArchive -archivePath "$out/Clusty.xcarchive" -exportOptionsPlist scripts/ExportOptions.plist \
  -exportPath "$out/export" "${auth[@]}"
echo "# uploaded build $build to TestFlight"
