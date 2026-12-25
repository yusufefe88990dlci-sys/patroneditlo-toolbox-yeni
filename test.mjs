import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { getContent } from './content-store.mjs';

// 1) Statik HTML/JS sözdizimi ve içerik testi
for (const file of ['./index-patroneditlo-guncel.html', './login.html', './admin-login.html', './admin.html']) {
  const html = readFileSync(new URL(file, import.meta.url), 'utf8');
  for (const match of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) {
    new Script(match[1]);
  }
}
const appHtml = readFileSync(new URL('./index-patroneditlo-guncel.html', import.meta.url), 'utf8');
assert.ok(appHtml.includes("fetch('/api/site'"));
assert.ok(!appHtml.includes('firebasejs'), 'Firebase istemci kodu kaldırılmış olmalı');

const content = await getContent();
assert.ok(Array.isArray(content.fonts) && content.fonts.length > 0);
assert.ok(Array.isArray(content.presets));
assert.ok(content.links);

// 2) Canlı sunucu ve güvenlik uçtan uca testi (geçici DB ile)
const tempDir = mkdtempSync(join(tmpdir(), 'patroneditlo-test-'));
const tempDb = join(tempDir, 'test.sqlite');
const ownerEmail = 'owner@example.com';

const proc = spawn(process.execPath, ['server.mjs'], {
  env: {
    ...process.env,
    PORT: '0',
    HOST: '127.0.0.1',
    AUTH_DB_PATH: tempDb,
    OWNER_EMAIL: ownerEmail,
    ADMIN_PASSWORD: 'TestAdminStrongPassword!123',
    COOKIE_SECURE: '0',
    NODE_ENV: 'test',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  const baseUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Sunucu başlatılamadı')), 5000);
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.stdout.on('data', (d) => {
      const m = d.toString().match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${m[1]}`);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Sunucu erken kapandı (${code}): ${stderr}`));
    });
  });

  const cookieFrom = (res) => {
    const setCookie = res.headers.get('set-cookie') || '';
    return setCookie.split(';')[0];
  };

  // Girişsiz erişim engellenmeli
  const unauthHome = await fetch(`${baseUrl}/`);
  assert.equal(unauthHome.status, 200);
  const unauthHtml = await unauthHome.text();
  assert.ok(unauthHtml.includes('/api/auth/login'));
  assert.ok(!unauthHtml.includes('Arka plan kaldırıcı'), 'Girişsiz kullanıcıya araç HTMLi gönderilmemeli');

  assert.equal((await fetch(`${baseUrl}/api/site`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/admin/users`)).status, 401);

  // Normal kullanıcı kaydı
  const regUser = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test User', email: 'user@example.com', password: 'StrongPassword123!' }),
  });
  assert.equal(regUser.status, 201);
  const userSetCookie = regUser.headers.get('set-cookie') || '';
  assert.ok(/HttpOnly/i.test(userSetCookie), 'Çerez HttpOnly olmalı');
  assert.ok(/SameSite=Lax/i.test(userSetCookie), 'Çerez SameSite=Lax olmalı');
  const userCookie = cookieFrom(regUser);

  // Şifre veritabanında düz metin olmamalı
  const checkDb = new DatabaseSync(tempDb);
  const savedRow = checkDb.prepare('SELECT password_hash FROM users WHERE email = ?').get('user@example.com');
  assert.ok(savedRow.password_hash.startsWith('scrypt$'));
  assert.ok(!savedRow.password_hash.includes('StrongPassword123!'));
  const sessionRow = checkDb.prepare('SELECT token_hash FROM sessions LIMIT 1').get();
  const rawToken = decodeURIComponent(userCookie.split('=')[1]);
  assert.notEqual(sessionRow.token_hash, rawToken, 'Oturum tokenı DBde hashli tutulmalı');
  checkDb.close();

  // Giriş yapmış normal kullanıcı uygulamayı ve /api/site verisini görebilmeli
  const authHome = await fetch(`${baseUrl}/`, { headers: { Cookie: userCookie } });
  assert.ok((await authHome.text()).includes('Arka plan kaldırıcı'));
  assert.equal((await fetch(`${baseUrl}/api/site`, { headers: { Cookie: userCookie } })).status, 200);

  // Normal kullanıcı admin listesini görememeli
  assert.equal((await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: userCookie } })).status, 403);

  // Yanlış şifre reddedilmeli
  const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'user@example.com', password: 'WrongPassword1!' }),
  });
  assert.equal(badLogin.status, 401);

  // Sahip (owner) hesabı kullanıcı listesini görebilmeli
  const regOwner = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Site Owner', email: ownerEmail, password: 'OwnerPassword123!' }),
  });
  assert.equal(regOwner.status, 201);
  const ownerCookie = cookieFrom(regOwner);
  const adminRes = await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: ownerCookie } });
  assert.equal(adminRes.status, 200);
  const adminData = await adminRes.json();
  assert.equal(adminData.users.length, 2);
  assert.ok(!('password_hash' in adminData.users[0]), 'Admin listesi şifre hashini döndürmemeli');

  // CSRF / farklı Origin reddedilmeli
  const csrfRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: userCookie, Origin: 'https://evil.example' },
  });
  assert.equal(csrfRes.status, 403);

  // Çıkış oturumu geçersiz kılmalı
  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: userCookie },
  });
  assert.equal(logoutRes.status, 200);
  assert.equal((await fetch(`${baseUrl}/api/site`, { headers: { Cookie: userCookie } })).status, 401);

  // Admin panel giriş kapısı: girişsizken dashboard HTML gönderilmemeli
  const adminUnauthHtml = await (await fetch(`${baseUrl}/admin`)).text();
  assert.ok(adminUnauthHtml.includes('/api/admin/login'));
  assert.ok(!adminUnauthHtml.includes('Mevcut Malzemeler'));
  assert.equal((await fetch(`${baseUrl}/api/admin/overview`)).status, 401);

  // Yanlış admin şifresi reddedilmeli
  const badAdmin = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(badAdmin.status, 401);

  // Normal kullanıcı /api/admin/overview erişememeli
  assert.equal((await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: ownerCookie } })).status, 401);

  // Doğru admin şifresi ile giriş
  const adminLogin = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'TestAdminStrongPassword!123' }),
  });
  assert.equal(adminLogin.status, 200);
  const adminSetCookie = adminLogin.headers.get('set-cookie') || '';
  assert.ok(/HttpOnly/i.test(adminSetCookie));
  const adminCookie = cookieFrom(adminLogin);

  // Girişli admin panel HTML ve overview erişebilmeli
  const adminAuthHtml = await (await fetch(`${baseUrl}/admin`, { headers: { Cookie: adminCookie } })).text();
  assert.ok(adminAuthHtml.includes('Mevcut Malzemeler'));
  const overview = await (await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: adminCookie } })).json();
  assert.equal(overview.stats.users, 2);

  // Tehlikeli javascript: URL reddedilmeli
  const badContent = await fetch(`${baseUrl}/api/admin/content`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      ...overview.content,
      presets: [{ name: 'Bad', desc: '', ext: '.zip', type: 'pack', url: 'javascript:alert(1)', c: ['#000', '#fff'] }],
    }),
  });
  assert.equal(badContent.status, 400);

  // Admin şifre değiştirme
  const chPw = await fetch(`${baseUrl}/api/admin/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ currentPassword: 'TestAdminStrongPassword!123', newPassword: 'NewSuperStrongAdminPassword!456' }),
  });
  assert.equal(chPw.status, 200);
  const newAdminCookie = cookieFrom(chPw);
  assert.equal((await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: adminCookie } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: newAdminCookie } })).status, 200);

  console.log('HTML, JavaScript, veritabanı, şifreleme, oturum, admin panel ve güvenlik testleri başarılı.');
} finally {
  proc.kill();
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
