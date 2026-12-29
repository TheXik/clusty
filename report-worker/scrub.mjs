// Takes secrets and personal details out of a problem report before it goes to Slack and e-mail. The
// sending agent is told to strip them first, this is the safety net. Secrets use the agent's own rules
// (agent/src/redact.ts), the rest is what setup logs tend to contain. Repeats are bounded: the free
// plan gives a request little CPU time.
import { redactSecrets } from '../agent/src/redact.ts';

// password "x y", token = 'x', --token "x", "accessToken": "x", SECRET_KEY=\"x\", at any depth of JSON in JSON.
const NAMED = /(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key|authorization|cookie|credential)[\w-]{0,40}(?:\\{0,7}["']?\s{0,5}[:=]\s{0,5}|\s{1,3})(\\{0,7})(["'])/gi;

/**
 * Removes quoted values after a NAMED word. A quote opened with k backslashes ends at the next one whose
 * backslashes leave k when divided by 2(k + 1): the others belong to the value (\" in "...", \\\" in \"...\").
 * The end may be some lines down. Without one, the rest of the line goes. One character stays, that is "Unexpected token '<'".
 * The search goes on right after the opening quote, not after the value: a stray quote may have been paired
 * with the opening one of the next secret. Overlapping values are merged.
 */
function quoted(s) {
  let out = '';
  let at = 0;
  NAMED.lastIndex = 0;
  for (let m; (m = NAMED.exec(s));) {
    const from = NAMED.lastIndex;
    const k = m[1].length;
    let run = 0;
    let to = from;
    const last = Math.min(s.length, from + 2000);
    for (; to < last; to++) {
      if (s[to] === '\\') { run++; continue; }
      if (s[to] === m[2] && run % (2 * (k + 1)) === k) break;
      run = 0;
    }
    if (to === last) {
      const eol = s.slice(from).search(/[\r\n]/);
      to = eol < 0 ? s.length : from + eol;
    }
    if (to - from - k > 1 && to > at) {
      if (from >= at) out += s.slice(at, from) + '[redacted]';
      at = to;
    }
  }
  return out + s.slice(at);
}

const SECRETS = [
  // Whole header values: Authorization: Basic x, Cookie: a=b; c=d
  [/\b((?:proxy-)?authorization|(?:set-)?cookie)(\s{0,3}[:=]\s{0,3})[^\r\n"']{1,2000}/gi, '$1$2[redacted]'],
  // password=x, accessToken: x
  [/((?:password|passwd|passphrase|secret|token|api[_-]?key)\s{0,3}[:=]\s{0,3})(?!\\{0,7}["'])[^\s"']{1,2000}/gi, '$1[redacted]'],
  // --password x, and "password hunter2" once there is a digit in it
  [/(--?[\w-]{0,40}(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key)\s{1,3})(?!-|\\{0,7}["'])[^\s"']{1,2000}/gi, '$1[redacted]'],
  [/\b((?:password|passwd|passphrase|secret|token)\s{1,3})(?=[^\s\d]{0,60}\d)[^\s"']{6,2000}/gi, '$1[redacted]'],
  [/\bbot\d{6,12}:[\w-]{20,}/g, 'bot[redacted]'], // Telegram bot link
  [/\b\d{6,12}:[\w-]{30,}/g, '[redacted]'], // Telegram bot token
  // Pairing link, also when the terminal wrapped it: the next rows hold nothing but link characters.
  [/\b(clusty|pajama)(:\/\/pair)\S{1,2000}(?:(?:\r?\n|\\n)[ \t│|]{0,8}[\w=&%.~-]{6,300}(?=[ \t│|]{0,8}(?:\r?\n|\\n|$))){0,8}/gi, '$1$2[redacted]'],
  [/\b(?:github_pat_|glpat-|ntn_|secret_|tskey-|xapp-|npm_|hf_)[\w-]{10,}/g, '[redacted]'],
  [/\b[A-Fa-f0-9]{40,}\b/g, '[redacted]'],
  [/\b[A-Za-z0-9+/_-]{48,}={0,2}/g, '[redacted]'],
  // Keys in base64url, like Clusty's own (43 characters, 22 for the short ones). Names in lower case stay.
  [/(?<![\w-])[\w-]{22,47}(?![\w-])/g, (m) => (/\d/.test(m) && (m.match(/[A-Z]/g)?.length ?? 0) > 2 && (m.match(/[a-z]/g)?.length ?? 0) > 2 ? '[redacted]' : m)],
];
const PERSONAL = [
  [/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,6}/g, '[email]'],
  [/(\/(?:Users|home)\/|\\Users\\{1,2})[^/\\\s:"'<>]{1,64}(?:\\? [^/\\\s:"'<>]{1,64}){0,3}(?=[/\\])/g, '$1[user]'], // Jane Doe
  [/(\/(?:Users|home)\/|\\Users\\{1,2})(?!\[user\])[^/\\\s:"'<>]{1,64}/g, '$1[user]'],
  [/(?<![\w-])-(Users|home)-[^-/\\\s:"'<>]{1,64}/g, '-$1-[user]'], // a path turned into a folder name
  [/\b[\w-]{1,63}\.local\b(?!\.?[\w/-])/g, '[host].local'],
  [/\b[\w-]{1,40}-(?:MacBook|iMac|Mac-?mini|Mac-?Studio)\b[\w-]{0,30}/gi, '[host]'],
  [/\b[\w-]{1,63}(?:\.[\w-]{1,63})?\.ts\.net\b/g, '[host].ts.net'],
  // IP addresses, except the ones that say nothing (127.x, 0.0.0.0)
  [/\b(?!127\.|0\.0\.0\.0)(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]'],
  [/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b|\b(?:[0-9a-f]{1,4}:){2,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5}\b)?/gi, '[ip]'],
];
const apply = (s, rules) => rules.reduce((t, [re, to]) => t.replace(re, to), s);

/** `contact` is the one field where the user gives an address on purpose. */
export function scrub(s, { contact = false } = {}) {
  return apply(redactSecrets(apply(quoted(String(s)), SECRETS)), contact ? [] : PERSONAL);
}
