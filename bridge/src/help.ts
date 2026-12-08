// Decides whether a command line asks for help, so `clusty <cmd> --help` prints usage instead of
// running <cmd>. Coding agents probe commands that way: `serve --help` must not start a bridge,
// `pair --help` must not open a pairing room and `kill --help` must never revoke devices.
const FLAGS = new Set(["--help", "-h"]);

export function wantsHelp(cmd: string | undefined, rest: string[]): boolean {
  if (cmd === "help" || (cmd !== undefined && FLAGS.has(cmd))) return true;
  if (cmd === undefined) return false;
  // run and attach pass what follows to the agent: only `clusty run --help` itself is a help request,
  // `clusty run -- claude --help` asks claude.
  if (cmd === "run" || cmd === "attach") return FLAGS.has(rest[0] ?? "");
  const end = rest.indexOf("--");
  return (end < 0 ? rest : rest.slice(0, end)).some((a) => FLAGS.has(a));
}
