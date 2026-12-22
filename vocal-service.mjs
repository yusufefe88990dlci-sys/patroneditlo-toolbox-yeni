import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const python = process.env.DEMUCS_PYTHON || 'python';
const results = new Map();
let busy = false, checkedAt = 0, available = false;

export async function modelAvailable() {
  if (Date.now() - checkedAt < 60000) return available;
  try {
    const { stdout } = await run(python, ['-c',
      "import importlib.util, shutil; print(int(importlib.util.find_spec('demucs') is not None and shutil.which('ffmpeg') is not None))"
    ], { timeout: 15000, windowsHide: true });
    available = stdout.trim() === '1';
  } catch { available = false; }
  checkedAt = Date.now();
  return available;
}

export async function separateWithModel(req, userId, filename) {
  if (!(await modelAvailable())) throw Object.assign(new Error('Demucs kurulu değil.'), { status: 503 });
  if (busy) throw Object.assign(new Error('Model şu anda başka bir ses işliyor. Biraz sonra tekrar dene.'), { status: 409 });
  const ext = extname(filename || '').toLowerCase();
  if (!['.mp3','.wav','.m4a','.ogg','.flac','.aac'].includes(ext)) {
    throw Object.assign(new Error('Desteklenen bir ses dosyası seç.'), { status: 400 });
  }
  busy = true;
  let dir;
  try {
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 100 * 1024 * 1024) throw Object.assign(new Error('Dosya en fazla 100 MB olabilir.'), { status: 413 });
      chunks.push(chunk);
    }
    if (!size) throw Object.assign(new Error('Dosya boş.'), { status: 400 });
    dir = await mkdtemp(join(tmpdir(), 'patron-vocal-'));
    const input = join(dir, 'track' + ext);
    await writeFile(input, Buffer.concat(chunks));
    await run(python, ['-m', 'demucs', '-n', 'htdemucs_ft', '--two-stems', 'vocals',
      '--float32', '--out', join(dir, 'out'), input],
      { timeout: 30 * 60 * 1000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    const stem = join(dir, 'out', 'htdemucs_ft', 'track');
    const [voice, music] = await Promise.all([readFile(join(stem, 'vocals.wav')), readFile(join(stem, 'no_vocals.wav'))]);
    const id = randomUUID();
    results.set(id, { userId, voice, music });
    setTimeout(() => results.delete(id), 15 * 60 * 1000).unref();
    return id;
  } finally {
    busy = false;
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

export function getModelResult(id, userId, stem) {
  const result = results.get(id);
  if (!result || result.userId !== userId) return null;
  return stem === 'voice' ? result.voice : stem === 'music' ? result.music : null;
}
