// Clusty Takeover service worker. Streams ONE offered tab to the Pajama bridge (native messaging,
// host com.lukashellesch.clusty) and replays the phone's taps and typing into it.
// Rules (docs/ROUND7.md Part B, security review 2026-11-20):
// - It trusts no host blindly: `start` needs the phone's approval-key signature over
//   (id, origin, tabId), checked here with WebCrypto against the keys pinned at install (keys.js).
// - tab.info answers only for the active tab or a tab another tool (Claude in Chrome) drives.
// - Only the offered tabId, only the CDP calls in policy.js with exact params, input stops when the
//   tab leaves the allowed origins, nothing is stored, nothing is logged.
import { APPROVAL_KEYS } from "./keys.js";
import {
  allowedOrigins, cdpAllowed, FOCUS_KINDS, FOCUS_PROBE, INPUT_METHODS, ISOLATED_WORLD, MAX_OFFER_MS, originOf, takeoverMessage, verifyTakeoverSig,
} from "./policy.js";

const HOST = "com.lukashellesch.clusty";
const QUALITY = 60;
const MAX_W = 1600;
const MAX_H = 1600;
const MIN_ACK_MS = 1000 / 30;
const INFO_PER_MIN = 10;

let port = null;
let backoff = 1000;
let retry = null;
/** {sid, tabId, origin, allowed, nextAckAt, attached, ctx} while a takeover runs, else null. */
let session = null;
/**
 * Ids that already started once, with their signed expiry, in chrome.storage.session: they survive a
 * service worker restart, and the signed expiresAt covers a browser restart (an expired id never starts).
 */
async function claimSid(sid, expiresAt) {
  const key = `used:${sid}`;
  const got = await chrome.storage.session.get(key);
  if (got[key]) return false;
  const all = await chrome.storage.session.get(null);
  const stale = Object.keys(all).filter((k) => k.startsWith("used:") && Number(all[k]) < Date.now());
  if (stale.length) await chrome.storage.session.remove(stale);
  await chrome.storage.session.set({ [key]: expiresAt });
  return true;
}
let infoTimes = [];

function connect() {
  if (port) return;
  retry = null;
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch {
    port = null;
    schedule();
    return;
  }
  port.onMessage.addListener((m) => { backoff = 1000; void onHost(m); });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError; // read it so Chrome does not report it as unchecked
    port = null;
    if (session) void endSession("disconnected", false);
    schedule();
  });
  post({ t: "hello", v: 2, version: chrome.runtime.getManifest().version });
}

function schedule() {
  if (retry) return;
  retry = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 60_000);
}

function post(m) {
  try { port?.postMessage(m); } catch { /* port gone, onDisconnect follows */ }
}

/** The single CDP gate: offered tab only, allowlisted method and exact params only. */
async function cdp(tabId, method, params) {
  if (!session || tabId !== session.tabId) throw new Error("not the offered tab");
  if (!cdpAllowed(method, params)) throw new Error("cdp call refused");
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

/** True when a debugger other than this takeover is attached to the tab (Claude in Chrome, DevTools). */
async function otherDebugger(tabId) {
  const targets = await chrome.debugger.getTargets();
  const t = targets.find((x) => x.tabId === tabId);
  const mine = session && session.tabId === tabId && session.attached;
  return !!t?.attached && !mine;
}

/** The fixed focus probe, evaluated in an isolated world (no Runtime.enable, page scripts cannot patch it). */
async function focusKind(s) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (session !== s) return "none";
    try {
      if (!s.ctx) {
        const tree = await cdp(s.tabId, "Page.getFrameTree", {});
        const w = await cdp(s.tabId, "Page.createIsolatedWorld", { frameId: String(tree?.frameTree?.frame?.id ?? ""), worldName: ISOLATED_WORLD, grantUniveralAccess: false });
        s.ctx = w?.executionContextId;
      }
      const r = await cdp(s.tabId, "Runtime.evaluate", { expression: FOCUS_PROBE, contextId: s.ctx, returnByValue: true, silent: true });
      const v = r?.result?.value;
      return FOCUS_KINDS.includes(v) ? v : "none";
    } catch {
      s.ctx = null; // the world died with a navigation: make a new one once
    }
  }
  return "none";
}

/** Only the active tab of the last focused window, or a given tab that is active or driven by another tool. */
async function tabInfo(tabId) {
  const now = Date.now();
  infoTimes = infoTimes.filter((t) => now - t < 60_000);
  if (infoTimes.length >= INFO_PER_MIN) throw new Error("too many tab requests");
  infoTimes.push(now);
  let tab;
  if (Number.isInteger(tabId)) tab = await chrome.tabs.get(tabId);
  else [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error("no tab");
  const other = await otherDebugger(tab.id);
  if (!tab.active && !other) throw new Error("only the active tab or a tab another tool drives can be offered");
  // The origin only, never the full URL (paths and queries can carry tokens).
  return { tabId: tab.id, origin: originOf(tab.url), title: String(tab.title ?? "").slice(0, 200), width: tab.width ?? 0, height: tab.height ?? 0, otherDebugger: other };
}

async function start(m) {
  if (session) throw new Error("a takeover is already running");
  if (!Number.isInteger(m.tabId) || typeof m.sid !== "string" || m.sid.length > 64 || typeof m.sig !== "string" || !Number.isInteger(m.expiresAt)) throw new Error("bad start");
  const now = Date.now();
  if (m.expiresAt <= now || m.expiresAt > now + MAX_OFFER_MS) throw new Error("E_EXPIRED: the takeover offer is expired or not plausible");
  const tab = await chrome.tabs.get(m.tabId);
  const origin = originOf(tab.url);
  if (!origin || origin !== m.origin) throw new Error("the tab is not on the offered origin");
  const shared = m.shared === true;
  // The phone's Face ID signature, checked here, so no process on the socket can start a takeover alone.
  if (!(await verifyTakeoverSig(APPROVAL_KEYS, takeoverMessage(m.sid, origin, tab.id, m.expiresAt, shared), m.sig))) throw new Error("E_SIGNATURE: the phone signature does not verify");
  if (!(await claimSid(m.sid, m.expiresAt))) throw new Error("E_REPLAY: this takeover id was already used");
  if ((await otherDebugger(tab.id)) && !shared) throw new Error("E_OTHER_DEBUGGER: another tool is controlling this tab");
  session = { sid: m.sid, tabId: tab.id, origin, allowed: allowedOrigins(origin, m.allow), nextAckAt: 0, attached: false, ctx: null };
  try {
    // Hidden tabs paint no frames: bring the tab and its window to the front first.
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.debugger.attach({ tabId: tab.id }, "1.3");
    session.attached = true;
    const shot = await cdp(tab.id, "Page.captureScreenshot", { format: "jpeg", quality: QUALITY });
    if (shot?.data) post({ t: "frame", sid: m.sid, data: shot.data, meta: { deviceWidth: tab.width, deviceHeight: tab.height, offsetTop: 0, pageScaleFactor: 1 } });
    await cdp(tab.id, "Page.startScreencast", { format: "jpeg", quality: QUALITY, maxWidth: MAX_W, maxHeight: MAX_H, everyNthFrame: 1 });
  } catch (e) {
    await endSession("failed", false);
    throw e;
  }
  return { origin, allowed: session.allowed };
}

async function endSession(reason, notify = true) {
  const s = session;
  if (!s) return;
  session = null;
  if (s.attached) {
    try { await chrome.debugger.sendCommand({ tabId: s.tabId }, "Page.stopScreencast", {}); } catch { /* tab gone */ }
    try { await chrome.debugger.detach({ tabId: s.tabId }); } catch { /* already detached */ }
  }
  if (notify) post({ t: "ended", sid: s.sid, reason });
}

/** Input is refused (and the takeover ends) the moment the tab is off the allowed origins. */
async function originStillOk(s) {
  const tab = await chrome.tabs.get(s.tabId).catch(() => null);
  const o = tab ? originOf(tab.url) : null;
  if (o && s.allowed.includes(o)) return true;
  await endSession(tab ? "navigated" : "cancelled");
  return false;
}

async function onHost(m) {
  if (!m || typeof m !== "object") return;
  const reply = (ok, body) => { if (m.rid !== undefined) post({ t: "reply", rid: m.rid, ok, ...body }); };
  try {
    switch (m.t) {
      case "tab.info": return reply(true, { tab: await tabInfo(m.tabId) });
      case "start": return reply(true, await start(m));
      case "stop": {
        if (session && session.sid === m.sid) await endSession(String(m.reason ?? "done"), false);
        return reply(true, {});
      }
      case "cdp": {
        const s = session;
        if (!s || s.sid !== m.sid) throw new Error("no such takeover");
        if (!INPUT_METHODS.includes(m.method)) throw new Error("only input methods");
        if (!(await originStillOk(s))) throw new Error("navigated away from the offered origin");
        await cdp(s.tabId, m.method, m.params);
        return reply(true, {});
      }
      case "focus": {
        const s = session;
        if (!s || s.sid !== m.sid) throw new Error("no such takeover");
        return reply(true, { kind: await focusKind(s) });
      }
      default: return reply(false, { error: "unknown message" });
    }
  } catch (e) {
    return reply(false, { error: String(e?.message ?? e).slice(0, 200) });
  }
}

chrome.debugger.onEvent.addListener((src, method, params) => {
  const s = session;
  if (!s || src.tabId !== s.tabId || method !== "Page.screencastFrame") return;
  const md = params.metadata ?? {};
  // A cross-origin navigation can paint a frame before tabs.onUpdated ends the session: check the
  // tab's current URL for every frame and drop (and end the session on) anything outside the allowed origins.
  chrome.tabs.get(s.tabId).then((tab) => {
    if (session !== s) return;
    const o = originOf(tab?.pendingUrl || tab?.url || "");
    if (!o || !s.allowed.includes(o)) { void endSession("navigated"); return; }
    post({ t: "frame", sid: s.sid, data: params.data, meta: { deviceWidth: md.deviceWidth, deviceHeight: md.deviceHeight, offsetTop: md.offsetTop ?? 0, pageScaleFactor: md.pageScaleFactor ?? 1 } });
  }).catch(() => {});
  // Every frame must be acked or Chrome stops sending. Throttled to 30 fps (steel-browser).
  const now = Date.now();
  const at = Math.max(now, s.nextAckAt);
  s.nextAckAt = at + MIN_ACK_MS;
  setTimeout(() => {
    if (session === s) cdp(s.tabId, "Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
  }, at - now);
});

// Cancel on Chrome's "started debugging this browser" bar is the Mac-side kill switch.
chrome.debugger.onDetach.addListener((src) => {
  if (session && src.tabId === session.tabId) { session.attached = false; void endSession("cancelled"); }
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  const s = session;
  if (!s || tabId !== s.tabId || !info.url) return;
  s.ctx = null;
  const o = originOf(info.url);
  if (!o || !s.allowed.includes(o)) void endSession("navigated");
  else post({ t: "origin", sid: s.sid, origin: o });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (session && tabId === session.tabId) { session.attached = false; void endSession("cancelled"); }
});

// These listeners also wake the worker, which then reconnects to the host.
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.tabs.onActivated.addListener(connect);
connect();
