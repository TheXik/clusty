// Secret redaction. No imports, so the report Worker (report-worker/) bundles the same rules.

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
// "token is expired", "api key is not set" say what went wrong and stay, when that is the whole value.
// "password is X", "token: X", "api key = X", "heslo je X": the keyword stays, the value goes.
// The name may carry prefixes: AWS_SECRET_ACCESS_KEY=, OPENAI_API_KEY=, DB_PASSWORD=, X_API_KEY=.
const SECRET_ASSIGN_RE =
  /(?<![A-Za-z0-9])((?:[A-Za-z0-9]+_)*(?:password|passwd|passphrase|secret[ _-]?key|client[ _-]?secret|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|pin|otp|2fa(?: code)?|heslo|kód|kod))(\s*(?:is|=|:|je|was)\s*)(?!(?:expired|missing|invalid|incorrect|wrong|required|empty|unset|revoked|undefined|null|not (?:set|found|valid|configured|defined|provided|recognized))[.,;:!?)\]]*(?:\s|$))("[^"]*"|'[^']*'|\S+)/gi;
// A long run of letters and digits mixed (a key or a hash someone dictated or pasted).
// No `/` or `-`: paths, branch names and UUIDs stay readable.
const LONG_TOKEN_RE = /(?<![A-Za-z0-9+_=])(?=[A-Za-z0-9+_=]*\d)(?=[A-Za-z0-9+_=]*[A-Za-z])[A-Za-z0-9+_=]{32,}\b/g;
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
