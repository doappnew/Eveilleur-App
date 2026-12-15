'use strict';
/**
 * Réveilleur — garde les applications de chaque utilisateur éveillées.
 * Multi-comptes, aucune dépendance externe (Node 18+).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');

// ---------- Configuration ----------
const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const PORT = int(process.env.PORT, 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const CONTACT_EMAIL = (process.env.CONTACT_EMAIL || '').trim();
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('rv-session:' + ADMIN_PASSWORD).digest('hex');
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const AI_ON = !!(GEMINI_API_KEY || ANTHROPIC_API_KEY);
const AI_MODEL = process.env.AI_MODEL || 'claude-haiku-5-5';
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_TARGETS === '1'; // tests locaux uniquement
const STORE_URL = process.env.STORE_URL || '';
const STORE_SECRET = process.env.STORE_SECRET || '';
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'https://reveilleur.onrender.com';

// Capacité et quotas (réglables sans toucher au code)
const DEFAULT_MAX_APPS = int(process.env.DEFAULT_MAX_APPS, 5);   // applications par compte gratuit
const MAX_USERS = int(process.env.MAX_USERS, 2000);              // comptes au total
const MAX_TOTAL_APPS = int(process.env.MAX_TOTAL_APPS, 600);     // applications au total (capacité du serveur)
const SIGNUPS_OPEN = process.env.SIGNUPS_OPEN !== '0';

const MAX_CONCURRENCY = 8;
const REQUEST_TIMEOUT_MS = 90_000; // un démarrage à froid peut durer ~60 s
const RETRY_DELAYS_MS = [5_000, 15_000]; // 3 tentatives au total
const HISTORY_SIZE = 50;
const MAX_INTERVAL = 14; // Render endort après 15 min d'inactivité
const DEFAULT_INTERVAL = 10;
const DIAGNOSIS_AFTER_FAILURES = 3;
const REMINDER_MS = 3 * 3600_000;
const SESSION_DAYS = 180;

if (ADMIN_PASSWORD.length < 8) { console.error('ERREUR : définissez ADMIN_PASSWORD (8 caractères minimum).'); process.exit(1); }
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ADMIN_EMAIL)) { console.error('ERREUR : définissez ADMIN_EMAIL (adresse e-mail de l\'administrateur).'); process.exit(1); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64u = buf => Buffer.from(buf).toString('base64url');
const unb64u = str => Buffer.from(str, 'base64url');

// ---------- Comptes et stockage ----------
// Un compte = une ligne « usr-<id> » dans Supabase : identité + applications + appareils.
fs.mkdirSync(DATA_DIR, { recursive: true });
const DATA_FILE = path.join(DATA_DIR, 'users.json');
const REMOTE = !!(STORE_URL && STORE_SECRET);
const users = new Map();        // id -> compte
const byEmail = new Map();      // e-mail -> compte
const dirty = new Set(), removed = new Set();
let remoteReady = !REMOTE, ready = false, legacyState = null;

const record0 = ({ apps, subs, ...u }) => ({ ...u, apps: apps.map(({ _running, ...a }) => a), subs });
function register(u) { u.apps = u.apps || []; u.subs = u.subs || []; u.ver = u.ver || 0; users.set(u.id, u); byEmail.set(u.email, u); }

// --- persistance
async function remoteCall(method, query, body, timeout = 15_000) {
  const res = await fetch(STORE_URL + '?' + query, {
    method, headers: { 'x-store-secret': STORE_SECRET, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error('stockage HTTP ' + res.status);
  return res.json();
}
let flushTimer = null, flushing = false;
function touch(u) { dirty.add(u.id); scheduleFlush(); }
function scheduleFlush(delay) {
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushTimer = null; flush().catch(e => console.error('Sauvegarde :', e.message)); }, delay ?? (REMOTE ? 4_000 : 500));
}
async function flush(timeout) {
  while (flushing) await sleep(30); // attend la fin d'une sauvegarde en cours
  flushing = true;
  try {
    if (!REMOTE) {
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ users: [...users.values()].map(record0) })); fs.renameSync(tmp, DATA_FILE);
      dirty.clear(); removed.clear(); return;
    }
    if (!remoteReady) { scheduleFlush(30_000); return; } // jamais d'écriture avant d'avoir lu avec succès
    for (const id of [...dirty]) {
      dirty.delete(id); const u = users.get(id); if (!u) continue;
      try { await remoteCall('PUT', 'key=usr-' + id, { value: record0(u) }, timeout); }
      catch (e) { dirty.add(id); console.error('Sauvegarde Supabase échouée :', e.message); scheduleFlush(30_000); }
    }
    for (const id of [...removed]) {
      try { await remoteCall('DELETE', 'key=usr-' + id, null, timeout); removed.delete(id); }
      catch (e) { console.error('Suppression Supabase échouée :', e.message); scheduleFlush(30_000); }
    }
  } finally { flushing = false; }
}
async function loadAll() {
  if (!REMOTE) {
    try {
      const j = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      for (const u of j.users || []) register(u);
    } catch (e) { if (e.code !== 'ENOENT') { try { fs.copyFileSync(DATA_FILE, DATA_FILE + '.corrompu-' + Date.now()); } catch {} console.error('Lecture impossible :', e.message); } }
    try { const old = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'apps.json'), 'utf8')); legacyState = Array.isArray(old) ? { apps: old } : old; } catch {}
    return;
  }
  for (;;) {
    try {
      const { rows } = await remoteCall('GET', 'prefix=usr-');
      for (const r of rows) if (r.value && r.value.id && r.value.email) register(r.value);
      try { const { value } = await remoteCall('GET', 'key=state'); if (value && !value.migrated) legacyState = value; } catch {}
      remoteReady = true; console.log(`Supabase : ${users.size} compte(s) chargé(s)`); return;
    } catch (e) { console.error('Chargement Supabase impossible (nouvel essai dans 10 s) :', e.message); await sleep(10_000); }
  }
}

// --- mots de passe (scrypt) et sessions
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => e ? rej(e) : res(k)));
async function hashPassword(pw) { const salt = crypto.randomBytes(16); return 's1$' + b64u(salt) + '$' + b64u(await scrypt(pw, salt)); }
async function verifyPassword(pw, stored) {
  try { const [, s, h] = stored.split('$'); const k = await scrypt(pw, unb64u(s)); const want = unb64u(h); return k.length === want.length && crypto.timingSafeEqual(k, want); }
  catch { return false; }
}
let DUMMY_HASH = null;
const hmac = s => crypto.createHmac('sha256', SESSION_SECRET).update(s).digest('hex');
function makeSession(u) { const body = `${u.id}.${Date.now() + SESSION_DAYS * 86400_000}.${u.ver}`; return body + '.' + hmac(body); }
function sessionUser(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)rv_sess=([0-9a-f-]{36})\.(\d+)\.(\d+)\.([0-9a-f]{64})/);
  if (!m || Number(m[2]) < Date.now()) return null;
  const want = hmac(`${m[1]}.${m[2]}.${m[3]}`);
  if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[4]))) return null;
  const u = users.get(m[1]);
  return u && !u.disabled && u.ver === Number(m[3]) ? u : null;
}
const cookieFlags = req => 'Path=/; HttpOnly; SameSite=Strict' + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
const setSession = (req, u) => ({ 'Set-Cookie': `rv_sess=${makeSession(u)}; Max-Age=${SESSION_DAYS * 86400}; ${cookieFlags(req)}` });

// --- limites de requêtes (en mémoire)
const buckets = new Map();
function hit(name, key, windowMs) { // enregistre un événement et renvoie le nombre d'événements dans la fenêtre
  const k = name + '|' + key, now = Date.now();
  const arr = (buckets.get(k) || []).filter(t => now - t < windowMs); arr.push(now); buckets.set(k, arr); return arr.length;
}
const count = (name, key, windowMs) => (buckets.get(name + '|' + key) || []).filter(t => Date.now() - t < windowMs).length;
setInterval(() => { const now = Date.now(); for (const [k, v] of buckets) if (!v.length || now - v[v.length - 1] > 3600_000) buckets.delete(k); }, 600_000).unref();
const clientIp = req => req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress || '?';

// --- compte administrateur et migration de l'ancien état
async function ensureAdmin() {
  let a = byEmail.get(ADMIN_EMAIL);
  if (!a) {
    a = { id: crypto.randomUUID(), email: ADMIN_EMAIL, hash: await hashPassword(ADMIN_PASSWORD), plan: 'admin', maxApps: 5000, isAdmin: true, disabled: false, createdAt: Date.now(), ver: 0, apps: [], subs: [] };
    register(a); touch(a); console.log('Compte administrateur créé :', ADMIN_EMAIL);
  } else if (!(await verifyPassword(ADMIN_PASSWORD, a.hash))) { // ADMIN_PASSWORD fait foi : moyen de récupération
    a.hash = await hashPassword(ADMIN_PASSWORD); a.ver++; touch(a); console.log('Mot de passe administrateur mis à jour depuis ADMIN_PASSWORD');
  }
  if (!a.isAdmin) { a.isAdmin = true; a.plan = 'admin'; a.maxApps = Math.max(a.maxApps, 5000); touch(a); }
  return a;
}
let legacyMigrated = false;
async function migrateLegacy(admin) {
  if (!legacyState) return;
  const incoming = Array.isArray(legacyState) ? legacyState : (legacyState.apps || []);
  let n = 0;
  for (const ra of incoming) if (ra && ra.url && !admin.apps.some(a => a.url === ra.url)) { delete ra._running; admin.apps.push(ra); n++; }
  for (const s of (legacyState.subs || [])) if (s && s.endpoint && !admin.subs.some(x => x.endpoint === s.endpoint)) admin.subs.push(s);
  if (n || (legacyState.subs || []).length) { touch(admin); console.log(`Migration : ${n} application(s) rattachée(s) au compte administrateur`); }
  legacyMigrated = !!REMOTE;
  legacyState = null;
}
function seedFromEnv(admin) { // APPS="https://a.exemple.com, https://b.exemple.com" -> compte administrateur
  let added = 0;
  for (const raw of (process.env.APPS || '').split(/[\s,;]+/).filter(Boolean)) {
    let u; try { u = new URL(raw); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || admin.apps.some(a => a.url === u.toString())) continue;
    admin.apps.push(newApp(u.hostname, u.toString(), DEFAULT_INTERVAL)); added++;
  }
  if (added) { touch(admin); console.log(added + ' application(s) ajoutée(s) depuis APPS'); }
}
const newApp = (name, url, intervalMin) => ({ id: crypto.randomUUID(), name, url, intervalMin, enabled: true, createdAt: Date.now(),
  status: 'pending', lastCheck: 0, totalChecks: 0, upChecks: 0, consecutiveFailures: 0, history: [] });
const totalApps = () => { let n = 0; for (const u of users.values()) n += u.apps.length; return n; };

// ---------- Sécurité des cibles (anti-SSRF) ----------
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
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
  const asPub = ecdh.getPublicKey(), secret = ecdh.computeSecret(uaPub);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const data = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(JSON.stringify(payload)), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([65]), asPub, data]);
}
async function sendPush(u, sub, payload) {
  if (!VAPID) return 'off';
  try {
    await assertPublicTarget(sub.endpoint);
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: { Authorization: vapidHeader(sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
      body: encryptPayload(sub, payload), signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404 || res.status === 410) { u.subs = u.subs.filter(x => x !== sub); touch(u); return 'gone'; }
    if (!res.ok) { console.error('Push refusé (' + new URL(sub.endpoint).host + ') HTTP ' + res.status); return 'error'; }
    return 'ok';
  } catch (e) { console.error('Push impossible :', e.message); return 'error'; }
}
async function notifyUser(u, payload) {
  const out = { sent: 0, failed: 0 };
  for (const sub of [...u.subs]) (await sendPush(u, sub, payload)) === 'ok' ? out.sent++ : out.failed++;
  return out;
}
const dur = ms => { const m = Math.round(ms / 60000); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0'); };

// ---------- Ping ----------
async function pingOnce(urlStr) {
  let current = urlStr; const t0 = Date.now();
  for (let hop = 0; hop <= 5; hop++) {
    await assertPublicTarget(current);
    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(current, { method: 'GET', redirect: 'manual', signal: ctrl.signal, headers: { 'User-Agent': 'Reveilleur/1.0 (keep-alive)', 'Accept': '*/*' } });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        current = new URL(res.headers.get('location'), current).toString(); try { await res.body?.cancel(); } catch {} continue;
      }
      try { await res.body?.cancel(); } catch {}
      return { code: res.status, ms: Date.now() - t0 };
    } finally { clearTimeout(timer); }
  }
  throw new Error('Trop de redirections');
}
const isAwake = code => code < 500; // une réponse HTTP < 500 prouve que l'application est réveillée

async function checkApp(u, a) {
  if (a._running) return;
  a._running = true;
  const checkedUrl = a.url; let result = null;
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
    if (a.url === checkedUrl) record(u, a, result);
  } finally { a._running = false; }
  if (a.url === checkedUrl && u.isAdmin && !result.ok && a.consecutiveFailures === DIAGNOSIS_AFTER_FAILURES) diagnose(u, a).catch(() => {});
}
function record(u, a, r) {
  const now = Date.now(), prev = a.status;
  a.lastCheck = now; a.totalChecks = (a.totalChecks || 0) + 1;
  if (r.ok) { a.upChecks = (a.upChecks || 0) + 1; a.consecutiveFailures = 0; a.status = 'up'; a.diagnosis = null; }
  else { a.consecutiveFailures = (a.consecutiveFailures || 0) + 1; a.status = 'down'; }
  a.lastCode = r.code; a.lastLatency = r.ms; a.lastError = r.err;
  console.log(`[contrôle] ${a.url} -> ${r.ok ? 'EN ÉVEIL' : 'PANNE'} code=${r.code} ${r.ms ?? '-'}ms${r.err ? ' erreur=' + r.err : ''}`);
  a.history = (a.history || []); a.history.push({ t: now, ok: r.ok, code: r.code, ms: r.ms, err: r.err });
  if (a.history.length > HISTORY_SIZE) a.history = a.history.slice(-HISTORY_SIZE);
  // Alertes : panne confirmée (3 tentatives), retour à la normale, rappel toutes les 3 h
  if (!r.ok && prev !== 'down') {
    a.downSince = now; a.lastNotified = now; a.notifiedDown = true;
    notifyUser(u, { kind: 'down', tag: a.id, url: '/app', title: '⚠️ ' + a.name + ' ne répond pas', body: (r.err || 'Aucune réponse') + '. Réveilleur continue d\'essayer.' }).catch(() => {});
  } else if (!r.ok && now - (a.lastNotified || 0) >= REMINDER_MS) {
    a.lastNotified = now;
    notifyUser(u, { kind: 'down', tag: a.id, url: '/app', title: '⚠️ ' + a.name + ' est toujours en panne', body: 'En panne depuis ' + dur(now - (a.downSince || now)) + '.' }).catch(() => {});
  } else if (r.ok && prev === 'down') {
    if (a.notifiedDown) notifyUser(u, { kind: 'up', tag: a.id, url: '/app', title: '✅ ' + a.name + ' est de nouveau éveillée', body: 'Elle a été en panne pendant ' + dur(now - (a.downSince || now)) + '.' }).catch(() => {});
    a.notifiedDown = false; a.downSince = null;
  }
  touch(u);
}
async function diagnose(u, a) { // réservé au compte administrateur (consomme votre clé API)
  if (!AI_ON) return;
  const recent = (a.history || []).slice(-6).map(h => `${new Date(h.t).toISOString()} ok=${h.ok} code=${h.code} ms=${h.ms} erreur=${h.err || '-'}`).join('\n');
  const prompt = `Tu es un assistant DevOps. Une application web ne répond plus malgré des appels réguliers.\nURL : ${a.url}\nDerniers contrôles :\n${recent}\n\nEn français, en 4 phrases maximum, donne les causes les plus probables et les vérifications à faire en priorité (hébergeur, logs, variables d'environnement, base de données, quota gratuit). Sois concret.`;
  try {
    let text = '';
    if (GEMINI_API_KEY) {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`, {
        method: 'POST', headers: { 'x-goog-api-key': GEMINI_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 600, temperature: 0.3 } }), signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error('Gemini HTTP ' + res.status);
      const j = await res.json();
      text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
    } else {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: AI_MODEL, max_tokens: 400, messages: [{ role: 'user', content: prompt }] }), signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      text = j.content?.[0]?.text || '';
    }
    a.diagnosis = text.trim().slice(0, 1500) || null; a.diagnosisAt = Date.now(); touch(u);
  } catch (e) { console.error('Diagnostic IA indisponible :', e.message); }
}

// ---------- Planificateur ----------
let active = 0;
async function tick() {
  if (!ready) return;
  const now = Date.now(), due = [];
  for (const u of users.values()) {
    if (u.disabled) continue;
    for (const a of u.apps) if (a.enabled && !a._running && now - (a.lastCheck || 0) >= a.intervalMin * 60_000) due.push([u, a]);
  }
  due.sort((x, y) => (x[1].lastCheck || 0) - (y[1].lastCheck || 0));
  for (const [u, a] of due) {
    if (active >= MAX_CONCURRENCY) break;
    active++;
    checkApp(u, a).catch(e => console.error('Contrôle en erreur :', e.message)).finally(() => { active--; });
  }
}
setInterval(() => tick().catch(() => {}), 5_000);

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
const meView = u => ({ email: u.email, plan: u.plan, maxApps: u.maxApps, usedApps: u.apps.length, isAdmin: !!u.isAdmin });

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, {
    'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    ...extra,
  });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
const redirect = (res, to, extra = {}) => send(res, 302, '', 'text/plain; charset=utf-8', { Location: to, ...extra });
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 10_000) { reject(new Error('Corps trop volumineux')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(new Error('JSON invalide')); } });
    req.on('error', reject);
  });
}
const cleanName = s => String(s || '').trim().replace(/[\u0000-\u001f]/g, '').slice(0, 80);
const cleanInterval = (n, u) => Math.min(MAX_INTERVAL, Math.max(u.isAdmin ? 1 : 5, Math.round(Number(n)) || DEFAULT_INTERVAL));
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const html = file => fs.readFileSync(path.join(__dirname, 'public', file), 'utf8').replaceAll('{{CONTACT}}', CONTACT_EMAIL ? 'Contact : ' + esc(CONTACT_EMAIL) : '');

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
const PAGES = { '/conditions': 'conditions.html', '/confidentialite': 'confidentialite.html' };
const validEmail = e => typeof e === 'string' && e.length <= 254 && /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'), p = url.pathname, ip = clientIp(req);

    if (p === '/health') return send(res, 200, { ok: true, ready, accounts: users.size, apps: totalApps(), uptimeSec: Math.round(process.uptime()) });
    if (req.method === 'GET' && STATIC[p]) {
      const [file, type, age] = STATIC[p];
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', file)), type, { 'Cache-Control': 'public, max-age=' + age });
    }
    if (hit('req', ip, 60_000) > 600) return send(res, 429, { error: 'Trop de requêtes, patientez une minute' });
    if (req.method === 'GET' && PAGES[p]) return send(res, 200, html(PAGES[p]), 'text/html; charset=utf-8');
    if (!ready) return p.startsWith('/api/') || req.method !== 'GET'
      ? send(res, 503, { error: 'Le service démarre, réessayez dans quelques secondes' })
      : send(res, 503, '<meta charset="utf-8"><meta http-equiv="refresh" content="5"><body style="font:16px system-ui;background:#090d26;color:#f4f1ff;display:grid;place-items:center;min-height:100vh;text-align:center">Réveilleur démarre… la page se rechargera toute seule.', 'text/html; charset=utf-8', { 'Retry-After': '5' });

    const me = sessionUser(req);

    // --- pages publiques
    if (req.method === 'GET' && p === '/') return me ? redirect(res, '/app') : send(res, 200, html('landing.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && p === '/login') return me ? redirect(res, '/app') : send(res, 200, html('login.html'), 'text/html; charset=utf-8');

    // --- inscription / connexion
    if (p === '/api/signup' && req.method === 'POST') {
      if (!SIGNUPS_OPEN) return send(res, 403, { error: 'Les inscriptions sont fermées pour le moment' });
      if (count('signup', ip, 3600_000) >= 5 || hit('signup-try', ip, 3600_000) > 40) return send(res, 429, { error: 'Trop d\'inscriptions depuis cette connexion, réessayez dans une heure' });
      const b = await readJson(req);
      if (b.website) return send(res, 400, { error: 'Requête refusée' }); // champ piège pour les robots
      const email = String(b.email || '').trim().toLowerCase();
      if (!validEmail(email)) return send(res, 400, { error: 'Adresse e-mail invalide' });
      if (typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 200) return send(res, 400, { error: 'Le mot de passe doit contenir au moins 8 caractères' });
      if (b.accept !== true) return send(res, 400, { error: 'Vous devez accepter les conditions d\'utilisation' });
      if (users.size >= MAX_USERS) return send(res, 503, { error: 'Le service est complet pour le moment' });
      if (byEmail.has(email)) return send(res, 409, { error: 'Un compte existe déjà avec cette adresse e-mail' });
      const u = { id: crypto.randomUUID(), email, hash: await hashPassword(b.password), plan: 'gratuit', maxApps: DEFAULT_MAX_APPS, isAdmin: false, disabled: false, createdAt: Date.now(), ver: 0, apps: [], subs: [] };
      register(u); touch(u); hit('signup', ip, 3600_000); await flush();
      return send(res, 201, { ok: true }, 'application/json; charset=utf-8', setSession(req, u));
    }
    if (p === '/login' && req.method === 'POST') {
      const b = await readJson(req), email = String(b.email || '').trim().toLowerCase();
      if (count('fail-ip', ip, 900_000) >= 10 || count('fail-mail', email, 900_000) >= 10) return send(res, 429, { error: 'Trop de tentatives, réessayez dans 15 minutes' });
      const u = byEmail.get(email);
      DUMMY_HASH = DUMMY_HASH || await hashPassword(crypto.randomBytes(8).toString('hex'));
      const ok = await verifyPassword(String(b.password || '').slice(0, 200), u ? u.hash : DUMMY_HASH);
      if (!u || !ok || u.disabled) {
        hit('fail-ip', ip, 900_000); hit('fail-mail', email, 900_000);
        return send(res, u && u.disabled && ok ? 403 : 401, { error: u && u.disabled && ok ? 'Ce compte est suspendu' : 'E-mail ou mot de passe incorrect' });
      }
      buckets.delete('fail-mail|' + email);
      return send(res, 200, { ok: true }, 'application/json; charset=utf-8', setSession(req, u));
    }
    if (p === '/logout' && req.method === 'POST') return send(res, 200, { ok: true }, 'application/json; charset=utf-8', { 'Set-Cookie': `rv_sess=; Max-Age=0; ${cookieFlags(req)}` });

    // --- à partir d'ici : compte connecté obligatoire
    if (!me) return p.startsWith('/api/') ? send(res, 401, { error: 'Session expirée' }) : redirect(res, '/login');
    if (req.method === 'GET' && (p === '/app' || p === '/index.html')) return send(res, 200, html('index.html'), 'text/html; charset=utf-8');

    if (req.method === 'GET' && p === '/api/apps') {
      return send(res, 200, { apps: me.apps.map(publicView), aiEnabled: AI_ON && !!me.isAdmin, me: meView(me),
        push: { available: !!VAPID, publicKey: VAPID ? VAPID.pub : null, devices: me.subs.length } });
    }
    if (req.method === 'POST' && p === '/api/apps') {
      if (me.apps.length >= me.maxApps) return send(res, 403, { error: `Limite de votre forfait atteinte (${me.maxApps} application${me.maxApps > 1 ? 's' : ''})` });
      if (totalApps() >= MAX_TOTAL_APPS) return send(res, 503, { error: 'Le service a atteint sa capacité pour le moment, réessayez plus tard' });
      const b = await readJson(req);
      const u = await assertPublicTarget(String(b.url || '').trim()), normalized = u.toString();
      if (me.apps.some(a => a.url === normalized)) return send(res, 409, { error: 'Cette adresse est déjà enregistrée' });
      const a = newApp(cleanName(b.name) || u.hostname, normalized, cleanInterval(b.intervalMin, me));
      me.apps.push(a); touch(me); setTimeout(() => tick().catch(() => {}), 100);
      return send(res, 201, publicView(a));
    }
    const m = p.match(/^\/api\/apps\/([0-9a-f-]{36})(\/check)?$/);
    if (m) {
      const a = me.apps.find(x => x.id === m[1]);
      if (!a) return send(res, 404, { error: 'Introuvable' });
      if (m[2] && req.method === 'POST') {
        if (hit('manual', me.id, 60_000) > 20) return send(res, 429, { error: 'Trop de réveils manuels, patientez une minute' });
        if (!a._running) checkApp(me, a).catch(() => {});
        return send(res, 202, { ok: true });
      }
      if (req.method === 'DELETE') { me.apps = me.apps.filter(x => x !== a); touch(me); return send(res, 200, { ok: true }); }
      if (req.method === 'PATCH') {
        const b = await readJson(req);
        if (typeof b.enabled === 'boolean') { a.enabled = b.enabled; if (b.enabled) a.lastCheck = 0; }
        if (b.intervalMin !== undefined) a.intervalMin = cleanInterval(b.intervalMin, me);
        if (b.name !== undefined) a.name = cleanName(b.name) || a.name;
        if (b.url !== undefined) {
          const n = (await assertPublicTarget(String(b.url).trim())).toString();
          if (n !== a.url) {
            if (me.apps.some(x => x !== a && x.url === n)) return send(res, 409, { error: 'Cette adresse est déjà enregistrée' });
            Object.assign(a, { url: n, status: 'pending', lastCheck: 0, totalChecks: 0, upChecks: 0, consecutiveFailures: 0, history: [],
              lastCode: null, lastLatency: null, lastError: null, diagnosis: null, notifiedDown: false, downSince: null });
            setTimeout(() => tick().catch(() => {}), 100);
          }
        }
        touch(me);
        return send(res, 200, publicView(a));
      }
    }

    // --- notifications du compte
    if (p === '/api/push/subscribe' && req.method === 'POST') {
      if (!VAPID) return send(res, 400, { error: 'Les notifications ne sont pas configurées sur le serveur' });
      const b = await readJson(req), sb = b.subscription || {};
      if (typeof sb.endpoint !== 'string' || !(ALLOW_PRIVATE ? /^https?:\/\// : /^https:\/\//).test(sb.endpoint) || sb.endpoint.length > 700 ||
          typeof sb.keys?.p256dh !== 'string' || typeof sb.keys?.auth !== 'string') return send(res, 400, { error: 'Abonnement invalide' });
      await assertPublicTarget(sb.endpoint);
      for (const other of users.values()) if (other !== me && other.subs.some(x => x.endpoint === sb.endpoint)) { other.subs = other.subs.filter(x => x.endpoint !== sb.endpoint); touch(other); } // un appareil = un compte
      const entry = { endpoint: sb.endpoint, keys: { p256dh: sb.keys.p256dh, auth: sb.keys.auth }, device: String(b.device || 'Appareil').slice(0, 60), createdAt: Date.now() };
      const idx = me.subs.findIndex(x => x.endpoint === entry.endpoint);
      if (idx >= 0) { entry.createdAt = me.subs[idx].createdAt; me.subs[idx] = entry; } else { if (me.subs.length >= 10) me.subs.shift(); me.subs.push(entry); }
      touch(me);
      return send(res, 200, { ok: true, devices: me.subs.length });
    }
    if (p === '/api/push/unsubscribe' && req.method === 'POST') {
      const b = await readJson(req); me.subs = me.subs.filter(x => x.endpoint !== b.endpoint); touch(me);
      return send(res, 200, { ok: true, devices: me.subs.length });
    }
    if (p === '/api/push/test' && req.method === 'POST') {
      if (!VAPID) return send(res, 400, { error: 'Les notifications ne sont pas configurées sur le serveur' });
      if (hit('pushtest', me.id, 60_000) > 5) return send(res, 429, { error: 'Trop de tests, patientez une minute' });
      const out = await notifyUser(me, { kind: 'test', tag: 'test', url: '/app', title: '🔔 Notification de test', body: 'Tout fonctionne : vous serez prévenu ici dès qu\'une application ne répond plus.' });
      return send(res, 200, { ...out, devices: me.subs.length });
    }

    // --- gestion du compte
    if (p === '/api/account/password' && req.method === 'POST') {
      const b = await readJson(req);
      if (!(await verifyPassword(String(b.current || '').slice(0, 200), me.hash))) return send(res, 403, { error: 'Mot de passe actuel incorrect' });
      if (typeof b.next !== 'string' || b.next.length < 8 || b.next.length > 200) return send(res, 400, { error: 'Le nouveau mot de passe doit contenir au moins 8 caractères' });
      me.hash = await hashPassword(b.next); me.ver++; touch(me);
      return send(res, 200, { ok: true }, 'application/json; charset=utf-8', setSession(req, me));
    }
    if (p === '/api/account/delete' && req.method === 'POST') {
      const b = await readJson(req);
      if (me.isAdmin) return send(res, 403, { error: 'Le compte administrateur ne peut pas être supprimé ici' });
      if (!(await verifyPassword(String(b.password || '').slice(0, 200), me.hash))) return send(res, 403, { error: 'Mot de passe incorrect' });
      users.delete(me.id); byEmail.delete(me.email); dirty.delete(me.id); removed.add(me.id); await flush();
      return send(res, 200, { ok: true }, 'application/json; charset=utf-8', { 'Set-Cookie': `rv_sess=; Max-Age=0; ${cookieFlags(req)}` });
    }

    // --- administration
    if (p.startsWith('/api/admin/')) {
      if (!me.isAdmin) return send(res, 403, { error: 'Réservé à l\'administrateur' });
      if (p === '/api/admin/overview' && req.method === 'GET') {
        return send(res, 200, { totalApps: totalApps(), maxTotalApps: MAX_TOTAL_APPS, maxUsers: MAX_USERS, signupsOpen: SIGNUPS_OPEN,
          users: [...users.values()].sort((a, b) => b.createdAt - a.createdAt).map(u => ({ id: u.id, email: u.email, plan: u.plan, maxApps: u.maxApps, apps: u.apps.length,
            down: u.apps.filter(a => a.status === 'down').length, devices: u.subs.length, createdAt: u.createdAt, disabled: !!u.disabled, isAdmin: !!u.isAdmin })) });
      }
      const am = p.match(/^\/api\/admin\/users\/([0-9a-f-]{36})$/);
      if (am) {
        const t = users.get(am[1]); if (!t) return send(res, 404, { error: 'Introuvable' });
        if (req.method === 'DELETE') {
          if (t === me) return send(res, 400, { error: 'Vous ne pouvez pas supprimer votre propre compte' });
          users.delete(t.id); byEmail.delete(t.email); dirty.delete(t.id); removed.add(t.id); await flush(); return send(res, 200, { ok: true });
        }
        if (req.method === 'PATCH') {
          const b = await readJson(req);
          if (b.plan !== undefined) t.plan = String(b.plan).slice(0, 20) || t.plan;
          if (b.maxApps !== undefined) t.maxApps = Math.min(5000, Math.max(0, int(b.maxApps, t.maxApps)));
          if (typeof b.disabled === 'boolean' && t !== me) { t.disabled = b.disabled; if (b.disabled) t.ver++; }
          if (typeof b.password === 'string' && b.password.length >= 8 && b.password.length <= 200) { t.hash = await hashPassword(b.password); t.ver++; }
          touch(t); return send(res, 200, { ok: true });
        }
      }
    }
    send(res, 404, { error: 'Introuvable' });
  } catch (e) {
    send(res, 400, { error: e.message || 'Requête invalide' });
  }
});

server.listen(PORT, () => console.log(`Réveilleur actif sur le port ${PORT}`));

(async () => {
  await loadAll();
  const admin = await ensureAdmin();
  await migrateLegacy(admin);
  seedFromEnv(admin);
  await flush();
  if (legacyMigrated && !dirty.size) { try { await remoteCall('PUT', 'key=state', { value: { migrated: true, at: Date.now() } }); console.log('Ancien état marqué comme migré'); } catch (e) { console.error('Marquage migration :', e.message); } }
  ready = true;
  console.log(`Prêt : ${users.size} compte(s), ${totalApps()} application(s)`);
  setTimeout(() => tick().catch(() => {}), 500);
})().catch(e => { console.error('Démarrage impossible :', e); process.exit(1); });

async function shutdown() {
  clearTimeout(flushTimer);
  try { await flush(6_000); } catch {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('unhandledRejection', e => console.error('Rejet non géré :', e));
