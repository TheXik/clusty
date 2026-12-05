// The OpenAI API key for Yap Lord's voice (docs/ROUND8.md D). Lukáš writes it himself to
// ~/.pajama/keys/openai. The bridge reads it only right before it opens a connection, refuses a file
// that is not a regular 0600 file owned by this user, and never logs it or sends it to a phone.
import fs from "node:fs";
import path from "node:path";
import { paths } from "../config.ts";

export function openaiKeyFile(): string {
  return path.join(paths.home, "keys", "openai");
}

export type KeyRead = { ok: true; key: string } | { ok: false; reason: string };

/** Why the key file cannot be used, or null when it is fine. Never reads the contents. */
export function keyFileProblem(file = openaiKeyFile()): string | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return "missing";
  }
  if (!st.isFile()) return "not a regular file";
  if ((st.mode & 0o777) !== 0o600) return `mode ${(st.mode & 0o777).toString(8)}, must be 600`;
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) return "not owned by this user";
  if (st.size === 0) return "empty";
  if (st.size > 4096) return "too large";
  return null;
}

/**
 * The key, checked. The file is opened with O_NOFOLLOW and re-checked through the open descriptor,
 * so a swap between the check and the read cannot hand over another file.
 */
export function readOpenAIKey(file = openaiKeyFile()): KeyRead {
  const problem = keyFileProblem(file);
  if (problem) return { ok: false, reason: problem };
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    const uid = process.getuid?.();
    if (!st.isFile() || (st.mode & 0o777) !== 0o600 || (uid !== undefined && st.uid !== uid)) return { ok: false, reason: "changed while reading" };
    const key = fs.readFileSync(fd, "utf8").trim();
    if (!/^[\x21-\x7e]{20,400}$/.test(key)) return { ok: false, reason: "not a key" };
    return { ok: true, key };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

/**
 * Text from OpenAI or the network (an error message) made safe to log: the key and anything shaped
 * like an OpenAI key are replaced, control characters dropped, clipped. OpenAI's own "Incorrect API
 * key provided: sk-..." errors echo part of the key, so every such text goes through here.
 */
export function redact(text: unknown, key?: string): string {
  let s = String(text ?? "");
  if (key) s = s.split(key).join("[key]");
  s = s.replace(/sk-[A-Za-z0-9_*.-]{4,}/g, "[key]").replace(/Bearer\s+\S+/gi, "Bearer [key]");
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, " ").slice(0, 200);
}
