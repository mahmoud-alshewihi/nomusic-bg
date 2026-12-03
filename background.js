/**
 * background.js — NoMusic BG service worker
 *
 * The extension pins one tab. You start it on a tab; that tab's audio is captured, cleaned in
 * the offscreen document, and played back from there. Playback lives in the offscreen document,
 * so switching tabs or minimising the window does not stop the sound.
 *
 * (The original NoMusic follows the active tab instead: it stops capture and mutes the tab you
 * leave, which is why audio dies as soon as you switch away to listen.)
 *
 * It also owns the settings (music removal %, voice protection, model) and relays messages
 * between the popup and the offscreen engine.
 */

'use strict';

const MODEL_FILES = { lite: 'assets/fastenhancer_t.wasm', standard: 'assets/fastenhancer_s.wasm' };
const DEFAULTS = { removal: 90, protect: true, model: 'standard' };

let settings = Object.assign({}, DEFAULTS);
let session = null;          // { tabId, title } — the pinned tab, null when off
let offscreenCreating = false;

chrome.storage.local.get(['nm_removal', 'nm_protect', 'nm_model'], (r) => {
  if (typeof r.nm_removal === 'number') settings.removal = r.nm_removal;
  if (typeof r.nm_protect === 'boolean') settings.protect = r.nm_protect;
  if (r.nm_model === 'lite' || r.nm_model === 'standard') settings.model = r.nm_model;
});

function persistSettings() {
  chrome.storage.local.set({
    nm_removal: settings.removal,
    nm_protect: settings.protect,
    nm_model: settings.model
  });
}

function modelUrl() {
  return chrome.runtime.getURL(MODEL_FILES[settings.model] || MODEL_FILES.standard);
}

function toEngine(msg) {
  return chrome.runtime.sendMessage(msg).catch(() => null);
}

function toPopup(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {}); // popup may be closed
}

// ── Offscreen document ───────────────────────────────────────────────────────

async function ensureOffscreen() {
  try {
    if (await chrome.offscreen.hasDocument()) return;
  } catch (_) {
    return;
  }
  if (offscreenCreating) {
    await new Promise((resolve) => {
      const iv = setInterval(async () => {
        try {
          if (await chrome.offscreen.hasDocument()) { clearInterval(iv); resolve(); }
        } catch (_) { clearInterval(iv); resolve(); }
      }, 100);
    });
    return;
  }
  offscreenCreating = true;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'Capture tab audio, run FastEnhancer plus RNNoise on it, and play the cleaned audio back.'
    });
  } catch (err) {
    console.warn('[NoMusicBG] ensureOffscreen:', err && err.message);
  } finally {
    offscreenCreating = false;
  }
}

// ── Session ─────────────────────────────────────────────────────────────────

async function startSession(tabId, streamId) {
  if (tabId == null || !streamId) throw new Error('missing tab or stream');

  await stopSession(true);
  await ensureOffscreen();

  session = { tabId: tabId, title: '' };
  try {
    const tab = await chrome.tabs.get(tabId);
    session.title = tab.title || '';
  } catch (_) {}

  // tabCapture routes the tab's audio into our stream, so mute it to avoid a doubled signal
  // if Chrome ever plays it locally too. It is unmuted again on stop.
  chrome.tabs.update(tabId, { muted: true }).catch(() => {});

  await toEngine({
    type: 'DF_START',
    streamId: streamId,
    tabId: tabId,
    modelUrl: modelUrl(),
    removal: settings.removal,
    protect: settings.protect
  });

  injectFullscreenScript(tabId);
  return session;
}

async function stopSession(silent) {
  const current = session;
  session = null;
  if (current && current.tabId != null) {
    chrome.tabs.update(current.tabId, { muted: false }).catch(() => {});
  }
  await toEngine({ type: 'DF_STOP' });
  if (!silent) toPopup({ type: 'NM_STATE' });
}

function injectFullscreenScript(tabId) {
  chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['content.js'] }).catch(() => {});
}

function stateSnapshot() {
  return {
    active: !!session,
    tabId: session ? session.tabId : null,
    title: session ? session.title : '',
    settings: settings
  };
}

// ── Messages ────────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  // content.js fullscreen workaround (tabCapture blocks true OS fullscreen)
  if (msg.type === 'ENTER_FULLSCREEN' || msg.type === 'EXIT_FULLSCREEN') {
    if (!sender.tab || !session || sender.tab.id !== session.tabId) return false;
    const winId = sender.tab.windowId;
    if (msg.type === 'ENTER_FULLSCREEN') {
      chrome.windows.get(winId, (win) => {
        if (win && win.state === 'fullscreen') return;
        chrome.storage.local.set({ ['nmWindowState_' + winId]: (win && win.state) || 'maximized' });
        chrome.windows.update(winId, { state: 'fullscreen' }).catch(() => {});
      });
    } else {
      chrome.storage.local.get(['nmWindowState_' + winId], (res) => {
        const prev = res['nmWindowState_' + winId] || 'maximized';
        chrome.windows.update(winId, { state: prev }).catch(() => {});
      });
    }
    return false;
  }

  switch (msg.type) {
    case 'NM_GET_STATE':
      sendResponse(stateSnapshot());
      return false;

    case 'NM_START':
      startSession(msg.tabId, msg.streamId)
        .then(() => sendResponse({ ok: true, state: stateSnapshot() }))
        .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
      return true;

    case 'NM_STOP':
      stopSession(false).then(() => sendResponse({ ok: true, state: stateSnapshot() }));
      return true;

    case 'NM_SET_REMOVAL':
      settings.removal = Math.max(0, Math.min(100, msg.value | 0));
      persistSettings();
      toEngine({ type: 'DF_SET_REMOVAL', value: settings.removal });
      sendResponse({ ok: true });
      return false;

    case 'NM_SET_PROTECT':
      settings.protect = !!msg.value;
      persistSettings();
      toEngine({ type: 'DF_SET_PROTECT', value: settings.protect });
      sendResponse({ ok: true });
      return false;

    case 'NM_SET_MODEL':
      if (msg.value === 'lite' || msg.value === 'standard') {
        settings.model = msg.value;
        persistSettings();
      }
      sendResponse({ ok: true, settings: settings });
      return false;

    // ── Offscreen → popup ──
    case 'DF_STATUS':
      if (session && (msg.state === 'error' || msg.state === 'stopped')) {
        const tabId = session.tabId;
        session = null;
        if (tabId != null) chrome.tabs.update(tabId, { muted: false }).catch(() => {});
      }
      toPopup(msg);
      return false;

    case 'DF_FREQ_DATA':
    case 'ENGINE_READY':
    case 'NOMUSIC_KEEPALIVE':
      toPopup(msg);
      return false;

    default:
      return false;
  }
});

// ── Tab lifecycle ──────────────────────────────────────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  if (session && session.tabId === tabId) stopSession(false);
});

// Keep the fullscreen workaround injected after a real navigation inside the pinned tab.
// (The capture stream itself survives same-tab navigation; no need to restart it.)
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!session || session.tabId !== tabId) return;
  if (info.status === 'complete') injectFullscreenScript(tabId);
});

// ── Keyboard shortcut: start / stop on the current tab ─────────────────────

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-filter') return;
  if (session) { await stopSession(false); return; }
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab || !/^https?:/i.test(tab.url || '')) return;
    const streamId = await new Promise((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        id ? resolve(id) : reject(new Error('no stream id'));
      });
    });
    await startSession(tab.id, streamId);
    toPopup({ type: 'NM_STATE' });
  } catch (err) {
    console.warn('[NoMusicBG] shortcut start failed:', err && err.message);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['nm_removal'], (r) => {
    if (r.nm_removal === undefined) persistSettings();
  });
  ensureOffscreen().catch(() => {});
});
