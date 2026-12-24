// Автотесты сервера: node test/server.test.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { io } = require('socket.io-client');
const secure = require('../src/main/secure');
const windows = require('../src/main/windows');
const { createServer } = require('../src/server/server');
const { discover, startResponder, mergeReplies, localAddresses } = require('../src/server/discovery');
const { parseReleases, downloadRelease } = require('../src/main/updater');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-test-'));
let passed = 0;
const step = (name) => { passed++; console.log(`  ✓ ${name}`); };

function client(port, host = '127.0.0.1') {
  return io(`http://${host}:${port}`, { transports: ['websocket'], reconnection: false, forceNew: true });
}
const once = (s, ev) => new Promise(r => s.once(ev, r));
const req = (s, ev, data) => new Promise(r => s.emit(ev, data, r));
const wait = ms => new Promise(r => setTimeout(r, ms));
const waitFor = (s, ev, pred) => new Promise(r => { const fn = d => { if (pred(d)) { s.off(ev, fn); r(d); } }; s.on(ev, fn); });

function httpReq(method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(url, { method, headers, agent: false }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    if (body && typeof body.pipe === 'function') body.pipe(r);
    else r.end(body);
  });
}

(async () => {
  console.log('LocalCord server tests');
  const lanIp = (localAddresses()[0] || {}).address;

  // ---------- сервер с паролем ----------
  const srv = await createServer({ port: 0, dataDir: tmp, password: 'secret', appVersion: '2.0.0', maxFileMB: 100, log: () => {} });
  const port = srv.port;
  const base = `http://127.0.0.1:${port}`;

  const info = JSON.parse((await httpReq('GET', `${base}/info`)).body);
  assert.equal(info.app, 'localcord'); assert.equal(info.locked, true);
  step('/info отвечает и сообщает о пароле');

  const bad = client(port);
  await once(bad, 'connect');
  const badRes = await req(bad, 'join', { username: 'Hacker', password: 'nope' });
  assert.equal(badRes.ok, false); assert.equal(badRes.error, 'bad-password');
  await once(bad, 'disconnect');
  step('неверный пароль отклоняется и соединение закрывается');

  const a = client(port);
  await once(a, 'connect');
  const ja = await req(a, 'join', { username: '<b>Миша</b>', password: 'secret', clientId: 'cid-a', color: '#123456', avatar: 'javascript:alert(1)' });
  assert.ok(ja.ok); assert.ok(ja.me.token); assert.equal(ja.me.isHost, true);
  assert.equal(ja.profiles['cid-a'].avatar, null);
  step('вход с паролем, хост определяется по localhost, опасный аватар отбрасывается');

  const ignored = client(port);
  await once(ignored, 'connect');
  const r0 = await new Promise(r => { ignored.emit('history', { channel: 'general' }, r); setTimeout(() => r('no-answer'), 400); });
  assert.equal(r0, 'no-answer');
  ignored.close();
  step('без входа сервер ничего не отдаёт');

  // второй клиент — через сетевой адрес (не хост)
  const b = client(port, lanIp || '127.0.0.1');
  await once(b, 'connect');
  const jb = await req(b, 'join', { username: 'Друг', password: 'secret', clientId: 'cid-b' });
  assert.ok(jb.ok);
  if (lanIp) { assert.equal(jb.me.isHost, false); step('участник из сети — не хост'); }

  // ---------- сообщения ----------
  const got = once(b, 'message');
  const sent = await req(a, 'message', { channel: 'general', text: 'Привет!' });
  assert.ok(sent.ok);
  const m = await got;
  assert.equal(m.text, 'Привет!'); assert.equal(m.author.username, '<b>Миша</b>');
  step('сообщение доходит до другого участника');

  const long = await req(a, 'message', { channel: 'general', text: 'x'.repeat(10000) });
  assert.ok(long.ok);
  const h1 = await req(b, 'history', { channel: 'general' });
  assert.equal(h1.messages[h1.messages.length - 1].text.length, 4000);
  step('слишком длинный текст обрезается до 4000 символов');

  const empty = await req(a, 'message', { channel: 'general', text: '   ' });
  assert.equal(empty.ok, false);
  const nochan = await req(a, 'message', { channel: 'voice-main', text: 'hi' });
  assert.equal(nochan.ok, false);
  step('пустые сообщения и сообщения в голосовой канал не принимаются');

  let rateHit = false;
  for (let i = 0; i < 15; i++) { const r = await req(b, 'message', { channel: 'games', text: 'spam ' + i }); if (!r.ok && r.error === 'rate') rateHit = true; }
  assert.ok(rateHit);
  step('защита от флуда срабатывает');

  // ---------- история и подгрузка ----------
  srv.setOptions({ rateMax: 100000 });
  for (let i = 0; i < 60; i++) await req(a, 'message', { channel: 'media', text: 'm' + i });
  const page1 = await req(b, 'history', { channel: 'media' });
  assert.equal(page1.messages.length, 50); assert.equal(page1.hasMore, true);
  assert.equal(page1.messages[49].text, 'm59');
  const page2 = await req(b, 'history', { channel: 'media', before: page1.messages[0].id });
  assert.equal(page2.messages.length, 10); assert.equal(page2.hasMore, false);
  assert.equal(page2.messages[0].text, 'm0');
  step('история отдаётся страницами по 50 с подгрузкой старых');

  // ---------- файлы ----------
  const size = 30 * 1024 * 1024;
  const fileBuf = crypto.randomBytes(size);
  const up = await httpReq('POST', `${base}/upload`, {
    headers: { 'X-LC-Token': ja.me.token, 'X-LC-Name': encodeURIComponent('видео отпуск.mp4'), 'X-LC-Mime': 'video/mp4', 'Content-Length': size },
    body: fileBuf,
  });
  assert.equal(up.status, 200);
  const meta = JSON.parse(up.body);
  assert.equal(meta.size, size); assert.equal(meta.name, 'видео отпуск.mp4');
  step('загрузка файла 30 МБ потоком');

  const noTok = await httpReq('POST', `${base}/upload`, { body: 'x' });
  assert.equal(noTok.status, 401);
  const tooBig = await httpReq('POST', `${base}/upload`, { headers: { 'X-LC-Token': ja.me.token, 'Content-Length': 200 * 1024 * 1024 }, body: '' });
  assert.equal(tooBig.status, 413);
  step('без токена — 401, больше лимита — 413');

  const traversal = await httpReq('POST', `${base}/upload`, { headers: { 'X-LC-Token': ja.me.token, 'X-LC-Name': encodeURIComponent('../../evil.exe') }, body: 'x' });
  assert.equal(JSON.parse(traversal.body).name.includes('/'), false);
  assert.ok(!fs.existsSync(path.join(tmp, '..', 'evil.exe')));
  step('имя файла очищается (нет выхода за папку)');

  // чужой файл прикрепить нельзя
  const stolen = await req(b, 'message', { channel: 'general', text: 'look', attachments: [{ id: meta.id }] });
  assert.ok(stolen.ok);
  const hs = await req(b, 'history', { channel: 'general' });
  assert.equal(hs.messages[hs.messages.length - 1].attachments.length, 0);
  step('чужую загрузку прикрепить нельзя');

  const withFile = await req(a, 'message', { channel: 'general', text: '', attachments: [{ id: meta.id, w: 1920, h: 1080 }] });
  assert.ok(withFile.ok);

  const dl = await httpReq('GET', `${base}/files/${meta.id}?t=${jb.me.token}`);
  assert.equal(dl.status, 200);
  assert.ok(dl.body.equals(fileBuf));
  const range = await httpReq('GET', `${base}/files/${meta.id}?t=${jb.me.token}`, { headers: { Range: 'bytes=100-199' } });
  assert.equal(range.status, 206); assert.equal(range.body.length, 100);
  assert.ok(range.body.equals(fileBuf.subarray(100, 200)));
  const anon = await httpReq('GET', `${base}/files/${meta.id}`);
  assert.equal(anon.status, 401);
  step('скачивание целиком и по частям (Range), без токена — 401');

  // удаление сообщения: чужое нельзя, своё можно, файл стирается
  const hist = await req(a, 'history', { channel: 'general' });
  const fileMsg = hist.messages.find(x => x.attachments.length);
  b.emit('message-delete', { channel: 'general', id: fileMsg.id });
  await wait(200);
  assert.ok(fs.existsSync(path.join(tmp, 'uploads', meta.id)));
  const del = once(b, 'message-deleted');
  a.emit('message-delete', { channel: 'general', id: fileMsg.id });
  await del;
  await wait(200);
  assert.ok(!fs.existsSync(path.join(tmp, 'uploads', meta.id)));
  step('чужое сообщение удалить нельзя; при удалении своего файл стирается с диска');

  // ---------- каналы ----------
  if (lanIp) {
    const nope = await req(b, 'channel-create', { name: 'хак', type: 'text' });
    assert.equal(nope.ok, false);
  }
  const chg = once(b, 'channels');
  const cr = await req(a, 'channel-create', { name: 'Новый Канал', type: 'text' });
  assert.ok(cr.ok);
  const list = await chg;
  assert.ok(list.find(c => c.id === cr.id && c.name === 'новый-канал'));
  step('создавать каналы может только хост');

  // ---------- голос и сигналинг ----------
  const vj = await req(a, 'voice-join', { channel: 'voice-main' });
  assert.ok(vj.ok); assert.equal(vj.peers.length, 0);
  // b не в голосе: сигнал от b к a не проходит
  let leaked = false;
  a.once('signal', () => { leaked = true; });
  b.emit('signal', { to: ja.me.id, data: { type: 'test' } });
  await wait(200);
  assert.equal(leaked, false);
  const joined = once(a, 'voice-user-joined');
  const vjb = await req(b, 'voice-join', { channel: 'voice-main' });
  assert.equal(vjb.peers.length, 1);
  await joined;
  const sig = once(a, 'signal');
  b.emit('signal', { to: ja.me.id, data: { description: { type: 'offer', sdp: 'x' } } });
  const s1 = await sig;
  assert.equal(s1.from, jb.me.id);
  step('сигналы WebRTC ходят только внутри одного голосового канала');

  const st = once(b, 'stream-started');
  a.emit('stream-start', { streamId: 'abc', quality: '1080p30' });
  await st;
  // курсор поверх трансляции окна: только зрителям из списка, с проверкой данных
  const cur = once(b, 'stream-cursor');
  a.emit('stream-cursor', { to: [jb.me.id, 'nobody'], pos: { v: 1, x: 1.7, y: 0.25, w: 1280 }, shape: { png: 'javascript:alert(1)', w: 9999, h: 24, hx: 3, hy: 50 } });
  const cm = await cur;
  assert.equal(cm.from, ja.me.id);
  assert.deepEqual(cm.pos, { v: true, x: 1, y: 0.25, w: 1280 });
  assert.deepEqual(cm.shape, { png: null, w: 256, h: 24, hx: 3, hy: 24 });
  let cursorLeak = false;
  a.once('stream-cursor', () => { cursorLeak = true; });
  b.emit('stream-cursor', { to: [ja.me.id], pos: { v: true, x: 0.5, y: 0.5 } }); // b ничего не транслирует
  await wait(200);
  assert.equal(cursorLeak, false);
  step('курсор трансляции уходит только зрителям, данные проверяются');
  const sp = once(b, 'stream-stopped');
  a.emit('stream-stop');
  await sp;
  step('начало и конец трансляции рассылаются участникам');

  const left = once(a, 'voice-user-left');
  b.close();
  await left;
  step('при отключении участник убирается из голосового канала');

  // ---------- сохранение на диск ----------
  a.close();
  await srv.close();
  const srv2 = await createServer({ port: 0, dataDir: tmp, appVersion: '2.0.0', log: () => {} });
  const c = client(srv2.port);
  await once(c, 'connect');
  const jc = await req(c, 'join', { username: 'C' });
  assert.ok(jc.channels.find(ch => ch.name === 'новый-канал'));
  const hh = await req(c, 'history', { channel: 'general' });
  assert.ok(hh.messages.find(x => x.text === 'Привет!'));
  step('история и каналы сохраняются после перезапуска сервера');
  c.close();

  // ---------- раздача обновления ----------
  const fakeInstaller = path.join(tmp, 'LocalCord-Setup.exe');
  fs.writeFileSync(fakeInstaller, crypto.randomBytes(1024 * 1024));
  const srv3 = await createServer({ port: 0, dataDir: path.join(tmp, 'd3'), appVersion: '2.1.0', installerPath: fakeInstaller, log: () => {} });
  const i3 = JSON.parse((await httpReq('GET', `http://127.0.0.1:${srv3.port}/info`)).body);
  assert.equal(i3.update, true); assert.equal(i3.version, '2.1.0');
  const inst = await httpReq('GET', `http://127.0.0.1:${srv3.port}/update/installer`);
  assert.equal(inst.status, 200); assert.ok(inst.body.equals(fs.readFileSync(fakeInstaller)));
  await srv3.close();
  const noInst = JSON.parse((await httpReq('GET', `http://127.0.0.1:${srv2.port}/info`)).body);
  assert.equal(noInst.update, false);
  step('хост раздаёт свой установщик как обновление');

  // ---------- автопоиск ----------
  const disc = startResponder(() => ({ ...srv2.info(), port: srv2.port }), { port: 41299 });
  await wait(100);
  const found = await discover({ timeout: 800, port: 41299 });
  disc.close();
  if (found.length) {
    assert.equal(found[0].port, srv2.port);
    assert.equal(found[0].id, srv2.id);
    assert.equal(found.length, 1, 'один сервер — одна запись, даже если он ответил с нескольких адресов');
    step('автопоиск находит сервер в сети и показывает его одной записью');
  } else console.log('  (автопоиск: широковещание недоступно в этой среде — пропущено)');
  await srv2.close();

  // ---------- один сервер на нескольких адресах ----------
  const mine = [{ address: '192.168.0.5', netmask: '255.255.255.0', kind: 'lan' }, { address: '26.10.0.5', netmask: '255.0.0.0', kind: 'radmin' }];
  const merged = mergeReplies([
    { id: 'srv-A', name: 'A', port: 3000, host: '26.124.126.29', address: '26.124.126.29:3000' },
    { id: 'srv-A', name: 'A', port: 3000, host: '192.168.0.230', address: '192.168.0.230:3000' },
    { id: 'srv-A', name: 'A', port: 3000, host: '192.168.137.1', address: '192.168.137.1:3000' },
    { id: 'srv-A', name: 'A', port: 3000, host: '127.0.0.1', address: '127.0.0.1:3000' },
    { id: 'srv-B', name: 'B', port: 3000, host: '26.1.2.3', address: '26.1.2.3:3000' },
    { name: 'старая версия без id', port: 3000, host: '192.168.0.77', address: '192.168.0.77:3000' },
  ], mine);
  assert.equal(merged.length, 3);
  const mA = merged.find(x => x.id === 'srv-A');
  assert.equal(mA.address, '192.168.0.230:3000', 'для подключения выбирается адрес своей локальной сети');
  assert.equal(mA.addresses.length, 4);
  step('четыре адреса одного сервера склеиваются в одну запись с лучшим адресом');

  // ---------- владелец: секрет вместо пароля, права хоста по любому адресу ----------
  const srv4 = await createServer({ port: 0, dataDir: path.join(tmp, 'd4'), password: 'old', adminKey: 'owner-secret', lang: 'en', log: () => {} });
  const meta4 = JSON.parse(fs.readFileSync(path.join(tmp, 'd4', 'server.json'), 'utf8'));
  assert.equal(meta4.id, srv4.id); assert.ok(srv4.id.length >= 12);
  assert.equal(JSON.parse((await httpReq('GET', `http://127.0.0.1:${srv4.port}/info`)).body).id, srv4.id);
  const o1 = client(srv4.port, lanIp || '127.0.0.1');
  await once(o1, 'connect');
  const jo1 = await req(o1, 'join', { username: 'Owner', clientId: 'own', adminKey: 'owner-secret', password: 'совсем не тот' });
  assert.equal(jo1.ok, true); assert.equal(jo1.me.isHost, true);
  assert.equal(jo1.server.id, srv4.id);
  assert.ok(jo1.channels.some(ch => ch.name === 'General voice'), 'каналы нового сервера — на языке владельца');
  const g1 = client(srv4.port);
  await once(g1, 'connect');
  const jg1 = await req(g1, 'join', { username: 'Guest', clientId: 'guest', password: 'old' });
  assert.equal(jg1.ok, true); assert.equal(jg1.me.isHost, false, 'с секретом владельца localhost сам по себе прав не даёт');
  const g2 = client(srv4.port);
  await once(g2, 'connect');
  assert.equal((await req(g2, 'join', { username: 'X', adminKey: 'wrong', password: 'nope' })).error, 'bad-password');
  step('владелец входит без пароля и с правами хоста по сетевому адресу; чужой секрет не подходит');

  // смена пароля на работающем сервере
  srv4.setOptions({ password: 'new' });
  const g3 = client(srv4.port);
  await once(g3, 'connect');
  assert.equal((await req(g3, 'join', { username: 'Y', password: 'old' })).error, 'bad-password');
  const g4 = client(srv4.port);
  await once(g4, 'connect');
  assert.equal((await req(g4, 'join', { username: 'Y', clientId: 'y', password: 'new' })).ok, true);
  step('новый пароль действует сразу, без перезапуска сервера');

  // оформление профиля
  const gifData = 'data:image/gif;base64,' + crypto.randomBytes(300 * 1024).toString('base64');
  const prof = waitFor(o1, 'profile', d => d.clientId === 'y' && !!d.profile.avatar);
  g4.emit('profile-update', { username: 'Y', color: '#112233', avatar: gifData, frame: 'gold', font: 'pixel' });
  const pu = await prof;
  assert.equal(pu.profile.frame, 'gold'); assert.equal(pu.profile.font, 'pixel'); assert.equal(pu.profile.avatar, gifData);
  const prof2 = waitFor(o1, 'profile', d => d.clientId === 'y' && !d.profile.avatar);
  g4.emit('profile-update', { username: 'Y', avatar: 'data:image/gif;base64,' + 'A'.repeat(800 * 1024), frame: '<img onerror=1>', font: 'x'.repeat(50) });
  const pu2 = await prof2;
  assert.equal(pu2.profile.avatar, null); assert.equal(pu2.profile.frame, undefined); assert.equal(pu2.profile.font, undefined);
  step('рамка, шрифт и GIF-аватар сохраняются и рассылаются; мусор и слишком большой аватар отбрасываются');
  o1.close(); g1.close(); g4.close();
  await srv4.close();

  // идентификатор сервера переживает перезапуск
  const srv5 = await createServer({ port: 0, dataDir: path.join(tmp, 'd4'), log: () => {} });
  assert.equal(srv5.id, srv4.id);
  await srv5.close();
  step('идентификатор сервера постоянный');

  // ---------- обновления с GitHub ----------
  const rels = parseReleases([
    { tag_name: 'v2.2.0', published_at: '2026-11-11T10:00:00Z', body: 'notes', html_url: 'https://github.com/x/y/releases/tag/v2.2.0', assets: [
      { name: 'LocalCord-Setup.exe', browser_download_url: 'https://github.com/x/y/a.exe', size: 5, digest: 'sha256:' + 'a'.repeat(64) },
      { name: 'LocalCord-Setup-2.2.0.exe', browser_download_url: 'https://github.com/x/y/b.exe', size: 5, digest: 'sha256:' + 'B'.repeat(64) },
      { name: 'LocalCord-2.2.0.apk', browser_download_url: 'https://github.com/x/y/b.apk', size: 7 }] },
    { tag_name: 'v2.3.0-draft', draft: true, assets: [] },
    { tag_name: 'nightly', assets: [] },
    { tag_name: 'v2.1.3', assets: [{ name: 'LocalCord-Setup-2.1.3.exe', browser_download_url: 'https://github.com/x/y/c.exe', size: 9 }] },
  ]);
  assert.deepEqual(rels.map(r => r.version), ['2.2.0', '2.1.3']);
  assert.equal(rels[0].exe.name, 'LocalCord-Setup-2.2.0.exe'); assert.equal(rels[0].exe.sha256, 'b'.repeat(64));
  assert.equal(rels[0].apk.name, 'LocalCord-2.2.0.apk'); assert.equal(rels[1].exe.sha256, null);
  await assert.rejects(downloadRelease({ version: '9.9.9', exe: { url: 'http://evil.example/LocalCord-Setup.exe', size: 1 } }, path.join(tmp, 'upd')), /bad-url/);
  await assert.rejects(downloadRelease({ version: '9.9.9', exe: null }, path.join(tmp, 'upd')), /no-installer/);
  step('список выпусков разбирается; установщик берётся только с github.com');

  // ---------- ответы и реакции ----------
  {
  const tlsDir = path.join(tmp, 'tls');
  const srv6 = await createServer({ port: 0, dataDir: path.join(tmp, 'd6'), tlsDir, password: 'pw', rateMax: 100, log: () => {} });
  const u1 = client(srv6.port), u2 = client(srv6.port);
  await Promise.all([once(u1, 'connect'), once(u2, 'connect')]);
  const j1 = await req(u1, 'join', { username: 'Аня', clientId: 'r1', password: 'pw' });
  await req(u2, 'join', { username: 'Боря', clientId: 'r2', password: 'pw' });
  assert.deepEqual(j1.server.features, ['replies', 'reactions']);
  const orig = await req(u1, 'message', { channel: 'general', text: 'секрет '.repeat(60) });
  let got = once(u1, 'message');
  await req(u2, 'message', { channel: 'general', text: 'ответ', replyTo: orig.id });
  const rep = await got;
  assert.equal(rep.reply.id, orig.id); assert.equal(rep.reply.author.username, 'Аня'); assert.equal(rep.reply.text.length, 160);
  got = once(u1, 'message');
  await req(u2, 'message', { channel: 'general', text: 'ответ в никуда', replyTo: 'нет-такого' });
  assert.equal((await got).reply, undefined);
  step('ответ хранит выдержку исходного сообщения');

  const react = (s, emoji, on, id = rep.id) => req(s, 'reaction', { channel: 'general', id, emoji, on });
  assert.ok((await react(u1, '👍', true)).ok); assert.ok((await react(u1, '👍', true)).ok);
  got = once(u1, 'reaction');
  await react(u2, '👍', true);
  assert.deepEqual((await got).reactions, [{ e: '👍', u: ['r1', 'r2'] }]);
  for (const e of ['❤️', '👨‍👩‍👧', '🇷🇺', '👋🏽']) assert.ok((await react(u1, e, true)).ok, e);
  for (const e of ['<b>', '123', 'ok', '', null, '👍'.repeat(20), '__proto__']) assert.equal((await react(u1, e, true)).ok, false, String(e));
  await react(u1, '👍', false); await react(u2, '👍', false);
  let hist = (await req(u2, 'history', { channel: 'general' })).messages.find(m => m.id === rep.id);
  assert.deepEqual(hist.reactions.map(r => r.e), ['❤️', '👨‍👩‍👧', '🇷🇺', '👋🏽']);
  step('реакции: поставить, убрать, хранение; не-эмодзи отклоняются');

  got = once(u2, 'message-deleted');
  u1.emit('message-delete', { channel: 'general', id: orig.id });
  await got;
  hist = (await req(u2, 'history', { channel: 'general' })).messages.find(m => m.id === rep.id);
  assert.deepEqual(hist.reply, { id: orig.id, deleted: true });
  step('удалённое сообщение не остаётся в выдержке ответа');
  let limited = false;
  for (let i = 0; i < 30 && !limited; i++) limited = (await react(u2, '🔥', i % 2 === 0)).error === 'rate';
  assert.ok(limited);
  step('частые реакции ограничиваются');

  // ---------- шифрование ----------
  const addr6 = `127.0.0.1:${srv6.port}`;
  const pr = await secure.probe(addr6);
  assert.ok(pr.ok); assert.equal(pr.id, srv6.id); assert.match(pr.fp, /^sha256\//);
  const sec = io(`https://${addr6}`, { transports: ['websocket'], reconnection: false, forceNew: true, rejectUnauthorized: false });
  await once(sec, 'connect');
  const js = await req(sec, 'join', { username: 'Тайный', clientId: 'r3', password: 'pw' });
  assert.ok(js.ok); assert.equal(js.server.tls, true); assert.equal(js.me.isHost, true);
  got = once(sec, 'message');
  await req(u1, 'message', { channel: 'general', text: 'обоим' });
  assert.equal((await got).text, 'обоим');
  step('шифрованный и обычный клиенты сидят на одном порту и видят друг друга');

  const big = crypto.randomBytes(9 * 1024 * 1024);
  assert.equal(await secure.openTunnel(addr6, 'мусор'), 0);
  const wrong = await secure.openTunnel(addr6, 'sha256/' + 'A'.repeat(43) + '=');
  await assert.rejects(httpReq('GET', `http://127.0.0.1:${wrong}/info`));
  const tp = await secure.openTunnel(addr6, pr.fp);
  assert.equal(await secure.openTunnel(addr6, pr.fp), tp);
  await assert.rejects(httpReq('GET', `http://127.0.0.1:${wrong}/info`));
  const tb = `http://127.0.0.1:${tp}`;
  const up6 = JSON.parse((await httpReq('POST', `${tb}/upload`, { headers: { 'X-LC-Token': js.me.token, 'X-LC-Name': 'a.bin', 'Content-Length': big.length }, body: big })).body);
  assert.ok((await httpReq('GET', `${tb}/files/${up6.id}?t=${js.me.token}`)).body.equals(big));
  secure.closeTunnel();
  await assert.rejects(httpReq('GET', `${tb}/info`));
  step('файл 9 МБ туда и обратно через шифрованный туннель; при чужом отпечатке туннель не пропускает ничего');

  // слушаем провод: обычное подключение читается, шифрованное — нет
  const netm = require('net');
  const spy = (scheme) => new Promise(resolve => {
    const seen = [];
    const px = netm.createServer(c => { const up = netm.connect(srv6.port, '127.0.0.1'); c.on('data', d => seen.push(d)); c.pipe(up).pipe(c); c.on('error', () => {}); up.on('error', () => {}); });
    px.listen(0, '127.0.0.1', async () => {
      const s = io(`${scheme}://127.0.0.1:${px.address().port}`, { transports: ['websocket'], reconnection: false, forceNew: true, rejectUnauthorized: false, perMessageDeflate: false });
      await once(s, 'connect');
      await req(s, 'join', { username: 'x', clientId: 'spy', password: 'pw', color: '#abcdef' });
      s.close(); px.close(); await wait(50); resolve(Buffer.concat(seen));
    });
  });
  assert.ok(!(await spy('https')).includes('GET /socket.io'));
  assert.ok((await spy('http')).includes('GET /socket.io'));
  step('в шифрованном подключении на проводе не видно открытого текста');

  // молчащее и мусорное подключения не роняют сервер; сертификат переживает перезапуск
  const mute = netm.connect(srv6.port, '127.0.0.1'); mute.on('error', () => {});
  const junk = netm.connect(srv6.port, '127.0.0.1'); junk.on('error', () => {}); junk.write(Buffer.from([0x16, 3, 1, 0, 5, 1, 2, 3, 4, 5]));
  await wait(150);
  assert.ok((await secure.probe(addr6)).ok);
  [u1, u2, sec].forEach(s => s.close());
  const t6 = Date.now(); await srv6.close(); assert.ok(Date.now() - t6 < 2000);
  const srv7 = await createServer({ port: 0, dataDir: path.join(tmp, 'd7'), tlsDir, log: () => {} });
  assert.equal((await secure.probe(`127.0.0.1:${srv7.port}`)).fp, pr.fp);
  const deadPort = srv7.port; await srv7.close();
  assert.deepEqual(await secure.probe(`127.0.0.1:${deadPort}`), { ok: false, error: 'unreachable' });
  const old = http.createServer((q, r) => r.end('{}')); await new Promise(r => old.listen(0, '127.0.0.1', r));
  assert.deepEqual(await secure.probe(`127.0.0.1:${old.address().port}`), { ok: false, error: 'plain' });
  old.close();
  step('сертификат постоянный; старый сервер без шифрования и выключенный сервер различаются');
  }

  // ---------- окна для демонстрации экрана ----------
  // Electron вернул экран, одно окно и служебное окно NVIDIA; игра свёрнута, браузер не успел ответить
  const shareList = windows.merge([
    { id: 'window:10:0', name: 'Radmin VPN', isScreen: false },
    { id: 'window:11:0', name: 'NVIDIA GeForce Overlay', isScreen: false },
    { id: 'screen:0:0', name: 'Экран', isScreen: true },
    { id: 'window:12:1', name: 'LocalCord', isScreen: false },
  ], [
    { hwnd: 20, name: 'Игра', pid: 1, minimized: true },
    { hwnd: 11, name: 'NVIDIA GeForce Overlay', pid: 2, minimized: false },
    { hwnd: 21, name: 'Браузер', pid: 3, minimized: false },
    { hwnd: 10, name: 'Radmin VPN', pid: 4, minimized: false },
  ]);
  assert.deepEqual(shareList.map(s => s.id), ['screen:0:0', 'window:21:0', 'window:10:0', 'window:20:0']);
  assert.equal(shareList[3].minimized, true);
  step('пропущенные Electron окна попадают в список, служебные — нет');

  const fakeWin = (o = {}) => { const s = { min: true, restored: 0, ...o }; return {
    s, exists: () => !s.gone, isMinimized: () => s.min, restore: () => { s.restored++; if (!s.stuck) setTimeout(() => { s.min = false; }, 60); } }; };
  const wMin = fakeWin(), wOpen = fakeWin({ min: false });
  assert.equal(await windows.prepare('window:5:0', { be: wMin }), true); assert.equal(wMin.s.restored, 1);
  assert.equal(await windows.prepare('window:5:0', { be: wOpen }), true); assert.equal(wOpen.s.restored, 0);
  assert.equal(await windows.prepare('window:5:0', { be: fakeWin({ stuck: true }), timeout: 150 }), false);
  assert.equal(await windows.prepare('window:5:0', { be: fakeWin({ gone: true }) }), false);
  assert.equal(await windows.prepare('screen:0:0', { be: wMin }), null);
  step('свёрнутое окно разворачивается перед показом, закрытое — не показывается');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nВсе проверки пройдены: ${passed}`);
  process.exit(0);
})().catch(e => {
  console.error('\nОШИБКА ТЕСТА:', e);
  process.exit(1);
});
