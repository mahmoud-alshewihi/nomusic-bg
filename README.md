# NoMusic BG

Removes background music from any tab in Chrome or Edge, and keeps the cleaned audio playing when
you switch tabs or minimise the window.

Built on [NoMusic](https://github.com/mohamedsadiqaguenaou/NoMusic) by mohamedsadiqaguenaou (ISC
licence). The FastEnhancer WASM model and the audio pipeline are theirs. This build changes three
things people asked for.

## What is different from NoMusic

**1. The audio keeps playing when you leave the tab.**
NoMusic follows whichever tab you are looking at: it stops capture and mutes the tab you leave, so
the sound dies as soon as you switch away to listen. Here the extension pins one tab. You start it
on a tab, and that tab's audio stays captured and keeps playing out of the extension's offscreen
document while you browse, work, or minimise the window.

**2. Music removal strength slider.**
NoMusic always runs the model at full strength. Here the output is
`removal * model + (1 - removal) * original`, so you can mix part of the untouched audio back in.
Lower values sound more natural; 100% is the model alone.

**3. Quiet speech protection.**
The model sometimes decides that quiet or half-covered speech is music and drops it. With
protection on, the output is never allowed to fall below 22% of the original level while something
is playing, so a word cannot disappear completely. The original audio is mixed back in just enough
to hold that floor, and a soft limiter keeps the result from clipping. Turn it off if you want the
maximum amount of music removed.

Everything runs on your machine: no server, no upload, no network requests during processing.

## Install (load unpacked)

1. Download or clone this repository.
2. Open `chrome://extensions` (or `edge://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and pick this folder.
5. Open a video, click the toolbar icon, press **Start on this tab**.

`Alt+Shift+M` starts or stops it on the current tab without opening the popup.

## How it works

- `background.js` owns the session: one pinned tab, the settings, and the offscreen document.
- `offscreen.js` captures the tab (`tabCapture`), builds the audio graph, and plays the result back
  from the offscreen document. That is why playback survives a tab switch.
- `fastenhancer-worker.js` runs the FastEnhancer WASM model on 512-sample hops.
- `dsp.js` sits right after the model: it blends the original back in and holds the voice floor.
- `rnnoise-worklet.js` runs RNNoise per channel after that for extra noise suppression.
- `popup.html` / `popup.js` is the UI (Arabic and English).

Pipeline: `tab audio -> FastEnhancer (WASM) -> dsp.js blend + voice floor -> RNNoise -> speakers`.

## Measured behaviour

Offline benchmark (`test/verify.mjs`), real 48 kHz audio: 8 s of speech mixed with 8 s of orchestral
music, run through the shipped `fastenhancer_s.wasm`, then through `dsp.js`. The metric is SI-SDR
against the clean speech (higher is better) and the worst 100 ms output level relative to the
original.

| music level | model only | worst 100 ms | voice gone | this build (90% + protect) | worst 100 ms | voice gone |
|---|---|---|---|---|---|---|
| -6 dB | SI-SDR 9.8 dB | -20.1 dB | 4 of 69 frames | SI-SDR 6.8 dB | -11.5 dB | 0 of 69 |
| 0 dB | SI-SDR 5.1 dB | -20.9 dB | 17 of 76 frames | SI-SDR 2.4 dB | -11.9 dB | 0 of 76 |
| +6 dB (music louder) | SI-SDR 0.3 dB | -20.6 dB | 20 of 78 frames | SI-SDR -2.9 dB | -12.4 dB | 0 of 78 |

"Voice gone" counts 100 ms windows where the output sits more than 15 dB under the original while
something is playing. With protection on that never happens. The price is that the protection mixes
some original audio back, so pure instrumental passages are attenuated by about 10 dB instead of
17 dB. Turn protection off for maximum removal, or raise the removal slider.

Limits, honestly:

- When the music is louder than the voice (+6 dB), the voice comes out intact but the music is still
  the louder element. No real-time model fixes that case.
- The model runs per 512-sample hop, so there is about 11 ms of latency.
- Standard model costs roughly a third of one CPU core while running; Lite costs about 5% and sounds
  noticeably worse. RAM is small (a few MB).
- The extension runs on `http` and `https` pages. It cannot capture `chrome://` pages, the Chrome Web
  Store, or other extensions' pages.

## Permissions

- `tabCapture` + `activeTab`: capture the audio of the tab you start it on.
- `tabs`: show which tab is being filtered and keep the session tied to it.
- `storage`: remember your slider, toggle and model choice.
- `offscreen`: run the audio graph and play the processed audio outside the popup.
- `scripting`: inject `content.js`, which works around Chrome's fullscreen bug while a tab is being
  captured.

No host permissions, no remote code, no analytics.

## Development

```
node test/verify.mjs               # benchmark the dsp stage against the real WASM model
node test/worker-integration.mjs   # run fastenhancer-worker.js itself and compare with the reference
```

`test/bench.mjs` and `test/grid.mjs` are the exploratory runs behind the numbers above; they expect
two 48 kHz mono float files (speech and music) under `/tmp/build/audio/`.

`wasm/` holds the ONNX to WASM compiler and the Rust runtime used to build the model modules; it is
build tooling only and can be dropped when packaging.

## Licence

ISC. See `LICENSE`. Original work copyright the NoMusic contributors; this build adds its own
changes under the same licence.
