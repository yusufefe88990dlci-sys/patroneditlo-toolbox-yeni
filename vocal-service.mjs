
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const python = process.env.DEMUCS_PYTHON || 'python';
const results = new Map();
let busy = false;
let checkedAt = 0;
let available = false;

export async function modelAvailable() {
  if (Date.now() - checkedAt < 60000) return available;

  try {
    const { stdout, stderr } = await run(
      python,
      [
        '-c',
        "import shutil, torch, torchaudio, demucs; print(int(shutil.which('ffmpeg') is not None))"
      ],
      { timeout: 60000, windowsHide: true }
    );

    available = stdout.trim() === '1';

    if (!available) {
      console.error('DEMUCS: FFmpeg bulunamadı.', stderr);
    }
  } catch (error) {
    available = false;
    console.error('DEMUCS KONTROL HATASI:', error);
  }

  checkedAt = Date.now();
  return available;
}

export async function separateWithModel(req, userId, filename, mode = 'balanced') {
  if (!(await modelAvailable())) {
    throw Object.assign(new Error('Demucs kurulu değil.'), { status: 503 });
  }

  if (busy) {
    throw Object.assign(
      new Error('Model şu anda başka bir ses işliyor. Biraz sonra tekrar dene.'),
      { status: 409 }
    );
  }

  const ext = extname(filename || '').toLowerCase();

  if (!['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac'].includes(ext)) {
    throw Object.assign(new Error('Desteklenen bir ses dosyası seç.'), { status: 400 });
  }

  busy = true;
  let dir;

  try {
    const chunks = [];
    let size = 0;

    for await (const chunk of req) {
      size += chunk.length;

      if (size > 100 * 1024 * 1024) {
        throw Object.assign(new Error('Dosya en fazla 100 MB olabilir.'), { status: 413 });
      }

      chunks.push(chunk);
    }

    if (!size) {
      throw Object.assign(new Error('Dosya boş.'), { status: 400 });
    }

    dir = await mkdtemp(join(tmpdir(), 'patron-vocal-'));

    const input = join(dir, 'track' + ext);
    await writeFile(input, Buffer.concat(chunks));

    const id = randomUUID();
    const job = { userId, state: 'processing' };
    results.set(id, job);

    const jobDir = dir;
    dir = undefined;

    void (async () => {
      try {
        const speedArgs = mode === 'fast'
          ? ['--shifts', '0', '--overlap', '0.1']
          : [];

        await run(
          python,
          [
            '-m', 'demucs',
            '-n', 'htdemucs',
            '--two-stems', 'vocals',
            ...speedArgs,
            '--float32',
            '--out', join(jobDir, 'out'),
            input
          ],
          {
            timeout: 30 * 60 * 1000,
            maxBuffer: 16 * 1024 * 1024,
            windowsHide: true
          }
        );

        const stem = join(jobDir, 'out', 'htdemucs', 'track');

        [job.voice, job.music] = await Promise.all([
          readFile(join(stem, 'vocals.wav')),
          readFile(join(stem, 'no_vocals.wav'))
        ]);

        job.state = 'ready';
      } catch (error) {
        console.error('DEMUCS İŞLEME HATASI:', error);
        job.state = 'failed';
      } finally {
        busy = false;

        setTimeout(() => results.delete(id), 15 * 60 * 1000).unref();

        await rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    })();

    return id;
  } catch (error) {
    busy = false;

    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }

    throw error;
  }
}

export function getModelStatus(id, userId) {
  const job = results.get(id);
  return job && job.userId === userId ? job.state : null;
}

export function getModelResult(id, userId, stem) {
  const result = results.get(id);

  if (!result || result.userId !== userId) return null;

  return stem === 'voice'
    ? result.voice
    : stem === 'music'
      ? result.music
      : null;
}
