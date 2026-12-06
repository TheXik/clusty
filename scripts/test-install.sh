#!/usr/bin/env bash
# Tests site/install.sh against a fake release served from 127.0.0.1 (python3 http.server):
#   - the key embedded in install.sh is site/clusty-release.pub, with the right fingerprint
#   - a release whose SHA256SUMS is signed by the release key installs
#   - tampered SHA256SUMS, a missing signature, a signature by another key, or a tampered
#     tarball install nothing
# The fake release is signed with a throwaway key, swapped into a copy of install.sh (only the
# CLUSTY_RELEASE_SIGNER line changes). Needs bash, python3, ssh-keygen, tar, curl or wget.
#
#   scripts/test-install.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
INSTALL_SH="$ROOT/site/install.sh"
PUB="$ROOT/site/clusty-release.pub"
VERSION=9.9.9
OS=linux
ARCH=x64

tmp="$(mktemp -d)"
server=""
cleanup() {
  if [ -n "$server" ]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

pass=0
fail=0
ok() { pass=$((pass + 1)); printf 'ok   %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf 'FAIL %s\n' "$1"; [ -z "${2:-}" ] || sed 's/^/     | /' "$2"; }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# 1. The shipped install.sh embeds exactly site/clusty-release.pub, and its fingerprint comment is right.
line="$(sed -n "s/^CLUSTY_RELEASE_SIGNER='\(.*\)'\$/\1/p" "$INSTALL_SH")"
if [ "$(printf '%s\n' "$line" | awk '{print $(NF-1), $NF}')" = "$(awk '{print $1, $2}' "$PUB")" ] &&
  grep -q '^clusty-release namespaces="clusty-release" ssh-ed25519 ' <<< "$line"; then
  ok "install.sh embeds site/clusty-release.pub"
else
  bad "install.sh embeds site/clusty-release.pub"
fi
fp="$(ssh-keygen -l -f "$PUB" | awk '{print $2}')"
if [ "$(grep -c "$fp" "$INSTALL_SH")" -ge 2 ]; then ok "install.sh names the key's fingerprint $fp"; else bad "install.sh names the key's fingerprint $fp"; fi

# 2. A fake release: one tarball laid out like packaging/package.sh makes it.
ssh-keygen -q -t ed25519 -N '' -C clusty-release -f "$tmp/key" </dev/null
ssh-keygen -q -t ed25519 -N '' -C clusty-release -f "$tmp/otherkey" </dev/null
sed "s|^CLUSTY_RELEASE_SIGNER=.*\$|CLUSTY_RELEASE_SIGNER='clusty-release namespaces=\"clusty-release\" $(awk '{print $1, $2}' "$tmp/key.pub")'|" "$INSTALL_SH" > "$tmp/install.sh"
[ "$(diff "$INSTALL_SH" "$tmp/install.sh" | grep -c '^[<>]')" = 2 ] || { echo "the key swap changed more than one line" >&2; exit 1; }

pkg="clusty-$VERSION-$OS-$ARCH"
mkdir -p "$tmp/pkg/$pkg"
printf '#!/bin/sh\necho "clusty %s (fake)"\n' "$VERSION" > "$tmp/pkg/$pkg/clusty"
chmod 755 "$tmp/pkg/$pkg/clusty"
printf '[Service]\nExecStart=%%h/.local/bin/clusty serve\n' > "$tmp/pkg/$pkg/clusty.service"
printf '[Service]\n' > "$tmp/pkg/$pkg/clusty-tmux.service"
tar -czf "$tmp/$pkg.tar.gz" -C "$tmp/pkg" "$pkg"

# Release layouts: <web>/<case>/releases/download/v9.9.9/<files>, like GitHub.
web="$tmp/web"
release() { # release <case> -> prints the download folder, filled with the good release
  local d="$web/$1/releases/download/v$VERSION"
  mkdir -p "$d"
  cp "$tmp/$pkg.tar.gz" "$d/"
  printf '%s  %s\n' "$(sha256 "$d/$pkg.tar.gz")" "$pkg.tar.gz" > "$d/SHA256SUMS"
  ssh-keygen -q -Y sign -f "$tmp/key" -n clusty-release "$d/SHA256SUMS" </dev/null >/dev/null 2>&1
  printf '%s\n' "$d"
}
release good >/dev/null
d="$(release tampered-sums)"
printf '%s  %s\n' "$(printf '0%.0s' $(seq 64))" "clusty-$VERSION-darwin-arm64.tar.gz" >> "$d/SHA256SUMS"
d="$(release missing-sig)"
rm "$d/SHA256SUMS.sig"
d="$(release other-key)"
rm -f "$d/SHA256SUMS.sig" && ssh-keygen -q -Y sign -f "$tmp/otherkey" -n clusty-release "$d/SHA256SUMS" </dev/null >/dev/null 2>&1
d="$(release wrong-namespace)"
rm -f "$d/SHA256SUMS.sig" && ssh-keygen -q -Y sign -f "$tmp/key" -n file "$d/SHA256SUMS" </dev/null >/dev/null 2>&1
d="$(release tampered-tarball)"
printf 'x' >> "$d/$pkg.tar.gz"

# 3. Serve it.
python3 -u -m http.server 0 --bind 127.0.0.1 --directory "$web" > "$tmp/server.log" 2>&1 &
server=$!
port=""
for _ in $(seq 100); do
  port="$(sed -n 's/.*port \([0-9][0-9]*\).*/\1/p' "$tmp/server.log" | head -1)"
  [ -z "$port" ] || break
  sleep 0.1
done
[ -n "$port" ] || { cat "$tmp/server.log" >&2; echo "http.server did not start" >&2; exit 1; }

run() { # run <case> -> exit code of install.sh, output in $tmp/<case>.out, install dir $tmp/bin-<case>
  set +e
  env CLUSTY_RELEASES_URL="http://127.0.0.1:$port/$1/releases" CLUSTY_VERSION="$VERSION" \
    CLUSTY_OS="$OS" CLUSTY_ARCH="$ARCH" CLUSTY_NO_UNITS=1 CLUSTY_INSTALL_DIR="$tmp/bin-$1" \
    HOME="$tmp/home" sh "$tmp/install.sh" > "$tmp/$1.out" 2>&1
  local code=$?
  set -e
  return $code
}
expect_refused() { # expect_refused <case> <message pattern>
  if run "$1"; then
    bad "$1: install.sh succeeded" "$tmp/$1.out"
  elif [ -e "$tmp/bin-$1/clusty" ]; then
    bad "$1: clusty was installed anyway" "$tmp/$1.out"
  elif ! grep -Eq "$2" "$tmp/$1.out"; then
    bad "$1: refused, but the message does not match /$2/" "$tmp/$1.out"
  else
    ok "$1: refused ($(grep -Eo "$2" "$tmp/$1.out" | head -1))"
  fi
}

if run good && [ "$("$tmp/bin-good/clusty")" = "clusty $VERSION (fake)" ] && grep -q 'Signature OK' "$tmp/good.out" && grep -q 'Checksum OK' "$tmp/good.out"; then
  ok "good: a signed release installs"
else
  bad "good: a signed release installs" "$tmp/good.out"
fi
expect_refused tampered-sums 'signature on SHA256SUMS does not verify'
expect_refused missing-sig 'has no signature'
expect_refused other-key 'signature on SHA256SUMS does not verify'
expect_refused wrong-namespace 'signature on SHA256SUMS does not verify'
expect_refused tampered-tarball 'checksum mismatch'

printf '%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
