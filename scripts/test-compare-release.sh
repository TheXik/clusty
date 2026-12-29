#!/usr/bin/env bash
# Tests scripts/compare-release.py with small fake packages: the same contents pass although the archives
# differ, and every kind of tampering is refused. Needs tar, ar, shasum, python3.
#
#   scripts/test-compare-release.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
pass=0
fail=0

T=clusty-9.9.9-linux-x64
D=clusty_9.9.9_amd64
make() { # make <dir> <mtime>: a tarball, a .deb, a DMG and an APK
  local d="$1" s="$1/.stage"
  mkdir -p "$s/$T" "$s/deb/data/usr/bin" "$s/deb/control"
  printf 'program' > "$s/$T/clusty"; chmod 755 "$s/$T/clusty"
  printf 'read me' > "$s/$T/README.txt"
  cp "$s/$T/clusty" "$s/deb/data/usr/bin/clusty"
  printf 'Package: clusty\n' > "$s/deb/control/control"
  printf '#!/bin/sh\nexit 0\n' > "$s/deb/control/postinst"
  printf 'dmg' > "$d/Clusty-9.9.9-macos-arm64.dmg"
  printf 'apk' > "$d/clusty-android.apk"
  find "$s" -exec touch -t "$2" {} +
  pack "$d"
}
pack() {
  local d="$1" s="$1/.stage"
  tar --format=ustar -czf "$d/$T.tar.gz" -C "$s" "$T"
  tar --format=ustar -czf "$s/deb/control.tar.gz" -C "$s/deb/control" .
  tar --format=ustar -czf "$s/deb/data.tar.gz" -C "$s/deb/data" .
  printf '2.0\n' > "$s/deb/debian-binary"
  rm -f "$d/$D.deb"
  (cd "$s/deb" && ar -qcS "$d/$D.deb" debian-binary control.tar.gz data.tar.gz 2>/dev/null)
  sums "$d"
}
sums() { (cd "$1" && shasum -a 256 "$T.tar.gz" "$D.deb" Clusty-9.9.9-macos-arm64.dmg clusty-android.apk > SHA256SUMS); }
check() { # check <name> <ok|expected message>, uses $tmp/offered and $tmp/rebuilt
  local out code=0
  out="$(python3 -I "$ROOT/scripts/compare-release.py" "$tmp/offered" "$tmp/rebuilt" 2>&1)" || code=$?
  if { [ "$2" = ok ] && [ $code = 0 ]; } || { [ "$2" != ok ] && [ $code != 0 ] && grep -q "$2" <<< "$out"; }; then
    pass=$((pass + 1)); printf 'ok   %s\n' "$1"
  else
    fail=$((fail + 1)); printf 'FAIL %s (exit %s)\n%s\n' "$1" "$code" "$out"
  fi
}
fresh() { rm -rf "$tmp/offered" "$tmp/rebuilt"; mkdir -p "$tmp/offered" "$tmp/rebuilt"; make "$tmp/offered" 202612010101; make "$tmp/rebuilt" 202612020202; }
S="$tmp/offered/.stage"

fresh
cmp -s "$tmp/offered/$T.tar.gz" "$tmp/rebuilt/$T.tar.gz" && { echo "the two archives should differ" >&2; exit 1; }
check "same contents in different archives" ok
printf 'evil' > "$S/$T/clusty"; pack "$tmp/offered"; check "another program in the tarball" "$T.tar.gz: it differs .*clusty"
fresh; printf 'x' > "$S/$T/extra"; pack "$tmp/offered"; check "an extra file in the tarball" "it differs .*extra"
fresh; chmod 4755 "$S/$T/clusty"; pack "$tmp/offered"; check "another file mode" "it differs .*clusty"
fresh; rm "$S/$T/README.txt"; ln -s /etc/passwd "$S/$T/README.txt"; pack "$tmp/offered"; check "a link in the tarball" "tar record of type"
fresh; printf '#!/bin/sh\nevil\n' > "$S/deb/control/postinst"; pack "$tmp/offered"; check "another install script in the .deb" "$D.deb: it differs .*postinst"
fresh; printf 'evil' > "$S/deb/data/usr/bin/clusty"; pack "$tmp/offered"; check "another program in the .deb" "$D.deb: it differs .*usr/bin/clusty"
fresh; printf 'evil' > "$tmp/offered/clusty-android.apk"; sums "$tmp/offered"; check "another APK" "clusty-android.apk: it is not the file on this Mac"
fresh; rm "$tmp/rebuilt/Clusty-9.9.9-macos-arm64.dmg"; check "a DMG that is not on this Mac" "macos-arm64.dmg: there is no such file"
fresh; printf 'x' >> "$tmp/offered/$T.tar.gz"; check "a package that is not the one in SHA256SUMS" "does not match SHA256SUMS"
fresh; : > "$tmp/offered/SHA256SUMS"; check "an empty list" "lists nothing"
fresh; printf '%064d  evil.tar.gz' 0 >> "$tmp/offered/SHA256SUMS"; check "a last line without an end" "last line has no end"
fresh; printf '%064d  ../evil.tar.gz\n' 0 >> "$tmp/offered/SHA256SUMS"; check "a path in the list" "malformed line"
fresh; tail -1 "$tmp/offered/SHA256SUMS" >> "$tmp/offered/SHA256SUMS"; check "a file listed twice" "listed twice"

# Archives that show one thing to one reader and something else to another.
fresh; printf 'evil' > "$S/clusty"; mkdir "$S/two"; cp -R "$S/$T" "$S/two/"; printf 'evil' > "$S/two/$T/clusty"
gzip -dc "$tmp/offered/$T.tar.gz" > "$S/t.tar"; tar --format=ustar -rf "$S/t.tar" -C "$S/two" "$T/clusty"; gzip -c "$S/t.tar" > "$tmp/offered/$T.tar.gz"; sums "$tmp/offered"; check "a file twice in the tarball" "clusty twice"
fresh; gzip -c "$S/$T/clusty" >> "$tmp/offered/$T.tar.gz"; sums "$tmp/offered"; check "a second gzip stream" "after the end of the gzip stream"
fresh; gzip -dc "$tmp/offered/$T.tar.gz" > "$S/t.tar"; printf 'evil' >> "$S/t.tar"; gzip -c "$S/t.tar" > "$tmp/offered/$T.tar.gz"; sums "$tmp/offered"; check "bytes after the tar" "after the end of the tar"
fresh; mkdir "$S/n"; (cd "$S/n" && printf 'evil' > clusty && tar --format=ustar -czf data.tar.gz clusty)
# Written by hand: GNU ar would replace the first one.
size="$(wc -c < "$S/n/data.tar.gz" | tr -d ' ')"
{ printf '%-16s%-12s%-6s%-6s%-8s%-10s`\n' data.tar.gz 0 0 0 100644 "$size"; cat "$S/n/data.tar.gz"; [ $((size % 2)) = 0 ] || printf '\n'; } >> "$tmp/offered/$D.deb"; sums "$tmp/offered"; check "a second data part in the .deb" "after the end of the .deb"
fresh; (cd "$S/deb" && rm "$tmp/offered/$D.deb" && ar -qcS "$tmp/offered/$D.deb" debian-binary data.tar.gz control.tar.gz 2>/dev/null); sums "$tmp/offered"; check "the parts of the .deb in another order" "where control.tar.gz belongs"
fresh; (cd "$S/deb" && printf '3.0\n' > debian-binary && rm "$tmp/offered/$D.deb" && ar -qcS "$tmp/offered/$D.deb" debian-binary control.tar.gz data.tar.gz 2>/dev/null); sums "$tmp/offered"; check "another .deb format" "unknown .deb format"

printf '%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
