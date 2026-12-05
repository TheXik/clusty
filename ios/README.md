# Pajama iOS

iPhone app, watch app, Live Activity widget. XcodeGen project (`project.yml`). The generated `Pajama.xcodeproj` is never committed.

## Build

```sh
make project   # xcodegen
make build     # generic iOS device build, no signing
```

### One-time: trust the SwiftTerm plugin

SwiftTerm (pinned exactly in `project.yml`) ships a build-tool plugin, `SwiftTermBuildInfoPlugin`. Xcode refuses to run a package plugin until you trust it, so on a fresh machine `make build` fails at "Validate plug-in SwiftTermBuildInfoPlugin". The Makefile stays strict on purpose: it never passes `-skipPackagePluginValidation`.

1. `make open`
2. Build once in Xcode (Cmd-B). When Xcode asks about `SwiftTermBuildInfoPlugin`, choose **Trust & Enable**.
3. `make build` works from then on.

When the SwiftTerm pin in `project.yml` changes, read the plugin's source in the new version before you trust it again. Xcode asks again because the plugin's fingerprint changed.

## Checks (no simulator)

| Command | What it proves |
|---|---|
| `Tests/Protocol/run.sh` | The app's pairing and signing code is byte-exact with the bridge: PLAN test vector (pair MAC, SAS 778606), plus pair frame, SAS, auth, approval and `mac.challenge` signatures, all verified with `bridge/src/server/auth.ts`. Offline. |
| `Tests/Bridge/run.sh` | The app's Net, Pairing and Security code with software keys against a real bridge (throwaway `PAJAMA_HOME`, port 7897 or `$PAJAMA_IOS_E2E_PORT`): pair, SAS typed on the Mac, auth, snapshot, a PAJAMA-TEST tab and group, frames, input, `requireClaude` refusal. Needs iTerm2 and Tailscale running. Touches only the tab it creates. |
| `PajamaWatch/Tests/run.sh` | The watch link's pure code (approval book, quick reply gate, wire format). |

Keys sit behind `SigningKey` (`Security/WireSign.swift`): `DeviceKey` is the Secure Enclave key on a device, and `SoftwareSigningKey` is used in the simulator and the checks. The signed strings live in `WireMessage`.
