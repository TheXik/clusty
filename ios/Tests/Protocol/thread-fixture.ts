// Builds Yap Lord thread frames with the agent's real ThreadStore (agent/src/thread.ts), framed exactly
// like bridge/src/server/server.ts sends them: the agent.history reply spreads {threadId, items, more} into
// {t:"ok", id}, and agent.item is {t:"agent.item", threadId, item}. The Swift side decodes these.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ThreadStore } from "../../../agent/src/thread.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-thread-fixture-"));
try {
  let t = 1_700_000_000_000;
  const store = new ThreadStore(dir, () => (t += 1000));
  const user = store.append({ kind: "user", text: "build the ios app", source: "watch" });
  const agent = store.append({ kind: "agent", text: "On it." });
  const card = store.append({ kind: "handoff", handoffId: "h-1", task: "Build the iOS app", tabId: "tab-1", sessionId: "sess-1", status: "sent", updatedAt: t });
  store.append({ kind: "note", text: "I lost the earlier context of this thread." });
  const grown = store.update(agent.seq, { text: "On it. Sending it to the ios tab." })!;
  const done = store.update(card.seq, { status: "done", summary: "Claude is idle: build succeeded.", terminalDerived: true, updatedAt: t + 5000 })!;
  for (let i = 0; i < 3; i++) store.append({ kind: "agent", text: `extra ${i}` });

  const full = store.history(undefined, 50);
  const older = store.history(4, 2); // before seq 4, limit 2: seqs 2 and 3, more (seq 1 is older)
  const reply = (id: string, h: ReturnType<ThreadStore["history"]>) => ({ t: "ok", id, threadId: h.threadId, items: h.items, more: h.more });
  const item = (i: unknown) => ({ t: "agent.item", threadId: store.threadId, item: i });

  console.log(JSON.stringify({
    threadId: store.threadId,
    history: reply("h1", full),
    older: reply("h2", older),
    itemUser: item(user),
    itemGrown: item(grown),
    itemHandoffDone: item(done),
    msg: { t: "agent.msg", role: "agent", text: "Build the iOS app: done.", speak: true, seq: grown.seq },
  }));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
