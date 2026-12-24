// =============================================================
//  LocalCord — сервер (чат, вложения, сигналинг WebRTC)
//  Работает внутри приложения у хоста, либо отдельно:
//    node src/server/standalone.js
// =============================================================
'use strict';

const http = require('http');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const cert = require('./cert');

const MAX_TEXT = 4000;             // символов в сообщении
const HISTORY_LIMIT = 1000;        // сообщений на канал хранится на диске
const HISTORY_PAGE = 50;           // сообщений за одну подгрузку
const ORPHAN_UPLOAD_MS = 60 * 60 * 1000; // загруженные, но не отправленные файлы
const REPLY_PREVIEW = 160;         // символов исходного сообщения в ответе
const REACTIONS_MAX = 20;          // разных реакций на одном сообщении
const REACTION_RATE_MAX = 25;      // нажатий на реакции за окно
const FEATURES = ['replies', 'reactions']; // по этому списку клиент понимает, что показывать
const RATE_WINDOW_MS = 5000;
const RATE_MAX = 12;               // сообщений за окно
const COLORS = ['#5865f2', '#eb459e', '#3ba55c', '#faa61a', '#ed4245', '#00a8fc', '#9b59b6', '#1abc9c'];

const DEFAULT_CHANNELS = [
  { id: 'general', name: 'общий', type: 'text' },
  { id: 'games', name: 'игры', type: 'text' },
  { id: 'media', name: 'мемы-и-скрины', type: 'text' },
  { id: 'voice-main', name: 'Общий голосовой', type: 'voice' },
  { id: 'voice-games', name: 'Игровой', type: 'voice' },
];
// Те же каналы для сервера, созданного в английском интерфейсе
const DEFAULT_CHANNELS_EN = [
  { id: 'general', name: 'general', type: 'text' },
  { id: 'games', name: 'games', type: 'text' },
  { id: 'media', name: 'memes-and-screenshots', type: 'text' },
  { id: 'voice-main', name: 'General voice', type: 'voice' },
  { id: 'voice-games', name: 'Gaming', type: 'voice' },
];
const AVATAR_MAX = 700 * 1024;     // символов в data:-ссылке (анимированный аватар ≈ до 500 КБ)

function rid(bytes = 9) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isLoopback(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function cleanName(s, max = 32) {
  return String(s || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function cleanColor(c) {
  return /^#[0-9a-f]{6}$/i.test(c || '') ? c : COLORS[Math.floor(Math.random() * COLORS.length)];
}

function cleanAvatar(a) {
  if (typeof a !== 'string') return null;
  if (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(a)) return null;
  if (a.length > AVATAR_MAX) return null;
  return a;
}

// Оформление профиля: рамка аватара и шрифт имени — короткие идентификаторы из набора клиента
function cleanStyleId(v) {
  return typeof v === 'string' && /^[a-z0-9-]{1,20}$/.test(v) ? v : null;
}

function cleanProfile(user, data) {
  const p = { username: user.username, color: user.color, avatar: cleanAvatar(data.avatar) };
  const frame = cleanStyleId(data.frame);
  const font = cleanStyleId(data.font);
  const nameFx = cleanStyleId(data.nameFx);
  if (frame) p.frame = frame;
  if (font) p.font = font;
  if (typeof data.nameColor === 'string' && /^#[0-9a-f]{6}$/i.test(data.nameColor)) p.nameColor = data.nameColor.toLowerCase();
  if (nameFx) p.nameFx = nameFx;
  return p;
}

// Реакция — один эмодзи (возможно, составной: флаг, оттенок кожи, семья)
function cleanEmoji(v) {
  if (typeof v !== 'string' || v.length > 24) return null;
  return /^[\p{Extended_Pictographic}\p{Emoji_Component}]+$/u.test(v) && /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(v) ? v : null;
}

function cleanFileName(name) {
  let n = String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  if (!n || n === '.' || n === '..') n = 'file';
  return n.slice(0, 180);
}

// Простое атомарное сохранение JSON с отложенной записью
class JsonFile {
  constructor(file, fallback) {
    this.file = file;
    this.data = fallback;
    this.timer = null;
    try {
      this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { /* файла ещё нет */ }
  }
  save(delay = 800) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), delay);
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error('[LocalCord] Не удалось сохранить', this.file, e.message);
    }
  }
}

/**
 * Запуск сервера.
 * @param {object} opts
 * @param {number} [opts.port=3000]
 * @param {string} [opts.host='0.0.0.0']
 * @param {string} [opts.name='LocalCord']
 * @param {string} [opts.password='']
 * @param {string} opts.dataDir          папка для истории и вложений
 * @param {string} [opts.appVersion]     версия приложения хоста
 * @param {string} [opts.installerPath]  установщик для раздачи обновлений
 * @param {string} [opts.adminKey]       секрет владельца: с ним вход без пароля и с правами хоста по любому адресу
 * @param {string} [opts.lang='ru']      язык названий каналов нового сервера ('ru' | 'en')
 * @param {string} [opts.tlsDir]         папка для сертификата шифрования (по умолчанию — dataDir)
 * @param {boolean} [opts.tls=true]      принимать шифрованные подключения (обычные принимаются всегда)
 * @param {number} [opts.maxFileMB=4096]
 * @param {boolean} [opts.persist=true]  хранить историю на диске
 * @param {function} [opts.log]
 */
async function createServer(opts = {}) {
  const cfg = {
    port: 3000,
    host: '0.0.0.0',
    name: 'LocalCord',
    password: '',
    appVersion: '0.0.0',
    installerPath: null,
    adminKey: '',
    lang: 'ru',
    tls: true,
    maxFileMB: 4096,
    persist: true,
    rateMax: RATE_MAX,
    log: (...a) => console.log('[LocalCord]', ...a),
    ...opts,
  };
  if (!cfg.dataDir) throw new Error('dataDir is required');

  const dirs = {
    root: cfg.dataDir,
    messages: path.join(cfg.dataDir, 'messages'),
    uploads: path.join(cfg.dataDir, 'uploads'),
  };
  for (const d of Object.values(dirs)) await fsp.mkdir(d, { recursive: true });

  // ---------- состояние ----------
  const channelsFile = new JsonFile(path.join(dirs.root, 'channels.json'), (cfg.lang === 'en' ? DEFAULT_CHANNELS_EN : DEFAULT_CHANNELS).map(c => ({ ...c })));
  // Постоянный идентификатор сервера: по нему клиенты понимают, что разные адреса — это один и тот же сервер
  const metaFile = new JsonFile(path.join(dirs.root, 'server.json'), {});
  if (!metaFile.data || typeof metaFile.data.id !== 'string' || !metaFile.data.id) {
    metaFile.data = { id: rid(12), created: Date.now() };
    if (cfg.persist) metaFile.flush();
  }
  const serverId = metaFile.data.id;
  const profilesFile = new JsonFile(path.join(dirs.root, 'profiles.json'), {});
  const uploadsFile = new JsonFile(path.join(dirs.root, 'uploads.json'), {});

  const channels = new Map(); // id -> { id, name, type, members?: Map }
  for (const c of channelsFile.data) {
    channels.set(c.id, { id: c.id, name: c.name, type: c.type, members: c.type === 'voice' ? new Map() : undefined });
  }

  const histories = new Map(); // channelId -> JsonFile([...messages])
  function history(chId) {
    let h = histories.get(chId);
    if (!h) {
      h = new JsonFile(path.join(dirs.messages, `${chId}.json`), []);
      if (!Array.isArray(h.data)) h.data = [];
      histories.set(chId, h);
    }
    return h;
  }

  const users = new Map();   // socketId -> user
  const uploads = uploadsFile.data; // fileId -> meta

  function saveChannels() {
    channelsFile.data = [...channels.values()].map(c => ({ id: c.id, name: c.name, type: c.type }));
    if (cfg.persist) channelsFile.save();
  }

  function channelList() {
    return [...channels.values()].map(c => ({
      id: c.id,
      name: c.name,
      type: c.type,
      members: c.type === 'voice' ? [...c.members.values()] : undefined,
    }));
  }

  function publicUser(u) {
    return {
      id: u.id,
      clientId: u.clientId,
      username: u.username,
      color: u.color,
      isHost: u.isAdmin,
      voiceChannel: u.voiceChannel || null,
    };
  }

  function userList() {
    return [...users.values()].map(publicUser);
  }

  function profilesPublic() {
    return profilesFile.data;
  }

  // ---------- HTTP ----------
  function cors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-LC-Token, X-LC-Name, X-LC-Mime');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }

  function json(res, code, obj) {
    cors(res);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  }

  function tokenUser(token) {
    if (!token) return null;
    for (const u of users.values()) if (u.token === token) return u;
    return null;
  }

  function installerAvailable() {
    try {
      return !!(cfg.installerPath && fs.statSync(cfg.installerPath).isFile());
    } catch { return false; }
  }

  function serverInfo() {
    return {
      app: 'localcord',
      id: serverId,
      name: cfg.name,
      version: cfg.appVersion,
      locked: !!cfg.password,
      users: users.size,
      update: installerAvailable(),
      maxFileMB: cfg.maxFileMB,
      tls: !!tlsServer,
      features: FEATURES,
    };
  }

  async function handleUpload(req, res, url) {
    const reject = (code, body) => {
      // тело запроса не читаем — закрываем соединение после ответа
      res.setHeader('Connection', 'close');
      json(res, code, body);
      req.resume();
    };
    const user = tokenUser(req.headers['x-lc-token']);
    if (!user) return reject(401, { error: 'unauthorized' });

    const maxBytes = cfg.maxFileMB * 1024 * 1024;
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > maxBytes) return reject(413, { error: 'too-large', maxFileMB: cfg.maxFileMB });

    let name = 'file';
    try { name = cleanFileName(decodeURIComponent(req.headers['x-lc-name'] || url.searchParams.get('name') || 'file')); } catch { /* ignore */ }
    const mime = String(req.headers['x-lc-mime'] || 'application/octet-stream').slice(0, 100);
    const id = rid(12);
    const file = path.join(dirs.uploads, id);
    const out = fs.createWriteStream(file);
    let size = 0;
    let aborted = false;

    const fail = (code, err) => {
      if (aborted) return;
      aborted = true;
      out.destroy();
      fs.rm(file, { force: true }, () => {});
      if (!res.headersSent) { res.setHeader('Connection', 'close'); json(res, code, { error: err }); }
    };

    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        fail(413, 'too-large');
        req.destroy();
      }
    });
    req.on('aborted', () => fail(400, 'aborted'));
    out.on('error', () => fail(500, 'write-failed'));
    req.pipe(out);
    out.on('finish', () => {
      if (aborted) return;
      uploads[id] = { id, name, size, mime, owner: user.token, ts: Date.now(), attached: false };
      if (cfg.persist) uploadsFile.save();
      json(res, 200, { id, name, size, mime });
    });
  }

  function handleFile(req, res, id, url) {
    const meta = uploads[id];
    const user = tokenUser(url.searchParams.get('t'));
    if (!user) { cors(res); res.writeHead(401); return res.end(); }
    if (!meta) { cors(res); res.writeHead(404); return res.end(); }
    const file = path.join(dirs.uploads, id);
    fs.stat(file, (err, st) => {
      if (err) { cors(res); res.writeHead(404); return res.end(); }
      cors(res);
      const inline = /^(image|video|audio)\//.test(meta.mime) && url.searchParams.get('dl') !== '1';
      const headers = {
        'Content-Type': meta.mime,
        'Content-Length': st.size,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
      };
      // Поддержка Range — перемотка видео и докачка
      const range = req.headers.range;
      const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m) {
        let start = m[1] === '' ? st.size - Number(m[2]) : Number(m[1]);
        let end = m[1] !== '' && m[2] !== '' ? Number(m[2]) : st.size - 1;
        if (start < 0) start = 0;
        if (end >= st.size) end = st.size - 1;
        if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
        headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
        headers['Content-Length'] = end - start + 1;
        res.writeHead(206, headers);
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, headers);
      fs.createReadStream(file).pipe(res);
    });
  }

  function handleInstaller(req, res) {
    if (!installerAvailable()) { cors(res); res.writeHead(404); return res.end(); }
    const st = fs.statSync(cfg.installerPath);
    cors(res);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': st.size,
      'Content-Disposition': `attachment; filename="LocalCord-Setup-${cfg.appVersion}.exe"`,
    });
    fs.createReadStream(cfg.installerPath).pipe(res);
  }

  const httpServer = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); return res.end(); }
    if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); return res.end(); }
    const p = url.pathname;
    if (req.method === 'GET' && p === '/info') return json(res, 200, serverInfo());
    if (req.method === 'POST' && p === '/upload') return handleUpload(req, res, url);
    if (req.method === 'GET' && p.startsWith('/files/')) return handleFile(req, res, p.split('/')[2] || '', url);
    if (req.method === 'GET' && p === '/update/installer') return handleInstaller(req, res);
    if (req.method === 'GET' && p === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(`LocalCord server "${cfg.name}" v${cfg.appVersion}\nПодключайтесь через приложение LocalCord. / Connect with the LocalCord app.`);
    }
    res.writeHead(404); res.end();
  });

  // ---------- шифрование ----------
  // На одном порту живут оба вида подключений: по первому байту видно, TLS это или обычный HTTP.
  // Так версии до 2.4 и телефоны продолжают входить как раньше, а порт и брандмауэр не меняются.
  let tlsServer = null;
  if (cfg.tls) {
    try {
      const pair = cert.loadOrCreate(cfg.tlsDir || dirs.root);
      tlsServer = tls.createServer({ key: pair.key, cert: pair.cert, minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'] },
        s => { s.on('error', () => s.destroy()); httpServer.emit('connection', s); });
      tlsServer.on('tlsClientError', (e, s) => s.destroy());
    } catch (e) { cfg.log('Шифрование недоступно:', e.message); } // чат важнее: сервер работает и без него
  }
  const sockets = new Set(); // все открытые подключения — чтобы остановка сервера никого не ждала
  const front = net.createServer({ allowHalfOpen: true, noDelay: true }, s => {
    const drop = () => s.destroy();
    s.on('error', drop);
    s.on('end', drop);
    s.setTimeout(10000, drop); // подключились и молчат
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
    s.once('data', first => {
      s.pause();
      s.setTimeout(0);
      s.off('timeout', drop);
      s.off('end', drop);
      s.off('error', drop);
      s.unshift(first);
      const secure = tlsServer && first[0] === 0x16;
      (secure ? tlsServer : httpServer).emit('connection', s);
      if (!secure) process.nextTick(() => s.resume());
    });
  });

  // ---------- Socket.IO ----------
  const io = new Server(httpServer, {
    cors: { origin: '*' },
    maxHttpBufferSize: 2e6, // 2 МБ на пакет (профиль с анимированным аватаром) — файлы идут через HTTP
    pingInterval: 10000,
    pingTimeout: 15000,
  });

  function broadcastChannels() { io.to('authed').emit('channels', channelList()); }
  function broadcastUsers() { io.to('authed').emit('users', userList()); }

  function deleteUploadFiles(attachments = []) {
    for (const a of attachments) {
      for (const fid of [a.id, a.thumbId]) {
        if (!fid || !uploads[fid]) continue;
        delete uploads[fid];
        fs.rm(path.join(dirs.uploads, fid), { force: true }, () => {});
      }
    }
    if (cfg.persist) uploadsFile.save();
  }

  function leaveVoice(socket) {
    const user = users.get(socket.id);
    if (!user || !user.voiceChannel) return;
    const ch = channels.get(user.voiceChannel);
    if (ch && ch.members) {
      ch.members.delete(socket.id);
      io.to(`voice:${ch.id}`).emit('voice-user-left', { socketId: socket.id, channel: ch.id });
    }
    socket.leave(`voice:${user.voiceChannel}`);
    user.voiceChannel = null;
    broadcastChannels();
    broadcastUsers();
  }

  function voiceMember(socketId) {
    const u = users.get(socketId);
    if (!u || !u.voiceChannel) return null;
    return channels.get(u.voiceChannel)?.members.get(socketId) || null;
  }

  io.on('connection', socket => {
    const addr = socket.handshake.address;
    let rate = [];
    let reactionRate = [];

    socket.on('join', (data, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      data = data || {};
      if (users.has(socket.id)) return reply({ ok: true });
      // владелец предъявляет секрет, который знает только его приложение, — пароль ему не нужен
      const owner = !!cfg.adminKey && typeof data.adminKey === 'string' && safeEqual(data.adminKey, cfg.adminKey);
      if (cfg.password && !owner && !safeEqual(data.password || '', cfg.password)) {
        reply({ ok: false, error: 'bad-password' });
        return setTimeout(() => socket.disconnect(true), 200);
      }
      const username = cleanName(data.username, 32) || 'Гость';
      const clientId = cleanName(data.clientId, 64) || rid();
      const user = {
        id: socket.id,
        clientId,
        username,
        color: cleanColor(data.color),
        token: rid(18),
        isAdmin: owner || (isLoopback(addr) && !cfg.adminKey),
        voiceChannel: null,
      };
      users.set(socket.id, user);
      profilesFile.data[clientId] = cleanProfile(user, data);
      if (cfg.persist) profilesFile.save();
      socket.join('authed');
      cfg.log(`+ ${username} (${addr})`);

      reply({
        ok: true,
        me: { ...publicUser(user), token: user.token },
        server: serverInfo(),
        channels: channelList(),
        users: userList(),
        profiles: profilesPublic(),
      });
      socket.broadcast.to('authed').emit('profile', { clientId, profile: profilesFile.data[clientId] });
      broadcastUsers();
    });

    // все остальные события — только после входа
    const on = (event, handler) => socket.on(event, (...args) => {
      const user = users.get(socket.id);
      if (!user) return;
      try { handler(user, ...args); } catch (e) { cfg.log('handler error', event, e.message); }
    });

    on('profile-update', (user, data = {}) => {
      user.username = cleanName(data.username, 32) || user.username;
      user.color = cleanColor(data.color || user.color);
      profilesFile.data[user.clientId] = cleanProfile(user, data);
      if (cfg.persist) profilesFile.save();
      io.to('authed').emit('profile', { clientId: user.clientId, profile: profilesFile.data[user.clientId] });
      if (user.voiceChannel) {
        const m = voiceMember(socket.id);
        if (m) { m.username = user.username; m.color = user.color; }
        broadcastChannels();
      }
      broadcastUsers();
    });

    on('history', (user, { channel, before } = {}, ack) => {
      if (typeof ack !== 'function') return;
      const ch = channels.get(channel);
      if (!ch || ch.type !== 'text') return ack({ messages: [], hasMore: false });
      const all = history(channel).data;
      let end = all.length;
      if (before) {
        const idx = all.findIndex(m => m.id === before);
        if (idx >= 0) end = idx;
      }
      const start = Math.max(0, end - HISTORY_PAGE);
      ack({ messages: all.slice(start, end), hasMore: start > 0 });
    });

    on('message', (user, data = {}, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const ch = channels.get(data.channel);
      if (!ch || ch.type !== 'text') return reply({ ok: false, error: 'no-channel' });

      const now = Date.now();
      rate = rate.filter(t => now - t < RATE_WINDOW_MS);
      if (rate.length >= cfg.rateMax) return reply({ ok: false, error: 'rate' });
      rate.push(now);

      const text = String(data.text || '').slice(0, MAX_TEXT);
      const attachments = [];
      for (const a of (Array.isArray(data.attachments) ? data.attachments.slice(0, 10) : [])) {
        const meta = uploads[a && a.id];
        if (!meta || meta.owner !== user.token || meta.attached) continue;
        meta.attached = true;
        const att = { id: meta.id, name: meta.name, size: meta.size, mime: meta.mime };
        const thumb = uploads[a.thumbId];
        if (thumb && thumb.owner === user.token && !thumb.attached) { thumb.attached = true; att.thumbId = thumb.id; }
        if (Number.isFinite(a.w) && Number.isFinite(a.h)) { att.w = Math.round(a.w); att.h = Math.round(a.h); }
        attachments.push(att);
      }
      if (!text.trim() && !attachments.length) return reply({ ok: false, error: 'empty' });
      if (attachments.length && cfg.persist) uploadsFile.save();

      const msg = {
        id: `${now.toString(36)}-${rid(4)}`,
        channel: ch.id,
        author: { clientId: user.clientId, username: user.username, color: user.color },
        text,
        attachments,
        ts: now,
      };
      // Ответ: вместе с сообщением хранится короткая выдержка из исходного — оно может быть далеко в истории
      const src = typeof data.replyTo === 'string' ? history(ch.id).data.find(m => m.id === data.replyTo) : null;
      if (src) {
        msg.reply = { id: src.id, author: src.author, text: src.text.slice(0, REPLY_PREVIEW) };
        if (src.attachments?.length) msg.reply.file = src.attachments[0].name;
      }
      const h = history(ch.id);
      h.data.push(msg);
      if (h.data.length > HISTORY_LIMIT) {
        const removed = h.data.splice(0, h.data.length - HISTORY_LIMIT);
        removed.forEach(m => deleteUploadFiles(m.attachments));
      }
      if (cfg.persist) h.save();
      io.to('authed').emit('message', msg);
      reply({ ok: true, id: msg.id });
    });

    on('message-delete', (user, { channel, id } = {}) => {
      const ch = channels.get(channel);
      if (!ch || ch.type !== 'text') return;
      const h = history(ch.id);
      const idx = h.data.findIndex(m => m.id === id);
      if (idx < 0) return;
      const msg = h.data[idx];
      if (msg.author.clientId !== user.clientId && !user.isAdmin) return;
      h.data.splice(idx, 1);
      // удалённый текст не должен остаться в выдержках ответов
      for (const m of h.data) if (m.reply && m.reply.id === id) m.reply = { id, deleted: true };
      deleteUploadFiles(msg.attachments);
      if (cfg.persist) h.save();
      io.to('authed').emit('message-deleted', { channel: ch.id, id });
    });

    // Реакция: on=true — поставить, false — убрать. Хранится как [{ e: эмодзи, u: [clientId…] }]
    on('reaction', (user, { channel, id, emoji, on: want } = {}, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const ch = channels.get(channel);
      const e = cleanEmoji(emoji);
      if (!ch || ch.type !== 'text' || !e) return reply({ ok: false, error: 'bad-request' });
      const now = Date.now();
      reactionRate = reactionRate.filter(ts => now - ts < RATE_WINDOW_MS);
      if (reactionRate.length >= REACTION_RATE_MAX) return reply({ ok: false, error: 'rate' });
      reactionRate.push(now);
      const h = history(ch.id);
      const msg = h.data.find(m => m.id === id);
      if (!msg) return reply({ ok: false, error: 'no-message' });
      const list = msg.reactions || [];
      const cur = list.find(r => r.e === e);
      const has = !!cur && cur.u.includes(user.clientId);
      if (has === !!want) return reply({ ok: true });
      if (want) {
        if (cur) cur.u.push(user.clientId);
        else if (list.length >= REACTIONS_MAX) return reply({ ok: false, error: 'too-many' });
        else list.push({ e, u: [user.clientId] });
      } else cur.u = cur.u.filter(c => c !== user.clientId);
      msg.reactions = list.filter(r => r.u.length);
      if (!msg.reactions.length) delete msg.reactions;
      if (cfg.persist) h.save();
      io.to('authed').emit('reaction', { channel: ch.id, id, reactions: msg.reactions || [] });
      reply({ ok: true });
    });

    on('typing', (user, { channel } = {}) => {
      if (!channels.has(channel)) return;
      socket.broadcast.to('authed').emit('typing', { channel, clientId: user.clientId, username: user.username });
    });

    // ----- управление каналами (только хост) -----
    on('channel-create', (user, { name, type } = {}, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (!user.isAdmin) return reply({ ok: false, error: 'forbidden' });
      type = type === 'voice' ? 'voice' : 'text';
      let n = cleanName(name, 40);
      if (type === 'text') n = n.toLowerCase().replace(/\s+/g, '-');
      if (!n) return reply({ ok: false, error: 'name' });
      const id = `${type === 'voice' ? 'v' : 't'}-${rid(5)}`;
      channels.set(id, { id, name: n, type, members: type === 'voice' ? new Map() : undefined });
      saveChannels();
      broadcastChannels();
      reply({ ok: true, id });
    });

    on('channel-rename', (user, { id, name } = {}) => {
      const ch = channels.get(id);
      if (!user.isAdmin || !ch) return;
      let n = cleanName(name, 40);
      if (ch.type === 'text') n = n.toLowerCase().replace(/\s+/g, '-');
      if (!n) return;
      ch.name = n;
      saveChannels();
      broadcastChannels();
    });

    on('channel-delete', (user, { id } = {}) => {
      const ch = channels.get(id);
      if (!user.isAdmin || !ch) return;
      if ([...channels.values()].filter(c => c.type === ch.type).length <= 1) return; // последний канал не удаляем
      if (ch.type === 'voice') {
        for (const sid of ch.members.keys()) {
          const s = io.sockets.sockets.get(sid);
          if (s) leaveVoice(s);
        }
      } else {
        const h = history(id);
        h.data.forEach(m => deleteUploadFiles(m.attachments));
        histories.delete(id);
        fs.rm(path.join(dirs.messages, `${id}.json`), { force: true }, () => {});
      }
      channels.delete(id);
      saveChannels();
      broadcastChannels();
    });

    // ----- голос -----
    on('voice-join', (user, { channel, muted, deafened } = {}, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const ch = channels.get(channel);
      if (!ch || ch.type !== 'voice') return reply({ ok: false });
      if (user.voiceChannel === ch.id) return reply({ ok: true, peers: [...ch.members.values()].filter(m => m.socketId !== socket.id) });
      leaveVoice(socket);

      const member = {
        socketId: socket.id,
        clientId: user.clientId,
        username: user.username,
        color: user.color,
        muted: !!muted,
        deafened: !!deafened,
        stream: null,
      };
      const peers = [...ch.members.values()];
      ch.members.set(socket.id, member);
      user.voiceChannel = ch.id;
      socket.join(`voice:${ch.id}`);
      socket.to(`voice:${ch.id}`).emit('voice-user-joined', { channel: ch.id, member });
      reply({ ok: true, peers });
      broadcastChannels();
      broadcastUsers();
    });

    on('voice-leave', () => leaveVoice(socket));

    on('voice-state', (user, { muted, deafened } = {}) => {
      const m = voiceMember(socket.id);
      if (!m) return;
      m.muted = !!muted;
      m.deafened = !!deafened;
      broadcastChannels();
    });

    on('stream-start', (user, { streamId, quality, audio } = {}) => {
      const m = voiceMember(socket.id);
      if (!m) return;
      m.stream = { streamId: cleanName(streamId, 100), quality: cleanName(quality, 20), audio: !!audio, since: Date.now() };
      broadcastChannels();
      socket.to(`voice:${user.voiceChannel}`).emit('stream-started', { socketId: socket.id, stream: m.stream });
    });

    on('stream-stop', user => {
      const m = voiceMember(socket.id);
      if (!m || !m.stream) return;
      m.stream = null;
      broadcastChannels();
      socket.to(`voice:${user.voiceChannel}`).emit('stream-stopped', { socketId: socket.id });
    });

    // Курсор поверх трансляции окна: положение и вид курсора пересылаются только зрителям (to),
    // которые сидят в том же голосовом канале. Положение — «летучее»: устаревшее не жалко потерять.
    let cursorWin = 0, cursorCount = 0;
    on('stream-cursor', (user, { to, pos, shape } = {}) => {
      const m = voiceMember(socket.id);
      if (!m || !m.stream || !Array.isArray(to)) return;
      const now = Date.now();
      if (now - cursorWin > 1000) { cursorWin = now; cursorCount = 0; }
      if (++cursorCount > 90) return;
      const out = { from: socket.id };
      const frac = v => Math.min(1, Math.max(0, Number(v) || 0));
      const int = (v, max) => Math.min(max, Math.max(0, Math.round(Number(v) || 0)));
      if (pos && typeof pos === 'object') out.pos = { v: !!pos.v, x: frac(pos.x), y: frac(pos.y), w: int(pos.w, 16384) };
      if (shape && typeof shape === 'object') {
        const png = typeof shape.png === 'string' && shape.png.length < 400000 && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(shape.png) ? shape.png : null;
        const w = int(shape.w, 256) || 32, h = int(shape.h, 256) || 32;
        out.shape = { png, w, h, hx: int(shape.hx, w), hy: int(shape.hy, h) };
      }
      if (!out.pos && !out.shape) return;
      for (const id of to.slice(0, 64)) {
        const target = users.get(id);
        if (!target || id === socket.id || target.voiceChannel !== user.voiceChannel) continue;
        if (out.shape) io.to(id).emit('stream-cursor', out);
        else io.to(id).volatile.emit('stream-cursor', out);
      }
    });

    // Пересылка сигналов WebRTC — только между участниками одного голосового канала
    on('signal', (user, { to, data } = {}) => {
      const target = users.get(to);
      if (!target || !user.voiceChannel || target.voiceChannel !== user.voiceChannel) return;
      io.to(to).emit('signal', { from: socket.id, data });
    });

    socket.on('disconnect', () => {
      const user = users.get(socket.id);
      if (!user) return;
      leaveVoice(socket);
      users.delete(socket.id);
      cfg.log(`- ${user.username}`);
      broadcastUsers();
    });
  });

  // Уборка загруженных, но так и не отправленных файлов
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const [id, meta] of Object.entries(uploads)) {
      if (!meta.attached && now - meta.ts > ORPHAN_UPLOAD_MS) {
        delete uploads[id];
        fs.rm(path.join(dirs.uploads, id), { force: true }, () => {});
        changed = true;
      }
    }
    if (changed && cfg.persist) uploadsFile.save();
  }, 10 * 60 * 1000);
  cleanupTimer.unref?.();

  await new Promise((resolve, reject) => {
    const onErr = err => reject(err);
    front.once('error', onErr);
    front.listen(cfg.port, cfg.host, () => {
      front.off('error', onErr);
      resolve();
    });
  });

  const port = front.address().port;
  cfg.log(`Сервер "${cfg.name}" запущен на порту ${port}`);

  return {
    port,
    id: serverId,
    info: serverInfo,
    setOptions(patch = {}) {
      if ('name' in patch) cfg.name = cleanName(patch.name, 40) || cfg.name;
      if ('password' in patch) cfg.password = String(patch.password || '');
      if ('rateMax' in patch) cfg.rateMax = Number(patch.rateMax) || RATE_MAX;
      if ('maxFileMB' in patch) cfg.maxFileMB = Math.max(1, Number(patch.maxFileMB) || cfg.maxFileMB);
      if ('installerPath' in patch) cfg.installerPath = patch.installerPath || null;
      io.to('authed').emit('server-info', serverInfo());
    },
    async close() {
      clearInterval(cleanupTimer);
      if (cfg.persist) {
        channelsFile.flush();
        profilesFile.flush();
        uploadsFile.flush();
        for (const h of histories.values()) if (h.timer) h.flush();
      }
      // без disconnectSockets: клиенты увидят обрыв связи и сами переподключатся, когда сервер вернётся
      const closed = new Promise(r => front.close(() => r()));
      const ioClosed = new Promise(r => io.close(() => r()));
      // не ждём «висящие» keep-alive соединения (загрузки/скачивания) — рвём их
      httpServer.closeAllConnections?.();
      await ioClosed;
      for (const s of sockets) s.destroy();
      await closed;
    },
  };
}

module.exports = { createServer, DEFAULT_CHANNELS, DEFAULT_CHANNELS_EN };
