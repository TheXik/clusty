# Set up Clusty (instructions for a coding agent)

You are a coding agent (Claude Code, Codex or similar) helping your user set up Clusty on this computer. Clusty lets them see and control their terminals and coding agents from their phone. Follow the steps in order. Run each command yourself and check its output. Explain each step to the user in one short sentence. Never ask the user for passwords or API keys. Clusty needs none.

## 1. Check the machine

- Run `uname -sm`. Supported: macOS (arm64, x86_64) and Linux (x86_64, arm64), including Windows WSL2 with Ubuntu. Native Windows is not supported: tell the user to install WSL2 (`wsl --install -d Ubuntu` in PowerShell) and run you inside it.
- On Linux and WSL, check `tmux -V`. If it is missing, ask the user to install it (`sudo apt install tmux` on Ubuntu). Do not run sudo yourself unless the user agrees.

## 2. Install

```sh
curl -fsSL https://clusty.lukashellesch.com/install.sh | sh
```

The installer verifies a signed SHA-256 checksum (it needs `ssh-keygen`, present on macOS and normal Linux) and puts `clusty` in `~/.local/bin`. If `clusty` is not on PATH afterwards, use the full path `~/.local/bin/clusty` and tell the user which line to add to their shell config (the installer prints it).

Check: `~/.local/bin/clusty version` prints `clusty 0.1.x`.

## 3. Start the bridge

On macOS, start it in the background and keep it running:

```sh
nohup ~/.local/bin/clusty serve > ~/.clusty-serve.log 2>&1 &
```

On Linux and WSL, first try the services the installer wrote:

```sh
systemctl --user enable --now clusty-tmux.service clusty.service
```

If that fails because systemd is not running (common on WSL), start Clusty's tmux server and the bridge by hand instead (skip the tmux line when tmux is not installed):

```sh
tmux -L pajama new-session -d -s main
nohup ~/.local/bin/clusty serve > ~/.clusty-serve.log 2>&1 &
```

Wait 5 seconds, then read `~/.clusty-serve.log` (or `journalctl --user -u clusty -n 30` when systemd runs it). Success looks like `Clusty is running`. Tell the user that without systemd they must run these two commands again after Windows or WSL restarts.

If `serve` exits right away, read the log, try once more, and if it still fails send a problem report (step 7).

## 4. Make the terminals show up

The phone shows two kinds of terminals. Set up the one that fits how the user works, both is fine:

- **Any terminal tab** (normal Ubuntu, WSL, Terminal.app, Ghostty, VS Code and others): run `~/.local/bin/clusty shims install`. Agents the user starts afterwards in a NEW tab (claude, codex, gemini, aider, opencode and more) show up in the app. Already open tabs do not.
- **Clusty's tmux** (Linux and WSL, best for long jobs that outlive the terminal): the user works inside `tmux -L pajama attach`. Every window there shows up.

On macOS with iTerm2, tabs show up after the user ticks Settings, General, Magic, Enable Python API.

For status chips (working, waiting) and push notifications, run `~/.local/bin/clusty hooks install` (Claude Code). Add `--provider codex` or `--provider gemini` for those tools.

Tell the user what to expect: colored tab groups exist only in iTerm2 and in Clusty's tmux. In other terminals each agent shows as its own tab, without groups or colors. Everything else (screen, typing, approvals) works the same.

`~/.local/bin/clusty doctor` lists what works. Warnings about agent hooks for tools the user does not have (codex, gemini, agy) are fine.

## 5. Get the phone app

Tell the user to install the app:
- iPhone: https://testflight.apple.com/join/ppEg2Byf (TestFlight beta, open now)
- Android 9+: https://github.com/TheXik/clusty/releases/latest/download/clusty-android.apk (allow installs from this source when asked)

## 6. Pair the phone

Pairing needs the user: they scan a QR code and type a 6-digit code into the terminal. Ask the user to run this in their own terminal window (not through you, it waits for keyboard input):

```sh
~/.local/bin/clusty pair
```

(Plain `clusty pair` works once `~/.local/bin` is on their PATH, usually after opening a new terminal.)

Tell them: open the Clusty app, scan the QR code, then type the 6-digit code the phone shows into that terminal. When the phone shows their computer, setup is done. If they set up the shims, ask them to open a new tab and start their agent there, it appears in the app within a few seconds.

## 7. If something fails: send a problem report

When a step fails and you cannot fix it in two tries, **ask the user first**: "Can I send a short problem report to the Clusty maintainer? It contains the step, the error and your OS, no personal data." Only send it if they say yes.

Before sending, remove anything personal: replace the home folder path with `~`, drop usernames, hostnames, IP addresses, tokens and keys. Keep the error text and the last 30 log lines at most.

```sh
curl -sS -X POST https://report.clusty.lukashellesch.com/v1/report \
  -H 'content-type: application/json' \
  -d '{"agent":"Claude Code","os":"macOS 26 arm64","clusty":"the output of clusty version","step":"clusty serve","error":"the exact error text","tried":"what you already tried","log":"last log lines"}'
```

Fields: `error` is required, `step` names the step that failed. Optional: `agent`, `os`, `clusty` (version), `tried`, `log` (max 3000 characters), `contact` (only if the user wants an answer and gives you an e-mail or GitHub name). The answer contains a report `id`, tell it to the user.

Build the JSON with `jq -n --arg` or a heredoc when the error or log contains quotes or line breaks. Limits: 5 reports per hour. If you run in a sandbox without network access (Codex by default), ask the user to allow network for this one command or to run it themselves. Without a working network, tell the user to open an issue at https://github.com/TheXik/clusty/issues instead.

## 8. Finish

Tell the user in 3 lines: what is installed, how the bridge starts (systemd or by hand after every restart), and how to pair another phone later (`clusty pair`).

Docs: https://clusty.lukashellesch.com/docs/ · Security: https://clusty.lukashellesch.com/security/
