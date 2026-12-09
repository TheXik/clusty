# Clusty (macOS)

A floating island with Clusty the cloud, a menu bar dot and a full window that start and stop `pajama serve` and show whether it runs.
The app is called Clusty, internal names stay Pajama (bundle id `com.lukashellesch.PajamaBridge`, the `PajamaBridge` executable and Swift module, `~/.pajama`, the `pajama` CLI).
It is only a launcher and viewer, the bridge itself is unchanged.

## Build and install

```sh
mac/PajamaBridge/build.sh                    # developer build, installs ~/Applications/Clusty.app (repo bridge)
mac/PajamaBridge/build.sh --test             # runs the unit tests first
mac/PajamaBridge/build.sh --embed            # also puts dist/clusty-<v>-darwin-<arch> inside the app
mac/PajamaBridge/build.sh --release --arch arm64   # DMG in dist/, never installs (docs/RELEASING.md)
```

Swift Package, no dependencies. The developer build is signed with the first "Apple Development" identity in the
keychain (CLUSTY_SIGN_IDENTITY overrides), else ad-hoc. The release build uses the hardened runtime
(`entitlements/`), Developer ID when the keychain has one, and notarizes the DMG when notary credentials are set.
The mood images in `Sources/PajamaBridge/Resources` and the app icon
(`Clusty.icns`, made with sips and iconutil at build time) come from `design/clusty`. One `swift build` at a time (no xcodebuild, so no build lock).
Updates: no Sparkle yet. TODO with the plan in docs/RELEASING.md ("Updates").

## What it does

- Start runs the bridge from one of two places (Settings, "Bridge"):
  - Built-in: `Contents/MacOS/clusty serve`, the standalone binary (bridge/scripts/build-binary.mjs). No node needed.
    Automatic picks it whenever the app contains it.
  - Repo checkout (developer): `node --disable-warning=ExperimentalWarning <repo>/bridge/src/cli.ts serve`.
    Node comes from a login shell (`zsh -lc 'command -v node'`), else the newest `~/.nvm/versions/node/v24+`.
  `defaults write com.lukashellesch.PajamaBridge bridgeSource repo` forces the checkout, `embedded` the binary,
  `defaults delete com.lukashellesch.PajamaBridge bridgeSource` goes back to automatic.
- First launch opens a permissions screen (also in the menu and Settings, "Permissions…"): Automation for iTerm2 and
  Screen Recording, each with its state, an "Ask now" button and a button that opens the right System Settings pane.
- If anything already listens on the bridge port (PAJAMA_PORT, then `~/.pajama/config.json`, then 7878),
  it does not start and shows the pid. It never signals a process it did not start.
- Stop and Quit send SIGINT (the bridge logs "shutting down"), SIGTERM after 5 s, SIGKILL after 10 s.
- Closing the window keeps the app in the menu bar.
- Island: a black shape at the top centre of the main screen, on every Space and over fullscreen apps.
  On a notch MacBook it wraps the camera notch over the menu bar (left ear = a tiny Clusty with the current mood,
  right ear = status dot). Without a notch it is a pill just under the menu bar (tiny Clusty, "Clusty", status dot).
  Hover (0.25 s) or click opens it: Clusty's face with his mood (see Clusty's mood below, floating gently unless
  Reduce Motion is on), a title like
  "Clusty is online" with the phone count under it, one Start or Stop button, the Claude account with 5h and 7d meters,
  and a "Details" section (URL, port, uptime, Restart, Open window, the last 5 log lines), closed by default.
  It closes when the pointer leaves.
  It never takes focus and lets clicks through everywhere except over itself. It pulses when a device connects or
  disconnects and when the bridge stops on its own.
- Roaming Clusty: a small Clusty with the bridge mood walks slowly along the edges of the screens, 20 to 60 pt in
  from each edge, going around corners and never through the middle. He rests 3 to 10 s between walks, sometimes up to 20 s,
  and every few minutes he fades out and comes back at an edge of another screen.
  You can play with him. Hovering stops him and makes him happy. A click makes him wink and hop, three quick clicks
  get love, and a double click opens the island. Drag him anywhere and let go: a fast throw glides on with a small
  bounce and makes him excited, a gentle drop makes him happy, and he stays there for about 8 s.
  A right click shows a small menu: "Clusty flies around", "Sleep for an hour" and "Open Clusty".
  His face is his mood with short reactions on top, like the hackathon cloud. He gets excited when a phone
  connects, shows a short cool, thinking or wink face now and then, and dozes off after 90 s without pointer
  movement until the pointer moves again.
  When the attention bubble shows, Clusty is surprised for a moment and flies into the bubble's mascot spot on the main screen.
  He looks worried when a terminal waits and glad when an agent is done.
  The panel lets clicks through everywhere except over his body and never takes focus.
  With Reduce Motion he stays still next to the island. The motion timer runs only while he moves, a light 10 Hz
  pointer check runs while he is shown.
  Turn it off with "Clusty flies around" in the menu bar menu, Settings or his right click menu, or with the "Clusty flies" switch in the open island
  (UserDefaults `roam`, on by default, `-roam NO` at launch).
- Clusty's mood (island and roaming Clusty) comes from real signals, checked once a second, the first match wins.
  The bridge crashed 3 times in a row: angry, the only way he gets angry. The bridge failed: confused for a minute,
  then disappointed. Stopped: sleepy. Starting or restarting: thinking.
  An agent waits for you (attention.json): surprised, scared after 2 minutes, confused with 3 or more waiting.
  You are idle for 90 s or it is between 01:00 and 06:00: sleepy. An agent finished in the last minute: happy,
  excited when several did. Claude 5h usage (~/.pajama/usage, the highest fresh one) above 80 %: scared, above 95 %: sad.
  A phone is connected: happy. Otherwise calm. Moods without their own picture yet show the nearest of the six originals.
- Claude account of the focused tab: while iTerm2 is frontmost, once a second the app asks iTerm2 for the focused
  session id (AppleScript, so macOS asks once to let "Clusty" control iTerm2) and matches it to a `claude`
  process of this user by ITERM_SESSION_ID. CLAUDE_CONFIG_DIR picks the folder (none means ~/.claude), and only the
  `oauthAccount` block of its .claude.json is read, never the Keychain, .credentials.json or a token.
  The label comes from ~/.pajama/accounts.json, else the email before @. Each account gets a stable colour.
  The right ear always shows the status dot, switching tabs never flashes the account tag. The open island shows
  "label · plan" (never the email) and, when ~/.pajama/usage/<id>.json exists, 5h and 7d meters with the 5h reset time.
- With the island on, the app opens without the full window. Opening the app again shows the window.
- Menu bar dot: gray stopped, orange starting or a recent TLS client error, green listening, blue with a count
  while devices are connected, red when the bridge exited on its own or could not start.
- Settings: repo folder (default: the checkout the app was built from), open at login, start the bridge
  when the app opens, show island (on), Clusty flies around (on), hide the Dock icon (on, the icon shows only while the full window is open).

## Permissions

The bridge runs as a child of this app, so macOS asks on behalf of "Clusty" for Automation (iTerm2)
and, for `mac.screenshot`, Screen Recording. Ad-hoc signing changes with every build, so macOS may ask again after a rebuild.

## Testing without the real bridge

```sh
PAJAMA_BRIDGE_COMMAND="$PWD/mac/PajamaBridge/scripts/fake-bridge.sh" PAJAMA_PORT=17878 \
  "$HOME/Applications/Clusty.app/Contents/MacOS/PajamaBridge" -autoStart YES
```

The stand-in prints real bridge log lines and exits on SIGINT. Add `-islandPinned YES` to keep the island open, `-islandDetails YES` to open its Details, `-islandNoNotch YES` for the pill. `PAJAMA_FOCUS_SESSION=<iTerm2 session id>` follows that
session without AppleScript, also while iTerm2 is in the background. `PAJAMA_HOME=<folder>` points accounts.json
and usage files elsewhere. `defaults write com.lukashellesch.PajamaBridge bridgeCommand <path>`
sets the same thing persistently (`defaults delete com.lukashellesch.PajamaBridge bridgeCommand` to undo).

`mac/PajamaBridge/scripts/fake-attention.sh [waiting|done|many|clear]` writes a sample `~/.pajama/attention.json` so the attention bubble
(docs/attention.md) shows without the bridge. A running bridge rewrites that file on its next change, so run it after the bridge is up.
`-bubbleIgnorePresence YES` shows bubbles even while idle or locked.
The bubble pops up only when no terminal or code editor (iTerm2, Terminal, Ghostty, VS Code, Cursor and others) is frontmost, so it stays quiet while you work in one.
It shows at the top right of every connected screen and follows screens as they come and go.
