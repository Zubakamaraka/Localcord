// Сквозная проверка ответов, реакций и шифрования (xvfb-run -a node test/e2e-chat-secure.js):
// хост и друг — настоящие окна LocalCord, друг входит по сетевому адресу, то есть по TLS.
// LOCALCORD_OLD_ROOT=папка со старой версией — дополнительно проверить совместимость с ней.
'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright-core');
const exe = require('electron');
const { localAddresses } = require('../src/server/discovery');

const ROOT = path.join(__dirname, '..');
const OLD = process.env.LOCALCORD_OLD_ROOT;
const SHOTS = process.env.LOCALCORD_SHOTS;
const PORT = 3341;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const wait = ms => new Promise(r => setTimeout(r, ms));
let passed = 0;
const ok = name => { passed++; console.log(`  ✓ ${name}`); };
const T = { timeout: 15000 };

async function launch(name, settings, { root = ROOT, profile } = {}) {
  profile = profile || fs.mkdtempSync(path.join(os.tmpdir(), `lc-e2e-${name}-`));
  if (settings) fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify(settings));
  const app = await electron.launch({ executablePath: exe, args: [root, '--no-sandbox'], env: { ...process.env, LOCALCORD_PROFILE: profile, LOCALCORD_FAKE_MEDIA: '1' } });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.waitForLoadState('load');
  return { app, page, errors, profile };
}
const common = { app: { lang: 'ru', checkUpdates: false, sounds: false }, onboarded: true };
const hostSettings = (port, name = 'Аня') => ({ ...common, mode: 'host', profile: { clientId: 'h-' + port, username: name, color: '#6d5dfc' }, host: { name: 'Тест', port, autoStart: true, password: 'pw' } });
const friendSettings = id => ({ ...common, profile: { clientId: id, username: 'Боря', color: '#3ba55c' } });
// обычный выход, как из трея: сервер успевает дописать историю
const quit = x => Promise.all([x.app.waitForEvent('close', T), x.page.evaluate(() => { App.api.app.quit(); }).catch(() => {})]);
async function join(page, address) {
  await page.waitForSelector('#m-join', T);
  await page.evaluate(a => { Flow.connectTo(a, 'pw'); }, address);
  await page.waitForFunction(() => App.connected, null, T);
}
const say = async (page, text) => { await page.fill('#message-input', text); await page.press('#message-input', 'Enter'); };
const msg = (page, text) => page.locator('.msg', { has: page.locator('.m-text', { hasText: text }) }).last();

(async () => {
  console.log('LocalCord e2e — ответы, реакции, шифрование');
  const lan = localAddresses()[0];
  assert.ok(lan, 'нужен хотя бы один сетевой адрес');
  const address = `${lan.address}:${PORT}`;

  let host = await launch('shost', hostSettings(PORT));
  const hp = host.page;
  await hp.waitForFunction(() => App.connected, null, T);
  assert.equal(await hp.evaluate(() => App.base), `http://127.0.0.1:${PORT}`);
  const friend = await launch('sfriend', friendSettings('f1'));
  const fp = friend.page;
  await join(fp, address);
  assert.match(await fp.evaluate(() => App.base), /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(await fp.evaluate(() => App.fp), /^sha256/);
  assert.ok(await fp.locator('.tb-lock').count());
  ok('друг вошёл по шифрованной связи, в заголовке замок');

  await say(hp, 'Кто сегодня играет?');
  await msg(fp, 'Кто сегодня играет?').waitFor(T);
  await fp.evaluate(b64 => { const b = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); Chat.addFiles([new File([b], 'точка.png', { type: 'image/png' })]); }, PNG);
  await fp.press('#message-input', 'Enter');
  await fp.waitForFunction(() => { const i = document.querySelector('.att-img'); return i && i.src.startsWith(App.base) && i.complete && i.naturalWidth === 1; }, null, T);
  await hp.waitForFunction(() => { const i = document.querySelector('.att-img'); return i && i.complete && i.naturalWidth === 1; }, null, T);
  ok('картинка отправляется и открывается через шифрованную связь');

  const m1 = msg(fp, 'Кто сегодня играет?');
  await m1.hover();
  await m1.locator('[data-reply]').click();
  assert.match(await fp.innerText('#reply-bar'), /Ответ для Аня: Кто сегодня играет/);
  await fp.press('#message-input', 'Escape');
  assert.ok(await fp.locator('#reply-bar').isHidden());
  await m1.hover(); await m1.locator('[data-reply]').click();
  await say(fp, 'Я буду в девять');
  const m2 = msg(hp, 'Я буду в девять');
  await m2.waitFor(T);
  assert.match(await m2.locator('.m-reply').innerText(), /Аня\s*Кто сегодня играет/);
  assert.ok((await m2.getAttribute('class')).includes('to-me'));
  assert.ok(await fp.locator('#reply-bar').isHidden());
  ok('ответ: панель над полем ввода, Esc отменяет, цитата видна, ответ мне подсвечен');

  await m2.hover(); await m2.locator('[data-react-add]').click();
  await hp.click('.react-grid [data-e="🔥"]');
  const r2 = msg(fp, 'Я буду в девять').locator('.react');
  await r2.waitFor(T);
  await r2.click();
  await hp.waitForFunction(() => document.querySelector('.react span')?.textContent === '2', null, T);
  assert.equal(await m2.locator('.react').getAttribute('title'), 'Аня, Боря');
  if (SHOTS) { await hp.mouse.move(5, 5); await hp.screenshot({ path: path.join(SHOTS, 'chat-host.png') }); await msg(fp, 'Я буду в девять').hover(); await msg(fp, 'Я буду в девять').locator('[data-react-add]').click(); await fp.screenshot({ path: path.join(SHOTS, 'chat-friend.png') }); await fp.mouse.click(5, 300); }
  await r2.click();
  await hp.waitForFunction(() => document.querySelector('.react span')?.textContent === '1', null, T);
  ok('реакции: ставятся, считаются, снимаются, видны имена');

  // переход к старому сообщению, которого ещё нет на экране
  // (историю дописываем в файл сервера: через чат 130 сообщений не пускает защита от флуда)
  await quit(host);
  await fp.waitForFunction(() => !App.connected, null, T);
  const hf = path.join(host.profile, 'server-data', 'messages', 'general.json');
  const old = JSON.parse(fs.readFileSync(hf, 'utf8'));
  const firstId = old.find(m => m.text.startsWith('Кто сегодня')).id;
  for (let i = 0; i < 130; i++) old.push({ id: `fill-${i}`, channel: 'general', author: old[0].author, text: `строка ${i}`, attachments: [], ts: Date.now() });
  fs.writeFileSync(hf, JSON.stringify(old));
  host = await launch('shost', null, { profile: host.profile });
  await host.page.waitForFunction(() => App.connected, null, T);
  await fp.waitForFunction(() => App.connected && Chat.entry(App.currentChannel).loaded, null, T);
  assert.equal(await fp.locator(`.msg[data-id="${firstId}"]`).count(), 0);
  await fp.evaluate(id => Chat.jumpTo(id), firstId);
  assert.ok(await fp.locator(`.msg.flash[data-id="${firstId}"]`).isVisible());
  ok('переход по цитате находит сообщение и подсвечивает его');

  await host.page.evaluate(id => Net.emit('message-delete', { channel: App.currentChannel, id }), firstId);
  await fp.waitForFunction(() => document.querySelector('.m-reply.gone'), null, T);
  assert.ok(!(await fp.innerText('#messages')).includes('Кто сегодня'));
  ok('после удаления исходного текста в цитате его нет');

  // хост перезапустился с тем же ключом — друг возвращается сам, без вопросов
  await quit(host);
  await fp.waitForFunction(() => !App.connected, null, T);
  host = await launch('shost', null, { profile: host.profile });
  await fp.waitForFunction(() => App.connected, null, T);
  assert.equal(await fp.locator('.overlay').count(), 0);
  ok('после перезапуска хоста друг вернулся по той же шифрованной связи');

  // ключ сменился — сначала вопрос
  await quit(host);
  await fp.waitForFunction(() => !App.connected, null, T);
  fs.rmSync(path.join(host.profile, 'tls'), { recursive: true });
  host = await launch('shost', null, { profile: host.profile });
  await fp.waitForSelector('.overlay', { timeout: 30000 });
  assert.match(await fp.innerText('.overlay'), /Ключ сервера изменился/);
  assert.equal(await fp.evaluate(() => App.connected), false);
  if (SHOTS) await fp.screenshot({ path: path.join(SHOTS, 'key-changed.png') });
  await fp.click('.overlay >> text=Всё равно подключиться');
  await fp.waitForFunction(() => App.connected && App.fp, null, T);
  assert.equal(await fp.evaluate(() => App.settings.servers.length === 1 && App.settings.servers[0].fp === App.fp), true);
  ok('сменился ключ сервера — LocalCord предупреждает и подключается только с согласия');

  if (OLD) {
    const oldFriend = await launch('oldfriend', friendSettings('f-old'), { root: OLD });
    await join(oldFriend.page, address);
    await say(fp, 'привет старым');
    await msg(oldFriend.page, 'привет старым').waitFor(T);
    await say(oldFriend.page, 'и вам от старых');
    await msg(fp, 'и вам от старых').waitFor(T);
    ok('старая версия входит на новый сервер');
    const oldHost = await launch('oldhost', hostSettings(PORT + 1, 'Старый'), { root: OLD });
    await oldHost.page.waitForFunction(() => App.connected, null, T);
    await fp.evaluate(a => { Flow.connectTo(a, 'pw'); }, `${lan.address}:${PORT + 1}`);
    await fp.waitForFunction(p => App.connected && App.address.endsWith(p), String(PORT + 1), T);
    assert.equal(await fp.evaluate(() => App.fp), null);
    await say(fp, 'проверка');
    await msg(oldHost.page, 'проверка').waitFor(T);
    const mo = msg(fp, 'проверка'); await mo.hover();
    assert.equal(await mo.locator('[data-reply], [data-react-add]').count(), 0);
    ok('новая версия входит на старый сервер: без шифрования и без кнопок, которых он не поймёт');
    assert.deepEqual([...oldFriend.errors, ...oldHost.errors], []);
    await Promise.all([quit(oldFriend), quit(oldHost)]);
  }
  assert.deepEqual([...host.errors, ...friend.errors], []);
  ok('ошибок JavaScript нет');
  const t0 = Date.now();
  await quit(host).catch(e => { throw new Error('хост не закрылся: ' + e.message); });
  await quit(friend).catch(e => { throw new Error('друг не закрылся: ' + e.message); });
  assert.ok(Date.now() - t0 < 8000, 'программа закрывается слишком долго');
  console.log(`\nВсе проверки пройдены: ${passed}`);
  process.exit(0);
})().catch(e => { console.error('\nОШИБКА:', e); process.exit(1); });
