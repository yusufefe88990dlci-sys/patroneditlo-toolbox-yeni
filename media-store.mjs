import { createHash } from 'node:crypto';
import { isSupabaseConfigured, supabaseRequest } from './supabase-client.mjs';

// Media rows use negative IDs. Row 1 remains the site content document.
const indexId = -1;
function mediaId(kind, file) {
  const hash = createHash('sha256').update(kind + '\0' + file).digest();
  return -(2 + (hash.readUInt32BE(0) % 2147483646));
}
async function readRow(id) {
  const rows = await supabaseRequest('site_content', { query: `id=eq.${id}&select=document&limit=1` });
  return rows?.[0]?.document ? JSON.parse(rows[0].document) : null;
}
async function writeRow(id, document) {
  await supabaseRequest('site_content', {
    method: 'POST', query: 'on_conflict=id',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: { id, document: JSON.stringify(document) }
  });
}

let pending = Promise.resolve();
export async function listMedia(kind) {
  if (!isSupabaseConfigured()) return [];
  const index = await readRow(indexId);
  return (index?.files || []).filter(item => item.kind === kind);
}
export async function readMedia(kind, file) {
  if (!isSupabaseConfigured()) return null;
  const row = await readRow(mediaId(kind, file));
  if (!row || row.kind !== kind || row.file !== file) return null;
  return Buffer.from(row.data, 'base64');
}
export async function saveMedia(kind, file, bytes) {
  if (!isSupabaseConfigured()) throw new Error('Kalıcı içerik deposu yapılandırılmamış.');
  const task = pending.then(async () => {
    const id = mediaId(kind, file);
    const existing = await readRow(id);
    if (existing) throw Object.assign(new Error('Bu isimde dosya zaten var.'), { code: 'EEXIST' });
    const index = await readRow(indexId) || { files: [] };
    await writeRow(id, { kind, file, data: bytes.toString('base64') });
    index.files.push({ kind, file });
    await writeRow(indexId, index);
  });
  pending = task.catch(() => {});
  return task;
}
export { isSupabaseConfigured as usesPersistentMedia };
