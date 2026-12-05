// Fake agent for the PTY tests: raw stdin, every input chunk echoed as hex, SIGWINCH reported,
// "q" exits with the code given as argv[2], "o" writes bytes 0x00..0xff without 0x0a.
const code = Number(process.argv[2] ?? 0);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
const say = (s) => process.stdout.write(s + "\n");
say(`READY ${process.stdout.columns}x${process.stdout.rows} SID=${process.env.CLUSTY_SESSION_ID ?? "-"} TERM=${process.env.TERM ?? "-"} TP=${process.env.TERM_PROGRAM ?? "-"}`);
process.on("SIGWINCH", () => say(`SIZE ${process.stdout.columns}x${process.stdout.rows}`));
process.on("SIGTERM", () => { say("GOT TERM"); process.exit(143); });
process.stdin.on("data", (d) => {
  if (d.length === 1 && d[0] === 0x71) { say("BYE"); process.exit(code); }
  if (d.length === 1 && d[0] === 0x6f) {
    const all = [];
    for (let i = 0; i < 256; i++) if (i !== 0x0a) all.push(i);
    process.stdout.write(Buffer.concat([Buffer.from("BYTES<"), Buffer.from(all), Buffer.from(">END\n")]));
    return;
  }
  say(`IN ${d.toString("hex")}`);
});
