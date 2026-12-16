# Clusty

An iPhone, Apple Watch and Android remote for the terminals and AI coding agents on your computer. See every tab, get a push when an agent waits, and approve its requests from your phone.

Website: https://clusty.lukashellesch.com

## Install

```sh
curl -fsSL https://clusty.lukashellesch.com/install.sh | sh
clusty setup
```

`clusty setup` picks the mode for your terminal (iTerm2, tmux, or any other terminal through the shell shims), installs the status hooks of the agent CLIs it finds, starts the bridge at login and shows the pairing QR. Scan it with the Clusty app. Safe to run again. Manual steps and the terminals table: https://clusty.lukashellesch.com/docs/#terminals

Many folders and identifiers still use the project's earlier code name, Pajama (`pajama` CLI, `~/.pajama`, `PajamaBridge`). `clusty` and `pajama` are the same command.

## What is in this repo

| Folder | What it is |
|---|---|
| `bridge/` | The computer side: the `clusty` CLI and server (Node and TypeScript). Talks to iTerm2, tmux or its own PTY holder and serves the phone. |
| `agent/` | Yap Lord, the voice orchestrator the bridge runs (Claude Agent SDK). See `agent/README.md`. |
| `ios/` | iPhone app, Apple Watch app and widgets (SwiftUI, XcodeGen). See `ios/README.md`. |
| `android/` | The Android app (Kotlin, Jetpack Compose). See `android/README.md`. |
| `mac/PajamaBridge/` | The macOS menu bar app that starts the bridge. See `mac/PajamaBridge/README.md`. |
| `relay/` | Hosted relay and push workers (Cloudflare Workers) and the shared relay client. See `relay/README.md`. |
| `chrome/` | The browser extension used for taking over one Chrome tab from the phone. |
| `protocol-fixtures/` | Shared wire test vectors for the bridge and the apps. |
| `packaging/` | Homebrew, Linux and macOS packaging. Release steps are in `docs/RELEASING.md`. |
| `site/` | The website. |
| `design/` | Icons, the Clusty mascot renders and brand notes. |
| `docs/` | Protocol and release docs. |

## Run the tests

```sh
npm ci --prefix agent && npm test --prefix agent
npm ci --prefix bridge && npm run fetch-proto --prefix bridge && npm test --prefix bridge
npm ci --prefix relay && npm test --prefix relay
```

The CI workflow in `.github/workflows/ci.yml` runs the same steps on Linux and macOS.

## Contributing

Pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to set up each part, run the tests and get a change merged. Report security problems privately, see [SECURITY.md](SECURITY.md).

## License

Clusty is licensed under the GNU Affero General Public License v3.0 only (AGPL-3.0-only), see `LICENSE`. The iTerm2 API protocol file that the build fetches keeps its upstream license.
