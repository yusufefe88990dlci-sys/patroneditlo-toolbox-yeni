import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isSupabaseConfigured, supabaseRequest } from './supabase-client.mjs';

const defaultContent = () => JSON.parse(readFileSync(new URL('./site-content.json', import.meta.url), 'utf8'));

let readStmt = null;
let writeStmt = null;

function ensureSqlite() {
  if (readStmt && writeStmt) return;
  const dataDirectory = fileURLToPath(new URL('./data/', import.meta.url));
  mkdirSync(dataDirectory, { recursive: true });
  const db = new DatabaseSync(fileURLToPath(new URL('./data/site.sqlite', import.meta.url)));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('CREATE TABLE IF NOT EXISTS site_content (id INTEGER PRIMARY KEY, document TEXT NOT NULL)');
  readStmt = db.prepare('SELECT document FROM site_content WHERE id = 1');
  writeStmt = db.prepare('INSERT INTO site_content (id, document) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET document = excluded.document');
  if (!readStmt.get()) {
    writeStmt.run(JSON.stringify(defaultContent()));
  }
}

function assertValidContent(content) {
  if (!content || !content.links || !Array.isArray(content.presets) || !Array.isArray(content.fonts)) {
    throw new Error('İçerikte links, presets ve fonts alanları bulunmalıdır.');
  }
}

export async function saveContent(content) {
  assertValidContent(content);
  const serialized = JSON.stringify(content);
  if (isSupabaseConfigured()) {
    await supabaseRequest('site_content', {
      method: 'POST',
      query: 'on_conflict=id',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: { id: 1, document: serialized },
    });
    return;
  }
  ensureSqlite();
  writeStmt.run(serialized);
}

export async function getContent() {
  if (isSupabaseConfigured()) {
    const rows = await supabaseRequest('site_content', {
      query: 'id=eq.1&select=document&limit=1',
    });
    if (Array.isArray(rows) && rows.length > 0 && rows[0].document) {
      return JSON.parse(rows[0].document);
    }
    const seed = defaultContent();
    await saveContent(seed);
    return seed;
  }
  ensureSqlite();
  return JSON.parse(readStmt.get().document);
}
