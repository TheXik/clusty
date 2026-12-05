// Holds `caffeinate -i -s` while at least one authenticated client is connected.
import { spawn, type ChildProcess } from "node:child_process";
import { log } from "../log.ts";

export class KeepAwake {
  private count = 0;
  private child: ChildProcess | null = null;

  get active(): boolean { return !!this.child; }
  get clients(): number { return this.count; }
  get pid(): number | null { return this.child?.pid ?? null; }

  acquire(): void {
    this.count++;
    // caffeinate is macOS only. An always-on Linux box needs no sleep guard.
    if (process.platform !== "darwin") return;
    if (this.count === 1 && !this.child) {
      // -w ties caffeinate to our pid, so it exits if the bridge dies.
      const child = spawn("/usr/bin/caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" });
      child.on("exit", () => { if (this.child === child) this.child = null; });
      this.child = child;
      log.info("caffeinate on");
    }
  }

  release(): void {
    this.count = Math.max(0, this.count - 1);
    if (this.count === 0 && this.child) {
      this.child.kill("SIGTERM");
      this.child = null;
      log.info("caffeinate off");
    }
  }

  stop(): void {
    this.count = 0;
    this.child?.kill("SIGTERM");
    this.child = null;
  }
}
