# Set up Clusty (instructions for a coding agent)

You are a coding agent (Claude Code, Codex or similar) helping your user set up Clusty on this computer. Clusty lets them see and control their terminals and coding agents from their phone. Follow the steps in order. Run each command yourself and check its output. Explain each step to the user in one short sentence. Never ask the user for passwords or API keys. Clusty needs none.

## 1. Check the machine

- Run `uname -sm`. Supported: macOS (arm64, x86_64) and Linux (x86_64, arm64), including Windows WSL2 with Ubuntu. Native Windows is not supported: tell the user to install WSL2 (`wsl --install -d Ubuntu` in PowerShell) and run you inside it.
- tmux is optional. Clusty works in any terminal without it. Only if the user wants Clusty's tmux mode (best on a server reached over ssh) and `tmux -V` fails, ask them to install it (`sudo apt install tmux` on Ubuntu, `brew install tmux` on macOS). Do not run sudo yourself unless the user agrees.

## 2. Install

```sh
curl -fsSL https://clusty.lukashellesch.com/install.sh | sh
```

The installer verifies a signed SHA-256 checksum (it needs `ssh-keygen`, present on macOS and normal Linux) and puts `clusty` in `~/.local/bin`. If `clusty` is not on PATH afterwards, use the full path `~/.local/bin/clusty` and tell the user which line to add to their shell config (the installer prints it).

Check: `~/.local/bin/clusty version` prints `clusty 0.1.x`.

## 3. Run clusty setup

`clusty setup` does the rest of the computer side in one go. It sees which terminal the user works in and picks the mode for it: iTerm2 when they use iTerm2, tmux on a Linux server, Any terminal everywhere else (Ghostty, Terminal.app, Warp, Kitty, VS Code and more). Then it adds the agent shims to the user's shell config (with a backup first), installs the status hooks for the agent CLIs it finds, and starts the bridge now and at every login (a LaunchAgent on macOS, systemd user units on Linux). Safe to run again: it only changes what is missing.

Run it without questions and without the pairing step, which needs the user:

```sh
~/.local/bin/clusty setup --yes --no-pair
```

Read its output. Each step says what it changed and names the file, or says "already ..." when nothing was needed. Tell the user which mode it picked. To pick another one, run it again with `--mode any`, `--mode iterm2` or `--mode tmux`.

If systemd is not running (common on WSL), setup says so and prints the command to start the bridge by hand. Then ask the user to run `clusty serve` in a terminal they keep open.

Check: `~/.local/bin/clusty doctor` lists what works, with a fix for each problem. Warnings about agent hooks for tools the user does not have (codex, gemini, agy) are fine.

## 4. Get the phone app

Tell the user to install the app:
- iPhone: https://testflight.apple.com/join/ppEg2Byf (TestFlight beta, open now)
- Android 9+: https://github.com/TheXik/clusty/releases/download/v0.1.8/clusty-android.apk (allow installs from this source when asked). Its SHA-256 is `db5877d84f91761324f5fa04fb85ec570c2d05b156b322d73420ed3b7c69d223`.

## 5. Pair the phone

Pairing needs the user: they scan a QR code and type a 6-digit code into the terminal. Ask the user to run this in their own terminal window (not through you, it waits for keyboard input):

```sh
clusty pair
```

Tell them: open the Clusty app, scan the QR code, then type the 6-digit code the phone shows into that terminal. When the phone shows their computer, setup is done.

In Any terminal mode, agents show up on the phone once the shims are loaded: tell the user to open a new terminal tab and start their agent there as usual.

## 6. If something fails: send a problem report

When a step fails and you cannot fix it in two tries, prepare a problem report. First remove anything personal: replace the home folder path with `~`, drop usernames, hostnames, IP addresses, e-mail addresses, pairing links, tokens and keys. Keep the error text and the last 30 log lines at most. The bridge logs are in `~/.pajama/logs`.

Then **show the user the exact JSON you want to send and ask**: "Can I send this problem report to the Clusty maintainer? It holds the step, the error, your OS and the log lines you see here. It goes to the maintainer's Slack and mailbox, together with the country you connect from." Send it only if they say yes, and send exactly what they saw. If they want something out, take it out and show it again.

```sh
curl -sS -X POST https://report.clusty.lukashellesch.com/v1/report \
  -H 'content-type: application/json' \
  -d '{"agent":"Claude Code","os":"macOS 26 arm64","clusty":"0.1.1","step":"clusty setup","error":"the exact error text","tried":"what you already tried","log":"last log lines"}'
```

Fields: `step` and `error` are required. Optional: `agent`, `os`, `clusty` (version), `tried`, `log` (max 3000 characters), `contact` (only if the user wants an answer and gives you an e-mail or GitHub name). The answer contains a report `id`, tell it to the user.

The server removes secrets, paths and addresses it recognises, but do not rely on that. Limits: 10 reports per day. Privacy: https://clusty.lukashellesch.com/privacy/#reports. Without a working network, tell the user to open an issue at https://github.com/TheXik/clusty/issues instead.

## 7. Finish

Tell the user in 3 lines: what is installed and which mode setup picked, that the bridge now starts at login (or that `clusty serve` must keep running when setup could not install the service), and how to pair another phone later (`clusty pair`) or check everything again (`clusty setup`).

Docs: https://clusty.lukashellesch.com/docs/ · Security: https://clusty.lukashellesch.com/security/
