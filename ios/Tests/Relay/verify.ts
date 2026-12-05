// Reads the Swift-made case from stdin and checks it with the reference client (relay/client).
import { fromHex, openPairPayload, openPush, sas, verifyAdmission, utf8 } from "../../../relay/client/src/index.ts";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const c = JSON.parse(input);

let failures = 0;
function check(ok: boolean, name: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} relay/client: ${name}`);
  if (!ok) failures++;
}

const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const room = fromHex(c.room);
check(verifyAdmission(fromHex(c.phoneVerifier), "phone", fromHex(c.nonce), room, fromHex(c.admitSig)), "Swift (CryptoKit) admission signature verifies");
check(!verifyAdmission(fromHex(c.phoneVerifier), "bridge", fromHex(c.nonce), room, fromHex(c.admitSig)), "and not for the bridge role");

let opened = false;
try {
  const k = openPairPayload(utf8(c.pairPayload), fill(32, 0x44), fill(16, 0x33),
    fromHex("7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13"), fromHex(c.phoneStatic));
  opened = k.name === "Lukáš's iPhone ✓" && k.roomSecret.length === 32 && k.pubkey.length === 65;
} catch (e) {
  console.log(String(e));
}
check(opened, "Swift pairing payload opens (fields, keys, mac) on the bridge side");
let wrongStatic = false;
try { openPairPayload(utf8(c.pairPayload), fill(32, 0x44), fill(16, 0x33), fromHex("7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13"), fill(32, 9)); } catch { wrongStatic = true; }
check(wrongStatic, "the payload mac binds the phone's Noise static");

const p = openPush(fromHex("1184af6bead076d89bebe5ced27e547176be5e69386e7c9eee9d7c51643ea08a"), room, c.sealed);
check(p.title === "A task finished" && p.body === "Tab 3" && p.ids?.sessionId === "s9", "Swift-sealed push opens");
check(c.sasOf77 === sas(fill(32, 0x77)), "SAS equal");

if (failures) {
  console.log(`${failures} relay check(s) failed`);
  process.exit(1);
}
