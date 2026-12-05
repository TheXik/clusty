// Paired device registry, ~/.pajama/devices.json (0600).
// The running server never rewrites devices.json after `pajama devices rm` (lastSeen lives in a
// separate file), and every lookup re-reads the file, so a revocation takes effect immediately.
import crypto from "node:crypto";
import fs from "node:fs";
import { paths, writeSecretFile } from "../config.ts";

/** A device not seen for this long is treated as revoked. */
export const DEVICE_TTL_MS = 30 * 24 * 3600 * 1000;

export interface Device {
  deviceId: string;
  name: string;
  /** Auth key: X9.63 uncompressed P-256 public key, standard base64. */
  pubkey: string;
  /** Approval key (separate Secure Enclave key, Face ID per use), same encoding. Tiers 1-3. */
  approvalPubkey?: string;
  /** Watch approval key (no biometry, used only for decisions relayed from the paired watch). Tiers 1-2. */
  watchApprovalPubkey?: string;
  createdAt: string;
  /** Tailscale node name seen at pairing (informational). */
  node?: string;
  /** Tailscale node StableID seen at pairing. Every connection must come from this node. */
  nodeId?: string;
  /** Paired through the hosted relay (docs/relay-protocol.md). Such a device has no nodeId and never connects directly. */
  relay?: RelayDevice;
}

/**
 * What the bridge keeps of a relay pairing (spec section 7 step 6). roomSecret and the QR secret are not
 * stored. `pid` is kept too: it is part of the Noise prologue of every later handshake.
 */
export interface RelayDevice {
  /** Relay WebSocket base URL the room lives on. */
  url: string;
  /** Room id, 64 lowercase hex. */
  roomId: string;
  /** Pairing id, b64url 16 bytes. */
  pid: string;
  /** The phone's Noise static X25519 public key, b64url 32 bytes. Must match on every handshake. */
  noiseStatic: string;
  /** Phone admission verifier (Ed25519 public key), b64url 32 bytes. */
  phoneVerifier: string;
  /** Push payload key and collapse id key, b64url 32 bytes each. */
  pushEncKey: string;
  collapseKey: string;
}

export interface NewDevice {
  name: string; pubkey: Buffer; approvalPubkey: Buffer; watchApprovalPubkey: Buffer;
  /** Direct (Tailscale) pairing: the node seen at pairing. Absent for a relay device. */
  node?: string; nodeId?: string;
  relay?: RelayDevice;
}

export class DeviceRegistry {
  private file: string;
  private seenFile: string;
  private now: () => number;
  devices: Device[] = [];

  constructor(file = paths.devices, seenFile = file === paths.devices ? paths.devicesSeen : `${file}.seen`, now: () => number = Date.now) {
    this.file = file;
    this.seenFile = seenFile;
    this.now = now;
    this.load();
  }

  load(): void {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      this.devices = Array.isArray(j.devices) ? j.devices : [];
    } catch {
      this.devices = [];
    }
  }

  private save(): void {
    writeSecretFile(this.file, JSON.stringify({ devices: this.devices }, null, 2) + "\n");
  }

  private loadSeen(): Record<string, string> {
    try {
      const j = JSON.parse(fs.readFileSync(this.seenFile, "utf8"));
      return j && typeof j === "object" && !Array.isArray(j) ? j : {};
    } catch {
      return {};
    }
  }

  lastSeen(deviceId: string): string | undefined {
    const v = this.loadSeen()[deviceId];
    return typeof v === "string" ? v : undefined;
  }

  expired(d: Device, seen = this.lastSeen(d.deviceId)): boolean {
    const last = Math.max(Date.parse(d.createdAt) || 0, Date.parse(seen ?? "") || 0);
    return this.now() - last > DEVICE_TTL_MS;
  }

  /** Fresh read of devices.json on every call. Expired devices are not returned. */
  get(deviceId: string): Device | undefined {
    this.load();
    const d = this.devices.find((x) => x.deviceId === deviceId);
    return d && !this.expired(d) ? d : undefined;
  }

  /** Cross-process lock (O_EXCL lockfile) around load+change+save, so `rm` and `add` never lose an update. */
  private locked<T>(fn: () => T): T {
    const lock = `${this.file}.lock`;
    const deadline = Date.now() + 3000;
    for (;;) {
      try {
        fs.closeSync(fs.openSync(lock, "wx", 0o600));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        // A lock older than 10 s belongs to a crashed process.
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmSync(lock, { force: true }); } catch { /* gone */ }
        if (Date.now() > deadline) throw new Error("devices.json is locked by another pajama process");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    try {
      this.load();
      return fn();
    } finally {
      fs.rmSync(lock, { force: true });
    }
  }

  /** Ids of every paired, unexpired device (fresh read). */
  liveIds(): Set<string> {
    this.load();
    return new Set(this.devices.filter((d) => !this.expired(d)).map((d) => d.deviceId));
  }

  add(n: NewDevice): Device {
    const d: Device = {
      deviceId: crypto.randomUUID(),
      name: n.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 64) || "device",
      pubkey: n.pubkey.toString("base64"),
      approvalPubkey: n.approvalPubkey.toString("base64"),
      watchApprovalPubkey: n.watchApprovalPubkey.toString("base64"),
      createdAt: new Date(this.now()).toISOString(),
      ...(n.relay ? { relay: { ...n.relay } } : { node: n.node, nodeId: n.nodeId }),
    };
    return this.locked(() => {
      this.devices.push(d);
      this.save();
      return d;
    });
  }

  remove(idOrPrefix: string): Device | null {
    return this.locked(() => {
      const matches = this.devices.filter((d) => d.deviceId === idOrPrefix || d.deviceId.startsWith(idOrPrefix));
      if (matches.length !== 1) return null;
      this.devices = this.devices.filter((d) => d !== matches[0]);
      this.save();
      return matches[0];
    });
  }

  /** Revokes every device. Returns how many were removed. */
  removeAll(): number {
    return this.locked(() => {
      const n = this.devices.length;
      this.devices = [];
      this.save();
      return n;
    });
  }

  /** Records lastSeen in the separate seen file. Never writes devices.json. */
  touch(deviceId: string): void {
    if (!this.get(deviceId)) return;
    const seen = this.loadSeen();
    const live = new Set(this.devices.map((d) => d.deviceId));
    for (const k of Object.keys(seen)) if (!live.has(k)) delete seen[k];
    seen[deviceId] = new Date(this.now()).toISOString();
    try { writeSecretFile(this.seenFile, JSON.stringify(seen) + "\n"); } catch { /* non-fatal */ }
  }
}
