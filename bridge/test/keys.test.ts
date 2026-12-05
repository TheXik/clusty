import assert from "node:assert/strict";
import test from "node:test";
import { keyBytes } from "../src/keys.ts";

test("key lookup uses own properties only", () => {
  assert.equal(keyBytes("enter"), "\r");
  assert.equal(keyBytes("ctrl-c"), "\x03");
  for (const k of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf", "", 1, null]) {
    assert.equal(keyBytes(k), undefined, String(k));
  }
});
