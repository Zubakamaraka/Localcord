// Безопасный мост между интерфейсом и системой.
// Наружу торчат только перечисленные функции — без доступа к Node.js.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const listen = (channel) => (cb) => {
  const h = (e, data) => cb(data);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('electronAPI', {
  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    maximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close'),
    show: () => ipcRenderer.send('window:show'),
    flash: () => ipcRenderer.send('window:flash'),
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    onMaximized: listen('window:maximized'),
  },
  store: {
    get: () => ipcRenderer.invoke('store:get'),
    set: (patch) => ipcRenderer.invoke('store:set', patch),
  },
  app: {
    info: () => ipcRenderer.invoke('app:info'),
    setLoginItem: (on) => ipcRenderer.invoke('app:setLoginItem', on),
    uninstall: (wipe) => ipcRenderer.invoke('app:uninstall', wipe),
    openExternal: (url) => ipcRenderer.send('app:openExternal', url),
    showItem: (p) => ipcRenderer.send('app:showItem', p),
    download: (url) => ipcRenderer.send('app:download', url),
    quit: () => ipcRenderer.send('app:quit'),
    onDownload: listen('download'),
  },
  screen: {
    sources: () => ipcRenderer.invoke('screen:sources'),
    select: (sel) => ipcRenderer.invoke('screen:select', sel),
  },
  cursor: {
    start: (sourceId) => ipcRenderer.invoke('cursor:start', sourceId),
    stop: () => ipcRenderer.send('cursor:stop'),
    onShape: listen('cursor:shape'),
    onPos: listen('cursor:pos'),
    onEnd: listen('cursor:end'),
  },
  host: {
    start: () => ipcRenderer.invoke('host:start'),
    stop: () => ipcRenderer.invoke('host:stop'),
    apply: () => ipcRenderer.invoke('host:apply'),
    remove: () => ipcRenderer.invoke('host:delete'),
    status: () => ipcRenderer.invoke('host:status'),
    update: (patch) => ipcRenderer.invoke('host:update', patch),
    openData: () => ipcRenderer.send('host:openData'),
  },
  net: {
    addresses: () => ipcRenderer.invoke('net:addresses'),
    discover: () => ipcRenderer.invoke('net:discover'),
  },
  tls: {
    probe: (address) => ipcRenderer.invoke('tls:probe', address),
    open: (address, fp) => ipcRenderer.invoke('tls:open', address, fp),
    close: () => ipcRenderer.invoke('tls:close'),
  },
  firewall: {
    status: () => ipcRenderer.invoke('firewall:status'),
    allow: () => ipcRenderer.invoke('firewall:allow'),
  },
  update: {
    download: (baseUrl, version) => ipcRenderer.invoke('update:download', { baseUrl, version }),
    install: () => ipcRenderer.invoke('update:install'),
    list: (force) => ipcRenderer.invoke('update:list', !!force),
    fetch: (tag) => ipcRenderer.invoke('update:fetch', tag),
    onProgress: listen('update:progress'),
  },
});
