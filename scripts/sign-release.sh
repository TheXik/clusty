#!/usr/bin/env bash
# Signs a release's SHA256SUMS with the offline release key and uploads SHA256SUMS.sig, so a GitHub
# account or token takeover cannot ship a binary that site/install.sh accepts. Runs on the founder's
# Mac only: the private key and its passphrase never leave it (docs/RELEASING.md, "Signing").
#
#   scripts/sign-release.sh <tag> [--repo TheXik/clusty] [--dist <dir>] [--check-assets] [--yes]
#                                 [--allow-published] [--commit <ref>] [--prove-only]
#       Downloads SHA256SUMS from the (draft) release, builds the same version again on this Mac from
#       your own reviewed commit, and refuses to sign unless every listed file is proven: the tarballs and
#       .debs hold exactly what that commit builds (scripts/compare-release.py), a DMG is the one in dist/,
#       the APK is the newest one in ~/.clusty-release. Then signs it, verifies the signature with the key that
#       site/install.sh embeds, and uploads SHA256SUMS.sig. Never replaces an asset. Needs bun and nfpm.
#       --commit <ref>     the reviewed commit in this repo (default HEAD), committed files only
#       --prove-only       stop after the proof, sign and upload nothing
#       --dist <dir>       where the locally built DMGs are (default <repo>/dist)
#       --check-assets     also compare every listed asset with GitHub's stored sha256 digest (no download)
#       --yes              do not ask before signing
#       --allow-published  sign a release that is already published (an older, unsigned one)
#   scripts/sign-release.sh --sign-file <file>
#       Signs a local file into <file>.sig and verifies it the same way (no GitHub). For checks.
#   scripts/sign-release.sh --init-key
#       Once: makes the ed25519 key ~/.clusty-release/release-signing-key with a random passphrase
#       kept in the login Keychain (service clusty-release-signing, account clusty). Refuses to
#       overwrite either. Prints the public key, which goes into site/clusty-release.pub and install.sh.
#
# The signature is OpenSSH's (ssh-keygen -Y sign, namespace clusty-release): users check it with the
# ssh-keygen they already have. The passphrase goes from the Keychain to ssh-keygen through an
# askpass helper, never through argv, a file or the terminal.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KEY_DIR="$HOME/.clusty-release"
KEY="$KEY_DIR/release-signing-key"
SERVICE="clusty-release-signing"
ACCOUNT="clusty"
NAMESPACE="clusty-release"
IDENTITY="clusty-release"
INSTALL_SH="$ROOT/site/install.sh"
PUB_FILE="$ROOT/site/clusty-release.pub"

say() { printf '%s\n' "$*"; }
die() { printf 'sign-release: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "needs $1${2:+ ($2)}"; }

tmp="$(mktemp -d)"
chmod 700 "$tmp"
trap 'rm -rf "$tmp"' EXIT INT TERM

# An askpass helper that prints the passphrase from the Keychain. ssh-keygen runs it instead of
# reading the terminal (SSH_ASKPASS_REQUIRE=force, OpenSSH 8.4+).
askpass() {
  cat > "$tmp/askpass" <<EOF
#!/bin/sh
exec /usr/bin/security find-generic-password -s '$SERVICE' -a '$ACCOUNT' -w
EOF
  chmod 700 "$tmp/askpass"
}
with_pass() { SSH_ASKPASS="$tmp/askpass" SSH_ASKPASS_REQUIRE=force DISPLAY="${DISPLAY:-none}" "$@" < /dev/null; }

init_key() {
  need security "macOS Keychain"
  need ssh-keygen
  need openssl
  [ ! -e "$KEY" ] || die "$KEY exists already, refusing to replace the release key"
  if security find-generic-password -s "$SERVICE" -a "$ACCOUNT" >/dev/null 2>&1; then
    die "the Keychain already has an item $SERVICE/$ACCOUNT, refusing to replace it"
  fi
  mkdir -p "$KEY_DIR"
  chmod 700 "$KEY_DIR"
  # The passphrase goes to the Keychain on stdin (printf is a builtin, so it is never in argv).
  local pass
  pass="$(openssl rand -base64 32)"
  printf 'add-generic-password -s "%s" -a "%s" -l "Clusty release signing key passphrase" -w "%s"\n' \
    "$SERVICE" "$ACCOUNT" "$pass" | security -i >/dev/null
  pass=""
  security find-generic-password -s "$SERVICE" -a "$ACCOUNT" >/dev/null 2>&1 || die "could not store the passphrase in the Keychain"
  askpass
  with_pass ssh-keygen -q -t ed25519 -C "$IDENTITY" -f "$KEY"
  chmod 600 "$KEY"
  # The key must be encrypted: an empty passphrase must not open it.
  if ssh-keygen -y -P '' -f "$KEY" >/dev/null 2>&1; then die "the new key has no passphrase, delete $KEY and retry"; fi
  say "Made $KEY (passphrase in the Keychain, $SERVICE/$ACCOUNT)."
  say "Public key (put it into site/clusty-release.pub and CLUSTY_RELEASE_SIGNER in site/install.sh):"
  cat "$KEY.pub"
  ssh-keygen -l -f "$KEY.pub"
  say "Back up $KEY and the Keychain item together. Losing them means a new key and a new install.sh."
}

# The allowed_signers line site/install.sh embeds. Signing with any other key would ship a release
# that every installer refuses, so the key is checked against it before and after signing.
embedded_signer() {
  sed -n "s/^CLUSTY_RELEASE_SIGNER='\(.*\)'\$/\1/p" "$INSTALL_SH"
}

check_key_matches() {
  local line key_in_sh key_local key_pub
  line="$(embedded_signer)"
  [ -n "$line" ] || die "no CLUSTY_RELEASE_SIGNER line in $INSTALL_SH"
  key_in_sh="$(printf '%s\n' "$line" | awk '{print $(NF-1), $NF}')"
  [ -f "$KEY.pub" ] || die "missing $KEY.pub"
  key_local="$(awk '{print $1, $2}' "$KEY.pub")"
  [ -f "$PUB_FILE" ] || die "missing $PUB_FILE"
  key_pub="$(awk '{print $1, $2}' "$PUB_FILE")"
  [ "$key_in_sh" = "$key_local" ] || die "the key in $INSTALL_SH is not $KEY.pub"
  [ "$key_pub" = "$key_local" ] || die "$PUB_FILE is not $KEY.pub"
  printf '%s\n' "$line" > "$tmp/allowed_signers"
}

sign_file() {
  local file="$1"
  need ssh-keygen
  need security "macOS Keychain"
  [ -f "$KEY" ] || die "missing $KEY (run scripts/sign-release.sh --init-key once)"
  check_key_matches
  rm -f "$file.sig"
  askpass
  with_pass ssh-keygen -q -Y sign -f "$KEY" -n "$NAMESPACE" "$file" >/dev/null 2>&1 || die "ssh-keygen could not sign $file"
  [ -s "$file.sig" ] || die "no signature was written"
  # The same check install.sh does.
  ssh-keygen -Y verify -f "$tmp/allowed_signers" -I "$IDENTITY" -n "$NAMESPACE" -s "$file.sig" < "$file" >/dev/null 2>&1 \
    || die "the new signature does not verify with the key in install.sh"
  say "Signed $file -> $file.sig (verified with the key in site/install.sh)."
}

sum_of() { shasum -a 256 "$1" | cut -d' ' -f1; }

# prove_release <tag> <repo> <dist> <commit>: every file in $tmp/rel/SHA256SUMS comes from the reviewed
# commit or from this Mac. GitHub's own tag, build and digests are never trusted for this.
prove_release() {
  local tag="$1" repo="$2" dist="$3" ref="$4" version="${1#v}"
  local commit bun_want src="$tmp/src" name want apk run
  need bun
  need nfpm "brew install nfpm"
  need python3
  need npm
  commit="$(git -C "$ROOT" rev-parse --verify --quiet "$ref^{commit}")" || die "no commit $ref in $ROOT"
  say "Building $version again from $(git -C "$ROOT" log -1 --format='%h "%s"' "$commit"), about a minute ..."
  mkdir -p "$src"
  git -C "$ROOT" archive "$commit" | tar -xf - -C "$src"
  # Another Bun makes another binary, so it has to be the one the release workflow uses.
  bun_want="$(sed -n 's/^  BUN_VERSION: "\(.*\)"$/\1/p' "$src/.github/workflows/release.yml")"
  [ "$(bun --version)" = "$bun_want" ] || die "release.yml builds with bun $bun_want, this Mac has $(bun --version)"
  (
    cd "$src"
    sh scripts/ci-install.sh
    npm run fetch-proto --prefix bridge
    (cd bridge && bun scripts/build-binary.mjs --version "$version")
    sh packaging/package.sh --version "$version"
  ) > "$tmp/build.log" 2>&1 || { tail -20 "$tmp/build.log" >&2; die "the build from $commit failed"; }

  # The packages come from the workflow run, so the public download count stays real. Where they come from
  # does not matter: compare-release.py takes only files that match SHA256SUMS.
  run="$(gh run list --repo "$repo" --workflow release.yml --branch "$tag" --status success --limit 1 --json databaseId --jq '.[].databaseId' || true)"
  [ -z "$run" ] || gh run download "$run" --repo "$repo" --name packages --dir "$tmp/packages" >/dev/null 2>&1 || true
  while read -r want name; do
    case "$name" in
      *.tar.gz | *.deb)
        if [ -f "$tmp/packages/$name" ] && [ "$(sum_of "$tmp/packages/$name")" = "$want" ]; then
          mv "$tmp/packages/$name" "$tmp/rel/$name"
        else
          gh release download "$tag" --repo "$repo" --pattern "$name" --dir "$tmp/rel" >/dev/null || die "could not download $name"
        fi
        ;;
      # Only the newest app: an older one is genuine too, but going back to it is not an update.
      clusty-android.apk)
        apk="$(find "$KEY_DIR" -maxdepth 1 -name 'clusty-android-*.apk' | sort -V | tail -1)"
        if [ -n "$apk" ]; then say "The APK has to be $(basename "$apk")."; cp "$apk" "$src/dist/$name"; fi
        ;;
      "Clusty-$version-macos-"*.dmg) if [ -f "$dist/$name" ]; then cp "$dist/$name" "$src/dist/$name"; fi ;;
    esac
  done < "$tmp/rel/SHA256SUMS"
  python3 -I "$ROOT/scripts/compare-release.py" "$tmp/rel" "$src/dist" || die "$tag is not what $commit builds, nothing signed"
}

sign_release() {
  local tag="$1" repo="$2" dist="$3" check_assets="$4" yes="$5" allow_published="$6" commit="$7" prove_only="$8"
  need gh "GitHub CLI"
  need shasum
  local is_draft
  is_draft="$(gh release view "$tag" --repo "$repo" --json isDraft --jq '.isDraft')" || die "no release $tag in $repo"
  if [ "$is_draft" != true ] && [ "$allow_published" != 1 ] && [ "$prove_only" != 1 ]; then
    die "$tag is already published. Sign the draft before publishing it, or pass --allow-published for an older release."
  fi
  local names
  names="$(gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name')" || die "could not list the assets of $tag"
  grep -qx 'SHA256SUMS' <<< "$names" || die "$tag has no SHA256SUMS asset yet"
  if grep -qx 'SHA256SUMS.sig' <<< "$names" && [ "$prove_only" != 1 ]; then
    die "$tag already has SHA256SUMS.sig. Assets are never replaced: delete it on GitHub first if it is really wrong."
  fi

  mkdir -p "$tmp/rel"
  gh release download "$tag" --repo "$repo" --pattern SHA256SUMS --dir "$tmp/rel" >/dev/null || die "could not download SHA256SUMS"
  local sums="$tmp/rel/SHA256SUMS"
  [ -s "$sums" ] || die "SHA256SUMS is empty"
  # Every loop below reads whole lines: a last line without an end would be signed but never looked at.
  [ "$(tail -c 1 "$sums" | wc -l | tr -d ' ')" = 1 ] || die "the last line of SHA256SUMS has no end"
  # Every line: a sha256, two spaces, a plain file name that is an asset of this release.
  local bad listed=0 line want name digest
  bad="$(grep -Evx '[0-9a-f]{64}  [0-9A-Za-z._+-]+' "$sums" || true)"
  [ -z "$bad" ] || die "SHA256SUMS has malformed lines: $bad"
  while IFS= read -r line; do
    name="${line##* }"
    listed=$((listed + 1))
    grep -qxF "$name" <<< "$names" || die "SHA256SUMS lists $name, which is not an asset of $tag"
  done < "$sums"
  say "SHA256SUMS lists $listed files."
  local uncovered
  awk '{print $2}' "$sums" > "$tmp/listed"
  uncovered="$(printf '%s\n' "$names" | grep -vxE 'SHA256SUMS(\.sig)?' | grep -vxF -f "$tmp/listed" | tr '\n' ' ' || true)"
  [ -z "$uncovered" ] || say "Note: these assets are not in SHA256SUMS, so install.sh never trusts them: $uncovered"

  if [ "$check_assets" = 1 ]; then
    # GitHub stores a sha256 digest per asset. Compare against that instead of downloading: a download
    # bumps the public download count, which should only count real users (Slack #clusty alerts).
    # An asset without a digest is downloaded once as before.
    gh api "repos/$repo/releases?per_page=100" --jq ".[] | select(.tag_name == \"$tag\") | .assets[] | \"\(.name) \(.digest // \"\")\"" \
      > "$tmp/digests" || die "could not read the asset digests of $tag"
    mkdir -p "$tmp/assets"
    while IFS= read -r line; do
      want="${line%% *}"
      name="${line##* }"
      digest="$(awk -v n="$name" '$1 == n {print $2}' "$tmp/digests")"
      if [ -n "$digest" ]; then
        [ "$digest" = "sha256:$want" ] || die "the uploaded $name does not match SHA256SUMS (GitHub digest $digest)"
        continue
      fi
      gh release download "$tag" --repo "$repo" --pattern "$name" --dir "$tmp/assets" >/dev/null || die "could not download $name"
      [ "$(sum_of "$tmp/assets/$name")" = "$want" ] || die "the uploaded $name does not match SHA256SUMS"
      rm -f "$tmp/assets/$name"
    done < "$sums"
    say "Every uploaded asset matches SHA256SUMS."
  fi

  prove_release "$tag" "$repo" "$dist" "$commit"
  if [ "$prove_only" = 1 ]; then return; fi

  say ""
  cat "$sums"
  say ""
  if [ "$yes" != 1 ]; then
    printf 'Sign these %s lines for %s (%s)? [y/N] ' "$listed" "$tag" "$repo"
    local answer=""
    read -r answer < /dev/tty || true
    case "$answer" in y | Y | yes) ;; *) die "not signed" ;; esac
  fi
  sign_file "$sums"
  gh release upload "$tag" "$sums.sig" --repo "$repo" >/dev/null || die "upload of SHA256SUMS.sig failed"
  say "Uploaded SHA256SUMS.sig to $tag. Check the release, then publish it."
}

main() {
  [ $# -gt 0 ] || die "usage: scripts/sign-release.sh <tag> | --sign-file <file> | --init-key"
  case "$1" in
    --init-key) init_key; return ;;
    --sign-file)
      [ -n "${2:-}" ] && [ -f "$2" ] || die "usage: scripts/sign-release.sh --sign-file <file>"
      sign_file "$2"
      return
      ;;
    -*) die "unknown option $1" ;;
  esac
  local tag="$1" repo="TheXik/clusty" dist="$ROOT/dist" check_assets=0 yes=0 allow_published=0 commit=HEAD prove_only=0
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --repo) repo="${2:?--repo needs owner/name}"; shift 2 ;;
      --dist) dist="${2:?--dist needs a folder}"; shift 2 ;;
      --check-assets) check_assets=1; shift ;;
      --yes) yes=1; shift ;;
      --allow-published) allow_published=1; shift ;;
      --commit) commit="${2:?--commit needs a commit}"; shift 2 ;;
      --prove-only) prove_only=1; shift ;;
      *) die "unknown option $1" ;;
    esac
  done
  grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.]+)?$' <<< "$tag" || die "bad tag $tag (like v1.2.3)"
  sign_release "$tag" "$repo" "$dist" "$check_assets" "$yes" "$allow_published" "$commit" "$prove_only"
}

main "$@"
