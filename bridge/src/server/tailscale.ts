// Tailscale CLI wrappers: our IPv4 + MagicDNS name, and whois of a peer.
import { execFile } from "node:child_process";

function run(bin: string, args: string[], timeout = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    // The macOS app binary only acts as the CLI from a terminal. Under launchd (no TTY) it tries to
    // start the GUI and fails with CLIError 3 unless TAILSCALE_BE_CLI is set.
    const env = { ...process.env, TAILSCALE_BE_CLI: "1" };
    execFile(bin, args, { timeout, maxBuffer: 4 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err) reject(new Error(`tailscale ${args[0]}: ${String(stderr || err.message).trim().slice(0, 200)}`));
      else resolve(stdout);
    });
  });
}

export interface SelfInfo { ip: string; dnsName: string; /** Login of the user that owns this Mac's node. */ loginName: string }

export async function tailscaleSelf(bin: string): Promise<SelfInfo> {
  const ip = (await run(bin, ["ip", "-4"])).trim().split("\n")[0].trim();
  if (!/^100\.\d+\.\d+\.\d+$/.test(ip)) throw new Error(`unexpected tailscale ip: ${ip}`);
  let dnsName = ip;
  let loginName = "";
  try {
    const st = JSON.parse(await run(bin, ["status", "--json"]));
    if (st?.Self?.DNSName) dnsName = String(st.Self.DNSName).replace(/\.$/, "");
    const u = st?.User?.[String(st?.Self?.UserID)];
    if (typeof u?.LoginName === "string") loginName = u.LoginName;
  } catch { /* fall back to ip, no owner */ }
  return { ip, dnsName, loginName };
}

export interface WhoIs { loginName: string; node: string; nodeId: string; tagged: boolean }

export const WHOIS_CACHE_MS = 5_000;

/** A full Tailscale login (user@domain, printable ASCII only), never a prefix. */
export function isFullLogin(s: string): boolean {
  return /^[\x21-\x3f\x41-\x7e]+@[\x21-\x3f\x41-\x7e]+$/.test(s);
}

/** ASCII-only lowercase. toLowerCase() would fold U+212A KELVIN SIGN to "k". */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export class WhoisChecker {
  private cache = new Map<string, { at: number; v: WhoIs | null }>();
  private bin: string;
  private owner = "";
  private now: () => number;

  constructor(bin: string, owner = "", now: () => number = Date.now) {
    this.bin = bin;
    this.now = now;
    this.setOwner(owner);
  }

  /** Exact login every peer must belong to. An empty or partial login allows nobody. */
  setOwner(owner: string): void {
    this.owner = isFullLogin(owner) ? asciiLower(owner) : "";
  }

  async whois(ip: string): Promise<WhoIs | null> {
    const hit = this.cache.get(ip);
    if (hit && this.now() - hit.at < WHOIS_CACHE_MS) return hit.v;
    if (this.cache.size > 256) for (const [k, e] of this.cache) if (this.now() - e.at >= WHOIS_CACHE_MS) this.cache.delete(k);
    let v: WhoIs | null = null;
    try {
      const j = JSON.parse(await run(this.bin, ["whois", "--json", ip]));
      const tags: unknown[] = j?.Node?.Tags ?? [];
      v = {
        loginName: String(j?.UserProfile?.LoginName ?? ""),
        node: String(j?.Node?.Name ?? "").replace(/\.$/, ""),
        nodeId: String(j?.Node?.StableID ?? ""), // StableID only: the numeric ID can change
        tagged: Array.isArray(tags) && tags.length > 0,
      };
    } catch {
      v = null;
    }
    this.cache.set(ip, { at: this.now(), v });
    return v;
  }

  /** The peer if it is an untagged node whose login equals the owner exactly, else null. */
  async allowed(ip: string): Promise<WhoIs | null> {
    const w = await this.whois(normalizeIp(ip));
    if (!w || !this.owner || w.tagged || !w.nodeId || !isFullLogin(w.loginName) || asciiLower(w.loginName) !== this.owner) return null;
    return w;
  }
}

export function normalizeIp(ip: string | undefined): string {
  return String(ip ?? "").replace(/^::ffff:/, "");
}
