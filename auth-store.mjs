import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { isSupabaseConfigured, supabaseRequest } from './supabase-client.mjs';

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 gün
export const SESSION_COOKIE_NAME = 'pe_session';
export const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 saat
export const ADMIN_SESSION_COOKIE_NAME = 'pe_admin_session';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const DUMMY_HASH = 'scrypt$16384$8$1$00000000000000000000000000000000$' + '00'.repeat(SCRYPT_KEYLEN);

const defaultDbPath = fileURLToPath(new URL('./data/site.sqlite', import.meta.url));
let sqlite = null;

function ensureSqlite() {
  if (sqlite) return sqlite;
  const dbPath = process.env.AUTH_DB_PATH || defaultDbPath;
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_login INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS admin_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires_at ON admin_sessions(expires_at);
  `);

  sqlite = {
    db,
    dbPath,
    insertUser: db.prepare('INSERT INTO users (name, email, password_hash, created_at, last_login) VALUES (?, ?, ?, ?, ?)'),
    findUserByEmail: db.prepare('SELECT id, name, email, password_hash, created_at, last_login FROM users WHERE email = ?'),
    updateLastLogin: db.prepare('UPDATE users SET last_login = ? WHERE id = ?'),
    listUsers: db.prepare('SELECT id, name, email, created_at, last_login FROM users ORDER BY last_login DESC'),
    deleteUserById: db.prepare('DELETE FROM users WHERE id = ?'),
    insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    findSession: db.prepare(`
      SELECT s.token_hash, s.expires_at, u.id, u.name, u.email, u.created_at, u.last_login
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    deleteUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    purgeExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    getAdminConfig: db.prepare('SELECT value FROM admin_config WHERE key = ?'),
    setAdminConfig: db.prepare('INSERT INTO admin_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    insertAdminSession: db.prepare('INSERT INTO admin_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)'),
    findAdminSession: db.prepare('SELECT token_hash, expires_at FROM admin_sessions WHERE token_hash = ?'),
    deleteAdminSession: db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?'),
    deleteAllAdminSessions: db.prepare('DELETE FROM admin_sessions'),
    purgeExpiredAdminSessions: db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?'),
    countUsers: db.prepare('SELECT COUNT(*) AS count FROM users'),
    countActiveUserSessions: db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE expires_at > ?'),
    countActiveAdminSessions: db.prepare('SELECT COUNT(*) AS count FROM admin_sessions WHERE expires_at > ?'),
  };
  return sqlite;
}

function scryptAsync(password, salt, keylen, options) {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254;
}

export function isOwnerEmail(email) {
  const owner = normalizeEmail(process.env.OWNER_EMAIL || 'patroneditlo@gmail.com');
  return Boolean(owner && normalizeEmail(email) === owner);
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (!N || !r || !p || salt.length === 0 || expected.length !== SCRYPT_KEYLEN) return false;
  const derived = await scryptAsync(password, salt, expected.length, { N, r, p });
  return timingSafeEqual(derived, expected);
}

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function publicUser(row) {
  return {
    id: Number(row.id),
    name: row.name,
    email: row.email,
    createdAt: Number(row.created_at),
    lastLogin: Number(row.last_login),
    isOwner: isOwnerEmail(row.email),
  };
}

function generateStrongPassword() {
  return randomBytes(18).toString('base64url');
}

async function getAdminPasswordHash() {
  if (isSupabaseConfigured()) {
    const rows = await supabaseRequest('admin_config', {
      query: 'key=eq.password_hash&select=value&limit=1',
    });
    return Array.isArray(rows) && rows.length > 0 ? rows[0].value : null;
  }
  const row = ensureSqlite().getAdminConfig.get('password_hash');
  return row ? row.value : null;
}

async function setAdminPasswordHash(hash) {
  if (isSupabaseConfigured()) {
    await supabaseRequest('admin_config', {
      method: 'POST',
      query: 'on_conflict=key',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: { key: 'password_hash', value: hash },
    });
    return;
  }
  ensureSqlite().setAdminConfig.run('password_hash', hash);
}

export async function createSession(userId) {
  const now = Date.now();
  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  const expiresAt = now + SESSION_TTL_MS;

  if (isSupabaseConfigured()) {
    await supabaseRequest('sessions', {
      method: 'DELETE',
      query: `expires_at=lte.${now}`,
      headers: { Prefer: 'return=minimal' },
    }).catch(() => {});
    await supabaseRequest('sessions', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: { token_hash: tokenHash, user_id: Number(userId), created_at: now, expires_at: expiresAt },
    });
    return { token, expiresAt };
  }

  const s = ensureSqlite();
  s.purgeExpiredSessions.run(now);
  s.insertSession.run(tokenHash, userId, now, expiresAt);
  return { token, expiresAt };
}

export async function getSessionUser(token) {
  if (!token || typeof token !== 'string' || token.length < 20) return null;
  const now = Date.now();
  const tokenHash = hashToken(token);

  if (isSupabaseConfigured()) {
    const rows = await supabaseRequest('sessions', {
      query: `token_hash=eq.${encodeURIComponent(tokenHash)}&select=token_hash,expires_at,users(id,name,email,created_at,last_login)&limit=1`,
    });
    const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    if (!row || !row.users) return null;
    if (Number(row.expires_at) <= now) {
      await deleteSession(token);
      return null;
    }
    return publicUser(row.users);
  }

  const s = ensureSqlite();
  const row = s.findSession.get(tokenHash);
  if (!row) return null;
  if (row.expires_at <= now) {
    s.deleteSession.run(row.token_hash);
    return null;
  }
  return publicUser(row);
}

export async function deleteSession(token) {
  if (!token || typeof token !== 'string') return;
  const tokenHash = hashToken(token);
  if (isSupabaseConfigured()) {
    await supabaseRequest('sessions', {
      method: 'DELETE',
      query: `token_hash=eq.${encodeURIComponent(tokenHash)}`,
      headers: { Prefer: 'return=minimal' },
    }).catch(() => {});
    return;
  }
  ensureSqlite().deleteSession.run(tokenHash);
}

export async function deleteAllSessionsForUser(userId) {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return;
  if (isSupabaseConfigured()) {
    await supabaseRequest('sessions', {
      method: 'DELETE',
      query: `user_id=eq.${id}`,
      headers: { Prefer: 'return=minimal' },
    });
    return;
  }
  ensureSqlite().deleteUserSessions.run(id);
}

export async function registerUser({ name, email, password }) {
  const cleanName = String(name || '').trim();
  const cleanEmail = normalizeEmail(email);
  const rawPassword = String(password || '');

  if (!cleanName || cleanName.length < 2 || cleanName.length > 80) {
    return { ok: false, status: 400, error: 'Ad en az 2, en fazla 80 karakter olmalı.' };
  }
  if (!isValidEmail(cleanEmail)) {
    return { ok: false, status: 400, error: 'Geçerli bir e-posta adresi gir.' };
  }
  if (rawPassword.length < 8 || rawPassword.length > 128) {
    return { ok: false, status: 400, error: 'Şifre en az 8, en fazla 128 karakter olmalı.' };
  }

  const passwordHash = await hashPassword(rawPassword);
  const now = Date.now();

  if (isSupabaseConfigured()) {
    const existing = await supabaseRequest('users', {
      query: `email=eq.${encodeURIComponent(cleanEmail)}&select=id&limit=1`,
    });
    if (Array.isArray(existing) && existing.length > 0) {
      return { ok: false, status: 409, error: 'Bu e-posta zaten kayıtlı.' };
    }
    try {
      const inserted = await supabaseRequest('users', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: { name: cleanName, email: cleanEmail, password_hash: passwordHash, created_at: now, last_login: now },
      });
      const row = Array.isArray(inserted) ? inserted[0] : inserted;
      const session = await createSession(row.id);
      return { ok: true, user: publicUser(row), session };
    } catch (err) {
      if (err.status === 409 || String(err.message).toLowerCase().includes('duplicate')) {
        return { ok: false, status: 409, error: 'Bu e-posta zaten kayıtlı.' };
      }
      throw err;
    }
  }

  const s = ensureSqlite();
  if (s.findUserByEmail.get(cleanEmail)) {
    return { ok: false, status: 409, error: 'Bu e-posta zaten kayıtlı.' };
  }
  try {
    const result = s.insertUser.run(cleanName, cleanEmail, passwordHash, now, now);
    const userId = Number(result.lastInsertRowid);
    const session = await createSession(userId);
    return {
      ok: true,
      user: {
        id: userId,
        name: cleanName,
        email: cleanEmail,
        createdAt: now,
        lastLogin: now,
        isOwner: isOwnerEmail(cleanEmail),
      },
      session,
    };
  } catch (err) {
    if (String(err && err.message).includes('UNIQUE')) {
      return { ok: false, status: 409, error: 'Bu e-posta zaten kayıtlı.' };
    }
    throw err;
  }
}

export async function authenticateUser({ email, password }) {
  const cleanEmail = normalizeEmail(email);
  const rawPassword = String(password || '');

  if (!isValidEmail(cleanEmail) || !rawPassword) {
    return { ok: false, status: 401, error: 'E-posta veya şifre yanlış.' };
  }

  let row = null;
  if (isSupabaseConfigured()) {
    const rows = await supabaseRequest('users', {
      query: `email=eq.${encodeURIComponent(cleanEmail)}&select=id,name,email,password_hash,created_at,last_login&limit=1`,
    });
    row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  } else {
    row = ensureSqlite().findUserByEmail.get(cleanEmail);
  }

  if (!row) {
    await verifyPassword(rawPassword, DUMMY_HASH);
    return { ok: false, status: 401, error: 'E-posta veya şifre yanlış.' };
  }

  const valid = await verifyPassword(rawPassword, row.password_hash);
  if (!valid) {
    return { ok: false, status: 401, error: 'E-posta veya şifre yanlış.' };
  }

  const now = Date.now();
  if (isSupabaseConfigured()) {
    await supabaseRequest('users', {
      method: 'PATCH',
      query: `id=eq.${Number(row.id)}`,
      headers: { Prefer: 'return=minimal' },
      body: { last_login: now },
    });
  } else {
    ensureSqlite().updateLastLogin.run(now, row.id);
  }
  const session = await createSession(row.id);
  return {
    ok: true,
    user: publicUser({ ...row, last_login: now }),
    session,
  };
}

export async function listAllUsers() {
  if (isSupabaseConfigured()) {
    const rows = await supabaseRequest('users', {
      query: 'select=id,name,email,created_at,last_login&order=last_login.desc',
    });
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      id: Number(row.id),
      name: row.name,
      email: row.email,
      createdAt: Number(row.created_at),
      lastLogin: Number(row.last_login),
    }));
  }
  return ensureSqlite().listUsers.all().map((row) => ({
    id: row.id,
    name: row.name,
    email: row.email,
    createdAt: row.created_at,
    lastLogin: row.last_login,
  }));
}

let adminInitPromise = null;
export function ensureAdminPasswordInitialized() {
  if (adminInitPromise) return adminInitPromise;
  adminInitPromise = (async () => {
    const existing = await getAdminPasswordHash();
    if (process.env.ADMIN_PASSWORD && !existing) {
      const hash = await hashPassword(String(process.env.ADMIN_PASSWORD));
      await setAdminPasswordHash(hash);
      return;
    }
    if (existing) return;

    const initialPassword = generateStrongPassword();
    const hash = await hashPassword(initialPassword);
    await setAdminPasswordHash(hash);

    if (!isSupabaseConfigured()) {
      const s = ensureSqlite();
      const secretPath = join(dirname(s.dbPath), 'admin-password.txt');
      try {
        mkdirSync(dirname(s.dbPath), { recursive: true });
        writeFileSync(
          secretPath,
          `PatronEditLo Admin Paneli İlk Şifresi\n\nURL: /admin\nŞifre: ${initialPassword}\n\nGüvenlik için giriş yaptıktan sonra şifrenizi değiştirin ve bu dosyayı silin.\n`,
          { encoding: 'utf8', mode: 0o600 }
        );
        console.log(`İlk admin şifresi oluşturuldu ve şuraya kaydedildi: ${secretPath}`);
      } catch (err) {
        console.error('Admin şifre dosyası yazılamadı:', err);
      }
    } else {
      console.log('Uyarı: ADMIN_PASSWORD tanımlanmadığı için Supabase içinde rastgele admin şifresi oluşturuldu.');
    }
  })();
  return adminInitPromise;
}

export async function createAdminSession() {
  const now = Date.now();
  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  const expiresAt = now + ADMIN_SESSION_TTL_MS;

  if (isSupabaseConfigured()) {
    await supabaseRequest('admin_sessions', {
      method: 'DELETE',
      query: `expires_at=lte.${now}`,
      headers: { Prefer: 'return=minimal' },
    }).catch(() => {});
    await supabaseRequest('admin_sessions', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: { token_hash: tokenHash, created_at: now, expires_at: expiresAt },
    });
    return { token, expiresAt };
  }

  const s = ensureSqlite();
  s.purgeExpiredAdminSessions.run(now);
  s.insertAdminSession.run(tokenHash, now, expiresAt);
  return { token, expiresAt };
}

export async function isValidAdminSession(token) {
  if (!token || typeof token !== 'string' || token.length < 20) return false;
  const now = Date.now();
  const tokenHash = hashToken(token);

  if (isSupabaseConfigured()) {
    const rows = await supabaseRequest('admin_sessions', {
      query: `token_hash=eq.${encodeURIComponent(tokenHash)}&select=token_hash,expires_at&limit=1`,
    });
    const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    if (!row) return false;
    if (Number(row.expires_at) <= now) {
      await deleteAdminSession(token);
      return false;
    }
    return true;
  }

  const s = ensureSqlite();
  const row = s.findAdminSession.get(tokenHash);
  if (!row) return false;
  if (row.expires_at <= now) {
    s.deleteAdminSession.run(row.token_hash);
    return false;
  }
  return true;
}

export async function deleteAdminSession(token) {
  if (!token || typeof token !== 'string') return;
  const tokenHash = hashToken(token);
  if (isSupabaseConfigured()) {
    await supabaseRequest('admin_sessions', {
      method: 'DELETE',
      query: `token_hash=eq.${encodeURIComponent(tokenHash)}`,
      headers: { Prefer: 'return=minimal' },
    }).catch(() => {});
    return;
  }
  ensureSqlite().deleteAdminSession.run(tokenHash);
}

export async function verifyAdminLogin(password) {
  await ensureAdminPasswordInitialized();
  const raw = String(password || '');
  if (!raw) return { ok: false, status: 401, error: 'Admin şifresi yanlış.' };
  const hash = await getAdminPasswordHash();
  if (!hash) return { ok: false, status: 500, error: 'Admin şifresi yapılandırılmamış.' };
  const valid = await verifyPassword(raw, hash);
  if (!valid) return { ok: false, status: 401, error: 'Admin şifresi yanlış.' };
  return { ok: true, session: await createAdminSession() };
}

export async function changeAdminPassword(currentPassword, newPassword) {
  await ensureAdminPasswordInitialized();
  const existing = await getAdminPasswordHash();
  if (!existing) return { ok: false, status: 500, error: 'Admin şifresi yapılandırılmamış.' };
  const valid = await verifyPassword(String(currentPassword || ''), existing);
  if (!valid) return { ok: false, status: 401, error: 'Mevcut şifre yanlış.' };
  const next = String(newPassword || '');
  if (next.length < 12 || next.length > 128) {
    return { ok: false, status: 400, error: 'Yeni şifre en az 12, en fazla 128 karakter olmalı.' };
  }
  const hash = await hashPassword(next);
  await setAdminPasswordHash(hash);

  if (isSupabaseConfigured()) {
    await supabaseRequest('admin_sessions', {
      method: 'DELETE',
      query: 'expires_at=gte.0',
      headers: { Prefer: 'return=minimal' },
    });
  } else {
    ensureSqlite().deleteAllAdminSessions.run();
  }
  return { ok: true, session: await createAdminSession() };
}

export async function deleteUserById(userId) {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return false;
  if (isSupabaseConfigured()) {
    const rows = await supabaseRequest('users', {
      method: 'DELETE',
      query: `id=eq.${id}`,
      headers: { Prefer: 'return=representation' },
    });
    return Array.isArray(rows) && rows.length > 0;
  }
  return ensureSqlite().deleteUserById.run(id).changes > 0;
}

export async function getAdminStats() {
  const now = Date.now();
  if (isSupabaseConfigured()) {
    const [users, sessions, adminSessions] = await Promise.all([
      supabaseRequest('users', { query: 'select=id' }),
      supabaseRequest('sessions', { query: `select=token_hash&expires_at=gt.${now}` }),
      supabaseRequest('admin_sessions', { query: `select=token_hash&expires_at=gt.${now}` }),
    ]);
    return {
      users: Array.isArray(users) ? users.length : 0,
      activeSessions: Array.isArray(sessions) ? sessions.length : 0,
      activeAdminSessions: Array.isArray(adminSessions) ? adminSessions.length : 0,
    };
  }
  const s = ensureSqlite();
  return {
    users: Number(s.countUsers.get().count || 0),
    activeSessions: Number(s.countActiveUserSessions.get(now).count || 0),
    activeAdminSessions: Number(s.countActiveAdminSessions.get(now).count || 0),
  };
}
