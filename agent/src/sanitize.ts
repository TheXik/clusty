// Text hygiene for anything that goes into a terminal or comes out of one.
import { randomBytes } from 'node:crypto';
import { redactDeep } from './redact.ts';

export { REDACTED, redactDeep, redactSecrets } from './redact.ts';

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
