// `pajama takeover install` (security review 2026-11-20, findings 1c, 6, 10). Copies the native host
// and the extension OUT of the git working tree into <PAJAMA_HOME>/takeover (0700), pins the host's
// sha256 and the paired phones' approval keys (written into the installed extension's keys.js),
// writes a launcher that pins this node (Chrome starts hosts with launchd's PATH), and the host
// manifest for Chrome. Every write is temp file plus rename, never through a symlink. It never edits
// Chrome prefs and never installs the extension: Lukáš loads the installed copy unpacked once.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pajamaHome } from "../config.ts";
import { COMPILED, repoFile } from "../runtime.ts";
import { DeviceRegistry } from "../server/devices.ts";
import { type ChromeIdentity, GOOGLE_CHROME, GOOGLE_CHROME_REQUIREMENT, type HostPolicy } from "./peer.ts";

export const HOST_NAME = "com.lukashellesch.clusty";
const EXTENSION_FILES = ["manifest.json", "background.js", "policy.js", "psl-data.js"];
/** The sources in the repo (embedded in the binary). Nothing runs from here once installed. */
export const SOURCE_EXTENSION_DIR = COMPILED ? "" : path.dirname(repoFile("chrome/clusty-takeover/manifest.json"));
export const SOURCE_NATIVE_HOST = repoFile("bridge/src/takeover/native-host.mjs");
/** One shipped extension file: from the checkout's folder, or its embedded copy. */
const extensionSource = (f: string): string => repoFile(`chrome/clusty-takeover/${f}`);

export const takeoverDir = (): string => path.join(pajamaHome(), "takeover");
export const installFile = (): string => path.join(takeoverDir(), "install.json");
export const tokenFile = (): string => path.join(takeoverDir(), "bridge.token");
export const installedHost = (): string => path.join(takeoverDir(), "native-host.mjs");
export const installedExtension = (): string => path.join(takeoverDir(), "extension");

/** Chrome's id for an extension with this manifest `key`: sha256 of the DER, first 16 bytes, hex mapped to a-p. */
export function extensionIdFromKey(keyB64: string): string {
  const hex = crypto.createHash("sha256").update(Buffer.from(keyB64, "base64")).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

/** The pinned id of the extension (from its manifest key), or null if it is missing. */
export function extensionId(dir?: string): string | null {
  try {
    const m = JSON.parse(fs.readFileSync(dir ? path.join(dir, "manifest.json") : extensionSource("manifest.json"), "utf8"));
    return typeof m.key === "string" ? extensionIdFromKey(m.key) : null;
  } catch {
    return null;
  }
}

export function extensionOrigin(dir?: string): string {
  const id = extensionId(dir);
  return id ? `chrome-extension://${id}/` : "";
}

/** Google Chrome's per-user host folder, or `<user-data-dir>/NativeMessagingHosts` for a custom profile dir. */
export function hostsDir(userDataDir?: string): string {
  if (userDataDir) return path.join(path.resolve(userDataDir), "NativeMessagingHosts");
  return path.join(os.homedir(), "Library/Application Support/Google/Chrome/NativeMessagingHosts");
}

/** A plain 0700 folder of this user (created if missing). A symlink or another owner is refused. */
export function privateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) throw new Error(`${dir} is not a plain folder of this user`);
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

/** Temp file (O_EXCL | O_NOFOLLOW) plus rename: never writes through a symlink, never half a file. */
export function atomicWrite(file: string, data: string | Buffer, mode: number): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
  try {
    fs.writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const sha256 = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("hex");
/** Short fingerprint of a pinned key, as install prints it. */
export const keyFingerprint = (b64: string): string => sha256(Buffer.from(b64, "base64")).slice(0, 16).replace(/(.{4})(?!$)/g, "$1 ");

export interface InstallResult {
  manifest: string; launcher: string; extensionId: string; extensionDir: string; hostSha256: string; keys: string[];
}

export function installHost(opts: { userDataDir?: string; node?: string } = {}): InstallResult {
  const id = extensionId();
  if (!id) throw new Error(`no extension manifest with a key at ${extensionSource("manifest.json")}`);
  privateDir(pajamaHome());
  const dir = takeoverDir();
  privateDir(dir);
  const keys = new DeviceRegistry().devices.filter((d) => !!d.approvalPubkey).map((d) => d.approvalPubkey as string);
  if (!keys.length) throw new Error("no paired phone with an approval key: run `pajama pair` first, then install again");
  const node = fs.realpathSync(opts.node ?? process.execPath);
  const extDir = installedExtension();
  privateDir(extDir);

  // The native host, copied and pinned.
  const host = fs.readFileSync(SOURCE_NATIVE_HOST);
  atomicWrite(installedHost(), host, 0o600);
  const hostSha256 = sha256(host);
  // The extension, copied, with the phones' approval keys pinned inside it.
  for (const f of EXTENSION_FILES) atomicWrite(path.join(extDir, f), fs.readFileSync(extensionSource(f)), 0o600);
  atomicWrite(path.join(extDir, "keys.js"), `// Written by pajama takeover install. Approval keys of the paired phones (X9.63, base64).\nexport const APPROVAL_KEYS = ${JSON.stringify(keys)};\n`, 0o600);

  const home = pajamaHome();
  for (const p of [node, installedHost(), home]) if (/\s/.test(p)) throw new Error(`${p} contains whitespace: the bridge could not check the host's argv exactly`);
  // env -i: the host gets PAJAMA_HOME and nothing else (no NODE_OPTIONS, no DYLD_*), and no inspector on SIGUSR1.
  const launcher = path.join(dir, "clusty-host");
  const launcherText = `#!/bin/sh\nexec /usr/bin/env -i PAJAMA_HOME=${shq(home)} ${shq(node)} --disable-sigusr1 --disable-warning=ExperimentalWarning ${shq(installedHost())} "$@"\n`;
  atomicWrite(launcher, launcherText, 0o700);

  const hosts = hostsDir(opts.userDataDir);
  fs.mkdirSync(hosts, { recursive: true });
  const manifest = path.join(hosts, `${HOST_NAME}.json`);
  const manifestText = JSON.stringify({
    name: HOST_NAME, description: "Pajama bridge relay for Clusty Takeover", path: launcher, type: "stdio", allowed_origins: [`chrome-extension://${id}/`],
  }, null, 2) + "\n";
  atomicWrite(manifest, manifestText, 0o644);
  const pin = {
    v: 2, hostPath: installedHost(), hostSha256, node, home, origin: `chrome-extension://${id}/`,
    launcherPath: launcher, launcherSha256: sha256(launcherText), manifestPath: manifest, manifestSha256: sha256(manifestText),
    extensionDir: extDir, keys: keys.map(keyFingerprint), at: new Date().toISOString(),
  };
  atomicWrite(installFile(), JSON.stringify(pin, null, 2) + "\n", 0o600);
  return { manifest, launcher, extensionId: id, extensionDir: extDir, hostSha256, keys: pin.keys };
}

/**
 * What a native host peer must be, from install.json. PAJAMA_TAKEOVER_TEST_CHROME adds one test
 * browser by exact path without a signature check (the e2e uses Chrome for Testing).
 */
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function loadHostPolicy(env: NodeJS.ProcessEnv = process.env): HostPolicy {
  let pin: Record<string, unknown> = {};
  try { pin = JSON.parse(fs.readFileSync(installFile(), "utf8")); } catch { /* not installed */ }
  const chromes: ChromeIdentity[] = [{ exe: GOOGLE_CHROME, requirement: GOOGLE_CHROME_REQUIREMENT }];
  if (env.PAJAMA_TAKEOVER_TEST_CHROME) chromes.push({ exe: env.PAJAMA_TAKEOVER_TEST_CHROME, requirement: null });
  return {
    hostPath: typeof pin.hostPath === "string" && pin.hostPath === installedHost() ? pin.hostPath : "",
    hostSha256: str(pin.hostSha256),
    node: str(pin.node),
    home: pin.home === pajamaHome() ? pajamaHome() : "",
    origin: pin.origin === extensionOrigin() ? extensionOrigin() : "",
    launcherPath: pin.launcherPath === path.join(takeoverDir(), "clusty-host") ? (pin.launcherPath as string) : "",
    launcherSha256: str(pin.launcherSha256),
    manifestPath: typeof pin.manifestPath === "string" && pin.manifestPath.endsWith(`/${HOST_NAME}.json`) ? pin.manifestPath : "",
    manifestSha256: str(pin.manifestSha256),
    chromes,
  };
}
