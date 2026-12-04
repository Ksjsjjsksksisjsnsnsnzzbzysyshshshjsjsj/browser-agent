'use strict';
const express = require('express');
const { chromium } = require('patchright');
const cf = require('./cf');

const app = express();
app.use(express.json({ limit: '1mb' }));

const KEY = process.env.API_KEY;
const PORT = process.env.PORT || 3000;
const PROXY = process.env.PROXY_SERVER;          // http://user:pass@host:port
const PROFILE = '/tmp/profile';                  // persistent within a session

app.use((req, res, next) => {
  if (req.path === '/health') return res.send('ok');
  if (!KEY || req.headers.authorization !== `Bearer ${KEY}`)
    return res.status(401).json({ error: 'unauthorized' });
  next();
});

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
      // deliberately NO userAgent override - a UA that disagrees with the
      // build is a stronger signal than the default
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
  turnstile: await cf.hasTurnstile(p).catch(() => false),
});

app.get('/health', (req, res) => res.send('ok'));

app.get('/cf', wrap(async (p, req, res) => {
  res.json({ challenged: await cf.isChallengePage(p), ...(await info(p)) });
}));

app.post('/solve', wrap(async (p, req, res) => {
  const r = await cf.passChallenge(p, req.body?.timeout ?? 45000);
  if (r.passed) await cf.cacheClearance(p, await p.context().cookies());
  res.json({ ...r, ...(await info(p)) });
}));

app.post('/goto', wrap(async (p, req, res) => {
  const host = new URL(req.body.url).hostname;
  await cf.restoreClearance(p.context(), host);

  await p.goto(req.body.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await p.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

  const r = await cf.passChallenge(p, 45000);        // no-op if not challenged
  if (r.passed && r.challenged)
    await cf.cacheClearance(p, await p.context().cookies());

  res.json({ ...r, ...(await info(p)) });
}));

app.get('/token', wrap(async (p, req, res) => {
  const token = await cf.readToken(p) || await cf.waitToken(p, req.query.wait ? 20000 : 0);
  res.json({ token, length: token ? token.length : 0 });
}));

// hand a token from an external solver into the live page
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
