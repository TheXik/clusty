#!/bin/sh
# Fills the Homebrew templates with the version and the sha256 values from dist/SHA256SUMS:
#   dist/homebrew/Formula/clusty.rb  (CLI, needs all four tarballs)
#   dist/homebrew/Casks/clusty.rb    (Mac app, only when both DMGs are in SHA256SUMS)
# Usage: packaging/homebrew/fill.sh [--version 1.2.3]
# Copy the results into the tap repo (TheXik/homebrew-tap) and commit there.
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIST="$ROOT/dist"
VERSION=""
[ "${1:-}" = "--version" ] && VERSION="$2"
[ -n "$VERSION" ] || VERSION="$(tr -d '[:space:]' < "$DIST/VERSION")"
SUMS="$DIST/SHA256SUMS"
[ -f "$SUMS" ] || { echo "no $SUMS (run packaging/package.sh first)" >&2; exit 1; }

sum() { awk -v f="$1" '$2 == f { print $1 }' "$SUMS"; }
need() {
  v="$(sum "$1")"
  [ -n "$v" ] || { echo "SHA256SUMS has no $1" >&2; return 1; }
  printf '%s' "$v"
}

mkdir -p "$DIST/homebrew/Formula" "$DIST/homebrew/Casks"
da="$(need "clusty-$VERSION-darwin-arm64.tar.gz")" || exit 1
dx="$(need "clusty-$VERSION-darwin-x64.tar.gz")" || exit 1
la="$(need "clusty-$VERSION-linux-arm64.tar.gz")" || exit 1
lx="$(need "clusty-$VERSION-linux-x64.tar.gz")" || exit 1
sed -e "s|@VERSION@|$VERSION|" -e "s|@SHA_DARWIN_ARM64@|$da|" -e "s|@SHA_DARWIN_X64@|$dx|" \
  -e "s|@SHA_LINUX_ARM64@|$la|" -e "s|@SHA_LINUX_X64@|$lx|" \
  "$ROOT/packaging/homebrew/clusty.rb.in" > "$DIST/homebrew/Formula/clusty.rb"
echo "wrote dist/homebrew/Formula/clusty.rb"

arm="$(sum "Clusty-$VERSION-macos-arm64.dmg")"
intel="$(sum "Clusty-$VERSION-macos-x86_64.dmg")"
if [ -n "$arm" ] && [ -n "$intel" ]; then
  sed -e "s|@VERSION@|$VERSION|" -e "s|@SHA_DMG_ARM64@|$arm|" -e "s|@SHA_DMG_X86_64@|$intel|" \
    "$ROOT/packaging/homebrew/clusty.cask.rb.in" > "$DIST/homebrew/Casks/clusty.rb"
  echo "wrote dist/homebrew/Casks/clusty.rb"
else
  echo "no cask: SHA256SUMS needs both Clusty-$VERSION-macos-arm64.dmg and Clusty-$VERSION-macos-x86_64.dmg" >&2
fi
