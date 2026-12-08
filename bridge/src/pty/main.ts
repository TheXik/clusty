// Light entry for `clusty run | attach | ls | shims | doctor`. bin/clusty sends these here
// directly, without loading the bridge server (the shims run `clusty run` on every agent start).
import path from "node:path";
import { pajamaHome } from "../config.ts";
import { isEntry } from "../runtime.ts";
import { CLUSTY_BIN } from "./launcher.ts";
import { attachCommand, listHolders, runCommand } from "./run.ts";
import { wantsHelp } from "../help.ts";

export { CLUSTY_BIN } from "./launcher.ts";

function shellsArg(args: string[]): Array<"zsh" | "bash" | "fish"> | undefined {
  const i = args.indexOf("--shell");
  if (i < 0) return undefined;
  const list = String(args[i + 1] ?? "").split(",").filter(Boolean);
  if (!list.length || list.some((s) => s !== "zsh" && s !== "bash" && s !== "fish")) throw new Error("--shell takes zsh, bash and/or fish, comma separated");
  return list as Array<"zsh" | "bash" | "fish">;
}

async function shims(args: string[]): Promise<number> {
  const { installShims, shimsStatus, uninstallShims, userHome, writePowerShellBlock } = await import("./shims.ts");
  const sub = args[0];
  const home = userHome();
  const shells = shellsArg(args);
  if (sub === "status") {
    for (const s of shimsStatus({ home, clusty: CLUSTY_BIN })) console.log(`${s.shell}: ${s.state} (${s.file})`);
    return 0;
  }
  if (sub === "install") {
    for (const r of installShims({ home, clusty: CLUSTY_BIN, shells })) {
      console.log(r.skipped ? `${r.shell}: skipped, ${r.file} is ${r.skipped}` : r.changed ? `${r.shell}: wrote the clusty block to ${r.file}${r.backup ? `, backup at ${r.backup}` : ""}` : `${r.shell}: ${r.file} is already current`);
    }
    const ps = writePowerShellBlock(pajamaHome(), path.join(path.dirname(CLUSTY_BIN), "clusty.cmd"));
    console.log(`PowerShell block written to ${ps} (not installed: Windows support comes later).`);
    console.log("Open a new terminal tab (or source your rc file) to use them. CLUSTY_NO_WRAP=1 skips them.");
    return 0;
  }
  if (sub === "uninstall") {
    for (const r of uninstallShims({ home, shells })) console.log(r.changed ? `${r.shell}: removed the clusty block from ${r.file}, backup at ${r.backup}` : `${r.shell}: no clusty block in ${r.file}`);
    return 0;
  }
  console.error("usage: clusty shims install|uninstall|status [--shell zsh,bash,fish]");
  return 2;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (wantsHelp(cmd, rest)) {
    console.log(`usage:
  clusty run [--] <agent> [args]   run an agent CLI in any terminal so the phone sees it (the shims do this)
  clusty attach <id>               join a running session from another terminal (Ctrl-\\ detaches)
  clusty ls                        list running sessions
  clusty shims install|uninstall|status [--shell zsh,bash,fish]
                                   shell functions so agents you start in any terminal show up in the app
  clusty doctor                    check the bridge, shims, hooks and the network, print fixes

All commands: clusty --help`);
    return 0;
  }
  try {
    switch (cmd) {
      case "run": return await runCommand(rest);
      case "attach": return await attachCommand(rest);
      case "ls": {
        const list = listHolders();
        if (!list.length) console.log("no running sessions");
        for (const h of list) console.log(`${h.id}  ${h.agent}  ${h.cwd}${h.detached ? "  (phone tab)" : ""}`);
        return 0;
      }
      case "shims": return await shims(rest);
      case "doctor": {
        const { doctor } = await import("./doctor.ts");
        return await doctor();
      }
      default:
        console.error("usage: clusty run|attach|ls|shims|doctor");
        return 2;
    }
  } catch (e) {
    console.error(`clusty: ${(e as Error).message}`);
    return 1;
  }
}

// Only as the entry point, never when cli.ts (or the compiled binary's bin.ts) imports main().
if (isEntry(import.meta.url)) {
  process.stdout.on("error", () => {});
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
