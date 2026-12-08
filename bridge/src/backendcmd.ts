// `clusty config backend [iterm2|tmux|pty|auto]`: shows or sets which terminal the bridge reads.
// tmux mode on macOS: every phone group is a tmux session on the bridge's own socket, so you see the
// same groups on the desktop from any terminal (`tmux -L pajama attach`). Writes only the `backend`
// key of ~/.pajama/config.json, keeps every other key, and never restarts a running bridge.
import fs from "node:fs";
import { BACKENDS, defaultTmuxBin, loadConfig, paths, pickBackend, tmuxSocketName, writeSecretFile, type BackendName } from "./config.ts";
import { LABEL } from "./kill.ts";
import { CLUSTY_BIN } from "./pty/launcher.ts";
import { shimsStatus, userHome } from "./pty/shims.ts";

const CHOICES = [...BACKENDS, "auto"] as const;

/** config.json as an object to edit. Throws instead of starting over on a file it cannot parse. */
function readForEdit(): Record<string, unknown> {
  let text: string;
  try { text = fs.readFileSync(paths.config, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw new Error(`${paths.config} is not valid JSON, fix it first (nothing changed)`); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${paths.config} is not a JSON object, fix it first (nothing changed)`);
  return v as Record<string, unknown>;
}

/** Sets (or with "auto" removes) config.json `backend`. Returns what the bridge will use. */
export function setBackend(choice: string, platform: NodeJS.Platform = process.platform): BackendName {
  if (!(CHOICES as readonly string[]).includes(choice)) throw new Error(`unknown backend "${choice}" (one of ${CHOICES.join(", ")})`);
  const cfg = readForEdit();
  if (choice === "auto") delete cfg.backend;
  else cfg.backend = choice;
  writeSecretFile(paths.config, JSON.stringify(cfg, null, 2) + "\n");
  return pickBackend(cfg.backend, platform);
}

function restartHint(): string {
  return process.platform === "darwin"
    ? `launchctl kickstart -k gui/$(id -u)/${LABEL}   (or stop and start \`clusty serve\`)`
    : "systemctl --user restart clusty.service   (or stop and start `clusty serve`)";
}

/** `clusty config ...`. Returns the exit code. */
export function configCmd(args: string[]): number {
  const [key, value, ...extra] = args;
  if (key !== "backend" || extra.length) {
    console.error(`usage: clusty config backend [${CHOICES.join("|")}]`);
    return 2;
  }
  if (value === undefined) {
    const saved = readForEditSafe();
    const now = loadConfig().backend;
    console.log(`backend: ${now}${typeof saved.backend === "string" ? "" : " (auto)"}${process.env.PAJAMA_BACKEND ? " (PAJAMA_BACKEND overrides config.json)" : ""}`);
    return 0;
  }
  let picked: BackendName;
  try { picked = setBackend(value); } catch (e) {
    console.error(`clusty config: ${(e as Error).message}`);
    return 1;
  }
  console.log(`backend: ${picked}${value === "auto" ? " (auto)" : ""}, saved in ${paths.config}`);
  if (process.env.PAJAMA_BACKEND) console.log(`Note: PAJAMA_BACKEND=${process.env.PAJAMA_BACKEND} is set in this shell and wins over config.json.`);
  if (picked === "tmux") {
    const bin = loadConfig().tmuxBin;
    if (bin === "tmux" && defaultTmuxBin() === "tmux") console.log(process.platform === "darwin" ? "tmux was not found in Homebrew or /usr: install it with `brew install tmux`." : "tmux was not found in /usr/bin: install it (apt install tmux).");
    console.log(`Your groups on the desktop, from any terminal: ${bin} -L ${tmuxSocketName()} attach`);
  }
  // The shims step aside in iTerm2 tabs only while the bridge reads iTerm2 itself: a block written
  // for the other backend hides agents in iTerm2 (tmux, pty) or lists them twice (iterm2).
  const stale = shimsStatus({ home: userHome(), clusty: CLUSTY_BIN }).filter((s) => s.state === "outdated").map((s) => s.shell);
  if (stale.length) console.log(`Update the agent shims for this backend: clusty shims install --shell ${stale.join(",")}`);
  console.log(`Restart the bridge to switch: ${restartHint()}`);
  return 0;
}

function readForEditSafe(): Record<string, unknown> {
  try { return readForEdit(); } catch { return {}; }
}
