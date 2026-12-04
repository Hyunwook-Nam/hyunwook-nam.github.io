// A small in-memory stand-in for the Google Calendar API, plugged into the Apps Script harness.
const { makeGas } = require('./gas-harness');

const HOL = 'ko.south_korea#holiday@group.v.calendar.google.com';
function kstMs(dateOrDateTime) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateOrDateTime)) return Date.parse(dateOrDateTime + 'T00:00:00+09:00');
  if (/[+-]\d{2}:\d{2}$|Z$/.test(dateOrDateTime)) return Date.parse(dateOrDateTime);
  return Date.parse(dateOrDateTime + '+09:00'); // dateTime with timeZone Asia/Seoul
}
function span(e) {
  const s = e.start.date ? kstMs(e.start.date) : kstMs(e.start.dateTime);
  const en = e.end.date ? kstMs(e.end.date) : kstMs(e.end.dateTime);
  return [s, en];
}
function merge(target, patch) {
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (v === null) delete target[k];
    else if (typeof v === 'object' && !Array.isArray(v)) { target[k] = target[k] && typeof target[k] === 'object' ? target[k] : {}; merge(target[k], v); }
    else target[k] = v;
  }
  return target;
}

function makeWorld(seed) {
  const events = (seed || []).map(e => JSON.parse(JSON.stringify(e)));
  const holidays = [
    { summary: '성탄절', description: '공휴일', start: { date: '2026-12-25' }, end: { date: '2026-12-26' }, status: 'confirmed' },
    { summary: '동지', description: '기념일\n기념일을 숨기려면…', start: { date: '2026-12-22' }, end: { date: '2026-12-23' }, status: 'confirmed' },
    { summary: '신정', description: '공휴일', start: { date: '2027-01-01' }, end: { date: '2027-01-02' }, status: 'confirmed' }
  ];
  const log = [];
  let seq = 100;
  const pushes = [];
  const receivers = {};
  const world = { events, log, pushes, receivers, failNext: 0 };
  const g = makeGas({
    fetch(req) {
      const u = new URL(req.url);
      if (u.hostname === 'www.googleapis.com') {
        const p = decodeURIComponent(u.pathname.replace('/calendar/v3/', ''));
        log.push({ method: req.method, path: p, query: Object.fromEntries(u.searchParams), body: req.body ? JSON.parse(req.body.toString()) : null });
        if (world.failNext > 0) { world.failNext--; const c = world.failCode || 503; return { code: c, text: JSON.stringify({ error: { code: c, message: c === 400 ? 'Bad Request' : 'backend' } }) }; }
        if (p === 'calendars/primary') return { code: 200, text: JSON.stringify({ summary: 'tester@gmail.com', timeZone: 'Asia/Seoul' }) };
        const m = /^calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(p);
        if (!m) return { code: 404, text: '{"error":{"code":404}}' };
        const cal = m[1], id = m[2];
        if (req.method === 'GET' && !id) {
          const a = Date.parse(u.searchParams.get('timeMin')), b = Date.parse(u.searchParams.get('timeMax'));
          const src = cal === HOL ? holidays : cal === 'primary' ? events : null;
          if (!src) return { code: 404, text: '{"error":{"code":404}}' };
          const items = src.filter(e => { const [s, en] = span(e); return s < b && en > a; }).sort((x, y) => span(x)[0] - span(y)[0]);
          return { code: 200, text: JSON.stringify({ items }) };
        }
        if (cal !== 'primary') return { code: 403, text: '{"error":{"code":403}}' };
        if (req.method === 'POST') {
          const body = JSON.parse(req.body.toString());
          if (!body.start || !body.end) return { code: 400, text: '{"error":{"code":400,"message":"Missing time"}}' };
          const ev = Object.assign({ id: 'new' + (++seq), status: 'confirmed' }, body);
          events.push(ev);
          return { code: 200, text: JSON.stringify(ev) };
        }
        const ev = events.find(e => e.id === id);
        if (!ev) return { code: 404, text: '{"error":{"code":404,"message":"Not Found"}}' };
        if (req.method === 'PATCH') { merge(ev, JSON.parse(req.body.toString())); return { code: 200, text: JSON.stringify(ev) }; }
        if (req.method === 'DELETE') { events.splice(events.indexOf(ev), 1); return { code: 204, text: '' }; }
        return { code: 400, text: '' };
      }
      const r = receivers[req.url];
      if (r) { pushes.push({ url: req.url, headers: req.headers, body: req.body }); return { code: 201, text: '' }; }
      return { code: 404, text: '' };
    }
  });
  world.g = g;
  return world;
}

module.exports = { makeWorld, HOL };
