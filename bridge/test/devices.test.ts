import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEVICE_TTL_MS, DeviceRegistry } from "../src/server/devices.ts";
import { SoftDevice } from "./softdevice.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-dev-"));
const newDev = () => ({ name: "phone", ...new SoftDevice().keys, node: "iphone", nodeId: "nSTABLE" });

test("regression: a revoked device cannot write itself back by re-authenticating", () => {
  const file = path.join(tmp, "race.json");
  const server = new DeviceRegistry(file); // long-lived registry inside `pajama serve`
  const dev = server.add(newDev());
  assert.ok(server.get(dev.deviceId));
  server.touch(dev.deviceId);

  // `pajama devices rm` in another process, then the device re-auths before the 500 ms watcher fires.
  const cli = new DeviceRegistry(file);
  assert.equal(cli.remove(dev.deviceId)?.deviceId, dev.deviceId);
  assert.equal(server.get(dev.deviceId), undefined, "server lookup must see the revocation at once");
  server.touch(dev.deviceId);

  assert.equal(new DeviceRegistry(file).get(dev.deviceId), undefined, "revocation must stick");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).devices.length, 0);
});

test("touch never rewrites devices.json", () => {
  const file = path.join(tmp, "touch.json");
  const reg = new DeviceRegistry(file);
  const dev = reg.add(newDev());
  const before = fs.readFileSync(file, "utf8");
  const ino = fs.statSync(file).ino;
  reg.touch(dev.deviceId);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(fs.statSync(file).ino, ino);
  assert.ok(reg.lastSeen(dev.deviceId));
  assert.equal(fs.statSync(`${file}.seen`).mode & 0o777, 0o600);
});

test("devices expire 30 days after the last sighting", () => {
  const file = path.join(tmp, "ttl.json");
  let now = Date.parse("2026-01-01T00:00:00Z");
  const reg = new DeviceRegistry(file, undefined, () => now);
  const dev = reg.add(newDev());
  now += DEVICE_TTL_MS - 1000;
  assert.ok(reg.get(dev.deviceId));
  reg.touch(dev.deviceId); // seen just before expiry
  now += DEVICE_TTL_MS - 1000;
  assert.ok(reg.get(dev.deviceId));
  now += 2000;
  assert.equal(reg.get(dev.deviceId), undefined);
  reg.touch(dev.deviceId); // an expired device cannot refresh itself
  assert.equal(reg.get(dev.deviceId), undefined);
});

test("removeAll revokes every device", () => {
  const file = path.join(tmp, "all.json");
  const reg = new DeviceRegistry(file);
  reg.add(newDev());
  reg.add(newDev());
  assert.equal(new DeviceRegistry(file).removeAll(), 2);
  assert.equal(reg.get(reg.devices[0]?.deviceId ?? "x"), undefined);
  assert.equal(new DeviceRegistry(file).devices.length, 0);
});
