'use strict';
const express = require('express');
const fs = require('fs');
const { chromium } = require('patchright');

const app = express();
app.use(express.json({ limit: '1mb' }));

const KEY = process.env.API_KEY;
const PORT = process.env.PORT || 3000;
const PROXY = process.env.PROXY_SERVER;   // http://user:pass@host:port
const PROFILE = '/tmp/profile';
const CACHE = '/tmp/cf-clearance.json';

app.use((req, res, next) => {
  if (req.path === '/health') return res.send('ok');
  if (!KEY || req.headers.authorization !== `Bearer ${KEY}`)
    return res.status(401).json({ error: 'unauthorized' });
  next();
});

/* ---------------- cloudflare ---------------- */

const TITLE_MARKERS = [/just a moment/i, /attention required/i,
  /checking your browser/i, /verifying you are human/i, /one more step/i];

const turnstileFrames = (page) =>
  page.frames().filter(f => f.url().startsWith('https://challenges.cloudflare.com'));

const hasTurnstile = async (page) => turnstileFrames(page).length > 0;

async function isChallengePage(page) {
  try {
    if (page.url().includes('/cdn-cgi/')) return true;
    if (TITLE_MARKERS.some(r => r.test(await page.title()))) return true;
    if (await hasTurnstile(page)) {
      const len = await page.evaluate(
        () => (document.body ? document.body.innerText.length : 0));
      if (len < 1500) return true;
    }
    return false;
  } catch { return false; }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// checkbox sits in a closed shadow root inside a cross-origin frame -> coordinates
async function clickTurnstile(page) {
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const frame of turnstileFrames(page)) {
      try {
        const el = await frame.frameElement();
        const box = await el.boundingBox();
        if (!box || box.width < 10) continue;
        const x = box.x + box.width / 9 + (Math.random() * 4 - 2);
        const y = box.y + box.height / 2 + (Math.random() * 4 - 2);
        await page.mouse.move(x - 60, y - 35, { steps: 12 });
        await sleep(120 + Math.random() * 180);
        await page.mouse.move(x, y, { steps: 8 });
        await sleep(60 + Math.random() * 90);
        await page.mouse.click(x, y);
        return true;
      } catch { /* frame detached */ }
    }
    await sleep(900);
  }
  return false;
}

async function readToken(page) {
  for (const frame of page.frames()) {
    try {
      const t = await frame.evaluate(() => {
        const e = document.querySelector('[name="cf-turnstile-response"]');
        return e ? e.value : '';
      });
      if (t) return t;
    } catch { /* cross-origin */ }
  }
  return null;
}

async function waitToken(page, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const t = await readToken(page);
    if (t) return t;
    await sleep(700);
  }
  return null;
}

async function passChallenge(page, timeout = 45000) {
  if (!(await isChallengePage(page))) return { challenged: false, passed: true };
  const end = Date.now() + timeout;
  let clicked = false;
  while (Date.now() < end) {
    if (await hasTurnstile(page) && !clicked) clicked = await clickTurnstile(page);
    if (!(await isChallengePage(page))) return { challenged: true, passed: true };
    await page.mouse.move(300 + Math.random() * 500, 250 + Math.random() * 350,
      { steps: 6 }).catch(() => {});
    await sleep(1200);
  }
  return { challenged: true, passed: false };
}

function loadAll() {
  try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch { return {}; }
}
function saveAll(o) { try { fs.writeFileSync(CACHE, JSON.stringify(o)); } catch {} }

function cacheClearance(page, cookies) {
  const host = new URL(page.url()).hostname;
  const hit = cookies.find(c => c.name === 'cf_clearance');
  if (!hit) return false;
  const all = loadAll();
  all[host] = { value: hit.value, domain: hit.domain, at: Date.now() };
  saveAll(all);
  return true;
}

async function restoreClearance(context, host) {
  const rec = loadAll()[host];
  if (!rec) return false;
  if (Date.now() - rec.at > 25 * 60 * 1000) return false;
  await context.addCookies([{
    name: 'cf_clearance', value: rec.value, domain: rec.domain,
    path: '/', httpOnly: true, secure: true, sameSite: 'None',
  }]).catch(() => {});
  return true;
}

/* ---------------- browser ---------------- */

let context, page;

async function getPage() {
  if (context) {
    try { await context.cookies(); } catch { context = null; }
  }
  if (!context) {
    context = await chromium.launchPersistentContext(PROFILE, {
      headless: process.env.HEADFUL !== '1',
      channel: process.env.HEADFUL === '1' ? undefined : 'chromium',
      viewport: { width: 1366, height: 768 },
      locale: 'en-US',
      timezoneId: 'America/New_York',
      colorScheme: 'light',
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-blink-features=AutomationControlled',
        '--window-size=1366,768',
        '--no-zygote',
      ],
      ...(PROXY ? { proxy: { server: PROXY } } : {}),
    });
    page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(20000);
  }
  if (!page || page.isClosed()) page = await context.newPage();
  return page;
}

const wrap = (fn) => async (req, res) => {
  try { await fn(await getPage(), req, res); }
  catch (e) { res.status(500).json({ error: e.message }); }
};

const info = async (p) => ({
  url: p.url(),
  title: await p.title().catch(() => ''),
  turnstile: await hasTurnstile(p).catch(() => false),
});

/* ---------------- routes ---------------- */

app.get('/health', (req, res) => res.send('ok'));

app.get('/cf', wrap(async (p, req, res) => {
  res.json({ challenged: await isChallengePage(p), ...(await info(p)) });
}));

app.post('/solve', wrap(async (p, req, res) => {
  const r = await passChallenge(p, req.body.timeout ?? 45000);
  if (r.passed) await cacheClearance(p, await p.context().cookies());
  res.json({ ...r, ...(await info(p)) });
}));

app.post('/goto', wrap(async (p, req, res) => {
  const host = new URL(req.body.url).hostname;
  await restoreClearance(p.context(), host);

  await p.goto(req.body.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await p.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

  const r = await passChallenge(p, 45000);
  if (r.passed && r.challenged)
    await cacheClearance(p, await p.context().cookies());

  res.json({ ...r, ...(await info(p)) });
}));

app.get('/token', wrap(async (p, req, res) => {
  const token = await readToken(p) || await waitToken(p, req.query.wait ? 20000 : 0);
  res.json({ token, length: token ? token.length : 0 });
}));

app.post('/inject', wrap(async (p, req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'token required' });
  await p.evaluate((t) => {
    let el = document.querySelector('[name="cf-turnstile-response"]');
    if (!el) {
      el = document.createElement('input');
      el.type = 'hidden';
      el.name = 'cf-turnstile-response';
      document.body.appendChild(el);
    }
    el.value = t;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (window.turnstile) { try { window.turnstile.getResponse = () => t; } catch {} }
    const cb = document.querySelector('[data-callback]');
    if (cb && typeof window[cb.dataset.callback] === 'function')
      window[cb.dataset.callback](t);
  }, token);
  res.json({ injected: true, ...(await info(p)) });
}));

app.post('/click', wrap(async (p, req, res) => {
  const { id, selector, text, x, y } = req.body;
  if (id !== undefined) await p.click(`[data-agent-id="${id}"]`);
  else if (selector) await p.click(selector);
  else if (text) await p.getByText(text, { exact: false }).first().click();
  else if (x !== undefined && y !== undefined) await p.mouse.click(x, y);
  else return res.status(400).json({ error: 'give id, selector, text or x,y' });
  await p.waitForLoadState('domcontentloaded').catch(() => {});
  await p.waitForTimeout(500);
  res.json(await info(p));
}));

app.post('/type', wrap(async (p, req, res) => {
  const { id, selector, text, submit } = req.body;
  const sel = id !== undefined ? `[data-agent-id="${id}"]` : selector;
  await p.fill(sel, text);
  if (submit) await p.press(sel, 'Enter');
  await p.waitForTimeout(500);
  res.json(await info(p));
}));

app.post('/press', wrap(async (p, req, res) => {
  await p.keyboard.press(req.body.key);
  res.json(await info(p));
}));

app.post('/scroll', wrap(async (p, req, res) => {
  await p.mouse.wheel(0, req.body.dy ?? 600);
  await p.waitForTimeout(300);
  res.json(await info(p));
}));

app.post('/back', wrap(async (p, req, res) => {
  await p.goBack();
  res.json(await info(p));
}));

app.get('/elements', wrap(async (p, req, res) => {
  const items = await p.evaluate(() => {
    const out = [];
    let n = 0;
    document.querySelectorAll('a,button,input,textarea,select,[role=button],[onclick]')
      .forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return;
        el.setAttribute('data-agent-id', n);
        out.push({
          id: n++, tag: el.tagName.toLowerCase(), type: el.type || undefined,
          text: (el.innerText || el.value || el.placeholder || el.ariaLabel || '')
            .trim().slice(0, 80),
          href: el.href || undefined,
        });
      });
    return out.slice(0, 200);
  });
  res.json(items);
}));

app.get('/text', wrap(async (p, req, res) => {
  const t = await p.evaluate(() => document.body.innerText);
  res.json({ ...(await info(p)), text: t.slice(0, 20000) });
}));

app.get('/screenshot', wrap(async (p, req, res) => {
  const buf = await p.screenshot({ fullPage: req.query.full === '1', type: 'png' });
  res.type('png').send(buf);
}));

app.listen(PORT, () => console.log('browser-agent on', PORT));
process.on('SIGTERM', async () => { if (context) await context.close().catch(() => {}); process.exit(0); });
