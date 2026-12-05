// mac.* messages: clipboard, open a URL in the default browser, screenshot of the main display.
// Fixed binaries with argv arrays (no shell). Screenshots live 5 minutes and belong to one device.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureDir, paths } from "../config.ts";

export const MAX_CLIPBOARD = 64 * 1024;
export const SCREENSHOT_TTL_MS = 5 * 60_000;
const SCREENSHOT_MIN_INTERVAL_MS = 5_000;

function run(bin: string, args: string[], input?: string, timeout = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { timeout, maxBuffer: 2 * MAX_CLIPBOARD, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim().slice(0, 200)));
      else resolve(stdout);
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

export async function clipboardSet(text: string, bin = "/usr/bin/pbcopy"): Promise<void> {
  if (Buffer.byteLength(text) > MAX_CLIPBOARD) throw new Error("text too long");
  await run(bin, [], text);
}

export async function clipboardGet(bin = "/usr/bin/pbpaste"): Promise<{ text: string; truncated: boolean }> {
  const out = await run(bin, []);
  const buf = Buffer.from(out);
  if (buf.length <= MAX_CLIPBOARD) return { text: out, truncated: false };
  return { text: buf.subarray(0, MAX_CLIPBOARD).toString("utf8").replace(/�+$/, ""), truncated: true };
}

/** Only http(s), no credentials in the URL, no control characters. Returns the normalized URL. */
export function safeOpenUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 4096 || /[\u0000-\u001f\u007f\s]/.test(raw)) throw new Error("url is invalid");
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error("url is invalid"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("only http and https urls");
  if (u.username || u.password) throw new Error("no credentials in the url");
  return u.href;
}

export async function openUrl(raw: unknown, bin = "/usr/bin/open"): Promise<string> {
  const href = safeOpenUrl(raw);
  await run(bin, [href]); // href starts with http(s)://, so it can never be read as an option
  return href;
}

interface Shot { file: string; deviceId: string; exp: number }

export class Screenshots {
  private shots = new Map<string, Shot>();
  private lastBy = new Map<string, number>();
  private dir: string;
  private bin: string;
  private timer: NodeJS.Timeout;

  constructor(dir = paths.screens, bin = "/usr/sbin/screencapture") {
    this.dir = dir;
    this.bin = bin;
    this.timer = setInterval(() => this.sweep(), 30_000);
    this.timer.unref();
    this.sweep(true);
  }

  /** Captures the main display. Returns an id the same device fetches via GET /v1/screenshot/<id>. */
  async capture(deviceId: string): Promise<{ id: string; expiresAt: number }> {
    const now = Date.now();
    if (now - (this.lastBy.get(deviceId) ?? -Infinity) < SCREENSHOT_MIN_INTERVAL_MS) throw new Error("one screenshot per 5 s");
    this.lastBy.set(deviceId, now);
    ensureDir(this.dir);
    const id = crypto.randomBytes(16).toString("hex");
    const file = path.join(this.dir, `${id}.png`);
    // -x no sound, -m main display only, -t png. Needs Screen Recording permission for the bridge.
    await run(this.bin, ["-x", "-m", "-t", "png", file], undefined, 20_000).catch((e) => {
      fs.rmSync(file, { force: true });
      throw new Error(`screencapture failed (Screen Recording permission?): ${(e as Error).message}`);
    });
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
      fs.rmSync(file, { force: true });
      throw new Error("screencapture made no image (grant Screen Recording to the bridge in System Settings)");
    }
    fs.chmodSync(file, 0o600);
    const exp = now + SCREENSHOT_TTL_MS;
    this.shots.set(id, { file, deviceId, exp });
    return { id, expiresAt: exp };
  }

  /** The PNG path if `id` exists, is unexpired and belongs to `deviceId`. */
  get(id: string, deviceId: string): string | null {
    if (!/^[0-9a-f]{32}$/.test(id)) return null;
    const s = this.shots.get(id);
    if (!s || s.deviceId !== deviceId || s.exp <= Date.now()) return null;
    return s.file;
  }

  revokeDevice(deviceId: string): void {
    for (const [id, s] of this.shots) if (s.deviceId === deviceId) { fs.rmSync(s.file, { force: true }); this.shots.delete(id); }
    this.lastBy.delete(deviceId);
  }

  /** Deletes expired shots, and on start every leftover file from a previous run. */
  sweep(all = false): void {
    const now = Date.now();
    for (const [id, s] of this.shots) if (s.exp <= now) { fs.rmSync(s.file, { force: true }); this.shots.delete(id); }
    if (all) { try { for (const f of fs.readdirSync(this.dir)) fs.rmSync(path.join(this.dir, f), { force: true }); } catch { /* none */ } }
  }

  stop(): void {
    clearInterval(this.timer);
    for (const s of this.shots.values()) fs.rmSync(s.file, { force: true });
    this.shots.clear();
  }
}
