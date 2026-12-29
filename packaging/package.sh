#!/bin/sh
# Turns the binaries from bridge/scripts/build-binary.mjs into release assets in dist/:
#   clusty-<v>-<os>-<arch>.tar.gz   every target: the binary, README, the systemd units (Linux)
#   clusty_<v>_<amd64|arm64>.deb    Linux targets, built with nfpm (brew install nfpm, or
#                                   go install github.com/goreleaser/nfpm/v2/cmd/nfpm@v2.49.0).
#                                   --no-deb skips them.
#   SHA256SUMS                      every asset in dist/ (tarballs, debs, DMGs), sha256sum format
# Usage: packaging/package.sh [--version 1.2.3] [--no-deb]
# The Mac DMG comes from mac/PajamaBridge/build.sh --release (run it first so it is summed too).
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/dist"
VERSION=""
DEB=1
while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="$2"; shift ;;
    --no-deb) DEB=0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
[ -n "$VERSION" ] || VERSION="$(tr -d '[:space:]' < "$DIST/VERSION")"
# Placeholder on purpose (.invalid): set the real maintainer line in CI (docs/RELEASING.md).
CLUSTY_DEB_MAINTAINER="${CLUSTY_DEB_MAINTAINER:-Clusty maintainers <maintainer@example.invalid>}"
# It goes through sed into a YAML file below, so nothing but a plain "Name <email>" is let in.
maintainer_left="$(printf '%s' "$CLUSTY_DEB_MAINTAINER" | tr -d "A-Za-z0-9 .@<>_+'-")"
[ -z "$maintainer_left" ] || { echo "CLUSTY_DEB_MAINTAINER has to be a plain \"Name <email>\"" >&2; exit 1; }

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

found=0
for target in darwin-arm64 darwin-x64 linux-x64 linux-arm64; do
  bin="$DIST/clusty-$VERSION-$target"
  [ -x "$bin" ] || continue
  found=$((found + 1))
  name="clusty-$VERSION-$target"
  stage="$DIST/.build/pkg/$name"
  rm -rf "$stage"
  mkdir -p "$stage"
  cp "$bin" "$stage/clusty"
  chmod 755 "$stage/clusty"
  case "$target" in
    linux-*)
      sed "s|@BIN@|%h/.local/bin/clusty|" "$ROOT/packaging/linux/clusty.service.in" > "$stage/clusty.service"
      cp "$ROOT/packaging/linux/clusty-tmux.service" "$stage/clusty-tmux.service"
      ;;
  esac
  cat > "$stage/README.txt" <<EOF
Clusty $VERSION ($target)

One binary, no node needed. Put it on your PATH and pair your phone:
  install -m 755 clusty ~/.local/bin/clusty
  clusty doctor
  clusty serve        (keep it running, or use the service below)
  clusty pair         (in a second terminal, scan the QR with the Clusty app)
Agents (Yap Lord) use your installed Claude Code (claude on PATH or ~/.local/bin/claude).
EOF
  case "$target" in
    linux-*) cat >> "$stage/README.txt" <<EOF

Run it as a systemd user service (the default backend is tmux: apt install tmux):
  mkdir -p ~/.config/systemd/user
  cp clusty.service clusty-tmux.service ~/.config/systemd/user/
  systemctl --user daemon-reload
  systemctl --user enable --now clusty-tmux.service clusty.service
  loginctl enable-linger "\$USER"   (keeps it running after you log out)
EOF
    ;;
    darwin-*) cat >> "$stage/README.txt" <<EOF

Start it at login: clusty install (writes a LaunchAgent and prints how to load it).
The Clusty Mac app (DMG) already contains this binary.
EOF
    ;;
  esac
  # Plain ustar without extension records: scripts/compare-release.py accepts nothing else.
  (cd "$DIST/.build/pkg" && COPYFILE_DISABLE=1 tar --format=ustar -cf - "$name" | gzip -9 -n > "$DIST/$name.tar.gz")
  echo "tarball $name.tar.gz"

  case "$target" in linux-*) ;; *) continue ;; esac
  [ "$DEB" = 1 ] || continue
  if ! command -v nfpm >/dev/null 2>&1; then
    echo "nfpm not found: no .deb for $target (brew install nfpm, or go install github.com/goreleaser/nfpm/v2/cmd/nfpm@v2.49.0)" >&2
    exit 1
  fi
  case "$target" in linux-x64) darch=amd64 ;; linux-arm64) darch=arm64 ;; esac
  # The .deb runs the system-wide unit from /usr/bin.
  debstage="$DIST/.build/deb/$target"
  rm -rf "$debstage"
  mkdir -p "$debstage"
  cp "$stage/clusty" "$stage/README.txt" "$debstage/"
  sed "s|^ExecStart=.*|ExecStart=/usr/bin/clusty tmux-server|" "$ROOT/packaging/linux/clusty-tmux.service" > "$debstage/clusty-tmux.service"
  sed "s|@BIN@|/usr/bin/clusty|" "$ROOT/packaging/linux/clusty.service.in" > "$debstage/clusty.service"
  cat > "$debstage/postinst" <<'EOF'
#!/bin/sh
set -e
if [ "$1" = "configure" ]; then
  echo "Clusty is installed. As your own user (not root), run:"
  echo "  systemctl --user daemon-reload"
  echo "  systemctl --user enable --now clusty-tmux.service clusty.service"
  echo "  clusty pair"
fi
exit 0
EOF
  out="$DIST/clusty_${VERSION}_${darch}.deb"
  rm -f "$out"
  sed -e "s|@ARCH@|$darch|" -e "s|@VERSION@|$VERSION|" -e "s|@MAINTAINER@|$CLUSTY_DEB_MAINTAINER|" -e "s|@PKG_DIR@|$debstage|g" \
    "$ROOT/packaging/linux/nfpm.yaml" > "$debstage/nfpm.yaml"
  nfpm package --config "$debstage/nfpm.yaml" --packager deb --target "$out" >/dev/null
  echo "deb $(basename "$out")"
done
[ "$found" -gt 0 ] || { echo "no binaries for $VERSION in $DIST (run bun scripts/build-binary.mjs in bridge/)" >&2; exit 1; }

# One checksum file for install.sh, Homebrew and humans.
(cd "$DIST" && rm -f SHA256SUMS && for f in clusty-"$VERSION"-*.tar.gz clusty_"$VERSION"_*.deb Clusty-"$VERSION"-macos-*.dmg; do
  if [ -f "$f" ]; then sha256 "$f"; fi
done > SHA256SUMS)
echo "SHA256SUMS:"
cat "$DIST/SHA256SUMS"
