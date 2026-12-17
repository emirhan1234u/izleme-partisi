import express from 'express';
import { createServer } from 'node:http';
import { randomInt, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { Server } from 'socket.io';
import * as hb from './hyperbeam.js';

const PORT = Number(process.env.PORT) || 3000;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 2; // aynı anda açık VM sınırı (kota koruması)
const CREATE_PIN = process.env.CREATE_PIN || ''; // boş değilse oda oluşturmak için gerekir
const EMPTY_GRACE_MS = (Number(process.env.EMPTY_GRACE_SECONDS) || 60) * 1000;
const HOST_GRACE_MS = (Number(process.env.HOST_GRACE_SECONDS) || 45) * 1000; // oda sahibi ayrılınca
const NICK_MAX = 24;
const MSG_MAX = 300;
const HISTORY_MAX = 60;

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
const server = createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 8000 });

/** code → { code, sessionId, embedUrl, adminToken, hostKey, grants, locked, history, users: Map<socketId, user>, … } */
const rooms = new Map();

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // karışan karakterler (0/O, 1/I/L) yok
function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 5; i++) c += ALPHABET[randomInt(ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
}
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const cleanNick = (n) => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, NICK_MAX) || 'Misafir';

// ---------- Kontrol izinleri ----------
// Kontrol edebilir mi (izin): PC'de ve (oda sahibi ya da oda sahibi izin vermiş).
const canControl = (room, u) => !u.mobile && (u.host || room.grants.has(u.clientId));
// Şu an Hyperbeam'de "control" rolü olmalı mı: izin var + oda kilitli değil + Hyperbeam'e bağlı.
const wantsControl = (room, u) => canControl(room, u) && !room.locked && !!u.hbUserId;

const userList = (room) =>
  [...room.users.values()].map((u) => ({
    id: u.id, nick: u.nick, mobile: u.mobile, host: u.host, canControl: canControl(room, u), control: u.controlActive,
    hb: u.hbUserId, // imleç etiketini kişiyle eşleştirmek için
    ms: u.lat ? Math.round(Math.max(u.lat.nat, u.lat.oneWay + (u.jb || 0))) : null, // yaklaşık ekran gecikmesi
  }));
const broadcastUsers = (room) => io.to(room.code).emit('users', userList(room));
const broadcastState = (room) => io.to(room.code).emit('room-state', { locked: room.locked });

// Kullanıcı başına sıraya alınır: art arda kilit/izin değişince istekler karışmasın.
function syncControl(room, u) {
  u.queue = (u.queue || Promise.resolve()).then(async () => {
    if (room.closing || !room.users.has(u.id)) return;
    const want = wantsControl(room, u);
    if (want === u.controlActive) return;
    try {
      if (want) await hb.grantControl(room.embedUrl, room.adminToken, u.hbUserId);
      else await hb.revokeControl(room.embedUrl, room.adminToken, u.hbUserId);
      u.controlActive = want;
    } catch (e) {
      console.error(`[oda ${room.code}] kontrol ${want ? 'verilemedi' : 'alınamadı'}:`, e.message);
      io.to(u.id).emit('control-error');
    }
    broadcastUsers(room);
  });
  return u.queue;
}
// ---------- Yayın senkronu ----------
// Her istemci doğal gecikmesini (ağ tek yön + tamponun ihtiyaç duyduğu en az süre) bildirir.
// Senkron grubundakiler (izleyiciler; kilitliyken herkes) en yavaşın gecikmesine eşitlenir:
// hızlı olanlara WebRTC jitterBufferTarget ile ek tampon verilir.
const SYNC_MAX_MS = 3000; // birinin bağlantısı çok kötüyse herkesi en fazla bu kadar beklet
const VIEWER_FLOOR_MS = 120; // izleyicide küçük bir pürüzsüzlük payı
function syncRoom(room) {
  const now = Date.now();
  const fresh = [...room.users.values()].filter((u) => u.lat && now - u.lat.at < 8000);
  const inGroup = (u) => room.locked || !u.controlActive;
  const group = fresh.filter(inGroup);
  if (group.length === 0) return;
  const target = Math.min(SYNC_MAX_MS, Math.max(...group.map((u) => u.lat.nat), VIEWER_FLOOR_MS));
  room.syncTarget = target;
  for (const u of fresh) {
    const jb = inGroup(u) ? Math.max(0, Math.round(target - u.lat.oneWay)) : 0;
    if (u.jb === undefined || Math.abs(u.jb - jb) > 25) {
      u.jb = jb;
      io.to(u.id).emit('sync', { jb, target });
    }
  }
}
setInterval(() => { for (const r of rooms.values()) if (!r.closing) syncRoom(r); }, 2000).unref();
// Kişiler listesindeki gecikme bilgisi için ara sıra yayınla
setInterval(() => { for (const r of rooms.values()) if (!r.closing && r.users.size) broadcastUsers(r); }, 6000).unref();

const syncAll = (room) => Promise.all([...room.users.values()].map((u) => syncControl(room, u)));

function pushMessage(room, msg) {
  msg = { ts: Date.now(), ...msg };
  room.history.push(msg);
  if (room.history.length > HISTORY_MAX) room.history.shift();
  io.to(room.code).emit('chat', msg);
}
const systemMsg = (room, text) => pushMessage(room, { system: true, text });

function scheduleEmptyClose(room) {
  clearTimeout(room.emptyTimer);
  room.emptyTimer = setTimeout(() => {
    if (room.users.size === 0) closeRoom(room, 'empty');
  }, EMPTY_GRACE_MS);
}

async function closeRoom(room, reason) {
  if (room.closing) return;
  room.closing = true;
  clearTimeout(room.emptyTimer);
  clearTimeout(room.hostGoneTimer);
  rooms.delete(room.code);
  io.to(room.code).emit('room-closed', { reason });
  io.in(room.code).socketsLeave(room.code);
  try {
    await hb.deleteVM(room.sessionId);
    console.log(`[oda ${room.code}] kapandı (${reason}), VM silindi`);
  } catch (e) {
    // 404 = zaten kapanmış (timeout vb.)
    if (e.status !== 404) console.error(`[oda ${room.code}] VM silinemedi:`, e.message);
  }
}

// ---------- REST ----------

app.get('/api/config', (_req, res) => res.json({ pinRequired: !!CREATE_PIN }));

// Kısa şifreyi deneme-yanılmaya karşı koru: IP başına 10 dk'da 5 yanlış deneme
const pinFails = new Map(); // ip → { n, until }
setInterval(() => { const now = Date.now(); for (const [ip, f] of pinFails) if (f.until < now) pinFails.delete(ip); }, 60000).unref();

app.post('/api/rooms', async (req, res) => {
  if (CREATE_PIN) {
    const f = pinFails.get(req.ip);
    if (f && f.n >= 5 && f.until > Date.now())
      return res.status(429).json({ error: 'Çok fazla yanlış şifre denemesi. 10 dakika sonra tekrar dene.' });
    if (String(req.body?.pin ?? '') !== CREATE_PIN) {
      const cur = f && f.until > Date.now() ? f : { n: 0 };
      pinFails.set(req.ip, { n: cur.n + 1, until: Date.now() + 10 * 60 * 1000 });
      return res.status(403).json({ error: 'Oda oluşturma şifresi yanlış.' });
    }
    pinFails.delete(req.ip);
  }
  if (rooms.size >= MAX_ROOMS)
    return res.status(429).json({ error: `Şu an en fazla ${MAX_ROOMS} oda açık olabilir. Biri kapanınca tekrar dene.` });
  try {
    const vm = await hb.createVM({ region: req.body?.region });
    const room = {
      code: newCode(),
      sessionId: vm.session_id,
      embedUrl: vm.embed_url,
      adminToken: vm.admin_token, // sadece sunucuda kalır
      history: [],
      hostKey: randomBytes(18).toString('base64url'), // sadece odayı kuran tarayıcıya verilir
      grants: new Set(), // oda sahibinin kontrol verdiği kişilerin clientId'leri
      locked: false,
      hostGoneTimer: null,
      createdAt: Date.now(),
      users: new Map(),
      emptyTimer: null,
      closing: false,
    };
    rooms.set(room.code, room);
    scheduleEmptyClose(room); // oluşturan kişi hiç girmezse de kapansın
    console.log(`[oda ${room.code}] oluşturuldu, VM ${vm.session_id}`);
    res.json({ code: room.code, hostKey: room.hostKey });
  } catch (e) {
    console.error('VM oluşturulamadı:', e.message);
    const extErr = /Eklenti|manifest\.json/.test(e.message) || (e.status === 400 && /extension/i.test(e.message));
    res.status(502).json({ error: extErr ? `Eklenti yüklenemedi: ${e.message}` : 'Sanal tarayıcı açılamadı. API key ve kotanı kontrol et.' });
  }
});

app.get('/api/rooms/:code', (req, res) => {
  const room = rooms.get(normCode(req.params.code));
  if (!room) return res.status(404).json({ error: 'Oda bulunamadı veya kapanmış.' });
  res.json({ code: room.code, users: room.users.size });
});

app.get('/healthz', (_req, res) => res.send('ok'));

// ---------- Statik dosyalar (production) ----------

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist, { index: false, maxAge: '1h' }));
  // /, /r/KOD vb. → SPA
  app.get(/^\/(?!api\/|socket\.io\/).*/, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(dist, 'index.html'));
  });
}

// ---------- Socket.IO ----------

io.on('connection', (socket) => {
  let room = null;
  let user = null;
  const isHost = () => !!(room && user?.host);

  socket.on('join', ({ code, nick, mobile, rejoin, clientId, hostKey } = {}, ack) => {
    if (typeof ack !== 'function') return;
    const r = rooms.get(normCode(code));
    if (!r || r.closing) return ack({ error: 'Oda bulunamadı veya kapanmış.' });
    room = r;
    user = {
      id: socket.id,
      clientId: typeof clientId === 'string' ? clientId.slice(0, 64) : socket.id,
      nick: cleanNick(nick),
      mobile: !!mobile,
      host: typeof hostKey === 'string' && hostKey === room.hostKey,
      hbUserId: null,
      controlActive: false,
    };
    room.users.set(socket.id, user);
    clearTimeout(room.emptyTimer);
    if (user.host && room.hostGoneTimer) {
      clearTimeout(room.hostGoneTimer);
      room.hostGoneTimer = null;
      systemMsg(room, 'Yönetici geri döndü');
    }
    socket.join(room.code);
    // embed_url izlemek için zorunlu; admin_token, hostKey ve API key asla gönderilmez.
    ack({
      ok: true, code: room.code, embedUrl: room.embedUrl, me: socket.id,
      users: userList(room), history: room.history, locked: room.locked,
    });
    broadcastUsers(room);
    if (!rejoin) systemMsg(room, `${user.nick} katıldı${user.host ? ' (yönetici)' : ''}`);
  });

  // İstemci Hyperbeam'e bağlanınca kendi Hyperbeam userId'sini bildirir.
  socket.on('hb-ready', ({ hbUserId } = {}) => {
    if (!room || !user || typeof hbUserId !== 'string' || hbUserId.length > 100) return;
    user.hbUserId = hbUserId;
    user.controlActive = false; // yeni Hyperbeam bağlantısında rol yok, yeniden ver
    syncControl(room, user);
  });

  // İstemcinin ölçtüğü gecikme (ms): oneWay = RTT/2, nat = oneWay + tamponun en az ihtiyacı
  socket.on('latency', ({ oneWay, nat } = {}) => {
    if (!room || !user) return;
    oneWay = Number(oneWay); nat = Number(nat);
    if (!Number.isFinite(oneWay) || !Number.isFinite(nat) || oneWay < 0 || nat < 0 || nat > 20000) return;
    user.lat = { oneWay: Math.min(oneWay, 5000), nat: Math.max(nat, oneWay), at: Date.now() };
  });

  // Yönetici: bir PC kullanıcısına kontrol ver / geri al
  socket.on('set-control', ({ userId, enabled } = {}) => {
    if (!isHost()) return;
    const target = room.users.get(userId);
    if (!target || target.host || target.mobile) return;
    if (enabled) room.grants.add(target.clientId);
    else room.grants.delete(target.clientId);
    systemMsg(room, enabled ? `${target.nick} artık kontrol edebilir` : `${target.nick} kontrolü bıraktı`);
    // aynı kişinin diğer sekmeleri de
    for (const u of room.users.values()) if (u.clientId === target.clientId) syncControl(room, u);
    broadcastUsers(room);
  });

  // Kilit: kontrol izni olan herkes açıp kapatabilir. Kilitliyken kimsenin girdisi geçmez.
  socket.on('set-lock', ({ locked } = {}) => {
    if (!room || !user || !canControl(room, user)) return;
    locked = !!locked;
    if (room.locked === locked) return;
    room.locked = locked;
    broadcastState(room);
    systemMsg(room, `${user.nick} ekranı ${locked ? 'kilitledi 🔒 (film modu: herkes senkron)' : 'açtı 🔓'}`);
    syncAll(room);
  });

  // Yönetici: yöneticiliği başka birine devret. Eski anahtar geçersiz olur, yenisi sadece yeni yöneticiye gider.
  socket.on('transfer-host', ({ userId } = {}) => {
    if (!isHost()) return;
    const target = room.users.get(userId);
    if (!target || target.clientId === user.clientId) return;
    room.hostKey = randomBytes(18).toString('base64url');
    for (const u of room.users.values()) {
      if (u.clientId === user.clientId) {
        u.host = false;
        io.to(u.id).emit('host-key', { code: room.code, hostKey: null });
      }
      if (u.clientId === target.clientId) {
        u.host = true;
        io.to(u.id).emit('host-key', { code: room.code, hostKey: room.hostKey });
      }
    }
    room.grants.add(user.clientId); // eski yönetici PC'deyse kontrol izni sürsün
    clearTimeout(room.hostGoneTimer);
    room.hostGoneTimer = null;
    systemMsg(room, `👑 ${user.nick}, yöneticiliği ${target.nick} kişisine devretti`);
    syncAll(room);
    broadcastUsers(room);
  });

  // Yönetici: odayı herkes için kapat (sadece yönetici)
  socket.on('close-room', () => {
    if (isHost()) closeRoom(room, 'host-closed');
  });

  // Sohbet (basit hız sınırı: 5 sn'de en fazla 6 mesaj)
  let stamps = [];
  socket.on('chat', (text) => {
    if (!room || !user || typeof text !== 'string') return;
    text = text.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, MSG_MAX);
    if (!text) return;
    const now = Date.now();
    stamps = stamps.filter((t) => now - t < 5000);
    if (stamps.length >= 6) return socket.emit('chat-error', 'Çok hızlı yazıyorsun, biraz bekle.');
    stamps.push(now);
    pushMessage(room, { from: socket.id, nick: user.nick, mobile: user.mobile, text });
  });

  // Bir istemci Hyperbeam oturumunun kapandığını (timeout) bildirirse doğrula.
  socket.on('vm-ended', async () => {
    if (!room || room.closing) return;
    try {
      const vm = await hb.getVM(room.sessionId);
      if (vm?.termination_date) closeRoom(room, 'timeout');
    } catch (e) {
      if (e.status === 404) closeRoom(room, 'timeout');
    }
  });

  socket.on('disconnect', () => {
    if (!room || !user) return;
    const r = room;
    r.users.delete(socket.id);
    if (r.closing) return;
    broadcastUsers(r);
    // Kısa kopmalarda (yeniden bağlanma) "ayrıldı" spam'i olmasın
    const { nick, clientId } = user;
    setTimeout(() => {
      if (!r.closing && ![...r.users.values()].some((u) => u.clientId === clientId)) systemMsg(r, `${nick} ayrıldı`);
    }, 8000);
    // Oda sahibi gittiyse (sekme/tarayıcı kapandı) ve geri dönmezse oda kapanır
    if (user.host && ![...r.users.values()].some((u) => u.host) && !r.hostGoneTimer) {
      systemMsg(r, `Yönetici ayrıldı. ${HOST_GRACE_MS / 1000} sn içinde dönmezse oda kapanacak.`);
      r.hostGoneTimer = setTimeout(() => {
        r.hostGoneTimer = null;
        if (![...r.users.values()].some((u) => u.host)) closeRoom(r, 'host-left');
      }, HOST_GRACE_MS);
    }
    if (r.users.size === 0) scheduleEmptyClose(r);
  });
});

// Yeniden deploy / kapanışta açık VM'leri bırakma.
async function shutdown(sig) {
  console.log(`${sig} alındı, ${rooms.size} oda kapatılıyor…`);
  await Promise.allSettled([...rooms.values()].map((r) => closeRoom(r, 'shutdown')));
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => shutdown('SIGHUP')); // terminal penceresi kapatılınca

server.listen(PORT, () => {
  console.log(`Watch party sunucusu: http://localhost:${PORT}`);
  if (!process.env.HYPERBEAM_API_KEY) console.warn('UYARI: HYPERBEAM_API_KEY tanımlı değil.');
});
