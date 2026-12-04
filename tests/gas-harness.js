// Loads backend/Code.js into a sandbox with fake Apps Script services, so it can be tested with Node.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

function makeGas(opts = {}) {
  const store = {};
  const triggers = [];
  let trigSeq = 0;
  const fetchLog = [];
  const handler = opts.fetch || (() => ({ code: 404, text: '' }));
  const now = opts.now || (() => Date.now());

  class FakeDate extends Date {
    constructor(...a) { if (a.length === 0) super(now()); else super(...a); }
    static now() { return now(); }
  }

  function fmtParts(d, tz) {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    const o = {}; for (const p of f.formatToParts(d)) o[p.type] = p.value; return o;
  }
  const Utilities = {
    getUuid: () => crypto.randomUUID(),
    formatDate(d, tz, fmt) {
      const p = fmtParts(d, tz);
      if (fmt === 'Z') {
        const utc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
        const off = Math.round((utc - Math.floor(d.getTime() / 1000) * 1000) / 60000);
        const s = off < 0 ? '-' : '+', a = Math.abs(off);
        return s + String(Math.floor(a / 60)).padStart(2, '0') + String(a % 60).padStart(2, '0');
      }
      return fmt.replace(/yyyy|MM|dd|HH|mm|H|M|d/g, t => ({ yyyy: p.year, MM: p.month, dd: p.day, HH: p.hour, mm: p.minute, H: String(+p.hour), M: String(+p.month), d: String(+p.day) })[t]);
    },
    newBlob(bytes, type) {
      for (const b of bytes) if (b < -128 || b > 127 || !Number.isInteger(b)) throw new Error('Blob needs signed bytes, got ' + b);
      return { bytes: Buffer.from(bytes.map(b => b & 255)), type };
    }
  };
  const PropertiesService = {
    getScriptProperties: () => ({
      getProperty: k => (k in store ? store[k] : null),
      setProperty: (k, v) => { if (typeof v !== 'string') throw new Error('props need strings'); store[k] = v; },
      deleteProperty: k => { delete store[k]; }
    })
  };
  const LockService = { getScriptLock: () => ({ waitLock() {}, tryLock() { return true; }, releaseLock() {} }) };
  function builder(fn) {
    const t = { fn, kind: null };
    const b = {
      timeBased() { return b; },
      everyHours(n) { t.kind = 'hourly'; t.n = n; return b; },
      everyMinutes(n) { t.kind = 'minutes'; t.n = n; return b; },
      at(d) { t.kind = 'at'; t.at = new Date(d.getTime()); return b; },
      inTimezone() { return b; },
      create() { t.id = ++trigSeq; triggers.push(t); return { getHandlerFunction: () => fn, getUniqueId: () => t.id }; }
    };
    return b;
  }
  const ScriptApp = {
    getOAuthToken: () => 'TEST_TOKEN',
    newTrigger: fn => builder(fn),
    getProjectTriggers: () => triggers.map(t => ({ getHandlerFunction: () => t.fn, _t: t })),
    deleteTrigger: tr => { const i = triggers.indexOf(tr._t); if (i >= 0) triggers.splice(i, 1); }
  };
  function doFetch(url, o) {
    o = o || {};
    const body = o.payload == null ? null : (o.payload.bytes ? o.payload.bytes : Buffer.from(String(o.payload)));
    const req = { url, method: (o.method || 'get').toUpperCase(), headers: o.headers || {}, contentType: o.contentType, body };
    fetchLog.push(req);
    const r = handler(req) || { code: 404, text: '' };
    return { getResponseCode: () => r.code, getContentText: () => r.text || '' };
  }
  const UrlFetchApp = {
    fetch: (url, o) => doFetch(url, o),
    fetchAll: list => list.map(o => doFetch(o.url, o))
  };
  const ContentService = {
    MimeType: { JSON: 'json' },
    createTextOutput: text => ({ text, setMimeType() { return this; } })
  };
  const logs = [];
  const ctx = {
    Utilities, PropertiesService, LockService, ScriptApp, UrlFetchApp, ContentService,
    CalendarApp: { getDefaultCalendar: () => ({ getId: () => 'me' }) },
    Logger: { log: m => logs.push(String(m)) },
    console: { log: m => logs.push(String(m)), warn: m => logs.push('WARN ' + m) },
    Date: FakeDate, Math, JSON, BigInt, Uint8Array, Array, Object, String, Number, Error, encodeURIComponent, unescape, parseInt
  };
  vm.createContext(ctx);
  const src = fs.readFileSync(path.join(__dirname, '..', 'backend', 'Code.js'), 'utf8');
  vm.runInContext(src, ctx, { filename: 'Code.js' });
  ctx.post = req => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(req) } }).text);
  return { ctx, store, triggers, fetchLog, logs };
}

module.exports = { makeGas };
