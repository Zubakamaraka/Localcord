// Голосовые каналы и демонстрация экрана (WebRTC, прямое соединение между участниками)
'use strict';

const dbg = (...a) => { if (window.LC_DEBUG) console.log('DBG', ...a); };

// keep: что беречь, когда компьютер или сеть не справляются — чёткость (кадров станет меньше)
// или плавность (картинка станет мельче). Для 4K бережём чёткость: раньше берегли плавность,
// и перегруженный кодировщик ужимал 4K до мутной картинки хуже 1080p.
const QUALITY = {
  '720p30': { label: '720p', sub: N_('30 к/с'), w: 1280, h: 720, fps: 30, bitrate: 4_000_000, keep: 'resolution' },
  '1080p30': { label: '1080p', sub: N_('30 к/с'), w: 1920, h: 1080, fps: 30, bitrate: 8_000_000, keep: 'resolution' },
  '1080p60': { label: '1080p', sub: N_('60 к/с'), w: 1920, h: 1080, fps: 60, bitrate: 12_000_000, keep: 'framerate' },
  '1440p60': { label: '1440p', sub: N_('60 к/с'), w: 2560, h: 1440, fps: 60, bitrate: 20_000_000, keep: 'framerate', heavy: true },
  'source60': { label: '4K', sub: N_('до 60 к/с'), w: 3840, h: 2160, fps: 60, bitrate: 35_000_000, keep: 'resolution', heavy: true },
};

/** H.264-кодеки первыми: их умеют сжимать видеокарты (NVENC, Quick Sync, AMF), остальные — следом как запасные */
function h264First() {
  try {
    const send = RTCRtpSender.getCapabilities('video').codecs;
    const recv = RTCRtpReceiver.getCapabilities('video').codecs;
    const same = (a, b) => a.mimeType === b.mimeType && (a.sdpFmtpLine || '') === (b.sdpFmtpLine || '');
    const list = recv.filter(c => send.some(x => same(x, c)));
    const isH264 = c => /video\/h264/i.test(c.mimeType);
    if (!list.some(isH264)) return null;
    return [...list.filter(isH264), ...list.filter(c => !isH264(c))];
  } catch { return null; }
}

/**
 * Звук трансляции — в стерео. Кодек Opus по умолчанию сводит всё в моно (это режим для речи);
 * пометка stereo=1 в описании соединения включает два канала. Микрофонную линию не трогаем.
 */
function stereoScreenAudio(sdp, micMid) {
  const parts = String(sdp || '').split(/(?=^m=)/m);
  return parts.map(sec => {
    if (!sec.startsWith('m=audio')) return sec;
    const mid = (/^a=mid:(\S+)/m.exec(sec) || [])[1];
    if (mid === undefined || mid === String(micMid)) return sec;
    return sec.replace(/^(a=fmtp:\d+ )([^\r\n]*useinbandfec=1[^\r\n]*)/gm, (m, head, params) => (/(^|;)\s*stereo=1/.test(params) ? m : `${head}${params};stereo=1`));
  }).join('');
}

// ============================================================
//  Одно соединение с другим участником («perfect negotiation»)
// ============================================================
class Peer {
  /**
   * initiator=true — мы зашли в канал позже и сами начинаем соединение.
   * Второй участник только отвечает: так не бывает «встречных» предложений,
   * из-за которых Chromium иногда не подключал звук.
   */
  constructor(member, initiator = false) {
    this.id = member.socketId;
    this.member = member;
    this.polite = String(App.me.id) > String(this.id);
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.queue = Promise.resolve();
    this.micSender = null;
    this.micTx = null;
    this.screenTx = { video: null, audio: null };
    this.remoteScreen = null;
    this.closed = false;

    this.audio = new Audio();
    this.audio.autoplay = true;
    this.applyVolume();
    Voice.applySink(this.audio);

    const pc = this.pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });

    pc.onnegotiationneeded = async () => {
      dbg('negotiationneeded', this.member.username, pc.signalingState);
      try {
        this.makingOffer = true;
        const offer = await pc.createOffer();
        if (pc.signalingState !== 'stable') return; // пока готовили предложение, пришло встречное — ответим на него
        offer.sdp = stereoScreenAudio(offer.sdp, this.micMid());
        await pc.setLocalDescription(offer);
        Voice.signal(this.id, { description: pc.localDescription });
      } catch (e) {
        console.warn('negotiation', e);
      } finally {
        this.makingOffer = false;
      }
    };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) dbg('cand ->', this.member.username, candidate.candidate.split(' ').slice(4, 8).join(' '));
      if (candidate) Voice.signal(this.id, { candidate });
    };
    pc.oniceconnectionstatechange = () => {
      dbg('ice', this.member.username, pc.iceConnectionState);
      if (pc.iceConnectionState === 'failed') pc.restartIce();
    };
    pc.ontrack = ev => this.onTrack(ev);

    if (initiator) {
      const mic = Voice.localStream && Voice.localStream.getAudioTracks()[0];
      if (mic) this.micSender = pc.addTrack(mic, Voice.localStream);
      else pc.addTransceiver('audio', { direction: 'recvonly' }); // без микрофона — только слушаем
    }
  }

  /** Номер линии микрофона в описании соединения (первая аудиолиния, пока не узнали точнее) */
  micMid() {
    const tx = this.micTx || (this.micSender && this.pc.getTransceivers().find(x => x.sender === this.micSender));
    return tx && tx.mid != null ? tx.mid : '0';
  }

  /** Отвечающая сторона: подставляем свой микрофон в аудиолинию из предложения */
  attachMicToOffer() {
    if (this.micSender) return;
    const tx = this.micTx || this.pc.getTransceivers().find(x => x.mid !== null && x.receiver.track.kind === 'audio'
      && x !== this.screenTx.audio && !x.lcStreamId);
    if (!tx) return;
    this.micTx = this.micTx || tx;
    const mic = Voice.localStream && Voice.localStream.getAudioTracks()[0];
    if (!mic) return;
    tx.sender.replaceTrack(mic);
    if (tx.sender.setStreams) tx.sender.setStreams(Voice.localStream);
    tx.direction = 'sendrecv';
    this.micSender = tx.sender;
  }

  onTrack({ track, streams, transceiver }) {
    const stream = streams[0];
    const screenId = this.member.stream?.streamId;
    const isScreen = (stream && screenId && stream.id === screenId)
      || track.kind === 'video'
      || (track.kind === 'audio' && this.micTx && transceiver !== this.micTx);

    if (isScreen) {
      // устаревший поток прошлой трансляции — пропускаем
      if (stream && screenId && stream.id !== screenId) return;
      const s = stream || new MediaStream([track]);
      this.remoteScreen = s;
      s.onremovetrack = e => {
        if (e.track.kind === 'video' && this.remoteScreen === s && Viewer.peerId === this.id && Viewer.stream === s) {
          Viewer.close({ silent: true, notify: t('Трансляция завершена') });
        }
      };
      if (Viewer.peerId === this.id) Viewer.setStream(s);
      return;
    }
    this.micTx = transceiver;
    const ms = stream || new MediaStream([track]);
    this.audio.srcObject = ms;
    this.audio.play().catch(() => {});
    Speak.attach(this.id, ms);
  }

  handle(data) {
    this.queue = this.queue.then(() => this._handle(data)).catch(e => console.warn('signal', e));
  }

  async _handle(data) {
    if (this.closed) return;
    const pc = this.pc;
    if (data.description) {
      const d = data.description;
      const collision = d.type === 'offer' && (this.makingOffer || pc.signalingState !== 'stable');
      this.ignoreOffer = !this.polite && collision;
      dbg('<-', d.type, 'from', this.member.username, 'state', pc.signalingState, 'collision', collision, 'polite', this.polite, 'ignore', this.ignoreOffer);
      if (this.ignoreOffer) return;
      await pc.setRemoteDescription(d);
      if (d.type === 'offer') {
        this.attachMicToOffer();
        const answer = await pc.createAnswer();
        answer.sdp = stereoScreenAudio(answer.sdp, this.micMid());
        await pc.setLocalDescription(answer);
        Voice.signal(this.id, { description: pc.localDescription });
      }
    } else if (data.candidate) {
      try { await pc.addIceCandidate(data.candidate); dbg('<- cand ok', this.member.username); } catch (e) { dbg('<- cand FAIL', this.member.username, e.message); if (!this.ignoreOffer) console.warn(e); }
    }
  }

  // --- трансляция: отправка экрана этому участнику (только если он смотрит) ---
  addScreen() {
    const s = Voice.screen;
    if (!s || this.closed) return;
    const q = QUALITY[s.quality];
    for (const track of s.stream.getTracks()) {
      const kind = track.kind;
      let tx = this.screenTx[kind];
      if (tx && tx.lcStreamId === s.stream.id && tx.currentDirection !== 'stopped') {
        // тот же сеанс трансляции: зритель вернулся — просто включаем отправку
        tx.sender.replaceTrack(track);
        tx.direction = 'sendonly';
      } else {
        if (tx) { try { tx.stop(); } catch { /* ignore */ } }
        tx = this.pc.addTransceiver(track, {
          direction: 'sendonly',
          streams: [s.stream],
          sendEncodings: kind === 'video' ? [{ maxBitrate: q.bitrate, maxFramerate: q.fps }] : [{ maxBitrate: 192_000 }],
        });
        tx.lcStreamId = s.stream.id;
        this.screenTx[kind] = tx;
        // трансляцию сжимает видеокарта, если она это умеет (проверено при запуске трансляции)
        if (kind === 'video' && s.codecs) { try { tx.setCodecPreferences(s.codecs); } catch (e) { dbg('codec prefs', e.message); } }
      }
      if (kind === 'video') setTimeout(() => Voice.applyEncoding(tx.sender, q), 1200);
    }
  }

  /** final=true — трансляция окончена совсем: транслятор освобождается */
  removeScreen(final = false) {
    for (const kind of ['video', 'audio']) {
      const tx = this.screenTx[kind];
      if (!tx || this.closed) continue;
      try {
        if (final) { tx.stop(); this.screenTx[kind] = null; }
        else { tx.sender.replaceTrack(null); tx.direction = 'inactive'; }
      } catch { /* ignore */ }
    }
  }

  replaceMic(track, stream) {
    if (this.micSender) this.micSender.replaceTrack(track);
    else if (track) this.micSender = this.pc.addTrack(track, stream);
  }

  applyVolume() {
    const v = App.settings.voice;
    const cid = this.member.clientId;
    this.audio.volume = Math.max(0, Math.min(1, v.volumes[cid] ?? 1));
    this.audio.muted = Voice.deafened || !!v.localMutes[cid];
  }

  close() {
    this.closed = true;
    Speak.detach(this.id);
    try { this.pc.close(); } catch { /* ignore */ }
    this.audio.srcObject = null;
    this.remoteScreen = null;
  }
}

// ============================================================
//  Определение «кто говорит» (зелёная обводка)
// ============================================================
const Speak = {
  ctx: null,
  nodes: new Map(),
  timer: null,
  state: new Map(),

  attach(sid, stream) {
    this.detach(sid);
    if (!stream || !stream.getAudioTracks().length) return;
    try {
      this.ctx = this.ctx || new AudioContext();
      if (this.ctx.state === 'suspended') this.ctx.resume();
      const src = this.ctx.createMediaStreamSource(stream);
      const an = this.ctx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      this.nodes.set(sid, { src, an, buf: new Uint8Array(an.fftSize), lastLoud: 0 });
      if (!this.timer) this.timer = setInterval(() => this.tick(), 100);
    } catch (e) { console.warn('analyser', e); }
  },

  detach(sid) {
    const n = this.nodes.get(sid);
    if (n) { try { n.src.disconnect(); } catch { /* ignore */ } this.nodes.delete(sid); }
    this.set(sid, false);
    if (!this.nodes.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      if (this.ctx && this.ctx.state === 'running') this.ctx.suspend().catch(() => {}); // не держим звуковой движок впустую
    }
  },

  level(sid) {
    const n = this.nodes.get(sid);
    if (!n) return 0;
    n.an.getByteTimeDomainData(n.buf);
    let sum = 0;
    for (let i = 0; i < n.buf.length; i++) { const x = (n.buf[i] - 128) / 128; sum += x * x; }
    return Math.sqrt(sum / n.buf.length);
  },

  tick() {
    const now = Date.now();
    for (const [sid, n] of this.nodes) {
      const isMe = sid === App.me?.id;
      const member = Voice.member(sid);
      const silenced = isMe ? Voice.muted : (member?.muted || App.settings.voice.localMutes[member?.clientId]);
      if (!silenced && this.level(sid) > 0.03) n.lastLoud = now;
      this.set(sid, !silenced && now - n.lastLoud < 300);
    }
  },

  set(sid, on) {
    if ((this.state.get(sid) || false) === on) return;
    this.state.set(sid, on);
    $$(`[data-sid="${CSS.escape(sid)}"]`).forEach(el => el.classList.toggle('speaking', on));
  },

  reapply() {
    for (const [sid, on] of this.state) if (on) $$(`[data-sid="${CSS.escape(sid)}"]`).forEach(el => el.classList.add('speaking'));
  },
};

// ============================================================
//  Просмотр трансляции: сцена, полный экран, мини-окно, «поверх окон»
// ============================================================
// Обычная стрелка — если не удалось взять картинку курсора у ведущего
const DEFAULT_CURSOR = {
  png: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="30" viewBox="0 0 20 30"><path d="M1 1v23l6-6 4 9 3.5-1.5-4-8.5H19z" fill="#fff" stroke="#000" stroke-width="1.5" stroke-linejoin="round"/></svg>'),
  w: 20, hx: 1, hy: 1,
};

const Viewer = {
  el: null,
  video: null,
  peerId: null,
  stream: null,
  statsTimer: null,
  lastFrames: 0,
  waitTimer: null,

  build() {
    if (this.el) return;
    this.el = h(`<div id="viewer">
      <video autoplay playsinline></video>
      <img class="v-cursor hidden" alt="">
      <div class="v-wait"><span class="spinner big"></span><span>${t('Подключение к трансляции…')}</span></div>
      <div class="v-top">
        <div class="v-title"><span class="live-badge">${t('В эфире')}</span><span class="v-name"></span></div>
        <span class="v-stats"></span>
      </div>
      <div class="v-bottom">
        <label class="v-vol" title="${t('Громкость трансляции')}">${icon('speaker', 18)}<input type="range" min="0" max="100" value="100"></label>
        <button class="v-btn" data-a="mini" title="${t('Свернуть в мини-окно')}">${icon('minimize', 18)}</button>
        <button class="v-btn" data-a="pip" title="${t('Поверх всех окон')}">${icon('pip', 18)}</button>
        <button class="v-btn" data-a="full" title="${t('Во весь экран (F, двойной щелчок)')}">${icon('maximize', 18)}</button>
        <button class="v-btn close" data-a="close" title="${t('Прекратить просмотр')}">${icon('x', 18)}</button>
      </div>
    </div>`);
    this.video = this.el.querySelector('video');
    this.cursorEl = this.el.querySelector('.v-cursor');
    if (!document.pictureInPictureEnabled) this.el.querySelector('[data-a="pip"]').remove();
    this.video.addEventListener('dblclick', () => this.toggleFullscreen());
    this.el.querySelector('.v-vol input').oninput = e => { this.video.volume = e.target.value / 100; };
    this.el.querySelector('.v-bottom').onclick = e => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'full') this.toggleFullscreen();
      if (a === 'pip') this.togglePip();
      if (a === 'mini') this.toggleMini();
      if (a === 'close') this.close();
    };
    this.video.addEventListener('click', () => { if (this.mode === 'mini') this.expand(); });
    if (!this.fsBound) {
      this.fsBound = true;
      document.addEventListener('fullscreenchange', () => {
        if (!this.el) return;
        const b = this.el.querySelector('[data-a="full"]');
        const fs = document.fullscreenElement === this.el;
        b.innerHTML = icon(fs ? 'minimize' : 'maximize', 18);
        b.title = fs ? t('Выйти из полноэкранного режима (Esc)') : t('Во весь экран (F, двойной щелчок)');
      });
      this.makeDraggable();
    }
    this.video.addEventListener('leavepictureinpicture', () => this.place());
  },

  makeDraggable() {
    const mp = $('#mini-player');
    const handle = $('#mp-drag');
    handle.style.touchAction = 'none';
    handle.addEventListener('pointerdown', e => {
      e.preventDefault();
      const r = mp.getBoundingClientRect();
      const dx = e.clientX - r.left, dy = e.clientY - r.top;
      const top0 = App.api.mobile ? 0 : 30;
      handle.setPointerCapture(e.pointerId);
      const move = ev => {
        mp.style.left = Math.max(0, Math.min(innerWidth - r.width, ev.clientX - dx)) + 'px';
        mp.style.top = Math.max(top0, Math.min(innerHeight - r.height, ev.clientY - dy)) + 'px';
        mp.style.right = 'auto';
        mp.style.bottom = 'auto';
      };
      const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up); };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
    handle.addEventListener('dblclick', () => this.expand());
  },

  open(peerId) {
    this.build();
    if (this.peerId && this.peerId !== peerId) this.close({ silent: true });
    this.peerId = peerId;
    this.forceMini = false;
    this.resetCursor();
    const m = Voice.member(peerId);
    const p = App.profileOf(m?.clientId, m);
    this.el.querySelector('.v-name').textContent = p.username;
    this.el.querySelector('.v-wait').classList.remove('hidden');
    this.video.muted = Voice.deafened;
    Voice.applySink(this.video);
    clearTimeout(this.waitTimer);
    this.waitTimer = setTimeout(() => {
      if (this.peerId === peerId && !this.stream) {
        toast(t('Не удалось подключиться к трансляции. Попробуйте ещё раз.'), { type: 'err' });
        this.close({ silent: true });
      }
    }, 15000);
    const peer = Voice.peers.get(peerId);
    if (peer && peer.remoteScreen && peer.remoteScreen.getVideoTracks().length) this.setStream(peer.remoteScreen);
    this.place();
    Voice.renderVoiceView();
  },

  setStream(stream) {
    this.stream = stream;
    clearTimeout(this.waitTimer);
    this.video.srcObject = stream;
    this.video.play().catch(() => {});
    this.el.querySelector('.v-wait').classList.add('hidden');
    this.el.querySelector('.v-vol').classList.toggle('hidden', !stream.getAudioTracks().length);
    clearInterval(this.statsTimer);
    this.lastFrames = 0;
    this.statsTimer = setInterval(() => this.updateStats(), 1000);
  },

  updateStats() {
    const v = this.video;
    if (!v.videoWidth) return;
    this.measureDelay();
    const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().totalVideoFrames : 0;
    const fps = this.lastFrames ? q - this.lastFrames : 0;
    this.lastFrames = q;
    this.el.querySelector('.v-stats').textContent = `${v.videoWidth}×${v.videoHeight}${fps ? ` · ${fps} ${t('к/с')}` : ''}`;
  },

  get mode() {
    if (!this.peerId) return null;
    const onStage = !this.forceMini && UI.view === 'voice' && App.currentChannel === Voice.channel;
    return onStage ? 'stage' : 'mini';
  },

  /** Куда поставить окно просмотра: на «сцену» голосового канала или в мини-окно */
  place() {
    const stage = $('#stage');
    const mp = $('#mini-player');
    const vv = $('#voice-view');
    if (!this.peerId) {
      stage.classList.add('hidden');
      mp.classList.add('hidden');
      vv.classList.remove('has-stage');
      return;
    }
    if (document.pictureInPictureElement === this.video) return; // не трогаем во время «поверх окон»
    const mode = this.mode;
    const target = mode === 'stage' ? stage : mp;
    if (this.el.parentElement !== target) {
      target.appendChild(this.el);
      this.video.play().catch(() => {});
    }
    this.el.classList.toggle('mini', mode === 'mini');
    stage.classList.toggle('hidden', mode !== 'stage');
    vv.classList.toggle('has-stage', mode === 'stage');
    mp.classList.toggle('hidden', mode !== 'mini');
    const b = this.el.querySelector('[data-a="mini"]');
    b.innerHTML = icon(mode === 'mini' ? 'maximize' : 'minimize', 18);
    b.title = mode === 'mini' ? t('Развернуть в окне канала') : t('Свернуть в мини-окно');
  },

  toggleMini() {
    if (this.mode === 'mini') this.expand();
    else { this.forceMini = true; this.place(); }
  },

  expand() {
    this.forceMini = false;
    if (Voice.channel && (UI.view !== 'voice' || App.currentChannel !== Voice.channel)) UI.selectChannel(Voice.channel);
    else this.place();
  },

  toggleFullscreen() {
    if (!this.el) return;
    if (this.pseudoFs) { this.setPseudoFs(false); return; }
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
    // в Android WebView полноэкранный режим элемента может быть недоступен — растягиваем окно сами
    if (this.el.requestFullscreen) this.el.requestFullscreen().catch(() => this.setPseudoFs(true));
    else this.setPseudoFs(true);
  },

  setPseudoFs(on) {
    this.pseudoFs = on;
    this.el.classList.toggle('pseudo-fs', on);
    const b = this.el.querySelector('[data-a="full"]');
    b.innerHTML = icon(on ? 'minimize' : 'maximize', 18);
  },

  async togglePip() {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await this.video.requestPictureInPicture();
    } catch { toast(t('Режим «поверх окон» недоступен'), { type: 'err' }); }
  },

  // ---------- курсор поверх трансляции окна ----------
  // Ведущий присылает, где курсор в окне (доли ширины и высоты) и как он выглядит. Видео приходит
  // с задержкой (сжатие, сеть, буфер), поэтому курсор показываем с той же задержкой — иначе он
  // убегал бы вперёд картинки.
  cursorQ: [],
  cursorDelay: 80,
  cursorRaf: 0,
  cursorAt: 0,

  onCursor({ from, pos, shape }) {
    if (!this.el || from !== this.peerId) return;
    if (shape) {
      this.cursorShape = shape;
      this.cursorEl.src = shape.png || DEFAULT_CURSOR.png;
      this.cursorEl.dataset.w = shape.png ? shape.w : DEFAULT_CURSOR.w;
      this.cursorEl.dataset.hx = shape.png ? shape.hx : DEFAULT_CURSOR.hx;
      this.cursorEl.dataset.hy = shape.png ? shape.hy : DEFAULT_CURSOR.hy;
    }
    if (pos) {
      if (!this.cursorShape) this.onCursor({ from, shape: { png: null } }); // вид ещё не пришёл — пока обычная стрелка
      const now = performance.now();
      this.cursorAt = now;
      this.cursorQ.push({ at: now, ...pos });
      if (this.cursorQ.length > 240) this.cursorQ.splice(0, this.cursorQ.length - 240);
      if (!this.cursorRaf) this.cursorRaf = requestAnimationFrame(() => this.drawCursor());
    }
  },

  /** Задержка видео у зрителя: буфер + расшифровка кадра + примерно сжатие и показ у ведущего */
  async measureDelay() {
    const tr = this.stream && this.stream.getVideoTracks()[0];
    const peer = Voice.peers.get(this.peerId);
    if (!tr || !peer || !this.cursorQ.length) return;
    try {
      const report = await peer.pc.getStats(tr);
      for (const r of report.values()) {
        if (r.type !== 'inbound-rtp' || r.kind !== 'video') continue;
        const prev = this.delayPrev;
        this.delayPrev = r;
        if (!prev) continue;
        const em = r.jitterBufferEmittedCount - prev.jitterBufferEmittedCount;
        const fd = r.framesDecoded - prev.framesDecoded;
        if (em <= 0 || fd <= 0) continue;
        const jb = (r.jitterBufferDelay - prev.jitterBufferDelay) / em;
        const dec = (r.totalDecodeTime - prev.totalDecodeTime) / fd;
        const ms = (jb + dec) * 1000 + 40;
        if (Number.isFinite(ms)) this.cursorDelay = Math.round(Math.max(20, Math.min(600, this.cursorDelay * 0.5 + ms * 0.5)));
      }
    } catch { /* ignore */ }
  },

  drawCursor() {
    this.cursorRaf = 0;
    const el = this.cursorEl;
    if (!el || !this.peerId) return;
    const now = performance.now();
    const due = now - this.cursorDelay;
    const q = this.cursorQ;
    let i = -1;
    for (let k = q.length - 1; k >= 0; k--) if (q[k].at <= due) { i = k; break; }
    if (i > 0) q.splice(0, i); // более старые уже не понадобятся
    const p = i >= 0 ? q[0] : null;
    const v = this.video;
    // Ведущий повторяет положение раз в секунду; давно ничего нет — курсор не показываем
    const stale = now - this.cursorAt > 2500;
    if (!p || !p.v || stale || !v.videoWidth || this.mode === null) el.classList.add('hidden');
    else {
      const box = v.getBoundingClientRect();
      const host = this.el.getBoundingClientRect();
      const k = Math.min(box.width / v.videoWidth, box.height / v.videoHeight);
      const dw = v.videoWidth * k, dh = v.videoHeight * k;
      const ox = box.left - host.left + (box.width - dw) / 2;
      const oy = box.top - host.top + (box.height - dh) / 2;
      // размер курсора — как у ведущего относительно окна, но не мельче половины и не крупнее двойного
      const scale = Math.max(0.5, Math.min(2, p.w ? dw / p.w : 1));
      const x = ox + p.x * dw - Number(el.dataset.hx || 0) * scale;
      const y = oy + p.y * dh - Number(el.dataset.hy || 0) * scale;
      el.style.width = `${Number(el.dataset.w || 32) * scale}px`;
      el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
      el.classList.remove('hidden');
    }
    // пока есть что показывать или убирать — рисуем каждый кадр
    if (q.length > 1 || (p && p.v && !stale)) this.cursorRaf = requestAnimationFrame(() => this.drawCursor());
  },

  resetCursor() {
    cancelAnimationFrame(this.cursorRaf);
    this.cursorRaf = 0;
    this.cursorQ = [];
    this.cursorShape = null;
    this.delayPrev = null;
    if (this.cursorEl) { this.cursorEl.classList.add('hidden'); this.cursorEl.removeAttribute('src'); delete this.cursorEl.dataset.w; }
  },

  close({ silent = false, notify = null } = {}) {
    if (!this.peerId) return;
    const pid = this.peerId;
    this.peerId = null;
    this.stream = null;
    clearTimeout(this.waitTimer);
    clearInterval(this.statsTimer);
    if (document.fullscreenElement === this.el) document.exitFullscreen().catch(() => {});
    if (this.pseudoFs) this.setPseudoFs(false);
    if (document.pictureInPictureElement === this.video) document.exitPictureInPicture().catch(() => {});
    this.video.srcObject = null;
    this.resetCursor();
    this.el.remove();
    if (!silent) Voice.signal(pid, { type: 'unwatch' });
    const peer = Voice.peers.get(pid);
    if (peer) peer.remoteScreen = null;
    this.place();
    Voice.renderVoiceView();
    if (notify) toast(notify);
  },
};

// ============================================================
//  Голосовой канал
// ============================================================
const Voice = {
  channel: null,
  localStream: null,
  muted: false,
  deafened: false,
  mutedBeforeDeafen: false,
  peers: new Map(),
  screen: null,           // { stream, quality, audio, viewers:Set }
  rejoin: null,
  tiles: new Map(),

  member(sid) {
    if (!this.channel) return null;
    const ch = App.channel(this.channel);
    return ch?.members?.find(m => m.socketId === sid) || this.peers.get(sid)?.member || null;
  },

  signal(to, data) { Net.emit('signal', { to, data }); },

  // ---------- вход / выход ----------
  async getMic() {
    const v = App.settings.voice;
    return navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: v.inputId && v.inputId !== 'default' ? { ideal: v.inputId } : undefined,
        echoCancellation: v.echoCancellation,
        noiseSuppression: v.noiseSuppression,
        autoGainControl: v.autoGainControl,
        channelCount: 1,
      },
      video: false,
    });
  },

  async join(chId) {
    if (this.channel === chId) return;
    if (this.channel) this.leave({ silent: true });
    try {
      this.localStream = await this.getMic();
    } catch {
      this.localStream = null;
      toast(t('Микрофон недоступен — вы в канале только слушаете. Проверьте настройки «Голос и видео».'), { type: 'err', timeout: 6000 });
    }
    this.applyMuteToTrack();
    const res = await Net.request('voice-join', { channel: chId, muted: this.muted || !this.localStream, deafened: this.deafened });
    if (!res || !res.ok) {
      this.stopMic();
      toast(t('Не удалось войти в голосовой канал'), { type: 'err' });
      return;
    }
    this.channel = chId;
    this.rejoin = null;
    if (App.api.voice) { App.api.voice.active(true); this.speakerOn = true; }
    for (const m of res.peers) this.ensurePeer(m, true);
    if (this.localStream) Speak.attach(App.me.id, this.localStream);
    Sounds.play('join');
    UI.renderSidebar();
    UI.renderVoicePanel();
    this.renderVoiceView();
  },

  leave({ silent = false, local = false } = {}) {
    if (!this.channel) return;
    if (!local) Net.emit('voice-leave');
    if (this.screen) this.stopShare({ local: true });
    Viewer.close({ silent: true });
    for (const p of this.peers.values()) p.close();
    this.peers.clear();
    this.stopMic();
    Speak.detach(App.me?.id);
    this.channel = null;
    if (App.api.voice) App.api.voice.active(false);
    if (!silent) Sounds.play('leave');
    UI.renderSidebar();
    UI.renderVoicePanel();
    this.renderVoiceView();
  },

  stopMic() {
    if (this.localStream) this.localStream.getTracks().forEach(tr => tr.stop());
    this.localStream = null;
  },

  onDisconnected() {
    if (!this.channel) return;
    this.rejoin = this.channel;
    this.leave({ silent: true, local: true });
  },

  onReconnected() {
    if (this.rejoin && App.channel(this.rejoin)) {
      const ch = this.rejoin;
      this.rejoin = null;
      this.join(ch);
    }
  },

  ensurePeer(member, initiator = false) {
    let p = this.peers.get(member.socketId);
    if (p) { p.member = member; return p; }
    if (!member.socketId || member.socketId === App.me.id) return null;
    p = new Peer(member, initiator);
    this.peers.set(member.socketId, p);
    return p;
  },

  // ---------- события сервера ----------
  onUserJoined({ channel, member }) {
    if (channel !== this.channel) return;
    this.ensurePeer(member);
    Sounds.play('join');
  },

  onUserLeft({ socketId, channel }) {
    if (channel !== this.channel) return;
    if (Viewer.peerId === socketId) Viewer.close({ silent: true, notify: t('Трансляция завершена') });
    const p = this.peers.get(socketId);
    if (p) { p.close(); this.peers.delete(socketId); }
    if (this.screen) this.screen.viewers.delete(socketId);
    Sounds.play('leave');
  },

  onSignal({ from, data }) {
    if (!this.channel || !data) return;
    if (data.type === 'watch') {
      const p = this.peers.get(from) || this.ensurePeer(this.member(from) || { socketId: from });
      if (!p) return;
      if (this.screen) {
        this.screen.viewers.add(from);
        p.addScreen();
        const c = this.screen.cursor;
        if (c && c.shape) Net.emit('stream-cursor', { to: [from], shape: c.shape, pos: c.pos || undefined });
        this.renderVoiceView();
      }
      return;
    }
    if (data.type === 'unwatch') {
      const p = this.peers.get(from);
      if (p) p.removeScreen();
      if (this.screen) { this.screen.viewers.delete(from); this.renderVoiceView(); }
      return;
    }
    let p = this.peers.get(from);
    if (!p) {
      const m = this.member(from);
      if (!m) return;
      p = this.ensurePeer(m);
    }
    p && p.handle(data);
  },

  onStreamStarted({ socketId }) {
    const m = this.member(socketId);
    if (!m) return;
    const p = this.peers.get(socketId);
    if (p) p.member = m;
    const name = App.profileOf(m.clientId, m).username;
    Sounds.play('stream');
    if (!(UI.view === 'voice' && App.currentChannel === this.channel)) {
      toast(t('{name} начинает трансляцию', { name }), { action: { label: t('Смотреть'), onClick: () => { UI.selectChannel(this.channel); this.watch(socketId); } }, timeout: 7000 });
    }
  },

  onStreamStopped({ socketId }) {
    if (Viewer.peerId === socketId) Viewer.close({ silent: true, notify: t('Трансляция завершена') });
    const p = this.peers.get(socketId);
    if (p) p.remoteScreen = null;
  },

  onChannels() {
    if (this.channel) {
      const ch = App.channel(this.channel);
      if (!ch) { this.leave({ silent: true, local: true }); return; }
      const mine = ch.members.find(m => m.socketId === App.me.id);
      if (!mine) { this.leave({ silent: true, local: true }); return; }
      for (const m of ch.members) { const p = this.peers.get(m.socketId); if (p) p.member = m; }
      // трансляцию, которую смотрим, завершили
      if (Viewer.peerId) {
        const sm = ch.members.find(m => m.socketId === Viewer.peerId);
        if (!sm || !sm.stream) Viewer.close({ silent: true, notify: t('Трансляция завершена') });
      }
    }
    UI.renderVoicePanel();
    this.renderVoiceView();
  },

  // ---------- микрофон / звук ----------
  applyMuteToTrack() {
    if (!this.localStream) return;
    this.localStream.getAudioTracks().forEach(tr => { tr.enabled = !this.muted && !this.deafened; });
  },

  sendState() {
    Net.emit('voice-state', { muted: this.muted || this.deafened || !this.localStream, deafened: this.deafened });
  },

  toggleMute() {
    if (this.deafened) { this.toggleDeafen(); if (!this.muted) return; }
    this.muted = !this.muted;
    this.applyMuteToTrack();
    this.sendState();
    Sounds.play(this.muted ? 'mute' : 'unmute');
    UI.renderUserPanel();
    this.renderVoiceView();
  },

  toggleDeafen() {
    this.deafened = !this.deafened;
    if (this.deafened) { this.mutedBeforeDeafen = this.muted; }
    else { this.muted = this.mutedBeforeDeafen; }
    for (const p of this.peers.values()) p.applyVolume();
    if (Viewer.video) Viewer.video.muted = this.deafened;
    this.applyMuteToTrack();
    this.sendState();
    Sounds.play(this.deafened ? 'mute' : 'unmute');
    UI.renderUserPanel();
    this.renderVoiceView();
  },

  applySink(el) {
    const id = App.settings.voice.outputId;
    if (el && el.setSinkId && id) el.setSinkId(id === 'default' ? '' : id).catch(() => {});
  },

  applyOutput() {
    for (const p of this.peers.values()) this.applySink(p.audio);
    if (Viewer.video) this.applySink(Viewer.video);
  },

  async applyInput() {
    if (!this.channel) return;
    let stream;
    try { stream = await this.getMic(); } catch { toast(t('Не удалось открыть микрофон'), { type: 'err' }); return; }
    const track = stream.getAudioTracks()[0];
    for (const p of this.peers.values()) p.replaceMic(track, stream);
    this.stopMic();
    this.localStream = stream;
    this.applyMuteToTrack();
    Speak.attach(App.me.id, stream);
    this.sendState();
  },

  applyVolumes() { for (const p of this.peers.values()) p.applyVolume(); },

  // ---------- демонстрация экрана ----------
  async applyEncoding(sender, q) {
    try {
      const p = sender.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = q.bitrate;
      p.encodings[0].maxFramerate = q.fps;
      p.degradationPreference = q.keep === 'framerate' ? 'maintain-framerate' : 'maintain-resolution';
      await sender.setParameters(p);
    } catch {
      try {
        const p = sender.getParameters();
        if (p.encodings && p.encodings[0]) { p.encodings[0].maxBitrate = q.bitrate; await sender.setParameters(p); }
      } catch { /* ignore */ }
    }
  },

  canShare() {
    return !App.api.mobile && !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  },

  async toggleShare() {
    if (this.screen) this.stopShare();
    else this.openPicker();
  },

  async openPicker() {
    if (!this.channel) return;
    const v = App.settings.voice;
    let quality = QUALITY[v.quality] ? v.quality : '1080p30';
    let shareAudio = !!v.shareAudio;
    let shareCursor = v.shareCursor !== false;

    if (App.api.browser) return this.startShare({ id: null, quality, audio: shareAudio });

    let screens = [], windows = [];
    const load = async () => {
      const sources = await App.api.screen.sources();
      screens = sources.filter(s => s.isScreen);
      windows = sources.filter(s => !s.isScreen);
    };
    await load();
    let tab = 'screens';
    let selected = screens[0]?.id || windows[0]?.id || null;

    const body = h(`<div style="display:flex;flex-direction:column;gap:16px">
      <div class="src-head"><div class="tabs"><button data-t="screens"></button><button data-t="windows"></button></div>
        <button class="icon-btn" id="q-refresh" title="${t('Обновить список')}">${icon('refresh', 18)}</button></div>
      <div class="src-grid"></div>
      <div class="field"><label>${t('Качество трансляции')}</label><div class="seg" id="q-seg"></div>
        <span class="hint" id="q-hint"></span></div>
      ${App.info.systemAudio ? `<label class="check"><input type="checkbox" id="q-audio"><span class="check-text"><b>${t('Транслировать звук компьютера')}</b><span>${App.info.ownAudioExclusion
        ? t('Звук игры или видео — в стерео. Голоса друзей из LocalCord в трансляцию не попадают.')
        : t('Звук игры или видео. Голоса друзей из LocalCord программа вычитает из трансляции, поэтому звук будет моно: Windows 10 не умеет отдавать звук без голосов, это умеет только Windows 11.')}</span></span></label>` : ''}
      ${App.info.shareCursor ? `<label class="check hidden" id="q-cursor-row"><input type="checkbox" id="q-cursor"><span class="check-text"><b>${t('Показывать курсор зрителям')}</b><span>${t('В играх Windows часто не передаёт курсор при показе окна — LocalCord дорисует его у зрителей. Если у зрителей курсор двоится, выключите.')}</span></span></label>` : ''}
    </div>`);
    const grid = body.querySelector('.src-grid');
    const renderGrid = () => {
      $$('.tabs button', body).forEach(b => {
        b.classList.toggle('on', b.dataset.t === tab);
        b.textContent = b.dataset.t === 'screens' ? t('Экраны ({n})', { n: screens.length }) : t('Окна приложений ({n})', { n: windows.length });
      });
      const cursorRow = body.querySelector('#q-cursor-row');
      if (cursorRow) cursorRow.classList.toggle('hidden', !String(selected || '').startsWith('window:'));
      const list = tab === 'screens' ? screens : windows;
      const top = grid.scrollTop; // выбор и обновление не должны сбрасывать прокрутку
      grid.innerHTML = list.length ? '' : `<div class="empty-note" style="grid-column:1/-1">${t('Нет доступных источников')}</div>`;
      for (const s of list) {
        const el = h(`<button class="src ${s.id === selected ? 'on' : ''}"><div class="src-th"></div><div class="src-name">${s.icon ? `<img src="${esc(s.icon)}">` : icon(s.isScreen ? 'screen' : 'popout', 16)}<span></span></div></button>`);
        const th = el.querySelector('.src-th');
        if (s.thumbnail) th.style.backgroundImage = `url("${s.thumbnail}")`;
        else if (!s.isScreen) th.textContent = s.minimized ? t('Свёрнуто — развернётся при запуске') : t('Нет предпросмотра');
        el.querySelector('.src-name span').textContent = s.isScreen ? (screens.length > 1 ? s.name : t('Весь экран')) : s.name;
        el.title = s.name; // длинный заголовок обрезан — целиком он виден в подсказке
        el.onclick = () => { selected = s.id; renderGrid(); };
        el.ondblclick = () => { selected = s.id; go(); };
        grid.appendChild(el);
      }
      grid.scrollTop = top;
    };
    body.querySelector('.tabs').onclick = e => { const b = e.target.closest('[data-t]'); if (b) { tab = b.dataset.t; grid.scrollTop = 0; renderGrid(); } };
    const seg = body.querySelector('#q-seg');
    const renderSeg = () => {
      seg.innerHTML = Object.entries(QUALITY).map(([k, q]) => `<button data-q="${k}" class="${k === quality ? 'on' : ''}">${q.label} <span style="font-weight:400;opacity:.75">${t(q.sub)}</span></button>`).join('');
      body.querySelector('#q-hint').textContent = QUALITY[quality].heavy
        ? t('1440p и 4K — тяжёлые режимы: нужна видеокарта с аппаратным кодированием и быстрая сеть. Если картинка у зрителей мутная или дёргается — выберите 1080p: он выглядит лучше, чем 4K, который не успевает сжиматься.')
        : t('Для игр — 60 к/с, для текста и кода — 1080p 30 к/с. Чем выше качество, тем больше нагрузка на сеть и процессор.');
    };
    seg.onclick = e => { const b = e.target.closest('[data-q]'); if (b) { quality = b.dataset.q; renderSeg(); } };
    const audioBox = body.querySelector('#q-audio');
    if (audioBox) { audioBox.checked = shareAudio; audioBox.onchange = () => { shareAudio = audioBox.checked; }; }
    const cursorBox = body.querySelector('#q-cursor');
    if (cursorBox) { cursorBox.checked = shareCursor; cursorBox.onchange = () => { shareCursor = cursorBox.checked; }; }
    renderGrid();
    renderSeg();

    // Список обновляется кнопкой и сам — когда пользователь вернулся в LocalCord (например, запустив игру)
    const refreshBtn = body.querySelector('#q-refresh');
    const refresh = async () => {
      if (refreshBtn.disabled) return;
      refreshBtn.disabled = true;
      try { await load(); } catch { /* останется прежний список */ }
      refreshBtn.disabled = false;
      if (![...screens, ...windows].some(s => s.id === selected)) selected = screens[0]?.id || windows[0]?.id || null;
      renderGrid();
    };
    refreshBtn.onclick = refresh;
    const onFocus = () => { if (body.isConnected) refresh(); else window.removeEventListener('focus', onFocus); };
    window.addEventListener('focus', onFocus);

    let m;
    const go = () => {
      if (!selected) return;
      m && m.close();
      App.saveSettings({ voice: { quality, shareAudio, shareCursor } });
      const name = [...screens, ...windows].find(s => s.id === selected)?.name;
      this.startShare({ id: selected, name, quality, audio: shareAudio, cursor: shareCursor });
    };
    m = modal({
      title: t('Демонстрация экрана'),
      body,
      wide: true,
      buttons: [
        { label: t('Отмена'), kind: 'ghost' },
        { label: t('Начать трансляцию'), kind: 'primary', onClick: () => { go(); return false; } },
      ],
    });
  },

  /** Умеет ли видеокарта сжимать H.264 такого размера (иначе H.264 пришлось бы считать процессору — это хуже VP8) */
  async hwH264(w, hh, q) {
    if (window.LC_FORCE_H264) return true;
    if (App.settings.voice.hwEncode === false) return false;
    try {
      const info = await navigator.mediaCapabilities.encodingInfo({
        type: 'webrtc',
        video: { contentType: 'video/H264', width: w, height: hh, bitrate: q.bitrate, framerate: q.fps },
      });
      return !!(info.supported && info.powerEfficient);
    } catch { return false; }
  },

  /**
   * Как убрать из звука трансляции голоса друзей (их LocalCord сам играет в колонки, и захват звука
   * компьютера их подхватывает — зрители слышат себя с эхом):
   *  'exclude' — Windows 11: система не отдаёт в захват звук самого LocalCord. Стерео, без обработки.
   *  'cancel'  — Windows 10 и всё остальное: эхоподавитель Chromium вычитает то, что играет LocalCord.
   *              Голоса пропадают, звук игры остаётся, но становится моно (проверено замером: −30…−40 дБ голоса).
   */
  shareAudioConstraints(mode) {
    if (mode === 'exclude') return { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true };
    if (mode === 'cancel') return { echoCancellation: true, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true };
    if (mode === 'raw') return { echoCancellation: false, noiseSuppression: false, autoGainControl: false }; // только для проверок
    return false;
  },

  /** Сработало ли исключение собственного звука (Chromium честно сообщает это в настройках трека) */
  ownAudioExcluded(track) {
    const st = (track && track.getSettings && track.getSettings()) || {};
    return st.restrictOwnAudio === true || st.deviceId === 'loopbackWithoutChrome';
  },

  async startShare({ id, name, quality, audio, cursor = true }) {
    const q = QUALITY[quality] || QUALITY['1080p30'];
    const capture = async mode => {
      if (id) await App.api.screen.select({ id, name, audio: mode !== 'none' });
      return navigator.mediaDevices.getDisplayMedia({
        video: { width: { max: q.w }, height: { max: q.h }, frameRate: { ideal: q.fps, max: q.fps } },
        audio: this.shareAudioConstraints(mode),
      });
    };
    let mode = !audio ? 'none' : (window.LC_SHARE_AUDIO_MODE || (App.info.ownAudioExclusion ? 'exclude' : 'cancel'));
    let stream;
    try {
      stream = await capture(mode);
      if (mode === 'exclude') {
        // Windows 11 должна была исключить звук LocalCord. Не вышло (или захват звука сразу оборвался) —
        // перезапускаем с эхоподавителем, чтобы голоса друзей всё равно не попали в трансляцию.
        const at0 = stream.getAudioTracks()[0];
        if (at0) await new Promise(r => setTimeout(r, 400));
        if (at0 && (!this.ownAudioExcluded(at0) || at0.readyState === 'ended')) {
          dbg('own audio not excluded', JSON.stringify(at0.getSettings()));
          stream.getTracks().forEach(tr => tr.stop());
          mode = 'cancel';
          stream = await capture(mode);
        }
      }
    } catch (e) {
      // Источник уже выбран в нашем окне, так что отказ — это не отмена: окно закрылось или не развернулось
      if (id && e && (e.name === 'NotAllowedError' || e.name === 'AbortError')) toast(t('Не удалось показать это окно. Разверните его и попробуйте ещё раз.'), { type: 'err' });
      else if (e && e.name !== 'NotAllowedError') toast(t('Не удалось начать трансляцию: {error}', { error: e.message || e }), { type: 'err' });
      return;
    }
    if (!this.channel) { stream.getTracks().forEach(tr => tr.stop()); return; }
    const vt = stream.getVideoTracks()[0];
    const at = stream.getAudioTracks()[0];
    if (!at) mode = 'none';
    let size = { w: q.w, h: q.h };
    if (vt) {
      vt.contentHint = q.keep === 'framerate' ? 'motion' : 'detail';
      vt.addEventListener('ended', () => this.stopShare());
      const st = vt.getSettings ? vt.getSettings() : {};
      if (st.width && st.height) size = { w: st.width, h: st.height };
    }
    if (at) at.contentHint = 'music'; // кодек Opus настраивается на музыку, а не на речь
    const hw = vt ? await this.hwH264(size.w, size.h, q) : false;
    if (!this.channel) { stream.getTracks().forEach(tr => tr.stop()); return; }
    this.screen = {
      stream, quality, audio: !!at, viewers: new Set(),
      codecs: hw ? h264First() : null,
      audioMode: mode,
      stats: null,
    };
    Net.emit('stream-start', { streamId: stream.id, quality, audio: this.screen.audio });
    if (cursor) this.startCursor(id);
    Sounds.play('stream');
    toast(t('Трансляция началась. Друзья увидят её, нажав «Смотреть».'), { type: 'ok' });
    if (q.heavy && !hw && size.h > 1200) {
      toast(t('Видеокарта не берётся сжимать такое видео, поэтому этим займётся процессор. Если у зрителей мутно или рывками — выберите 1080p.'), { timeout: 9000 });
    }
    clearInterval(this.statsTimer);
    this.statsTimer = setInterval(() => this.updateShareStats(), 2000);
    UI.renderVoicePanel();
    this.renderVoiceView();
  },

  /** Что реально уходит зрителям: размер, кадры, кодек и что ограничивает качество */
  async updateShareStats() {
    const s = this.screen;
    if (!s) return;
    let out = null;
    for (const sid of s.viewers) {
      const tx = this.peers.get(sid)?.screenTx.video;
      if (!tx || !tx.sender.track) continue;
      try {
        const report = await tx.sender.getStats();
        for (const r of report.values()) {
          if (r.type !== 'outbound-rtp' || r.kind !== 'video' || !r.frameWidth) continue;
          const codec = report.get(r.codecId);
          out = {
            w: r.frameWidth, h: r.frameHeight, fps: Math.round(r.framesPerSecond || 0),
            codec: codec ? codec.mimeType.replace(/^video\//i, '') : '',
            hw: r.powerEfficientEncoder === true,
            limit: r.qualityLimitationReason || 'none',
          };
        }
      } catch { /* ignore */ }
      if (out) break;
    }
    if (this.screen !== s) return;
    s.stats = out;
    const tile = this.tiles.get(App.me?.id);
    if (tile) this.updateShareBadge(tile);
  },

  updateShareBadge(tile) {
    let el = tile.querySelector('.t-stats');
    const st = this.screen && this.screen.stats;
    if (!st) { if (el) el.remove(); return; }
    if (!el) { el = h('<div class="t-stats"></div>'); tile.appendChild(el); }
    const warn = st.limit === 'cpu' ? t('не хватает мощности компьютера') : st.limit === 'bandwidth' ? t('не хватает скорости сети') : '';
    el.classList.toggle('warn', !!warn);
    el.textContent = `${st.w}×${st.h} · ${st.fps} ${t('к/с')}${st.codec ? ` · ${st.codec}${st.hw ? ` (${t('видеокарта')})` : ''}` : ''}${warn ? ` · ${warn}` : ''}`;
    el.title = warn
      ? t('Качество снижено автоматически. Помогает меньшее разрешение или 30 к/с в настройках трансляции.')
      : t('Столько реально получает зритель');
  },

  /**
   * Курсор для зрителей при показе отдельного окна. Windows рисует курсор в захвате окна не всегда
   * (в играх его часто нет), поэтому положение и вид курсора отправляются зрителям отдельно.
   * Весь экран Windows захватывает вместе с курсором — там это не нужно.
   */
  startCursor(sourceId) {
    const s = this.screen;
    const isWindow = /^window:/.test(sourceId || '') || !!window.LC_FORCE_CURSOR;
    if (!s || !isWindow || !App.api.cursor || !App.info.shareCursor) return;
    const c = { pos: null, shape: null, dirty: false, sent: 0, timer: null, offs: [] };
    s.cursor = c;
    const send = extra => {
      if (this.screen !== s || !s.viewers.size) return;
      Net.emit('stream-cursor', { to: [...s.viewers], ...extra });
    };
    c.offs.push(App.api.cursor.onShape(sh => { c.shape = sh; send({ shape: sh }); }));
    c.offs.push(App.api.cursor.onPos(p => { c.pos = p; c.dirty = true; }));
    c.offs.push(App.api.cursor.onEnd(() => { c.pos = { v: false, x: 0, y: 0, w: 0 }; c.dirty = true; }));
    // положение — не чаще 30 раз в секунду, и раз в секунду повтор (зритель понимает, что курсор ещё здесь)
    c.timer = setInterval(() => {
      const now = Date.now();
      if (!c.pos || !(c.dirty || now - c.sent > 1000)) return;
      c.dirty = false;
      c.sent = now;
      send({ pos: c.pos });
    }, 33);
    App.api.cursor.start(sourceId || 'test');
  },

  stopCursor(s) {
    const c = s && s.cursor;
    if (!c) return;
    s.cursor = null;
    clearInterval(c.timer);
    c.offs.forEach(off => off());
    App.api.cursor.stop();
  },

  stopShare({ local = false } = {}) {
    if (!this.screen) return;
    const s = this.screen;
    this.screen = null;
    clearInterval(this.statsTimer);
    this.stopCursor(s);
    for (const p of this.peers.values()) p.removeScreen(true);
    s.stream.getTracks().forEach(tr => tr.stop());
    if (!local) Net.emit('stream-stop');
    const tile = this.tiles.get(App.me?.id);
    if (tile) { const v = tile.querySelector('video'); if (v) { v.srcObject = null; v.remove(); } this.updateShareBadge(tile); }
    Sounds.play('leave');
    UI.renderVoicePanel();
    this.renderVoiceView();
  },

  watch(sid) {
    if (sid === App.me.id) return;
    if (Viewer.peerId === sid) { Viewer.expand(); return; }
    Viewer.open(sid);
    this.signal(sid, { type: 'watch' });
  },

  // ---------- отрисовка голосового канала ----------
  renderVoiceView() {
    if (UI.view !== 'voice') { Viewer.place(); return; }
    const ch = App.channel(App.currentChannel);
    if (!ch || ch.type !== 'voice') return;
    const joined = this.channel === ch.id;
    const cta = $('#voice-join-cta');
    cta.classList.toggle('hidden', joined);
    $('#voice-bar').classList.toggle('hidden', !joined);

    if (!joined) {
      const ms = ch.members || [];
      const streamer = ms.find(m => m.stream);
      cta.innerHTML = `
        <div class="preview">${ms.slice(0, 6).map(m => avatarHtml(App.profileOf(m.clientId, m), 64)).join('') || `<div class="wl-ic" style="width:80px;height:80px;border-radius:50%;background:var(--bg-input);display:grid;place-items:center">${icon('volume', 40)}</div>`}</div>
        <h2>${esc(ch.name)}</h2>
        <p>${ms.length ? t('Сейчас в канале: {names}', { names: ms.map(m => esc(App.profileOf(m.clientId, m).username)).join(', ') }) : t('Здесь пока никого нет.')}${streamer ? `<br><span class="live-badge">${t('В эфире')}</span> ${t('{name} показывает экран', { name: esc(App.profileOf(streamer.clientId, streamer).username) })}` : ''}</p>
        <button class="btn success big" id="vj-btn">${icon('volume', 20)} ${t('Присоединиться')}</button>`;
      $('#vj-btn').onclick = () => this.join(ch.id);
      for (const tile of this.tiles.values()) tile.remove();
      this.tiles.clear();
      Viewer.place();
      return;
    }

    // плитки участников (с сохранением элементов, чтобы видео не мигало)
    const grid = $('#voice-grid');
    const seen = new Set();
    for (const m of ch.members) {
      seen.add(m.socketId);
      let tile = this.tiles.get(m.socketId);
      if (!tile) {
        tile = h(`<div class="tile" data-sid="${esc(m.socketId)}"><div class="t-av"></div><div class="t-live"></div><div class="t-watch"></div><div class="t-name"></div></div>`);
        tile.addEventListener('contextmenu', e => { e.preventDefault(); UI.memberMenu(e.clientX, e.clientY, this.member(tile.dataset.sid)); });
        tile.addEventListener('dblclick', () => { const mm = this.member(tile.dataset.sid); if (mm?.stream) this.watch(mm.socketId); });
        this.tiles.set(m.socketId, tile);
        grid.appendChild(tile);
      }
      this.updateTile(tile, m);
    }
    for (const [sid, tile] of this.tiles) if (!seen.has(sid)) { tile.remove(); this.tiles.delete(sid); }
    Speak.reapply();

    // нижняя панель
    $('#voice-bar').innerHTML = `
      <button class="vbtn ${this.muted || this.deafened ? 'off' : ''}" data-v="mic" title="${this.muted ? t('Включить микрофон') : t('Выключить микрофон')} (Ctrl+Shift+M)">${icon(this.muted || this.deafened ? 'micOff' : 'mic', 24)}</button>
      <button class="vbtn ${this.deafened ? 'off' : ''}" data-v="deaf" title="${this.deafened ? t('Включить звук') : t('Выключить звук')} (Ctrl+Shift+D)">${icon(this.deafened ? 'headphonesOff' : 'headphones', 24)}</button>
      ${this.canShare() ? `<button class="vbtn ${this.screen ? 'on' : ''}" data-v="share" title="${this.screen ? t('Остановить трансляцию') : t('Показать экран')}">${icon(this.screen ? 'screenOff' : 'screenShare', 24)}</button>` : ''}
      ${App.api.voice ? `<button class="vbtn ${this.speakerOn ? 'on' : ''}" data-v="speaker" title="${this.speakerOn ? t('Звук через динамик') : t('Звук через наушник')}">${icon(this.speakerOn ? 'volume' : 'phone', 24)}</button>` : ''}
      <button class="vbtn leave" data-v="leave" title="${t('Отключиться')}">${icon('phoneOff', 24)}</button>`;
    Viewer.place();
  },

  updateTile(tile, m) {
    const p = App.profileOf(m.clientId, m);
    const isMe = m.socketId === App.me.id;
    const key = `${p.username}|${p.avatar ? p.avatar.length : 0}|${p.color}|${p.frame || ''}`;
    if (tile.dataset.k !== key) {
      tile.dataset.k = key;
      tile.querySelector('.t-av').innerHTML = avatarHtml(p, 80);
    }
    const muted = isMe ? (this.muted || this.deafened || !this.localStream) : m.muted;
    const deaf = isMe ? this.deafened : m.deafened;
    const localMute = !isMe && App.settings.voice.localMutes[m.clientId];
    tile.querySelector('.t-name').innerHTML = `${muted ? `<span class="red">${icon('micOff', 14)}</span>` : ''}${deaf ? `<span class="red">${icon('headphonesOff', 14)}</span>` : ''}${localMute ? `<span class="red">${icon('speakerOff', 14)}</span>` : ''}<span><span ${nameAttr(p)}>${esc(p.username)}</span>${isMe ? ` ${t('(вы)')}` : ''}</span>`;

    const streaming = isMe ? !!this.screen : !!m.stream;
    const watching = Viewer.peerId === m.socketId;
    tile.classList.toggle('watching', watching);
    tile.querySelector('.t-live').innerHTML = streaming ? `<span class="live-badge">${t('В эфире')}</span>` : '';
    const w = tile.querySelector('.t-watch');
    if (streaming && !isMe) {
      w.innerHTML = watching
        ? `<span class="btn" style="pointer-events:none">${icon('eye', 16)} ${t('Вы смотрите')}</span>`
        : `<button class="btn">${icon('eye', 16)} ${t('Смотреть трансляцию')}</button>`;
      w.classList.toggle('always', !watching);
      const b = w.querySelector('button');
      if (b) b.onclick = () => this.watch(m.socketId);
    } else if (streaming && isMe) {
      const n = this.screen.viewers.size;
      w.innerHTML = `<span class="btn" style="pointer-events:none">${icon('eye', 16)} ${t('Смотрят: {n}', { n })}</span>`;
      w.classList.remove('always');
    } else {
      w.innerHTML = '';
    }
    // своя трансляция — превью в плитке
    let v = tile.querySelector('video');
    if (isMe && this.screen) {
      if (!v) {
        v = document.createElement('video');
        v.muted = true; v.autoplay = true; v.playsInline = true;
        tile.insertBefore(v, tile.firstChild);
      }
      if (v.srcObject !== this.screen.stream) { v.srcObject = this.screen.stream; v.play().catch(() => {}); }
    } else if (v) { v.srcObject = null; v.remove(); }
  },

  init() {
    $('#voice-bar').addEventListener('click', e => {
      const a = e.target.closest('[data-v]')?.dataset.v;
      if (a === 'mic') this.toggleMute();
      if (a === 'deaf') this.toggleDeafen();
      if (a === 'share') this.toggleShare();
      if (a === 'speaker') { this.speakerOn = !this.speakerOn; App.api.voice.speaker(this.speakerOn); this.renderVoiceView(); }
      if (a === 'leave') this.leave();
    });
    document.addEventListener('keydown', e => {
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyM') { e.preventDefault(); this.toggleMute(); }
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyD') { e.preventDefault(); this.toggleDeafen(); }
      if (e.code === 'KeyF' && Viewer.peerId && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName || '')) { e.preventDefault(); Viewer.toggleFullscreen(); }
    });
  },
};
