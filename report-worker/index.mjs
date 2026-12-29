// Clusty problem reports: POST https://report.clusty.lukashellesch.com/v1/report with JSON.
// Sent by a coding agent (Claude Code, Codex, ...) that is setting Clusty up for its user and hit a
// problem, after the user said yes. Posts to Slack #clusty and e-mails the maintainer.
// Abuse limits: 10 reports per day per network (IPv4 address, IPv6 /48), 200 per day in total, 8 KB body,
// secrets and personal details scrubbed (scrub.mjs). A firewall rule lets only POST /v1/report through.
import { EmailMessage } from 'cloudflare:email';
import { scrub } from './scrub.mjs';

const FIELDS = { agent: 60, os: 80, clusty: 40, step: 120, error: 1500, log: 3000, tried: 800, contact: 120 };
// Slack treats <...> as links and mentions (<!channel>, <https://x|label>): escape so report text stays plain text.
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clean = (v, n, k) => esc(scrub(String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''), { contact: k === 'contact' }).slice(0, n));

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', },
});

// Counts one report, or says no. The day's total is read first and a refused report writes nothing, so reports
// write about 2 x DAILY keys of the 1,000 free KV writes a day. KV has no transactions: reports in the same
// moment can slip past a limit, the firewall's rate limit keeps that small. A failing KV means no.
async function admit(env, ip, day) {
  const total = `day:${day}`;
  const net = `net:${await hash(network(ip))}:${day}`;
  try {
    const [all, mine] = await Promise.all([env.KV.get(total), env.KV.get(net)]);
    if (Number(all ?? 0) >= DAILY) return 'daily limit reached';
    if (Number(mine ?? 0) >= PER_NETWORK) return 'rate limited, try again tomorrow';
    // Every report writes this key and KV takes one write a second per key, so try twice. Never go on uncounted.
    await env.KV.put(total, String(Number(all ?? 0) + 1), { expirationTtl: 90000 }).catch(async () => {
      await new Promise((r) => setTimeout(r, 1100));
      await env.KV.put(total, String(Number((await env.KV.get(total)) ?? 0) + 1), { expirationTtl: 90000 });
    });
    await env.KV.put(net, String(Number(mine ?? 0) + 1), { expirationTtl: 90000 });
  } catch (e) { console.log('kv failed', String(e).slice(0, 200)); return 'cannot take reports right now'; }
  return null;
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
    const r = Object.fromEntries(Object.entries(FIELDS).map(([k, n]) => [k, clean(body?.[k], n, k)]));
    if (!r.error) return json({ error: 'need "error" (the exact error text), "step" is recommended' }, 400);

    const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
    const no = await admit(env, ip, new Date().toISOString().slice(0, 10));
    if (no) return json({ error: `${no}, please open an issue at https://github.com/TheXik/clusty/issues` }, 429);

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
const PER_NETWORK = 10;

// One IPv6 customer can own a whole /48, so it counts as one sender. IPv4 stays per address.
function network(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${full.slice(0, 3).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/48`;
}

async function hash(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`clusty-report:${s}`));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}
