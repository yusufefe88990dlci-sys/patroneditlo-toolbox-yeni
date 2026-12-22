import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const dataDirectory = fileURLToPath(new URL('./data/', import.meta.url));
mkdirSync(dataDirectory, { recursive: true });

const dbPath = process.env.AUTH_DB_PATH || fileURLToPath(new URL('./data/site.sqlite', import.meta.url));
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

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 gün
export const SESSION_COOKIE_NAME = 'pe_session';
export const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 saat
export const ADMIN_SESSION_COOKIE_NAME = 'pe_admin_session';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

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

const DUMMY_HASH = 'scrypt$16384$8$1$00000000000000000000000000000000$' + '00'.repeat(SCRYPT_KEYLEN);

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

const insertUserStmt = db.prepare(
  'INSERT INTO users (name, email, password_hash, created_at, last_login) VALUES (?, ?, ?, ?, ?)'
);
const findUserByEmailStmt = db.prepare(
  'SELECT id, name, email, password_hash, created_at, last_login FROM users WHERE email = ?'
);
const updateLastLoginStmt = db.prepare('UPDATE users SET last_login = ? WHERE id = ?');
const listUsersStmt = db.prepare(
  'SELECT id, name, email, created_at, last_login FROM users ORDER BY last_login DESC'
);
const insertSessionStmt = db.prepare(
  'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
);
const findSessionStmt = db.prepare(`
  SELECT s.token_hash, s.expires_at, u.id, u.name, u.email, u.created_at, u.last_login
  FROM sessions s
  JOIN users u ON u.id = s.user_id
  WHERE s.token_hash = ?
`);
const deleteSessionStmt = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
const deleteUserSessionsStmt = db.prepare('DELETE FROM sessions WHERE user_id = ?');
const purgeExpiredSessionsStmt = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');

function publicUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    createdAt: row.created_at,
    lastLogin: row.last_login,
    isOwner: isOwnerEmail(row.email),
  };
}

export function createSession(userId) {
  const now = Date.now();
  purgeExpiredSessionsStmt.run(now);
  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  const expiresAt = now + SESSION_TTL_MS;
  insertSessionStmt.run(tokenHash, userId, now, expiresAt);
  return { token, expiresAt };
}

export function getSessionUser(token) {
  if (!token || typeof token !== 'string' || token.length < 20) return null;
  const now = Date.now();
  const row = findSessionStmt.get(hashToken(token));
  if (!row) return null;
  if (row.expires_at <= now) {
    deleteSessionStmt.run(row.token_hash);
    return null;
  }
  return publicUser(row);
}

export function deleteSession(token) {
  if (!token || typeof token !== 'string') return;
  deleteSessionStmt.run(hashToken(token));
}

export function deleteAllSessionsForUser(userId) {
  deleteUserSessionsStmt.run(userId);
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
  if (findUserByEmailStmt.get(cleanEmail)) {
    return { ok: false, status: 409, error: 'Bu e-posta zaten kayıtlı.' };
  }

  const passwordHash = await hashPassword(rawPassword);
  const now = Date.now();
  try {
    const result = insertUserStmt.run(cleanName, cleanEmail, passwordHash, now, now);
    const userId = Number(result.lastInsertRowid);
    const session = createSession(userId);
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

  const row = findUserByEmailStmt.get(cleanEmail);
  if (!row) {
    await verifyPassword(rawPassword, DUMMY_HASH);
    return { ok: false, status: 401, error: 'E-posta veya şifre yanlış.' };
  }

  const valid = await verifyPassword(rawPassword, row.password_hash);
  if (!valid) {
    return { ok: false, status: 401, error: 'E-posta veya şifre yanlış.' };
  }

  const now = Date.now();
  updateLastLoginStmt.run(now, row.id);
  const session = createSession(row.id);
  return {
    ok: true,
    user: publicUser({ ...row, last_login: now }),
    session,
  };
}

export function listAllUsers() {
  return listUsersStmt.all().map((row) => ({
    id: row.id,
    name: row.name,
    email: row.email,
    createdAt: row.created_at,
    lastLogin: row.last_login,
  }));
}

const deleteUserByIdStmt = db.prepare('DELETE FROM users WHERE id = ?');
const getAdminConfigStmt = db.prepare('SELECT value FROM admin_config WHERE key = ?');
const setAdminConfigStmt = db.prepare(
  'INSERT INTO admin_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
);
const insertAdminSessionStmt = db.prepare(
  'INSERT INTO admin_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)'
);
const findAdminSessionStmt = db.prepare(
  'SELECT token_hash, expires_at FROM admin_sessions WHERE token_hash = ?'
);
const deleteAdminSessionStmt = db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?');
const deleteAllAdminSessionsStmt = db.prepare('DELETE FROM admin_sessions');
const purgeExpiredAdminSessionsStmt = db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?');
const countUsersStmt = db.prepare('SELECT COUNT(*) AS count FROM users');
const countActiveUserSessionsStmt = db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE expires_at > ?');
const countActiveAdminSessionsStmt = db.prepare('SELECT COUNT(*) AS count FROM admin_sessions WHERE expires_at > ?');

function generateStrongPassword() {
  return randomBytes(18).toString('base64url'); // 24 karakter güçlü şifre
}

let adminInitPromise = null;
export function ensureAdminPasswordInitialized() {
  if (adminInitPromise) return adminInitPromise;
  adminInitPromise = (async () => {
    const existing = getAdminConfigStmt.get('password_hash');
    if (process.env.ADMIN_PASSWORD && !existing) {
      const hash = await hashPassword(String(process.env.ADMIN_PASSWORD));
      setAdminConfigStmt.run('password_hash', hash);
      return;
    }
    if (existing) return;

    const initialPassword = generateStrongPassword();
    const hash = await hashPassword(initialPassword);
    setAdminConfigStmt.run('password_hash', hash);

    const secretPath = join(dirname(dbPath), 'admin-password.txt');
    try {
      mkdirSync(dirname(dbPath), { recursive: true });
      writeFileSync(
        secretPath,
        `PatronEditLo Admin Paneli İlk Şifresi\n\nURL: /admin\nŞifre: ${initialPassword}\n\nGüvenlik için giriş yaptıktan sonra şifrenizi değiştirin ve bu dosyayı silin.\n`,
        { encoding: 'utf8', mode: 0o600 }
      );
      console.log(`İlk admin şifresi oluşturuldu ve şuraya kaydedildi: ${secretPath}`);
    } catch (err) {
      console.error('Admin şifre dosyası yazılamadı:', err);
    }
  })();
  return adminInitPromise;
}

export function createAdminSession() {
  const now = Date.now();
  purgeExpiredAdminSessionsStmt.run(now);
  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  const expiresAt = now + ADMIN_SESSION_TTL_MS;
  insertAdminSessionStmt.run(tokenHash, now, expiresAt);
  return { token, expiresAt };
}

export function isValidAdminSession(token) {
  if (!token || typeof token !== 'string' || token.length < 20) return false;
  const now = Date.now();
  const row = findAdminSessionStmt.get(hashToken(token));
  if (!row) return false;
  if (row.expires_at <= now) {
    deleteAdminSessionStmt.run(row.token_hash);
    return false;
  }
  return true;
}

export function deleteAdminSession(token) {
  if (!token || typeof token !== 'string') return;
  deleteAdminSessionStmt.run(hashToken(token));
}

export async function verifyAdminLogin(password) {
  await ensureAdminPasswordInitialized();
  const raw = String(password || '');
  if (!raw) return { ok: false, status: 401, error: 'Admin şifresi yanlış.' };
  const row = getAdminConfigStmt.get('password_hash');
  if (!row) return { ok: false, status: 500, error: 'Admin şifresi yapılandırılmamış.' };
  const valid = await verifyPassword(raw, row.value);
  if (!valid) return { ok: false, status: 401, error: 'Admin şifresi yanlış.' };
  return { ok: true, session: createAdminSession() };
}

export async function changeAdminPassword(currentPassword, newPassword) {
  await ensureAdminPasswordInitialized();
  const row = getAdminConfigStmt.get('password_hash');
  if (!row) return { ok: false, status: 500, error: 'Admin şifresi yapılandırılmamış.' };
  const valid = await verifyPassword(String(currentPassword || ''), row.value);
  if (!valid) return { ok: false, status: 401, error: 'Mevcut şifre yanlış.' };
  const next = String(newPassword || '');
  if (next.length < 12 || next.length > 128) {
    return { ok: false, status: 400, error: 'Yeni şifre en az 12, en fazla 128 karakter olmalı.' };
  }
  const hash = await hashPassword(next);
  setAdminConfigStmt.run('password_hash', hash);
  deleteAllAdminSessionsStmt.run();
  const session = createAdminSession();
  return { ok: true, session };
}

export function deleteUserById(userId) {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return false;
  const result = deleteUserByIdStmt.run(id);
  return result.changes > 0;
}

export function getAdminStats() {
  const now = Date.now();
  return {
    users: Number(countUsersStmt.get().count || 0),
    activeSessions: Number(countActiveUserSessionsStmt.get(now).count || 0),
    activeAdminSessions: Number(countActiveAdminSessionsStmt.get(now).count || 0),
  };
}
