# Clusty for Android

The Android twin of the iPhone app in `ios/Pajama`. Native Kotlin and Jetpack Compose (Material 3, dark),
one `app` module. It pairs with the Clusty bridge on a computer and shows its terminals, lets you type into
them, start Claude, and answer the assistant's approval requests with a fingerprint or face unlock.

## Build

Needs a JDK 17 or 21 and the Android SDK with `platforms;android-37.2` (termlib 0.4.0 and Compose 1.13
require compileSdk 37.1 or later). Nothing else: no emulator image, no Android Studio.

```
brew install openjdk@21
brew install --cask android-commandlinetools
sdkmanager "platform-tools" "platforms;android-37.2" "build-tools;37.0.0"
cd android
echo "sdk.dir=$(brew --prefix)/share/android-commandlinetools" > local.properties
JAVA_HOME=$(brew --prefix openjdk@21)/libexec/openjdk.jdk/Contents/Home ./gradlew assembleDebug testDebugUnitTest
```

The debug APK lands in `app/build/outputs/apk/debug/app-debug.apk`. Install it with
`adb install -r app/build/outputs/apk/debug/app-debug.apk`.

`gradle.properties` caps the Gradle JVM at 2 GB and runs the Kotlin compiler in the same process, so the build
fits an 8 GB machine.

Toolchain as built (2026-12-04): Gradle 9.9.3 (wrapper, checksum pinned), AGP 9.5.3 with built-in Kotlin,
Kotlin 2.4.21, Compose BOM 2026.12.00, minSdk 28, targetSdk 37, compileSdk 37.2.

The debug APK is about 98 MB: unminified, BouncyCastle, the bundled ML Kit model and termlib's native
library for four ABIs. A release App Bundle with R8 ships only the phone's own ABI.

## Run

- **Demo, no computer:** open the app, tap **Try the demo**. Sample tabs in nested groups, live fake Claude
  screens, a sample approval after a few seconds, and working group changes (one Ghostty tab shows the
  any-terminal rules). Nothing leaves the phone and nothing is stored.
- **Real computer:** run `clusty pair` on the computer and scan the QR.
  - `pajama://pair?...` codes are **direct mode** (v1): `wss://<magicdns>:7878/v1`, the bridge's self-signed
    certificate pinned by its SHA-256 (the phone and the computer need Tailscale on the same account).
  - `clusty://pair?v=2&...` codes go through the **relay** (v2, docs/relay-protocol.md): Noise XK end to end,
    no Tailscale.
  - The phone shows a 6-digit code. Type it on the computer, then tap **I typed it on my computer**.

## What is done

| Area | State |
|---|---|
| Project | Gradle Kotlin DSL, version catalog, wrapper. App name Clusty, `applicationId` from one constant (`clusty.applicationId` in `gradle.properties`, placeholder `dev.clusty.app`). Night theme and sky blue accent from `ios/Pajama/Design/Theme.swift`, the six Clusty cloud PNGs, adaptive launcher icon. |
| Protocol v1 | kotlinx.serialization models for hello, tree (nested groups, accounts, providers), frame, notice, agent status and msg, approvals and cancels, ok and err. Tolerant like the Swift decoders: unknown keys, null colors and unknown statuses never fail a tree. Requests encode with sorted keys like the iOS encoder. |
| Shared fixtures | `../protocol-fixtures` (see its README): server messages, frames rendered by the bridge's own code, client requests, the v1 pairing vector and the v2 vectors. Decoded by the unit tests. |
| Relay v2 | Pure Kotlin over BouncyCastle's lightweight API: X25519 (all-zero output rejected), Ed25519, ChaCha20-Poly1305, SHA-256, HMAC, RFC 5869 HKDF and the Noise HKDF. Noise XK initiator, prologue, admission (challenge, signed auth, ready, bridge presence), framing with chunking and the 8 MiB limit, rekey every 4096 messages, room id and every key derivation, QR v2 parsing with all its refusals, pairing payload and mac, SAS, `clusty-auth-v2` strings, close codes. Passes the cacophony XK vector (handshake and transport) and every section 12 vector. |
| Direct v1 | OkHttp WebSocket with a trust manager that accepts exactly one leaf certificate by SHA-256 of its DER (the iOS `PinningDelegate` rule), no `Origin` header, MagicDNS name first then the tailnet IP, the same Tailscale-only link rules as iOS. |
| Session | One `BridgeClient` for both transports: hello, auth, snapshot, resubscribe, requests by id, pushes, backoff 0.5 s doubling to 15 s with jitter, 4401 and 4403 handling, a lock state when the auth key needs an unlock. |
| Security | Three P-256 keys per paired machine in the Android Keystore, StrongBox when the phone has it. Auth key: usable for 300 s after a fingerprint, face or screen lock unlock (the iOS 300 s LAContext reuse). Approval key: per use, every signature goes through its own BiometricPrompt with a CryptoObject. Third key: registered because the protocol requires three distinct keys, never used to sign (no watch on Android). Signatures are DER ECDSA P-256 SHA-256, the same strings as iOS `WireMessage` (`pajama-auth-v1`, `clusty-auth-v2`, `pajama-approve-v1`, `pajama-mac-v1`). Pairing records and the v2 secrets live in an AES-256-GCM file whose key is in the Keystore, excluded from backups. |
| Pairing UI | QR scan with CameraX and ML Kit (bundled model, no Play services), camera permission prompt, denied state with **Open Settings**, no-camera state, paste-a-link fallback, requirements card, confirm card, SAS display, the iOS "typed then ok" rule (an ok before the tap saves nothing). |
| Home | Header with mascot mood and connection state, **Needs you** (pending approvals and waiting agents), groups with nested sub-groups indented and collapsible, status chips, agent badges, tab long-press menu (open, show on the computer unless the tab's `canFocus` is false, rename, move to group, start Claude, close tab with confirm), group menu on long-press or "⋯" (new tab here, rename or recolor, nest in or move out of a group when `canNest` or the `groups.nest` feature allows it, delete with confirm), new tab, new Claude and new group. Group pickers list only groups of the tab's own terminal (`source`). A refused change shows the computer's own sentence in a dialog, never an error code. |
| Terminal | ConnectBot termlib (libvterm, Compose) fed with the bridge's full-repaint ANSI `frame`, drawn at the frame's own size. A styled-text fallback renders frames if the native library can't load. Key bar (esc, tab, shift-tab, ^C, /, !, arrows, return) and an input bar that sends the text plus Enter. |
| Approvals | Bottom sheet rendered from the signed action bytes, never from `summary`: plain names ("Type into a terminal", "Start a new agent", "Close a tab"), risk labels (Low risk, Check this, Risky), target program and waiting state, warnings, terminal-output warning, "You said". Allow is blocked for unreadable bytes, invisible characters, signed fields the sheet can't show, or a target that is not open. |
| Settings | Machines (switch, unpair with key deletion, pair another), StrongBox status, About links, support email, version. |
| Push | `RoomPushDecryptor` opens FCM data messages `{c, v:"2"}` with each room's `pushEncKey` (section 11) and falls back to the fixed "Clusty / New activity". `Notifier` posts it with a private lock screen version. Firebase itself is not wired, see below. |

## Tests

`./gradlew testDebugUnitTest` runs 34 tests in 8 classes on the JVM (no device), all passing on 2026-12-04:

- `NoiseTest`: cacophony XK vector, low-order X25519 points, Noise HKDF and the ChaCha nonce layout against the JDK, wrong static or prologue, chunking, tamper, unknown type, three rekeys in a row.
- `RelayVectorsTest`: every section 12 vector, HKDF by hand, QR v2 refusals, pairing payload, push decryption across rooms.
- `RelayPipeTest`: a full v2 pairing against a scripted relay and a bridge built from the Noise responder: admission signature, bridge-up wait, mac check, SAS on both sides, 150 KB chunked frame, bridge going away, an impostor bridge, 4401.
- `DirectPinningTest`: a real TLS WebSocket (MockWebServer) with a self-signed certificate: the right pin connects without an `Origin` header, a wrong pin is refused.
- `BridgeClientTest`: hello, auth signature, snapshot, a request matched by id while pushes flow, an `err` code, a 4403 revoke.
- `ProtocolFixturesTest`, `WireSignTest`, `ApprovalLogicTest`: the shared fixtures, the v1 pairing vector, the signed strings, DER format, approval blocking, the demo data.

## Push: what Firebase needs

The decryption path is built and tested, the delivery path is not, because it needs a Firebase project:

1. Create a Firebase project and an Android app with the final `applicationId`, download `google-services.json` into `android/app/` (it is git-ignored here).
2. Add the `com.google.gms.google-services` plugin and `com.google.firebase:firebase-messaging`.
3. Add a `FirebaseMessagingService`: in `onMessageReceived`, call `RoomPushDecryptor.decrypt(message.data)` and `Notifier.post(...)`. In `onNewToken`, send `{"t":"pushToken","platform":"fcm","env":"production","token":...}` on the relay socket after every admission (section 6, `RelayPipe.sendControl`).
4. The relay's push worker needs the project's service account (FCM HTTP v1, section 11).
5. Direct mode (v1) has no FCM path on the bridge yet: its `push.register` only knows APNs.

## Missing for a Play release

- A real `applicationId` and a release keystore (upload key plus Play App Signing). Release builds are already minified with R8 and resource shrinking.
- Firebase (above) and a decision on push in direct mode.
- Store listing, privacy policy at a real URL (clusty.lukashellesch.com/privacy), Data safety form (camera for the QR only, no analytics, no data collected by the app itself), content rating, target audience.
- A device test pass: this MVP was compiled and unit tested only, it has not run on a phone or emulator yet. In particular BiometricPrompt with CryptoObject, StrongBox key creation, CameraX scanning and termlib rendering need a real device.
- Features the iPhone app has that are not ported: uploads and screenshots (HTTPS side channels, also not possible over the relay yet), port previews, scrollback and the replies copy view, Yap Lord (voice and thread), takeover, server health, Claude accounts and usage, group editing (rename, color, nest), Live Activity style ongoing notifications, multiple machines at once.
- Wide terminals: the frame is drawn at its own column count, so a 200-column Mac tab gets a small font. No horizontal pan or reflow yet.
- Notification permission prompt (Android 13+) belongs with the Firebase work, nothing posts notifications before that.
- Accessibility pass (TalkBack labels on every control, font scaling in the terminal) and tablet layouts.
