'use strict';
// بيترو فيكس — خادم البيع والمخزون
// بدون مكتبات خارجية: Node.js 22+ (http + crypto + node:sqlite المدمجة)

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ENV_PASSWORD = process.env.APP_PASSWORD || '';
const PUBLIC = path.join(__dirname, 'public');
const SESSION_DAYS = 30;

if (ENV_PASSWORD && ENV_PASSWORD.length < 6) {
  console.error('ERROR: APP_PASSWORD must be at least 6 characters (or remove it and set the password from the app).');
  process.exit(1);
}

// ---------- Database ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'petrofix.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS docs (
    kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT,
    rev INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (kind, id)
  );
  CREATE INDEX IF NOT EXISTS docs_rev ON docs(rev);
  CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`);

const Q = {
  get: db.prepare('SELECT data, deleted FROM docs WHERE kind = ? AND id = ?'),
  put: db.prepare(`INSERT INTO docs (kind, id, data, rev, deleted) VALUES (?, ?, ?, ?, 0)
                   ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, rev = excluded.rev, deleted = 0`),
  del: db.prepare('UPDATE docs SET deleted = 1, data = NULL, rev = ? WHERE kind = ? AND id = ?'),
  since: db.prepare('SELECT kind, id, data, deleted, rev FROM docs WHERE rev > ? ORDER BY rev'),
  all: db.prepare('SELECT kind, id, data FROM docs WHERE deleted = 0'),
  maxRev: db.prepare('SELECT COALESCE(MAX(rev), 0) AS r FROM docs'),
  maxNo: db.prepare(`SELECT COALESCE(MAX(CAST(json_extract(data, '$.no') AS INTEGER)), 0) AS n
                     FROM docs WHERE kind = 'sales' AND deleted = 0`),
  anyDocs: db.prepare('SELECT COUNT(*) AS c FROM docs'),
  sessGet: db.prepare('SELECT created FROM sessions WHERE hash = ?'),
  sessPut: db.prepare('INSERT INTO sessions (hash, created) VALUES (?, ?)'),
  sessDel: db.prepare('DELETE FROM sessions WHERE hash = ?'),
  sessGc: db.prepare('DELETE FROM sessions WHERE created < ?'),
  sessOthers: db.prepare('DELETE FROM sessions WHERE hash != ?'),
  metaGet: db.prepare('SELECT v FROM meta WHERE k = ?'),
  metaPut: db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
};

let rev = Q.maxRev.get().r;
const getDoc = (kind, id) => { const r = Q.get.get(kind, id); return r && !r.deleted ? JSON.parse(r.data) : null; };
const putDoc = (kind, o) => Q.put.run(kind, o.id, JSON.stringify(o), ++rev);
const delDoc = (kind, id) => Q.del.run(++rev, kind, id);
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); rev = Q.maxRev.get().r; throw e; }
}

// بيانات أولية عند أول تشغيل فقط (أمثلة يعدّلها صاحب المحل)
if (Q.anyDocs.get().c === 0) {
  const sample = [
    ['زيت محرك 5W-30 تخليقي', 'زيوت محركات', 'علبة 4 لتر', 115, 145, 24],
    ['زيت محرك 20W-50', 'زيوت محركات', 'علبة 4 لتر', 60, 80, 40],
    ['زيت محرك 10W-40', 'زيوت محركات', 'علبة 1 لتر', 18, 25, 3],
    ['زيت ديزل 15W-40', 'زيوت محركات', 'جالون 5 لتر', 85, 110, 12],
    ['زيت جير ATF', 'زيوت جير وفرامل', 'علبة 1 لتر', 22, 30, 18],
    ['زيت فرامل DOT4', 'زيوت جير وفرامل', 'عبوة 500 مل', 12, 18, 2],
    ['زيت دفرنس 85W-140', 'زيوت جير وفرامل', 'علبة 1 لتر', 20, 28, 14],
    ['زيت باور ستيرنج', 'زيوت جير وفرامل', 'علبة 1 لتر', 15, 22, 20],
    ['ماء رديتر (سائل تبريد)', 'سوائل وتبريد', 'جالون 4 لتر', 30, 42, 16],
    ['فلتر زيت', 'ملحقات', 'قطعة', 12, 20, 50],
  ];
  tx(() => {
    sample.forEach((r, i) => putDoc('products', { id: 'p' + String(i + 1).padStart(2, '0'), name: r[0], cat: r[1], unit: r[2], buy: r[3], sell: r[4], stock: r[5] }));
    putDoc('settings', { id: 'main', name: 'بيترو فيكس', currency: 'ر.س', phone: '', low: 5 });
  });
  console.log('Database created with sample products.');
}

// ---------- Validation ----------
class Bad extends Error { constructor(m) { super(m); this.status = 400; } }
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r3 = n => Math.round(n * 1000) / 1000;
const r2 = n => Math.round(n * 100) / 100;
const idOf = v => { const s = str(v, 64); if (!/^[\w-]{1,64}$/.test(s)) throw new Bad('bad id'); return s; };
const PAYS = ['نقدي', 'آجل', 'تحويل'];

function cleanProduct(o = {}) {
  const name = str(o.name, 120);
  if (!name) throw new Bad('name required');
  return { id: idOf(o.id), name, cat: str(o.cat, 60) || 'أخرى', unit: str(o.unit, 60),
    buy: Math.max(0, r2(num(o.buy))), sell: Math.max(0, r2(num(o.sell))), stock: r3(num(o.stock)) };
}
function cleanSettings(o = {}) {
  return { id: 'main', name: str(o.name, 80) || 'بيترو فيكس', currency: str(o.currency, 12) || 'ر.س',
    phone: str(o.phone, 40), low: Math.max(0, num(o.low)) };
}
function cleanSale(o = {}, keepNo = false) {
  const items = (Array.isArray(o.items) ? o.items : []).slice(0, 200).map(l => ({
    pid: str(l.pid, 64), name: str(l.name, 120), qty: r3(Math.max(0, num(l.qty))),
    price: r2(Math.max(0, num(l.price))), buy: r2(Math.max(0, num(l.buy))),
  })).filter(l => l.qty > 0);
  if (!items.length) throw new Bad('empty sale');
  const sub = r2(items.reduce((a, l) => a + l.qty * l.price, 0));
  const disc = r2(Math.min(Math.max(0, num(o.disc)), sub));
  const total = r2(sub - disc);
  const ts = num(o.ts) || Date.now();
  const s = { id: idOf(o.id), ts, date: /^\d{4}-\d{2}-\d{2}$/.test(o.date) ? o.date : new Date(ts).toISOString().slice(0, 10),
    customer: str(o.customer, 80), pay: PAYS.includes(o.pay) ? o.pay : 'نقدي', items, sub, disc, total,
    paid: r2(Math.min(Math.max(0, num(o.paid)), total)), status: o.status === 'void' ? 'void' : 'ok' };
  if (keepNo && Number.isInteger(o.no) && o.no > 0) s.no = o.no;
  return s;
}

// ---------- Operations (one transaction each) ----------
function applyOp(op) {
  switch (op && op.t) {
    case 'putProduct': putDoc('products', cleanProduct(op.o)); return {};
    case 'restock': {
      const p = getDoc('products', idOf(op.id)); if (!p) throw new Bad('product not found');
      p.stock = r3(p.stock + num(op.qty)); if (num(op.buy) > 0) p.buy = r2(num(op.buy));
      putDoc('products', p); return {};
    }
    case 'delProduct': delDoc('products', idOf(op.id)); return {};
    case 'sale': {
      const s = cleanSale(op.sale);
      const existing = getDoc('sales', s.id);
      if (existing) return { no: existing.no };            // مكررة (إعادة إرسال بعد انقطاع)
      s.no = Q.maxNo.get().n + 1;
      for (const l of s.items) {
        const p = getDoc('products', l.pid);
        if (p) { p.stock = r3(p.stock - l.qty); putDoc('products', p); }
      }
      putDoc('sales', s); return { no: s.no };
    }
    case 'void': {
      const s = getDoc('sales', idOf(op.id)); if (!s) throw new Bad('sale not found');
      if (s.status !== 'void') {
        s.status = 'void';
        for (const l of s.items) { const p = getDoc('products', l.pid); if (p) { p.stock = r3(p.stock + l.qty); putDoc('products', p); } }
        putDoc('sales', s);
      }
      return {};
    }
    case 'pay': {
      const s = getDoc('sales', idOf(op.id)); if (!s) throw new Bad('sale not found');
      s.paid = s.total; putDoc('sales', s); return {};
    }
    case 'settings': putDoc('settings', cleanSettings(op.o)); return {};
    case 'restore': {
      const d = op.data || {};
      Object.values(d.products || {}).forEach(p => putDoc('products', cleanProduct(p)));
      Object.values(d.sales || {}).forEach(s => putDoc('sales', cleanSale(s, true)));
      if (d.settings) putDoc('settings', cleanSettings(d.settings));
      return {};
    }
    default: throw new Bad('unknown op');
  }
}

// ---------- Auth ----------
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
// كلمة المرور: من متغير APP_PASSWORD إن وُجد، وإلا تُحفظ مشفّرة (scrypt) في قاعدة البيانات عند أول فتح للتطبيق
const storedPw = () => { const r = Q.metaGet.get('password'); return r ? r.v : null; };
const needsSetup = () => !ENV_PASSWORD && !storedPw();
function setPassword(pw) {
  const salt = crypto.randomBytes(16);
  Q.metaPut.run('password', salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'));
}
function checkPassword(pw) {
  pw = String(pw || '');
  if (ENV_PASSWORD) return crypto.timingSafeEqual(sha(pw), sha(ENV_PASSWORD));
  const s = storedPw(); if (!s) return false;
  const [salt, hash] = s.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
}
function newSession(req) {
  const token = crypto.randomBytes(32).toString('hex');
  Q.sessGc.run(Date.now() - SESSION_DAYS * 864e5);
  Q.sessPut.run(sha(token).toString('hex'), Date.now());
  return { 'Set-Cookie': `pf=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${isHttps(req) ? '; Secure' : ''}` };
}
const attempts = new Map(); // ip -> {n, until}
function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(c => { const i = c.indexOf('='); if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); });
  return out;
}
function sessionOf(req) {
  const t = cookies(req).pf; if (!t || t.length !== 64) return null;
  const h = sha(t).toString('hex'); const r = Q.sessGet.get(h);
  if (!r || r.created < Date.now() - SESSION_DAYS * 864e5) return null;
  return h;
}
const isHttps = req => req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// ---------- HTTP helpers ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.ico': 'image/x-icon' };
function send(res, status, body, headers = {}) {
  const isObj = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, { 'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}
function readJson(req, limit = 20e6) {
  return new Promise((resolve, reject) => {
    if (!String(req.headers['content-type'] || '').includes('application/json')) return reject(new Bad('json required'));
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Bad('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Bad('bad json')); } });
    req.on('error', reject);
  });
}
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, 'not found');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'not found');
    const ext = path.extname(file);
    const cache = ['.html', '.js', '.webmanifest'].includes(ext) ? 'no-cache' : 'public, max-age=604800';
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
    res.end(buf);
  });
}

// ---------- Routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/healthz') return send(res, 200, 'ok');
    if (!p.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
      return serveStatic(req, res, p);
    }

    if (p === '/api/status') return send(res, 200, { setup: needsSetup() });
    if (p === '/api/setup' && req.method === 'POST') {
      const { password } = await readJson(req, 10e3);
      if (!needsSetup()) return send(res, 409, { error: 'already set' });
      if (String(password || '').length < 6) return send(res, 400, { error: 'password too short' });
      setPassword(String(password));
      console.log('Password set from the app (first run).');
      return send(res, 200, { ok: true }, newSession(req));
    }
    if (p === '/api/login' && req.method === 'POST') {
      const ip = ipOf(req), a = attempts.get(ip);
      if (a && a.n >= 10 && a.until > Date.now()) return send(res, 429, { error: 'too many attempts' });
      const { password } = await readJson(req, 10e3);
      if (needsSetup()) return send(res, 409, { error: 'setup required' });
      if (!checkPassword(password)) {
        const cur = a && a.until > Date.now() ? a : { n: 0, until: Date.now() + 15 * 60e3 };
        cur.n++; attempts.set(ip, cur);
        return send(res, 401, { error: 'wrong password' });
      }
      attempts.delete(ip);
      return send(res, 200, { ok: true }, newSession(req));
    }

    const sess = sessionOf(req);
    if (!sess) return send(res, 401, { error: 'login required' });

    if (p === '/api/logout' && req.method === 'POST') {
      Q.sessDel.run(sess);
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'pf=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
    }
    if (p === '/api/me') return send(res, 200, { ok: true, envPassword: !!ENV_PASSWORD });
    if (p === '/api/password' && req.method === 'POST') {
      if (ENV_PASSWORD) return send(res, 400, { error: 'managed by APP_PASSWORD' });
      const { current, next } = await readJson(req, 10e3);
      if (!checkPassword(current)) return send(res, 403, { error: 'wrong password' });
      if (String(next || '').length < 6) return send(res, 400, { error: 'password too short' });
      setPassword(String(next)); Q.sessOthers.run(sess);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/data' && req.method === 'GET') {
      const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
      const rows = Q.since.all(since);
      const docs = rows.filter(r => !(since === 0 && r.deleted))
        .map(r => ({ kind: r.kind, id: r.id, deleted: !!r.deleted, data: r.data ? JSON.parse(r.data) : null }));
      return send(res, 200, { rev, docs });
    }
    if (p === '/api/op' && req.method === 'POST') {
      const { op } = await readJson(req);
      const out = tx(() => applyOp(op));
      return send(res, 200, { ok: true, rev, ...out });
    }
    if (p === '/api/backup' && req.method === 'GET') {
      const out = { v: 1, exported: new Date().toISOString(), products: {}, sales: {}, settings: null };
      for (const r of Q.all.all()) {
        const d = JSON.parse(r.data);
        if (r.kind === 'settings') out.settings = d; else if (out[r.kind]) out[r.kind][r.id] = d;
      }
      const day = new Date().toISOString().slice(0, 10);
      return send(res, 200, out, { 'Content-Disposition': `attachment; filename="petrofix-backup-${day}.json"` });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    if (e.status) return send(res, e.status, { error: e.message });
    console.error(e);
    return send(res, 500, { error: 'server error' });
  }
});

server.listen(PORT, () => console.log(`PetroFix running on port ${PORT}, data in ${DATA_DIR}`));
const stop = () => { server.close(); try { db.close(); } catch {} process.exit(0); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
