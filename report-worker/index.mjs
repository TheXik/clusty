// Clusty problem reports: POST https://report.clusty.lukashellesch.com/v1/report with JSON.
// Sent by a coding agent (Claude Code, Codex, ...) that is setting Clusty up for its user and hit a
// problem, after the user said yes. Posts to Slack #clusty and e-mails the maintainer.
// Abuse limits: 5 reports per IP per hour (IPv6 per /64), 200 per day in total, 8 KB body, secrets scrubbed.
import { EmailMessage } from 'cloudflare:email';

const FIELDS = { agent: 60, os: 80, clusty: 40, step: 120, error: 1500, log: 3000, tried: 800, contact: 120 };
const SECRET = [
  /\b(sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b[A-Fa-f0-9]{40,}\b/g,
  /\b[A-Za-z0-9+/_-]{48,}={0,2}/g,
  /(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi,
];
const scrub = (s) => SECRET.reduce((t, re) => t.replace(re, '[redacted]'), s);
// Slack treats <...> as links and mentions (<!channel>, <https://x|label>): escape so report text stays plain text.
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clean = (v, n) => esc(scrub(String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')).slice(0, n));

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', },
});

// Reads first and writes only while under the limit, so a flood cannot burn the free KV writes.
async function count(env, key, ttl, max) {
  const n = Number((await env.KV.get(key)) ?? 0) + 1;
  if (n <= max) await env.KV.put(key, String(n), { expirationTtl: ttl });
  return n;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // No CORS: agents call this with curl, a web page has no business posting reports.
    if (req.headers.has('origin')) return json({ error: 'not from a browser' }, 403);
    if (url.pathname !== '/v1/report' || req.method !== 'POST') return json({ error: 'POST /v1/report' }, 404);
    const len = Number(req.headers.get('content-length') ?? 0);
    if (len > 8192) return json({ error: 'too large, max 8 KB' }, 413);
    let body;
    try { body = JSON.parse((await req.text()).slice(0, 8192)); } catch { return json({ error: 'send JSON' }, 400); }
    const r = Object.fromEntries(Object.entries(FIELDS).map(([k, n]) => [k, clean(body?.[k], n)]));
    if (!r.error) return json({ error: 'need "error" (the exact error text), "step" is recommended' }, 400);

    const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
    const hour = new Date().toISOString().slice(0, 13);
    const ipKey = `ip:${await hash(ipBucket(ip))}:${hour}`;
    if ((await count(env, ipKey, 3700, 5)) > 5) return json({ error: 'rate limited, try again in an hour' }, 429);
    if ((await count(env, `day:${hour.slice(0, 10)}`, 90000, DAILY)) > DAILY) return json({ error: 'daily limit reached, please open an issue at https://github.com/TheXik/clusty/issues' }, 429);

    const id = crypto.randomUUID().slice(0, 8);
    const country = req.cf?.country ?? '?';
    const lines = [
      `:rotating_light: *Clusty setup problem* \`${id}\``,
      `*Step:* ${r.step || '?'}   *Agent:* ${r.agent || '?'}   *OS:* ${r.os || '?'}   *Clusty:* ${r.clusty || '?'}   *Country:* ${country}`,
      r.error && `*Error:*\n\`\`\`${r.error}\`\`\``,
      r.tried && `*Already tried:* ${r.tried}`,
      r.log && `*Log:*\n\`\`\`${r.log}\`\`\``,
      r.contact && `*Contact:* ${r.contact}`,
    ].filter(Boolean);
    const text = lines.join('\n');

    const s = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ channel: env.SLACK_CHANNEL, text, parse: 'none', link_names: false, unfurl_links: false, unfurl_media: false }),
    }).then((x) => x.json()).catch(() => ({}));

    let mailed = false;
    try {
      const plain = text.replace(/[*`]/g, '').replace(/:rotating_light: /, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      const raw = [
        `From: Clusty reports <${env.MAIL_FROM}>`, `To: ${env.MAIL_TO}`,
        `Subject: Clusty setup problem ${id}: ${(r.step || r.error).slice(0, 80).replace(/[\r\n]+/g, ' ')}`,
        `Message-ID: <${id}.${Date.now()}@notify.lukashellesch.com>`, `Date: ${new Date().toUTCString()}`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', plain,
      ].join('\r\n');
      await env.EMAIL.send(new EmailMessage(env.MAIL_FROM, env.MAIL_TO, raw));
      mailed = true;
    } catch (e) { console.log('mail failed', String(e).slice(0, 200)); }

    if (!s.ok && !mailed) return json({ error: 'could not deliver, please open an issue at https://github.com/TheXik/clusty/issues' }, 502);
    return json({ ok: true, id, message: 'Thanks. The maintainer got your report.' });
  },
};

const DAILY = 200;

// One IPv6 host usually owns a whole /64, so it counts as one sender. IPv4 stays per address.
function ipBucket(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${full.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

async function hash(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`clusty-report:${s}`));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}
