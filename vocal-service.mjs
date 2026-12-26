
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, stat, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const run = promisify(execFile);
const python = process.env.DEMUCS_PYTHON || 'python';
const results = new Map();

let busy = false;
let checkedAt = 0;
let available = false;

export async function modelAvailable() {
  if (Date.now() - checkedAt < 60000) return available;

  try {
    const { stdout } = await run(
      python,
      [
        '-c',
        "import shutil, torch, torchaudio, demucs; print('DEMUCS: OK'); print('FFMPEG:', shutil.which('ffmpeg'))"
      ],
      {
        timeout: 120000,
        maxBuffer: 5 * 1024 * 1024,
        windowsHide: true
      }
    );

    available =
      stdout.includes('DEMUCS: OK') &&
      stdout.includes('FFMPEG:');
  } catch (error) {
    available = false;
    console.error('DEMUCS KONTROL HATASI:', error.message);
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
    dir = await mkdtemp(join(tmpdir(), 'patron-vocal-'));

    const input = join(dir, 'track' + ext);
    let size = 0;

    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        size += chunk.length;

        if (size > 100 * 1024 * 1024) {
          callback(Object.assign(
            new Error('Dosya en fazla 100 MB olabilir.'),
            { status: 413 }
          ));
          return;
        }

        callback(null, chunk);
      }
    });

    await pipeline(req, limiter, createWriteStream(input));

    if (size === 0) {
      throw Object.assign(new Error('Dosya boş.'), { status: 400 });
    }

    const id = randomUUID();
    const jobDir = dir;
    dir = undefined;

    const job = {
      userId,
      state: 'processing',
      voicePath: null,
      musicPath: null
    };

    results.set(id, job);

    void (async () => {
      try {
        const speedArgs = [
          '--shifts', '0',
          '--overlap', '0.1',
          '--segment', '5'
        ];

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
            windowsHide: true,
            env: {
              ...process.env,
              OMP_NUM_THREADS: '1',
              MKL_NUM_THREADS: '1',
              OPENBLAS_NUM_THREADS: '1'
            }
          }
        );

        const stem = join(jobDir, 'out', 'htdemucs', 'track');

        job.voicePath = join(stem, 'vocals.wav');
        job.musicPath = join(stem, 'no_vocals.wav');

        await Promise.all([
          stat(job.voicePath),
          stat(job.musicPath)
        ]);

        job.state = 'ready';
      } catch (error) {
        console.error('DEMUCS İŞLEME HATASI:', error.message);
        console.error('DEMUCS STDERR:', error.stderr);
        job.state = 'failed';
      } finally {
        busy = false;

        if (job.state === 'failed') {
          await rm(jobDir, { recursive: true, force: true }).catch(() => {});
        } else {
          setTimeout(() => {
            results.delete(id);
            rm(jobDir, { recursive: true, force: true }).catch(() => {});
          }, 15 * 60 * 1000).unref();
        }
      }
    })();

    return id;
  } catch (error) {
    busy = false;

    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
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

  if (!result || result.userId !== userId || result.state !== 'ready') {
    return null;
  }

  return stem === 'voice'
    ? result.voicePath
    : stem === 'music'
      ? result.musicPath
      : null;
}
