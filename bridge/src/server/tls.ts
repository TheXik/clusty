// Self-signed P-256 TLS certificate, generated once into ~/.pajama (0600). The phone pins its SHA-256.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { ensureDir, paths } from "../config.ts";

export interface TlsMaterial { key: string; cert: string; fp: string }

function openssl(): string {
  for (const p of ["/opt/homebrew/bin/openssl", "/usr/local/bin/openssl", "/usr/bin/openssl"]) {
    if (fs.existsSync(p)) return p;
  }
  return "openssl";
}

/** SHA-256 over the certificate DER, lowercase hex without separators. */
export function certFingerprint(certPem: string): string {
  return new crypto.X509Certificate(certPem).fingerprint256.replace(/:/g, "").toLowerCase();
}

export const NO_OPENSSL = "The openssl command is missing. Direct mode (Tailscale) needs it once to make the bridge's certificate. Install openssl with your package manager, then start the bridge again.";

export function ensureCert(host: string, ip: string, bin = openssl()): TlsMaterial {
  ensureDir(paths.home);
  if (!fs.existsSync(paths.cert) || !fs.existsSync(paths.certKey)) {
    const san = [`DNS:${host.replace(/\.$/, "")}`, `IP:${ip}`].join(",");
    const tmpKey = `${paths.certKey}.tmp`;
    const tmpCert = `${paths.cert}.tmp`;
    try {
      execFileSync(bin, [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
        "-days", "3650", "-subj", "/CN=pajama-bridge", "-addext", `subjectAltName=${san}`,
        "-keyout", tmpKey, "-out", tmpCert,
      ], { stdio: "ignore" });
    } catch (e) {
      // Minimal Linux installs (Fedora containers, some servers) have no openssl binary.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(NO_OPENSSL);
      throw e;
    }
    fs.chmodSync(tmpKey, 0o600);
    fs.chmodSync(tmpCert, 0o600);
    fs.renameSync(tmpKey, paths.certKey);
    fs.renameSync(tmpCert, paths.cert);
  }
  const key = fs.readFileSync(paths.certKey, "utf8");
  const cert = fs.readFileSync(paths.cert, "utf8");
  return { key, cert, fp: certFingerprint(cert) };
}
