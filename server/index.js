import express from 'express';
import { createServer } from 'node:http';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { Server } from 'socket.io';
import * as hb from './hyperbeam.js';

const PORT = Number(process.env.PORT) || 3000;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 2; // aynı anda açık VM sınırı (kota koruması)
const CREATE_PIN = process.env.CREATE_PIN || ''; // boş değilse oda oluşturmak için gerekir
const EMPTY_GRACE_MS = (Number(process.env.EMPTY_GRACE_SECONDS) || 60) * 1000;
const NICK_MAX = 24;
const MSG_MAX = 300;
const HISTORY_MAX = 60;

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
const server = createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 8000 });

/** code → { code, sessionId, embedUrl, adminToken, history, createdAt, users: Map<socketId, user>, emptyTimer, closing } */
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

const userList = (room) =>
  [...room.users.values()].map(({ id, nick, mobile, control }) => ({ id, nick, mobile, control }));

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

app.post('/api/rooms', async (req, res) => {
  if (CREATE_PIN && req.body?.pin !== CREATE_PIN) return res.status(403).json({ error: 'Oda oluşturma şifresi yanlış.' });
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
      createdAt: Date.now(),
      users: new Map(),
      emptyTimer: null,
      closing: false,
    };
    rooms.set(room.code, room);
    scheduleEmptyClose(room); // oluşturan kişi hiç girmezse de kapansın
    console.log(`[oda ${room.code}] oluşturuldu, VM ${vm.session_id}`);
    res.json({ code: room.code });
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

  socket.on('join', ({ code, nick, mobile, rejoin } = {}, ack) => {
    if (typeof ack !== 'function') return;
    const r = rooms.get(normCode(code));
    if (!r || r.closing) return ack({ error: 'Oda bulunamadı veya kapanmış.' });
    room = r;
    user = { id: socket.id, nick: cleanNick(nick), mobile: !!mobile, control: false, hbUserId: null };
    room.users.set(socket.id, user);
    clearTimeout(room.emptyTimer);
    socket.join(room.code);
    // embed_url izlemek için zorunlu; admin_token ve API key asla gönderilmez.
    ack({ ok: true, code: room.code, embedUrl: room.embedUrl, me: socket.id, users: userList(room), history: room.history });
    io.to(room.code).emit('users', userList(room));
    if (!rejoin) systemMsg(room, `${user.nick} katıldı`);
  });

  // İstemci Hyperbeam'e bağlanınca kendi Hyperbeam userId'sini bildirir.
  socket.on('hb-ready', async ({ hbUserId } = {}) => {
    if (!room || !user || typeof hbUserId !== 'string' || hbUserId.length > 100) return;
    user.hbUserId = hbUserId;
    if (user.mobile) return; // mobil = sadece izleyici, rol verilmez
    try {
      await hb.grantControl(room.embedUrl, room.adminToken, hbUserId);
      user.control = true;
      socket.emit('control', { enabled: true });
      io.to(room.code).emit('users', userList(room));
    } catch (e) {
      console.error(`[oda ${room.code}] kontrol verilemedi:`, e.message);
      socket.emit('control', { enabled: false, error: true });
    }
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
    room.users.delete(socket.id);
    io.to(room.code).emit('users', userList(room));
    // Kısa kopmalarda (yeniden bağlanma) "ayrıldı" spam'i olmasın
    const { nick } = user;
    const r = room;
    setTimeout(() => {
      if (!r.closing && ![...r.users.values()].some((u) => u.nick === nick)) systemMsg(r, `${nick} ayrıldı`);
    }, 8000);
    if (room.users.size === 0 && !room.closing) scheduleEmptyClose(room);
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
