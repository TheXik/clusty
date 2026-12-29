# Releasing Clusty (Mac app, CLI, Linux packages)

Strangers install the computer side without a git checkout, Node or nvm:

| Channel | What they get | Built by |
|---|---|---|
| `curl -fsSL https://clusty.lukashellesch.com/install.sh \| sh` | `clusty` in `~/.local/bin`, systemd user units on Linux | `site/install.sh` |
| `Clusty-<v>-macos-<arch>.dmg` | the Mac app with `clusty` inside | `mac/PajamaBridge/build.sh --release` |
| `clusty_<v>_<amd64\|arm64>.deb` | `/usr/bin/clusty` plus user units | `packaging/package.sh` (nfpm) |
| `clusty-<v>-<os>-<arch>.tar.gz` | the binary, README, units | `packaging/package.sh` |
| `brew install thexik/tap/clusty` | the CLI formula | `packaging/homebrew/fill.sh` |
| `brew install --cask thexik/tap/clusty` | the Mac app | `packaging/homebrew/fill.sh` |

Releases live in the public repo `TheXik/clusty`, the tap in `TheXik/homebrew-tap`.
Replace it in those three places once the public repo exists.

## How the binary is made

`bridge/scripts/build-binary.mjs` compiles `bridge/src/bin.ts` with `bun build --compile` into one
executable per target: darwin-arm64, darwin-x64, linux-x64, linux-arm64 (x64 uses Bun's baseline build,
no AVX2 needed). It cross-compiles from any host. The binary contains the bridge, the agent package
(Claude Agent SDK JavaScript, bundled from `agent/src`) and the relay client. Repo files the bridge reads at
runtime (hook scripts, status line, the Chrome takeover extension and native host, iTerm2's `api.proto`) are
embedded and looked up by their repo path (`bridge/src/runtime.ts`).

Why Bun, with evidence (2026-12-04, Bun 1.4.2, Node 24.13, this Mac):

- node-pty 1.2.0-beta.19 does not work under Bun: a spawned child exits at once with SIGHUP and no data
  arrives (`node-pty` probe under node: data plus exit code 42, under bun: `exit {"exitCode":0,"signal":1}`).
- Bun's own PTY (`Bun.spawn` with `terminal`) works: data, resize, input and exit code. The binary uses it
  (`bunPtySpawner` in `bridge/src/pty/holder.ts`), node-pty is replaced by a stub at build time. A checkout
  under node keeps node-pty. No native addon ships, so no `disable-library-validation` entitlement.
- Gate: `bridge/test/pty.test.ts` (exact bytes both ways, raw mode, resize, exit code, missing command 127,
  detached holder that outlives the bridge, attach, shims) passes 4 of 4 with `CLUSTY_TEST_BIN` pointing at
  the compiled darwin-arm64 binary. `bridge/test/binary-relay.test.ts` (compiled `clusty serve` relay only,
  pairing, SAS, v2 auth, snapshot, ping, clean SIGINT exit) passes.
- Node's TLS server under Bun with the bridge's self-signed P-256 cert does the TLS 1.3 handshake and the
  WebSocket upgrade on 127.0.0.1. On this Mac a connection to the Tailscale or LAN IP of the compiled binary
  (and of `bun` itself, and of an ad-hoc signed C test server) never got through, while node did. The macOS
  Application Firewall is on here, so the likely cause is that it only lets approved apps accept connections
  (inference, no firewall log line was found). So direct mode on a Mac
  with the firewall on needs the binary to be allowed, which a Developer ID signature does automatically when
  "Automatically allow downloaded signed software" is on (the default). Confidence: MODERATE. Check it on the
  first signed build: pair a phone over Tailscale against the DMG's bridge.

Node SEA was the fallback. It was not needed because Bun passed the gate with its own PTY.

What the binary does not include: the Claude Code binary the Agent SDK can bundle (about 200 MB). Yap Lord
runs the user's installed `claude` (`~/.local/bin/claude` or PATH). Users need Claude Code installed anyway.

Sizes (0.1.0): darwin-arm64 66 MB, darwin-x64 73 MB, linux-x64 85 MB, linux-arm64 85 MB. Tarballs 27 to 38 MB,
debs 38 MB, the arm64 DMG 31 MB.

## Secrets and accounts

| Name | Kind | What | Needed for |
|---|---|---|---|
| `APPLE_DEVELOPER_ID_P12` | secret | base64 of a .p12 with the "Developer ID Application" certificate and its private key | signed Mac app and CLI |
| `APPLE_DEVELOPER_ID_P12_PASSWORD` | secret | the .p12 export password | same |
| `NOTARY_KEY_P8` | secret | base64 of an App Store Connect API key (.p8), role Developer | notarization |
| `NOTARY_KEY_ID` | secret | that key's id | notarization |
| `NOTARY_ISSUER` | secret | the issuer id from App Store Connect, Users and Access, Integrations | notarization |
| `CLUSTY_DEB_MAINTAINER` | variable | `Name <email>` for the .deb (default is a `.invalid` placeholder). The signing Mac never reads it from GitHub: `export` the same value there before signing | .deb metadata |

Without the Apple secrets the release still runs: the DMGs are ad-hoc signed with the hardened runtime and
renamed `-unsigned.dmg`, they get a checksum but no cask. Gatekeeper blocks them on other Macs.

Getting the certificate (founder, once): the Apple Developer Program team Y2JC2VK9VP exists (Apple Distribution
and Apple Development certificates are in the keychain), but there is no "Developer ID Application" certificate.
The Account Holder creates one (Confidence: MODERATE that Admins cannot): developer.apple.com, Certificates, "+", Developer ID Application, upload a
CSR from Keychain Access. Then export it with its key as .p12 and run `base64 -i devid.p12 | pbcopy` for the secret.
For the notary key: App Store Connect, Users and Access, Integrations, App Store Connect API, "+" with role Developer.
Locally, `xcrun notarytool store-credentials clusty-notary` once and `NOTARY_PROFILE=clusty-notary` work as well.

## Release signing (SHA256SUMS.sig)

`install.sh` installs only when the release's `SHA256SUMS` carries a valid signature from the Clusty release key,
then checks the build's SHA-256 against it. A GitHub account or token takeover can replace binaries and
`SHA256SUMS`, but cannot sign, because the private key never touches GitHub. `sign-release.sh` signs only what your
own reviewed commit builds, so a takeover cannot get a swapped file or changed code signed either.

| What | Where |
|---|---|
| Private key (ed25519, passphrase protected) | `~/.clusty-release/release-signing-key` on the founder's Mac, never in a repo or a CI secret |
| Passphrase | macOS login Keychain, service `clusty-release-signing`, account `clusty` |
| Public key | `site/clusty-release.pub` (served at https://clusty.lukashellesch.com/clusty-release.pub) and `CLUSTY_RELEASE_SIGNER` in `site/install.sh` |
| Fingerprint | `SHA256:I3DdzwFPev1PCxncD9CjXoQ/izQyfB1wSeSVW613LG4` |
| Signature format | OpenSSH `ssh-keygen -Y sign`, namespace `clusty-release`, identity `clusty-release` |

Public key:

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIKu3W9QZAkHx5A3JFpOMyrlbgTrHJqr6N5ckVFMwC/6 clusty-release
```

`scripts/sign-release.sh <tag>` downloads `SHA256SUMS` from the draft release and checks every line names an asset of
that release. Then it builds the version again on this Mac from the commit you reviewed (`--commit`, default `HEAD`,
committed files only) and refuses to sign unless every listed file is proven (`scripts/compare-release.py`):

- tarballs and .debs: the same names, modes, install scripts and bytes as the local build. Odd archives (a name twice,
  links, extension records, bytes after the end) are refused, because tar and dpkg may read them differently. The programs come
  out byte-identical on GitHub's runner and on a Mac (checked with 0.1.8), as long as the Bun version is the one in
  `release.yml`, which the script checks
- DMGs: the same file as in `dist/`, where you built and notarized them. The `-unsigned.dmg` files from CI are never
  proven, so take them out of the draft and out of `SHA256SUMS`
- the APK: the same file as the newest `clusty-android-<version>.apk` in `~/.clusty-release/`

`--prove-only` does just that and signs nothing. With `--check-assets` every uploaded asset must match too. After that
it shows the file, signs it (the passphrase goes from the Keychain to `ssh-keygen` through an askpass helper), verifies the
signature with the key embedded in `install.sh`, and uploads `SHA256SUMS.sig`. It refuses a published release
(unless `--allow-published`) and never replaces an existing `SHA256SUMS.sig`.

Anyone can check a release by hand (OpenSSH 8.1 or newer):

```sh
printf 'clusty-release namespaces="clusty-release" %s\n' "$(cut -d' ' -f1,2 clusty-release.pub)" > allowed_signers
ssh-keygen -Y verify -f allowed_signers -I clusty-release -n clusty-release -s SHA256SUMS.sig < SHA256SUMS
shasum -a 256 -c SHA256SUMS --ignore-missing
```

Back up the key file and the Keychain item together. Losing them means a new key, a new `install.sh` and
`clusty-release.pub`, and releases signed by the old key stop installing with the new script. A leaked key: make a
new one (`scripts/sign-release.sh --init-key` after moving the old file away and deleting the Keychain item), ship the
new `install.sh`, and re-sign the current release. `scripts/test-install.sh` (CI job `install-script`) checks that
`install.sh` embeds `site/clusty-release.pub` and refuses tampered, unsigned or foreign-signed releases, a version
other than the one asked for, and an older version than the installed one.

Note: `ssh-keygen` must be installed where `install.sh` runs. Minimal Linux images without `openssh-client` get a
clear error telling them to install it.

## Immutable releases (GitHub setting)

With immutable releases on, a published release's assets and tag cannot be changed or deleted, by anyone, including a
stolen token. Assets can still be added while the release is a draft, which is when `sign-release.sh` runs.
Turn it on once per repo (repo admin):

```sh
gh api -X PUT repos/TheXik/clusty/immutable-releases
gh api repos/TheXik/clusty/immutable-releases   # {"enabled":true,...}
```

Or in the repo settings on GitHub (the releases section). `release.yml` uploads
without `--clobber` as well, so a rerun never replaces an asset: delete the draft release and rerun instead.

The ruleset "release tags" on TheXik/clusty blocks moving and deleting `v*` tags, for admins too. A tag with a mistake
is not reused: raise the version and tag again.

## Dependency install scripts

The release build and the compiled-binary CI gate install with `scripts/ci-install.sh`: `npm ci --ignore-scripts`
for `agent/` and `bridge/`, so no dependency's install script runs on the build runner. It then runs the bridge's
own `link-relay-deps.mjs` by hand and checks node-pty: the version and sha512 in `bridge/package-lock.json` must equal
the pin in the script, and the prebuilt addon for the runner (shipped in that npm tarball for darwin-arm64,
darwin-x64, linux-x64, linux-arm64) must load and run a child in a PTY. The binary itself contains no node-pty (a
stub replaces it). Bumping node-pty means updating the pin in `scripts/ci-install.sh` on purpose.

## Release steps

1. Set the version in `bridge/package.json` (the app, the binary and the packages read it from the tag in CI).
2. Tag and push: `git tag v0.2.0 && git push origin v0.2.0`.
3. `release.yml` runs: binaries (Ubuntu, all four targets), gate (pty and relay end to end against the
   linux-x64, linux-arm64 and darwin-arm64 binaries), mac (sign and notarize the macOS CLI binaries, build both
   DMGs, notarize and staple them), publish (tarballs, debs, SHA256SUMS, Homebrew files, upload to a draft
   GitHub Release, never replacing an existing asset).
4. Sign the draft on the founder's Mac, in a checkout of the commit you reviewed: `scripts/sign-release.sh v0.2.0
   --check-assets`. It rebuilds, compares and uploads `SHA256SUMS.sig`. Without it `install.sh` refuses the release.
5. Open the draft release, check the assets (`SHA256SUMS.sig` must be there) and the notes, publish it.
   `install.sh` follows `latest` from now on.
6. Homebrew: download the `homebrew` artifact of the run and copy `Formula/clusty.rb` and `Casks/clusty.rb` into
   the tap repo `TheXik/homebrew-tap`, commit there.
7. Smoke test on a clean Mac and a clean Ubuntu box: `curl -fsSL https://clusty.lukashellesch.com/install.sh | sh`
   (it must print `Signature OK`), `clusty doctor`, `clusty pair`.

The same by hand on a Mac (no upload):

```sh
sh scripts/ci-install.sh && cd bridge && npm run fetch-proto
bun scripts/build-binary.mjs --version 0.2.0              # dist/clusty-0.2.0-* (needs bun)
CLUSTY_TEST_BIN=$PWD/../dist/clusty-0.2.0-darwin-arm64 node --test test/pty.test.ts test/binary-relay.test.ts
cd .. && bash packaging/macos/sign-cli.sh 0.2.0           # no-op without a Developer ID
bash mac/PajamaBridge/build.sh --release --arch arm64 --version 0.2.0
bash mac/PajamaBridge/build.sh --release --arch x86_64 --version 0.2.0
sh packaging/package.sh --version 0.2.0                   # needs nfpm for the debs (brew install nfpm)
sh packaging/homebrew/fill.sh --version 0.2.0
```

## Costs

| Item | Cost | Confidence |
|---|---|---|
| Apple Developer Program (Developer ID signing, notarization) | 99 USD per year, already paid if team Y2JC2VK9VP is active | HIGH |
| GitHub Actions | free for public repos. Private repos use plan minutes, macOS minutes count at a higher rate than Linux (check current GitHub pricing before making the repo private) | MODERATE |
| arm64 Linux runner (`ubuntu-24.04-arm`) | free for public repos, check the plan for private ones, else drop that gate row | MODERATE |
| Homebrew tap, nfpm, Bun, Sparkle | free | HIGH |
| Release hosting | GitHub Releases, free | HIGH |

## Things the founder should decide or check

- License of what ships inside the binary. It embeds iTerm2's `api.proto` (iTerm2 is GPL, the repo downloads it on
  purpose instead of vendoring it) and bundles `relay/client` (AGPL-3.0-only in `relay/package.json`). Bun links
  JavaScriptCore (LGPL). Confirm the distribution terms before the first public release. Confidence that this needs
  a decision: HIGH. Not legal advice.
- Default Linux backend is tmux (`apt install tmux`, the `clusty-tmux.service` unit). `PAJAMA_BACKEND=pty` is the
  alternative without tmux.
- The Linux binaries need glibc (no Alpine or musl build).
- Hooks, the status line and the Chrome takeover pin the path of the binary that installed them. Mac app and
  install.sh paths are stable. After `brew upgrade clusty`, `clusty hooks install` must run again (the formula
  caveats say so).
- In the binary, `clusty` doubles as the script runner for the installed hook and native host copies
  (`clusty <abs path>.mjs`), so the hook peer check accepts argv[0] ending in `/clusty` next to `/node`.

## Updates (Sparkle): not added yet

Not cheap with the current build: the app is a plain `swift build` plus `build.sh`, with no Xcode embed phase, and
Sparkle 2 needs its framework, XPC services and `Autoupdate` helper copied into `Contents/Frameworks` and signed
inside out, all of which only makes sense with a Developer ID. Plan for when the certificate exists:

1. `Package.swift`: dependency `https://github.com/sparkle-project/Sparkle` from 2.x, product `Sparkle` on the
   PajamaBridge target. A "Check for Updates…" menu item with `SPUStandardUpdaterController`.
2. `build.sh --release`: copy `Sparkle.framework` from the build products into `Contents/Frameworks`, add the rpath
   `@executable_path/../Frameworks`, sign its XPC services, `Autoupdate` and `Updater.app`, then the framework,
   then `clusty`, then the app.
3. `generate_keys` once: the EdDSA public key goes into Info.plist as `SUPublicEDKey`, the private key becomes the
   CI secret `SPARKLE_ED_PRIVATE_KEY`. `SUFeedURL` = `https://clusty.lukashellesch.com/appcast.xml`.
4. `release.yml`: after notarization, `generate_appcast` over the DMGs (signed with the private key), publish
   `appcast.xml` with the site. One appcast item per arch, or one universal DMG later.

## Android APK (sideload)

The signed APK ships as `clusty-android.apk` on the GitHub release. Strangers sideload it, no Play Store.

- Keystore: `~/.clusty-release/android-release.jks` on the founder's Mac, outside the repo (RSA 4096, alias
  `clusty`, valid 30 years). Its password is in the macOS login Keychain, item `clusty-android-release`, account
  `clusty`. Back up the keystore and the password together somewhere safe: losing either means every user has to
  uninstall before they can install an update signed with a new key.
- `android/app/build.gradle.kts` reads the signing values from environment variables or from Gradle properties
  in `~/.gradle/gradle.properties` (never in the repo): `CLUSTY_RELEASE_STORE_FILE` / `clusty.release.storeFile`,
  `CLUSTY_RELEASE_STORE_PASSWORD` / `clusty.release.storePassword`, optional `CLUSTY_RELEASE_KEY_ALIAS`
  (default `clusty`) and `CLUSTY_RELEASE_KEY_PASSWORD` (default the store password). Without them the release
  build is unsigned (`app-release-unsigned.apk`) and the debug build is unchanged.
- Version: `versionCode` and `versionName` in `android/app/build.gradle.kts`. Raise `versionCode` on every release.

Build and check (JDK 21, Android SDK path in `android/local.properties`):

```sh
cd android
export JAVA_HOME=$(brew --prefix openjdk@21)/libexec/openjdk.jdk/Contents/Home
export CLUSTY_RELEASE_STORE_FILE=$HOME/.clusty-release/android-release.jks
export CLUSTY_RELEASE_STORE_PASSWORD=$(security find-generic-password -s clusty-android-release -a clusty -w)
./gradlew testDebugUnitTest assembleRelease
BT=$(sed -n 's/^sdk.dir=//p' local.properties)/build-tools/37.0.0
$BT/apksigner verify --verbose --print-certs app/build/outputs/apk/release/app-release.apk
mkdir -p build && cp app/build/outputs/apk/release/app-release.apk build/clusty-android.apk
shasum -a 256 build/clusty-android.apk
```

Keep a copy as `~/.clusty-release/clusty-android-<version>.apk` (`sign-release.sh` compares with it), upload
`clusty-android.apk` to the release and add its line to `SHA256SUMS` before signing. After publishing, change the
version in the APK links and the SHA-256 on the site: `site/install/index.html`, `site/docs/index.html` and
`site/agent-setup.md`. The links name a version on purpose: a release published by somebody else would become
`latest`. The SHA-256 of the signing certificate is on the install page and stays the same. Release builds run R8
(minify and resource shrinking) with the keep rules in `android/app/proguard-rules.pro`.
