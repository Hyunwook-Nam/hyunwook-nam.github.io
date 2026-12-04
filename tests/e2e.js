// End-to-end check: real app page + real Apps Script code (in a sandbox) + fake Google Calendar.
// Run: NODE_PATH=<dir with http_ece> node tests/e2e.js   (serves the repo on :8765 by itself)
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const ece = require('http_ece');
const { makeWorld } = require('./fake-google');

const ROOT = path.join(__dirname, '..');
const OUT = process.env.SHOTS || path.join(ROOT, '..', 'shots');
fs.mkdirSync(OUT, { recursive: true });
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.gs': 'text/plain; charset=utf-8' };
let offline = false;
const server = http.createServer((req, res) => {
  if (offline) { req.socket.destroy(); return; }
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
}).listen(8765);
const BASE = 'http://localhost:8765/';
const URL_OK = 'https://script.google.com/macros/s/AKfycbFAKE_test-123/exec';

const pad = n => String(n).padStart(2, '0');
const kday = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = new Date(); const T = kday(today);
const SEED = [
  { id: 'a1', status: 'confirmed', summary: '팀 주간 보고', colorId: '9', start: { dateTime: '2026-12-04T10:00:00+09:00' }, end: { dateTime: '2026-12-04T11:00:00+09:00' } },
  { id: 'a2', status: 'confirmed', summary: '서류 마감', colorId: '3', start: { date: '2026-12-07' }, end: { date: '2026-12-08' } },
  { id: 'trip', status: 'confirmed', summary: '제주 여행', colorId: '6', start: { date: '2026-12-10' }, end: { date: '2026-12-13' } },
  { id: 'rec1_20261215', recurringEventId: 'rec1', status: 'confirmed', summary: '양도세 점검', colorId: '10', description: '<b>증권사</b> 확인<br>둘째 줄', start: { date: '2026-12-15' }, end: { date: '2026-12-16' } },
  { id: 'rec1_20270115', recurringEventId: 'rec1', status: 'confirmed', summary: '양도세 점검', colorId: '10', description: '<b>증권사</b> 확인<br>둘째 줄', start: { date: '2027-01-15' }, end: { date: '2027-01-16' } },
  { id: 'td', status: 'confirmed', summary: '치과', colorId: '5', location: '강남역 3번 출구', start: { dateTime: T + 'T15:00:00+09:00' }, end: { dateTime: T + 'T16:00:00+09:00' } },
  ...['아침 운동', '점심 약속', '은행', '세미나', '저녁 모임'].map((s, i) => ({ id: 'b' + i, status: 'confirmed', summary: s, colorId: '6', start: { dateTime: `2026-12-18T${pad(8 + i * 2)}:00:00+09:00` }, end: { dateTime: `2026-12-18T${pad(9 + i * 2)}:00:00+09:00` } }))
];

const world = makeWorld(SEED);
let calls = 0;
async function routeBackend(ctx) {
  await ctx.route('https://script.google.com/**', async route => {
    const req = route.request();
    calls++;
    if (req.method() !== 'POST') return route.fulfill({ status: 200, body: '{}' });
    const text = world.g.ctx.doPost({ postData: { contents: req.postData() } }).text;
    await new Promise(r => setTimeout(r, 120 + (world.slow || 0))); // a little Apps Script latency
    await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: text });
  });
}

let failures = 0;
// Safari on iPhone draws no picker icon inside date/time fields; hide Chromium's so screenshots look like the phone.
const PHONE_LOOK = () => document.addEventListener('DOMContentLoaded', () => {
  const st = document.createElement('style');
  st.textContent = 'input::-webkit-calendar-picker-indicator{display:none}';
  document.head.appendChild(st);
});
async function snap(pg, name, calm) {
  if (calm) await pg.waitForSelector('#toast', { state: 'hidden', timeout: 4000 }).catch(() => {});
  await pg.evaluate(() => Promise.race([
    Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))),
    new Promise(r => setTimeout(r, 1500))
  ]));
  await pg.waitForTimeout(100);
  await pg.screenshot({ path: path.join(OUT, name) });
}
// saving now happens after the sheet closes, so wait for the fake Google to see it
async function until(fn, ms = 8000) {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + fn); await new Promise(r => setTimeout(r, 40)); }
}
async function step(name, fn) {
  try { await fn(); console.log('ok  -', name); }
  catch (e) { failures++; console.log('FAIL -', name); console.log(e && e.stack || e); }
}

(async () => {
  const browser = await chromium.launch({ args: ['--lang=ko-KR'] });
  const iphone = {
    viewport: { width: 402, height: 874 }, colorScheme: process.env.DARK ? 'dark' : 'light', deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ko-KR', timezoneId: 'Asia/Seoul',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1'
  };
  // ---------------- Safari (not installed yet) ----------------
  const ctx = await browser.newContext(iphone);
  await ctx.addInitScript(PHONE_LOOK);
  await routeBackend(ctx);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  const cdp = await ctx.newCDPSession(page);
  const touch = async (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  let box;
  const longPress = async (sel, ms = 600) => {
    const b = await box(sel);
    const x = b.x + b.width / 2, y = b.y + b.height / 2;
    await touch('touchStart', x, y); await page.waitForTimeout(ms); await touch('touchEnd', x, y);
  };
  box = async sel => { for (let i = 0; i < 20; i++) { await page.waitForTimeout(i ? 150 : 50); const b = await page.locator(sel).first().boundingBox().catch(() => null); if (b) return b; } throw new Error('no box for ' + sel); };
  const tapAt = async (sel) => { const b = await box(sel); const x = b.x + b.width / 2, y = b.y + b.height / 2; await touch('touchStart', x, y); await page.waitForTimeout(60); await touch('touchEnd', x, y); };

  await page.goto(BASE + '?connect=' + encodeURIComponent(URL_OK));
  await step('install guide shows in Safari with copy button', async () => {
    await page.waitForSelector('#suInstall:not([hidden])');
    assert(await page.isVisible('#suCopy'));
    assert.strictEqual(new URL(page.url()).search, '', 'connect link removed from the address bar');
    await snap(page, '01-install.png');
  });
  await step('skip to connect; bad and /dev URLs are refused', async () => {
    await page.click('#suSkip');
    await page.waitForSelector('#suConnect:not([hidden])');
    assert.strictEqual(await page.inputValue('#suUrl'), URL_OK, 'prefilled from link');
    await page.fill('#suUrl', 'https://example.com/foo');
    await page.click('#suGo');
    await page.waitForSelector('#suErr:not([hidden])');
    await page.fill('#suUrl', URL_OK.replace('/exec', '/dev'));
    await page.click('#suGo');
    assert((await page.textContent('#suErr')).includes('/exec'));
    await snap(page, '02-connect-error.png');
  });
  await step('connects and shows events, holidays, bars', async () => {
    await page.fill('#suUrl', URL_OK);
    await page.click('#suGo');
    await page.waitForSelector('#setup', { state: 'hidden' });
    await page.waitForSelector('.ev >> text=치과', { timeout: 10000 });
    await page.waitForSelector('.holb >> text=성탄절', { timeout: 10000 });
    assert(await page.locator('.bar >> text=제주 여행').count() >= 1, 'multi-day bar');
    const conn = await page.evaluate(() => JSON.parse(localStorage.getItem('cal.conn')));
    assert.strictEqual(conn.url, URL_OK); assert(conn.key && conn.key.length > 30); assert.strictEqual(conn.email, 'tester@gmail.com');
    const red = await page.evaluate(() => getComputedStyle(document.querySelector('.day[data-key="2026-12-25"] .n')).color);
    assert.strictEqual(red, 'rgb(255, 59, 48)', 'Christmas date is red, even when the phone is in dark mode');
    const memo = await page.evaluate(() => [...document.querySelectorAll('.holb')].find(h => h.textContent === '동지').className);
    assert(memo.includes('memo'), 'observance (not a day off) is gray');
    await page.waitForTimeout(400);
    await snap(page, '03-month.png', true);
  });
  await step('settings sheet: notifications explained as home-screen only in Safari', async () => {
    await page.click('#menuBtn');
    await page.waitForSelector('#st:not([hidden])');
    assert(await page.isDisabled('#stPush')); assert(await page.isDisabled('#stStart'));
    assert.strictEqual(await page.locator('#stTest').count(), 0, 'test button removed');
    assert((await page.textContent('#stPushHint')).includes('홈 화면'));
    assert.strictEqual(await page.textContent('#stEmail'), 'tester@gmail.com');
    await snap(page, '04-settings-safari.png');
    await page.click('#stDone');
  });
  await step('day card for the recurring event, edit memo -> only that day changes', async () => {
    await page.evaluate(() => document.querySelector('.day[data-key="2026-12-15"]').scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    await tapAt('.day[data-key="2026-12-15"]');
    await page.waitForSelector('#dc:not([hidden])');
    await page.waitForSelector('#dcList >> text=양도세 점검');
    assert((await page.textContent('#dcList')).includes('증권사 확인'), 'memo shown as plain text');
    await snap(page, '05-daycard.png', true);
    await page.click('#dcList li.tap');
    await page.waitForSelector('#qa:not([hidden])');
    assert.strictEqual(await page.textContent('#qaHead'), '일정 편집');
    world.log.length = 0;
    await page.click('#qaSave'); // nothing changed -> no request
    await page.waitForSelector('#qa', { state: 'hidden' });
    assert.strictEqual(world.log.filter(l => l.method !== 'GET').length, 0, 'unchanged edit sends nothing');
    await page.click('#dcList li.tap');
    await page.fill('#qaMemo', '증권사 확인\n12월분만 메모 수정');
    await snap(page, '06-edit.png', true);
    await page.click('#qaSave');
    await page.waitForSelector('#qa', { state: 'hidden' });
    await page.waitForSelector('#toast:not([hidden]) >> text=수정했어요');
    const w = world.log.filter(l => l.method === 'PATCH');
    assert.strictEqual(w.length, 1); assert.strictEqual(w[0].path, 'calendars/primary/events/rec1_20261215');
    assert.deepStrictEqual(Object.keys(w[0].body), ['description'], 'only the memo is sent');
    assert.strictEqual(w[0].query.sendUpdates, 'none');
    assert.strictEqual(world.events.find(e => e.id === 'rec1_20270115').description, '<b>증권사</b> 확인<br>둘째 줄', 'other instance untouched');
    await page.waitForSelector('#dcList >> text=12월분만 메모 수정');
  });
  await step('long-press quick move +1 day', async () => {
    await page.click('#dcToday').catch(() => {});
    await page.evaluate(() => { document.getElementById('dc').hidden = true; });
    await page.evaluate(() => document.querySelector('.day[data-key="2026-12-04"]').scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    world.log.length = 0;
    await longPress('.ev[data-eid="a1"]');
    await page.waitForSelector('#qm:not([hidden])');
    await page.click('#qmNext');
    await snap(page, '07-quick.png', true);
    await page.click('#qmSave');
    await page.waitForSelector('#qm', { state: 'hidden' });
    await page.waitForSelector('#toast:not([hidden]) >> text=12월 5일로 옮겼어요');
    const w = world.log.find(l => l.method === 'PATCH');
    assert.strictEqual(w.body.start.dateTime, '2026-12-05T10:00:00'); assert.strictEqual(w.body.end.dateTime, '2026-12-05T11:00:00');
    assert.strictEqual(w.body.start.timeZone, 'Asia/Seoul'); assert.strictEqual(w.body.start.date, null);
    await page.waitForSelector('.day[data-key="2026-12-05"] .ev[data-eid="a1"]');
    assert.strictEqual(await page.locator('.day[data-key="2026-12-04"] .ev[data-eid="a1"]').count(), 0);
  });
  await step('quick edit: all-day -> timed and back', async () => {
    await longPress('.ev[data-eid="a2"]');
    await page.waitForSelector('#qm:not([hidden])');
    await page.click('#qmTimeOn', { force: true });
    await page.fill('#qmT1', '14:00');
    await page.click('#qmSave');
    await page.waitForSelector('#qm', { state: 'hidden' });
    await until(() => world.events.find(e => e.id === 'a2').start.dateTime);
    let ev = world.events.find(e => e.id === 'a2');
    assert.strictEqual(ev.start.dateTime, '2026-12-07T14:00:00'); assert(!('date' in ev.start), 'date cleared');
    await page.waitForSelector('.day[data-key="2026-12-07"] .ev[data-eid="a2"]');
    await longPress('.ev[data-eid="a2"]');
    await page.waitForSelector('#qm:not([hidden])');
    await page.click('#qmTimeOn', { force: true });
    await page.click('#qmSave');
    await page.waitForSelector('#qm', { state: 'hidden' });
    await until(() => world.events.find(e => e.id === 'a2').start.date);
    ev = world.events.find(e => e.id === 'a2');
    assert.strictEqual(ev.start.date, '2026-12-07'); assert.strictEqual(ev.end.date, '2026-12-08'); assert(!('dateTime' in ev.start), 'dateTime cleared');
  });
  await step('one-line add: "금 7시 친구 저녁"', async () => {
    await page.evaluate(() => document.querySelector('.day[data-key="2026-12-04"]').scrollIntoView({ block: 'center' }));
    await tapAt('.day[data-key="2026-12-04"]');
    await page.waitForSelector('#dc:not([hidden])');
    await page.click('#dcAdd');
    await page.waitForSelector('#qa:not([hidden])');
    await page.fill('#qk', '금 7시 친구 저녁');
    await page.waitForSelector('#qkHint:not([hidden])');
    await snap(page, '08-oneline.png');
    world.log.length = 0;
    world.slow = 2500;
    await page.click('#qaSave');
    await page.waitForSelector('#qa', { state: 'hidden' });
    await page.waitForSelector('.ev.pend >> text=친구 저녁', { timeout: 1500 }); // shows at once, faded while Google saves
    await snap(page, '08b-saving.png');
    world.slow = 0;
    await page.waitForSelector('#toast:not([hidden]) >> text=추가했어요', { timeout: 8000 });
    const post = world.log.find(l => l.method === 'POST');
    assert.strictEqual(post.body.summary, '친구 저녁');
    assert(/T19:00:00$/.test(post.body.start.dateTime), post.body.start.dateTime);
    assert(!('date' in post.body.start), 'no null date on create');
    await page.waitForSelector('#dcList >> text=친구 저녁').catch(() => {});
    await page.waitForSelector('.ev >> text=친구 저녁');
  });
  await step('range add (multi-day) and delete with two taps', async () => {
    await page.evaluate(() => { document.getElementById('dc').hidden = true; });
    await page.evaluate(() => document.querySelector('.day[data-key="2026-12-21"]').scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(250);
    const a = await page.locator('.day[data-key="2026-12-21"]').boundingBox();
    const b = await page.locator('.day[data-key="2026-12-23"]').boundingBox();
    await touch('touchStart', a.x + 10, a.y + 10); await page.waitForTimeout(550);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: b.x + 10, y: b.y + 10 }] });
    await page.waitForTimeout(100);
    await touch('touchEnd', b.x + 10, b.y + 10);
    await page.waitForSelector('#qa:not([hidden])');
    await page.fill('#qaTitle', '연말 휴가');
    await page.click('#qaSave');
    await page.waitForSelector('#qa', { state: 'hidden' });
    await until(() => world.events.some(e => e.summary === '연말 휴가'));
    const ev = world.events.find(e => e.summary === '연말 휴가');
    assert.deepStrictEqual([ev.start.date, ev.end.date], ['2026-12-21', '2026-12-24']);
    await page.waitForSelector('.bar >> text=연말 휴가');
    await page.waitForTimeout(900); // let the smooth scroll settle
    await longPress('.bar[data-eid="' + ev.id + '"]');
    await page.waitForSelector('#qm:not([hidden])');
    await page.click('#qmDel');
    assert((await page.textContent('#qmDel')).includes('한 번 더'));
    await page.click('#qmDel');
    await page.waitForSelector('#qm', { state: 'hidden' });
    await until(() => !world.events.some(e => e.summary === '연말 휴가'));
    await page.waitForSelector('.bar >> text=연말 휴가', { state: 'detached' });
  });
  await step('busy day shows a short "+2"', async () => {
    await page.evaluate(() => document.querySelector('.day[data-key="2026-12-18"]').scrollIntoView({ block: 'center' }));
    assert.match(await page.textContent('.day[data-key="2026-12-18"] .more'), /^\+\d+$/);
  });
  await step('Google refuses a new event: the sheet comes back with what was typed', async () => {
    await page.evaluate(() => document.querySelector('.day[data-key="2026-12-04"]').scrollIntoView({ block: 'center' }));
    await tapAt('.day[data-key="2026-12-04"]');
    await page.click('#dcAdd');
    await page.fill('#qaTitle', '실패할 일정');
    world.failNext = 1; world.failCode = 400;
    await page.click('#qaSave');
    await page.waitForSelector('#qaErr:not([hidden])', { timeout: 8000 });
    assert((await page.textContent('#qaErr')).includes('거절했어요'), await page.textContent('#qaErr'));
    assert.strictEqual(await page.inputValue('#qaTitle'), '실패할 일정', 'typed text kept');
    assert.strictEqual(await page.locator('.ev >> text=실패할 일정').count(), 0, 'faded copy removed');
    await page.click('#qaCancel');
    world.failCode = 0;
  });
  await step('Google error with unknown outcome: banner, calendar re-checked', async () => {
    await page.click('#dcAdd');
    await page.fill('#qaTitle', '모르는 결과');
    world.failNext = 1;
    await page.click('#qaSave');
    await page.waitForSelector('#msg:not([hidden]) >> text=확실하지 않아요', { timeout: 8000 });
    assert.strictEqual(await page.isHidden('#qa'), true);
    await page.waitForSelector('#dc', { state: 'hidden' }); // the day card steps aside so the message is seen
    await page.waitForSelector('.ev >> text=모르는 결과', { state: 'detached' });
    await snap(page, '08c-unsure.png');
    await page.click('#msg button');
    await page.waitForSelector('#msg', { state: 'hidden' });
    await page.evaluate(() => { document.getElementById('dc').hidden = true; });
  });
  await step('offline restart: app opens from the phone, last events still there', async () => {
    await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 10000 }).catch(() => {});
    await page.reload(); // now controlled by the service worker
    await page.waitForSelector('.ev >> text=치과');
    offline = true;
    await ctx.setOffline(true);
    await page.reload();
    await page.waitForSelector('.ev >> text=치과', { timeout: 8000 });
    await page.waitForTimeout(500);
    await snap(page, '09-offline.png');
    await ctx.setOffline(false); offline = false;
  });
  await step('month picker opens and jumps', async () => {
    await page.click('#ttlBtn');
    await page.waitForSelector('#mp:not([hidden])');
    await snap(page, '10-monthpicker.png', true);
    await page.click('#mpGrid button:nth-child(3)');
    await page.waitForFunction(() => document.getElementById('ttl').textContent === '2026년 3월', null, { timeout: 5000 });
  });
  assert.deepStrictEqual(errors.filter(e => !/Failed to load resource|ERR_INTERNET_DISCONNECTED|net::ERR/.test(e)), [], 'no page errors: ' + errors.join('\n'));
  const savedKey = await page.evaluate(() => JSON.parse(localStorage.getItem('cal.conn')).key);
  await ctx.close();

  // ---------------- Home-screen app (standalone) + notifications ----------------
  const rcv = crypto.createECDH('prime256v1'); rcv.generateKeys();
  const auth = crypto.randomBytes(16);
  const SUB = { endpoint: 'https://web.push.apple.com/QFAKE-' + crypto.randomBytes(4).toString('hex'), expirationTime: null, keys: { p256dh: rcv.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  world.receivers[SUB.endpoint] = true;
  const ctx2 = await browser.newContext(iphone);
  await ctx2.addInitScript(PHONE_LOOK);
  await ctx2.grantPermissions(['notifications'], { origin: 'http://localhost:8765' });
  await routeBackend(ctx2);
  await ctx2.addInitScript(sub => {
    Object.defineProperty(navigator, 'standalone', { get: () => true });
    // headless Chromium reports 'denied' here even after the permission is granted; Safari reports 'granted'
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
    let current = null;
    PushManager.prototype.subscribe = async function (opts) {
      window.__appKey = btoa(String.fromCharCode(...new Uint8Array(opts.applicationServerKey)));
      current = { endpoint: sub.endpoint, toJSON: () => sub, unsubscribe: async () => { current = null; return true; } };
      return current;
    };
    PushManager.prototype.getSubscription = async function () { return current; };
  }, SUB);
  const p2 = await ctx2.newPage();
  const errors2 = [];
  p2.on('pageerror', e => errors2.push(String(e)));
  await p2.goto(BASE);
  await step('home-screen app goes straight to connect; a code with #k= reconnects', async () => {
    await p2.waitForSelector('#suConnect:not([hidden])');
    await p2.fill('#suUrl', URL_OK);
    await p2.click('#suGo');
    await p2.waitForSelector('#suErr:not([hidden])');
    assert((await p2.textContent('#suErr')).includes('이미 다른 기기'), 'claimed URL refused without key');
    await p2.fill('#suUrl', URL_OK + '#k=' + savedKey);
    await p2.click('#suGo');
    await p2.waitForSelector('#setup', { state: 'hidden' });
    await p2.waitForSelector('#st:not([hidden])', { timeout: 5000 }); // first connect offers notifications
    await snap(p2, '11-settings-standalone.png');
  });
  await step('turn on 8 AM notifications; a push to this phone decrypts', async () => {
    await p2.click('#stPush', { force: true });
    await p2.waitForSelector('#toast:not([hidden]) >> text=아침 알림을 켰어요', { timeout: 8000 });
    assert.strictEqual(await p2.isChecked('#stStart'), false, 'only the switch that was tapped');
    const appKey = await p2.evaluate(() => window.__appKey);
    assert.strictEqual(Buffer.from(appKey, 'base64').toString('base64url'), world.g.store.VAPID_PUB, 'subscribed with the server key');
    const subs = JSON.parse(world.g.store.SUBS);
    assert.strictEqual(subs.length, 1); assert.strictEqual(subs[0].origin, '', 'plain-http test origin is not used as the VAPID subject');
    assert.strictEqual(subs[0].morning, true); assert.strictEqual(subs[0].start, false);
    assert(world.g.triggers.some(t => t.fn === 'tick') && world.g.triggers.some(t => t.fn === 'morningPush'), 'daily schedule created');
    assert(!world.g.triggers.some(t => t.fn === 'startTick'), 'no minute check while nobody wants start alerts');
    const key = await p2.evaluate(() => JSON.parse(localStorage.getItem('cal.conn')).key);
    const r = JSON.parse(world.g.ctx.doPost({ postData: { contents: JSON.stringify({ op: 'testPush', key, endpoint: SUB.endpoint }) } }).text);
    assert(r.ok, JSON.stringify(r));
    const last = world.pushes[world.pushes.length - 1];
    const msg = JSON.parse(ece.decrypt(last.body, { version: 'aes128gcm', privateKey: rcv, authSecret: auth }).toString());
    assert(msg.title === '오늘 일정 1개' && msg.body === '15:00 치과', JSON.stringify(msg));
    // (showing the notification itself is covered by tests/sw.test.js; headless Chromium blocks notifications)
  });
  await step('turn on alerts when an event starts', async () => {
    await p2.click('#stStart', { force: true });
    await p2.waitForSelector('#toast:not([hidden]) >> text=일정 시작 알림을 켰어요', { timeout: 8000 });
    const subs = JSON.parse(world.g.store.SUBS);
    assert.strictEqual(subs.length, 1, 'same phone, updated'); assert.strictEqual(subs[0].start, true); assert.strictEqual(subs[0].morning, true);
    assert(world.g.triggers.some(t => t.fn === 'startTick'), 'minute check created');
    assert((await p2.textContent('#stPushHint')).includes('시작될 때'));
    await snap(p2, '12-settings-on.png', true);
  });
  await step('turning both switches off unregisters this phone', async () => {
    await p2.click('#stPush', { force: true });
    await p2.waitForSelector('#toast:not([hidden]) >> text=아침 알림을 껐어요', { timeout: 8000 });
    let subs = JSON.parse(world.g.store.SUBS);
    assert.strictEqual(subs.length, 1); assert.strictEqual(subs[0].morning, false); assert.strictEqual(subs[0].start, true);
    await p2.waitForSelector('#toast', { state: 'hidden', timeout: 5000 });
    await p2.click('#stStart', { force: true });
    await p2.waitForSelector('#toast:not([hidden]) >> text=일정 시작 알림을 껐어요', { timeout: 8000 });
    assert.strictEqual(JSON.parse(world.g.store.SUBS).length, 0);
    assert.strictEqual(world.g.triggers.length, 0);
  });
  await step('?today=1 (from a notification tap) opens today\'s card', async () => {
    await p2.goto(BASE + '?today=1');
    await p2.waitForSelector('#dc:not([hidden])');
    await p2.waitForSelector('#dcList >> text=치과');
    await snap(p2, '13-today-card.png');
  });
  assert.deepStrictEqual(errors2, [], 'no page errors (standalone)');
  await browser.close();
  server.close();
  console.log(failures ? `\n${failures} step(s) FAILED` : '\nall e2e steps passed', '| backend calls:', calls);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
