/**
 * dsp.js - blend + voice-protection stage for NoMusic BG.
 *
 * The FastEnhancer model returns one 512-sample hop of "music removed" audio per hop.
 * This stage sits right after the model, inside fastenhancer-worker.js, and does two things:
 *
 *   1. BLEND   out = removal * model + (1 - removal) * original
 *              So a slider can put some of the original audio back and the voice stops
 *              sounding metallic or half-removed.
 *
 *   2. PROTECT The model sometimes decides that quiet or half-covered speech is music and
 *              drops it. When the model's output falls well below the original level while
 *              someone is talking, this stage mixes the original back in - just enough to
 *              keep the output at `floorRatio` of the original level. It never adds more than
 *              `maxResidual` of the original, and it leaves silent frames alone.
 *
 * Both signals are hop-aligned inside the worker, so no delay compensation is needed for the
 * default delayHops = 0. If a model build ever adds latency, set delayHops = 1.
 *
 * Loaded with importScripts('dsp.js') in the worker and with require() in the test harness.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NoMusicBG = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CH = 2;

  function PostProcessor(opts) {
    opts = opts || {};
    this.removal = 0.85;      // 1 = model output only, 0 = original untouched
    this.protect = true;      // mix the original back when the model drops the voice
    this.floorRatio = 0.22;   // absolute floor: stay above 22% of the original level while someone talks
    this.maxDryShare = 0.6;   // never let the original supply more than 60% of the output level
    this.gateRms = 0.0012;    // ~ -58 dBFS: quieter than this counts as silence
    this.maxResidual = 0.9;   // never add more than 90% of the original back
    if (opts.floorRatio != null) this.floorRatio = opts.floorRatio;
    if (opts.maxDryShare != null) this.maxDryShare = opts.maxDryShare;
    this.delayHops = opts.delayHops || 0;
    this.alpha = 0;           // smoothed amount of original added for protection
    this.limiterGain = 1;
    this.lastDryRms = 0;
    this.lastOutRms = 0;
    this._cur = null;
    this._prev = null;
  }

  PostProcessor.prototype.setRemoval = function (percent) {
    const v = Number(percent);
    this.removal = isNaN(v) ? 1 : Math.max(0, Math.min(1, v / 100));
  };

  PostProcessor.prototype.setProtect = function (on) {
    this.protect = !!on;
  };

  PostProcessor.prototype.reset = function () {
    this.alpha = 0;
    this.limiterGain = 1;
    this.lastDryRms = 0;
    this.lastOutRms = 0;
    if (this._cur) this._cur.fill(0);
    if (this._prev) this._prev.fill(0);
  };

  // Returns the dry hop aligned with the model output, or null while the delay line primes.
  PostProcessor.prototype._alignDry = function (dry, n) {
    if (this.delayHops <= 0) return dry;
    if (!this._cur) {
      this._cur = new Float32Array(n);
      this._prev = new Float32Array(n);
    }
    const out = this._prev;
    this._prev = this._cur;
    this._cur = out;
    this._cur.set(dry.subarray(0, n));
    return out;
  };

  /**
   * @param {Float32Array} dry  interleaved stereo hop, straight from the tab
   * @param {Float32Array} wet  interleaved stereo hop, model output - modified in place
   * @param {number} frames     samples per channel in this hop (512)
   */
  PostProcessor.prototype.process = function (dry, wet, frames) {
    const n = (frames || 512) * CH;
    const src = this._alignDry(dry, n);

    if (this.removal < 1 && src) {
      const keep = 1 - this.removal;
      for (let i = 0; i < n; i++) wet[i] = wet[i] * this.removal + src[i] * keep;
    }

    let drySum = 0;
    let outSum = 0;
    for (let i = 0; i < n; i++) {
      const d = src ? src[i] : 0;
      const w = wet[i];
      drySum += d * d;
      outSum += w * w;
    }
    const dryRms = Math.sqrt(drySum / n);
    const outRms = Math.sqrt(outSum / n);
    this.lastDryRms = dryRms;
    this.lastOutRms = outRms;

    let alphaTarget = 0;
    if (this.protect && src && dryRms > this.gateRms) {
      let target = this.floorRatio * dryRms;                // never let the voice sit below this
      target = Math.min(target, this.maxDryShare * dryRms); // the original never dominates the output
      if (outRms < target) {
        const need = Math.sqrt(Math.max(0, target * target - outRms * outRms));
        alphaTarget = Math.min(this.maxResidual, need / Math.max(dryRms, 1e-9));
      }
    }
    // Fast to rescue a dropped word, slow to let go so the level does not pump.
    const coeff = alphaTarget > this.alpha ? 0.55 : 0.07;
    this.alpha += (alphaTarget - this.alpha) * coeff;

    if (this.alpha > 0.001 && src) {
      const a = this.alpha;
      for (let i = 0; i < n; i++) wet[i] += src[i] * a;
    }

    // Soft peak limiter: adding the original back can push the mix over full scale.
    let peak = 0;
    for (let i = 0; i < n; i++) {
      const v = wet[i] < 0 ? -wet[i] : wet[i];
      if (v > peak) peak = v;
    }
    const g = peak > 0.98 ? 0.98 / peak : 1;
    this.limiterGain = g < this.limiterGain ? g : this.limiterGain + (1 - this.limiterGain) * 0.15;
    if (this.limiterGain < 0.999) {
      for (let i = 0; i < n; i++) wet[i] *= this.limiterGain;
    }
    return this;
  };

  return { PostProcessor: PostProcessor, CHANNELS: CH };
});
