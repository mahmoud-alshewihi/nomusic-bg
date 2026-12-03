// Runs fastenhancer-worker.js itself in Node (shimmed) and checks that the worker's real output
// matches the offline reference: model output blended by dsp.js. Catches wiring bugs in
// importScripts / finishFrame / the ring buffers that a syntax check cannot.
import fs from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { PostProcessor } = require('../dsp.js');

const HOP = 512, CH = 2, SR = 48000;
const readF32 = (p) => { const b = fs.readFileSync(p); const a = new Float32Array(b.length >> 2); for (let i = 0; i < a.length; i++) a[i] = b.readFloatLE(i * 4); return a; };

// ---- worker environment shim ----
const messages = [];
globalThis.self = globalThis;
globalThis.location = { origin: 'chrome-extension://nomusicbg', href: 'chrome-extension://nomusicbg/fastenhancer-worker.js' };
globalThis.postMessage = (m) => messages.push(m);
globalThis.importScripts = (p) => { (0, eval)(fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8')); };
globalThis.fetch = async (url) => {
  const p = String(url).replace(/^.*?\/(assets\/)/, '/tmp/build/nomusic-bg/$1');
  const buf = fs.readFileSync(p);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return { ok: true, arrayBuffer: async () => ab };
};
(0, eval)(fs.readFileSync(new URL('../fastenhancer-worker.js', import.meta.url), 'utf8'));

// ---- ring buffer helpers (same layout as the extension) ----
const capacity = (sab) => (sab.byteLength - 8) / 4;
function push(sab, data) {
  const wr = new Uint32Array(sab, 0, 1), rd = new Uint32Array(sab, 4, 1);
  const storage = new Float32Array(sab, 8, capacity(sab));
  const w = Atomics.load(wr, 0), r = Atomics.load(rd, 0);
  const free = capacity(sab) - 1 - ((w + capacity(sab) - r) % capacity(sab));
  if (free < data.length) return 0;
  for (let i = 0; i < data.length; i++) storage[(w + i) % capacity(sab)] = data[i];
  Atomics.store(wr, 0, (w + data.length) % capacity(sab));
  return data.length;
}
function available(sab) {
  const wr = Atomics.load(new Uint32Array(sab, 0, 1), 0), rd = Atomics.load(new Uint32Array(sab, 4, 1), 0);
  return (wr + capacity(sab) - rd) % capacity(sab);
}
function pop(sab, n) {
  const wr = new Uint32Array(sab, 0, 1), rd = new Uint32Array(sab, 4, 1);
  const storage = new Float32Array(sab, 8, capacity(sab));
  const r = Atomics.load(rd, 0), have = available(sab);
  const take = Math.min(n, have);
  const out = new Float32Array(take);
  for (let i = 0; i < take; i++) out[i] = storage[(r + i) % capacity(sab)];
  Atomics.store(rd, 0, (r + take) % capacity(sab));
  return out;
}

const SR_MS = 160;
const SAB_FRAMES = Math.ceil((SR * CH * SR_MS) / 1000);
const SAB_BYTES = SAB_FRAMES * 4 + 8;
const rawSab = new SharedArrayBuffer(SAB_BYTES);
const denoSab = new SharedArrayBuffer(SAB_BYTES);

const speech = readF32('/tmp/build/audio/speech.f32').subarray(0, SR * 4);
const music = readF32('/tmp/build/audio/music.f32').subarray(0, SR * 4);
const g = Math.sqrt(0.5) * (rmsOf(speech) / rmsOf(music));
const mix = new Float32Array(speech.length);
for (let i = 0; i < mix.length; i++) mix[i] = speech[i] + music[i] * g;
function rmsOf(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return Math.sqrt(s / a.length); }

self.onmessage({ data: { command: 'init', rawSab, denoisedSab: denoSab, modelUrl: 'assets/fastenhancer_s.wasm', removal: 90, protect: true } });
await new Promise((r) => setTimeout(r, 3000));
const setup = messages.find((m) => m.type === 'SETUP_AWP');
console.log('worker setup:', setup ? 'ok' : 'MISSING', messages.filter((m) => m.type === 'ERROR').map((m) => m.error));

const rawWritePtr = new Int32Array(rawSab, 0, 1);
const out = [];
for (let p = 0; p + HOP <= mix.length; p += HOP) {
  const hop = new Float32Array(HOP * CH);
  for (let i = 0; i < HOP; i++) { hop[i * 2] = mix[p + i]; hop[i * 2 + 1] = mix[p + i]; }
  let guard = 0;
  while (push(rawSab, hop) === 0 && guard++ < 100) { await new Promise((r) => setTimeout(r, 5)); pop(denoSab, 4096); }
  Atomics.notify(rawWritePtr, 0);
  await new Promise((r) => setTimeout(r, 1));
  const got = pop(denoSab, 1 << 20);
  if (got.length) out.push(got);
}
await new Promise((r) => setTimeout(r, 500));
const tail = pop(denoSab, 1 << 20);
if (tail.length) out.push(tail);

const total = out.reduce((n, a) => n + a.length, 0);
const merged = new Float32Array(total);
let off = 0;
for (const a of out) { merged.set(a, off); off += a.length; }
console.log('worker output frames:', total / CH, 'expected ~', mix.length, '| rms', rmsOf(merged).toFixed(4));

// offline reference: model (wet=1) then the same dsp settings
const { instance } = await WebAssembly.instantiate(fs.readFileSync('assets/fastenhancer_s.wasm'), {});
const fe = instance.exports;
const s = fe.fe_stream_new();
const wet = new Float32Array(mix.length);
for (let p = 0; p + HOP <= mix.length; p += HOP) {
  const iv = new Float32Array(fe.memory.buffer, fe.fe_stream_input(s), HOP);
  for (let i = 0; i < HOP; i++) iv[i] = mix[p + i];
  fe.fe_stream_process(s, 1.0);
  wet.set(new Float32Array(fe.memory.buffer, fe.fe_stream_output(s), HOP), p);
}
fe.fe_stream_free(s);
const post = new PostProcessor({ delayHops: 0 }); post.setRemoval(90); post.setProtect(true);
const ref = new Float32Array(mix.length);
const dh = new Float32Array(HOP * CH), wh = new Float32Array(HOP * CH);
for (let p = 0; p + HOP <= mix.length; p += HOP) {
  for (let i = 0; i < HOP; i++) { dh[i * 2] = mix[p + i]; dh[i * 2 + 1] = mix[p + i]; wh[i * 2] = wet[p + i]; wh[i * 2 + 1] = wet[p + i]; }
  post.process(dh, wh, HOP);
  for (let i = 0; i < HOP; i++) { ref[p + i] = wh[i * 2]; }
}

const n = Math.min(merged.length, ref.length * CH);
let num = 0, den = 0, e1 = 0, e2 = 0;
for (let i = 0; i < n; i += 2) { num += merged[i] * ref[i / 2]; e1 += merged[i] * merged[i]; e2 += ref[i / 2] * ref[i / 2]; }
const corr = num / Math.sqrt(Math.max(1e-12, e1 * e2));
console.log('correlation with offline reference:', corr.toFixed(4));
console.log(corr > 0.98 ? 'PASS: worker output matches the reference pipeline' : 'FAIL: worker output does not match');
