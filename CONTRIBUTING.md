# Contributing to Clusty

Thanks for helping. Clusty is a phone and watch remote for the terminals and AI coding agents on your computer. Bug reports, fixes, docs, new terminal backends and platform work are all welcome.

## How this repo works

This public repo is published from the maintainer's development repo. You still work here as usual:

1. Fork `TheXik/clusty` and open a pull request against `main`.
2. CI runs the tests on Linux and macOS.
3. Once the PR is reviewed, the maintainer applies it in the development repo and then merges your PR here with "Squash and merge". Your name stays on the commit.
4. Later syncs from the development repo carry your change along.

For anything bigger than a small fix, open an issue first and describe what you want to change. That saves you from building something that clashes with work in progress.

Security problems do not go in issues. See [SECURITY.md](SECURITY.md).

## Set up

| Part | Folder | You need |
|---|---|---|
| Bridge and `clusty` CLI | `bridge/` | Node 24 or newer. tmux and zsh for the tmux tests. Bun 1.4 only to build the standalone binary. |
| Voice agent (Yap Lord) | `agent/` | Node 24 or newer |
| Relay and push workers | `relay/` | Node 24 or newer (tests run in workerd through vitest) |
| iPhone, Apple Watch, widgets | `ios/` | macOS with Xcode 26 (Swift 6.2) and XcodeGen (`brew install xcodegen`) |
| Android app | `android/` | JDK 17 or 21 and the Android SDK, see `android/README.md` |
| macOS menu bar app | `mac/PajamaBridge/` | macOS 14 or newer with Xcode 26 command line tools |
| Chrome extension | `chrome/` | Chrome, loaded unpacked |
| Website | `site/` | Any static file server, for example `python3 -m http.server` |

Many folders and identifiers still use the old code name Pajama (`pajama` CLI, `~/.pajama`, `PajamaBridge`, the `ios/Pajama` target). `clusty` and `pajama` are the same command. Please do not rename these in a PR: the bundle ids and paths are tied to shipped apps.

### Bridge, agent and relay

```sh
npm ci --prefix agent
npm ci --prefix bridge
npm run fetch-proto --prefix bridge   # fetches iTerm2's api.proto, checked against a pinned sha256
npm ci --prefix relay
```

Run your local bridge with `npm run serve --prefix bridge` and pair a phone with `npm run pair --prefix bridge`. To keep it away from a Clusty you already use, point it at its own folder and port: `PAJAMA_HOME=$(mktemp -d) PAJAMA_PORT=17878 npm run serve --prefix bridge`.

### iPhone and Apple Watch

```sh
cd ios
make project   # generates Pajama.xcodeproj from project.yml
make build     # generic device build, no signing
```

`project.yml` names the maintainer's Apple team. To run on your own device, pick your team in Xcode's Signing settings and do not commit that change. The first build asks you to trust the SwiftTerm build plugin, see `ios/README.md`.

### Android

Follow `android/README.md`. Short version: `cd android && ./gradlew assembleDebug testDebugUnitTest`. The app has a demo mode, so you can try most screens without a computer.

### macOS app

```sh
mac/PajamaBridge/build.sh --test   # runs the unit tests, then installs ~/Applications/Clusty.app
```

`mac/PajamaBridge/README.md` shows how to run it against a fake bridge.

## Run the tests

```sh
npm run typecheck --prefix agent && npm test --prefix agent
npm run typecheck --prefix bridge && npm test --prefix bridge
npm run typecheck --prefix relay && npm test --prefix relay && npm run test:client --prefix relay
bash ios/Tests/Protocol/run.sh                       # macOS only, needs Xcode
(cd mac/PajamaBridge && swift test)                  # macOS only
(cd android && ./gradlew testDebugUnitTest)
```

CI (`.github/workflows/ci.yml`) runs the Node, iOS protocol and binary checks. Run the tests for every part you touched before you open the PR.

## Making a change

- Keep a PR to one change. Small PRs get reviewed sooner.
- Add or update tests with the code. Bugs get a test that fails without the fix.
- The bridge and the apps share a wire protocol. If you change a message, update `docs/relay-protocol.md` and the vectors in `protocol-fixtures/`, and keep the iPhone and Android sides in step.
- Anything that touches pairing, signing, keys, approvals or the relay gets extra review. Say in the PR what an attacker could do before and after.
- Never log terminal contents, keys, tokens or push payloads.
- Add a dependency only when it clearly pays for itself, and say why in the PR.
- Match the style of the code around you: TypeScript in strict mode, Swift 6, Kotlin with Compose. Comments say why, in plain words.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org), for example `fix: reconnect after sleep` or `feat: zellij backend`.
- Update the docs (README files, `docs/`, the site's `docs/` page) when behaviour changes.

## Good places to start

- Issues labelled [`good first issue`](https://github.com/TheXik/clusty/labels/good%20first%20issue) and [`help wanted`](https://github.com/TheXik/clusty/labels/help%20wanted).
- Support for another terminal or multiplexer (the bridge already has iTerm2, tmux and its own PTY holder).
- Status hooks for another agent CLI.
- Android: device testing and fixes (it has been tested less than the iPhone app).
- Docs: anything that confused you while setting up is worth a PR.

## Your contribution and the license

Clusty is licensed under the GNU Affero General Public License v3.0 only (see `LICENSE`). By opening a pull request you confirm that you wrote the contribution or have the right to submit it, and you:

1. license it under AGPL-3.0-only, and
2. give the maintainer, Lukáš Hellesch, a perpetual, worldwide, non-exclusive, royalty-free license to use, change and distribute it under other terms as well. This is needed to ship the apps through the App Store and Google Play, whose terms do not fit the AGPL.

If you cannot agree to the second point, say so in the PR and we will find a way.

## Code of conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
