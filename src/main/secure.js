// Шифрованное подключение к серверам LocalCord. Сертификат у каждого хоста свой (server/cert.js),
// поэтому доверяем не центру сертификации, а отпечатку: страница узнаёт его через probe(),
// сверяет с запомненным и просит открыть туннель. Интерфейс общается с туннелем на 127.0.0.1,
// а по сети данные идут уже в TLS. Самому Chromium такие сертификаты показывать нельзя: отказ
// он запоминает, и сервер не открылся бы даже после согласия пользователя.
'use strict';

const net = require('net');
const tls = require('tls');
const { fingerprint } = require('../server/cert');

function split(address) {
  const m = /^(.*):(\d+)$/.exec(String(address || ''));
  return m ? { host: m[1].toLowerCase(), port: Number(m[2]) } : null;
}

/**
 * Умеет ли сервер шифрование и какой у него сертификат.
 * { ok: true, fp, id } | { ok: false, error: 'plain' } — отвечает, но без шифрования (LocalCord до 2.4)
 *                      | { ok: false, error: 'unreachable' }
 */
function probe(address, timeout = 6000) {
  const a = split(address);
  if (!a || !a.port || a.port > 65535) return Promise.resolve({ ok: false, error: 'unreachable' });
  return new Promise(resolve => {
    let connected = false, fp = null, body = '';
    const done = r => { clearTimeout(timer); s.destroy(); resolve(r); };
    const timer = setTimeout(() => done({ ok: false, error: 'unreachable' }), timeout);
    const s = tls.connect({ host: a.host, port: a.port, rejectUnauthorized: false, minVersion: 'TLSv1.2' }, () => {
      fp = fingerprint(s.getPeerCertificate().raw);
      s.write(`GET /info HTTP/1.1\r\nHost: ${address}\r\nConnection: close\r\n\r\n`);
    });
    s.once('connect', () => { connected = true; });
    s.on('data', d => { body += d; if (body.length > 65536) done({ ok: false, error: 'unreachable' }); });
    s.on('end', () => {
      if (!fp) return done({ ok: false, error: 'plain' });
      let id = null;
      try { id = JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1)).id || null; } catch { /* без id обойдёмся */ }
      done({ ok: true, fp, id });
    });
    s.on('error', e => {
      // старый сервер отвечает на приветствие TLS обычным текстом HTTP — это не ошибка сети
      const plain = connected && !fp && /^ERR_SSL|EPROTO|ECONNRESET/.test(e.code || '');
      done({ ok: false, error: plain ? 'plain' : 'unreachable' });
    });
  });
}

let tunnel = null; // { server, sockets, address, fp, port } — открыт один, к текущему серверу

function closeTunnel() {
  if (!tunnel) return;
  tunnel.server.close();
  for (const s of tunnel.sockets) s.destroy();
  tunnel = null;
}

/** Туннель 127.0.0.1:порт → TLS → address. Пропускает только сервер с отпечатком fp. Возвращает порт или 0 */
async function openTunnel(address, fp) {
  const a = split(address);
  if (!a || !/^sha256\/[A-Za-z0-9+/=]{44}$/.test(fp || '')) return 0;
  if (tunnel && tunnel.address === address && tunnel.fp === fp) return tunnel.port;
  closeTunnel();
  const sockets = new Set();
  const server = net.createServer({ noDelay: true }, local => {
    const remote = tls.connect({ host: a.host, port: a.port, rejectUnauthorized: false, minVersion: 'TLSv1.2' });
    const drop = () => { local.destroy(); remote.destroy(); };
    const timer = setTimeout(drop, 10000);
    for (const s of [local, remote]) {
      sockets.add(s);
      s.on('error', drop);
      s.on('close', () => { sockets.delete(s); clearTimeout(timer); drop(); });
    }
    remote.once('secureConnect', () => {
      clearTimeout(timer);
      // ни байта данных не уходит, пока отпечаток не сверен
      if (fingerprint(remote.getPeerCertificate().raw) !== fp) return drop();
      remote.setNoDelay(true);
      local.pipe(remote);
      remote.pipe(local);
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  tunnel = { server, sockets, address, fp, port: server.address().port };
  return tunnel.port;
}

module.exports = { probe, openTunnel, closeTunnel };
