// Источники для демонстрации экрана: список desktopCapturer, дополненный окнами, которые он пропустил
// (свёрнутые и не успевшие ответить — см. windows-win.js), и подготовка выбранного окна к показу.
'use strict';

const wait = ms => new Promise(r => setTimeout(r, ms));
// Служебное прозрачное окно NVIDIA поверх экрана: показывать в нём нечего
const HIDDEN = /^(LocalCord|NVIDIA GeForce Overlay.*)$/;

/** Номер окна из id источника Electron: "window:197442:0" → 197442 */
function windowHandle(sourceId) {
  const m = /^window:(\d+):/.exec(String(sourceId || ''));
  return m ? Number(m[1]) : 0;
}

let backend = null;
function getBackend() {
  if (backend !== null) return backend;
  backend = false;
  if (process.platform === 'win32') {
    try { const w = require('./windows-win'); w.load(); backend = w; } catch { backend = false; }
  }
  return backend;
}

/**
 * Объединить список desktopCapturer (уже в виде { id, name, isScreen, … }) с полным списком окон.
 * Порядок: экраны, видимые окна сверху вниз, свёрнутые — в конце.
 */
function merge(sources, native) {
  const known = new Set(sources.filter(s => !s.isScreen).map(s => windowHandle(s.id)));
  const order = new Map(native.map((w, i) => [w.hwnd, i]));
  const extra = native.filter(w => !known.has(w.hwnd)).map(w => ({
    id: `window:${w.hwnd}:0`, name: w.name, isScreen: false,
    thumbnail: null, icon: null, minimized: w.minimized, pid: w.pid,
  }));
  const rank = s => (s.isScreen ? -1 : s.minimized ? 1e6 : 0) + (s.isScreen ? 0 : order.get(windowHandle(s.id)) ?? 1e5);
  return [...sources, ...extra]
    .filter(s => s.name && !HIDDEN.test(s.name))
    .sort((a, b) => rank(a) - rank(b));
}

/** Все окна Windows; пустой список, если узнать нельзя (не Windows) */
function listNative() {
  const be = getBackend();
  if (!be) return [];
  try { return be.list(); } catch { return []; }
}

function exePath(pid) {
  const be = getBackend();
  try { return be ? be.exePath(pid) : ''; } catch { return ''; }
}

/**
 * Подготовить окно к показу: свёрнутое — развернуть и дождаться, пока оно появится.
 * true — можно показывать, false — окна нет или оно не развернулось, null — проверить нельзя (не Windows).
 */
async function prepare(sourceId, { be = getBackend(), timeout = 3000 } = {}) {
  const hwnd = windowHandle(sourceId);
  if (!be || !hwnd) return null;
  if (!be.exists(hwnd)) return false;
  if (!be.isMinimized(hwnd)) return true;
  be.restore(hwnd);
  for (const end = Date.now() + timeout; Date.now() < end;) {
    await wait(50);
    if (!be.exists(hwnd)) return false;
    if (!be.isMinimized(hwnd)) { await wait(300); return true; } // дать окну нарисоваться
  }
  return false;
}

module.exports = { windowHandle, merge, listNative, exePath, prepare };
