import assert from "node:assert/strict";
import test from "node:test";
import { parseLsof, parseSs, sessionAncestor } from "../src/server/ports.ts";

test("a port counts as a terminal port only under an iTerm2 session root", () => {
  // 1 launchd -> 100 iTerm2 session root (zsh) -> 200 npm -> 300 vite ; 1 -> 400 postgres
  const parents = new Map([[100, 1], [200, 100], [300, 200], [400, 1], [500, 500]]);
  const sessions = new Map([[100, "web tab"]]);
  assert.equal(sessionAncestor(300, parents, sessions), "web tab");
  assert.equal(sessionAncestor(100, parents, sessions), "web tab");
  assert.equal(sessionAncestor(400, parents, sessions), undefined, "launchd services are not terminal ports");
  assert.equal(sessionAncestor(500, parents, sessions), undefined, "a pid cycle ends");
  assert.equal(sessionAncestor(999, parents, sessions), undefined);
});

test("lsof parsing keeps loopback and wildcard listeners only", () => {
  const out = ["p10", "cnode", "n127.0.0.1:5173", "n100.64.0.1:7878", "p20", "cpostgres", "n*:5432", "n[::1]:5432", "p30", "csneaky", "n[::1]:5173"].join("\n");
  assert.deepEqual(parseLsof(out), [
    { port: 5173, pid: 10, process: "node", listeners: [{ host: "127.0.0.1", pid: 10 }, { host: "[::1]", pid: 30 }] },
    { port: 5432, pid: 20, process: "postgres", listeners: [{ host: "*", pid: 20 }, { host: "[::1]", pid: 20 }] },
  ], "a second process on [::1] of the same port is kept, so it must pass the terminal check too");
});

test("parseSs (Linux): loopback and wildcard only, every (host, pid), interface suffix dropped", () => {
  const out = [
    'LISTEN 0      511        127.0.0.1:5173       0.0.0.0:*    users:(("node",pid=1234,fd=20))',
    'LISTEN 0      511            [::1]:5173          [::]:*    users:(("node",pid=1234,fd=21))',
    'LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*',
    'LISTEN 0      128          0.0.0.0:8090       0.0.0.0:*    users:(("api",pid=55,fd=3),("api",pid=56,fd=3))',
    'LISTEN 0      128   100.64.0.10:7878       0.0.0.0:*    users:(("node",pid=9,fd=3))',
    'LISTEN 0      128                *:9222             *:*    users:(("chrome",pid=77,fd=9))',
  ].join("\n");
  assert.deepEqual(parseSs(out), [
    { port: 5173, pid: 1234, process: "node", listeners: [{ host: "127.0.0.1", pid: 1234 }, { host: "[::1]", pid: 1234 }] },
    { port: 8090, pid: 55, process: "api", listeners: [{ host: "0.0.0.0", pid: 55 }, { host: "0.0.0.0", pid: 56 }] },
    { port: 9222, pid: 77, process: "chrome", listeners: [{ host: "*", pid: 77 }] },
  ]);
});
