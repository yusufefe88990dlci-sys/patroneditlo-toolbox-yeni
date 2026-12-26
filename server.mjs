
import { createServer } from 'node:http';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { extname, basename } from 'node:path';
import { modelAvailable, separateWithModel, getModelResult, getModelStatus } from './vocal-service.mjs';
import { getContent, saveContent } from './content-store.mjs';
import { listMedia, readMedia, saveMedia, usesPersistentMedia } from './media-store.mjs';
import {
  ADMIN_SESSION_COOKIE_NAME,
  ADMIN_SESSION_TTL_MS,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  authenticateUser,
  changeAdminPassword,
  deleteAdminSession,
  deleteAllSessionsForUser,
  deleteSession,
  deleteUserById,
  ensureAdminPasswordInitialized,
  getAdminStats,
  getSessionUser,
  isValidAdminSession,
  listAllUsers,
  normalizeEmail,
  registerUser,
  verifyAdminLogin,
} from './auth-store.mjs';

const appPage = new URL('./index-patroneditlo-guncel.html', import.meta.url);
const loginPage = new URL('./login.html', import.meta.url);
const adminLoginPage = new URL('./admin-login.html', import.meta.url);
const adminPanelPage = new URL('./admin.html', import.meta.url);
const mediaInData = process.env.MEDIA_IN_DATA === '1';
const fontDirectory = new URL(mediaInData ? './data/fonts/' : './fonts/', import.meta.url);
const sfxDirectory = new URL(mediaInData ? './data/sfx/' : './sfx/', import.meta.url);
const sfxListeners = new Set();

async function listLocalSfxFiles() {
  try {
    const entries = await readdir(sfxDirectory, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && /\.(mp3|wav|ogg|m4a|aac)$/i.test(entry.name))
      .map((entry) => ({
        file: entry.name,
        name: basename(entry.name, extname(entry.name)),
        url: '/sfx-files/' + encodeURIComponent(entry.name),
      })).sort((a, b) => a.name.localeCompare(b.name, 'tr'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function listLocalFontFiles() {
  try {
    const entries = await readdir(fontDirectory, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && /\.(ttf|otf|woff2?)$/i.test(entry.name))
      .map((entry) => ({
        file: entry.name,
        name: basename(entry.name, extname(entry.name)).replace(/[-_]/g, ' '),
        url: '/font-files/' + encodeURIComponent(entry.name),
      }));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function listFiles(kind) {
  const local = await (kind === 'sfx' ? listLocalSfxFiles() : listLocalFontFiles());
  const stored = (await listMedia(kind)).map(({ file }) => ({
    file,
    name: kind === 'font' ? basename(file, extname(file)).replace(/[-_]/g, ' ') : basename(file, extname(file)),
    url: `/${kind}-files/` + encodeURIComponent(file)
  }));
  const byName = new Map(local.map(item => [item.file, item]));
  stored.forEach(item => byName.set(item.file, item));
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, 'tr'));
}

const listSfxFiles = () => listFiles('sfx');
const listFontFiles = () => listFiles('font');

const MAX_BODY_BYTES = 64 * 1024;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_AUTH_ATTEMPTS_PER_IP = 20;
const MAX_LOGIN_ATTEMPTS_PER_EMAIL = 8;
const MAX_ADMIN_LOGIN_ATTEMPTS_PER_IP = 6;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
};

const ipAttempts = new Map();
const emailAttempts = new Map();
const adminIpAttempts = new Map();

function checkRateLimit(store, key, max, now = Date.now()) {
  const cutoff = now - RATE_WINDOW_MS;
  const list = (store.get(key) || []).filter((t) => t > cutoff);
  if (list.length >= max) {
    store.set(key, list);
    return false;
  }
  list.push(now);
  store.set(key, list);
  if (store.size > 5000) {
    for (const [k, v] of store) {
      if (!v.some((t) => t > cutoff)) store.delete(k);
    }
  }
  return true;
}

function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || process.env.COOKIE_SECURE === '1' || process.env.NODE_ENV === 'production';
}

function buildCookie(name, token, maxAgeSeconds, secure, path = '/') {
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
    `Path=${path}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function parseCookies(header) {
  const out = Object.create(null);
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const raw = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded && process.env.TRUST_PROXY === '1') {
    return String(forwarded).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin) return true;
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function send(res, req, status, headers, body) {
  const extra = {};
  if (isSecureRequest(req)) {
    extra['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  res.writeHead(status, { ...SECURITY_HEADERS, ...extra, ...headers });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function sendJson(res, req, status, data, extraHeaders = {}) {
  send(
    res,
    req,
    status,
    { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
    JSON.stringify(data),
  );
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('PAYLOAD_TOO_LARGE');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error('INVALID_JSON');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function isSafeHttpsUrl(value) {
  if (!value) return true;
  if (typeof value !== 'string' || value.length > 500) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

function isHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(value);
}

function validateAndSanitizeContent(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Geçersiz içerik verisi.' };
  }
  const rawLinks = body.links;
  if (!rawLinks || typeof rawLinks !== 'object') {
    return { ok: false, error: 'Bağlantılar alanı gerekli.' };
  }
  const links = {};
  for (const key of ['instagram', 'youtube', 'tiktok', 'discord']) {
    const v = String(rawLinks[key] || '').trim();
    if (!isSafeHttpsUrl(v)) {
      return { ok: false, error: `${key} bağlantısı https:// ile başlamalı.` };
    }
    links[key] = v;
  }

  if (!Array.isArray(body.presets) || body.presets.length > 100) {
    return { ok: false, error: 'Malzemeler listesi geçersiz (en fazla 100 kayıt).' };
  }
  const allowedTypes = new Set(['font', 'preset', 'overlay', 'sfx', 'pack']);
  const presets = [];
  for (const item of body.presets) {
    if (!item || typeof item !== 'object') {
      return { ok: false, error: 'Malzeme kaydı geçersiz.' };
    }
    const name = String(item.name || '').trim().slice(0, 80);
    const desc = String(item.desc || '').trim().slice(0, 240);
    const ext = String(item.ext || '').trim().slice(0, 16);
    const type = allowedTypes.has(item.type) ? item.type : 'preset';
    const url = String(item.url || '').trim();
    const c0 = Array.isArray(item.c) && isHexColor(item.c[0]) ? item.c[0] : '#485ba8';
    const c1 = Array.isArray(item.c) && isHexColor(item.c[1]) ? item.c[1] : '#2b355c';
    if (!name) return { ok: false, error: 'Her malzemenin bir adı olmalı.' };
    if (!isSafeHttpsUrl(url)) {
      return { ok: false, error: `"${name}" için bağlantı https:// ile başlamalı veya boş bırakılmalı.` };
    }
    presets.push({ name, desc, ext, type, url, c: [c0, c1] });
  }

  if (!Array.isArray(body.fonts) || body.fonts.length > 100) {
    return { ok: false, error: 'Font listesi geçersiz (en fazla 100 kayıt).' };
  }
  const fonts = [];
  const seenFonts = new Set();
  for (const f of body.fonts) {
    const clean = String(f || '').trim().slice(0, 60);
    if (!clean || seenFonts.has(clean.toLowerCase())) continue;
    seenFonts.add(clean.toLowerCase());
    fonts.push(clean);
  }
  if (fonts.length === 0) {
    return { ok: false, error: 'En az 1 font bulunmalı.' };
  }

  return { ok: true, content: { links, presets, fonts } };
}

async function getAuthContext(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME] || '';
  const user = await getSessionUser(token);
  const adminToken = cookies[ADMIN_SESSION_COOKIE_NAME] || '';
  const isAdmin = await isValidAdminSession(adminToken);
  return { token, user, adminToken, isAdmin };
}

const server = createServer(async (req, res) => {
  let path;
  try {
    path = new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return send(res, req, 400, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Geçersiz istek.');
  }

  const { token, user, adminToken, isAdmin } = await getAuthContext(req);
  const secure = isSecureRequest(req);

  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
    if (!isSameOrigin(req)) {
      return sendJson(res, req, 403, { error: 'İstek kaynağı doğrulanamadı.' });
    }
  }

  if (req.method === 'POST' && path === '/api/vocal-separate') {
    if (!user) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });
    try {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const id = await separateWithModel(req, user.id, params.get('name'), params.get('mode'));
      return sendJson(res, req, 200, { id });
    } catch (error) {
      return sendJson(res, req, error.status || 500, {
        error: error.status ? error.message : 'Model işlemi tamamlanamadı. Sunucu günlüklerini kontrol et.'
      });
    }
  }

  if (req.method === 'POST' && path === '/api/admin/font-file') {
    if (!isAdmin) return sendJson(res, req, 401, { error: 'Admin girişi gerekli.' });
    const params = new URL(req.url, 'http://localhost').searchParams;
    const name = (params.get('name') || '').trim();
    const extension = extname(params.get('file') || '').toLowerCase();
    if (!/^[\p{L}\p{N} _-]{1,60}$/u.test(name) || !['.ttf', '.otf', '.woff', '.woff2'].includes(extension)) {
      return sendJson(res, req, 400, { error: 'Geçerli bir font adı ve dosyası seçin.' });
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 20 * 1024 * 1024) return sendJson(res, req, 413, { error: 'Dosya en fazla 20 MB olabilir.' });
        chunks.push(chunk);
      }
      if (!size) return sendJson(res, req, 400, { error: 'Dosya boş.' });
      if (usesPersistentMedia()) {
        await saveMedia('font', name + extension, Buffer.concat(chunks));
      } else {
        if (process.env.RENDER) return sendJson(res, req, 503, { error: 'Kalıcı dosya deposu yapılandırılmamış.' });
        await mkdir(fontDirectory, { recursive: true });
        await writeFile(new URL(encodeURIComponent(name + extension), fontDirectory), Buffer.concat(chunks), { flag: 'wx' });
      }
      return sendJson(res, req, 201, { ok: true });
    } catch (error) {
      return sendJson(res, req, error.code === 'EEXIST' ? 409 : 500, {
        error: error.code === 'EEXIST' ? 'Bu isimde dosya zaten var.' : 'Font yüklenemedi.'
      });
    }
  }

  if (req.method === 'POST' && path === '/api/admin/sfx-file') {
    if (!isAdmin) return sendJson(res, req, 401, { error: 'Admin girişi gerekli.' });
    const params = new URL(req.url, 'http://localhost').searchParams;
    const name = (params.get('name') || '').trim();
    const extension = extname(params.get('file') || '').toLowerCase();
    if (!/^[\p{L}\p{N} _\-&().,+]{1,80}$/u.test(name) || !['.mp3', '.wav', '.ogg', '.m4a', '.aac'].includes(extension)) {
      return sendJson(res, req, 400, { error: 'Geçerli bir ses adı ve dosyası seçin.' });
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 25 * 1024 * 1024) return sendJson(res, req, 413, { error: 'Dosya en fazla 25 MB olabilir.' });
        chunks.push(chunk);
      }
      if (!size) return sendJson(res, req, 400, { error: 'Dosya boş.' });
      if (usesPersistentMedia()) {
        await saveMedia('sfx', name + extension, Buffer.concat(chunks));
      } else {
        if (process.env.RENDER) return sendJson(res, req, 503, { error: 'Kalıcı dosya deposu yapılandırılmamış.' });
        await mkdir(sfxDirectory, { recursive: true });
        await writeFile(new URL(encodeURIComponent(name + extension), sfxDirectory), Buffer.concat(chunks), { flag: 'wx' });
      }
      for (const listener of sfxListeners) listener.write('event: changed\ndata: updated\n\n');
      return sendJson(res, req, 201, { ok: true });
    } catch (error) {
      return sendJson(res, req, error.code === 'EEXIST' ? 409 : 500, {
        error: error.code === 'EEXIST' ? 'Bu isimde ses dosyası zaten var.' : 'Ses yüklenemedi.'
      });
    }
  }

  if (req.method === 'POST' && path === '/api/admin/login') {
    const ip = getClientIp(req);
    if (!checkRateLimit(adminIpAttempts, ip, MAX_ADMIN_LOGIN_ATTEMPTS_PER_IP)) {
      return sendJson(res, req, 429, { error: 'Çok fazla başarısız deneme. 15 dakika bekle.' });
    }
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, req, err.status || 400, { error: err.status === 413 ? 'İstek boyutu çok büyük.' : 'Geçersiz JSON verisi.' });
    }
    try {
      const result = await verifyAdminLogin(body.password);
      if (!result.ok) {
        return sendJson(res, req, result.status, { error: result.error });
      }
      adminIpAttempts.delete(ip);
      const cookie = buildCookie(ADMIN_SESSION_COOKIE_NAME, result.session.token, ADMIN_SESSION_TTL_MS / 1000, secure, '/');
      return sendJson(res, req, 200, { ok: true }, { 'Set-Cookie': cookie });
    } catch (err) {
      console.error('Admin login error:', err);
      return sendJson(res, req, 500, { error: 'Sunucu hatası oluştu.' });
    }
  }

  if (req.method === 'POST' && path === '/api/admin/logout') {
    if (adminToken) await deleteAdminSession(adminToken);
    return sendJson(res, req, 200, { ok: true }, { 'Set-Cookie': buildCookie(ADMIN_SESSION_COOKIE_NAME, '', 0, secure, '/') });
  }

  if (req.method === 'POST' && path === '/api/admin/password') {
    if (!isAdmin) return sendJson(res, req, 401, { error: 'Admin girişi gerekli.' });
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, req, err.status || 400, { error: 'Geçersiz istek.' });
    }
    try {
      const result = await changeAdminPassword(body.currentPassword, body.newPassword);
      if (!result.ok) return sendJson(res, req, result.status, { error: result.error });
      const cookie = buildCookie(ADMIN_SESSION_COOKIE_NAME, result.session.token, ADMIN_SESSION_TTL_MS / 1000, secure, '/');
      return sendJson(res, req, 200, { ok: true }, { 'Set-Cookie': cookie });
    } catch (err) {
      console.error('Admin password change error:', err);
      return sendJson(res, req, 500, { error: 'Şifre güncellenemedi.' });
    }
  }

  if (req.method === 'GET' && path === '/api/admin/overview') {
    if (!isAdmin) return sendJson(res, req, 401, { error: 'Admin girişi gerekli.' });
    try {
      return sendJson(res, req, 200, {
        stats: await getAdminStats(),
        content: await getContent(),
        users: await listAllUsers(),
      });
    } catch {
      return sendJson(res, req, 500, { error: 'Veriler yüklenemedi.' });
    }
  }

  if (req.method === 'PUT' && path === '/api/admin/content') {
    if (!isAdmin) return sendJson(res, req, 401, { error: 'Admin girişi gerekli.' });
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, req, err.status || 400, { error: err.status === 413 ? 'İstek boyutu çok büyük.' : 'Geçersiz JSON verisi.' });
    }
    const checked = validateAndSanitizeContent(body);
    if (!checked.ok) return sendJson(res, req, 400, { error: checked.error });
    try {
      await saveContent(checked.content);
      return sendJson(res, req, 200, { ok: true, content: checked.content });
    } catch {
      return sendJson(res, req, 500, { error: 'İçerik kaydedilemedi.' });
    }
  }

  const revokeMatch = req.method === 'POST' && path.match(/^\/api\/admin\/users\/(\d+)\/revoke$/);
  if (revokeMatch) {
    if (!isAdmin) return sendJson(res, req, 401, { error: 'Admin girişi gerekli.' });
    await deleteAllSessionsForUser(Number(revokeMatch[1]));
    return sendJson(res, req, 200, { ok: true });
  }

  const deleteUserMatch = req.method === 'DELETE' && path.match(/^\/api\/admin\/users\/(\d+)$/);
  if (deleteUserMatch) {
    if (!isAdmin) return sendJson(res, req, 401, { error: 'Admin girişi gerekli.' });
    const deleted = await deleteUserById(Number(deleteUserMatch[1]));
    if (!deleted) return sendJson(res, req, 404, { error: 'Kullanıcı bulunamadı.' });
    return sendJson(res, req, 200, { ok: true });
  }

  if (req.method === 'POST') {
    if (path === '/api/auth/register' || path === '/api/auth/login') {
      const ip = getClientIp(req);
      if (!checkRateLimit(ipAttempts, ip, MAX_AUTH_ATTEMPTS_PER_IP)) {
        return sendJson(res, req, 429, { error: 'Çok fazla deneme yapıldı. Lütfen biraz bekle.' });
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        if (err && err.status === 413) {
          return sendJson(res, req, 413, { error: 'İstek boyutu çok büyük.' });
        }
        return sendJson(res, req, 400, { error: 'Geçersiz JSON verisi.' });
      }

      if (path === '/api/auth/login') {
        const emailKey = normalizeEmail(body.email);
        if (emailKey && !checkRateLimit(emailAttempts, emailKey, MAX_LOGIN_ATTEMPTS_PER_EMAIL)) {
          return sendJson(res, req, 429, { error: 'Bu hesap için çok fazla deneme yapıldı. Biraz bekle.' });
        }
      }

      try {
        const result = path === '/api/auth/register'
          ? await registerUser(body)
          : await authenticateUser(body);

        if (!result.ok) {
          return sendJson(res, req, result.status, { error: result.error });
        }
        if (path === '/api/auth/login') {
          emailAttempts.delete(normalizeEmail(body.email));
        }

        const cookie = buildCookie(SESSION_COOKIE_NAME, result.session.token, SESSION_TTL_MS / 1000, secure);
        return sendJson(res, req, path === '/api/auth/register' ? 201 : 200, { user: result.user }, { 'Set-Cookie': cookie });
      } catch (err) {
        console.error('Auth error:', err);
        return sendJson(res, req, 500, { error: 'Sunucu hatası oluştu.' });
      }
    }

    if (path === '/api/auth/logout') {
      if (token) await deleteSession(token);
      return sendJson(res, req, 200, { ok: true }, { 'Set-Cookie': buildCookie(SESSION_COOKIE_NAME, '', 0, secure) });
    }

    return sendJson(res, req, 404, { error: 'Bulunamadı.' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, req, 405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD, POST, PUT, DELETE' }, 'Yöntem desteklenmiyor.');
  }

  if (path === '/api/auth/me') {
    if (!user) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });
    return sendJson(res, req, 200, { user });
  }

  if (path === '/api/site') {
    if (!user) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });
    try {
      return sendJson(res, req, 200, await getContent());
    } catch {
      return sendJson(res, req, 500, { error: 'İçerik yüklenemedi.' });
    }
  }

  if (path === '/api/vocal-model') {
    if (!user) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });
    return sendJson(res, req, 200, { available: await modelAvailable() });
  }

  const vocalJob = path.match(/^\/api\/vocal-jobs\/([a-f0-9-]+)$/);
  if (vocalJob) {
    if (!user) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });
    const state = getModelStatus(vocalJob[1], user.id);
    return state ? sendJson(res, req, 200, { state }) : sendJson(res, req, 404, { error: 'İşlem bulunamadı.' });
  }

  const vocalResult = path.match(/^\/api\/vocal-results\/([a-f0-9-]+)\/(voice|music)$/);
  if (vocalResult) {
    if (!user) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });

    const audioPath = getModelResult(vocalResult[1], user.id, vocalResult[2]);

    if (!audioPath) {
      return sendJson(res, req, 404, { error: 'Sonuç bulunamadı.' });
    }

    const audioStream = createReadStream(audioPath);

    audioStream.on('error', (error) => {
      console.error('Ses dosyası okuma hatası:', error.message);
      if (!res.headersSent) {
        sendJson(res, req, 500, { error: 'Ses dosyası okunamadı.' });
      } else {
        res.destroy();
      }
    });

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      ...(isSecureRequest(req) ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
      'Content-Type': 'audio/wav',
      'Cache-Control': 'no-store'
    });

    audioStream.pipe(res);
    return;
  }

  if (path === '/vocal-worker.js') {
    try {
      return send(res, req, 200, { 'Content-Type': 'text/javascript; charset=utf-8' }, await readFile(new URL('./vocal-worker.js', import.meta.url)));
    } catch {
      return sendJson(res, req, 500, { error: 'Ses işleyici yüklenemedi.' });
    }
  }

  if (path === '/api/sfx-events' && req.method === 'GET') {
    if (!user) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    sfxListeners.add(res);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 25000);
    req.on('close', () => { clearInterval(heartbeat); sfxListeners.delete(res); });
    return;
  }

  if (path === '/api/sfx-files') {
    if (!user && !isAdmin) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });
    try {
      return sendJson(res, req, 200, { files: await listSfxFiles() });
    } catch {
      return sendJson(res, req, 500, { error: 'Sesler yüklenemedi.' });
    }
  }

  if (path.startsWith('/sfx-files/')) {
    if (!user && !isAdmin) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });
    try {
      const entry = (await listSfxFiles()).find((file) => file.url === path);
      if (!entry) return sendJson(res, req, 404, { error: 'Ses bulunamadı.' });
      const mime = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac' };
      const bytes = await readMedia('sfx', entry.file) ?? await readFile(new URL(encodeURIComponent(entry.file), sfxDirectory));
      return send(res, req, 200, { 'Content-Type': mime[extname(entry.file).toLowerCase()] }, bytes);
    } catch {
      return sendJson(res, req, 500, { error: 'Ses yüklenemedi.' });
    }
  }

  if (path === '/api/font-files') {
    if (!user) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });
    try {
      return sendJson(res, req, 200, { files: await listFontFiles() });
    } catch {
      return sendJson(res, req, 500, { error: 'Font dosyaları yüklenemedi.' });
    }
  }

  if (path.startsWith('/font-files/')) {
    if (!user) return sendJson(res, req, 401, { error: 'Giriş gerekli.' });
    try {
      const files = await listFontFiles();
      const entry = files.find((file) => file.url === path);
      if (!entry) return sendJson(res, req, 404, { error: 'Font bulunamadı.' });
      const bytes = await readMedia('font', entry.file) ?? await readFile(new URL(encodeURIComponent(entry.file), fontDirectory));
      const mime = { '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2' };
      return send(res, req, 200, { 'Content-Type': mime[extname(entry.file).toLowerCase()] }, bytes);
    } catch {
      return sendJson(res, req, 500, { error: 'Font dosyası yüklenemedi.' });
    }
  }

  if (path === '/api/admin/users') {
    if (!isAdmin && (!user || !user.isOwner)) {
      return sendJson(res, req, user ? 403 : 401, { error: user ? 'Bu listeyi görme iznin yok.' : 'Giriş gerekli.' });
    }
    try {
      return sendJson(res, req, 200, { users: await listAllUsers() });
    } catch {
      return sendJson(res, req, 500, { error: 'Liste alınamadı.' });
    }
  }

  if (path === '/admin' || path === '/admin/') {
    try {
      const target = isAdmin ? adminPanelPage : adminLoginPage;
      const html = await readFile(target);
      return send(
        res,
        req,
        200,
        { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        html,
      );
    } catch {
      return send(res, req, 500, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Admin sayfası yüklenemedi.');
    }
  }

  if (path === '/' || path === '/index.html') {
    try {
      const target = user ? appPage : loginPage;
      const html = await readFile(target);
      return send(
        res,
        req,
        200,
        { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        html,
      );
    } catch {
      return send(res, req, 500, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Sayfa yüklenemedi.');
    }
  }

  return send(res, req, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Sayfa bulunamadı.');
});

await ensureAdminPasswordInitialized();

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';

server.listen(port, host, () => {
  console.log(`PatronEditLo http://${host}:${server.address().port}`);
});
