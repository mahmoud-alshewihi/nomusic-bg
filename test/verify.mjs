// Final check with the shipped defaults: 90% removal, protection on, floor 22%.
import fs from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { PostProcessor } = require('../dsp.js');
const SR = 48000, HOP = 512, CH = 2, SECS = 8, LAG = 512;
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
function siSdr(ref, est) {
  let sRef = 0, dot = 0; const n = Math.min(ref.length - LAG, est.length - LAG);
  for (let i = 0; i < n; i++) { dot += ref[i] * est[i + LAG]; sRef += ref[i] * ref[i]; }
  const a = dot / Math.max(1e-12, sRef); let err = 0, tgt = 0;
  for (let i = 0; i < n; i++) { const r = ref[i] * a, e = est[i + LAG]; tgt += r * r; const d = e - r; err += d * d; }
  return 10 * Math.log10(tgt / Math.max(1e-12, err));
}
function applyDsp(wet, mix, removal, protect) {
  const post = new PostProcessor({ delayHops: 0 }); post.setRemoval(removal); post.setProtect(protect);
  const out = new Float32Array(N); const dh = new Float32Array(HOP * CH), wh = new Float32Array(HOP * CH);
  for (let p = 0; p + HOP <= N; p += HOP) {
    for (let i = 0; i < HOP; i++) { dh[i * 2] = mix[p + i]; dh[i * 2 + 1] = mix[p + i]; wh[i * 2] = wet[p + i]; wh[i * 2 + 1] = wet[p + i]; }
    post.process(dh, wh, HOP);
    for (let i = 0; i < HOP; i++) out[p + i] = (wh[i * 2] + wh[i * 2 + 1]) / 2;
  }
  return out;
}
function levelStats(dry, out) {
  const win = SR / 10, r = [];
  for (let p = 0; p + win <= N - LAG; p += win) { const d = rms(dry, p, p + win); if (d < 0.01) continue; r.push(rms(out, p + LAG, p + LAG + win) / d); }
  r.sort((a, b) => a - b);
  const gone = r.filter((x) => x < 0.15).length;
  return { p5: db(r[Math.floor(r.length * 0.05)] || 0), min: db(r[0] || 0), gone, total: r.length };
}
const g = (rms(speech) * 1) / rms(music);
const mix = new Float32Array(N); for (let i = 0; i < N; i++) mix[i] = speech[i] + music[i] * g;
const wet = enhance(mix);
const ours = applyDsp(wet, mix, 90, true);
const off = applyDsp(wet, mix, 90, false);
const write = (name, arr) => fs.writeFileSync('/tmp/build/out_' + name + '.f32', Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));
write('mix', mix); write('model', wet); write('ours', ours);

const musicWet = enhance(music);
console.log('music only  : model', db(rms(musicWet, 0, N - 2 * SR) / rms(music, 0, N - 2 * SR)).toFixed(1), 'dB | ours', db(rms(applyDsp(musicWet, music, 90, true), 0, N - 2 * SR) / rms(music, 0, N - 2 * SR)).toFixed(1), 'dB');
for (const mdb of [-6, 0, 6]) {
  const gg = (rms(speech) * Math.pow(10, mdb / 20)) / rms(music);
  const m = new Float32Array(N); for (let i = 0; i < N; i++) m[i] = speech[i] + music[i] * gg;
  const w = enhance(m); const a = applyDsp(w, m, 90, true); const b = applyDsp(w, m, 90, false);
  const sa = levelStats(m, a), sb = levelStats(m, b);
  console.log(`music ${mdb > 0 ? '+' : ''}${mdb} dB | model only: SDR ${siSdr(speech, w).toFixed(1)} dB, voice below -15 dB in ${levelStats(m, w).gone}/${levelStats(m, w).total} frames`);
  console.log(`              ours 90%+protect: SDR ${siSdr(speech, a).toFixed(1)} dB, worst 100ms level ${sa.min.toFixed(1)} dB, ${sa.gone}/${sa.total} frames gone`);
  console.log(`              ours 90% noprot : SDR ${siSdr(speech, b).toFixed(1)} dB, worst ${sb.min.toFixed(1)} dB, ${sb.gone}/${sb.total} gone`);
}
