#!/usr/bin/env node
// Clusty Takeover native messaging host (com.lukashellesch.clusty). Chrome's stdio <-> the bridge's
// unix socket <PAJAMA_HOME>/takeover.sock. It logs nothing (stdout is the message channel, and
// frames and typed text must never land anywhere). Before relaying a single byte it checks that it
// talks to the real bridge (security review 2026-11-20):
// - the socket and the token file are owned by this user, mode 0600, in folders only this user can use,
// - the bridge proves it holds the token: HMAC-SHA256(token, "bridge|" + nonce) in its hello.ok.
// The installed copy runs from <PAJAMA_HOME>/takeover, its sha256 is pinned by the bridge.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const home = process.env.PAJAMA_HOME || path.join(os.homedir(), ".pajama");
const sockPath = path.join(home, "takeover.sock");
const tokenPath = path.join(home, "takeover", "bridge.token");
const quit = (code = 1) => process.exit(code);

function privateEntry(p, kind) {
  try {
    const st = fs.lstatSync(p);
    const okKind = kind === "socket" ? st.isSocket() : kind === "file" ? st.isFile() : st.isDirectory();
    return okKind && st.uid === process.getuid() && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

if (!privateEntry(home, "dir") || !privateEntry(path.dirname(tokenPath), "dir") || !privateEntry(sockPath, "socket") || !privateEntry(tokenPath, "file")) quit();
let token;
try { token = fs.readFileSync(tokenPath); } catch { quit(); }
if (!token || token.length < 32) quit();

const nonce = crypto.randomBytes(32).toString("hex");
const mac = (label) => crypto.createHmac("sha256", token).update(`${label}|${nonce}`).digest("hex");
const frame = (obj) => {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
};

const sock = net.connect(sockPath);
let buf = Buffer.alloc(0);
let verified = false;
const timer = setTimeout(() => quit(), 15_000);

sock.once("connect", () => {
  sock.write(frame({ t: "hello", role: "extension", origin: String(process.argv[2] ?? "").slice(0, 200), nonce, proof: mac("host") }));
});
sock.on("data", (chunk) => {
  if (verified) return;
  buf = Buffer.concat([buf, chunk]);
  if (buf.length < 4) return;
  const n = buf.readUInt32LE(0);
  if (n > 4096) quit();
  if (buf.length < 4 + n) return;
  let m;
  try { m = JSON.parse(buf.subarray(4, 4 + n).toString("utf8")); } catch { quit(); }
  const want = Buffer.from(mac("bridge"), "utf8");
  const got = Buffer.from(String(m?.proof ?? ""), "utf8");
  if (m?.t !== "hello.ok" || got.length !== want.length || !crypto.timingSafeEqual(got, want)) quit();
  verified = true;
  clearTimeout(timer);
  const rest = buf.subarray(4 + n);
  buf = Buffer.alloc(0);
  if (rest.length) process.stdout.write(rest);
  sock.removeAllListeners("data");
  sock.pipe(process.stdout);
  process.stdin.pipe(sock);
});
// No bridge or a failed check: exit, Chrome reports the port as disconnected and the extension retries later.
sock.on("error", () => quit());
sock.on("close", () => quit(0));
process.stdin.on("end", () => sock.end());
process.stdout.on("error", () => quit(0));
