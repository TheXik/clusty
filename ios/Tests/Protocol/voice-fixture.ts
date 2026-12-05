// Yap Lord's voice bridge to phone (ROUND8 D), made by the bridge's real VoiceService with a fake TTS
// engine: the agent.msg a subscribed phone gets (with `tts`), the binary tts frames, a failed sentence's
// last frame and the voice.subscribe reply. The Swift side decodes every one. Never touches OpenAI,
// ~/.pajama or port 7878.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-voice-fixture-"));
process.env.PAJAMA_HOME = path.join(root, "home");
const { initLog } = await import("../../../bridge/src/log.ts");
initLog({ echo: false });
const { VoiceService, FRAME_BYTES } = await import("../../../bridge/src/voice/service.ts");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  const keyFile = path.join(root, "home", "keys", "openai");
  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyFile, "sk-fixture-" + "x".repeat(40), { mode: 0o600 });

  // 0.5 s of a ramp: more than one frame, so seq and the split are exercised.
  const pcm = Buffer.alloc(24_000);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE((i * 37) % 65536 - 32768, i * 2);
  let fail = false;
  const engine = {
    name: "fake", usable: () => true, close() {},
    async synth(_text: string, onPcm: (b: Buffer) => void) {
      if (fail) throw new Error("boom");
      onPcm(pcm.subarray(0, 333)); // odd: the bridge must still send whole samples
      onPcm(pcm.subarray(333));
      return { transcript: _text };
    },
  };
  const msgs: unknown[] = [];
  const frames: Buffer[] = [];
  const phone = { authed: true, ws: { readyState: 1, bufferedAmount: 0, send: (b: Buffer) => { frames.push(b); } }, send: (o: unknown) => msgs.push(JSON.parse(JSON.stringify(o))) };
  const v = new VoiceService({ viewers: () => [phone], keyFile, engines: [engine] });
  const subscribeReply = v.subscribe(phone, true);
  const id = v.onAgentMsg({ t: "agent.msg", role: "agent", text: "Two Claudes need you.", speak: true, seq: 4 });
  await sleep(50);
  const okFrames = frames.splice(0);
  fail = true;
  const failedId = v.onAgentMsg({ t: "agent.msg", role: "agent", text: "Again.", speak: true, seq: 5 });
  await sleep(50);
  const failFrames = frames.splice(0);
  v.close();
  console.log(JSON.stringify({
    id, failedId, msg: msgs[0], subscribeReply, frameBytes: FRAME_BYTES,
    pcmB64: pcm.toString("base64"),
    framesB64: okFrames.map((b) => b.toString("base64")),
    failedB64: failFrames.map((b) => b.toString("base64")),
  }));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
