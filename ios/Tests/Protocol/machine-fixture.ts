// Machine-label frames for the Swift wire checks (ROUND2 items 6/7). The push payload comes from the
// bridge's real PushManager (fake APNs client), the machine name from the bridge's machineLabel, and the
// machine id is the bridge's formula (first 16 hex of the cert fingerprint, server.ts machineRef).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { machineLabel } from "../../../bridge/src/config.ts";
import { PushManager } from "../../../bridge/src/server/push.ts";

const fp = "5318aec52581d563" + "0123456789abcdef".repeat(3);
const machine = { id: fp.slice(0, 16), name: machineLabel("Devbox", "Linux") };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-machine-fixture-"));
try {
  const sent: unknown[] = [];
  const client = { send: async (_t: string, o: { payload: unknown }) => { sent.push(o.payload); return { status: 200 }; }, close() {} };
  const pm = new PushManager(client as never, path.join(dir, "push.json"));
  pm.setMachine(machine);
  pm.register("dev1", "alert", "a".repeat(64));
  const tree = (status: string) => ({ groups: [], tabs: [{ id: "w3", title: "t", groupId: "s1", windowId: "tmux", index: 0, sessions: [{ id: "p4", title: "", cwd: null, job: "2.1.330", cols: 80, rows: 24, claude: { status } }] }] });
  pm.onTree(tree("working") as never);
  pm.onTree(tree("waiting") as never);
  await new Promise((r) => setTimeout(r, 50));
  const treeFrame = {
    t: "tree", groups: [{ id: "s1", name: "main", color: "#7f5af0", collapsed: false, windowId: "tmux", tabIds: ["w3"] }],
    tabs: [{ id: "w3", title: "ssh", groupId: "s1", windowId: "tmux", index: 0, sessions: [
      { id: "p4", title: "", cwd: "/home/x", job: "ssh", cols: 80, rows: 24, claude: null, kind: "other", remoteMachine: "Devbox" },
      { id: "p5", title: "", cwd: "/home/x", job: "zsh", cols: 80, rows: 24, claude: null, kind: "shell", remoteMachine: null },
    ] }],
    machine,
  };
  const hello = { t: "hello", nonce: "bm9uY2U=", serverVersion: "1", machine: { ...machine, os: "linux", backend: "tmux", features: [] } };
  const ports = { t: "ok", id: "r1", ports: [{ port: 5173, pid: 1, process: "node", cwd: null, terminal: true, dialHost: "127.0.0.1", listeners: [] }], machine };
  console.log(JSON.stringify({ fp, machine, push: sent[0], tree: treeFrame, hello, ports }));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
