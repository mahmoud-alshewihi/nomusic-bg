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
  const s = fe.fe_stream_new(); const out = new Float32Array(mono.length);
  for (let p = 0; p + HOP <= mono.length; p += HOP) {
    const iv = new Float32Array(fe.memory.buffer, fe.fe_stream_input(s), HOP);
    for (let i = 0; i < HOP; i++) iv[i] = mono[p + i];
    fe.fe_stream_process(s, 1.0);
    out.set(new Float32Array(fe.memory.buffer, fe.fe_stream_output(s), HOP), p);
  }
  fe.fe_stream_free(s); return out;
}
function siSdr(ref, est, lag) {
  let sRef = 0, dot = 0; const n = Math.min(ref.length - lag, est.length - lag);
  for (let i = 0; i < n; i++) { dot += ref[i] * est[i + lag]; sRef += ref[i] * ref[i]; }
  const a = dot / Math.max(1e-12, sRef); let err = 0, tgt = 0;
  for (let i = 0; i < n; i++) { const r = ref[i] * a, e = est[i + lag]; tgt += r * r; const d = e - r; err += d * d; }
  return 10 * Math.log10(tgt / Math.max(1e-12, err));
}
const LAG = 512;
function mixAt(musicDb) { const g = (rms(speech) * Math.pow(10, musicDb / 20)) / rms(music); const m = new Float32Array(N); for (let i = 0; i < N; i++) m[i] = speech[i] + music[i] * g; return m; }
function applyDsp(wet, mix, removal, cfg) {
  const post = new PostProcessor(Object.assign({ delayHops: 0 }, cfg)); post.setRemoval(removal); post.setProtect(cfg.protect !== false);
  const out = new Float32Array(N); const dh = new Float32Array(HOP * CH), wh = new Float32Array(HOP * CH);
  for (let p = 0; p + HOP <= N; p += HOP) {
    for (let i = 0; i < HOP; i++) { dh[i * 2] = mix[p + i]; dh[i * 2 + 1] = mix[p + i]; wh[i * 2] = wet[p + i]; wh[i * 2 + 1] = wet[p + i]; }
    post.process(dh, wh, HOP);
    for (let i = 0; i < HOP; i++) out[p + i] = (wh[i * 2] + wh[i * 2 + 1]) / 2;
  }
  return out;
}
function dropouts(dry, out) {
  const win = SR / 10, r = [];
  for (let p = 0; p + win <= N - LAG; p += win) { const d = rms(dry, p, p + win); if (d < 0.01) continue; r.push(rms(out, p + LAG, p + LAG + win) / d); }
  r.sort((a, b) => a - b);
  return { p5: db(r[Math.floor(r.length * 0.05)] || 0), min: db(r[0] || 0), dropped: r.filter((x) => x < 0.3).length, total: r.length };
}
const musicWet = enhance(music);
const configs = [
  { name: 'no protect', protect: false },
  { name: 'floor .22 only', floorRatio: 0.22, dipRatio: 0 },
  { name: 'floor .30 only', floorRatio: 0.30, dipRatio: 0 },
  { name: 'floor .22 + fast dip', floorRatio: 0.22, dipRatio: 0.5, refDecay: 0.97 },
  { name: 'floor .22 + slow dip', floorRatio: 0.22, dipRatio: 0.5, refDecay: 0.995 }
];
console.log('config'.padEnd(24), 'music-only att', ' | mix 0dB: SDR  p5   min  drop  | mix +6dB: SDR  p5   min  drop');
for (const cfg of configs) {
  const att = db(rms(applyDsp(musicWet, music, 100, cfg), 0, N - 2 * SR) / rms(music, 0, N - 2 * SR));
  let line = cfg.name.padEnd(24) + att.toFixed(1).padStart(9) + ' dB  |';
  for (const mdb of [0, 6]) {
    const mix = mixAt(mdb); const wet = enhance(mix); const out = applyDsp(wet, mix, 100, cfg); const d = dropouts(mix, out);
    line += ` ${siSdr(speech, out, LAG).toFixed(1).padStart(6)} ${d.p5.toFixed(1).padStart(6)} ${d.min.toFixed(1).padStart(6)} ${(d.dropped + '/' + d.total).padStart(7)} |`;
  }
  console.log(line);
}
