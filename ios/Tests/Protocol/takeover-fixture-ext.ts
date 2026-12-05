// A fake Clusty extension for the takeover fixtures: connects to the bridge's takeover socket with the
// token proof the real native host sends (bridge/test/takeover.test.ts plays it the same way), answers
// tab.info with `tab()`, focus with password, and every cdp command with `cdp(command)` (default ok).
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";

const { Peer } = await import("../../../bridge/src/takeover/link.ts");

export async function fakeExtension(sock: string, tokenPath: string, tab: () => Record<string, unknown>, cdp: (x: any) => boolean = () => true): Promise<InstanceType<typeof Peer>> {
  const s = net.connect(sock);
  await once(s, "connect");
  const ext = new Peer(s);
  const token = Buffer.from(fs.readFileSync(tokenPath, "utf8"));
  const nonce = crypto.randomBytes(32).toString("hex");
  ext.send({ t: "hello", role: "extension", origin: "", nonce, proof: crypto.createHmac("sha256", token).update(`host|${nonce}`).digest("hex") });
  ext.on("message", (x: any) => {
    if (x.rid === undefined) return;
    const reply = (ok: boolean, body = {}) => ext.send({ t: "reply", rid: x.rid, ok, ...body });
    if (x.t === "tab.info") return reply(true, { tab: tab() });
    if (x.t === "focus") return reply(true, { kind: "password" });
    if (x.t === "cdp") return reply(cdp(x));
    reply(true);
  });
  await new Promise((r) => setTimeout(r, 60));
  return ext;
}
