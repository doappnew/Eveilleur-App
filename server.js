'use strict';
/**
 * Réveilleur — garde plusieurs applications éveillées en les appelant régulièrement.
 * Aucune dépendance externe (Node 18+).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');

// ---------- Configuration ----------
const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || 'claude-haiku-5-5';
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_TARGETS === '1'; // tests locaux uniquement
const STORE_URL = process.env.STORE_URL || '';       // fonction Supabase de stockage durable
const STORE_SECRET = process.env.STORE_SECRET || '';
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';   // notifications push
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'https://reveilleur.onrender.com';
const REMINDER_MS = 3 * 3600_000; // rappel toutes les 3 h tant que l'application est en panne

const MAX_APPS = 200;
const MAX_CONCURRENCY = 5;
const REQUEST_TIMEOUT_MS = 90_000; // un démarrage à froid peut durer ~60 s
const RETRY_DELAYS_MS = [5_000, 15_000]; // 3 tentatives au total
const HISTORY_SIZE = 50;
const MIN_INTERVAL = 1;
const MAX_INTERVAL = 14; // Render endort après 15 min d'inactivité
const DEFAULT_INTERVAL = 10;
const DIAGNOSIS_AFTER_FAILURES = 3;

if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 8) {
  console.error('ERREUR : définissez ADMIN_PASSWORD (8 caractères minimum).');
  process.exit(1);
}

// ---------- Stockage (fichier local + Supabase) ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const DATA_FILE = path.join(DATA_DIR, 'apps.json');
const REMOTE = !!(STORE_URL && STORE_SECRET);
let apps = [];
let subs = []; // appareils abonnés aux notifications

const snapshot = () => ({ apps: apps.map(({ _running, ...a }) => a), subs });

function adopt(state) { // fusionne un état (fichier ou Supabase) dans la mémoire
  if (!state) return;
  const incomingApps = Array.isArray(state) ? state : (state.apps || []);
  for (const ra of incomingApps) {
    if (!ra || !ra.url || apps.some(a => a.url === ra.url)) continue;
    delete ra._running; apps.push(ra);
  }
  for (const sb of (state.subs || [])) if (sb && sb.endpoint && !subs.some(x => x.endpoint === sb.endpoint)) subs.push(sb);
}

function load() {
  try {
    adopt(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      // fichier corrompu : on le garde de côté plutôt que de l'écraser
      try { fs.copyFileSync(DATA_FILE, DATA_FILE + '.corrompu-' + Date.now()); } catch {}
      console.error('Lecture des données impossible :', e.message);
    }
  }
}
let saveTimer = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 500);
}
function saveNow() {
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(snapshot()));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('Sauvegarde impossible :', e.message);
  }
  remoteSoon();
}

// Supabase : on ne réécrit JAMAIS l'état distant avant de l'avoir lu avec succès (évite de l'effacer par erreur).
let remoteReady = !REMOTE, remoteTimer = null, remoteBusy = false;
async function remoteFetch(method, body, timeout = 15_000) {
  const res = await fetch(STORE_URL + '?key=state', {
    method, headers: { 'x-store-secret': STORE_SECRET, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error('stockage HTTP ' + res.status);
  return res.json();
}
function remoteSoon(delay = 4_000) {
  if (!REMOTE || !remoteReady || remoteTimer) return;
  remoteTimer = setTimeout(async () => {
    remoteTimer = null;
    if (remoteBusy) return remoteSoon();
    remoteBusy = true;
    try { await remoteFetch('PUT', { value: snapshot() }); }
    catch (e) { console.error('Sauvegarde Supabase échouée :', e.message); remoteSoon(30_000); }
    finally { remoteBusy = false; }
  }, delay);
}
async function remoteLoad() {
  if (!REMOTE) return true;
  try {
    const { value } = await remoteFetch('GET');
    adopt(value); remoteReady = true;
    console.log(`Supabase : état chargé (${apps.length} application(s), ${subs.length} appareil(s))`);
    saveNow(); return true;
  } catch (e) {
    console.error('Chargement Supabase impossible (nouvel essai dans 30 s) :', e.message);
    setTimeout(remoteLoad, 30_000); return false;
  }
}

// Amorçage : APPS="https://a.exemple.com, https://b.exemple.com"
function seedFromEnv() {
  const list = (process.env.APPS || '').split(/[\s,;]+/).filter(Boolean);
  let added = 0;
  for (const raw of list) {
    let u; try { u = new URL(raw); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || apps.some(a => a.url === u.toString())) continue;
    apps.push({ id: crypto.randomUUID(), name: u.hostname, url: u.toString(), intervalMin: DEFAULT_INTERVAL,
      enabled: true, createdAt: Date.now(), status: 'pending', lastCheck: 0, totalChecks: 0, upChecks: 0,
      consecutiveFailures: 0, history: [] });
    added++;
  }
  if (added) { saveNow(); console.log(added + ' application(s) ajoutée(s) depuis APPS'); }
}
let ready = false; // le planificateur attend la fin du chargement
load();
(async () => { await remoteLoad(); seedFromEnv(); ready = true; })();

// ---------- Sécurité des cibles (anti-SSRF) ----------
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l.startsWith('::ffff:')) return isPrivateIp(l.slice(7));
    return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80');
  }
  return true;
}
async function assertPublicTarget(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { throw new Error('URL invalide'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Seuls http et https sont autorisés');
  if (u.username || u.password) throw new Error('Identifiants dans l\'URL interdits');
  if (ALLOW_PRIVATE) return u;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new Error('Adresse non publique refusée');
  return u;
}

// ---------- Notifications push (Web Push, RFC 8291 + VAPID RFC 8292) ----------
const b64u = buf => Buffer.from(buf).toString('base64url');
const unb64u = str => Buffer.from(str, 'base64url');
const VAPID = (() => {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return null;
  try {
    const pub = unb64u(VAPID_PUBLIC_KEY);
    if (pub.length !== 65 || pub[0] !== 4) throw new Error('clé publique invalide');
    const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)), d: VAPID_PRIVATE_KEY }, format: 'jwk' });
    return { key, pub: VAPID_PUBLIC_KEY };
  } catch (e) { console.error('Clés VAPID invalides :', e.message); return null; }
})();

function vapidHeader(endpoint) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT }));
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key: VAPID.key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${VAPID.pub}`;
}
function encryptPayload(sub, payload) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const asPub = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPub);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const data = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(JSON.stringify(payload)), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([65]), asPub, data]);
}
async function sendPush(sub, payload) {
  if (!VAPID) return 'off';
  try {
    await assertPublicTarget(sub.endpoint);
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: { Authorization: vapidHeader(sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
      body: encryptPayload(sub, payload), signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404 || res.status === 410) { subs = subs.filter(x => x !== sub); saveSoon(); return 'gone'; }
    if (!res.ok) { console.error('Push refusé (' + new URL(sub.endpoint).host + ') HTTP ' + res.status); return 'error'; }
    return 'ok';
  } catch (e) { console.error('Push impossible :', e.message); return 'error'; }
}
async function notifyAll(payload) {
  const out = { sent: 0, failed: 0 };
  for (const sub of [...subs]) (await sendPush(sub, payload)) === 'ok' ? out.sent++ : out.failed++;
  return out;
}
const dur = ms => { const m = Math.round(ms / 60000); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0'); };

// ---------- Ping ----------
async function pingOnce(urlStr) {
  let current = urlStr;
  const t0 = Date.now();
  for (let hop = 0; hop <= 5; hop++) {
    await assertPublicTarget(current);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Reveilleur/1.0 (keep-alive)', 'Accept': '*/*' },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        current = new URL(res.headers.get('location'), current).toString();
        try { await res.body?.cancel(); } catch {}
        continue;
      }
      try { await res.body?.cancel(); } catch {}
      return { code: res.status, ms: Date.now() - t0 };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('Trop de redirections');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Une réponse HTTP < 500 prouve que l'application est réveillée.
const isAwake = code => code < 500;

async function checkApp(a) {
  if (a._running) return;
  a._running = true;
  const checkedUrl = a.url;
  let result = null;
  try {
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        const r = await pingOnce(checkedUrl);
        result = { ok: isAwake(r.code), code: r.code, ms: r.ms, err: isAwake(r.code) ? null : 'HTTP ' + r.code };
      } catch (e) {
        const msg = e.name === 'AbortError' ? 'Délai dépassé (' + REQUEST_TIMEOUT_MS / 1000 + ' s)' : (e.cause?.code || e.message || 'Erreur réseau');
        result = { ok: false, code: 0, ms: null, err: String(msg) };
      }
      if (result.ok || attempt === RETRY_DELAYS_MS.length) break;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
    if (a.url === checkedUrl) record(a, result);
  } finally {
    a._running = false;
  }
  if (a.url === checkedUrl && !result.ok && a.consecutiveFailures === DIAGNOSIS_AFTER_FAILURES) diagnose(a).catch(() => {});
}

function record(a, r) {
  const now = Date.now();
  const prev = a.status;
  a.lastCheck = now;
  a.totalChecks = (a.totalChecks || 0) + 1;
  if (r.ok) {
    a.upChecks = (a.upChecks || 0) + 1;
    a.consecutiveFailures = 0;
    a.status = 'up';
    a.diagnosis = null;
  } else {
    a.consecutiveFailures = (a.consecutiveFailures || 0) + 1;
    a.status = 'down';
  }
  a.lastCode = r.code;
  a.lastLatency = r.ms;
  a.lastError = r.err;
  console.log(`[contrôle] ${a.url} -> ${r.ok ? 'EN ÉVEIL' : 'PANNE'} code=${r.code} ${r.ms ?? '-'}ms${r.err ? ' erreur=' + r.err : ''}`);
  a.history = (a.history || []);
  a.history.push({ t: now, ok: r.ok, code: r.code, ms: r.ms, err: r.err });
  if (a.history.length > HISTORY_SIZE) a.history = a.history.slice(-HISTORY_SIZE);
  // Alertes : panne confirmée (3 tentatives), retour à la normale, rappel toutes les 3 h
  if (!r.ok && prev !== 'down') {
    a.downSince = now; a.lastNotified = now; a.notifiedDown = true;
    notifyAll({ kind: 'down', tag: a.id, url: '/', title: '⚠️ ' + a.name + ' ne répond pas', body: (r.err || 'Aucune réponse') + '. Réveilleur continue d\'essayer.' }).catch(() => {});
  } else if (!r.ok && now - (a.lastNotified || 0) >= REMINDER_MS) {
    a.lastNotified = now;
    notifyAll({ kind: 'down', tag: a.id, url: '/', title: '⚠️ ' + a.name + ' est toujours en panne', body: 'En panne depuis ' + dur(now - (a.downSince || now)) + '.' }).catch(() => {});
  } else if (r.ok && prev === 'down') {
    if (a.notifiedDown) notifyAll({ kind: 'up', tag: a.id, url: '/', title: '✅ ' + a.name + ' est de nouveau éveillée', body: 'Elle a été en panne pendant ' + dur(now - (a.downSince || now)) + '.' }).catch(() => {});
    a.notifiedDown = false; a.downSince = null;
  }
  saveSoon();
}

// ---------- Diagnostic IA (facultatif) ----------
async function diagnose(a) {
  if (!ANTHROPIC_API_KEY) return;
  const recent = (a.history || []).slice(-6).map(h =>
    `${new Date(h.t).toISOString()} ok=${h.ok} code=${h.code} ms=${h.ms} erreur=${h.err || '-'}`).join('\n');
  const prompt = `Tu es un assistant DevOps. Une application web ne répond plus malgré des appels réguliers.\nURL : ${a.url}\nDerniers contrôles :\n${recent}\n\nEn français, en 4 phrases maximum, donne les causes les plus probables et les vérifications à faire en priorité (hébergeur, logs, variables d'environnement, base de données, quota gratuit). Sois concret.`;
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: AI_MODEL, max_tokens: 400, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    a.diagnosis = (j.content?.[0]?.text || '').trim().slice(0, 1500) || null;
    a.diagnosisAt = Date.now();
    saveSoon();
  } catch (e) {
    console.error('Diagnostic IA indisponible :', e.message);
  }
}

// ---------- Planificateur ----------
let active = 0;
async function tick() {
  if (!ready) return;
  const now = Date.now();
  const due = apps
    .filter(a => a.enabled && !a._running && now - (a.lastCheck || 0) >= a.intervalMin * 60_000)
    .sort((x, y) => (x.lastCheck || 0) - (y.lastCheck || 0));
  for (const a of due) {
    if (active >= MAX_CONCURRENCY) break;
    active++;
    checkApp(a).catch(e => console.error('Contrôle en erreur :', e.message)).finally(() => { active--; });
  }
}
setInterval(() => tick().catch(() => {}), 5_000);
setTimeout(() => tick().catch(() => {}), 1_000);

// ---------- HTTP ----------
const publicView = a => ({
  id: a.id, name: a.name, url: a.url, intervalMin: a.intervalMin, enabled: a.enabled,
  status: a.enabled ? (a.status || 'pending') : 'paused',
  lastCheck: a.lastCheck || null, lastCode: a.lastCode ?? null, lastLatency: a.lastLatency ?? null,
  lastError: a.lastError || null, consecutiveFailures: a.consecutiveFailures || 0,
  uptime: a.totalChecks ? Math.round(1000 * (a.upChecks || 0) / a.totalChecks) / 10 : null,
  totalChecks: a.totalChecks || 0, checking: !!a._running,
  diagnosis: a.diagnosis || null, history: (a.history || []).slice(-30).map(h => ({ t: h.t, ok: h.ok })),
});

const SESSION_DAYS = 180;
const sign = exp => crypto.createHmac('sha256', ADMIN_PASSWORD).update('session:' + exp).digest('hex');
function makeSession() { const exp = Date.now() + SESSION_DAYS * 86400_000; return exp + '.' + sign(exp); }
function authOk(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)rv_session=(\d+)\.([0-9a-f]{64})/);
  if (!m || Number(m[1]) < Date.now()) return false;
  return crypto.timingSafeEqual(Buffer.from(sign(m[1])), Buffer.from(m[2]));
}
function passwordOk(pass) {
  const a = crypto.createHash('sha256').update(String(pass)).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
const cookieFlags = req => 'Path=/; HttpOnly; SameSite=Strict' + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
const failedLogins = new Map(); // limitation anti force brute
function tooManyFailures(ip) {
  const f = failedLogins.get(ip);
  return f && f.count >= 10 && Date.now() - f.last < 15 * 60_000;
}

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, {
    'Content-Type': type, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'",
    ...extra,
  });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 10_000) { reject(new Error('Corps trop volumineux')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(new Error('JSON invalide')); } });
    req.on('error', reject);
  });
}
const cleanName = s => String(s || '').trim().replace(/[\u0000-\u001f]/g, '').slice(0, 80);
const cleanInterval = n => Math.min(MAX_INTERVAL, Math.max(MIN_INTERVAL, Math.round(Number(n)) || DEFAULT_INTERVAL));

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    // Santé : sans mot de passe, pour les moniteurs externes
    if (p === '/health') {
      return send(res, 200, { ok: true, apps: apps.length, uptimeSec: Math.round(process.uptime()) });
    }

    // Fichiers statiques publics (apparence uniquement, aucune donnée)
    const STATIC = {
      '/theme.css': ['theme.css', 'text/css; charset=utf-8', 300],
      '/favicon.svg': ['favicon.svg', 'image/svg+xml', 86400],
      '/fonts/bricolage.woff2': ['fonts/bricolage.woff2', 'font/woff2', 604800],
      '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8', 300],
      '/sw.js': ['sw.js', 'text/javascript; charset=utf-8', 0],
      '/icon-192.png': ['icon-192.png', 'image/png', 86400],
      '/icon-512.png': ['icon-512.png', 'image/png', 86400],
      '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png', 86400],
      '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png', 86400],
    };
    if (req.method === 'GET' && STATIC[p]) {
      const [file, type, age] = STATIC[p];
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', file)), type, { 'Cache-Control': 'public, max-age=' + age });
    }

    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();

    if (p === '/login' && req.method === 'GET') {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'login.html')), 'text/html; charset=utf-8');
    }
    if (p === '/login' && req.method === 'POST') {
      if (tooManyFailures(ip)) return send(res, 429, { error: 'Trop de tentatives, réessayez dans 15 minutes' });
      const b = await readJson(req);
      if (!passwordOk(b.password)) {
        const f = failedLogins.get(ip) || { count: 0, last: 0 };
        f.count++; f.last = Date.now(); failedLogins.set(ip, f);
        return send(res, 401, { error: 'Mot de passe incorrect' });
      }
      failedLogins.delete(ip);
      return send(res, 200, { ok: true }, 'application/json; charset=utf-8',
        { 'Set-Cookie': `rv_session=${makeSession()}; Max-Age=${SESSION_DAYS * 86400}; ${cookieFlags(req)}` });
    }
    if (p === '/logout' && req.method === 'POST') {
      return send(res, 200, { ok: true }, 'application/json; charset=utf-8', { 'Set-Cookie': `rv_session=; Max-Age=0; ${cookieFlags(req)}` });
    }

    if (!authOk(req)) {
      if (p.startsWith('/api/')) return send(res, 401, { error: 'Session expirée' });
      return send(res, 302, '', 'text/plain; charset=utf-8', { Location: '/login' });
    }

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', 'index.html')), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && p === '/api/apps') {
      return send(res, 200, { apps: apps.map(publicView), aiEnabled: !!ANTHROPIC_API_KEY, push: { available: !!VAPID, publicKey: VAPID ? VAPID.pub : null, devices: subs.length, durable: REMOTE && remoteReady } });
    }
    if (req.method === 'POST' && p === '/api/apps') {
      if (apps.length >= MAX_APPS) return send(res, 400, { error: 'Limite de ' + MAX_APPS + ' applications atteinte' });
      const b = await readJson(req);
      const u = await assertPublicTarget(String(b.url || '').trim());
      const normalized = u.toString();
      if (apps.some(a => a.url === normalized)) return send(res, 409, { error: 'Cette adresse est déjà enregistrée' });
      const a = {
        id: crypto.randomUUID(), name: cleanName(b.name) || u.hostname, url: normalized,
        intervalMin: cleanInterval(b.intervalMin), enabled: true, createdAt: Date.now(),
        status: 'pending', lastCheck: 0, totalChecks: 0, upChecks: 0, consecutiveFailures: 0, history: [],
      };
      apps.push(a); saveSoon(); setTimeout(() => tick().catch(() => {}), 100);
      return send(res, 201, publicView(a));
    }
    if (p === '/api/push/subscribe' && req.method === 'POST') {
      if (!VAPID) return send(res, 400, { error: 'Les notifications ne sont pas configurées sur le serveur' });
      const b = await readJson(req); const sb = b.subscription || {};
      if (typeof sb.endpoint !== 'string' || !(ALLOW_PRIVATE ? /^https?:\/\// : /^https:\/\//).test(sb.endpoint) || sb.endpoint.length > 700 ||
          typeof sb.keys?.p256dh !== 'string' || typeof sb.keys?.auth !== 'string') return send(res, 400, { error: 'Abonnement invalide' });
      await assertPublicTarget(sb.endpoint);
      const entry = { endpoint: sb.endpoint, keys: { p256dh: sb.keys.p256dh, auth: sb.keys.auth }, device: String(b.device || 'Appareil').slice(0, 60), createdAt: Date.now() };
      const idx = subs.findIndex(x => x.endpoint === entry.endpoint);
      if (idx >= 0) { entry.createdAt = subs[idx].createdAt; subs[idx] = entry; } else { if (subs.length >= 20) subs.shift(); subs.push(entry); }
      saveSoon();
      return send(res, 200, { ok: true, devices: subs.length });
    }
    if (p === '/api/push/unsubscribe' && req.method === 'POST') {
      const b = await readJson(req); subs = subs.filter(x => x.endpoint !== b.endpoint); saveSoon();
      return send(res, 200, { ok: true, devices: subs.length });
    }
    if (p === '/api/push/test' && req.method === 'POST') {
      if (!VAPID) return send(res, 400, { error: 'Les notifications ne sont pas configurées sur le serveur' });
      const out = await notifyAll({ kind: 'test', tag: 'test', url: '/', title: '🔔 Notification de test', body: 'Tout fonctionne : vous serez prévenu ici dès qu\'une application ne répond plus.' });
      return send(res, 200, { ...out, devices: subs.length });
    }
    const m = p.match(/^\/api\/apps\/([0-9a-f-]{36})(\/check)?$/);
    if (m) {
      const a = apps.find(x => x.id === m[1]);
      if (!a) return send(res, 404, { error: 'Introuvable' });
      if (m[2] && req.method === 'POST') {
        if (!a._running) checkApp(a).catch(() => {});
        return send(res, 202, { ok: true });
      }
      if (req.method === 'DELETE') { apps = apps.filter(x => x !== a); saveSoon(); return send(res, 200, { ok: true }); }
      if (req.method === 'PATCH') {
        const b = await readJson(req);
        if (typeof b.enabled === 'boolean') { a.enabled = b.enabled; if (b.enabled) a.lastCheck = 0; }
        if (b.intervalMin !== undefined) a.intervalMin = cleanInterval(b.intervalMin);
        if (b.name !== undefined) a.name = cleanName(b.name) || a.name;
        if (b.url !== undefined) {
          const n = (await assertPublicTarget(String(b.url).trim())).toString();
          if (n !== a.url) {
            if (apps.some(x => x !== a && x.url === n)) return send(res, 409, { error: 'Cette adresse est déjà enregistrée' });
            Object.assign(a, { url: n, status: 'pending', lastCheck: 0, totalChecks: 0, upChecks: 0, consecutiveFailures: 0, history: [],
              lastCode: null, lastLatency: null, lastError: null, diagnosis: null, notifiedDown: false, downSince: null });
            setTimeout(() => tick().catch(() => {}), 100);
          }
        }
        saveSoon();
        return send(res, 200, publicView(a));
      }
    }
    send(res, 404, { error: 'Introuvable' });
  } catch (e) {
    send(res, 400, { error: e.message || 'Requête invalide' });
  }
});

server.listen(PORT, () => console.log(`Réveilleur actif sur le port ${PORT} — ${apps.length} application(s)`));

async function shutdown() {
  clearTimeout(saveTimer); saveNow();
  if (REMOTE && remoteReady) { try { await remoteFetch('PUT', { value: snapshot() }, 6_000); } catch {} }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('unhandledRejection', e => console.error('Rejet non géré :', e));
