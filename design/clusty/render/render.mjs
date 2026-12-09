import { chromium } from 'playwright-core';
import fs from 'node:fs'; import path from 'node:path';
// Renders the Clusty moods and app icon masters from ../source/cloud-emotions.glb with the same
// lights, environment and tone mapping as the hackathon cloud.html. Usage from the repo root:
//   npm i --no-save --prefix design/clusty/render three@0.160.0 playwright-core@1.56.1
//   node design/clusty/render/render.mjs design/clusty
// Needs a Playwright Chromium (npx playwright install chromium) or set CHROME to a Chrome binary.
const ROOT = path.dirname(new URL(import.meta.url).pathname); const OUT = process.argv[2] || path.join(ROOT, '..'); fs.mkdirSync(OUT, { recursive: true });
const exe = process.env.CHROME || process.env.HOME + '/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const b = await chromium.launch({ executablePath: exe, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
const p = await b.newPage();
p.on('console', m => console.log('page:', m.text())); p.on('pageerror', e => console.log('err:', e.message));
await p.route('http://x/**', async r => {
  const u = new URL(r.request().url()); let f = u.pathname === '/' ? '/render.html' : u.pathname;
  f = f.startsWith('/three/') ? path.join(ROOT, 'node_modules', f) : f.endsWith('.glb') ? path.join(ROOT, '..', 'source', f) : path.join(ROOT, f);
  const ct = f.endsWith('.js') ? 'text/javascript' : f.endsWith('.html') ? 'text/html' : 'application/octet-stream';
  r.fulfill({ body: fs.readFileSync(f), contentType: ct });
});
await p.goto('http://x/'); await p.waitForFunction(() => window.ready, null, { timeout: 60000 });
// every emotion in ../source/emotions.json, saved as clusty-<lowercase name>.png
const moods = JSON.parse(fs.readFileSync(path.join(ROOT, '..', 'source', 'emotions.json'), 'utf8')).map(e => e.name);
for (const m of moods) console.log(m, JSON.stringify(await p.evaluate(n => bbox(n), 'Cloud_' + m)));
const FW = +process.env.FW || 3.6, OY = +process.env.OY || 0;
const save = (f, d) => fs.writeFileSync(path.join(OUT, f), Buffer.from(d.split(',')[1], 'base64'));
for (const m of moods) save(`clusty-${m.toLowerCase()}.png`, await p.evaluate(([n, w, y]) => png(n, w, y), ['Cloud_' + m, FW, OY]));
// iOS master is full bleed and opaque, strip alpha afterwards: magick clusty-icon-ios-1024.png -alpha off clusty-icon-ios-1024.png
save('clusty-icon-ios-1024.png', await p.evaluate(() => icon('ios', 3.3, -0.05)));
save('clusty-icon-macos-1024.png', await p.evaluate(() => icon('macos', 3.3, -0.05)));
await b.close();
