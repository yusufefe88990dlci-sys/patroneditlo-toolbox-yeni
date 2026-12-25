// Stereo, frequency-dependent center extraction with overlap-add synthesis.
const N = 4096;
const HOP = N / 4;
const HALF = N / 2;
const windowFn = Float64Array.from({ length: N }, (_, i) => Math.sin(Math.PI * (i + 0.5) / N));
const cos = Float64Array.from({ length: HALF }, (_, i) => Math.cos(2 * Math.PI * i / N));
const sin = Float64Array.from({ length: HALF }, (_, i) => Math.sin(2 * Math.PI * i / N));
const reverse = new Uint32Array(N);
for (let i = 1; i < N; i++) reverse[i] = (reverse[i >> 1] >> 1) | ((i & 1) * HALF);

function fft(re, im, inverse) {
  for (let i = 0; i < N; i++) {
    const j = reverse[i];
    if (j > i) {
      const r = re[i], v = im[i]; re[i] = re[j]; im[i] = im[j]; re[j] = r; im[j] = v;
    }
  }
  for (let size = 2; size <= N; size *= 2) {
    const half = size / 2, step = N / size;
    for (let start = 0; start < N; start += size) {
      for (let j = 0; j < half; j++) {
        const k = j * step, wr = cos[k], wi = inverse ? sin[k] : -sin[k];
        const a = start + j, b = a + half;
        const tr = wr * re[b] - wi * im[b], ti = wr * im[b] + wi * re[b];
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
  if (inverse) for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
}

self.onmessage = ({ data }) => {
  try {
    const left = new Float32Array(data.left), right = new Float32Array(data.right);
    const rate = data.rate, strength = Math.max(0.5, Math.min(2, data.strength || 1));
    const voice = new Float32Array(left.length);
    const mr = new Float64Array(N), mi = new Float64Array(N);
    const sr = new Float64Array(N), si = new Float64Array(N);
    const raw = new Float64Array(HALF + 1), previous = new Float64Array(HALF + 1);
    const power = new Float64Array(HALF + 1), contrast = new Float64Array(HALF + 1);
    const envelope = new Float64Array(HALF + 1), maskHistory = new Float64Array(HALF + 1);
    const sideEnvelope = new Float64Array(HALF + 1);
    const binHz = rate / N;
    const pitches = [];
    for (let hz = 75; hz <= 950; hz *= Math.pow(2, 1 / 24)) {
      const bins = [];
      for (let h = 1; h <= 8; h++) {
        const k = Math.round(h * hz / binHz);
        if (k < HALF - 4) bins.push(k);
      }
      pitches.push({ hz, bins });
    }
    let lastPitch = 0, initialized = false;
    const band = Float64Array.from({ length: HALF + 1 }, (_, k) => {
      const hz = k * rate / N;
      return Math.min(1, Math.max(0, (hz - 75) / 100)) * Math.min(1, Math.max(0, (8500 - hz) / 1800));
    });
    const frames = Math.ceil((left.length + N - HOP) / HOP);
    let frame = 0;
    for (let start = -(N - HOP); start < left.length; start += HOP) {
      for (let i = 0; i < N; i++) {
        const p = start + i, l = p >= 0 && p < left.length ? left[p] : 0;
        const r = p >= 0 && p < right.length ? right[p] : 0;
        mr[i] = (l + r) * 0.5 * windowFn[i]; mi[i] = 0;
        sr[i] = (l - r) * 0.5 * windowFn[i]; si[i] = 0;
      }
      fft(mr, mi, false); fft(sr, si, false);
      for (let k = 0; k <= HALF; k++) {
        const m = mr[k] * mr[k] + mi[k] * mi[k];
        const s = sr[k] * sr[k] + si[k] * si[k];
        power[k] = m;
        // Track stereo energy over several frames to stabilize the center image.
        envelope[k] = initialized ? 0.68 * envelope[k] + 0.32 * m : m;
        sideEnvelope[k] = initialized ? 0.68 * sideEnvelope[k] + 0.32 * s : s;
      }
      initialized = true;
      for (let k = 4; k < HALF - 4; k++) {
        const nearby = (power[k-4] + power[k-3] + power[k+3] + power[k+4]) * 0.25;
        contrast[k] = Math.max(0, Math.min(4, Math.log((power[k] + 1e-10) / (nearby + 1e-10))));
      }
      let pitch = 0, best = 0;
      for (const candidate of pitches) {
        let score = 0;
        for (let h = 0; h < candidate.bins.length; h++) score += contrast[candidate.bins[h]] / Math.sqrt(h + 1);
        score /= Math.max(1, candidate.bins.length);
        if (lastPitch) score *= 1 - 0.12 * Math.min(1, Math.abs(Math.log2(candidate.hz / lastPitch)));
        if (score > best) { best = score; pitch = candidate.hz; }
      }
      lastPitch = best > 0.7 ? pitch : 0;
      const harmonicWeight = Math.min(0.58, Math.max(0, (best - 0.7) * 0.28));
      for (let k = 0; k <= HALF; k++) {
        const m = power[k];
        const s = sr[k] * sr[k] + si[k] * si[k];
        const stableCenter = envelope[k] / (envelope[k] + strength * sideEnvelope[k] + 1e-12);
        const instantaneousCenter = Math.max(0, (m - strength * s) / (m + 1e-12));
        raw[k] = instantaneousCenter * (0.35 + 0.65 * stableCenter);
      }
      for (let k = 0; k <= HALF; k++) {
        const smooth = (raw[Math.max(0, k - 1)] + 2 * raw[k] + raw[Math.min(HALF, k + 1)]) / 4;
        let harmonic = 1;
        if (pitch && harmonicWeight > 0 && k > 0) {
          const hz = k * binHz, h = Math.max(1, Math.round(hz / pitch));
          const distance = Math.abs(hz - h * pitch);
          const width = Math.max(binHz * 1.5, hz * 0.012);
          harmonic = Math.exp(-0.5 * Math.pow(distance / width, 2));
        }
        // Reduce short broadband transients while retaining consonant energy.
        const transient = Math.min(1, (envelope[k] + 1e-10) / (power[k] + 1e-10));
        const tonal = Math.min(1, Math.max(0, contrast[k]) / 1.6);
        const tonalWeight = harmonicWeight * 0.35;
        const target = Math.pow(Math.max(0, smooth * 0.7 + previous[k] * 0.3), 1.35) * band[k]
          * (1 - harmonicWeight + harmonicWeight * harmonic)
          * (1 - tonalWeight + tonalWeight * tonal) * (0.72 + 0.28 * transient);
        // A short release prevents musical noise without smearing attacks.
        const mask = target >= maskHistory[k] ? target : 0.75 * target + 0.25 * maskHistory[k];
        maskHistory[k] = mask;
        previous[k] = smooth;
        mr[k] *= mask; mi[k] *= mask;
        if (k > 0 && k < HALF) { mr[N-k] *= mask; mi[N-k] *= mask; }
      }
      fft(mr, mi, true);
      for (let i = 0; i < N; i++) {
        const p = start + i;
        if (p >= 0 && p < voice.length) voice[p] += mr[i] * windowFn[i] * 0.5;
      }
      if (++frame % 64 === 0) self.postMessage({ progress: Math.min(99, Math.round(frame / frames * 100)) });
    }
    const l = new Float32Array(left.length), r = new Float32Array(right.length);
    for (let i = 0; i < left.length; i++) { l[i] = left[i] - voice[i]; r[i] = right[i] - voice[i]; }
    self.postMessage({ voice: voice.buffer, left: l.buffer, right: r.buffer }, [voice.buffer, l.buffer, r.buffer]);
  } catch (error) {
    self.postMessage({ error: error.message || 'Ses işlenemedi.' });
  }
};
