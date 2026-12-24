// Полный список окон Windows для выбора трансляции — напрямую через функции Windows (koffi).
// Зачем: desktopCapturer молча выбрасывает свёрнутые окна и окна, которые не ответили за 50 мс.
// С играми случается и то, и другое: полноэкранная игра сворачивается по Alt+Tab, а под нагрузкой
// окна отвечают с опозданием. Здесь окна только перечисляются, никакого ожидания ответа нет.
'use strict';

const koffi = require('koffi');
const { fn } = require('./cursor-win');

const GW_OWNER = 4;
const GWL_EXSTYLE = -20;
const WS_EX_TOOLWINDOW = 0x80;
const WS_EX_APPWINDOW = 0x40000;
const DWMWA_CLOAKED = 14;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SW_RESTORE = 9;
const MAX_WINDOWS = 5000; // предохранитель: список окон меняется, пока мы по нему идём
const SKIP_CLASSES = new Set(['Progman', 'WorkerW', 'Button', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']);

let api = null;

function load() {
  if (api) return api;
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  let dwmapi = null;
  try { dwmapi = koffi.load('dwmapi.dll'); } catch { /* без DWM скрытых системой окон не бывает */ }
  api = {
    FindWindowExW: fn(user32, 'intptr_t __stdcall FindWindowExW(intptr_t parent, intptr_t after, void *cls, void *title)'),
    IsWindow: fn(user32, 'bool __stdcall IsWindow(intptr_t hWnd)'),
    IsWindowVisible: fn(user32, 'bool __stdcall IsWindowVisible(intptr_t hWnd)'),
    IsIconic: fn(user32, 'bool __stdcall IsIconic(intptr_t hWnd)'),
    GetWindow: fn(user32, 'intptr_t __stdcall GetWindow(intptr_t hWnd, uint32 cmd)'),
    GetWindowLongW: fn(user32, 'int32 __stdcall GetWindowLongW(intptr_t hWnd, int index)'),
    GetWindowTextW: fn(user32, 'int __stdcall GetWindowTextW(intptr_t hWnd, _Out_ uint8_t *text, int max)'),
    GetClassNameW: fn(user32, 'int __stdcall GetClassNameW(intptr_t hWnd, _Out_ uint8_t *text, int max)'),
    GetWindowThreadProcessId: fn(user32, 'uint32 __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32 *pid)'),
    ShowWindowAsync: fn(user32, 'bool __stdcall ShowWindowAsync(intptr_t hWnd, int cmd)'),
    DwmGetWindowAttribute: dwmapi ? fn(dwmapi, 'int32 __stdcall DwmGetWindowAttribute(intptr_t hWnd, uint32 attr, _Out_ uint32 *pv, uint32 cb)') : null,
    OpenProcess: fn(kernel32, 'intptr_t __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)'),
    CloseHandle: fn(kernel32, 'bool __stdcall CloseHandle(intptr_t h)'),
    QueryFullProcessImageNameW: fn(kernel32, 'bool __stdcall QueryFullProcessImageNameW(intptr_t h, uint32 flags, _Out_ uint8_t *text, _Inout_ uint32 *size)'),
  };
  return api;
}

function readText(call, max = 512) {
  const buf = Buffer.alloc(max * 2);
  const n = call(buf, max);
  return n > 0 ? buf.toString('utf16le', 0, n * 2) : '';
}

/** Окна, которые есть на панели задач, сверху вниз: [{ hwnd, name, pid, minimized }]. Окна процесса ownPid пропускаются */
function list(ownPid = process.pid) {
  const a = load();
  const out = [];
  let hwnd = 0;
  for (let i = 0; i < MAX_WINDOWS; i++) {
    hwnd = Number(a.FindWindowExW(0, hwnd, null, null));
    if (!hwnd) break;
    if (!a.IsWindowVisible(hwnd)) continue;
    const ex = a.GetWindowLongW(hwnd, GWL_EXSTYLE);
    if (!(ex & WS_EX_APPWINDOW) && ((ex & WS_EX_TOOLWINDOW) || Number(a.GetWindow(hwnd, GW_OWNER)))) continue;
    const pid = [0];
    a.GetWindowThreadProcessId(hwnd, pid);
    if (pid[0] === ownPid) continue; // и заодно не спрашиваем заголовок у самих себя — это могло бы зависнуть
    const cloaked = [0];
    if (a.DwmGetWindowAttribute && a.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloaked, 4) === 0 && cloaked[0]) continue;
    const name = readText((b, n) => a.GetWindowTextW(hwnd, b, n));
    if (!name.trim()) continue;
    if (SKIP_CLASSES.has(readText((b, n) => a.GetClassNameW(hwnd, b, n), 257))) continue;
    out.push({ hwnd, name, pid: pid[0], minimized: !!a.IsIconic(hwnd) });
  }
  return out;
}

/** Путь к программе по номеру процесса (для значка); '' — не удалось узнать */
function exePath(pid) {
  const a = load();
  const h = a.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
  if (!Number(h)) return '';
  try {
    const buf = Buffer.alloc(2048);
    const size = [1024];
    return a.QueryFullProcessImageNameW(h, 0, buf, size) ? buf.toString('utf16le', 0, size[0] * 2) : '';
  } finally { a.CloseHandle(h); }
}

const exists = hwnd => !!load().IsWindow(hwnd);
const isMinimized = hwnd => !!load().IsIconic(hwnd);
/** Развернуть окно. Async — чтобы зависшая программа не подвесила LocalCord */
const restore = hwnd => { load().ShowWindowAsync(hwnd, SW_RESTORE); };

module.exports = { list, exePath, exists, isMinimized, restore, load };
