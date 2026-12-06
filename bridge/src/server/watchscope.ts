// What a watch-scoped connection may do. The iPhone opens one in the background, without Face ID,
// signed with its watch key, only to serve the paired Apple Watch. Everything else needs the
// Face ID identity key (a normal connection).
//
// The bridge enforces the watch's limits itself, never trusting the iPhone to: quick replies only from
// the preset list the iPhone registered over a Face ID connection (`watch.policy.set`), prompt answers
// only when that registration turned them on (and only for read-only prompts, checked in server.ts on
// the fresh screen), and new Claude sessions only in folders the iPhone itself started Claude in lately.
import fs from "node:fs";
import path from "node:path";
import { pajamaHome, writeSecretFile } from "../config.ts";

type Req = { t?: unknown; [k: string]: unknown };

/** The watch's own fixed replies (WatchQuickReply: "yes", "continue"), always allowed. */
export const BUILTIN_REPLIES: readonly string[] = ["yes", "continue"];
/** The iPhone's default quick replies (CustomReplies.defaults): all an old phone that never registered gets. */
export const DEFAULT_PRESETS: readonly string[] = ["continue", "run the tests", "commit it"];
export const MAX_PRESETS = 12;
export const MAX_PRESET_LENGTH = 60;
/** How many folders of full-scope Claude starts a watch may start Claude in. */
export const RECENT_FOLDERS = 20;

/** What one device's watch may do, registered by the iPhone over a Face ID connection. */
export interface WatchPolicy {
  /** The iPhone's quick replies. Null = never registered (an older app): DEFAULT_PRESETS. */
  presets: string[] | null;
  /** "Answer Claude prompts from watch". False until the iPhone says otherwise. */
  promptAnswers: boolean;
  /** Folders of the device's own full-scope Claude starts, newest first. */
  recentFolders: string[];
}

export const EMPTY_POLICY: WatchPolicy = Object.freeze({ presets: null, promptAnswers: false, recentFolders: [] }) as WatchPolicy;

/** One line the watch may type: no control, bidi or line separator characters. */
const LINE_RE = /^[^\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+$/u;

/** A preset list from the iPhone: one-line strings of 1 to 60 characters, trimmed, no duplicates, at most 12. Null if not a list. */
export function normalizePresets(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const t = x.trim();
    if (!t || [...t].length > MAX_PRESET_LENGTH || !LINE_RE.test(t) || out.includes(t)) continue;
    out.push(t);
    if (out.length === MAX_PRESETS) break;
  }
  return out;
}

/** A folder as the watch rules compare it: absolute, normalized, no trailing slash. Null otherwise. */
export function folderKey(p: unknown): string | null {
  if (typeof p !== "string" || !p.startsWith("/") || p.length > 1024 || p.includes("\0")) return null;
  return path.resolve(p);
}

/** Per-device watch policies in <PAJAMA_HOME>/watch-policy.json (0600), read fresh on every use. */
export class WatchPolicyStore {
  private file: string;
  constructor(file = path.join(pajamaHome(), "watch-policy.json")) { this.file = file; }

  private load(): Record<string, WatchPolicy> {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return j && typeof j === "object" && !Array.isArray(j) ? j : {};
    } catch { return {}; }
  }

  private save(all: Record<string, WatchPolicy>): void { writeSecretFile(this.file, JSON.stringify(all) + "\n"); }

  get(deviceId: string | null | undefined): WatchPolicy {
    const e = deviceId ? this.load()[deviceId] : undefined;
    if (!e || typeof e !== "object") return { ...EMPTY_POLICY, recentFolders: [] };
    return {
      presets: e.presets === null ? null : normalizePresets(e.presets),
      promptAnswers: e.promptAnswers === true,
      recentFolders: Array.isArray(e.recentFolders) ? e.recentFolders.map(folderKey).filter((x): x is string => !!x).slice(0, RECENT_FOLDERS) : [],
    };
  }

  /** `watch.policy.set` from a full-scope connection. */
  setPolicy(deviceId: string, presets: string[], promptAnswers: boolean): WatchPolicy {
    const all = this.load();
    const cur = this.get(deviceId);
    all[deviceId] = { ...cur, presets, promptAnswers };
    this.save(all);
    return all[deviceId];
  }

  /** A full-scope Claude start in these folders (requested and real): they move to the front. */
  addRecentFolders(deviceId: string, folders: (string | null | undefined)[]): void {
    const keys = [...new Set(folders.map(folderKey).filter((x): x is string => !!x))];
    if (!keys.length) return;
    const all = this.load();
    const cur = this.get(deviceId);
    all[deviceId] = { ...cur, recentFolders: [...keys, ...cur.recentFolders.filter((f) => !keys.includes(f))].slice(0, RECENT_FOLDERS) };
    this.save(all);
  }

  isRecentFolder(deviceId: string | null | undefined, folder: unknown): boolean {
    const k = folderKey(folder);
    return !!k && this.get(deviceId).recentFolders.includes(k);
  }

  revoke(deviceId: string): void {
    const all = this.load();
    if (!(deviceId in all)) return;
    delete all[deviceId];
    this.save(all);
  }
}

/** Read-only requests plus the watch's own actions. Anything not listed is refused. */
const ALLOWED = new Set([
  "ping", "snapshot", "subscribe", "unsubscribe", "scrollback", "tab.account", "usage.get",
  "input", "key", "tab.create", "claude.start",
  "agent.say", "agent.approve", "agent.history", "agent.active", "agent.brain.get", "agent.brief.get",
  "voice.subscribe", "voice.stop", "stt",
]);

const HASH = /^[0-9a-f]{64}$/;
/** A quick reply: one line of at most 60 printable characters, then Enter (CustomReplies.maxLength). */
const REPLY = /^[^\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]{1,60}\r$/u;

export type WatchRefusal = { code: "E_NEEDS_FACE_ID" | "E_PROMPT_ANSWERS_OFF"; message: string };
const faceId = (message: string): WatchRefusal => ({ code: "E_NEEDS_FACE_ID", message });

/** The replies a watch may type for this policy (without the Enter). */
export function allowedReplies(p: WatchPolicy): Set<string> {
  return new Set([...(p.presets ?? DEFAULT_PRESETS), ...BUILTIN_REPLIES]);
}

/** The same vocabulary the iPhone's QuickReplyGate forwards, checked again here against the registered presets. */
function paneWriteRefusal(m: Req, p: WatchPolicy): WatchRefusal | null {
  if (m.requireClaude !== true) return faceId("the watch can only answer a verified Claude");
  if (m.expect === "waiting") {
    if (typeof m.dialogHash !== "string" || !HASH.test(m.dialogHash)) return faceId("the watch can only answer a verified Claude");
    // Esc declines, so it needs no opt-in. A digit approves: only with "Answer Claude prompts from watch" on.
    if (m.t === "key" && m.key === "esc") return null;
    if (m.t === "input" && typeof m.text === "string" && /^[1-9]$/.test(m.text)) {
      return p.promptAnswers ? null : { code: "E_PROMPT_ANSWERS_OFF", message: "E_PROMPT_ANSWERS_OFF: answering Claude prompts from the watch is off on the iPhone" };
    }
    return faceId("the watch can only pick a prompt option or press Esc");
  }
  if (m.expect === "idle") {
    if (m.t === "key") return m.key === "esc" || m.key === "ctrl-c" ? null : faceId("the watch can only send a quick reply");
    if (typeof m.text === "string" && REPLY.test(m.text) && allowedReplies(p).has(m.text.slice(0, -1))) return null;
    return faceId("the watch can only send one of your quick replies");
  }
  return faceId("the watch can only answer a verified Claude");
}

/** Null when allowed, else the code and reason. `p`: the device's registered watch policy. */
export function watchRefusal(m: Req, p: WatchPolicy = EMPTY_POLICY): WatchRefusal | null {
  const t = typeof m.t === "string" ? m.t : "";
  if (!ALLOWED.has(t)) return faceId(`${t || "this"} needs Face ID on the iPhone`);
  // Pane writes only into a verified Claude in the state the watch saw (quick replies, Stop, Exit).
  if (t === "input" || t === "key") return paneWriteRefusal(m, p);
  // New tabs only start Claude, never a command or another CLI, and only in a folder of a recent
  // Claude start from the iPhone itself. claude.start is checked on the pane's real folder in server.ts.
  if (t === "tab.create") {
    if (m.claude !== true || m.command != null || m.profile != null || (m.provider != null && m.provider !== "claude")) {
      return faceId("the watch can only open a Claude tab");
    }
    const k = folderKey(m.cwd);
    if (!k || !p.recentFolders.includes(k)) return faceId("the watch can only start Claude in a folder you used from the iPhone recently");
  }
  // Watch key only, so tier 3 stays on the iPhone's Face ID approval key.
  if (t === "agent.approve" && m.key !== "watch") return faceId("the watch approves with its own key");
  return null;
}

/** watchRefusal's reason only. */
export function watchScopeRefusal(m: Req, p: WatchPolicy = EMPTY_POLICY): string | null {
  return watchRefusal(m, p)?.message ?? null;
}
