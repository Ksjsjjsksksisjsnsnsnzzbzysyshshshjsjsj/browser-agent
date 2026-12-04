'use strict';
const fs = require('fs');
const CACHE = '/tmp/cf-clearance.json';

const TITLE_MARKERS = [/just a moment/i, /attention required/i,
  /checking your browser/i, /verifying you are human/i, /one more step/i];

const turnstileFrames = (page) =>
  page.frames().filter(f => f.url().startsWith('https://challenges.cloudflare.com'));

const hasTurnstile = async (page) => turnstileFrames(page).length > 0;

async function isChallengePage(page) {
  try {
    if (page.url().includes('/cdn-cgi/')) return true;
    const title = await page.title();
    if (TITLE_MARKERS.some(r => r.test(title))) return true;
    if (await hasTurnstile(page)) {
      const len = await page.evaluate(
        () => (document.body ? document.body.innerText.length : 0));
      if (len < 1500) return true;
    }
    return false;
  } catch { return false; }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// human-ish approach + click on the Turnstile checkbox (frame is cross-origin,
// checkbox lives in a closed shadow root -> coordinates, not selectors)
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
      } catch { /* frame detached, retry */ }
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

// returns { challenged, passed, token }
async function passChallenge(page, timeout = 45000) {
  if (!(await isChallengePage(page))) return { challenged: false, passed: true };
  const end = Date.now() + timeout;
  let clicked = false;
  while (Date.now() < end) {
    if (await hasTurnstile(page) && !clicked) clicked = await clickTurnstile(page);
    if (!(await isChallengePage(page))) return { challenged: true, passed: true };
    // idle motion keeps the interaction score alive
    await page.mouse.move(300 + Math.random() * 500, 250 + Math.random() * 350,
      { steps: 6 }).catch(() => {});
    await sleep(1200);
  }
  return { challenged: true, passed: false };
}

// --- cf_clearance cache (bound to host + UA) ---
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
  if (Date.now() - rec.at > 25 * 60 * 1000) return false;   // ~30min TTL
  await context.addCookies([{
    name: 'cf_clearance', value: rec.value, domain: rec.domain,
    path: '/', httpOnly: true, secure: true, sameSite: 'None',
  }]).catch(() => {});
  return true;
}

module.exports = {
  isChallengePage, hasTurnstile, clickTurnstile,
  readToken, waitToken, passChallenge, cacheClearance, restoreClearance,
};
