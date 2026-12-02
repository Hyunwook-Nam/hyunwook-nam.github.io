// Unit test for the service worker's push + tap handlers (run: node tests/sw.test.js)
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const listeners = {}, shown = [], opened = [], posted = [];
let clientsList = [];
const self = {
  location: { origin: 'https://me.github.io' },
  registration: { scope: 'https://me.github.io/', showNotification: async (t, o) => { shown.push({ t, o }); } },
  clients: { matchAll: async () => clientsList, openWindow: async u => { opened.push(u); }, claim: async () => {} },
  addEventListener: (n, f) => { listeners[n] = f; },
  skipWaiting: async () => {}
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8'), { self, caches: {}, fetch: () => {}, URL, Response: {}, Promise, setTimeout });
async function fire(name, ev) { let p; ev.waitUntil = x => { p = x; }; listeners[name](ev); await p; }
(async () => {
  const msg = { title: '오늘 일정 2개', body: '09:00 팀 보고\n친구 생일', tag: 'today-2026-12-03', url: './?today=1' };
  await fire('push', { data: { json: () => msg, text: () => JSON.stringify(msg) } });
  assert.strictEqual(shown[0].t, '오늘 일정 2개');
  assert.strictEqual(shown[0].o.body, '09:00 팀 보고\n친구 생일');
  assert.strictEqual(shown[0].o.tag, 'today-2026-12-03');
  await fire('push', { data: null });
  assert.strictEqual(shown[1].t, '오늘 일정', 'a push without data still shows something (Safari requires it)');
  // tap with the app closed -> opens today's card
  await fire('notificationclick', { notification: { close() {}, data: { url: './?today=1' } } });
  assert.strictEqual(opened[0], 'https://me.github.io/?today=1');
  // tap with the app open -> focus it and ask it to open today's card
  clientsList = [{ url: 'https://me.github.io/', focus: async () => {}, postMessage: m => posted.push(m) }];
  await fire('notificationclick', { notification: { close() {}, data: { url: './?today=1' } } });
  assert.strictEqual(JSON.stringify(posted), '[{"type":"open-today"}]');
  assert.strictEqual(opened.length, 1);
  console.log('sw tests passed');
})().catch(e => { console.error(e); process.exit(1); });
