// Software P-256 device that behaves like the iPhone's three Secure Enclave keys (tests and e2e only):
// auth key, approval key (Face ID) and watch approval key.
import crypto from "node:crypto";
import { approveMessage, authMessage, pairingSas, type PairKeys } from "../src/server/auth.ts";

function p256(): { priv: crypto.KeyObject; pub: Buffer } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  return { priv: privateKey, pub: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]) };
}

export class SoftDevice {
  priv: crypto.KeyObject;
  pubX963: Buffer;
  approvalPriv: crypto.KeyObject;
  approvalPubX963: Buffer;
  watchPriv: crypto.KeyObject;
  watchPubX963: Buffer;

  constructor() {
    const a = p256();
    const b = p256();
    const w = p256();
    this.priv = a.priv;
    this.pubX963 = a.pub;
    this.approvalPriv = b.priv;
    this.approvalPubX963 = b.pub;
    this.watchPriv = w.priv;
    this.watchPubX963 = w.pub;
  }

  get keys(): PairKeys {
    return { pubkey: this.pubX963, approvalPubkey: this.approvalPubX963, watchApprovalPubkey: this.watchPubX963 };
  }

  sign(message: string, encoding: "der" | "ieee-p1363" = "der", key = this.priv): string {
    return crypto.sign("sha256", Buffer.from(message), { key, dsaEncoding: encoding }).toString("base64");
  }

  /** HMAC-SHA256(secret, pubkey || approvalPubkey || watchApprovalPubkey), base64. */
  pairMac(secret: Buffer): string {
    return crypto.createHmac("sha256", secret).update(Buffer.concat([this.pubX963, this.approvalPubX963, this.watchPubX963])).digest("base64");
  }

  /** The `pair` message body. */
  pairBody(secret: Buffer, name = "PAJAMA-TEST soft device"): Record<string, string> {
    return {
      name, pubkey: this.pubX963.toString("base64"), approvalPubkey: this.approvalPubX963.toString("base64"),
      watchApprovalPubkey: this.watchPubX963.toString("base64"), mac: this.pairMac(secret),
    };
  }

  /** What the phone shows during pairing. */
  sas(fp: string, secret: Buffer): string {
    return pairingSas(fp, this.keys, secret);
  }

  authSig(nonce: string, fp: string, deviceId: string, encoding: "der" | "ieee-p1363" = "der"): string {
    return this.sign(authMessage(nonce, fp, deviceId), encoding);
  }

  /** Signed with the approval key (the auth key must not work for approvals). */
  approveSig(approvalId: string, actionBytes: Buffer, allow: boolean, key = this.approvalPriv): string {
    return this.sign(approveMessage(approvalId, actionBytes, allow), "der", key);
  }
}
