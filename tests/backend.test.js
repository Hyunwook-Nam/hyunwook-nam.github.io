// Run: NODE_PATH=<dir with http_ece> node tests/backend.test.js
const assert = require('assert');
const crypto = require('crypto');
const ece = require('http_ece');
const { makeGas } = require('./gas-harness');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('ok  -', name); }
  catch (e) { console.log('FAIL -', name); console.log(e && e.stack || e); process.exitCode = 1; }
}
const b64u = b => Buffer.from(b).toString('base64url');
const unb64u = s => Buffer.from(s, 'base64url');

// --- receiver (a fake phone) -------------------------------------------------
function makeReceiver() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, auth, sub: { endpoint: 'https://web.push.apple.com/QFAKE' + crypto.randomBytes(6).toString('hex'), keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) } } };
}
function decryptPush(rcv, body) {
  return ece.decrypt(body, { version: 'aes128gcm', privateKey: rcv.ecdh, authSecret: rcv.auth }).toString('utf8');
}
function verifyVapid(header, aud, pubB64, nowMs) {
  const nowS = (nowMs || Date.now()) / 1000;
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(header);
  assert(m, 'auth header format: ' + header);
  assert.strictEqual(m[2], pubB64);
  const [h, c, s] = m[1].split('.');
  const head = JSON.parse(unb64u(h)), claims = JSON.parse(unb64u(c));
  assert.deepStrictEqual(head, { typ: 'JWT', alg: 'ES256' });
  assert.strictEqual(claims.aud, aud);
  assert(claims.exp > nowS && claims.exp < nowS + 86400, 'exp within a day');
  assert(/^(https:|mailto:)/.test(claims.sub), 'sub is url or mailto');
  const pub = unb64u(pubB64);
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: 'jwk' });
  assert(crypto.verify('sha256', Buffer.from(h + '.' + c), { key, dsaEncoding: 'ieee-p1363' }, unb64u(s)), 'JWT signature valid');
  return claims;
}

// --- crypto primitives -------------------------------------------------------
const { ctx } = makeGas();
test('self test passes', () => assert.strictEqual(ctx.selfTest_(), true));

test('sha256 / hmac match node', () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000]) {
    const m = crypto.randomBytes(n), k = crypto.randomBytes(n % 3 ? 32 : 80);
    assert.strictEqual(Buffer.from(ctx.sha256_(new Uint8Array(m))).toString('hex'), crypto.createHash('sha256').update(m).digest('hex'));
    assert.strictEqual(Buffer.from(ctx.hmac_(new Uint8Array(k), new Uint8Array(m))).toString('hex'), crypto.createHmac('sha256', k).update(m).digest('hex'));
  }
});

test('base64url round trip', () => {
  for (let n = 0; n < 40; n++) {
    const b = crypto.randomBytes(n);
    assert.strictEqual(ctx.b64u_(new Uint8Array(b)), b64u(b));
    assert.strictEqual(Buffer.from(ctx.b64uDec_(b64u(b))).toString('hex'), b.toString('hex'));
  }
});

test('utf8 matches node', () => {
  const s = '오늘 일정 3개 · 09:00 팀 보고 😀 é';
  assert.strictEqual(Buffer.from(ctx.utf8_(s)).toString('utf8'), s);
});

test('ECDH matches node (20 random pairs)', () => {
  for (let i = 0; i < 20; i++) {
    const kp = ctx.ecKeyPair_();
    const other = crypto.createECDH('prime256v1'); other.generateKeys();
    const mine = Buffer.from(ctx.ecdh_(kp.priv, new Uint8Array(other.getPublicKey()))).toString('hex');
    const theirs = other.computeSecret(Buffer.from(kp.pub)).toString('hex');
    assert.strictEqual(mine, theirs);
    // our public key must be what node derives from our private key
    const chk = crypto.createECDH('prime256v1'); chk.setPrivateKey(Buffer.from(kp.priv));
    assert.strictEqual(chk.getPublicKey('hex'), Buffer.from(kp.pub).toString('hex'));
  }
});

test('ECDSA signatures verify with node (20 messages)', () => {
  for (let i = 0; i < 20; i++) {
    const kp = ctx.ecKeyPair_();
    const msg = crypto.randomBytes(1 + i * 7);
    const sig = Buffer.from(ctx.ecdsaSign_(new Uint8Array(msg), kp.priv));
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(Buffer.from(kp.pub).subarray(1, 33)), y: b64u(Buffer.from(kp.pub).subarray(33)) }, format: 'jwk' });
    assert(crypto.verify('sha256', msg, { key, dsaEncoding: 'ieee-p1363' }, sig));
  }
});

test('bad public points are rejected', () => {
  const bad = new Uint8Array(65); bad[0] = 4; bad[1] = 1;
  assert.throws(() => ctx.decodePoint_(bad));
});

test('AES-128-GCM matches node for lengths 0..80', () => {
  for (let n = 0; n <= 80; n++) {
    const key = crypto.randomBytes(16), iv = crypto.randomBytes(12), pt = crypto.randomBytes(n);
    const c = crypto.createCipheriv('aes-128-gcm', key, iv);
    const expect = Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]).toString('hex');
    assert.strictEqual(Buffer.from(ctx.aesGcmEncrypt_(new Uint8Array(key), new Uint8Array(iv), new Uint8Array(pt))).toString('hex'), expect);
  }
});

test('web push payload decrypts with the reference library (http_ece)', () => {
  for (const text of ['{}', JSON.stringify({ title: '오늘 일정 2개', body: '09:00 팀 보고\n친구 생일'.repeat(20) })]) {
    const r = makeReceiver();
    const body = ctx.encryptPayload_(ctx.utf8_(text), new Uint8Array(unb64u(r.sub.keys.p256dh)), new Uint8Array(r.auth));
    assert.strictEqual(decryptPush(r, Buffer.from(body)), text);
  }
});

// --- web app flows -----------------------------------------------------------
function fakeWorld(events, opts = {}) {
  const pushed = [];
  const receivers = {};
  let pushStatus = opts.pushStatus || 201;
  const calls = [];
  const g = makeGas({
    now: opts.now,
    fetch(req) {
      if (req.url.startsWith('https://www.googleapis.com/calendar/v3/')) {
        calls.push(req);
        assert.strictEqual(req.headers.Authorization, 'Bearer TEST_TOKEN');
        const u = new URL(req.url);
        if (u.pathname === '/calendar/v3/calendars/primary') return { code: 200, text: JSON.stringify({ summary: 'me@example.com', timeZone: 'Asia/Seoul' }) };
        if (u.pathname === '/calendar/v3/calendars/primary/events' && req.method === 'GET') return { code: 200, text: JSON.stringify({ items: events() }) };
        if (req.method === 'PATCH') return { code: 200, text: JSON.stringify({ id: 'x', echo: JSON.parse(req.body.toString()) }) };
        if (req.method === 'DELETE') return { code: 204, text: '' };
        return { code: 404, text: '{"error":{"code":404}}' };
      }
      const rcv = receivers[req.url];
      if (rcv) {
        const aud = new URL(req.url).origin;
        const claims = verifyVapid(req.headers.Authorization, aud, g.store.VAPID_PUB, opts.now && opts.now());
        assert.strictEqual(req.headers['Content-Encoding'], 'aes128gcm');
        assert(+req.headers.TTL > 0);
        assert(req.body.length < 4096, 'under 4KB');
        pushed.push({ url: req.url, claims, msg: JSON.parse(decryptPush(rcv, req.body)) });
        return { code: typeof pushStatus === 'function' ? pushStatus(req) : pushStatus, text: '' };
      }
      return { code: 404, text: 'unknown host' };
    }
  });
  g.pushed = pushed; g.calls = calls;
  g.addReceiver = () => { const r = makeReceiver(); receivers[r.sub.endpoint] = r; return r; };
  g.setPushStatus = s => { pushStatus = s; };
  return g;
}

test('hello claims once; others are refused; grace window returns same key', () => {
  const g = fakeWorld(() => []);
  const a = g.ctx.post({ op: 'hello' });
  assert(a.ok && a.key && a.vapidPublicKey, JSON.stringify(a));
  assert.strictEqual(a.calendar, 'me@example.com');
  assert.strictEqual(unb64u(a.vapidPublicKey).length, 65);
  const again = g.ctx.post({ op: 'hello' });
  assert.strictEqual(again.key, a.key, 'unused key can be fetched again within 10 minutes');
  assert(g.ctx.post({ op: 'status', key: a.key }).ok);
  const third = g.ctx.post({ op: 'hello' });
  assert.strictEqual(third.ok, false); assert.strictEqual(third.error, 'claimed');
  const withKey = g.ctx.post({ op: 'hello', key: a.key });
  assert(withKey.ok && !withKey.key);
  assert.strictEqual(g.ctx.post({ op: 'cal', key: 'wrong', requests: [] }).error, 'unauthorized');
});

test('calendar relay: allowed paths go through, odd paths are refused', () => {
  const g = fakeWorld(() => [{ id: 'a', summary: 'x', start: { date: '2026-12-02' }, end: { date: '2026-12-03' } }]);
  const key = g.ctx.post({ op: 'hello' }).key;
  const r = g.ctx.post({ op: 'cal', key, requests: [
    { method: 'GET', path: 'calendars/primary/events', query: { timeMin: '2026-12-01T00:00:00+09:00', singleEvents: true } },
    { method: 'PATCH', path: 'calendars/primary/events/abc_20261215', query: { sendUpdates: 'none' }, body: { summary: '새 제목', start: { date: null } } },
    { method: 'DELETE', path: 'calendars/primary/events/abc' }
  ] });
  assert(r.ok, JSON.stringify(r));
  assert.strictEqual(r.results[0].status, 200);
  assert.strictEqual(r.results[0].body.items[0].id, 'a');
  assert.strictEqual(r.results[1].body.echo.summary, '새 제목');
  assert.strictEqual(r.results[1].body.echo.start.date, null);
  assert.strictEqual(r.results[2].status, 204);
  assert(g.calls[1].url.includes('timeMin=2026-12-01T00%3A00%3A00%2B09%3A00'));
  for (const bad of ['../../oauth2', 'calendars/primary/events?x=1', 'https://evil.com', 'calendars/a/b/c/d/e']) {
    const x = g.ctx.post({ op: 'cal', key, requests: [{ method: 'GET', path: bad }] });
    assert.strictEqual(x.ok, false, bad);
  }
  const hol = g.ctx.post({ op: 'cal', key, requests: [{ path: 'calendars/' + encodeURIComponent('ko.south_korea#holiday@group.v.calendar.google.com') + '/events' }] });
  assert(hol.ok);
});

// 2026-12-03 07:30 KST
const T0 = Date.UTC(2026, 11, 2, 22, 30);
test('subscribe plans the next 8:00 KST and an hourly backup', () => {
  let t = T0;
  const g = fakeWorld(() => [], { now: () => t });
  const key = g.ctx.post({ op: 'hello' }).key;
  const r = g.addReceiver();
  const s = g.ctx.post({ op: 'subscribe', key, subscription: r.sub, origin: 'https://someone.github.io' });
  assert(s.ok, JSON.stringify(s));
  const at = g.triggers.filter(x => x.fn === 'morningPush');
  assert.strictEqual(at.length, 1);
  assert.strictEqual(at[0].at.toISOString(), '2026-12-02T23:00:00.000Z');
  assert.strictEqual(g.triggers.filter(x => x.fn === 'tick').length, 1);
  // tick before 8:00 keeps the plan
  t = Date.UTC(2026, 11, 2, 22, 59, 30);
  g.ctx.tick();
  assert.strictEqual(g.triggers.filter(x => x.fn === 'morningPush')[0].at.toISOString(), '2026-12-02T23:00:00.000Z');
  // subscribing again with the same endpoint does not duplicate
  g.ctx.post({ op: 'subscribe', key, subscription: r.sub, origin: 'https://someone.github.io' });
  assert.strictEqual(JSON.parse(g.store.SUBS).length, 1);
  assert.strictEqual(g.ctx.post({ op: 'subscribe', key, subscription: { endpoint: 'x', keys: {} } }).ok, false);
});

const EV = [
  { id: 't1', status: 'confirmed', summary: '팀 보고', start: { dateTime: '2026-12-03T09:00:00+09:00' }, end: { dateTime: '2026-12-03T09:30:00+09:00' } },
  { id: 'a1', status: 'confirmed', summary: '친구 생일', start: { date: '2026-12-03' }, end: { date: '2026-12-04' } },
  { id: 'm1', status: 'confirmed', summary: '제주 여행', start: { date: '2026-12-02' }, end: { date: '2026-12-05' } },
  { id: 'y1', status: 'confirmed', summary: '어제 끝난 일정', start: { date: '2026-12-02' }, end: { date: '2026-12-03' } },
  { id: 'c1', status: 'cancelled', summary: '취소됨', start: { date: '2026-12-03' }, end: { date: '2026-12-04' } },
  { id: 'd1', status: 'confirmed', summary: '거절한 회의', start: { dateTime: '2026-12-03T14:00:00+09:00' }, end: { dateTime: '2026-12-03T15:00:00+09:00' }, attendees: [{ self: true, responseStatus: 'declined' }] },
  { id: 't2', status: 'confirmed', summary: '저녁 약속', start: { dateTime: '2026-12-03T19:00:00+09:00' }, end: { dateTime: '2026-12-03T21:00:00+09:00' } }
];

test('8:00 push lists only today, in day-card order, and only once', () => {
  let t = Date.UTC(2026, 11, 2, 23, 0, 20); // 08:00:20 KST
  const g = fakeWorld(() => EV, { now: () => t });
  const key = g.ctx.post({ op: 'hello' }).key;
  const r = g.addReceiver();
  g.ctx.post({ op: 'subscribe', key, subscription: r.sub, origin: 'https://someone.github.io' });
  g.ctx.morningPush();
  assert.strictEqual(g.pushed.length, 1);
  const m = g.pushed[0].msg;
  assert.strictEqual(m.title, '오늘 일정 4개');
  assert.strictEqual(m.body, '제주 여행 (12/2~12/4)\n친구 생일\n09:00 팀 보고\n19:00 저녁 약속');
  assert.strictEqual(g.pushed[0].claims.sub, 'https://someone.github.io');
  // the next plan is tomorrow 8:00
  assert.strictEqual(g.triggers.filter(x => x.fn === 'morningPush')[0].at.toISOString(), '2026-12-03T23:00:00.000Z');
  // the hourly backup in the same morning does not send again
  t = Date.UTC(2026, 11, 2, 23, 40);
  g.ctx.tick();
  assert.strictEqual(g.pushed.length, 1);
  const st = g.ctx.post({ op: 'status', key });
  assert.strictEqual(st.lastSentDate, '2026-12-03');
});

test('hourly backup sends if the 8:00 run was missed', () => {
  let t = Date.UTC(2026, 11, 2, 23, 47); // 08:47 KST, morningPush never fired
  const g = fakeWorld(() => EV, { now: () => t });
  const key = g.ctx.post({ op: 'hello' }).key;
  g.ctx.post({ op: 'subscribe', key, subscription: g.addReceiver().sub });
  g.ctx.tick();
  assert.strictEqual(g.pushed.length, 1);
  assert(/^mailto:/.test(g.pushed[0].claims.sub), 'falls back to mailto sub when no origin');
});

test('no events means no push', () => {
  const t = Date.UTC(2026, 11, 2, 23, 0, 5);
  const g = fakeWorld(() => EV.filter(e => e.id === 'y1' || e.id === 'c1'), { now: () => t });
  const key = g.ctx.post({ op: 'hello' }).key;
  g.ctx.post({ op: 'subscribe', key, subscription: g.addReceiver().sub });
  g.ctx.morningPush();
  assert.strictEqual(g.pushed.length, 0);
  assert.strictEqual(JSON.parse(g.store.LAST_PUSH).skipped, 'no_events');
});

test('expired subscriptions (410) are removed; test push reports status', () => {
  const t = Date.UTC(2026, 11, 3, 3, 0);
  const g = fakeWorld(() => EV, { now: () => t });
  const key = g.ctx.post({ op: 'hello' }).key;
  const r = g.addReceiver();
  g.ctx.post({ op: 'subscribe', key, subscription: r.sub });
  const ok = g.ctx.post({ op: 'testPush', key, endpoint: r.sub.endpoint });
  assert(ok.ok && ok.results[0].status === 201, JSON.stringify(ok));
  assert.strictEqual(g.pushed[0].msg.tag, 'test');
  g.setPushStatus(410);
  const gone = g.ctx.post({ op: 'testPush', key });
  assert.strictEqual(gone.ok, false);
  assert.strictEqual(JSON.parse(g.store.SUBS).length, 0);
});

test('JWT is reused within the hour (Apple asks not to refresh too often)', () => {
  const t = Date.UTC(2026, 11, 3, 3, 0);
  const g = fakeWorld(() => [], { now: () => t });
  const key = g.ctx.post({ op: 'hello' }).key;
  const r = g.addReceiver();
  g.ctx.post({ op: 'subscribe', key, subscription: r.sub });
  g.ctx.post({ op: 'testPush', key });
  g.ctx.post({ op: 'testPush', key });
  const auths = g.fetchLog.filter(x => x.url === r.sub.endpoint).map(x => x.headers.Authorization);
  assert.strictEqual(auths.length, 2);
  assert.strictEqual(auths[0], auths[1]);
  assert.strictEqual(g.pushed[0].msg.title, '알림이 잘 와요');
});

test('unsubscribe of the last device removes the triggers', () => {
  const g = fakeWorld(() => []);
  const key = g.ctx.post({ op: 'hello' }).key;
  const r = g.addReceiver();
  g.ctx.post({ op: 'subscribe', key, subscription: r.sub });
  assert(g.triggers.length >= 2);
  g.ctx.post({ op: 'unsubscribe', key, subscription: { endpoint: r.sub.endpoint } });
  assert.strictEqual(g.triggers.length, 0);
});

test('resetConnection lets a new phone claim again', () => {
  const g = fakeWorld(() => []);
  const k1 = g.ctx.post({ op: 'hello' }).key;
  g.ctx.post({ op: 'status', key: k1 });
  assert.strictEqual(g.ctx.post({ op: 'hello' }).error, 'claimed');
  g.ctx.resetConnection();
  const k2 = g.ctx.post({ op: 'hello' }).key;
  assert(k2 && k2 !== k1);
});

test('checkSetup logs a readable report', () => {
  const g = fakeWorld(() => []);
  g.ctx.checkSetup();
  assert(g.logs.some(l => l.includes('암호 기능: 정상')), g.logs.join('\n'));
  assert(g.logs.some(l => l.includes('구글 캘린더: 정상')), g.logs.join('\n'));
});

test('start alerts: one push when a timed event starts; not for all-day, declined, or opted-out phones', () => {
  let t = Date.UTC(2026, 11, 3, 10, 20); // 19:20 KST
  const SE = [
    { id: 'laser', status: 'confirmed', summary: '레이저제모', location: '강남역', start: { dateTime: '2026-12-03T19:30:00+09:00' }, end: { dateTime: '2026-12-03T20:30:00+09:00' } },
    { id: 'allday', status: 'confirmed', summary: '종일 일정', start: { date: '2026-12-03' }, end: { date: '2026-12-04' } },
    { id: 'no', status: 'confirmed', summary: '거절한 회의', attendees: [{ self: true, responseStatus: 'declined' }], start: { dateTime: '2026-12-03T19:30:00+09:00' }, end: { dateTime: '2026-12-03T20:00:00+09:00' } },
    { id: 'dinner', status: 'confirmed', summary: '저녁', start: { dateTime: '2026-12-03T20:00:00+09:00' }, end: { dateTime: '2026-12-03T21:00:00+09:00' } }
  ];
  const g = fakeWorld(() => SE, { now: () => t });
  const key = g.ctx.post({ op: 'hello' }).key;
  const a = g.addReceiver(), b = g.addReceiver();
  const sa = g.ctx.post({ op: 'subscribe', key, subscription: a.sub, origin: 'https://someone.github.io', prefs: { morning: true, start: true } });
  assert.strictEqual(sa.version, 2);
  g.ctx.post({ op: 'subscribe', key, subscription: b.sub, origin: 'https://someone.github.io', prefs: { morning: true, start: false } });
  const mins = g.triggers.filter(x => x.fn === 'startTick');
  assert.strictEqual(mins.length, 1); assert.strictEqual(mins[0].kind, 'minutes'); assert.strictEqual(mins[0].n, 1);
  g.ctx.startTick();
  assert.strictEqual(g.pushed.length, 0, 'nothing before 19:30');
  t = Date.UTC(2026, 11, 3, 10, 30, 10); // 19:30:10
  g.ctx.startTick();
  assert.strictEqual(g.pushed.length, 1, JSON.stringify(g.pushed.map(x => x.msg)));
  assert.strictEqual(g.pushed[0].url, a.sub.endpoint, 'only the phone that wants start alerts');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(g.pushed[0].msg)), { title: '레이저제모', body: '19:30 시작 · 강남역', tag: 'start-laser@' + Date.parse('2026-12-03T19:30:00+09:00'), url: './?today=1' });
  t += 60000; g.ctx.startTick();
  assert.strictEqual(g.pushed.length, 1, 'no repeat');
  // a missed minute is caught up, but not after 10 minutes
  t = Date.UTC(2026, 11, 3, 11, 3); g.ctx.startTick(); // 20:03
  assert.strictEqual(g.pushed.length, 2); assert.strictEqual(g.pushed[1].msg.title, '저녁');
  // the morning push still goes to both phones
  t = Date.UTC(2026, 11, 3, 23, 0, 20); g.ctx.morningPush();
  assert.strictEqual(g.pushed.filter(x => x.msg.title.startsWith('오늘 일정')).length, 0, 'no events on 12/4 in this list -> no push');
  // nobody wants start alerts -> the minute trigger goes away
  g.ctx.post({ op: 'subscribe', key, subscription: a.sub, origin: 'https://someone.github.io', prefs: { morning: true, start: false } });
  assert.strictEqual(g.triggers.filter(x => x.fn === 'startTick').length, 0);
});

test('a change saved from the app makes start alerts re-read the calendar', () => {
  let t = Date.UTC(2026, 11, 3, 10, 0);
  let SE = [];
  const g = fakeWorld(() => SE, { now: () => t });
  const key = g.ctx.post({ op: 'hello' }).key;
  const a = g.addReceiver();
  g.ctx.post({ op: 'subscribe', key, subscription: a.sub, origin: 'https://someone.github.io' }); // old app: no prefs -> both on
  g.ctx.startTick();
  SE = [{ id: 'new', status: 'confirmed', summary: '새 약속', start: { dateTime: '2026-12-03T19:02:00+09:00' }, end: { dateTime: '2026-12-03T20:00:00+09:00' } }];
  g.ctx.post({ op: 'cal', key, requests: [{ method: 'PATCH', path: 'calendars/primary/events/new', body: { summary: '새 약속' } }] });
  t = Date.UTC(2026, 11, 3, 10, 2, 5); g.ctx.startTick();
  assert.strictEqual(g.pushed.length, 1);
  assert.strictEqual(g.pushed[0].msg.title, '새 약속');
});

test('checkSetup says how to fix a switched-off Calendar API', () => {
  const g = makeGas({ fetch: req => req.url.includes('/calendars/primary')
    ? { code: 403, text: JSON.stringify({ error: { code: 403, message: 'Google Calendar API has not been used in project 123 before or it is disabled.', status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }) }
    : { code: 404, text: '' } });
  g.ctx.checkSetup();
  const line = g.logs.find(l => l.startsWith('구글 캘린더'));
  assert(line.includes('calendar_api_off') && line.includes('Google Calendar API를 추가'), line);
  const h = g.ctx.post({ op: 'hello', device: 'test' });
  assert.strictEqual(h.calendarError, 'calendar_api_off');
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
