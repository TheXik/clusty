#!/bin/sh
# Clusty installer for macOS and Linux: one binary, no node, no git checkout.
#   curl -fsSL https://clusty.lukashellesch.com/install.sh | sh
#
# What it does: picks the build for this OS and CPU, downloads it from GitHub Releases, checks that
# the release's SHA256SUMS carries a valid signature from the Clusty release key embedded below
# (ssh-keygen -Y verify, so a hijacked GitHub account cannot ship a binary), checks the build's
# SHA-256 against it, installs `clusty` to ~/.local/bin, and on Linux writes the systemd user units
# (it does not start them). Nothing runs as root, nothing outside your home.
#
# Environment:
#   CLUSTY_VERSION=1.2.3      a specific release (default: the latest)
#   CLUSTY_INSTALL_DIR=<dir>  where the binary goes (default: ~/.local/bin)
#   CLUSTY_RELEASES_URL=<url> another release host laid out like GitHub's (used by the tests)
#   CLUSTY_NO_UNITS=1         skip the systemd user units on Linux
set -eu

# The one place that names the release host: the public repo TheXik/clusty.
RELEASES_URL="${CLUSTY_RELEASES_URL:-https://github.com/TheXik/clusty/releases}"

# The release signing key (OpenSSH allowed_signers line). Its private half lives offline on the
# founder's Mac, never on GitHub. Same key: https://clusty.lukashellesch.com/clusty-release.pub
# Fingerprint SHA256:I3DdzwFPev1PCxncD9CjXoQ/izQyfB1wSeSVW613LG4
CLUSTY_RELEASE_SIGNER='clusty-release namespaces="clusty-release" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIKu3W9QZAkHx5A3JFpOMyrlbgTrHJqr6N5ckVFMwC/6'

say() { printf '%s\n' "$*"; }
die() { printf 'clusty install: %s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) die "unsupported OS $(uname -s): Clusty runs on macOS and Linux (on Windows: inside WSL2, see https://clusty.lukashellesch.com/install/#windows)" ;;
esac
[ -n "${CLUSTY_OS:-}" ] && os="$CLUSTY_OS" # tests only
case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=x64 ;;
  *) die "unsupported CPU $(uname -m): builds exist for arm64 and x86_64" ;;
esac
[ -n "${CLUSTY_ARCH:-}" ] && arch="$CLUSTY_ARCH" # tests only
# An Intel build under Rosetta on an Apple silicon Mac: take the native one.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
fi

if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --connect-timeout 20 --max-time 600 --retry 2 -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -q -T 60 -t 2 -O "$2" "$1"; }
else
  die "needs curl or wget"
fi
if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  die "needs sha256sum or shasum to check the download"
fi
command -v ssh-keygen >/dev/null 2>&1 || die "needs ssh-keygen (OpenSSH 8.1 or newer) to check the release signature. Install it (Debian or Ubuntu: sudo apt install openssh-client) and run this again."

tmp="$(mktemp -d 2>/dev/null || mktemp -d -t clusty)"
trap 'rm -rf "$tmp"' EXIT INT TERM

# SHA256SUMS has a fixed name, so "latest" needs no API call: the file names the version.
if [ -n "${CLUSTY_VERSION:-}" ]; then
  base="$RELEASES_URL/download/v${CLUSTY_VERSION#v}"
else
  base="$RELEASES_URL/latest/download"
fi
say "Downloading the checksums from $base ..."
fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS" || die "could not download $base/SHA256SUMS"
fetch "$base/SHA256SUMS.sig" "$tmp/SHA256SUMS.sig" ||
  die "this release has no signature ($base/SHA256SUMS.sig is missing). Refusing to install an unsigned release. Nothing was installed."
printf '%s\n' "$CLUSTY_RELEASE_SIGNER" > "$tmp/allowed_signers"
if ! ssh-keygen -Y verify -f "$tmp/allowed_signers" -I clusty-release -n clusty-release \
  -s "$tmp/SHA256SUMS.sig" < "$tmp/SHA256SUMS" > "$tmp/verify.log" 2>&1; then
  if grep -Eqi 'illegal option|unknown option|usage:' "$tmp/verify.log"; then
    die "this ssh-keygen cannot check signatures (needs OpenSSH 8.1 or newer, see: ssh -V). Nothing was installed."
  fi
  die "the signature on SHA256SUMS does not verify with the Clusty release key. The release may have been tampered with. Nothing was installed."
fi
say "Signature OK (Clusty release key SHA256:I3DdzwFPev1PCxncD9CjXoQ/izQyfB1wSeSVW613LG4)."
line="$(grep -E "  clusty-[0-9A-Za-z.+-]+-$os-$arch\.tar\.gz\$" "$tmp/SHA256SUMS" | head -1 || true)"
[ -n "$line" ] || die "this release has no build for $os-$arch"
want="${line%% *}"
asset="${line##* }"
version="${asset#clusty-}"
version="${version%-"$os"-"$arch".tar.gz}"
printf '%s' "$want" | grep -Eq '^[0-9a-f]{64}$' || die "SHA256SUMS line for $asset is malformed"

say "Downloading $asset ..."
fetch "$base/$asset" "$tmp/$asset" || die "could not download $base/$asset"
got="$(sha256 "$tmp/$asset")"
[ "$got" = "$want" ] || die "checksum mismatch for $asset (expected $want, got $got). Nothing was installed."
say "Checksum OK ($want)."

mkdir -p "$tmp/x"
tar -xzf "$tmp/$asset" -C "$tmp/x"
src="$tmp/x/clusty-$version-$os-$arch"
[ -f "$src/clusty" ] || die "$asset does not contain clusty"

dir="${CLUSTY_INSTALL_DIR:-$HOME/.local/bin}"
mkdir -p "$dir"
# Temp file plus rename: a running clusty keeps its old file, nobody sees half a binary.
cp "$src/clusty" "$dir/.clusty.new.$$"
chmod 755 "$dir/.clusty.new.$$"
mv -f "$dir/.clusty.new.$$" "$dir/clusty"
say "Installed $dir/clusty ($version)."

if [ "$os" = linux ] && [ -z "${CLUSTY_NO_UNITS:-}" ]; then
  units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$units"
  # The tarball's unit runs %h/.local/bin/clusty. Point it at the chosen folder.
  sed "s|^ExecStart=.*|ExecStart=$dir/clusty serve|" "$src/clusty.service" > "$units/clusty.service"
  cp "$src/clusty-tmux.service" "$units/clusty-tmux.service"
  say "Wrote the systemd user units to $units (not started)."
  if command -v systemctl >/dev/null 2>&1; then systemctl --user daemon-reload 2>/dev/null || true; fi
fi

say ""
# Not on PATH yet: name the rc file this shell really reads (zsh never reads ~/.profile), and spell
# the next steps with the full path so they work right now.
clusty=clusty
case ":$PATH:" in
  *":$dir:"*) ;;
  *)
    shown="$dir"
    typed="$dir"
    case "$dir" in
      "$HOME"/*)
        shown="\$HOME${dir#"$HOME"}"
        # shellcheck disable=SC2088 # printed for the user, whose shell expands the ~ when they type it
        typed="~${dir#"$HOME"}"
        ;;
    esac
    clusty="$typed/clusty"
    case "${SHELL:-}" in
      */zsh) rc=.zshrc ;;
      */bash) if [ "$os" = darwin ]; then rc=.bash_profile; else rc=.bashrc; fi ;;
      */fish) rc="" ;;
      *) rc=.profile ;;
    esac
    say "Note: $dir is not on your PATH yet. To add it, run this, then open a new terminal:"
    if [ -z "$rc" ]; then
      say "  fish_add_path $typed"
    else
      say "  echo 'export PATH=\"$shown:\$PATH\"' >> ~/$rc"
    fi
    say "Until then the commands below use the full path."
    say ""
    ;;
esac
wsl=""
if [ "$os" = linux ] && grep -qi microsoft /proc/version 2>/dev/null; then wsl=1; fi
say "Next steps:"
step() { if [ -n "${2:-}" ]; then printf '  %-34s %s\n' "$1" "$2"; else printf '  %s\n' "$1"; fi; }
if [ "$os" = linux ]; then
  command -v tmux >/dev/null 2>&1 || step "sudo apt install tmux" "(the Linux bridge shows your tmux sessions)"
  step "systemctl --user enable --now clusty-tmux.service clusty.service"
  step "loginctl enable-linger \"\$USER\"" "(keeps it running after you log out)"
  if [ -n "$wsl" ]; then
    step "WSL without systemd: run 'tmux -L pajama new-session -d -s main' and keep '$clusty serve' open instead"
  fi
  step "tmux -L pajama attach" "(work here: these windows show up in the app)"
  step "$clusty shims install" "(or: agents you start in any new tab show up)"
else
  step "$clusty serve" "(keep it running, or: $clusty install, to start it at login)"
fi
step "$clusty pair" "(in a second terminal, scan the QR with the Clusty app)"
step "$clusty doctor" "(if something does not work)"
