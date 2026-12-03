// Offline benchmark for the dsp.js stage: runs the real shipped WASM model, then the real
// blend/protect code, and reports speech quality, music attenuation and voice dropouts.
import fs from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { PostProcessor } = require('../dsp.js');

const SR = 48000, HOP = 512, CH = 2, SECS = 8;
const readF32 = (p) => { const b = fs.readFileSync(p); const a = new Float32Array(b.length >> 2); for (let i = 0; i < a.length; i++) a[i] = b.readFloatLE(i * 4); return a; };
const rms = (a, from = 0, to = a.length) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, to - from)); };
const db = (x) => 20 * Math.log10(Math.max(1e-12, x));

const N = SR * SECS;
const speech = readF32('/tmp/build/audio/speech.f32').subarray(0, N);
const music = readF32('/tmp/build/audio/music.f32').subarray(0, N);

const { instance } = await WebAssembly.instantiate(fs.readFileSync('assets/fastenhancer_s.wasm'), {});
const fe = instance.exports;

function enhance(mono) {
  const s = fe.fe_stream_new();
  const out = new Float32Array(mono.length);
  for (let p = 0; p + HOP <= mono.length; p += HOP) {
    const inView = new Float32Array(fe.memory.buffer, fe.fe_stream_input(s), HOP);
    for (let i = 0; i < HOP; i++) inView[i] = mono[p + i];
    fe.fe_stream_process(s, 1.0);
    const outView = new Float32Array(fe.memory.buffer, fe.fe_stream_output(s), HOP);
    out.set(outView, p);
  }
  fe.fe_stream_free(s);
  return out;
}

function bestLag(ref, est, maxLag = 1536) {
  const from = 0, len = SR * 2;
  let best = 0, bestScore = -Infinity;
  for (let lag = 0; lag <= maxLag; lag++) {
    let dot = 0;
    for (let i = 0; i < len; i += 8) dot += ref[from + i] * est[from + i + lag];
    if (dot > bestScore) { bestScore = dot; best = lag; }
  }
  return best;
}

function siSdr(ref, est, lag) {
  let sRef = 0, dot = 0;
  const n = Math.min(ref.length - lag, est.length - lag);
  for (let i = 0; i < n; i++) { dot += ref[i] * est[i + lag]; sRef += ref[i] * ref[i]; }
  const a = dot / Math.max(1e-12, sRef);
  let err = 0, tgt = 0;
  for (let i = 0; i < n; i++) { const r = ref[i] * a; const e = est[i + lag]; tgt += r * r; const d = e - r; err += d * d; }
  return 10 * Math.log10(tgt / Math.max(1e-12, err));
}

function mixAt(musicDb) {
  const g = (rms(speech) * Math.pow(10, musicDb / 20)) / rms(music);
  const mix = new Float32Array(N);
  for (let i = 0; i < N; i++) mix[i] = speech[i] + music[i] * g;
  return mix;
}

function applyDsp(wet, mix, removal, protect) {
  const post = new PostProcessor({ delayHops: 0 });
  post.setRemoval(removal);
  post.setProtect(protect);
  const out = new Float32Array(N);
  const dryHop = new Float32Array(HOP * CH), wetHop = new Float32Array(HOP * CH);
  for (let p = 0; p + HOP <= N; p += HOP) {
    for (let i = 0; i < HOP; i++) { dryHop[i * 2] = mix[p + i]; dryHop[i * 2 + 1] = mix[p + i]; wetHop[i * 2] = wet[p + i]; wetHop[i * 2 + 1] = wet[p + i]; }
    post.process(dryHop, wetHop, HOP);
    for (let i = 0; i < HOP; i++) out[p + i] = (wetHop[i * 2] + wetHop[i * 2 + 1]) / 2;
  }
  return out;
}

function dropouts(dry, out, lag) {
  const win = SR / 10;
  const ratios = [];
  for (let p = 0; p + win <= N - lag; p += win) {
    const d = rms(dry, p, p + win);
    if (d < 0.01) continue;
    ratios.push(rms(out, p + lag, p + lag + win) / d);
  }
  ratios.sort((a, b) => a - b);
  return { p5: db(ratios[Math.floor(ratios.length * 0.05)] || 0), min: db(ratios[0] || 0), dropped: ratios.filter((r) => r < 0.3).length, total: ratios.length };
}

const speechWet = enhance(speech);
const LAG = bestLag(speech, speechWet);
console.log('pipeline lag:', LAG, 'samples =', (LAG / SR * 1000).toFixed(1), 'ms');

const musicWet = enhance(music);
console.log('music alone, model only  :', db(rms(musicWet, 0, N - 2 * SR) / rms(music, 0, N - 2 * SR)).toFixed(1), 'dB');
console.log('music alone, protect on  :', db(rms(applyDsp(musicWet, music, 100, true), 0, N - 2 * SR) / rms(music, 0, N - 2 * SR)).toFixed(1), 'dB');

console.log('\n' + 'condition'.padEnd(58), 'SI-SDR', 'p5 lvl', 'min lvl', 'dropped');
for (const musicDb of [-6, 0, 6]) {
  const mix = mixAt(musicDb);
  const wet = enhance(mix);
  const tag = `music ${musicDb > 0 ? '+' : ''}${musicDb} dB`;
  const base = dropouts(mix, wet, LAG);
  console.log(`${tag} | model only`.padEnd(58), siSdr(speech, wet, LAG).toFixed(1).padStart(6), base.p5.toFixed(1).padStart(7), base.min.toFixed(1).padStart(7), `${base.dropped}/${base.total}`.padStart(9));
  for (const [removal, protect] of [[100, true], [90, true], [80, true], [100, false]]) {
    const out = applyDsp(wet, mix, removal, protect);
    const d = dropouts(mix, out, LAG);
    console.log(`${tag} | removal ${removal}% protect ${protect ? 'on ' : 'off'}`.padEnd(58), siSdr(speech, out, LAG).toFixed(1).padStart(6), d.p5.toFixed(1).padStart(7), d.min.toFixed(1).padStart(7), `${d.dropped}/${d.total}`.padStart(9));
  }
}
