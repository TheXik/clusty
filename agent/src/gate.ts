// Deterministic permission policy. The model can propose, only the user can dispose.
//
// Three layers, all in code:
// 1. PreToolUse hook: denies every tool that is not one of ours, forces "ask" for approval tools.
// 2. canUseTool: denies foreign tools, counts actions, resolves the target from the live tree,
//    builds the canonical action bytes and asks the phone. The approval is recorded under the
//    hash of the model's normalized input.
// 3. Tool handlers call `ensureApproved()` before acting. It consumes the recorded approval at
//    once (even if the handler bails out later), re-resolves the target from the live tree and
//    refuses when anything differs from what the user approved. Without a recorded approval it
//    denies (fails closed), so nothing destructive runs without a yes even if the SDK skipped 1 and 2.

import { createHash, randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { AuditLog } from './audit.ts';
import { redactArgs } from './audit.ts';
import {
  KEYS,
  type ApprovalAnswer,
  type ApprovalRequest,
  type ApprovalTier,
  type ApprovalToolName,
  type SessionKind,
} from './types.ts';
import { taskLabel } from './lieutenant.ts';
import { destructiveLabels, hasInvisible, mentionsCredentials, sanitizeForTerminal, sanitizeLabel, stripControl, textWarnings } from './sanitize.ts';
import { composeTaskText, composeWorkerPrompt, CONTEXT_MAX, specFrom, TemplateError, type BriefSpec } from './template.ts';
import { FOLDER_NAME_RE, resolveFolder } from './folders.ts';
import { defaultWorkerRoots } from './roots.ts';

/** The template fields of a tool input, or null. An incomplete template is E_INVALID_ARGS. */
function templateSpec(input: Record<string, unknown>, multiline: boolean): BriefSpec | null {
  try {
    return specFrom(input, { multiline });
  } catch (err) {
    if (err instanceof TemplateError) throw new InvalidArgs(err.message);
    throw err;
  }
}

/** The template as flat signed args (sorted by stableStringify anyway). */
function specArgs(spec: BriefSpec): Record<string, string> {
  return { objective: spec.objective, output: spec.output, boundaries: spec.boundaries, done: spec.done, ...(spec.budget ? { budget: spec.budget } : {}) };
}

export type { ApprovalToolName } from './types.ts';

export const SERVER_NAME = 'yaplord';
export const TOOL_PREFIX = `mcp__${SERVER_NAME}__`;
export const ACTION_PREFIX = 'pajama-action-v1';

export const READ_TOOLS = ['list_groups', 'find_folder', 'list_terminals', 'terminal_status', 'brief_me', 'list_handoffs'] as const;
export const FREE_TOOLS = ['create_group', 'move_tab'] as const;
export const APPROVAL_TOOLS = ['send_to_terminal', 'spawn_worker', 'close_tab'] as const;
export const ALL_TOOLS = [...READ_TOOLS, ...FREE_TOOLS, ...APPROVAL_TOOLS] as const;
/** Tools that change something in iTerm2. Each call counts against the per-turn action cap. */
export const ACTION_TOOLS = [...FREE_TOOLS, ...APPROVAL_TOOLS] as const;

export type ToolName = (typeof ALL_TOOLS)[number];

export const MAX_WORKER_PROMPT = 4000;
export const DEFAULT_LIMITS = { actionsPerTurn: 6, promptsPerTurn: 4, promptsPerMinute: 6 } as const;
export const APPROVAL_TTL_MS = 60_000;

/** Error codes the model sees. Never free text from a terminal or from iTerm2. */
export type ErrorCode =
  | 'E_DENIED'
  | 'E_APPROVAL_TIMEOUT'
  | 'E_LIMIT'
  | 'E_INVALID_ARGS'
  | 'E_NOT_FOUND'
  | 'E_TARGET_CHANGED'
  | 'E_TERMINAL_FAILED';

export class GateError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'GateError';
  }
}
export class ApprovalDenied extends GateError {
  constructor(message = 'the user denied this action. Do not retry it unless asked.') {
    super('E_DENIED', message);
    this.name = 'ApprovalDenied';
  }
}
export class InvalidArgs extends GateError {
  constructor(message: string) {
    super('E_INVALID_ARGS', message);
    this.name = 'InvalidArgs';
  }
}
export class NotFound extends GateError {
  constructor(message: string) {
    super('E_NOT_FOUND', message);
    this.name = 'NotFound';
  }
}
export class LimitReached extends GateError {
  constructor(message: string) {
    super('E_LIMIT', message);
    this.name = 'LimitReached';
  }
}

/** `mcp__yaplord__send_to_terminal` -> `send_to_terminal`, anything else -> null. */
export function ownToolName(fullName: string): ToolName | null {
  if (!fullName.startsWith(TOOL_PREFIX)) return null;
  const short = fullName.slice(TOOL_PREFIX.length);
  return (ALL_TOOLS as readonly string[]).includes(short) ? (short as ToolName) : null;
}

export function requiresApproval(short: string): short is ApprovalToolName {
  return (APPROVAL_TOOLS as readonly string[]).includes(short);
}

export function isActionTool(short: string): boolean {
  return (ACTION_TOOLS as readonly string[]).includes(short);
}

const ID_RE = /^[A-Za-z0-9:_.\-]{1,128}$/;

function id(value: unknown, field: string): string {
  const s = String(value ?? '');
  if (!ID_RE.test(s)) throw new InvalidArgs(`${field} is not a valid id`);
  return s;
}

/**
 * Absolute path, `~/` expanded, or a bare project folder name from find_folder ("my-web",
 * "personal/my-web"), which `prepare` resolves under the worker roots (ROUND8 item 3). Existence and
 * roots are checked later in `checkWorkerCwd`.
 */
function absPath(value: unknown, field: string): string {
  let s = stripControl(String(value ?? ''), { max: 1024 }).trim();
  if (s === '~' || s.startsWith('~/')) s = path.join(os.homedir(), s.slice(1));
  if (!path.isAbsolute(s)) {
    if (FOLDER_NAME_RE.test(s) && !s.split('/').some((p) => p === '..' || p === '.')) return s;
    throw new InvalidArgs(`${field} must be a folder name from find_folder, an absolute path or start with ~/`);
  }
  return path.resolve(s);
}

/**
 * Canonical, sanitized form of what the model asked for. Pure and idempotent.
 * This is the approval key. Tree-derived fields are added by the target resolver.
 */
export function normalizeArgs(tool: ApprovalToolName, input: Record<string, unknown>, o: { userName?: string } = {}): Record<string, unknown> {
  switch (tool) {
    case 'send_to_terminal': {
      // Refuse rather than strip, so a hidden-text attempt is visible instead of silently cleaned.
      if (hasInvisible(String(input.text ?? ''))) throw new InvalidArgs('text contains invisible characters, refused');
      const text = sanitizeForTerminal(String(input.text ?? ''));
      const rawKey = input.key === undefined || input.key === null ? 'enter' : String(input.key);
      if (rawKey !== 'none' && !(KEYS as readonly string[]).includes(rawKey)) {
        throw new InvalidArgs(`key must be one of none, ${KEYS.join(', ')}`);
      }
      // task: card label only. Part of the signed bytes, never read by assess().
      const task = taskLabel(input.task);
      // A new task needs the brief template (ROUND7 item 4). The typed text is composed from it, so
      // the signed bytes are exactly what Claude gets. Pure and idempotent: a second pass over the
      // result composes the same text again.
      const spec = task ? templateSpec(input, false) : null;
      if (task && !spec) throw new InvalidArgs('a task needs the brief template: at least an objective (output, boundaries, done and budget are optional)');
      if (spec) {
        if (hasInvisible(String(input.context ?? ''))) throw new InvalidArgs('context contains invisible characters, refused');
        const context = sanitizeLabel(input.context, 4000);
        if (context.length > 600) throw new InvalidArgs('context is longer than 600 characters');
        const composed = sanitizeForTerminal(composeTaskText(spec, context, o.userName));
        if (text !== '' && text !== composed) throw new InvalidArgs('with a task the text is built from the template: leave text empty and put extra words in context');
        if (rawKey !== 'enter') throw new InvalidArgs('a task is submitted with key enter');
        return { sessionId: id(input.sessionId, 'sessionId'), text: composed, key: rawKey, task, ...specArgs(spec), ...(context ? { context } : {}) };
      }
      if (text === '' && rawKey === 'none') throw new InvalidArgs('nothing to send');
      return { sessionId: id(input.sessionId, 'sessionId'), text, key: rawKey, ...(task ? { task } : {}) };
    }
    case 'spawn_worker': {
      if (hasInvisible(String(input.prompt ?? '')) || hasInvisible(String(input.context ?? ''))) throw new InvalidArgs('prompt contains invisible characters, refused');
      // The brief template is required (ROUND7 item 4). The task file is composed from it.
      const spec = templateSpec(input, true);
      if (!spec) throw new InvalidArgs('spawn_worker needs the brief template: at least an objective (output, boundaries, done, budget and context are optional)');
      const context = stripControl(String(input.context ?? ''), { keepNewlines: true }).replace(/\t/g, ' ').trim();
      if (context.length > CONTEXT_MAX) throw new InvalidArgs(`context is longer than ${CONTEXT_MAX} characters`);
      const prompt = composeWorkerPrompt(spec, context, o.userName);
      const given = stripControl(String(input.prompt ?? ''), { keepNewlines: true }).trim();
      if (given && given !== prompt) throw new InvalidArgs('the task file is built from the template: leave prompt out and put extra words in context');
      if (prompt.length > MAX_WORKER_PROMPT) throw new InvalidArgs(`the brief is longer than ${MAX_WORKER_PROMPT} characters`);
      const group = sanitizeLabel(input.group, 40);
      if (!group) throw new InvalidArgs('group is empty');
      const title = sanitizeLabel(input.title, 60) || 'worker';
      const task = taskLabel(input.task);
      return { group, title, cwd: absPath(input.cwd, 'cwd'), prompt, ...(task ? { task } : {}), ...specArgs(spec), ...(context ? { context } : {}) };
    }
    case 'close_tab':
      return { tabId: id(input.tabId, 'tabId') };
  }
}

/** JSON with sorted keys, so equal args give equal bytes. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The exact bytes the phone shows and signs (sha256 of them). */
export function actionBytes(tool: string, args: Record<string, unknown>): Buffer {
  return Buffer.from(`${ACTION_PREFIX}\n${tool}\n${stableStringify(args)}`, 'utf8');
}

export function actionKey(tool: string, args: Record<string, unknown>): string {
  return createHash('sha256').update(actionBytes(tool, args)).digest('hex');
}

/** Directories that are never a worker cwd, even inside an allowed root. */
const DENIED_DIR_PARTS = new Set(['.ssh', '.gnupg', '.aws', '.claude', '.agents', '.codex', '.config', '.kube', '.docker', 'Library']);

/**
 * A worker cwd must exist, be a directory, and resolve (symlinks followed) strictly inside one
 * of the allowed roots, never a root itself, $HOME or a credentials folder.
 */
export async function checkWorkerCwd(cwd: string, roots: string[]): Promise<string> {
  if (!roots.length) throw new InvalidArgs('no project folders are set up: set workerRoots in the bridge config.json');
  const st = await stat(cwd).catch(() => null);
  if (!st?.isDirectory()) throw new InvalidArgs('cwd is not an existing directory');
  const real = await realpath(cwd);
  const home = await realpath(os.homedir()).catch(() => os.homedir());
  if (real === '/' || real === home) throw new InvalidArgs('cwd may not be / or the home folder');
  const realRoots = await Promise.all(roots.map((r) => realpath(r).catch(() => null)));
  const inside = realRoots.some((r) => r && real !== r && real.startsWith(r + path.sep));
  if (realRoots.some((r) => r && real === r)) throw new InvalidArgs('cwd may not be an allowed root itself, pick a project folder inside it');
  if (!inside) throw new InvalidArgs(`cwd must be inside ${roots.map((r) => r.replace(os.homedir(), '~')).join(' or ')}`);
  if (real.split(path.sep).some((part) => DENIED_DIR_PARTS.has(part))) throw new InvalidArgs('cwd is inside a protected folder');
  return real;
}

/** Live target info the gate binds into an approval. Provided by the tools layer from listTree(). */
export interface TargetInfo {
  /** send_to_terminal */
  session?: {
    tabId: string; job: string; kind: SessionKind; title: string; waiting: boolean; statusOk: boolean; detail?: string;
    /** Spoken name: the folder, else a generic word. Never bound into an approval. */
    name?: string;
    /** The tab's group name when Lukáš set it (not tmux-backed). For the read-back only, never bound into an approval. */
    group?: string;
  };
  /** close_tab */
  tab?: { title: string; jobs: string[]; /** As session.group. */ group?: string };
  /** spawn_worker: the target group's name when it exists and Lukáš set it. Read-back only, never bound. */
  spawnGroup?: string;
}

export interface TurnContext {
  utterance: string | null;
  influencedByTerminalOutput: boolean;
  /** Hands-free talk mode: the utterance is whatever was said near the phone, so it never counts as dictation. */
  handsFree?: boolean;
}

export interface GateOptions {
  requestApproval: (req: ApprovalRequest) => Promise<ApprovalAnswer>;
  /** Live target lookup. Throws NotFound when the session or tab is gone. */
  lookup?: (tool: ApprovalToolName, args: Record<string, unknown>) => Promise<TargetInfo>;
  /** One-line summary for the phone. Optional, falls back to a generic line. */
  describe?: (tool: ApprovalToolName, args: Record<string, unknown>, target: TargetInfo) => string;
  /**
   * Spoken read-back (ROUND7 item 6, ROUND8 item 2): one code-built line for every tier, from the
   * task label, the group and words Lukáš said only, never from terminal text. The signed approval
   * is still asked for every tier, this only tells Lukáš what is waiting on his phone. The request's
   * `readBack` field (shown by the phone) stays tier 1 and 2 only.
   */
  readBack?: (tool: ApprovalToolName, args: Record<string, unknown>, target: TargetInfo, utterance: string | null, influenced: boolean) => string | null;
  /** Speaks the read-back line. */
  onReadBack?: (text: string) => void;
  turn?: () => TurnContext;
  /** Allowed parent folders for worker cwds. Default: defaultWorkerRoots() (roots.ts). */
  workerRoots?: string[];
  /** The user's name in composed briefs ("Context from <name>"). Default "the user". */
  userName?: string;
  ttlMs?: number;
  limits?: Partial<typeof DEFAULT_LIMITS>;
  now?: () => number;
  /** Called around approval waits, so the agent can emit status. */
  onApprovalWait?: (waiting: boolean, tool: ApprovalToolName) => void;
  /** A reason to refuse before the user is asked (e.g. the hand-off cap), or null. */
  refuse?: (tool: ApprovalToolName, args: Record<string, unknown>) => string | null;
  /** Called when an open approval request is withdrawn (timeout, reset, close). */
  onCancel?: (approvalId: string, reason: 'timeout' | 'reset' | 'closed') => void;
  audit?: AuditLog;
  log?: (line: string) => void;
}

interface Approved {
  args: Record<string, unknown>;
  expiresAt: number;
  epoch: number;
  toolUseID?: string;
}

interface Pending {
  controller: AbortController;
  reason: 'timeout' | 'reset' | 'closed' | null;
  /** Withdraws the request: aborts the signal and tells the phone at once. Idempotent. */
  abort: (reason: 'timeout' | 'reset' | 'closed') => void;
}

function defaultSummary(tool: ApprovalToolName, args: Record<string, unknown>): string {
  switch (tool) {
    case 'send_to_terminal':
      return `Type "${args.text}"${args.key === 'none' ? '' : ` then press ${args.key}`} in ${args.kind} session ${args.sessionId} (${args.job})`;
    case 'spawn_worker':
      return `Start a Claude worker "${args.title}" in group ${args.group} at ${args.cwd}. Task: ${args.prompt}`;
    case 'close_tab':
      return `Close tab ${args.tabId} (${(args.jobs as string[] | undefined)?.join(', ') || 'no jobs'})`;
  }
}

/** Keys that can pick, replay or confirm earlier input in Claude Code (Up then Enter, menu picks). */
const REPLAY_KEYS = new Set(['enter', 'tab', 'shift-tab', 'up', 'down', 'left', 'right']);

/** Case-folded word tokens with their clause index (clauses end at . ? ! , ; :). Apostrophes are dropped, so "don't" is "dont". */
function words(s: string): Array<{ w: string; c: number }> {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['\u2019\u02bc]/g, '')
    .split(/[.?!,;:]/)
    .flatMap((part, c) => part.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((w) => ({ w, c })));
}

/** Spoken transcripts have letters, digits, spaces and . , ? ! ' only. Anything else is typed syntax. */
const SPOKEN_CHARS = /^[\p{L}\p{N}\s.,?!'\u2019]*$/u;

/** Answers that pick an option or confirm a prompt. Never trusted as dictated, whatever the utterance says. */
const ANSWER_WORDS = new Set([
  'y', 'n', 'yes', 'no', 'yep', 'yeah', 'nope', 'ok', 'okay', 'k', 'sure', 'continue', 'proceed', 'go', 'accept',
  'allow', 'approve', 'approved', 'deny', 'reject', 'cancel', 'abort', 'stop', 'quit', 'exit', 'q', 'always', 'never',
  'skip', 'retry', 'done', 'enter', 'confirm', 'a', 'da', 'ano', 'áno', 'nie', 'ne', 'jo', 'hej',
]);
const NEGATIONS = new Set(['not', 'dont', 'never', 'no', 'nie', 'ne', 'doesnt', 'didnt', 'cant', 'cannot', 'wont', 'shouldnt', 'mustnt', 'nikdy', 'nerob', 'nepis']);
export const DICTATED_MIN_WORDS = 3;

/**
 * True when the text is, word for word, part of what Lukáš said: only spoken characters (no shell
 * syntax), at least 3 whole words, a contiguous run of the utterance's words, not only answer words
 * (yes, 2, continue...), and no negation up to 3 words before it in the same clause.
 */
export function dictated(text: string, utterance: string | null): boolean {
  if (!utterance) return false;
  // Shell syntax (; | & $ > - / ` ...) never comes out of speech: "run tests; rm -rf /" is not dictated.
  if (!SPOKEN_CHARS.test(text.normalize('NFKC'))) return false;
  const t = words(text).map((x) => x.w);
  if (t.length < DICTATED_MIN_WORDS) return false;
  if (t.every((w) => ANSWER_WORDS.has(w) || /^\d+$/.test(w))) return false;
  const u = words(utterance);
  for (let i = 0; i + t.length <= u.length; i++) {
    if (!t.every((w, j) => u[i + j].w === w)) continue;
    // A negation up to 3 words back in the same clause cancels it ("please don't ever run the migration").
    let negated = false;
    for (let k = 1; k <= 3 && i - k >= 0 && u[i - k].c === u[i].c; k++) if (NEGATIONS.has(u[i - k].w)) negated = true;
    if (!negated) return true;
  }
  return false;
}

/**
 * True when the text is, word for word, a contiguous run of what Lukáš said (any length, spoken
 * characters only). Decides only whether a read-back may quote the text, never a tier: quoting his
 * own words back cannot leak terminal text.
 */
export function quotesUtterance(text: string, utterance: string | null): boolean {
  if (!utterance || !SPOKEN_CHARS.test(text.normalize('NFKC'))) return false;
  const t = words(text).map((x) => x.w);
  if (!t.length) return false;
  const u = words(utterance).map((x) => x.w);
  for (let i = 0; i + t.length <= u.length; i++) if (t.every((w, j) => u[i + j] === w)) return true;
  return false;
}

/** Risk tier and warnings. Every tier 3 result carries at least one warning. */
export function assess(
  tool: ApprovalToolName,
  args: Record<string, unknown>,
  influencedByTerminalOutput: boolean,
  utterance: string | null = null,
  handsFree = false,
): { tier: ApprovalTier; warnings: string[] } {
  if (tool === 'close_tab') {
    return { tier: 3, warnings: [`closes the tab and ends what runs in it (${(args.jobs as string[] | undefined)?.join(', ') || 'unknown'})`] };
  }
  if (tool === 'spawn_worker') {
    const prompt = String(args.prompt);
    // Tier 2 (watch-approvable) only when the task comes straight from Lukáš's words: no terminal
    // output read in this session and no shell or credential content. Otherwise tier 3.
    const w: string[] = ['starts a full Claude Code session with your settings and permissions'];
    for (const l of destructiveLabels(prompt)) w.push(`task text mentions a risky command: ${l}`);
    if (mentionsCredentials(prompt)) w.push('task text mentions credentials');
    if (/dangerously-skip-permissions|bypassPermissions|skip (the )?permissions/i.test(prompt)) w.push('task text mentions skipping permissions');
    if (influencedByTerminalOutput) w.push('planned after reading terminal output, check the task text');
    // Always tier 3 (security audit 2026-12-06): a worker is a new Claude in any project under the worker
    // roots, so the watch key, which has no Face ID, can never approve it. Only the phone's approval key can.
    void influencedByTerminalOutput;
    return { tier: 3, warnings: w };
  }
  const text = String(args.text);
  const key = String(args.key);
  const kind = args.kind as SessionKind;
  const job = String(args.job || 'unknown program');
  const w = textWarnings(text, key);
  let tier: ApprovalTier = 2;
  const high = (why: string) => {
    tier = 3;
    if (!w.includes(why)) w.push(why);
  };
  if (kind === 'claude') {
    // Any input: low tiers only when the status was positively read as idle, working or done.
    // Unknown, error or a stale read could hide Claude's own permission prompt.
    if (args.statusOk !== true) high('the Claude status is unknown, an error or stale, the input could answer a prompt');
    if (text === '') {
      if (REPLAY_KEYS.has(key)) high(`presses ${key} in Claude Code, which can pick or resend earlier input`);
      else if (key === 'esc' && args.statusOk === true) tier = 1;
    }
    // Claude Code's own permission dialog is the second gate. Anything that can answer it is tier 3.
    if (args.waiting === true) high('Claude Code in this tab is waiting for a permission answer, this input answers it');
    if (/^\s*\d+\s*$/.test(text)) high('a bare number picks a menu option');
    const t = text.trimStart();
    if (t.startsWith('!') || t.startsWith('/')) high(w.find((x) => x.startsWith('starts with')) ?? 'Claude Code command prefix');
  } else {
    if (text !== '') high(`types into ${kind === 'shell' ? 'a shell' : `a non-Claude program (${job})`}, where text runs as a command`);
    if (text === '' && key === 'enter') high(`presses enter in ${job}, which runs whatever is on its command line`);
    if (key === 'ctrl-c' || key === 'ctrl-d' || key === 'ctrl-z') high(`sends ${key} to ${job}`);
  }
  if (key === 'shift-tab') high('shift-tab switches Claude Code permission modes');
  if (destructiveLabels(text).length) high(w.find((x) => x.startsWith('looks like a risky command')) ?? 'risky command');
  if (mentionsCredentials(text)) high('mentions credentials');
  // After terminal output was read, only text Lukáš literally dictated stays below tier 3.
  if (influencedByTerminalOutput && (text !== '' || key === 'enter')) {
    if (text !== '' && !handsFree && dictated(text, utterance)) w.push('matches what you said');
    else if (text !== '' && handsFree && dictated(text, utterance)) high('planned after reading terminal output, and hands-free speech cannot vouch for the text');
    else high('planned after reading terminal output, and the text is not what you said');
  }
  return { tier, warnings: w };
}

export class ApprovalGate {
  private readonly approved = new Map<string, Approved[]>();
  private readonly pending = new Map<string, Pending>();
  private readonly opts: GateOptions;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly limits: typeof DEFAULT_LIMITS;
  private readonly roots: string[];
  private epoch = 0;
  /** tool_use ids whose read-back was spoken early (speakEarly), this turn. */
  private readonly early = new Set<string>();
  private actionsRequested = 0;
  private actionsExecuted = 0;
  private promptsThisTurn = 0;
  private promptTimes: number[] = [];

  constructor(opts: GateOptions) {
    this.opts = opts;
    this.ttlMs = Math.min(opts.ttlMs ?? APPROVAL_TTL_MS, APPROVAL_TTL_MS);
    this.now = opts.now ?? Date.now;
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
    this.roots = opts.workerRoots ?? defaultWorkerRoots();
  }

  /** Called by the agent when a new user utterance starts being processed. */
  beginTurn(): void {
    this.early.clear();
    this.actionsRequested = 0;
    this.actionsExecuted = 0;
    this.promptsThisTurn = 0;
  }

  private audit(ev: string, data: Record<string, unknown>): void {
    this.opts.audit?.({ ev, ...data });
  }

  /** Normalized args plus the live target fields, validated. What gets approved and executed. */
  async prepare(tool: ApprovalToolName, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const base = normalizeArgs(tool, input, { userName: this.opts.userName });
    if (tool === 'spawn_worker') {
      const given = String(base.cwd);
      const abs = path.isAbsolute(given) ? given : await resolveFolder(given, this.roots);
      return { ...base, cwd: await checkWorkerCwd(abs, this.roots) };
    }
    const target = (await this.opts.lookup?.(tool, base)) ?? {};
    if (tool === 'send_to_terminal') {
      if (!target.session) throw new NotFound('no such session');
      return {
        ...base,
        tabId: target.session.tabId,
        job: target.session.job,
        kind: target.session.kind,
        waiting: target.session.waiting,
        // Claude tabs bind whether the status was positively read as idle, working or done. A flip
        // among those keeps the approval valid, a flip to waiting, error or unknown refuses it.
        ...(target.session.kind === 'claude' ? { statusOk: target.session.statusOk } : {}),
      };
    }
    if (!target.tab) throw new NotFound('no such tab');
    return { ...base, jobs: target.tab.jobs };
  }

  private async buildRequest(tool: ApprovalToolName, args: Record<string, unknown>, signal: AbortSignal): Promise<{ req: ApprovalRequest; spoken: string | null }> {
    let summary = defaultSummary(tool, args);
    let target: TargetInfo = {};
    if (this.opts.describe || this.opts.readBack) {
      try {
        target = (await this.opts.lookup?.(tool, args).catch(() => ({}))) ?? {};
        if (this.opts.describe) summary = this.opts.describe(tool, args, target);
      } catch {
        // keep the default summary
      }
    }
    // No turn tracker means no provenance: fail closed.
    const turn = this.opts.turn?.() ?? { utterance: null, influencedByTerminalOutput: true };
    const { tier, warnings } = assess(tool, args, turn.influencedByTerminalOutput, turn.utterance, turn.handsFree === true);
    let readBack: string | null = null;
    if (this.opts.readBack) {
      try { readBack = this.opts.readBack(tool, args, target, turn.utterance, turn.influencedByTerminalOutput); } catch { readBack = null; }
    }
    const req: ApprovalRequest = {
      // The phone shows it for tier 1 and 2 only (ROUND7), speech covers every tier (ask()).
      ...(readBack && tier < 3 ? { readBack } : {}),
      approvalId: randomUUID(),
      tool,
      args,
      actionBytes: actionBytes(tool, args),
      summary,
      tier,
      warnings,
      utterance: turn.utterance,
      influencedByTerminalOutput: turn.influencedByTerminalOutput,
      expiresAt: this.now() + this.ttlMs,
      signal,
    };
    return { req, spoken: readBack };
  }

  /** Which approval cap a new prompt would hit now, else null. */
  private promptCap(): 'turn' | 'minute' | null {
    const t = this.now();
    this.promptTimes = this.promptTimes.filter((x) => x > t - 60_000);
    if (this.promptsThisTurn >= this.limits.promptsPerTurn) return 'turn';
    if (this.promptTimes.length >= this.limits.promptsPerMinute) return 'minute';
    return null;
  }

  private chargePrompt(tool: ApprovalToolName): void {
    const cap = this.promptCap();
    if (cap) {
      this.audit('approval.capped', { tool, cap });
      // Measured live: the old "too many approval requests" was read back as "too many pending on
      // your phone, clear those first", while nothing was pending. Say which cap and that nothing was sent.
      if (cap === 'turn') {
        throw new LimitReached(`at most ${this.limits.promptsPerTurn} approval requests per request, this one was not sent to the phone. Stop and tell the user what is still open, they can ask again.`);
      }
      const wait = Math.max(1, Math.ceil((this.promptTimes[0] + 60_000 - this.now()) / 1000));
      throw new LimitReached(`at most ${this.limits.promptsPerMinute} approval requests per minute, this one was not sent to the phone and nothing is waiting there. Tell the user to ask again in ${wait} seconds.`);
    }
    this.promptsThisTurn++;
    this.promptTimes.push(this.now());
  }

  /** Asks the user. Any error, timeout, mismatched id, stale epoch or non-true answer is a deny. */
  private async ask(tool: ApprovalToolName, args: Record<string, unknown>, sdkSignal?: AbortSignal, toolUseID?: string): Promise<boolean> {
    this.chargePrompt(tool);
    const controller = new AbortController();
    const epoch = this.epoch;
    const { req, spoken } = await this.buildRequest(tool, args, controller.signal);
    // A reset while the request was being built: never show it.
    if (epoch !== this.epoch || sdkSignal?.aborted) return false;
    const entry: Pending = {
      controller,
      reason: null,
      abort: (reason) => {
        if (entry.reason) return;
        entry.reason = reason;
        controller.abort(new Error(reason));
        this.opts.onCancel?.(req.approvalId, reason);
      },
    };
    const abort = entry.abort;
    this.pending.set(req.approvalId, entry);
    // Read-back for every tier, spoken while the (still required) approval is open, unless the
    // early line for this tool call was already spoken at its tool_use (speakEarly).
    if (spoken && !(toolUseID && this.early.has(toolUseID))) {
      // Claimed here too, so a late speakEarly for the same call (any brain's message order) stays silent.
      if (toolUseID) this.early.add(toolUseID);
      try { this.opts.onReadBack?.(spoken); } catch { /* speech never blocks an approval */ }
    }
    const timer = setTimeout(() => abort('timeout'), Math.max(0, req.expiresAt - this.now()));
    const onSdkAbort = () => abort('reset');
    sdkSignal?.addEventListener('abort', onSdkAbort, { once: true });
    const aborted = new Promise<null>((resolve) => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
    this.opts.onApprovalWait?.(true, tool);
    const started = this.now();
    let allow = false;
    try {
      const answer = await Promise.race([this.opts.requestApproval(req), aborted]);
      allow =
        answer !== null &&
        typeof answer === 'object' &&
        answer.approvalId === req.approvalId &&
        answer.allow === true &&
        !controller.signal.aborted &&
        epoch === this.epoch &&
        this.now() <= req.expiresAt;
      if (answer && answer.approvalId !== req.approvalId) this.opts.log?.('approval answer had the wrong approvalId, denied');
    } catch (err) {
      this.opts.log?.(`approval request failed: ${(err as Error).message}`);
      allow = false;
    } finally {
      clearTimeout(timer);
      sdkSignal?.removeEventListener('abort', onSdkAbort);
      this.pending.delete(req.approvalId);
      this.opts.onApprovalWait?.(false, tool);
    }
    this.audit('approval', {
      tool,
      approvalId: req.approvalId,
      tier: req.tier,
      warnings: req.warnings.length,
      influenced: req.influencedByTerminalOutput,
      allow,
      ...(entry.reason ? { cancelled: entry.reason } : {}),
      ms: this.now() - started,
      args: redactArgs(args),
    });
    return allow;
  }

  private prune(): void {
    const t = this.now();
    for (const [k, list] of this.approved) {
      const live = list.filter((a) => a.expiresAt > t && a.epoch === this.epoch);
      if (live.length) this.approved.set(k, live);
      else this.approved.delete(k);
    }
  }

  private chargeRequest(tool: string): void {
    if (this.actionsRequested >= this.limits.actionsPerTurn) {
      this.audit('action.capped', { tool, stage: 'request' });
      throw new LimitReached(`at most ${this.limits.actionsPerTurn} terminal actions per request. Tell the user what is left, they can ask again.`);
    }
    this.actionsRequested++;
  }

  /** Handlers of action tools call this right before acting. Second, independent counter. */
  chargeExecution(tool: string): void {
    if (this.actionsExecuted >= this.limits.actionsPerTurn) {
      this.audit('action.capped', { tool, stage: 'execute' });
      throw new LimitReached(`at most ${this.limits.actionsPerTurn} terminal actions per request. Tell the user what is left, they can ask again.`);
    }
    this.actionsExecuted++;
  }

  /**
   * Speak early (ROUND8 item 2): called at an approval tool's tool_use, before the SDK's permission
   * round trip. Speaks the code-built read-back ("Check your phone to approve starting Fix header in
   * WEB") when the call would reach the phone: valid args, no refusal, under the caps. Approves
   * nothing: canUseTool still asks the phone and the handler still consumes the signed yes.
   * The id is claimed synchronously, so ask() never speaks the same line a second time.
   */
  async speakEarly(toolName: string, input: Record<string, unknown>, toolUseID: string): Promise<boolean> {
    const short = ownToolName(toolName);
    if (!short || !requiresApproval(short) || !toolUseID || this.early.has(toolUseID) || !this.opts.readBack || !this.opts.onReadBack) return false;
    // Every cap of ask(), the per-minute one too: "check your phone" is never spoken for a request that is refused.
    if (this.actionsRequested >= this.limits.actionsPerTurn || this.promptCap()) return false;
    this.early.add(toolUseID);
    const epoch = this.epoch;
    try {
      const base = normalizeArgs(short, input, { userName: this.opts.userName });
      if (this.opts.refuse?.(short, base)) throw new Error('refused');
      // The checks of the approval path (a live target, a valid worker cwd), so a line is never
      // spoken for a call that cannot be asked. One lookup: it throws NotFound like prepare() does.
      let args = base;
      let target: TargetInfo = {};
      if (short === 'spawn_worker') {
        args = await this.prepare(short, base);
        target = (await this.opts.lookup?.(short, base).catch(() => ({}))) ?? {};
      } else {
        target = (await this.opts.lookup?.(short, base)) ?? {};
        if (short === 'send_to_terminal' ? !target.session : !target.tab) throw new NotFound('no target');
      }
      // No turn tracker means no provenance: generic line (fail closed, like assess()).
      const turn = this.opts.turn?.() ?? { utterance: null, influencedByTerminalOutput: true };
      const line = this.opts.readBack(short, args, target, turn.utterance, turn.influencedByTerminalOutput);
      if (!line || epoch !== this.epoch) throw new Error('no line');
      this.opts.onReadBack(line);
      return true;
    } catch {
      // Nothing spoken: ask() may still speak its own read-back for this call.
      this.early.delete(toolUseID);
      return false;
    }
  }

  /** SDK canUseTool callback. */
  canUseTool = async (
    toolName: string,
    input: Record<string, unknown>,
    options?: { signal?: AbortSignal; toolUseID?: string },
  ): Promise<PermissionResult> => {
    const short = ownToolName(toolName);
    if (!short) {
      this.audit('tool.denied', { tool: sanitizeLabel(toolName, 80), why: 'foreign' });
      return { behavior: 'deny', message: `Tool ${toolName} is not available to Yap Lord.` };
    }
    try {
      if (isActionTool(short)) this.chargeRequest(short);
    } catch (err) {
      return { behavior: 'deny', message: `${(err as GateError).code}: ${(err as Error).message}` };
    }
    if (!requiresApproval(short)) return { behavior: 'allow', updatedInput: input };
    let base: Record<string, unknown>;
    let full: Record<string, unknown>;
    try {
      base = normalizeArgs(short, input, { userName: this.opts.userName });
      const no = this.opts.refuse?.(short, base);
      if (no) {
        this.audit('approval.refused', { tool: short, why: no.split(':')[0] });
        return { behavior: 'deny', message: no };
      }
      full = await this.prepare(short, base);
    } catch (err) {
      const code = err instanceof GateError ? err.code : 'E_TERMINAL_FAILED';
      return { behavior: 'deny', message: `${code}: ${err instanceof GateError ? err.message : 'could not check the target'}` };
    }
    let ok: boolean;
    try {
      ok = await this.ask(short, full, options?.signal, options?.toolUseID);
    } catch (err) {
      return { behavior: 'deny', message: `${(err as GateError).code ?? 'E_DENIED'}: ${(err as Error).message}` };
    }
    if (!ok) return { behavior: 'deny', message: 'E_DENIED: the user denied this action or did not answer in time. Do not retry it unless asked.' };
    this.prune();
    const key = actionKey(short, base);
    const list = this.approved.get(key) ?? [];
    list.push({ args: full, expiresAt: this.now() + this.ttlMs, epoch: this.epoch, toolUseID: options?.toolUseID });
    this.approved.set(key, list);
    this.audit('approval.recorded', { tool: short, toolUseID: options?.toolUseID ?? null });
    return { behavior: 'allow', updatedInput: base };
  };

  /** SDK PreToolUse hook callback. */
  preToolUse = async (input: { hook_event_name: string; tool_name?: string }) => {
    if (input.hook_event_name !== 'PreToolUse' || !input.tool_name) return {};
    const short = ownToolName(input.tool_name);
    const decide = (permissionDecision: 'allow' | 'deny' | 'ask', permissionDecisionReason: string) => ({
      hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision, permissionDecisionReason },
    });
    if (!short) return decide('deny', `Tool ${input.tool_name} is not available to Yap Lord.`);
    if (requiresApproval(short)) return decide('ask', 'Needs the user approval on the phone.');
    // Action tools still go through canUseTool so the per-turn cap applies.
    if (isActionTool(short)) return decide('ask', 'Counted against the per-request action cap.');
    return decide('allow', 'Read-only Yap Lord tool.');
  };

  /**
   * Called by tool handlers right before acting. Returns the full approved args to execute.
   * Approvals are keyed by tool_use_id + action hash. Consumes a recorded approval first (so a bail-out cannot leave it behind), then re-resolves
   * the target and refuses with E_TARGET_CHANGED if it differs. Without a recorded approval it
   * asks the user now. Throws GateError.
   */
  async ensureApproved(tool: ApprovalToolName, input: Record<string, unknown>, toolUseID?: string): Promise<Record<string, unknown>> {
    const base = normalizeArgs(tool, input, { userName: this.opts.userName });
    const key = actionKey(tool, base);
    this.prune();
    const list = this.approved.get(key);
    // With a tool_use_id (SDK passes it in the handler's _meta) only the approval granted for this
    // exact call counts. Without one, the oldest approval for the same action hash.
    const i = !list ? -1 : toolUseID ? list.findIndex((a) => a.toolUseID === toolUseID) : 0;
    const hit = list && i >= 0 ? list.splice(i, 1)[0] : undefined;
    if (list && !list.length) this.approved.delete(key);
    if (hit) {
      const now = await this.prepare(tool, base);
      if (stableStringify(now) !== stableStringify(hit.args)) {
        this.audit('approval.target_changed', { tool, toolUseID: hit.toolUseID ?? null });
        throw new GateError('E_TARGET_CHANGED', 'the target changed after the user approved. Nothing was done. Tell the user.');
      }
      return hit.args;
    }
    // No approval recorded for this call: canUseTool was skipped, or a reset dropped it while the
    // handler was in flight. Fail closed, never re-ask with possibly stale provenance.
    this.opts.log?.(`no recorded approval for ${tool}, denied`);
    this.audit('approval.missing', { tool, toolUseID: toolUseID ?? null });
    throw new ApprovalDenied('no approval was recorded for this call. Nothing was done.');
  }

  /** Drops every recorded approval and withdraws every open request (reset or close). */
  clear(reason: 'reset' | 'closed' = 'reset'): void {
    this.epoch++;
    this.approved.clear();
    for (const p of this.pending.values()) p.abort(reason);
    this.beginTurn();
  }
}
