import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dataDirectory = fileURLToPath(new URL('./data/', import.meta.url));
mkdirSync(dataDirectory, { recursive: true });
const db = new DatabaseSync(fileURLToPath(new URL('./data/site.sqlite', import.meta.url)));
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 5000');
db.exec('CREATE TABLE IF NOT EXISTS site_content (id INTEGER PRIMARY KEY, document TEXT NOT NULL)');

const read = db.prepare('SELECT document FROM site_content WHERE id = 1');
const write = db.prepare('INSERT INTO site_content (id, document) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET document = excluded.document');

export function saveContent(content) {
  if (!content || !content.links || !Array.isArray(content.presets) || !Array.isArray(content.fonts)) {
    throw new Error('İçerikte links, presets ve fonts alanları bulunmalıdır.');
  }
  write.run(JSON.stringify(content));
}

if (!read.get()) {
  saveContent(JSON.parse(readFileSync(new URL('./site-content.json', import.meta.url), 'utf8')));
}

export function getContent() {
  return JSON.parse(read.get().document);
}
