// Dev tool: open a new iTerm2 tab next to a given tab, start Claude Code (`cc`) in the repo,
// wait until it is ready, send a briefing prompt, and rename the session.
// Usage: node scripts/spawn-worker.ts <name> <promptFile> [--near <iTermTabId>] [--cwd <dir>]
// The repo folder is pre-trusted in Claude Code, so no trust dialog appears there.
import { readFileSync } from "node:fs";
import os from "node:os";
import { ITerm } from "../src/iterm2/client.ts";

const args = process.argv.slice(2);
const name = args[0];
const promptFile = args[1];
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
if (!name || !promptFile) { console.error("usage: spawn-worker.ts <name> <promptFile> [--near <tabId>] [--cwd <dir>]"); process.exit(2); }
const cwd = opt("--cwd") ?? new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const prompt = readFileSync(promptFile, "utf8").replace(/\s+/g, " ").trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const it = new ITerm(os.homedir() + "/Library/Application Support/iTerm2/private/socket");
await it.start();
await sleep(2500);
const near = opt("--near");
const groupId = near ? it.findTab(near)?.groupId ?? undefined : undefined;
const { tabId, sessionId } = await it.createTab({ groupId, cwd });
const screen = async () => String(await (it as any).freshScreenText(sessionId));
await sleep(3000);
await it.sendText(sessionId, "cc");
await sleep(300);
await it.sendText(sessionId, "\r");
let ready = false;
for (let i = 0; i < 60; i++) {
  await sleep(1500);
  const s = await screen();
  if (s.includes("trust this folder")) { console.error("trust dialog shown, folder not trusted"); break; }
  if (s.includes("auto mode")) { ready = true; break; }
}
if (ready) {
  await sleep(1500);
  await it.sendText(sessionId, `/rename ${name}`);
  await sleep(500);
  await it.sendText(sessionId, "\r");
  await sleep(2500);
  await it.sendText(sessionId, prompt);
  await sleep(700);
  await it.sendText(sessionId, "\r");
}
console.log(JSON.stringify({ name, tabId, sessionId, ready }));
it.stop();
process.exit(ready ? 0 : 1);
