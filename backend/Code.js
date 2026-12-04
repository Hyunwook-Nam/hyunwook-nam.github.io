/**
 * 캘린더 앱 연결 프로그램 (Google Apps Script)
 *
 * 하는 일
 *  1) 아이폰 캘린더 앱이 내 구글 캘린더를 읽고 쓸 수 있게 이어 줍니다.
 *  2) 매일 아침 8시(한국 시간)에 그날 일정이 있으면 아이폰으로 알림을 보냅니다.
 *  3) 시간이 정해진 일정은 시작 시각에 알림을 보냅니다 (1분마다 확인).
 *
 * 설치: 이 파일 전체를 Apps Script 편집기의 Code.gs에 붙여넣고
 *       배포 → 새 배포 → 웹 앱 (실행: 나, 액세스: 모든 사용자)로 배포하세요.
 *
 * 비밀 값(연결 열쇠, 알림 열쇠)은 코드에 없습니다. 처음 연결할 때 자동으로 만들어져
 * 이 프로젝트의 '스크립트 속성'에만 저장됩니다.
 *
 * 편집기에서 직접 실행할 수 있는 함수
 *  - checkSetup       : 설치가 잘 됐는지 확인 (실행 로그에 결과가 나옵니다)
 *  - sendTestNow      : 지금 바로 오늘 일정 알림을 보내 봅니다
 *  - resetConnection  : 연결을 초기화합니다 (휴대폰 앱에서 다시 연결해야 합니다)
 */

var TZ = 'Asia/Seoul';      // 알림 기준 시간대
var PUSH_HOUR = 8;          // 매일 알림 시각 (시)
var BACKEND_VERSION = 2;
var START_LATE_MIN = 10;     // 일정 시작 알림: 늦어도 이 시간(분) 안이면 보냄
var CAL_BASE = 'https://www.googleapis.com/calendar/v3/';

/* ============================== 웹 앱 입구 ============================== */

function doGet() {
  return json_({ ok: true, app: 'calendar-backend', version: BACKEND_VERSION });
}

function doPost(e) {
  var res;
  try {
    var body = (e && e.postData && e.postData.contents) || '{}';
    res = route_(JSON.parse(body));
  } catch (err) {
    res = { ok: false, error: 'server', message: String((err && err.message) || err) };
  }
  return json_(res);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function props_() { return PropertiesService.getScriptProperties(); }

function route_(req) {
  var props = props_();
  var op = String(req.op || '');
  if (op === 'hello') return hello_(req, props);
  var key = props.getProperty('API_KEY');
  if (!key || !safeEq_(String(req.key || ''), key)) return { ok: false, error: 'unauthorized' };
  if (!props.getProperty('KEY_USED')) props.setProperty('KEY_USED', '1');
  switch (op) {
    case 'cal': return { ok: true, results: cal_(req.requests) };
    case 'subscribe': return subscribe_(req, props);
    case 'unsubscribe': return unsubscribe_(req, props);
    case 'testPush': return testPush_(req, props);
    case 'status': return status_(props);
  }
  return { ok: false, error: 'bad_op' };
}

function safeEq_(a, b) {
  if (a.length !== b.length) return false;
  var d = 0;
  for (var i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/* 처음 연결: 연결 열쇠를 만들어 한 번만 돌려줍니다. */
function hello_(req, props) {
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  var fresh = false, key;
  try {
    key = props.getProperty('API_KEY');
    if (!key) {
      key = b64u_(randomBytes_(32));
      props.setProperty('API_KEY', key);
      props.setProperty('KEY_AT', String(Date.now()));
      props.deleteProperty('KEY_USED');
      fresh = true;
    } else if (!safeEq_(String(req.key || ''), key)) {
      // 연결 직후 응답을 못 받은 경우를 위해, 아직 한 번도 쓰이지 않은 열쇠는 10분 동안 다시 받을 수 있게 합니다.
      var at = Number(props.getProperty('KEY_AT') || 0);
      if (props.getProperty('KEY_USED') || Date.now() - at > 10 * 60 * 1000) return { ok: false, error: 'claimed' };
      fresh = true;
    }
    ensureVapid_(props);
  } finally {
    lock.releaseLock();
  }
  var info = calendarInfo_();
  return {
    ok: true,
    key: fresh ? key : undefined,
    version: BACKEND_VERSION,
    vapidPublicKey: props.getProperty('VAPID_PUB'),
    calendar: info.summary || '',
    calendarTimeZone: info.timeZone || '',
    calendarError: info.error || undefined,
    pushHour: PUSH_HOUR
  };
}

function calendarInfo_() {
  try {
    var r = UrlFetchApp.fetch(CAL_BASE + 'calendars/primary', {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true
    });
    var code = r.getResponseCode();
    if (code !== 200) return { error: calendarProblem_(code, r.getContentText()) };
    var j = JSON.parse(r.getContentText());
    return { summary: j.summary, timeZone: j.timeZone };
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
}

// 구글이 돌려준 오류를 사람이 고칠 수 있는 이유로 바꿉니다.
function calendarProblem_(code, text) {
  var t = String(text || '');
  if (code === 403 && /SERVICE_DISABLED|accessNotConfigured|has not been used|is disabled/i.test(t)) return 'calendar_api_off';
  if ((code === 401 || code === 403) && /insufficient|SCOPE/i.test(t)) return 'calendar_scope';
  return 'calendar_' + code;
}

/* ============================== 캘린더 중계 ============================== */

var PATH_RE_ = /^(calendars\/[A-Za-z0-9%._\-@]+(\/events(\/[A-Za-z0-9_\-]+(\/instances)?)?)?|users\/me\/calendarList(\/[A-Za-z0-9%._\-@]+)?|colors)$/;

function cal_(requests) {
  if (!Array.isArray(requests) || !requests.length || requests.length > 24) throw new Error('bad requests');
  var token = ScriptApp.getOAuthToken();
  var list = requests.map(function (r) {
    var method = String(r.method || 'GET').toUpperCase();
    if (['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].indexOf(method) < 0) throw new Error('bad method');
    var path = String(r.path || '');
    if (!PATH_RE_.test(path)) throw new Error('bad path');
    var q = query_(r.query);
    var o = {
      url: CAL_BASE + path + (q ? '?' + q : ''),
      method: method.toLowerCase(),
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    };
    if (r.body != null && method !== 'GET' && method !== 'DELETE') {
      o.contentType = 'application/json; charset=utf-8';
      o.payload = JSON.stringify(r.body);
    }
    return o;
  });
  var resps = UrlFetchApp.fetchAll(list);
  if (list.some(function (o) { return o.method !== 'get'; })) props_().setProperty('START_DIRTY', '1'); // 일정이 바뀌었으니 시작 알림 목록을 새로 읽기
  return resps.map(function (resp) {
    var code = resp.getResponseCode(), text = resp.getContentText(), body = null;
    if (text) { try { body = JSON.parse(text); } catch (x) { body = { raw: text.slice(0, 300) }; } }
    return { status: code, body: body };
  });
}

function query_(q) {
  if (!q) return '';
  var out = [];
  Object.keys(q).forEach(function (k) {
    var v = q[k];
    if (v === undefined || v === null || v === '') return;
    (Array.isArray(v) ? v : [v]).forEach(function (x) { out.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(x))); });
  });
  return out.join('&');
}

/* ============================== 알림 구독 ============================== */

function getSubs_(props) {
  try { return JSON.parse(props.getProperty('SUBS') || '[]'); } catch (x) { return []; }
}
function setSubs_(props, subs) { props.setProperty('SUBS', JSON.stringify(subs)); }

function subscribe_(req, props) {
  var s = req.subscription || {}, k = s.keys || {};
  if (!/^https:\/\/[^\/]+\//.test(String(s.endpoint || ''))) return { ok: false, error: 'bad_subscription' };
  var p = b64uDec_(String(k.p256dh || '')), a = b64uDec_(String(k.auth || ''));
  if (p.length !== 65 || p[0] !== 4 || a.length < 16) return { ok: false, error: 'bad_subscription' };
  var origin = String(req.origin || '');
  if (!/^https:\/\/[^\s]+$/.test(origin)) origin = '';
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  var subs;
  try {
    subs = getSubs_(props).filter(function (x) { return x.endpoint !== s.endpoint; });
    var prefs = req.prefs || {};
    subs.push({ endpoint: s.endpoint, p256dh: k.p256dh, auth: k.auth, origin: origin, device: String(req.device || '').slice(0, 40), at: new Date().toISOString(),
      morning: prefs.morning !== false, start: prefs.start !== false });
    while (subs.length > 5) subs.shift();
    setSubs_(props, subs);
  } finally {
    lock.releaseLock();
  }
  ensureTriggers_();
  return { ok: true, count: subs.length, next: props.getProperty('PLANNED_AT') || '', version: BACKEND_VERSION };
}

function unsubscribe_(req, props) {
  var ep = String((req.subscription && req.subscription.endpoint) || req.endpoint || '');
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  var subs;
  try {
    subs = getSubs_(props).filter(function (x) { return x.endpoint !== ep; });
    setSubs_(props, subs);
  } finally {
    lock.releaseLock();
  }
  if (!subs.length) removeTriggers_();
  else ensureStartTrigger_(subs);
  return { ok: true, count: subs.length };
}

function status_(props) {
  var last = null;
  try { last = JSON.parse(props.getProperty('LAST_PUSH') || 'null'); } catch (x) {}
  return {
    ok: true,
    version: BACKEND_VERSION,
    subs: getSubs_(props).map(function (x) { return { host: x.endpoint.split('/')[2], device: x.device, at: x.at, morning: x.morning !== false, start: x.start !== false }; }),
    next: props.getProperty('PLANNED_AT') || '',
    lastSentDate: props.getProperty('LAST_SENT_DATE') || '',
    lastPush: last,
    triggers: ScriptApp.getProjectTriggers().map(function (t) { return t.getHandlerFunction(); })
  };
}

/* ============================== 아침 알림 일정 ============================== */

/* 매시간 실행: 8시 알림이 늦거나 빠졌으면 대신 보내고, 다음 8시 예약을 확인합니다. */
function tick() {
  var props = props_();
  var subs = getSubs_(props);
  if (!subs.length) return;
  ensureStartTrigger_(subs);
  var h = Number(Utilities.formatDate(new Date(), TZ, 'H'));
  if (h >= PUSH_HOUR && h < PUSH_HOUR + 3) {
    try { sendMorning_(props, false); } catch (err) { console.warn('tick send failed: ' + err); }
  }
  planNext_(props, false);
}

/* 매일 8시 정각에 맞춰 예약되는 실행 */
function morningPush() {
  var props = props_();
  try { sendMorning_(props, false); } finally { planNext_(props, true); }
}

function ensureTriggers_() {
  var props = props_();
  var has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'tick'; });
  if (!has) ScriptApp.newTrigger('tick').timeBased().everyHours(1).create();
  planNext_(props, true);
  ensureStartTrigger_(getSubs_(props));
}

/* 일정 시작 알림을 받는 기기가 있으면 1분마다 도는 실행을 두고, 없으면 지웁니다. */
function ensureStartTrigger_(subs) {
  var want = subs.some(function (x) { return x.start !== false; });
  var mine = ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'startTick'; });
  if (want && !mine.length) ScriptApp.newTrigger('startTick').timeBased().everyMinutes(1).create();
  if (!want) mine.forEach(function (t) { ScriptApp.deleteTrigger(t); });
}

function removeTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var f = t.getHandlerFunction();
    if (f === 'tick' || f === 'morningPush' || f === 'startTick') ScriptApp.deleteTrigger(t);
  });
  props_().deleteProperty('PLANNED_AT');
}

function nextPushAt_(now) {
  // 한국 시간 기준 다음 PUSH_HOUR:00 (1분 이상 남은 것)
  var off = tzOffsetMin_(now);
  var local = new Date(now.getTime() + off * 60000);
  var t = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), PUSH_HOUR, 0, 0) - off * 60000;
  if (t <= now.getTime() + 60000) t += 24 * 3600 * 1000;
  return new Date(t);
}

function tzOffsetMin_(d) {
  var z = Utilities.formatDate(d, TZ, 'Z'); // 예: +0900
  var sign = z.charAt(0) === '-' ? -1 : 1;
  return sign * (Number(z.substr(1, 2)) * 60 + Number(z.substr(3, 2)));
}

function planNext_(props, force) {
  var now = new Date(), next = nextPushAt_(now);
  var iso = next.toISOString();
  var mine = ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'morningPush'; });
  if (!force && mine.length === 1) {
    // 예약이 아직 남아 있거나 방금(15분 안) 실행될 차례였다면 그대로 둡니다.
    var planned = Date.parse(props.getProperty('PLANNED_AT') || '') || 0;
    if (planned > now.getTime() - 15 * 60 * 1000 && planned <= next.getTime()) return;
  }
  mine.forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('morningPush').timeBased().at(next).create();
  props.setProperty('PLANNED_AT', iso);
}

function kstDate_(d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); }

function sendMorning_(props, force) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { skipped: 'busy' };
  try {
    var today = kstDate_(new Date());
    if (!force && props.getProperty('LAST_SENT_DATE') === today) return { skipped: 'already' };
    var subs = getSubs_(props).filter(function (x) { return x.morning !== false; });
    if (!subs.length) return { skipped: 'no_subscription' };
    var events = todayEvents_(today);           // 실패하면 예외 → 다음 매시간 실행에서 다시 시도
    props.setProperty('LAST_SENT_DATE', today);
    if (!events.length) {
      props.setProperty('LAST_PUSH', JSON.stringify({ at: new Date().toISOString(), date: today, skipped: 'no_events' }));
      return { skipped: 'no_events' };
    }
    var msg = buildMessage_(today, events);
    var results = pushAll_(props, subs, msg);
    props.setProperty('LAST_PUSH', JSON.stringify({ at: new Date().toISOString(), date: today, count: events.length, results: results }));
    return { sent: results };
  } finally {
    lock.releaseLock();
  }
}

function addDaysStr_(ymd, n) {
  var p = ymd.split('-').map(Number);
  var d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
  return d.getUTCFullYear() + '-' + pad2_(d.getUTCMonth() + 1) + '-' + pad2_(d.getUTCDate());
}
function pad2_(n) { return (n < 10 ? '0' : '') + n; }

function isoAt_(ymd) {
  // 한국 시간 그날 0시를 RFC3339로
  var p = ymd.split('-').map(Number);
  var guess = new Date(Date.UTC(p[0], p[1] - 1, p[2], 0, 0, 0));
  var off = tzOffsetMin_(guess);
  var sign = off < 0 ? '-' : '+', a = Math.abs(off);
  return ymd + 'T00:00:00' + sign + pad2_(Math.floor(a / 60)) + ':' + pad2_(a % 60);
}

function todayEvents_(today) {
  var tomorrow = addDaysStr_(today, 1);
  var q = query_({
    timeMin: isoAt_(today), timeMax: isoAt_(tomorrow), singleEvents: true, orderBy: 'startTime',
    maxResults: 100, timeZone: TZ,
    fields: 'items(id,status,summary,start,end,attendees(self,responseStatus))'
  });
  var r = UrlFetchApp.fetch(CAL_BASE + 'calendars/primary/events?' + q, {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) throw new Error('calendar ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 200));
  var items = (JSON.parse(r.getContentText()).items) || [];
  return shapeToday_(items, today);
}

function shapeToday_(items, today) {
  var tomorrow = addDaysStr_(today, 1);
  var out = [];
  items.forEach(function (e) {
    if (!e || e.status === 'cancelled' || !e.start) return;
    var declined = (e.attendees || []).some(function (a) { return a.self && a.responseStatus === 'declined'; });
    if (declined) return;
    var title = String(e.summary || '(제목 없음)').replace(/\s+/g, ' ').trim();
    if (e.start.date) {
      var endEx = (e.end && e.end.date) || addDaysStr_(e.start.date, 1);
      if (!(e.start.date <= today && endEx > today)) return;
      var last = addDaysStr_(endEx, -1);
      if (last > e.start.date) out.push({ kind: 0, sort: 0, text: title + ' (' + md_(e.start.date) + '~' + md_(last) + ')' });
      else out.push({ kind: 1, sort: 0, text: title });
      return;
    }
    if (e.start.dateTime) {
      var s = new Date(e.start.dateTime), en = e.end && e.end.dateTime ? new Date(e.end.dateTime) : s;
      var sd = kstDate_(s), ed = kstDate_(new Date(en.getTime() - 1));
      if (en.getTime() <= s.getTime()) ed = sd;
      if (sd > today || ed < today) return;
      if (sd < today || ed > today) {
        var t0 = sd === today ? Utilities.formatDate(s, TZ, 'HH:mm') + ' ' : '';
        out.push({ kind: 0, sort: s.getTime(), text: t0 + title + ' (' + md_(sd) + '~' + md_(ed) + ')' });
      } else {
        out.push({ kind: 2, sort: s.getTime(), text: Utilities.formatDate(s, TZ, 'HH:mm') + ' ' + title });
      }
    }
  });
  out.sort(function (a, b) { return a.kind - b.kind || a.sort - b.sort; });
  return out;
}

function md_(ymd) { var p = ymd.split('-'); return Number(p[1]) + '/' + Number(p[2]); }

function buildMessage_(today, events) {
  var MAX = 8;
  var lines = events.slice(0, MAX).map(function (e) { return e.text.length > 60 ? e.text.slice(0, 59) + '…' : e.text; });
  if (events.length > MAX) lines.push('외 ' + (events.length - MAX) + '개');
  return { title: '오늘 일정 ' + events.length + '개', body: lines.join('\n'), tag: 'today-' + today, url: './?today=1' };
}

/* ============================== 일정 시작 알림 ============================== */

/* 1분마다 실행: 시간이 정해진 일정이 시작하면 알림을 보냅니다. */
function startTick() {
  var props = props_();
  var subs = getSubs_(props).filter(function (x) { return x.start !== false; });
  if (!subs.length) return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    var now = Date.now();
    var plan = startPlan_(props, now);
    var sent = {};
    try { sent = JSON.parse(props.getProperty('START_SENT') || '{}'); } catch (x) {}
    var due = plan.filter(function (e) { return e.t <= now + 30000 && e.t > now - START_LATE_MIN * 60000 && !sent[e.k]; });
    if (!due.length) return;
    due.slice(0, 5).forEach(function (e) {
      sent[e.k] = e.t;
      var when = Utilities.formatDate(new Date(e.t), TZ, 'HH:mm');
      pushAll_(props, subs, { title: e.title, body: when + ' 시작' + (e.loc ? ' · ' + e.loc : ''), tag: 'start-' + e.k, url: './?today=1' });
    });
    Object.keys(sent).forEach(function (k) { if (sent[k] < now - 2 * 864e5) delete sent[k]; });
    props.setProperty('START_SENT', JSON.stringify(sent));
  } finally {
    lock.releaseLock();
  }
}

/* 앞으로 몇 시간 안에 시작하는 일정 목록 (5분마다, 또는 앱에서 일정을 바꾸면 새로 읽음) */
function startPlan_(props, now) {
  var c = null;
  try { c = JSON.parse(props.getProperty('START_PLAN') || 'null'); } catch (x) {}
  if (c && !props.getProperty('START_DIRTY') && now - c.at < 5 * 60000) return c.items;
  props.deleteProperty('START_DIRTY');
  var q = query_({
    timeMin: new Date(now - START_LATE_MIN * 60000).toISOString(), timeMax: new Date(now + 6 * 3600000).toISOString(),
    singleEvents: true, orderBy: 'startTime', maxResults: 100,
    fields: 'items(id,status,summary,location,start,attendees(self,responseStatus))'
  });
  var r = UrlFetchApp.fetch(CAL_BASE + 'calendars/primary/events?' + q, {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) return (c && c.items) || [];
  var items = [];
  ((JSON.parse(r.getContentText()).items) || []).forEach(function (e) {
    if (!e || e.status === 'cancelled' || !e.start || !e.start.dateTime) return;   // 시간 없는(종일) 일정은 제외
    if ((e.attendees || []).some(function (a) { return a.self && a.responseStatus === 'declined'; })) return;
    var t = Date.parse(e.start.dateTime);
    if (!(t > now - START_LATE_MIN * 60000)) return;
    var title = String(e.summary || '(제목 없음)').replace(/\s+/g, ' ').trim();
    var loc = String(e.location || '').replace(/\s+/g, ' ').trim();
    items.push({ k: e.id + '@' + t, t: t, title: title.slice(0, 80), loc: loc.slice(0, 60) });
  });
  items = items.slice(0, 40);
  props.setProperty('START_PLAN', JSON.stringify({ at: now, items: items }));
  return items;
}

/* ============================== 알림 보내기 ============================== */

function testPush_(req, props) {
  var subs = getSubs_(props);
  var ep = String(req.endpoint || '');
  if (ep) subs = subs.filter(function (x) { return x.endpoint === ep; });
  if (!subs.length) return { ok: false, error: 'no_subscription' };
  var today = kstDate_(new Date());
  var events = todayEvents_(today);
  var msg = events.length ? buildMessage_(today, events)
    : { title: '알림이 잘 와요', body: '오늘은 일정이 없어요. 일정이 없는 날엔 아침 알림을 보내지 않아요.', tag: 'test', url: './' };
  if (events.length) msg.tag = 'test';
  var results = pushAll_(props, subs, msg);
  return { ok: results.some(function (r) { return r.ok; }), results: results, next: props.getProperty('PLANNED_AT') || '' };
}

function pushAll_(props, subs, msg) {
  ensureVapid_(props);
  var pub = props.getProperty('VAPID_PUB'), priv = props.getProperty('VAPID_PRIV');
  var payload = utf8_(JSON.stringify(msg));
  var reqs = subs.map(function (s) {
    var url = s.endpoint, aud = url.split('/').slice(0, 3).join('/');
    var jwt = cachedJwt_(props, aud, s.origin || 'mailto:calendar-app@users.noreply.github.com', pub, priv);
    var body = encryptPayload_(payload, b64uDec_(s.p256dh), b64uDec_(s.auth));
    return {
      url: url, method: 'post', muteHttpExceptions: true,
      contentType: 'application/octet-stream',
      payload: Utilities.newBlob(toSigned_(body), 'application/octet-stream'),
      headers: { TTL: '14400', Urgency: 'high', 'Content-Encoding': 'aes128gcm', Authorization: 'vapid t=' + jwt + ', k=' + pub }
    };
  });
  var resps = UrlFetchApp.fetchAll(reqs);
  var gone = {};
  var results = resps.map(function (r, i) {
    var code = r.getResponseCode();
    if (code === 404 || code === 410) gone[subs[i].endpoint] = true;
    return { host: subs[i].endpoint.split('/')[2], status: code, ok: code >= 200 && code < 300, info: code >= 300 ? r.getContentText().slice(0, 200) : '' };
  });
  if (Object.keys(gone).length) {
    setSubs_(props, getSubs_(props).filter(function (x) { return !gone[x.endpoint]; }));
  }
  return results;
}

/* 애플 권고: 같은 토큰을 1시간 이상 재사용 (너무 자주 새로 만들지 않기) */
function cachedJwt_(props, aud, sub, pub, priv) {
  var k = 'JWT ' + aud, c = null;
  try { c = JSON.parse(props.getProperty(k) || 'null'); } catch (x) {}
  if (c && c.sub === sub && c.pub === pub && Date.now() - c.t < 6 * 3600 * 1000) return c.jwt;
  var jwt = vapidJwt_(aud, sub, b64uDec_(priv));
  props.setProperty(k, JSON.stringify({ t: Date.now(), sub: sub, pub: pub, jwt: jwt }));
  return jwt;
}

function toSigned_(bytes) {
  var out = new Array(bytes.length);
  for (var i = 0; i < bytes.length; i++) out[i] = bytes[i] > 127 ? bytes[i] - 256 : bytes[i];
  return out;
}

function ensureVapid_(props) {
  if (props.getProperty('VAPID_PUB') && props.getProperty('VAPID_PRIV')) return;
  var kp = ecKeyPair_();
  props.setProperty('VAPID_PRIV', b64u_(kp.priv));
  props.setProperty('VAPID_PUB', b64u_(kp.pub));
}

/* ============================== 편집기에서 실행하는 함수 ============================== */

function checkSetup() {
  var ok = selfTest_();
  Logger.log('암호 기능: ' + (ok ? '정상' : '문제 있음'));
  var info = calendarInfo_();
  var fix = {
    calendar_api_off: ' → 왼쪽 "서비스" 옆 + 를 눌러 Google Calendar API를 추가한 뒤 다시 실행하세요.',
    calendar_scope: ' → 권한이 모자라요. 다시 실행해서 권한 창에서 "모두 선택" 후 허용하세요.'
  }[info.error] || '';
  Logger.log('구글 캘린더: ' + (info.error ? '문제 있음 (' + info.error + ')' + fix : '정상 (' + info.summary + ', ' + info.timeZone + ')'));
  var props = props_();
  Logger.log('휴대폰 앱 연결: ' + (props.getProperty('API_KEY') ? '연결됨' : '아직 안 됨'));
  var subs = getSubs_(props);
  Logger.log('알림 받는 기기: ' + subs.length + '대');
  Logger.log('일정 시작 알림: ' + (ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'startTick'; }) ? '켜짐 (1분마다 확인)' : '꺼짐'));
  Logger.log('다음 알림 예약: ' + (props.getProperty('PLANNED_AT') ? Utilities.formatDate(new Date(props.getProperty('PLANNED_AT')), TZ, 'M월 d일 HH:mm') : '없음'));
}

function sendTestNow() {
  var r = testPush_({}, props_());
  Logger.log(JSON.stringify(r));
}

function resetConnection() {
  var props = props_();
  ['API_KEY', 'KEY_AT', 'KEY_USED', 'SUBS', 'LAST_PUSH', 'LAST_SENT_DATE', 'START_PLAN', 'START_SENT', 'START_DIRTY'].forEach(function (k) { props.deleteProperty(k); });
  removeTriggers_();
  Logger.log('연결을 초기화했어요. 휴대폰 앱에서 연결 주소를 다시 붙여넣어 주세요.');
}

/* 이 줄은 캘린더 권한을 요청하기 위해 있습니다 (지우지 마세요). */
function calendarScope_() { return CalendarApp.getDefaultCalendar().getId(); }

/* =====================================================================
 * 아래는 웹 푸시 암호화 (RFC 8291 aes128gcm, RFC 8292 VAPID) 구현입니다.
 * 외부 라이브러리 없이 순수 자바스크립트로 동작합니다.
 * ===================================================================== */

function utf8_(s) {
  var bin = unescape(encodeURIComponent(s)), out = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat_() {
  var n = 0, i;
  for (i = 0; i < arguments.length; i++) n += arguments[i].length;
  var out = new Uint8Array(n), o = 0;
  for (i = 0; i < arguments.length; i++) { out.set(arguments[i], o); o += arguments[i].length; }
  return out;
}

var B64C_ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function b64u_(bytes) {
  var s = '', i;
  for (i = 0; i + 2 < bytes.length; i += 3) {
    var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    s += B64C_[n >> 18 & 63] + B64C_[n >> 12 & 63] + B64C_[n >> 6 & 63] + B64C_[n & 63];
  }
  var r = bytes.length - i;
  if (r === 1) { var a = bytes[i] << 16; s += B64C_[a >> 18 & 63] + B64C_[a >> 12 & 63]; }
  else if (r === 2) { var b = (bytes[i] << 16) | (bytes[i + 1] << 8); s += B64C_[b >> 18 & 63] + B64C_[b >> 12 & 63] + B64C_[b >> 6 & 63]; }
  return s;
}
function b64uDec_(str) {
  str = String(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').replace(/\s+/g, '');
  var out = [], buf = 0, bits = 0;
  for (var i = 0; i < str.length; i++) {
    var v = B64C_.indexOf(str[i]);
    if (v < 0) return new Uint8Array(0);
    buf = (buf << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out.push((buf >> bits) & 255); }
  }
  return new Uint8Array(out);
}

/* ---------- SHA-256 / HMAC ---------- */
var SHA_K_ = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];
function sha256_(msg) {
  var len = msg.length, nb = ((len + 8) >> 6) + 1;
  var m = new Uint8Array(nb * 64);
  m.set(msg); m[len] = 0x80;
  var bitsHi = Math.floor(len / 0x20000000), bitsLo = (len * 8) >>> 0, e = m.length;
  m[e - 1] = bitsLo & 255; m[e - 2] = (bitsLo >>> 8) & 255; m[e - 3] = (bitsLo >>> 16) & 255; m[e - 4] = (bitsLo >>> 24) & 255;
  m[e - 5] = bitsHi & 255; m[e - 6] = (bitsHi >>> 8) & 255; m[e - 7] = (bitsHi >>> 16) & 255; m[e - 8] = (bitsHi >>> 24) & 255;
  var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  var W = new Array(64), t;
  function ror(x, n) { return (x >>> n) | (x << (32 - n)); }
  for (var i = 0; i < m.length; i += 64) {
    for (t = 0; t < 16; t++) W[t] = (m[i + 4 * t] << 24) | (m[i + 4 * t + 1] << 16) | (m[i + 4 * t + 2] << 8) | m[i + 4 * t + 3];
    for (t = 16; t < 64; t++) {
      var x = W[t - 15], y = W[t - 2];
      W[t] = (W[t - 16] + (ror(x, 7) ^ ror(x, 18) ^ (x >>> 3)) + W[t - 7] + (ror(y, 17) ^ ror(y, 19) ^ (y >>> 10))) | 0;
    }
    var a = H[0], b = H[1], c = H[2], d = H[3], f = H[5], g = H[6], h = H[7], ee = H[4];
    for (t = 0; t < 64; t++) {
      var t1 = (h + (ror(ee, 6) ^ ror(ee, 11) ^ ror(ee, 25)) + ((ee & f) ^ (~ee & g)) + SHA_K_[t] + W[t]) | 0;
      var t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = ee; ee = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + ee) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  var out = new Uint8Array(32);
  for (t = 0; t < 8; t++) { out[4 * t] = H[t] >>> 24; out[4 * t + 1] = (H[t] >>> 16) & 255; out[4 * t + 2] = (H[t] >>> 8) & 255; out[4 * t + 3] = H[t] & 255; }
  return out;
}
function hmac_(key, msg) {
  if (key.length > 64) key = sha256_(key);
  var k = new Uint8Array(64); k.set(key);
  var ip = new Uint8Array(64), op = new Uint8Array(64);
  for (var i = 0; i < 64; i++) { ip[i] = k[i] ^ 0x36; op[i] = k[i] ^ 0x5c; }
  return sha256_(concat_(op, sha256_(concat_(ip, msg))));
}

/* ---------- 난수 ---------- */
var RAND_N_ = 0;
function randomBytes_(n) {
  var seed = '';
  for (var i = 0; i < 4; i++) seed += Utilities.getUuid();
  seed += '|' + Date.now() + '|' + Math.random() + '|' + Math.random() + '|' + (RAND_N_++);
  var key = sha256_(utf8_(seed)), out = new Uint8Array(n), o = 0, ctr = 0;
  while (o < n) {
    var blk = hmac_(key, utf8_('block' + (ctr++)));
    for (var j = 0; j < blk.length && o < n; j++) out[o++] = blk[j];
  }
  return out;
}

/* ---------- P-256 타원곡선 (BigInt) ---------- */
var EC_ = null;
function ec_() {
  if (EC_) return EC_;
  var B = BigInt;
  EC_ = {
    p: B('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff'),
    b: B('0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b'),
    n: B('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'),
    gx: B('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'),
    gy: B('0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5'),
    Z: B(0), O: B(1), T: B(2), TH: B(3), F: B(4), E: B(8)
  };
  return EC_;
}
function mod_(a, m) { var r = a % m; return r < ec_().Z ? r + m : r; }
function inv_(a, m) {
  var c = ec_(), lm = c.O, hm = c.Z, low = mod_(a, m), high = m;
  while (low > c.O) {
    var r = high / low, nm = hm - lm * r, nw = high - low * r;
    hm = lm; high = low; lm = nm; low = nw;
  }
  return mod_(lm, m);
}
function jDouble_(P) {
  var c = ec_(), p = c.p;
  if (P[1] === c.Z || P[2] === c.Z) return [c.Z, c.O, c.Z];
  var X = P[0], Y = P[1], Z = P[2];
  var Z2 = Z * Z % p, M = c.TH * (X - Z2) * (X + Z2) % p;
  var Y2 = Y * Y % p, S = c.F * X * Y2 % p;
  var X3 = mod_(M * M - c.T * S, p);
  var Y3 = mod_(M * (S - X3) - c.E * Y2 * Y2, p);
  var Z3 = mod_(c.T * Y * Z, p);
  return [X3, Y3, Z3];
}
function jAdd_(P, Q) {
  var c = ec_(), p = c.p;
  if (P[2] === c.Z) return Q;
  if (Q[2] === c.Z) return P;
  var Z1Z1 = P[2] * P[2] % p, Z2Z2 = Q[2] * Q[2] % p;
  var U1 = P[0] * Z2Z2 % p, U2 = Q[0] * Z1Z1 % p;
  var S1 = P[1] * Q[2] % p * Z2Z2 % p, S2 = Q[1] * P[2] % p * Z1Z1 % p;
  if (U1 === U2) return S1 === S2 ? jDouble_(P) : [c.Z, c.O, c.Z];
  var H = mod_(U2 - U1, p), R = mod_(S2 - S1, p);
  var H2 = H * H % p, H3 = H * H2 % p, U1H2 = U1 * H2 % p;
  var X3 = mod_(R * R - H3 - c.T * U1H2, p);
  var Y3 = mod_(R * (U1H2 - X3) - S1 * H3, p);
  var Z3 = H * P[2] % p * Q[2] % p;
  return [X3, Y3, Z3];
}
function ecMul_(k, pt) {
  var c = ec_(), R = [c.Z, c.O, c.Z], A = [pt[0], pt[1], c.O];
  var bits = k.toString(2);
  for (var i = 0; i < bits.length; i++) {
    R = jDouble_(R);
    if (bits[i] === '1') R = jAdd_(R, A);
  }
  if (R[2] === c.Z) throw new Error('point at infinity');
  var zi = inv_(R[2], c.p), zi2 = zi * zi % c.p;
  return [R[0] * zi2 % c.p, R[1] * zi2 % c.p * zi % c.p];
}
function bytesToBig_(b) {
  var h = '0x';
  for (var i = 0; i < b.length; i++) h += (b[i] < 16 ? '0' : '') + b[i].toString(16);
  return BigInt(b.length ? h : '0');
}
function bigToBytes_(x, len) {
  var h = x.toString(16);
  while (h.length < len * 2) h = '0' + h;
  var out = new Uint8Array(len);
  for (var i = 0; i < len; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}
function decodePoint_(bytes) {
  var c = ec_();
  if (bytes.length !== 65 || bytes[0] !== 4) throw new Error('bad point');
  var x = bytesToBig_(bytes.subarray(1, 33)), y = bytesToBig_(bytes.subarray(33, 65));
  if (x >= c.p || y >= c.p) throw new Error('bad point');
  var lhs = y * y % c.p, rhs = mod_(x * x % c.p * x - c.TH * x + c.b, c.p);
  if (lhs !== rhs) throw new Error('point not on curve');
  return [x, y];
}
function encodePoint_(pt) { return concat_(new Uint8Array([4]), bigToBytes_(pt[0], 32), bigToBytes_(pt[1], 32)); }
function ecKeyPair_() {
  var c = ec_(), d;
  do { d = bytesToBig_(randomBytes_(32)); } while (d === c.Z || d >= c.n);
  return { priv: bigToBytes_(d, 32), pub: encodePoint_(ecMul_(d, [c.gx, c.gy])) };
}
function ecdh_(privBytes, pubBytes) {
  return bigToBytes_(ecMul_(bytesToBig_(privBytes), decodePoint_(pubBytes))[0], 32);
}
/* ECDSA P-256 + SHA-256, k는 RFC 6979 방식 */
function ecdsaSign_(msg, privBytes) {
  var c = ec_(), n = c.n, d = bytesToBig_(privBytes);
  var h = sha256_(msg), z = bytesToBig_(h);
  var h1 = bigToBytes_(z % n, 32), x = bigToBytes_(d, 32);
  var V = new Uint8Array(32).fill(1), K = new Uint8Array(32);
  K = hmac_(K, concat_(V, new Uint8Array([0]), x, h1)); V = hmac_(K, V);
  K = hmac_(K, concat_(V, new Uint8Array([1]), x, h1)); V = hmac_(K, V);
  for (var guard = 0; guard < 100; guard++) {
    V = hmac_(K, V);
    var k = bytesToBig_(V);
    if (k > c.Z && k < n) {
      var r = ecMul_(k, [c.gx, c.gy])[0] % n;
      if (r !== c.Z) {
        var s = inv_(k, n) * (z + r * d) % n;
        if (s !== c.Z) return concat_(bigToBytes_(r, 32), bigToBytes_(s, 32));
      }
    }
    K = hmac_(K, concat_(V, new Uint8Array([0]))); V = hmac_(K, V);
  }
  throw new Error('sign failed');
}

function vapidJwt_(aud, sub, privBytes) {
  var head = b64u_(utf8_(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  var claims = b64u_(utf8_(JSON.stringify({ aud: aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: sub })));
  var input = head + '.' + claims;
  return input + '.' + b64u_(ecdsaSign_(utf8_(input), privBytes));
}

/* ---------- AES-128-GCM (암호화만) ---------- */
var AES_S_ = null;
function aesSbox_() {
  if (AES_S_) return AES_S_;
  var s = new Uint8Array(256), p = 1, q = 1;
  do {
    p = p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0);
    q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff; if (q & 0x80) q ^= 0x09;
    var x = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4));
    s[p] = (x ^ 0x63) & 0xff;
  } while (p !== 1);
  s[0] = 0x63;
  AES_S_ = s;
  return s;
}
function aesExpand_(key) {
  var S = aesSbox_(), w = new Uint8Array(176), rcon = 1;
  w.set(key);
  for (var i = 16; i < 176; i += 4) {
    var t0 = w[i - 4], t1 = w[i - 3], t2 = w[i - 2], t3 = w[i - 1];
    if (i % 16 === 0) {
      var tmp = t0; t0 = S[t1] ^ rcon; t1 = S[t2]; t2 = S[t3]; t3 = S[tmp];
      rcon = ((rcon << 1) ^ (rcon & 0x80 ? 0x1b : 0)) & 0xff;
    }
    w[i] = w[i - 16] ^ t0; w[i + 1] = w[i - 15] ^ t1; w[i + 2] = w[i - 14] ^ t2; w[i + 3] = w[i - 13] ^ t3;
  }
  return w;
}
function xt_(b) { return ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 0xff; }
function aesBlock_(w, inp) {
  var S = aesSbox_(), s = new Uint8Array(16), t = new Uint8Array(16), i, r, c;
  for (i = 0; i < 16; i++) s[i] = inp[i] ^ w[i];
  for (r = 1; r <= 10; r++) {
    for (i = 0; i < 16; i++) t[i] = S[s[i]];
    // ShiftRows (상태는 열 우선: s[row + 4*col])
    for (c = 0; c < 4; c++) for (var row = 0; row < 4; row++) s[row + 4 * c] = t[row + 4 * ((c + row) % 4)];
    if (r < 10) {
      for (c = 0; c < 4; c++) {
        var a0 = s[4 * c], a1 = s[4 * c + 1], a2 = s[4 * c + 2], a3 = s[4 * c + 3], all = a0 ^ a1 ^ a2 ^ a3;
        s[4 * c] = a0 ^ all ^ xt_(a0 ^ a1);
        s[4 * c + 1] = a1 ^ all ^ xt_(a1 ^ a2);
        s[4 * c + 2] = a2 ^ all ^ xt_(a2 ^ a3);
        s[4 * c + 3] = a3 ^ all ^ xt_(a3 ^ a0);
      }
    }
    for (i = 0; i < 16; i++) s[i] ^= w[16 * r + i];
  }
  return s;
}
function gfMul_(X, Y) {
  var Z = new Uint8Array(16), V = new Uint8Array(Y), i, j;
  for (i = 0; i < 128; i++) {
    if ((X[i >> 3] >> (7 - (i & 7))) & 1) for (j = 0; j < 16; j++) Z[j] ^= V[j];
    var lsb = V[15] & 1;
    for (j = 15; j > 0; j--) V[j] = (V[j] >>> 1) | ((V[j - 1] & 1) << 7);
    V[0] >>>= 1;
    if (lsb) V[0] ^= 0xe1;
  }
  return Z;
}
function aesGcmEncrypt_(key, iv, pt) {
  var w = aesExpand_(key);
  var H = aesBlock_(w, new Uint8Array(16));
  var J0 = new Uint8Array(16); J0.set(iv); J0[15] = 1;
  var ct = new Uint8Array(pt.length), ctr = new Uint8Array(J0);
  for (var o = 0; o < pt.length; o += 16) {
    for (var k = 15; k >= 12; k--) { ctr[k] = (ctr[k] + 1) & 255; if (ctr[k]) break; }
    var ks = aesBlock_(w, ctr);
    for (var i = 0; i < 16 && o + i < pt.length; i++) ct[o + i] = pt[o + i] ^ ks[i];
  }
  var Y = new Uint8Array(16), blk;
  for (o = 0; o < ct.length; o += 16) {
    blk = new Uint8Array(16); blk.set(ct.subarray(o, Math.min(o + 16, ct.length)));
    for (i = 0; i < 16; i++) Y[i] ^= blk[i];
    Y = gfMul_(Y, H);
  }
  var lens = new Uint8Array(16), bits = ct.length * 8;
  lens[15] = bits & 255; lens[14] = (bits >>> 8) & 255; lens[13] = (bits >>> 16) & 255; lens[12] = (bits >>> 24) & 255;
  for (i = 0; i < 16; i++) Y[i] ^= lens[i];
  Y = gfMul_(Y, H);
  var ek = aesBlock_(w, J0), tag = new Uint8Array(16);
  for (i = 0; i < 16; i++) tag[i] = ek[i] ^ Y[i];
  return concat_(ct, tag);
}

/* ---------- 웹 푸시 본문 암호화 (RFC 8291) ---------- */
function encryptPayload_(plain, uaPub, authSecret, opt) {
  opt = opt || {};
  var eph = opt.ephemeral || ecKeyPair_();
  var salt = opt.salt || randomBytes_(16);
  var shared = ecdh_(eph.priv, uaPub);
  var prkKey = hmac_(authSecret, shared);
  var keyInfo = concat_(utf8_('WebPush: info'), new Uint8Array([0]), uaPub, eph.pub);
  var ikm = hmac_(prkKey, concat_(keyInfo, new Uint8Array([1])));
  var prk = hmac_(salt, ikm);
  var cek = hmac_(prk, concat_(utf8_('Content-Encoding: aes128gcm'), new Uint8Array([0, 1]))).subarray(0, 16);
  var nonce = hmac_(prk, concat_(utf8_('Content-Encoding: nonce'), new Uint8Array([0, 1]))).subarray(0, 12);
  var ct = aesGcmEncrypt_(cek, nonce, concat_(plain, new Uint8Array([2])));
  var header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  header[16] = 0; header[17] = 0; header[18] = 0x10; header[19] = 0; // rs = 4096
  header[20] = 65;
  header.set(eph.pub, 21);
  return concat_(header, ct);
}

/* ---------- 자체 점검 ---------- */
function selfTest_() {
  try {
    var hx = function (b) { var s = ''; for (var i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16); return s; };
    if (hx(sha256_(utf8_('abc'))) !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') return false;
    // RFC 6979 A.2.5 (P-256, SHA-256, "sample")
    var d = bigToBytes_(BigInt('0xC9AFA9D845BA75166B5C215767B1D6934E50C3DB36E89B127B8A622B120F6721'), 32);
    var sig = hx(ecdsaSign_(utf8_('sample'), d));
    if (sig !== 'efd48b2aacb6a8fd1140dd9cd45e81d69d2c877b56aaf991c34d0ea84eaf3716f7cb1c942d657c41d436c7a1b6e29f65f3e900dbb9aff4064dc4ab2f843acda8') return false;
    // AES-128 FIPS-197 C.1
    var ct = aesBlock_(aesExpand_(hexB_('000102030405060708090a0b0c0d0e0f')), hexB_('00112233445566778899aabbccddeeff'));
    if (hx(ct) !== '69c4e0d86a7b0430d8cdb78070b4c55a') return false;
    var a = ecKeyPair_(), b = ecKeyPair_();
    return hx(ecdh_(a.priv, b.pub)) === hx(ecdh_(b.priv, a.pub));
  } catch (err) {
    Logger.log('selfTest error: ' + err);
    return false;
  }
}
function hexB_(h) { var o = new Uint8Array(h.length / 2); for (var i = 0; i < o.length; i++) o[i] = parseInt(h.substr(2 * i, 2), 16); return o; }
