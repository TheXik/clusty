// Starts a real bridge with a throwaway PAJAMA_HOME on a spare port, runs the Swift harness against it
// and plays `pajama pair` (types the phone's SAS, confirmed only if it equals the bridge's own SAS).
// Touches only what the harness creates (PAJAMA-TEST). Usage: node Tests/Bridge/e2e.ts <harness binary>
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-ios-e2e-"));
process.env.PAJAMA_HOME = HOME;
process.env.PAJAMA_AGENT = "echo";
const PORT = Number(process.env.PAJAMA_IOS_E2E_PORT) || 7897;
const bin = process.argv[2];

const { loadConfig } = await import("../../../bridge/src/config.ts");
const { initLog } = await import("../../../bridge/src/log.ts");
const { BridgeServer } = await import("../../../bridge/src/server/server.ts");
const { createPairing, readPending, writeDecision, codeMatches } = await import("../../../bridge/src/server/pairing.ts");
const { DeviceRegistry } = await import("../../../bridge/src/server/devices.ts");

initLog({ echo: !!process.env.PAJAMA_DEBUG });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const server = new BridgeServer({ config: { ...loadConfig(), port: PORT } });
const created = { tabs: [] as string[], groups: [] as string[] };
let code = 1;

try {
  await server.start();
  for (let i = 0; i < 120 && !server.iterm.connected && !server.iterm.permissionProblem; i++) await sleep(250);
  if (!server.iterm.connected) throw new Error(`iTerm2 API not connected ${server.iterm.permissionProblem ?? ""}`);
  console.log(`bridge up on ${server.ip}:${PORT}`);

  const { url } = createPairing({ host: server.dnsName, ip: server.ip, port: PORT, fp: server.fp });
  const child = spawn(bin, [url], { stdio: ["ignore", "pipe", "inherit"] });
  let sasChecked = false;
  readline.createInterface({ input: child.stdout! }).on("line", async (line) => {
    const [kind, value] = line.split(" ");
    if (kind === "TAB") created.tabs.push(value);
    if (kind === "GROUP") created.groups.push(value);
    if (kind === "SAS") {
      for (let i = 0; i < 100; i++) {
        const p = readPending();
        if (p) {
          sasChecked = codeMatches(value, p.sas);
          console.log(`${sasChecked ? "ok" : "not ok"} - Mac SAS ${p.sas}, phone SAS ${value}`);
          writeDecision(p.sas, sasChecked);
          return;
        }
        await sleep(100);
      }
      console.log("not ok - no pending pairing appeared");
    }
  });
  const exit: number = await new Promise((r) => child.on("exit", (c) => r(c ?? 1)));
  const devices = new DeviceRegistry().devices;
  if (exit === 0 && sasChecked && devices.length === 1) code = 0;
  console.log(`harness exit ${exit}, SAS matched ${sasChecked}, devices stored ${devices.length}`);
} catch (e) {
  console.error(`not ok - ${(e as Error).message}`);
} finally {
  // Close only what the harness created and did not close itself.
  await server.iterm.relist().catch(() => {});
  for (const t of created.tabs) if (server.iterm.tree.tabs.some((x) => x.id === t)) await server.iterm.closeTab(t).catch(() => {});
  await server.iterm.relist().catch(() => {});
  if (server.iterm.tree.tabs.some((t) => created.tabs.includes(t.id)) || server.iterm.tree.groups.some((g) => created.groups.includes(g.id))) {
    console.error("not ok - PAJAMA-TEST leftovers");
    code = 1;
  }
  await server.stop().catch(() => {});
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(code === 0 ? "# ios e2e passed" : "# ios e2e FAILED");
  process.exit(code);
}
