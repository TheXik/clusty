// Text hygiene for anything that goes into a terminal or comes out of one.
import { randomBytes } from 'node:crypto';

// ESC/8-bit sequences: CSI, OSC, DCS/SOS/PM/APC strings, and two-byte ESC sequences.
const ANSI_RE = new RegExp(
  [
    '\\u001b\\][\\s\\S]*?(?:\\u0007|\\u001b\\\\|$)', // OSC ... BEL or ST
    '\\u001b[PX^_][\\s\\S]*?(?:\\u001b\\\\|$)', // DCS, SOS, PM, APC ... ST
    '\\u001b\\[[0-?]*[ -/]*[@-~]', // CSI
    '\\u009b[0-?]*[ -/]*[@-~]', // 8-bit CSI
    '\\u009d[\\s\\S]*?(?:\\u0007|\\u009c|$)', // 8-bit OSC
    '\\u001b[ -/]*[0-~]', // other ESC sequences (ESC c, ESC 7, charset selects)
  ].join('|'),
  'g',
);

// C0 (except handled whitespace), DEL, C1.
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// Invisible characters that can hide text from the approval screen or the model reader:
// every format char (Cf: zero-width, bidi controls, tag chars, soft hyphen, U+FFF9-FFFB),
// every Default_Ignorable code point (variation selectors, Hangul fillers, U+2060-2064, U+FEFF).
const INVISIBLE_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u{E0000}-\u{E007F}]/gu;
const LINEBREAK_RE = /\r\n|[\r\n\u2028\u2029\u0085]/g;

export const MAX_TERMINAL_TEXT = 4000;

/** True if the text holds invisible format or default-ignorable characters (hidden-text attacks). */
export function hasInvisible(text: string): boolean {
  return new RegExp(INVISIBLE_RE.source, 'u').test(String(text));
}

/** Removes ANSI escape sequences. Leaves other characters alone. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

/**
 * Plain, single-line, printable text that is safe to type into a terminal.
 * Escape sequences are removed, newlines and tabs become spaces, every other
 * control character (C0, DEL, C1) bidi control and invisible format character is dropped.
 * Keys like Enter are never smuggled in text. They go through sendKey.
 */
export function sanitizeForTerminal(text: string, max = MAX_TERMINAL_TEXT): string {
  return stripAnsi(String(text))
    .replace(LINEBREAK_RE, ' ')
    .replace(/\t/g, ' ')
    .replace(CONTROL_RE, '')
    .replace(INVISIBLE_RE, '')
    .slice(0, max);
}

/**
 * Removes escape sequences and control characters but keeps newlines and tabs
 * when asked. For prompt files and model-bound text.
 */
export function stripControl(text: string, opts: { keepNewlines?: boolean; max?: number } = {}): string {
  let out = stripAnsi(String(text)).replace(/\r\n|\r|\u2028|\u2029|\u0085/g, '\n');
  if (!opts.keepNewlines) out = out.replace(/[\n\t]/g, ' ');
  out = out.replace(CONTROL_RE, '').replace(INVISIBLE_RE, '');
  return opts.max !== undefined ? out.slice(0, opts.max) : out;
}

/** One-line label (tab titles, group names, summaries): no controls, collapsed whitespace, capped. */
export function sanitizeLabel(text: unknown, max = 80): string {
  return stripControl(String(text ?? ''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * POSIX single-quote one argument. Bare only for characters no shell treats specially
 * anywhere in a word (no `=`: zsh expands a leading `=cmd`, no `%`, `~`, `#`).
 */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\/.,:+@-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Joins argv into a shell-safe command line. Use this if the bridge must type a command into a shell. */
export function shellJoin(argv: string[]): string {
  return argv.map(shellQuote).join(' ');
}

/**
 * Shell-ish view of a text for pattern matching: quotes and backslashes removed, so
 * `"rm" -rf`, `r\m -rf` and `'git' push` match like the plain command.
 */
export function shellish(text: string): string {
  return text.replace(/["'`\\]/g, '').replace(/\s+/g, ' ');
}

const DESTRUCTIVE_PATTERNS: Array<[RegExp, string]> = [
  [/\brm\s+(-[a-z]*[rf]|--recursive|--force|--no-preserve-root)/i, 'rm with recursive or force'],
  [/\bgit\s+push\b.*(\s--force\b|\s--force-with-lease\b|\s-f\b|\s\+\S)/i, 'git force push'],
  [/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s|branch\s+-D|filter-(branch|repo))/i, 'git history or worktree loss'],
  [/\bsudo\b|\bdoas\b/i, 'sudo'],
  [/\bdd\s+if=|\bmkfs|\bdiskutil\s+(erase|partition)|>\s*\/dev\/(r?disk|sd)/i, 'disk write'],
  [/\|\s*(sudo\s+)?(ba|z|da|k|fi)?sh\b|\|\s*(python3?|node|perl|ruby)\b|\b(ba|z)?sh\s+-c\b|\beval\b|\bsource\s+<\(|base64\s+(-d|--decode)/i, 'pipes or evals code'],
  [/\b(curl|wget)\b/i, 'network download'],
  [/\bkill(all)?\b|\bpkill\b|\blaunchctl\b|\bshutdown\b|\breboot\b/i, 'kills processes or services'],
  [/\bdocker\s+(system\s+prune|rm|rmi|volume\s+rm)|\bkubectl\s+delete/i, 'deletes containers or resources'],
  [/\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b/i, 'drops database data'],
  [/\bterraform\s+(apply|destroy)|\bnpm\s+publish|\bgh\s+repo\s+delete/i, 'publishes or destroys infrastructure'],
  [/\bchmod\s+(-R|777|\+s)|\bchown\s+-R/i, 'changes permissions'],
  [/authorized_keys|\.ssh\/|ssh-keygen|\bcrontab\b|\bosascript\b|security\s+(find|dump)-/i, 'touches keys, cron or the keychain'],
  [/\/dev\/tcp\/|\bnc\s+-|\bncat\b|\bsocat\b|\bscp\b|\brsync\b.*:/i, 'opens a network channel or copies off the machine'],
  [/:\(\)\s*\{|\bfork\s*bomb/i, 'fork bomb'],
];

/** Every matching risk label for a text (after shell-ish unquoting). */
export function destructiveLabels(text: string): string[] {
  const t = shellish(text);
  return DESTRUCTIVE_PATTERNS.filter(([re]) => re.test(t)).map(([, label]) => label);
}

const CREDENTIAL_RE =
  /\b(password|passwd|passphrase|secret|token|api[ _-]?key|private[ _-]?key|credentials?|keychain|2fa|otp)\b|BEGIN [A-Z ]*PRIVATE KEY|\bAKIA[0-9A-Z]{16}\b|\bghp_[A-Za-z0-9]{20,}|\bsk-[A-Za-z0-9_-]{20,}|\bxox[abps]-|(^|[\s/])\.env\b/i;

/** True when a text mentions credentials or looks like it contains one. */
export function mentionsCredentials(text: string): boolean {
  return CREDENTIAL_RE.test(text);
}

/** Risk flags for text typed into a terminal. The tier is decided by the gate. */
export function textWarnings(text: string, key: string): string[] {
  const w: string[] = [];
  const t = text.trimStart();
  if (t.startsWith('!')) w.push('starts with ! (Claude Code runs it as a shell command)');
  if (t.startsWith('/')) w.push('starts with / (Claude Code slash command)');
  for (const label of destructiveLabels(text)) w.push(`looks like a risky command: ${label}`);
  if (mentionsCredentials(text)) w.push('mentions credentials');
  if (/[^\x20-\x7e]/.test(text)) w.push('contains non-ASCII characters');
  if (key === 'ctrl-c' || key === 'ctrl-d' || key === 'ctrl-z') w.push(`presses ${key}`);
  return w;
}

// Secret-shaped values. Each match is replaced, the words around it stay readable.
const SECRET_VALUE_RES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /(:\/\/[^\s/:@]+:)[^\s/@]+@/g,
  // A bearer token: 16+ characters with a digit, so "Bearer tokens" or "bearer auth" stay.
  /\bbearer\s+(?=\S*\d)\S{16,}/gi,
  /\bhooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/gi,
];
// user:password pairs ("admin:Hunter2pass"): a name, a colon, then 6+ chars with letters and digits.
const USER_PASS_RE = /(?<![\w/:.@-])([A-Za-z][\w.-]{1,40}):((?=[^\s:/@]*\d)(?=[^\s:/@]*[A-Za-z])[^\s:/@]{6,})(?![\w/])/g;
// Image tags and versions after the colon are not passwords: node:24-alpine, python:3.12-slim, redis:v7.2.
const VERSION_LIKE = /^v?\d+(?:\.\d+)*(?:-[A-Za-z][\w.]*)?$/;
// "password is X", "token: X", "api key = X", "heslo je X": the keyword stays, the value goes.
// The name may carry prefixes: AWS_SECRET_ACCESS_KEY=, OPENAI_API_KEY=, DB_PASSWORD=, X_API_KEY=.
const SECRET_ASSIGN_RE =
  /(?<![A-Za-z0-9])((?:[A-Za-z0-9]+_)*(?:password|passwd|passphrase|secret[ _-]?key|client[ _-]?secret|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|pin|otp|2fa(?: code)?|heslo|kód|kod))(\s*(?:is|=|:|je|was)\s*)("[^"]*"|'[^']*'|\S+)/gi;
// A long run of letters and digits mixed (a key or a hash someone dictated or pasted).
// No `/` or `-`: paths, branch names and UUIDs stay readable.
const LONG_TOKEN_RE = /\b(?=[A-Za-z0-9+_=]*\d)(?=[A-Za-z0-9+_=]*[A-Za-z])[A-Za-z0-9+_=]{32,}\b/g;
// Base64 runs of 40+ with `/` and `+` allowed. A path is not one: it must not start with `/` and
// needs 3+ digits, 3+ upper and 3+ lower case letters, like random key material.
const BASE64_RUN_RE = /(?<![A-Za-z0-9+/])[A-Za-z0-9+][A-Za-z0-9+/]{39,}={0,2}/g;
const looksRandom = (m: string) => (m.match(/\d/g)?.length ?? 0) >= 3 && (m.match(/[A-Z]/g)?.length ?? 0) >= 3 && (m.match(/[a-z]/g)?.length ?? 0) >= 3;

export const REDACTED = '[redacted]';

/**
 * Replaces secret-shaped values (keys, tokens, "password is X", URL credentials, long mixed
 * runs) with [redacted]. For text that is stored (the hand-off ledger), never for typed text.
 */
export function redactSecrets(text: string): string {
  let out = String(text);
  for (const re of SECRET_VALUE_RES) out = out.replace(re, (m, g1) => (typeof g1 === 'string' && m.startsWith('://') ? `${g1}${REDACTED}@` : REDACTED));
  out = out.replace(USER_PASS_RE, (m, _user, pass) => (VERSION_LIKE.test(pass) ? m : REDACTED));
  out = out.replace(SECRET_ASSIGN_RE, (_m, k, sep) => `${k}${sep}${REDACTED}`);
  out = out.replace(BASE64_RUN_RE, (m) => (looksRandom(m) ? REDACTED : m));
  return out.replace(LONG_TOKEN_RE, REDACTED);
}

/** Keys whose string values are ids the model must pass back unchanged (tabId, sessionId, groupId). */
const ID_KEY_RE = /^(id|[A-Za-z]+Id)$/;

/** redactSecrets on every string inside a JSON-shaped value, except id fields. */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, ID_KEY_RE.test(k) && typeof v === 'string' ? v : redactDeep(v)])) as T;
  }
  return value;
}

/**
 * The untrusted-content envelope: the ONLY way terminal-derived data (titles, cwd, job, screen
 * summaries, hand-off reports, earlier spoken lines) enters an orchestrator prompt, for every brain.
 * Secret-shaped values are redacted, then the JSON sits inside a tag with a random nonce no program
 * can predict, followed by the note.
 */
export function fence(tagPrefix: string, data: unknown, note: string): string {
  const tag = `${tagPrefix}_${randomBytes(6).toString('hex')}`;
  return `<${tag}>\n${JSON.stringify(redactDeep(data))}\n</${tag}>\n${note}`;
}
