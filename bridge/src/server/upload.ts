// POST /v1/upload: saves the body to ~/.pajama/uploads/<deviceId>/<date>/<uuid>-<name>.
// Videos also get frames extracted with ffmpeg (if installed) into <path>.frames/.
// Limits: 512 MB per file, 4 GB per device, one upload (incl. ffmpeg) per device at a time,
// 2 GB of free disk kept, files older than 7 days swept.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { ensureDir, paths } from "../config.ts";

export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
export const DEVICE_QUOTA_BYTES = 4 * 1024 * 1024 * 1024;
export const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;
export const RETENTION_DAYS = 7;
const VIDEO_EXT = new Set([".mov", ".mp4", ".m4v", ".webm", ".mkv", ".avi", ".3gp"]);
/** ffmpeg demuxers allowed for frame extraction (mov covers mp4/m4v/3gp, matroska covers mkv/webm). */
const FFMPEG_FORMATS = "mov,mp4,matroska,webm,avi";

export function safeName(raw: string | undefined): string {
  let n = "";
  try { n = decodeURIComponent(String(raw ?? "")); } catch { n = String(raw ?? ""); }
  n = path.basename(n).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
  return (n || "file").slice(-80);
}

function findFfmpeg(): string | null {
  for (const p of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) if (fs.existsSync(p)) return p;
  return null;
}

/** ffmpeg may only read the local file and only as a whitelisted container (no playlists, concat, URLs). */
export function ffmpegArgs(file: string, outPattern: string): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    "-protocol_whitelist", "file", "-format_whitelist", FFMPEG_FORMATS,
    "-i", file,
    "-vf", "fps=1,scale='min(1280,iw)':-2", "-frames:v", "12", outPattern,
  ];
}

export function extractFrames(ffmpeg: string, file: string): Promise<string[]> {
  const dir = `${file}.frames`;
  ensureDir(dir);
  return new Promise((resolve) => {
    execFile(ffmpeg, ffmpegArgs(file, path.join(dir, "f_%03d.jpg")), { timeout: 120_000 }, () => {
      let frames: string[] = [];
      try { frames = fs.readdirSync(dir).filter((f) => f.endsWith(".jpg")).sort().map((f) => path.join(dir, f)); } catch { /* none */ }
      if (!frames.length) fs.rmSync(dir, { recursive: true, force: true });
      resolve(frames);
    });
  });
}

function dirSize(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(p);
    else if (e.isFile()) { try { total += fs.statSync(p).size; } catch { /* gone */ } }
  }
  return total;
}

function freeBytes(dir: string): number {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return 0;
  }
}

/** Device ids are UUIDs. Anything else never becomes a path component. */
function deviceDir(root: string, deviceId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(deviceId)) throw new Error("bad device id");
  return path.join(root, deviceId);
}

export interface UploadOptions {
  root?: string;
  quota?: number;
  minFree?: number;
  maxFile?: number;
  ffmpeg?: string | null;
}

export class Uploads {
  private active = new Map<string, http.IncomingMessage>();
  private root: string;
  private quota: number;
  private minFree: number;
  private maxFile: number;
  private ffmpeg: string | null | undefined;

  constructor(o: UploadOptions = {}) {
    this.root = o.root ?? paths.uploads;
    this.quota = o.quota ?? DEVICE_QUOTA_BYTES;
    this.minFree = o.minFree ?? MIN_FREE_BYTES;
    this.maxFile = o.maxFile ?? MAX_UPLOAD_BYTES;
    this.ffmpeg = o.ffmpeg;
  }

  /** Aborts a running upload of a revoked device. Its partial file is deleted. */
  abort(deviceId: string): void {
    this.active.get(deviceId)?.destroy();
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse, deviceId: string): Promise<void> {
    if (this.active.has(deviceId)) return json(res, 429, { t: "err", error: "an upload is already running" });
    this.active.set(deviceId, req);
    try {
      await this.receive(req, res, deviceId);
    } finally {
      this.active.delete(deviceId);
    }
  }

  private async receive(req: http.IncomingMessage, res: http.ServerResponse, deviceId: string): Promise<void> {
    const name = safeName(req.headers["x-filename"] as string | undefined);
    const len = Number(req.headers["content-length"] ?? 0) || 0;
    if (len > this.maxFile) return json(res, 413, { t: "err", error: "too large" });
    ensureDir(this.root);
    const ddir = deviceDir(this.root, deviceId);
    const used = dirSize(ddir);
    const room = Math.min(this.maxFile, this.quota - used);
    if (room <= 0 || len > room) return json(res, 507, { t: "err", error: "upload quota for this device is full" });
    if (freeBytes(this.root) - (len || this.maxFile) < this.minFree) return json(res, 507, { t: "err", error: "not enough free disk on the computer" });

    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(ddir, day);
    ensureDir(ddir);
    ensureDir(dir);
    const file = path.join(dir, `${crypto.randomUUID()}-${name}`);
    // Open synchronously, so the file exists before any rmSync below (no zero-byte leftovers).
    const out = fs.createWriteStream("", { fd: fs.openSync(file, "wx", 0o600) });
    let size = 0;
    let failure: { code: number; error: string } | null = null;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      const fail = (code: number, error: string) => {
        if (failure) return;
        failure = { code, error };
        req.unpipe(out);
        out.destroy();
        finish();
      };
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > room && !failure) {
          const code = size > this.maxFile ? 413 : 507;
          fail(code, code === 413 ? "too large" : "upload quota for this device is full");
          // Reply first (connection: close), then drop the rest of the body.
          json(res, code, { t: "err", error: failure!.error });
          res.once("finish", () => req.destroy());
          req.resume();
        }
      });
      // A client that disconnects mid-body (or a revoked device) leaves no partial file behind.
      req.on("aborted", () => fail(400, "upload aborted"));
      req.on("close", () => { if (!req.complete) fail(400, "upload aborted"); });
      req.on("error", () => fail(400, "upload aborted"));
      out.on("error", () => fail(500, "write failed"));
      out.on("finish", () => { if (req.complete) finish(); else fail(400, "upload aborted"); });
      req.pipe(out);
    });
    if (failure) {
      fs.rmSync(file, { force: true });
      const f = failure as { code: number; error: string };
      return json(res, f.code, { t: "err", error: f.error });
    }
    if (size === 0) {
      fs.rmSync(file, { force: true });
      return json(res, 400, { t: "err", error: "empty body" });
    }
    const isVideo = VIDEO_EXT.has(path.extname(name).toLowerCase()) || String(req.headers["content-type"] ?? "").startsWith("video/");
    const ffmpeg = isVideo ? (this.ffmpeg === undefined ? findFfmpeg() : this.ffmpeg) : null;
    if (ffmpeg) {
      const frames = await extractFrames(ffmpeg, file);
      return json(res, 200, { path: file, frames });
    }
    return json(res, 200, { path: file });
  }

  /** Deletes upload day folders older than RETENTION_DAYS (any device, plus the old flat layout). */
  sweep(now = Date.now()): number {
    const cutoff = new Date(now - RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
    let removed = 0;
    const dayDirs = (dir: string) => {
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const p = path.join(dir, e.name);
        if (/^\d{4}-\d{2}-\d{2}$/.test(e.name)) {
          if (e.name < cutoff) { fs.rmSync(p, { recursive: true, force: true }); removed++; }
        } else if (dir === this.root) {
          dayDirs(p); // a device folder
          try { if (!fs.readdirSync(p).length) fs.rmdirSync(p); } catch { /* keep */ }
        }
      }
    };
    dayDirs(this.root);
    return removed;
  }
}

export function json(res: http.ServerResponse, code: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  const s = JSON.stringify(body);
  // Error replies may leave an unread body behind, so never reuse that connection.
  res.writeHead(code, {
    "content-type": "application/json", "content-length": Buffer.byteLength(s), "cache-control": "no-store",
    ...(code >= 400 ? { connection: "close" } : {}),
  });
  res.end(s);
}
