// Clusty Takeover policy: the only CDP calls this extension ever makes, with their exact params,
// the origin rules (real Public Suffix List) and the phone signature check. Pure functions, no
// chrome.* here: the bridge imports this same file (bridge/src/takeover/cdp.ts), so both ends
// enforce one copy of the rules (PLAN.md "Takeover", docs/ROUND7.md Part B wire contract).
import { PSL_RULES } from "./psl-data.js";

/** Every CDP method the extension may send. Never Runtime.enable, Network, Storage or Emulation. */
export const ALLOWED_METHODS = Object.freeze([
  "Page.startScreencast",
  "Page.stopScreencast",
  "Page.screencastFrameAck",
  "Page.captureScreenshot",
  "Page.getFrameTree",
  "Page.createIsolatedWorld",
  "Runtime.evaluate",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Input.imeSetComposition",
]);

/** The subset the bridge may ask for (phone input). Everything else stays inside the extension. */
export const INPUT_METHODS = Object.freeze([
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Input.imeSetComposition",
]);

export const MAX_TEXT = 256;
export const REASONS = Object.freeze(["sign_in", "captcha", "two_factor", "other"]);
export const FOCUS_KINDS = Object.freeze(["none", "text", "password", "otp"]);
/** The focus probe runs in its own isolated world: page scripts cannot patch what it reads. */
export const ISOLATED_WORLD = "clusty-focus-probe";

/** The one fixed focus probe: returns none|text|password|otp, reads nothing else. */
export const FOCUS_PROBE = "(()=>{try{let e=document.activeElement;for(let i=0;i<8&&e;i++){if(e.shadowRoot&&e.shadowRoot.activeElement){e=e.shadowRoot.activeElement;continue}if(e.tagName==='IFRAME'){let d=null;try{d=e.contentDocument}catch(_){}if(d&&d.activeElement){e=d.activeElement;continue}}break}if(!e)return'none';const t=e.tagName;if(t==='TEXTAREA')return'text';if(e.isContentEditable)return'text';if(t!=='INPUT')return'none';const ty=String(e.type||'text').toLowerCase();if(ty==='password')return'password';const ac=String(e.getAttribute('autocomplete')||'').toLowerCase();if(ac.includes('one-time-code'))return'otp';if(['text','email','search','tel','url','number',''].includes(ty)){const n=String((e.getAttribute('name')||'')+' '+(e.id||'')).toLowerCase();if(/(^|[^a-z])(otp|2fa|mfa|totp)([^a-z]|$)/.test(n))return'otp';return'text'}return'none'}catch(_){return'none'}})()";

/** US layout facts as Puppeteer sends them: VK codes 8, 13, 9, 27, 37 to 40. Only Enter carries text. */
export const KEYS = Object.freeze({
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
});

const num = (v, lo, hi) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const plainText = (s) => typeof s === "string" && [...s].length <= MAX_TEXT && !/[\u0000-\u001f\u007f]/.test(s);
const isObj = (p) => !!p && typeof p === "object" && !Array.isArray(p);
/** Exactly these keys (every one in `need`, nothing outside `need` and `may`). */
function keysExactly(p, need, may = []) {
  const ks = Object.keys(p);
  return need.every((k) => ks.includes(k)) && ks.every((k) => need.includes(k) || may.includes(k));
}

/** True only for a CDP call the extension may send with exactly these params. */
export function cdpAllowed(method, p) {
  if (!ALLOWED_METHODS.includes(method) || !isObj(p)) return false;
  switch (method) {
    case "Page.startScreencast":
      return keysExactly(p, ["format", "quality", "maxWidth", "maxHeight", "everyNthFrame"]) && p.format === "jpeg"
        && int(p.quality, 1, 100) && int(p.maxWidth, 1, 4096) && int(p.maxHeight, 1, 4096) && p.everyNthFrame === 1;
    case "Page.stopScreencast":
    case "Page.getFrameTree":
      return keysExactly(p, []);
    case "Page.screencastFrameAck":
      return keysExactly(p, ["sessionId"]) && int(p.sessionId, 0, 2 ** 31);
    case "Page.captureScreenshot":
      return keysExactly(p, ["format", "quality"]) && p.format === "jpeg" && int(p.quality, 1, 100);
    case "Page.createIsolatedWorld":
      return keysExactly(p, ["frameId", "worldName", "grantUniveralAccess"]) && typeof p.frameId === "string" && p.frameId.length < 100
        && p.worldName === ISOLATED_WORLD && p.grantUniveralAccess === false;
    case "Runtime.evaluate":
      return keysExactly(p, ["expression", "contextId", "returnByValue", "silent"]) && p.expression === FOCUS_PROBE
        && int(p.contextId, 1, 2 ** 31) && p.returnByValue === true && p.silent === true;
    default:
      return inputAllowed(method, p);
  }
}

/** Input params from the bridge: exact key sets, no modifiers but shift, no commands, no IME replacement. */
export function inputAllowed(method, p) {
  if (!isObj(p)) return false;
  switch (method) {
    case "Input.dispatchMouseEvent":
      if (p.type === "mouseWheel") return keysExactly(p, ["type", "x", "y", "deltaX", "deltaY"]) && num(p.x, 0, 100000) && num(p.y, 0, 100000) && p.deltaX === 0 && num(p.deltaY, -5000, 5000);
      if (p.type !== "mousePressed" && p.type !== "mouseReleased") return false;
      return keysExactly(p, ["type", "x", "y", "button", "clickCount", "buttons"]) && num(p.x, 0, 100000) && num(p.y, 0, 100000)
        && p.button === "left" && p.clickCount === 1 && p.buttons === (p.type === "mousePressed" ? 1 : 0);
    case "Input.dispatchKeyEvent": {
      if (!keysExactly(p, ["type", "key", "code", "windowsVirtualKeyCode", "nativeVirtualKeyCode"], ["text", "unmodifiedText", "modifiers"])) return false;
      const k = KEYS[p.key];
      if (!k || p.code !== k.code || p.windowsVirtualKeyCode !== k.vk || p.nativeVirtualKeyCode !== k.vk) return false;
      if (p.modifiers !== undefined && p.modifiers !== 0 && p.modifiers !== 8) return false;
      const withText = p.text !== undefined || p.unmodifiedText !== undefined;
      if (withText && !(k.text && p.type === "keyDown" && p.text === k.text && p.unmodifiedText === k.text)) return false;
      if (p.type === "keyDown") return !!k.text && withText;
      return p.type === "rawKeyDown" ? !k.text : p.type === "keyUp" && !withText;
    }
    case "Input.insertText":
      return keysExactly(p, ["text"]) && plainText(p.text) && p.text.length > 0;
    case "Input.imeSetComposition":
      return keysExactly(p, ["text", "selectionStart", "selectionEnd"]) && plainText(p.text) && int(p.selectionStart, 0, MAX_TEXT * 2)
        && int(p.selectionEnd, p.selectionStart, p.text.length);
    default:
      return false;
  }
}

// ---------- origins ----------

function isLoopback(h) {
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

/** "https://host[:port]" for http(s) URLs, else null. Plain http only on loopback. */
export function originOf(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.protocol === "http:" && !isLoopback(u.hostname)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

let rules = null;
let exceptions = null;
function loadPsl() {
  if (rules) return;
  rules = new Set();
  exceptions = new Set();
  for (const r of PSL_RULES.split(" ")) if (r.startsWith("!")) exceptions.add(r.slice(1)); else if (r) rules.add(r);
}

/** Registrable domain (eTLD+1) by the Public Suffix List, null when the host is itself a public suffix. */
export function registrableDomain(host) {
  loadPsl();
  const labels = String(host).toLowerCase().replace(/\.$/, "").split(".");
  if (labels.some((l) => !l)) return null;
  let suffix = 1; // the implicit "*" rule
  for (let i = 0; i < labels.length; i++) {
    const s = labels.slice(i).join(".");
    if (exceptions.has(s)) { suffix = labels.length - i - 1; break; }
    const wild = i + 1 < labels.length ? `*.${labels.slice(i + 1).join(".")}` : "";
    if (rules.has(s) || (wild && rules.has(wild))) { suffix = labels.length - i; break; }
  }
  return labels.length > suffix ? labels.slice(labels.length - suffix - 1).join(".") : null;
}

/** What the phone shows big on the card: the registrable domain, or the host for IPs and localhost. */
export function siteLabel(origin) {
  const o = originOf(origin);
  if (!o) return null;
  const u = new URL(o);
  const h = u.hostname;
  if (isLoopback(h) || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.startsWith("[")) return u.host;
  return registrableDomain(h) ?? h;
}

/** Scheme, registrable domain and port. IPs and localhost only match themselves. */
export function siteOf(origin) {
  const o = originOf(origin);
  if (!o) return null;
  const u = new URL(o);
  const h = u.hostname;
  if (isLoopback(h) || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.startsWith("[")) return `${u.protocol}//${u.host}`;
  const reg = registrableDomain(h);
  return reg ? `${u.protocol}//${reg}${u.port ? `:${u.port}` : ""}` : null;
}

export function sameSite(a, b) {
  const sa = siteOf(a);
  return !!sa && sa === siteOf(b);
}

/** The offered origin plus the same-site auth redirects listed in the offer, nothing else. */
export function allowedOrigins(origin, extra) {
  const o = originOf(origin);
  if (!o) return [];
  const out = [o];
  for (const x of Array.isArray(extra) ? extra : []) {
    const ox = originOf(x);
    if (ox && sameSite(ox, o) && !out.includes(ox)) out.push(ox);
  }
  return out;
}

// ---------- the phone's accept signature ----------

/**
 * UTF-8 message the phone signs with its approval key: the offer's id, origin, tabId and expiresAt (ms
 * epoch), then "accept", or "accept-shared" when another debugger is attached and the user confirmed.
 */
export function takeoverMessage(id, origin, tabId, expiresAt, shared) {
  return `pajama-takeover-v1|${id}|${origin}|${tabId}|${expiresAt}|${shared ? "accept-shared" : "accept"}`;
}

/** The longest an offer may live (10 min) plus clock slack: a signed expiresAt beyond this is refused. */
export const MAX_OFFER_MS = 10 * 60_000 + 60_000;

function b64bytes(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/_=-]*$/.test(s)) throw new Error("bad base64");
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "").padEnd(Math.ceil(s.replace(/=+$/, "").length / 4) * 4, "="));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** DER ECDSA signature to raw r||s (64 bytes), null if it is not exactly one well-formed SEQUENCE. */
export function derToP1363(d) {
  if (d.length < 8 || d[0] !== 0x30 || d[1] !== d.length - 2) return null;
  let i = 2;
  const out = new Uint8Array(64);
  for (let n = 0; n < 2; n++) {
    if (d[i] !== 0x02) return null;
    let len = d[i + 1];
    let at = i + 2;
    if (len < 1 || len > 33 || at + len > d.length) return null;
    while (len > 32 && d[at] === 0) { at++; len--; }
    if (len > 32) return null;
    out.set(d.subarray(at, at + len), n * 32 + 32 - len);
    i = at + len;
  }
  return i === d.length ? out : null;
}

/** ECDSA P-256 SHA-256 check against the pinned approval keys (X9.63, base64). WebCrypto only. */
export async function verifyTakeoverSig(keysB64, message, sigB64, subtle = globalThis.crypto.subtle) {
  let raw;
  try {
    const sig = b64bytes(sigB64);
    raw = sig.length === 64 ? sig : derToP1363(sig);
  } catch {
    return false;
  }
  if (!raw) return false;
  const data = new TextEncoder().encode(message);
  for (const k of Array.isArray(keysB64) ? keysB64 : []) {
    try {
      const pub = b64bytes(k);
      if (pub.length !== 65 || pub[0] !== 4) continue;
      const key = await subtle.importKey("raw", pub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      if (await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, data)) return true;
    } catch { /* next key */ }
  }
  return false;
}
