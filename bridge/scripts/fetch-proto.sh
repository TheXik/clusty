#!/bin/sh
# Fetches iTerm2's api.proto at a pinned tag into vendor/ (gitignored).
# iTerm2 is GPL, so the file is downloaded, not vendored into this repo.
set -eu
TAG="v3.7.9"
SHA256="78db2b2ef2378c61ec2f7991301f408e5db65c17f4e2fad094dd6f41baaca826"
DIR="$(cd "$(dirname "$0")/.." && pwd)/vendor"
OUT="$DIR/api.proto"
mkdir -p "$DIR"
curl -fsSL --retry 3 -o "$OUT.tmp" "https://raw.githubusercontent.com/gnachman/iTerm2/$TAG/proto/api.proto"
GOT="$(shasum -a 256 "$OUT.tmp" | cut -d' ' -f1)"
if [ "$GOT" != "$SHA256" ]; then
  rm -f "$OUT.tmp"
  echo "api.proto checksum mismatch (got $GOT)" >&2
  exit 1
fi
mv "$OUT.tmp" "$OUT"
echo "fetched api.proto $TAG -> $OUT"
