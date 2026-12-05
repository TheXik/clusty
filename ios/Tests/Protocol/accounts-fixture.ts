// Account and usage frames for the Swift wire checks (ROUND3), made by the bridge's own code on a temp
// home: the real status-line script writes the usage file, readUsage builds the `usage` push, and the
// AccountDetector (fake ps) builds a tree session's `account`. Never the real ~/.claude or ~/.pajama.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addAccount, listAccounts, STATUSLINE_SCRIPT } from "../../../bridge/src/accounts.ts";
import { AccountDetector } from "../../../bridge/src/usage/detect.ts";
import { readUsage } from "../../../bridge/src/usage/usage.ts";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-accounts-fixture-")));
try {
  const home = path.join(base, "pajama");
  const userHome = path.join(base, "home");
  fs.mkdirSync(path.join(userHome, ".claude"), { recursive: true });
  const o = { home, root: path.join(base, "accounts") };
  const { account: work } = addAccount("work", "Work", o);
  const resets = 1_800_000_000;
  spawnSync(process.execPath, [STATUSLINE_SCRIPT, "main"], {
    input: JSON.stringify({ cwd: "/secret", rate_limits: { five_hour: { used_percentage: 42.4, resets_at: resets }, seven_day: { used_percentage: 18, resets_at: resets + 3 * 86400 } } }),
    env: { ...process.env, PAJAMA_HOME: home },
  });
  const usage = { t: "usage", accounts: readUsage(listAccounts(o), home), machine: { id: "0123456789abcdef", name: "Devbox" } };
  fs.writeFileSync(path.join(work.dir!, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "w@example.com", accountUuid: "uuid-work", organizationType: "claude_pro" } }));
  const uid = process.getuid!();
  const exec = async (_f: string, args: string[]) => (args.includes("uid=") ? `${uid}\n` : `claude CLAUDE_CONFIG_DIR=${work.dir}\n`);
  const d = new AccountDetector(() => null, () => {}, { ...o, exec, platform: "darwin", uid, userHome });
  const det = (await d.detect(4242))!;
  const account = { id: det.id, label: det.label, plan: det.plan, color: det.color };
  const tree = {
    t: "tree", groups: [], machine: usage.machine,
    tabs: [{ id: "w1", title: "claude", groupId: null, windowId: "tmux", index: 0, sessions: [
      { id: "p1", title: "", cwd: "/x", job: "claude", cols: 80, rows: 24, claude: { status: "idle" }, kind: "claude", remoteMachine: null, account },
      { id: "p2", title: "", cwd: "/x", job: "zsh", cols: 80, rows: 24, claude: null, kind: "shell", remoteMachine: null },
    ] }],
  };
  const tabAccount = { t: "ok", id: "ta", sessionId: "p1", account: det };
  console.log(JSON.stringify({ usage, tree, tabAccount }));
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
