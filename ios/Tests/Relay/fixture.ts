// Builds a v2 transcript with the reference client (relay/client) for the Swift side to replay:
// QR, room keys, the full XK handshake with fixed ephemerals, transport frames both ways (chunked and
// across a rekey), a sealed push, the SAS and the v2 auth string. Prints JSON on stdout.
import {
  NoiseTransport, XKHandshake, authMessageV2, buildPairPayload, buildPairUrl, clustyPrologue, collapseId,
  keyPairFromSecret, roomId, roomKeys, sas, sealPush, toHex, REKEY_INTERVAL,
} from "../../../relay/client/src/index.ts";

const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const bridgeStatic = keyPairFromSecret(fill(32, 0x11));
const phoneStatic = keyPairFromSecret(fill(32, 0x22));
const pid = fill(16, 0x33);
const s = fill(32, 0x44);
const roomSecret = fill(32, 0x55);
const room = roomId(bridgeStatic.publicKey, pid);
const keys = roomKeys(roomSecret, room);
const now = Math.floor(Date.now() / 1000);
const qr = { relay: "wss://relay.example.com/base", rs: bridgeStatic.publicKey, pid, s, exp: now + 300 };

const inputs = {
  name: "Test iPhone",
  pubkey: Uint8Array.from([4, ...fill(64, 1)]),
  approvalPubkey: Uint8Array.from([4, ...fill(64, 2)]),
  watchApprovalPubkey: Uint8Array.from([4, ...fill(64, 4)]),
  roomSecret,
};
const payload3 = buildPairPayload(qr, phoneStatic.publicKey, inputs);

const ini = new XKHandshake({ initiator: true, prologue: clustyPrologue(pid), s: phoneStatic, rs: bridgeStatic.publicKey, e: keyPairFromSecret(fill(32, 0xa1)) });
const res = new XKHandshake({ initiator: false, prologue: clustyPrologue(pid), s: bridgeStatic, e: keyPairFromSecret(fill(32, 0xb2)) });
const m1 = ini.writeMessage();
res.readMessage(m1);
const m2 = res.writeMessage();
ini.readMessage(m2);
const m3 = ini.writeMessage(payload3);
const got3 = res.readMessage(m3);
if (toHex(got3) !== toHex(payload3)) throw new Error("payload 3 mismatch");
const phone = new NoiseTransport(ini.finish());
const bridge = new NoiseTransport(res.finish());
const h = phone.handshakeHash;

// Bridge to phone: hello, one big message (several chunks), then enough small ones to pass a rekey.
const down: string[] = [JSON.stringify({ t: "hello", nonce: "n-1", serverVersion: "2.0.0" }),
  JSON.stringify({ t: "frame", sessionId: "s1", ansi: "é✓".repeat(40_000) + "x".repeat(90_000) })];
for (let i = 0; i < REKEY_INTERVAL + 5; i++) down.push(JSON.stringify({ k: i }));
const downFrames: string[][] = down.map((m) => bridge.encodeJson(m).map(toHex));

// Phone to bridge, encrypted by the reference initiator, for a byte-exact comparison with Swift.
const up: string[] = [JSON.stringify({ t: "auth", deviceId: "dev-1", sig: "c2ln" })];
for (let i = 0; i < REKEY_INTERVAL + 3; i++) up.push(JSON.stringify({ p: i }));
up.push(JSON.stringify({ t: "input", sessionId: "s1", text: "ü".repeat(70_000) }));
const upFrames: string[][] = up.map((m) => phone.encodeJson(m).map(toHex));

const push = { title: "A terminal needs you", body: "Tab 2", ids: { sessionId: "s1", tabId: "w3", machineId: "0123456789abcdef" }, category: "CLAUDE_PROMPT", thread: "pajama", quiet: true };

console.log(JSON.stringify({
  qr: buildPairUrl(qr), now,
  room: toHex(room),
  pushEncKey: toHex(keys.pushEncKey), collapseKey: toHex(keys.collapseKey), phoneVerifier: toHex(keys.phoneAdmit.publicKey),
  payload3: toHex(payload3),
  m1: toHex(m1), m2: toHex(m2), m3: toHex(m3),
  h: toHex(h), sas: sas(h),
  auth: authMessageV2("n-1", h, "dev-1"),
  down, downFrames, up, upFrames,
  push, sealed: sealPush(keys.pushEncKey, room, push),
  collapse: collapseId(keys.collapseKey, "done:s1"),
}));
