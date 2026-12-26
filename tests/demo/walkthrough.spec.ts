// HomeCloud in ~5 minutes: the recorded walkthrough for LinkedIn. A visible cursor, a caption per scene and title
// cards are drawn into the page (they are part of the video, not of the app). Paced a little fast on purpose.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '../e2e/helpers.ts';
import type { Locator, Page } from '@playwright/test';

const PHOTOS = fileURLToPath(new URL('./photos/', import.meta.url));

// ------------------------------------------------------------------ narration timing
// tests/demo/tts.ps1 speaks narration.json into test-results/demo-voice/ (index.json = { caption title: { file, ms } }).
// When it exists, each caption/card waits for the previous line to finish, and the moment it appears is written to
// timeline.json so tests/demo/mix.py can lay the voice and music under the video. Without it nothing changes.
const VOICE_DIR = fileURLToPath(new URL('../../test-results/demo-voice/', import.meta.url));
const VOICE = ((): Record<string, { file: string; ms: number }> => {
  try { return JSON.parse(readFileSync(`${VOICE_DIR}index.json`, 'utf8').replace(/^﻿/, '')); } catch { return {}; }
})();
const timeline: { key: string; file: string; t: number }[] = [];
let videoStart = 0;
let speakingUntil = 0;
async function untilQuiet(page: Page) {
  const left = speakingUntil - Date.now();
  if (left > 0) await page.waitForTimeout(left);
}
async function speak(page: Page, key: string) {
  await untilQuiet(page);
  const v = VOICE[key];
  if (!v) return;
  // Playwright's video clock drifts from the wall clock by a second or more, so each line also flips an 8 px square
  // in the bottom-right corner (white, black, white…). mix.py finds the flips in the video and starts each line on
  // its exact frame, then paints the corner over.
  const white = timeline.length % 2 === 0;
  timeline.push({ key, file: v.file, t: Date.now() - videoStart });
  await page.evaluate((w) => {
    let m = document.getElementById('demo-sync');
    if (!m) {
      m = document.createElement('div');
      m.id = 'demo-sync';
      m.style.cssText = 'position:fixed;right:0;bottom:0;width:8px;height:8px;z-index:2147483647;pointer-events:none';
      document.body.appendChild(m);
    }
    m.style.background = w ? '#fff' : '#000';
  }, white);
  speakingUntil = Date.now() + v.ms + 350;
}
const PACE = 0.8; // 1.25x
const wait = (page: Page, ms: number) => page.waitForTimeout(Math.round(ms * PACE));

// ------------------------------------------------------------------ overlay (cursor, captions, title cards)
const OVERLAY = `(() => {
  if (window.__demo) return;
  const css = \`
    #demo-cursor{position:fixed;left:0;top:0;width:26px;height:26px;z-index:2147483647;pointer-events:none;transition:transform .05s linear;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))}
    .demo-ripple{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:3px solid #8ea2ff;z-index:2147483646;pointer-events:none;animation:demoRip .5s ease-out forwards}
    @keyframes demoRip{from{transform:scale(.3);opacity:1}to{transform:scale(1.6);opacity:0}}
    #demo-cap{position:fixed;left:28px;bottom:26px;max-width:min(760px,70vw);z-index:2147483645;pointer-events:none;opacity:0;transform:translateY(10px);transition:opacity .35s,transform .35s;
      background:rgba(11,15,23,.86);backdrop-filter:blur(6px);border:1px solid rgba(142,162,255,.35);border-radius:14px;padding:14px 18px;color:#eef1f6;font-family:Inter,system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35)}
    #demo-cap.on{opacity:1;transform:none}
    #demo-cap .k{display:inline-block;font:600 12px/1 'JetBrains Mono',monospace;color:#8ea2ff;background:rgba(110,135,255,.16);border-radius:6px;padding:5px 7px;margin-bottom:8px;letter-spacing:.04em}
    #demo-cap .t{font-size:22px;font-weight:600;line-height:1.25}
    #demo-cap .s{font-size:15px;color:#b9c1d0;margin-top:5px;line-height:1.4}
    #demo-card{position:fixed;inset:0;z-index:2147483644;display:grid;place-items:center;opacity:0;pointer-events:none;transition:opacity .5s;
      background:radial-gradient(1200px 600px at 20% 10%,#2a3a8f 0%,transparent 60%),radial-gradient(900px 500px at 90% 90%,#3b1f6e 0%,transparent 55%),#0b0f17;color:#fff;font-family:Inter,system-ui,sans-serif;text-align:center}
    #demo-card.on{opacity:1}
    #demo-card .t{font-size:64px;font-weight:700;letter-spacing:-.02em}
    #demo-card .s{font-size:24px;color:#c9d1ff;margin-top:14px}
    #demo-card .f{font:500 15px/1.6 'JetBrains Mono',monospace;color:#8f9ab0;margin-top:34px}
    #demo-card .logo{width:76px;height:76px;border-radius:20px;background:linear-gradient(135deg,#4f6bed,#8ea2ff);display:grid;place-items:center;font:700 34px Inter;margin:0 auto 26px;box-shadow:0 10px 40px rgba(79,107,237,.5)}
  \`;
  const mount = () => {
    if (document.getElementById('demo-cursor')) return;
    const st = document.createElement('style'); st.textContent = css; (document.head || document.documentElement).appendChild(st);
    const cur = document.createElement('div'); cur.id = 'demo-cursor';
    cur.innerHTML = '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 2l15 11.5-6.6 1.1 3.9 7.4-3 1.5-3.8-7.5L4 20z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    const cap = document.createElement('div'); cap.id = 'demo-cap';
    const card = document.createElement('div'); card.id = 'demo-card';
    (document.body || document.documentElement).append(cur, cap, card);
    const p = window.__demoPos || { x: 720, y: 405 };
    cur.style.transform = 'translate(' + p.x + 'px,' + p.y + 'px)';
  };
  addEventListener('mousemove', (e) => { window.__demoPos = { x: e.clientX, y: e.clientY }; const c = document.getElementById('demo-cursor'); if (c) c.style.transform = 'translate(' + e.clientX + 'px,' + e.clientY + 'px)'; }, true);
  addEventListener('mousedown', (e) => { const r = document.createElement('div'); r.className = 'demo-ripple'; r.style.left = e.clientX + 'px'; r.style.top = e.clientY + 'px'; document.body.appendChild(r); setTimeout(() => r.remove(), 600); }, true);
  // The very first page: draw the title card at once, before the app's scripts have even loaded.
  const ss = (() => { try { return location.protocol.startsWith('http') ? sessionStorage : null; } catch { return null; } })(); // about:blank has none
  const intro = !!ss && !ss.getItem('demo-intro');
  if (intro) ss.setItem('demo-intro', '1');
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', () => { mount(); const b = document.body; for (const id of ['demo-cursor', 'demo-cap', 'demo-card']) { const e = document.getElementById(id); if (e && e.parentElement !== b) b.appendChild(e); } }); else mount();
  const api = {
    caption(k, t, s) { mount(); const c = document.getElementById('demo-cap'); c.innerHTML = (k ? '<div class="k">' + k + '</div>' : '') + '<div class="t">' + t + '</div>' + (s ? '<div class="s">' + s + '</div>' : ''); c.classList.add('on'); },
    hide() { const c = document.getElementById('demo-cap'); if (c) c.classList.remove('on'); },
    card(t, s, f) { mount(); const c = document.getElementById('demo-card'); c.innerHTML = '<div><div class="logo">hc</div><div class="t">' + t + '</div><div class="s">' + (s || '') + '</div>' + (f ? '<div class="f">' + f + '</div>' : '') + '</div>'; c.classList.add('on'); },
    cardOff() { const c = document.getElementById('demo-card'); if (c) c.classList.remove('on'); },
  };
  window.__demo = api;
  const showIntro = () => api.card('HomeCloud', 'My own mini-AWS, running on an old gaming laptop', 'Ryzen 5 · 7 GB RAM · GTX 1650 Ti · ₹0 / month');
  if (intro) {
    if (document.documentElement) showIntro();
    else new MutationObserver((_, o) => { if (document.documentElement) { o.disconnect(); showIntro(); } }).observe(document, { childList: true });
  }
})();`;

let pos = { x: 720, y: 405 };
async function glide(page: Page, x: number, y: number, steps = 22) {
  await page.mouse.move(x, y, { steps });
  pos = { x, y };
}
async function center(l: Locator) {
  await l.scrollIntoViewIfNeeded();
  const b = (await l.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}
/** Move the visible cursor to the element, then click it. */
async function click(page: Page, l: Locator, pause = 350) {
  const c = await center(l);
  await glide(page, c.x, c.y);
  await wait(page, 120);
  await l.click();
  await wait(page, pause);
}
async function type(page: Page, l: Locator, text: string) {
  await click(page, l, 100);
  await l.fill('');
  await l.pressSequentially(text, { delay: Math.round(55 * PACE) });
}
async function drag(page: Page, from: Locator, dx: number, dy: number) {
  const c = await center(from);
  await glide(page, c.x, c.y);
  await page.mouse.down();
  await page.mouse.move(c.x + dx, c.y + dy, { steps: 35 });
  await wait(page, 250);
  await page.mouse.up();
  pos = { x: c.x + dx, y: c.y + dy };
}
async function dragTo(page: Page, from: Locator, to: Locator) {
  const a = await center(from), b = await center(to);
  await glide(page, a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 40 });
  await wait(page, 300);
  await page.mouse.up();
}
const caption = async (page: Page, k: string, t: string, s?: string) => { await speak(page, t); await page.evaluate(([a, b, c]) => (window as unknown as { __demo: { caption: (...x: unknown[]) => void } }).__demo.caption(a, b, c), [k, t, s ?? ''] as const); };
const hideCaption = async (page: Page) => { await untilQuiet(page); await page.evaluate(() => (window as unknown as { __demo: { hide: () => void } }).__demo.hide()); };
const card = async (page: Page, t: string, s: string, f?: string) => { await speak(page, t); await page.evaluate(([a, b, c]) => (window as unknown as { __demo: { card: (...x: unknown[]) => void } }).__demo.card(a, b, c), [t, s, f ?? ''] as const); };
const cardOff = async (page: Page) => { await untilQuiet(page); await page.evaluate(() => (window as unknown as { __demo: { cardOff: () => void } }).__demo.cardOff()); };
async function go(page: Page, view: string) {
  await page.evaluate((v) => { window.location.hash = `#/${v}`; }, view);
  await page.waitForLoadState('networkidle').catch(() => {});
  await wait(page, 600);
}
const main = (page: Page) => page.getByRole('main');

// The README screenshots come from this same run: HC_SHOTS=<folder> saves docs/img/readme-style JPEGs (1440 x 810) at
// eight moments, without the demo's caption, cursor and sync mark. Without HC_SHOTS nothing happens.
const SHOTS = process.env.HC_SHOTS;
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  const show = (v: string) => page.evaluate((x) => { for (const id of ['demo-cap', 'demo-cursor', 'demo-sync']) { const e = document.getElementById(id); if (e) e.style.visibility = x; } }, v);
  await show('hidden');
  await page.screenshot({ path: `${SHOTS}/${name}.jpg`, type: 'jpeg', quality: 82 });
  await show('visible');
}

/** Show a caption and leave it up long enough to read (about 3 words per second, never under 4.5 s). */
async function say(page: Page, k: string, t: string, sub = '', extraMs = 0) {
  await caption(page, k, t, sub);
  if (VOICE[t]) { await page.waitForTimeout(Math.max(1500, speakingUntil - Date.now() + extraMs)); return; }
  const words = `${t} ${sub}`.split(/\s+/).length;
  await page.waitForTimeout(Math.max(4500, words * 330) + extraMs);
}

// ------------------------------------------------------------------ the walkthrough
test('HomeCloud walkthrough', async ({ page }) => {
  test.setTimeout(15 * 60_000);
  videoStart = Date.now(); // the video starts when the page is made, just before this line
  const csrf = { 'x-hc-csrf': '1' };

  // The title card goes up at once; the demo data is made behind it.
  await page.addInitScript(OVERLAY);
  await page.addInitScript(() => { if (!localStorage.getItem('hc-theme')) localStorage.setItem('hc-theme', 'dark'); });
  await page.goto('/#/overview');
  await card(page, 'HomeCloud', 'My own mini-AWS, running on an old gaming laptop', 'Ryzen 5 · 7 GB RAM · GTX 1650 Ti · ₹0 / month');
  await page.mouse.move(720, 470);
  const t0 = Date.now();
  const vpc = await (await page.request.post('/api/v1/vpcs', { headers: csrf, data: { name: 'home-vpc', cidr: '10.10.0.0/16' } })).json();
  await page.request.post('/api/v1/subnets', { headers: csrf, data: { vpcId: vpc.id, name: 'public', cidr: '10.10.1.0/24', type: 'public' } });
  await page.request.post('/api/v1/subnets', { headers: csrf, data: { vpcId: vpc.id, name: 'private', cidr: '10.10.2.0/24', type: 'private' } });
  await expect.poll(async () => ((await (await page.request.get('/api/v1/subnets')).json()) as { state: string }[]).every((x) => x.state === 'available'), { timeout: 20_000 }).toBe(true);
  const subnets = (await (await page.request.get('/api/v1/subnets')).json()) as { id: string; name: string }[];
  await page.request.post('/api/v1/services', { headers: csrf, data: { name: 'shop', image: 'traefik/whoami:v1.10.3', size: 't.nano', subnetId: subnets.find((x) => x.name === 'public')!.id, desiredCount: 3, healthPath: '/', env: {} } });
  await page.request.put('/api/v1/updates/token', { headers: csrf, data: { token: `ghp_${'D'.repeat(36)}` } }); // test-only value for the fake updater
  await page.waitForTimeout(Math.max(0, 6500 - (Date.now() - t0)));
  await cardOff(page);
  await wait(page, 600);

  // 1 · Console
  await glide(page, 560, 300, 30);
  await say(page, '01 · CONSOLE', 'An AWS-style console for my home lab', 'Same ideas as AWS (VPCs, EC2, S3, CloudWatch, CloudFormation), all running on one laptop at home.');
  await glide(page, 920, 520, 30);
  await wait(page, 1200);
  await shot(page, 'overview');

  // 2 · Hardware
  await go(page, 'hardware');
  await say(page, '02 · HARDWARE', 'The laptop is the datacenter', 'Live CPU, RAM, GPU and disk every 2 seconds. The battery doubles as my UPS. 🔋');
  await shot(page, 'hardware');
  await caption(page, '02 · HARDWARE', 'Boxes behave like AWS Console Home', 'Drag the corner to resize, the ⠿ grip to move, ⤢ to maximize.');
  await drag(page, main(page).getByRole('button', { name: 'Resize CPU' }), 0, 170);
  await wait(page, 1200);
  await dragTo(page, main(page).getByRole('button', { name: 'Move Network' }), main(page).locator('[data-panel-id="hardware:RAM"]'));
  await wait(page, 1400);
  await click(page, main(page).getByRole('button', { name: 'Maximize CPU' }), 2600);
  await page.keyboard.press('Escape');
  await wait(page, 900);

  // 3 · Networking
  await go(page, 'vpcs');
  await say(page, '03 · NETWORKING', 'VPCs and subnets are real Docker networks + iptables', 'Every form explains its problems (overlaps, sizes, typos) and offers a one-click fix.', -1500);
  await click(page, main(page).getByRole('button', { name: 'Create VPC' }).first(), 700);
  const vdlg = page.getByRole('dialog', { name: 'Create VPC' });
  await type(page, vdlg.getByLabel('Name'), 'lab-vpc');
  await type(page, vdlg.getByLabel('Address block (CIDR)'), '10.10.0.0/16');
  await caption(page, '03 · NETWORKING', 'Overlaps home-vpc? It says so, before anything breaks', 'The Summary on the right shows what will be created, like the AWS launch pages.');
  await wait(page, 3800);
  await shot(page, 'create-vpc');
  await type(page, vdlg.getByLabel('Address block (CIDR)'), '10.30.0.0/16');
  await wait(page, 1600);
  await click(page, vdlg.getByRole('button', { name: 'Create VPC' }), 300);
  // The app opens the new VPC when it is ready; leaving before that would let it pull the next page away.
  await expect(main(page).getByRole('heading', { name: /lab-vpc/ })).toBeVisible({ timeout: 60_000 });
  await wait(page, 1500);

  // 4 · Compute
  await go(page, 'instances');
  await caption(page, '04 · COMPUTE', 'EC2-style instances, launched like on AWS', 'Pick an image and a size; the Summary shows exactly what you get.');
  await click(page, main(page).getByRole('button', { name: 'Launch instance' }).first(), 900);
  const ldlg = page.getByRole('dialog', { name: 'Launch instance' });
  await click(page, ldlg.getByRole('button', { name: /nginx/ }).first(), 700);
  await click(page, ldlg.getByRole('button', { name: /t\.small/ }), 2200);
  await click(page, ldlg.getByRole('button', { name: 'Launch', exact: true }), 600);
  await expect(page.getByText('running', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
  await say(page, '04 · COMPUTE', 'Running in seconds, with logs, metrics and a restart guard', 'If it crashes, HomeCloud brings it back (and gives up politely after 5 tries in 5 minutes).');
  await go(page, 'services');
  await say(page, '04 · COMPUTE', 'Services: 3 copies behind a load balancer', 'Like ECS + ALB: health checks, rolling restarts, traffic spread across the copies.');

  // 5 · Storage (my own Google Photos)
  await go(page, 'buckets');
  await say(page, '05 · STORAGE', 'My own Google Photos: an S3 bucket on the laptop', 'S3-compatible, works with the real aws CLI. Storage plan: whatever is left on the SSD. 😄', -1500);
  await click(page, main(page).getByRole('button', { name: 'Create bucket' }).first(), 900);
  const bdlg = page.getByRole('dialog', { name: 'Create bucket' });
  await wait(page, 1800);
  await click(page, bdlg.getByRole('button', { name: 'Create bucket' }), 1400);
  for (const f of ['goa-sunset.jpg', 'sahyadri-trek.jpg', 'diwali-night.jpg']) {
    await click(page, main(page).getByRole('button', { name: 'Upload files' }), 150);
    await main(page).locator('input[type=file]').setInputFiles(`${PHOTOS}${f}`);
    await expect(page.getByText(`Uploaded ${f}`)).toBeVisible();
    await wait(page, 900);
  }
  await shot(page, 'photos-bucket');
  await caption(page, '05 · STORAGE', 'Share a photo with a link that expires', 'Like an S3 presigned URL, but it only opens on my own devices (Tailscale).');
  // Photos open as a gallery; the full-screen viewer has the share button.
  await click(page, main(page).getByRole('button', { name: 'Open goa-sunset.jpg' }), 1800);
  await click(page, page.getByRole('button', { name: 'Share goa-sunset.jpg' }), 900);
  const sdlg = page.getByRole('dialog', { name: 'Share a link' });
  await click(page, sdlg.getByRole('button', { name: '7 days', exact: true }), 600);
  await click(page, sdlg.getByRole('button', { name: 'Create link' }), 1200);
  await click(page, sdlg.getByRole('button', { name: 'Copy link' }), 2600);
  await click(page, sdlg.getByRole('button', { name: 'Close', exact: true }).last(), 500);
  await go(page, 'backups');
  await say(page, '05 · STORAGE', 'Nightly backups to AWS S3, encrypted on the laptop first', 'AES-256-GCM with my passphrase, which never leaves the laptop. Plus a restore drill that proves it works.');

  // 6 · Security
  await go(page, 'secrets');
  await caption(page, '06 · SECURITY', 'Secrets Manager + KMS', 'Passwords are generated and encrypted with KMS; never stored in plain text. Every view is audited.');
  await click(page, main(page).getByRole('button', { name: 'Create secret' }).first(), 900);
  const xdlg = page.getByRole('dialog', { name: 'Create secret' });
  await wait(page, 2400);
  await click(page, xdlg.getByRole('button', { name: 'Create secret' }).first(), 2600);

  // 7 · Observability
  await go(page, 'metrics');
  await caption(page, '07 · OBSERVABILITY', 'CloudWatch-style metrics, logs and alarms', 'Hover any chart to see every series.');
  await wait(page, 1500);
  await shot(page, 'metrics');
  const chart = main(page).locator('.cursor-crosshair').nth(3);
  const cb = (await chart.boundingBox())!;
  await glide(page, cb.x + cb.width * 0.3, cb.y + cb.height * 0.5, 25);
  await glide(page, cb.x + cb.width * 0.65, cb.y + cb.height * 0.5, 50);
  await wait(page, 2600);
  await go(page, 'metrics/custom');
  await caption(page, '07 · OBSERVABILITY', 'Custom dashboards in two clicks', 'Start from a template, add your own MetricsQL widgets, arrange them like on AWS.');
  await click(page, main(page).getByRole('button', { name: 'Create dashboard' }).first(), 900);
  const ddlg = page.getByRole('dialog', { name: 'Create dashboard' });
  await type(page, ddlg.getByLabel('Name'), 'My home lab');
  await click(page, ddlg.getByText('Laptop basics', { exact: true }).first(), 1200);
  await click(page, ddlg.getByRole('button', { name: 'Create dashboard' }).first(), 3600);
  await go(page, 'alarms');
  await caption(page, '07 · OBSERVABILITY', 'Alarms that ping my phone', 'If the shop goes down at 2 AM, my phone knows before I do. 😴');
  await click(page, main(page).getByRole('button', { name: 'Create alarm' }).first(), 900);
  const adlg = page.getByRole('dialog', { name: 'Create alarm' });
  await wait(page, 2800);
  await click(page, adlg.getByRole('button', { name: 'Create alarm' }).first(), 2600);
  await go(page, 'logs');
  await caption(page, '07 · OBSERVABILITY', 'Logs from every container, searchable', 'Click a line to open it, JSON pretty-printed, like CloudWatch Logs.');
  await click(page, page.locator('button[aria-expanded]').filter({ hasText: 'req-1' }).first(), 4000);

  // 8 · Infrastructure as code
  await go(page, 'templates');
  await caption(page, '08 · INFRASTRUCTURE AS CODE', 'CloudFormation-style stacks with change sets', 'Write a template, preview exactly what will change, then create. Also from my own CLI: hc stack deploy.');
  await click(page, main(page).getByRole('button', { name: 'Create stack' }).first(), 900);
  const tdlg = page.getByRole('dialog', { name: 'Create stack' });
  await type(page, tdlg.getByLabel('Stack name'), 'web-demo');
  await click(page, tdlg.getByRole('button', { name: 'Check and preview' }), 300);
  await expect(tdlg.getByText(/Change set: \d+ changes/)).toBeVisible();
  await wait(page, 3200);
  await shot(page, 'create-stack');
  await click(page, tdlg.getByRole('button', { name: 'Create stack' }).first(), 600);
  await expect(main(page).getByText('CREATE_COMPLETE').first()).toBeVisible({ timeout: 60_000 });
  await wait(page, 2400);

  // 9 · Hybrid AWS
  await go(page, 'aws');
  await say(page, '09 · HYBRID AWS', 'When the laptop is not enough: real AWS, safely', 'My personal account through a least-privilege IAM user, a $10 budget guard, and burst EC2 that stops itself at 23:00.');
  await shot(page, 'aws-stacks');
  await go(page, 'costs');
  await say(page, '09 · HYBRID AWS', 'Costs and budget at a glance', 'Read once a day, because every Cost Explorer read costs $0.01. Yes, I checked. 😅');

  // 10 · Updates
  await go(page, 'updates');
  await caption(page, '10 · UPDATES', 'It updates itself, with a safety net', 'GitHub CI builds tested images; HomeCloud installs them, checks health, and rolls back on failure.');
  await click(page, main(page).getByRole('button', { name: 'Check now' }), 2200);
  await click(page, main(page).getByRole('button', { name: 'Update now' }), 900);
  await click(page, page.locator('[data-hc-confirm]').getByRole('button', { name: 'Install' }), 500);
  await expect(main(page).getByText(/→ e2e0e2e/).first()).toBeVisible({ timeout: 30_000 });
  await wait(page, 3000);
  await shot(page, 'updates');

  // 11 · Closing
  await hideCaption(page);
  await card(page, 'Built on an unused laptop', '150+ unit tests · browser tests at laptop and phone size · a decision record for every choice',
    'TypeScript · React · Fastify · SQLite · Docker · WSL2 · Traefik · Garage (S3) · VictoriaMetrics · CloudFormation');
  await page.waitForTimeout(7000);
  await card(page, 'What’s next?', 'Public apps via Cloudflare Tunnel · “What would this cost on AWS?” · Promote to AWS in one click', 'HomeCloud · github.com/Raj-Kolekar');
  await page.waitForTimeout(6000);
  await untilQuiet(page);
  await page.waitForTimeout(1500);
  if (timeline.length) writeFileSync(`${VOICE_DIR}timeline.json`, JSON.stringify({ videoMs: Date.now() - videoStart, timeline }, null, 2));
});
