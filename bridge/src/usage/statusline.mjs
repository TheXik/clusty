// Claude Code statusLine command for one Pajama account (ROUND3):
//   statusLine: { "type": "command", "command": "'<node>' '<this file>' <accountId>" }
// Reads the status JSON on stdin, keeps ONLY the rate limits, the model id and a timestamp in
// ~/.pajama/usage/<accountId>.json (0600, temp + rename), and prints one short line.
// Nothing else from stdin is kept: no cwd, transcript path, session id or cost. Plain JS with
// node builtins only, because it runs on every status update.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const id = process.argv[2] ?? "";
if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) { process.stdout.write("pajama: bad account id\n"); process.exit(0); }

let raw = "";
try { raw = fs.readFileSync(0, "utf8"); } catch { /* no stdin */ }
let input = {};
try { input = JSON.parse(raw) ?? {}; } catch { /* not JSON */ }

/** {used_percentage, resets_at} with finite numbers only, or null. */
function windowOf(w) {
  if (!w || typeof w !== "object") return null;
  const pct = Number(w.used_percentage);
  const resets = Number(w.resets_at);
  if (!Number.isFinite(pct)) return null;
  return { used_percentage: Math.min(1000, Math.max(0, pct)), ...(Number.isFinite(resets) && resets > 0 ? { resets_at: Math.floor(resets) } : {}) };
}

const rl = input && typeof input === "object" ? input.rate_limits : null;
const five = windowOf(rl?.five_hour);
const seven = windowOf(rl?.seven_day);
const modelId = typeof input?.model?.id === "string" ? input.model.id.replace(/[^A-Za-z0-9._\-[\]]/g, "").slice(0, 64) : null;

// Set for Pro/Max only, after the first API response, each window can be missing. Without any
// window the file stays as it was (the last real numbers beat none).
if (five || seven) {
  const dir = path.join(process.env.PAJAMA_HOME || path.join(os.homedir(), ".pajama"), "usage");
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const out = JSON.stringify({
      rate_limits: { ...(five ? { five_hour: five } : {}), ...(seven ? { seven_day: seven } : {}) },
      model: modelId,
      ts: Date.now(),
    });
    const file = path.join(dir, `${id}.json`);
    const tmp = path.join(dir, `.${id}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`);
    fs.writeFileSync(tmp, out, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* a status line never fails the session */ }
}

const pad = (n) => String(n).padStart(2, "0");
const hhmm = (s) => { const d = new Date(s * 1000); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const parts = [id];
if (five) parts.push(`5h ${Math.round(five.used_percentage)}%${five.resets_at ? ` · resets ${hhmm(five.resets_at)}` : ""}`);
if (seven) parts.push(`7d ${Math.round(seven.used_percentage)}%`);
process.stdout.write(parts.join(" · ") + "\n");
