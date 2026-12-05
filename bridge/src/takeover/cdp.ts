// Takeover input mapping, bridge side (docs/ROUND7.md Part B). The allowlist, the exact param rules,
// the key table and the origin rules come from the extension's own chrome/clusty-takeover/policy.js,
// so the bridge and the extension enforce one copy of them.
import {
  ALLOWED_METHODS, allowedOrigins, FOCUS_KINDS, INPUT_METHODS, inputAllowed, KEYS, MAX_TEXT, originOf, REASONS, registrableDomain, sameSite, siteLabel, siteOf,
} from "../../../chrome/clusty-takeover/policy.js";

export { ALLOWED_METHODS, allowedOrigins, FOCUS_KINDS, INPUT_METHODS, KEYS, MAX_TEXT, originOf, REASONS, registrableDomain, sameSite, siteLabel, siteOf };
export type InputMethod = (typeof INPUT_METHODS)[number];
export interface Cmd { method: InputMethod; params: Record<string, unknown> }
export type KeyName = keyof typeof KEYS;
export const KEY_NAMES = Object.keys(KEYS) as KeyName[];
export type FocusKind = (typeof FOCUS_KINDS)[number];
export type Reason = (typeof REASONS)[number];

export function isKeyName(v: unknown): v is KeyName {
  return typeof v === "string" && Object.hasOwn(KEYS, v);
}
export function isReason(v: unknown): v is Reason {
  return typeof v === "string" && (REASONS as readonly string[]).includes(v);
}

/** The frame geometry the phone saw, in CSS pixels (Page.screencastFrame metadata). */
export interface FrameMeta { deviceW: number; deviceH: number; offsetTop: number }

const unit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

/**
 * Phone point (0..1 of the frame image) to page coordinates, like DevTools ScreencastView:
 * x = nx * deviceW, y = ny * deviceH - offsetTop. Null for a bad point or no geometry yet.
 */
export function mapPoint(nx: unknown, ny: unknown, m: FrameMeta | null): { x: number; y: number } | null {
  if (!unit(nx) || !unit(ny) || !m || !(m.deviceW > 0) || !(m.deviceH > 0)) return null;
  const x = nx * m.deviceW;
  const y = ny * m.deviceH - (Number.isFinite(m.offsetTop) ? m.offsetTop : 0);
  return { x: Math.round(Math.min(m.deviceW, Math.max(0, x)) * 100) / 100, y: Math.round(Math.max(0, y) * 100) / 100 };
}

/** A tap: mousePressed plus mouseReleased, left button, one click. */
export function tapCommands(nx: unknown, ny: unknown, m: FrameMeta | null): Cmd[] | null {
  const p = mapPoint(nx, ny, m);
  if (!p) return null;
  const base = { x: p.x, y: p.y, button: "left", clickCount: 1 };
  return [
    { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", ...base, buttons: 1 } },
    { method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", ...base, buttons: 0 } },
  ];
}

/** A scroll at the finger: one mouseWheel, dy in CSS pixels (positive scrolls down), clamped. */
export function scrollCommand(nx: unknown, ny: unknown, dy: unknown, m: FrameMeta | null): Cmd | null {
  const p = mapPoint(nx, ny, m);
  if (!p || typeof dy !== "number" || !Number.isFinite(dy)) return null;
  const d = Math.max(-5000, Math.min(5000, Math.round(dy)));
  return { method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: p.x, y: p.y, deltaX: 0, deltaY: d } };
}

/** keyDown (rawKeyDown for keys without text) plus keyUp. Null for any name not in the list. */
export function keyCommands(name: unknown): Cmd[] | null {
  if (!isKeyName(name)) return null;
  const k: { key: string; code: string; vk: number; text?: string } = KEYS[name];
  const common = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
  return [
    { method: "Input.dispatchKeyEvent", params: { type: k.text ? "keyDown" : "rawKeyDown", ...common, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) } },
    { method: "Input.dispatchKeyEvent", params: { type: "keyUp", ...common } },
  ];
}

/** Printable text up to 256 code points (no control characters). */
export function isTakeoverText(s: unknown, allowEmpty = false): s is string {
  return typeof s === "string" && (allowEmpty || s.length > 0) && [...s].length <= MAX_TEXT && !/[\u0000-\u001f\u007f]/.test(s);
}

export function textCommand(s: unknown): Cmd | null {
  return isTakeoverText(s) ? { method: "Input.insertText", params: { text: s } } : null;
}

export function composeCommand(s: unknown, selStart: unknown, selEnd: unknown): Cmd | null {
  if (!isTakeoverText(s, true) || !Number.isInteger(selStart) || !Number.isInteger(selEnd)) return null;
  const a = selStart as number;
  const b = selEnd as number;
  if (a < 0 || b < a || b > s.length) return null;
  return { method: "Input.imeSetComposition", params: { text: s, selectionStart: a, selectionEnd: b } };
}

/** The bridge-side allowlist: input methods only, with the extension's exact param rules. */
export function bridgeAllowed(c: Cmd): boolean {
  return (INPUT_METHODS as readonly string[]).includes(c.method) && inputAllowed(c.method, c.params);
}

// ---------- frames ----------

/** Width and height from a JPEG's SOF marker, null if it is not a JPEG. */
export function jpegSize(b: Buffer): { w: number; h: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker === 0xff) { i += 1; continue; }
    const len = b.readUInt16BE(i + 2);
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

export interface FrameHeader { t: "frame"; id: string; seq: number; w: number; h: number; deviceW: number; deviceH: number; offsetTop: number }

/** Binary WS frame for the phone: uint32 big-endian header length, the header JSON (UTF-8), the JPEG. */
export function encodeFrame(header: FrameHeader, jpeg: Buffer): Buffer {
  const h = Buffer.from(JSON.stringify(header), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(h.length);
  return Buffer.concat([len, h, jpeg]);
}

export function decodeFrame(b: Buffer): { header: FrameHeader; jpeg: Buffer } | null {
  if (b.length < 4) return null;
  const n = b.readUInt32BE(0);
  if (n > 4096 || b.length < 4 + n) return null;
  try {
    return { header: JSON.parse(b.subarray(4, 4 + n).toString("utf8")), jpeg: b.subarray(4 + n) };
  } catch {
    return null;
  }
}
