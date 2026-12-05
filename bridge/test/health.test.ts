import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HealthWatcher, parseEvents, parseState } from "../src/server/health.ts";

/** The founder's quiet-hours zone, set explicitly as config.json `quietHoursTimeZone` would. */
const TZ = "Europe/Prague";

test("parseState keeps well-formed checks and splits service.check keys", () => {
  const r = parseState(JSON.stringify({ time: "2026-12-02T15:00:00Z", checks: {
    "trezor.nextcloud": { service: "trezor", check: "nextcloud", ok: true, detail: "ok" },
    "twitter.drafts_job": { ok: false, detail: "last run failed\u0007" },
    "bad": 5,
  } }));
  assert.equal(r.time, "2026-12-02T15:00:00Z");
  assert.equal(r.checks.length, 2);
  assert.deepEqual(r.checks[1], { service: "twitter", check: "drafts_job", ok: false, detail: "last run failed " });
  assert.deepEqual(parseState("not json"), { time: null, checks: [] });
});

test("parseEvents skips bad lines and keeps the newest", () => {
  const lines = ['{"time":"t1","service":"a","check":"x","level":"problem","text":"down"}', "garbage", '{"level":"weird"}',
    '{"time":"t2","service":"a","check":"x","level":"ok","text":"up"}'];
  const e = parseEvents(lines.join("\n"));
  assert.equal(e.length, 2);
  assert.equal(parseEvents(lines.join("\n"), 1)[0].text, "up");
});

test("HealthWatcher reports only events that arrived after the first read", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "health-"));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ time: "t0", checks: { "a.x": { ok: true, detail: "fine" } } }));
  fs.writeFileSync(path.join(dir, "events.jsonl"), '{"time":"t0","service":"a","check":"x","level":"ok","text":"fine"}\n');
  const seen: { ok: boolean; fresh: string[] }[] = [];
  const w = new HealthWatcher((r, fresh) => seen.push({ ok: r.ok, fresh: fresh.map((f) => f.text) }), dir);
  assert.equal(w.available, true);
  w.poll();
  assert.deepEqual(seen, [{ ok: true, fresh: [] }]);
  w.poll(); // nothing changed, no callback
  assert.equal(seen.length, 1);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ time: "t1", checks: { "a.x": { ok: false, detail: "broken now" } } }));
  fs.appendFileSync(path.join(dir, "events.jsonl"), '{"time":"t1","service":"a","check":"x","level":"problem","text":"broken now"}\n');
  w.poll();
  assert.deepEqual(seen[1], { ok: false, fresh: ["broken now"] });
  assert.equal(w.current().events.length, 2);
  fs.rmSync(dir, { recursive: true });
});

test("no folder means no health feature", () => {
  const w = new HealthWatcher(() => {}, path.join(os.tmpdir(), "does-not-exist-health"));
  assert.equal(w.available, false);
  w.poll();
  assert.equal(w.current().checks.length, 0);
});

test("no monitor dir configured (the default) means no health feature, nothing is read", () => {
  let calls = 0;
  const w = new HealthWatcher(() => { calls++; }, null);
  assert.equal(w.available, false);
  w.poll();
  assert.equal(calls, 0);
  assert.equal(w.current().checks.length, 0);
});

test("quiet hours default to this machine's time zone", async () => {
  const { isQuietHour, systemTimeZone } = await import("../src/server/health.ts");
  assert.equal(systemTimeZone(), Intl.DateTimeFormat().resolvedOptions().timeZone);
  for (const iso of ["2026-12-04T21:59:00Z", "2026-12-04T22:30:00Z", "2026-12-05T06:00:00Z"]) {
    assert.equal(isQuietHour(new Date(iso)), isQuietHour(new Date(iso), systemTimeZone()), iso);
  }
  // A different zone gives a different answer for the same instant.
  assert.equal(isQuietHour(new Date("2026-12-04T12:00:00Z"), "Europe/Prague"), false);
  assert.equal(isQuietHour(new Date("2026-12-04T12:00:00Z"), "Pacific/Auckland"), true); // 01:00 NZDT
});

test("pushes use fixed words plus names, never the check's detail or log text", async () => {
  const { healthAlert } = await import("../src/server/health.ts");
  const day = new Date("2026-12-04T12:00:00Z");
  const down = healthAlert({ time: "t", service: "trezor", check: "logins", level: "problem", kind: "down", text: "failed login: alice; rm -rf" }, day, TZ)!;
  assert.equal(down.title, "trezor needs care");
  assert.equal(down.body, "The logins check is failing.");
  assert.equal(down.quiet, false);
  assert.ok(!JSON.stringify(down).includes("alice"));
  const up = healthAlert({ time: "t", service: "twitter", check: "drafts_job", level: "ok", kind: "up", text: "last run ok" }, day, TZ)!;
  assert.equal(up.title, "twitter is back");
  assert.equal(up.body, "The drafts job check works again.");
  assert.equal(healthAlert({ time: "t", service: "a", check: "x", level: "problem", kind: "update", text: "changed" }, day, TZ), null);
  assert.equal(healthAlert({ time: "t", service: "trezor", check: "signin", level: "info", kind: "signin", text: "bob signed in" }, day, TZ), null);
  const dev = healthAlert({ time: "t", service: "trezor", check: "signin_new", level: "info", kind: "signin_new", text: "bob signed in from a new device: Chrome on Windows" }, day, TZ)!;
  assert.ok(!dev.body.includes("bob") && !dev.title.includes("bob"));
  assert.equal(dev.title, "Trezor: new device signed in", "the service name, capitalized");
  assert.equal(healthAlert({ time: "t", service: "nextcloud", check: "signin_new", level: "info", kind: "signin_new", text: "x" }, day, TZ)?.title, "Nextcloud: new device signed in");
  // An event from the old checker (no kind): a problem still alerts, an ok on first sight never does.
  assert.equal(healthAlert({ time: "t", service: "a", check: "x", level: "problem", text: "d" }, day, TZ)?.title, "a needs care");
  assert.equal(healthAlert({ time: "t", service: "a", check: "x", level: "ok", text: "d" }, day, TZ), null);
  // A hostile service name never reaches the title.
  assert.equal(healthAlert({ time: "t", service: "<b>evil</b>", check: "x", level: "problem", kind: "down", text: "" }, day, TZ)?.title, "server needs care");
});

test("quiet from 23:00 to 7:00 Prague time, also across daylight saving", async () => {
  const { isQuietHour } = await import("../src/server/health.ts");
  assert.equal(isQuietHour(new Date("2026-12-04T21:59:00Z"), TZ), false); // 22:59 CET
  assert.equal(isQuietHour(new Date("2026-12-04T22:00:00Z"), TZ), true); // 23:00 CET
  assert.equal(isQuietHour(new Date("2026-12-05T05:59:00Z"), TZ), true); // 6:59 CET
  assert.equal(isQuietHour(new Date("2026-12-05T06:00:00Z"), TZ), false); // 7:00 CET
  assert.equal(isQuietHour(new Date("2026-07-04T21:30:00Z"), TZ), true); // 23:30 CEST
});

test("parseEvents keeps a known kind and drops an unknown one", () => {
  const e = parseEvents('{"time":"t","service":"a","check":"x","level":"problem","kind":"down","text":"d"}\n{"time":"t","service":"a","check":"x","level":"ok","kind":"weird","text":"d"}');
  assert.equal(e[0].kind, "down");
  assert.equal(e[1].kind, undefined);
});
