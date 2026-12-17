// sync.js ilk yüklenmeli: SDK'dan önce RTCPeerConnection'ı yakalar
import { measure, applyTarget, resetSync, currentTarget } from './sync.js';
import Hyperbeam from '@hyperbeam/web';
import { io } from 'socket.io-client';
import QRCode from 'qrcode';

// ---------- Yardımcılar ----------
const $ = (id) => document.getElementById(id);
const store = {
  get: (k, d = null) => { try { return localStorage.getItem('wp.' + k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem('wp.' + k, v); } catch {} },
};

const clientId = store.get('cid') || (() => {
  const id = (crypto.randomUUID?.() || Math.random().toString(36).slice(2) + Date.now().toString(36));
  store.set('cid', id);
  return id;
})();

const ua = navigator.userAgent;
const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isMobile = isIOS || /Android|Mobi/i.test(ua) ||
  (matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches);
const isStandalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const fsSupported = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);

if (isMobile) document.body.classList.add('viewer');

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

const normCode = (s) => {
  s = String(s || '').trim();
  const m = s.match(/\/r\/([A-Za-z0-9]+)/); // yapıştırılan tam link
  return (m ? m[1] : s).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
};
const roomLink = (code) => `${location.origin}/r/${code}`;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...opts.headers },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Hata ${res.status}`);
  return data;
}

// ---------- Yönlendirme ----------
function route() {
  const m = location.pathname.match(/^\/r\/([A-Za-z0-9]+)/);
  if (m) enterRoom(normCode(m[1]));
  else showHome();
}
window.addEventListener('popstate', () => { leaveRoom(false); route(); });

// ---------- Giriş ekranı ----------
function showHome() {
  $('room').hidden = true;
  $('home').hidden = false;
  document.body.classList.remove('in-room');
  $('nick').value = store.get('nick', '');
  $('region').value = store.get('region', 'EU');
  const last = store.get('lastRoom');
  $('lastRoomBtn').hidden = !last;
  if (last) $('lastRoomBtn').textContent = `Son odaya dön: ${last}`;
}

function saveNick(v) {
  const n = String(v || '').trim().slice(0, 24);
  if (n) store.set('nick', n);
  return n;
}

$('region').onchange = () => store.set('region', $('region').value);

$('createBtn').onclick = async () => {
  const nick = saveNick($('nick').value);
  if (!nick) { $('homeError').textContent = 'Önce bir takma ad yaz.'; $('nick').focus(); return; }
  $('homeError').textContent = '';
  $('createBtn').disabled = true;
  $('createBtn').textContent = 'Sanal tarayıcı açılıyor…';
  try {
    const { code, hostKey } = await api('/api/rooms', { method: 'POST', body: JSON.stringify({ pin: $('pin').value, region: $('region').value }) });
    store.set('host.' + code, hostKey); // bu tarayıcı oda sahibi
    history.pushState(null, '', `/r/${code}`);
    enterRoom(code, { justCreated: true });
  } catch (e) {
    $('homeError').textContent = e.message;
  } finally {
    $('createBtn').disabled = false;
    $('createBtn').textContent = 'Oda oluştur';
  }
};

function joinFromHome(code) {
  code = normCode(code);
  if (!code) { $('homeError').textContent = 'Oda kodunu yaz.'; return; }
  saveNick($('nick').value);
  history.pushState(null, '', `/r/${code}`);
  enterRoom(code);
}
$('joinBtn').onclick = () => joinFromHome($('codeInput').value);
$('codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinFromHome($('codeInput').value); });
$('lastRoomBtn').onclick = () => joinFromHome(store.get('lastRoom'));

api('/api/config').then((c) => { $('pinField').hidden = !c.pinRequired; }).catch(() => {});

// ---------- Oda durumu ----------
let code = null;
let socket = null;
let hb = null;
let hbUserId = null;
let started = false;
let ended = false;
let joinedOnce = false;
let users = [];
let syncTimer = null;
let me = { host: false, canControl: false, control: false };
let locked = false;

async function enterRoom(c, { justCreated = false } = {}) {
  code = c;
  started = false;
  ended = false;
  $('home').hidden = true;
  $('room').hidden = false;
  document.body.classList.add('in-room');
  $('roomCode').textContent = code;
  me = { host: false, canControl: false, control: false };
  locked = false;
  applyRoomState();
  $('ended').hidden = $('warn').hidden = $('sharePanel').hidden = true;
  $('startError').textContent = '';
  $('iosFsBtn').hidden = true;
  joinedOnce = false;
  resetChat();
  setStatus(null);
  initVolumeUI();

  try {
    await api(`/api/rooms/${code}`);
  } catch (e) {
    return showEnded(e.message);
  }
  store.set('lastRoom', code);

  const nick = store.get('nick');
  // PC'de "Oda oluştur"a tıklanmışsa kullanıcı etkileşimi zaten var: direkt başla.
  const hasGesture = navigator.userActivation ? navigator.userActivation.hasBeenActive : justCreated;
  if (!isMobile && nick && hasGesture) {
    start();
    if (justCreated) showSharePanel();
    return;
  }
  // Mobil ya da linkle gelen: "Dokun ve izlemeye başla"
  $('startTitle').textContent = `Oda ${code}`;
  $('startNickField').hidden = !!nick;
  $('startNick').value = '';
  $('iosHint').hidden = !(isIOS && !isStandalone && !fsSupported);
  $('start').hidden = false;
  showUI(false);
}

$('startBtn').onclick = () => {
  if (!$('startNickField').hidden) {
    const n = saveNick($('startNick').value);
    if (!n) { $('startError').textContent = 'Bir takma ad yaz.'; $('startNick').focus(); return; }
  }
  $('start').hidden = true;
  // Bu dokunuş sırasında: tam ekran + yatay + ekran kilidi (hepsi kullanıcı etkileşimi ister)
  if (isMobile) enterFullscreen({ landscape: true });
  start();
};
$('startNick').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('startBtn').click(); });

function start() {
  started = true;
  requestWakeLock();
  connectSocket();
}

// ---------- Socket.IO ----------
function connectSocket() {
  socket?.disconnect();
  socket = io({ reconnection: true, reconnectionDelay: 1000, reconnectionDelayMax: 5000 });

  socket.on('connect', () => {
    const rejoin = joinedOnce;
    const hostKey = store.get('host.' + code) || undefined;
    socket.emit('join', { code, nick: store.get('nick'), mobile: isMobile, rejoin, clientId, hostKey }, (res) => {
      if (res?.error) return showEnded(res.error);
      joinedOnce = true;
      myId = res.me;
      locked = !!res.locked;
      if (!hb) startHyperbeam(res.embedUrl);
      else if (hbUserId) socket.emit('hb-ready', { hbUserId }); // yeniden bağlanınca kontrolü geri al
      updateUsers(res.users);
      renderHistory(res.history || [], rejoin);
      if (rejoin) toast('Yeniden bağlandı');
    });
  });
  socket.on('disconnect', (reason) => {
    if (!ended && reason !== 'io client disconnect') toast('Sunucu bağlantısı koptu, yeniden bağlanılıyor…');
  });
  socket.on('users', updateUsers);
  socket.on('chat', (m) => addMessage(m));
  socket.on('chat-error', toast);
  socket.on('sync', ({ jb }) => applyTarget(jb));
  socket.on('host-key', ({ code: c, hostKey }) => {
    store.set('host.' + c, hostKey || '');
    toast(hostKey ? '👑 Artık odanın yöneticisisin' : 'Yöneticiliği devrettin');
  });
  socket.on('control-error', () => toast('Kontrol değiştirilemedi, tekrar dene'));
  socket.on('room-state', (st) => { locked = !!st.locked; applyRoomState(); });
  socket.on('room-closed', ({ reason }) => {
    store.set('host.' + code, '');
    showEnded({
      timeout: 'Oturum süresi doldu.',
      shutdown: 'Sunucu yeniden başlatıldı.',
      'host-closed': 'Yönetici odayı kapattı.',
      'host-left': 'Yönetici ayrıldığı için oda kapandı.',
      empty: 'Odada kimse kalmadı.',
    }[reason] || 'Oda kapatıldı.');
  });
}

function updateUsers(list = []) {
  users = list;
  const mine = users.find((u) => u.id === myId);
  if (mine) me = mine;
  applyRoomState();
  $('userCount').textContent = `👥 ${users.length}`;
  $('peopleCount').textContent = `(${users.length})`;
  const ul = $('people');
  ul.replaceChildren(...users.map((u) => {
    const li = document.createElement('li');
    const icon = document.createElement('span');
    icon.textContent = u.mobile ? '📱' : '💻';
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = (u.host ? '👑 ' : '') + u.nick + (u.id === myId ? ' (sen)' : '');
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = (u.control ? '🖱 kontrol' : u.canControl ? (locked ? '🔒 kilitli' : 'kontrol bekliyor…') : 'izliyor')
      + (u.ms != null ? ` · ⏱ ${u.ms} ms` : '');
    li.append(icon, who, tag);
    // Yönetici: PC kullanıcılarına kontrol ver / geri al (telefondakiler sadece izler), yöneticiliği devret
    if (me.host && !u.host) {
      const acts = document.createElement('span');
      acts.className = 'acts';
      if (!u.mobile) {
        const b = document.createElement('button');
        b.className = 'ctl' + (u.canControl ? ' revoke' : '');
        b.textContent = u.canControl ? 'Geri al' : 'Kontrol ver';
        b.onclick = () => socket?.emit('set-control', { userId: u.id, enabled: !u.canControl });
        acts.append(b);
      }
      const t = document.createElement('button');
      t.className = 'ctl crown';
      t.textContent = '👑 Yönetici yap';
      t.onclick = () => {
        if (confirm(`Yöneticiliği ${u.nick} kişisine devretmek istiyor musun? Odayı kapatma ve kontrol verme yetkisi ona geçer.`))
          socket?.emit('transfer-host', { userId: u.id });
      };
      acts.append(t);
      li.append(acts);
    }
    return li;
  }));
}

// ---------- Yayın senkronu ----------
function startSyncLoop() {
  clearInterval(syncTimer);
  syncTimer = setInterval(async () => {
    if (!socket?.connected || !hb) return;
    try {
      const m = await measure();
      if (m) socket.emit('latency', m);
    } catch {}
  }, 2000);
}

// ---------- Diğer kişilerin imleci ----------
// Sanal makinedeki imleç kapalı (hide_cursor): kontrol eden kendi gerçek imlecini görür,
// diğerleri burada çizilen imleci. Konum verisi ayrı kanaldan videodan önce gelir, bu yüzden
// görüntüyle aynı anda görünsün diye eklenen tampon kadar geciktirilir.
const cursorEls = new Map();
function drawCursor({ x, y, userId }) {
  if (userId === hbUserId) return;
  const owner = users.find((u) => u.hb === userId);
  if (!owner || !owner.control) return;
  const delay = currentTarget();
  const run = () => placeCursor(userId, owner.nick, x, y);
  delay > 20 ? setTimeout(run, delay) : run();
}
function placeCursor(userId, nick, x, y) {
  let el = cursorEls.get(userId);
  if (!el) {
    el = document.createElement('div');
    el.className = 'rcursor';
    el.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M2 1 L2 18 L7 13.5 L10.5 21 L13.5 19.6 L10 12.3 L17 12.3 Z" fill="#fff" stroke="#000" stroke-width="1.5" stroke-linejoin="round"/></svg><span></span>';
    $('cursors').append(el);
    cursorEls.set(userId, el);
  }
  el.lastChild.textContent = nick;
  // Video, kutunun içinde 16:9 ortalanmış (contain): gerçek video alanını hesapla
  // Döndürülmüş (rotated) görünümde de doğru olsun diye ekran değil yerleşim ölçüleri kullanılır
  const box = $('hb');
  const bw = box.clientWidth, bh = box.clientHeight;
  const vw = hb?.width || 1280, vh = hb?.height || 720;
  const sc = Math.min(bw / vw, bh / vh);
  const left = box.offsetLeft + (bw - vw * sc) / 2 + x * vw * sc;
  const top = box.offsetTop + (bh - vh * sc) / 2 + y * vh * sc;
  el.style.transform = `translate(${left}px, ${top}px)`;
  el.classList.remove('idle');
  clearTimeout(el.idleTimer);
  el.idleTimer = setTimeout(() => el.classList.add('idle'), 4000);
}

// ---------- Rol / kilit ----------
function applyRoomState() {
  document.body.classList.toggle('locked', locked);
  $('lockBadge').hidden = !locked;
  $('lockBtn').hidden = !me.canControl;
  $('lockBtn').textContent = locked ? '🔒' : '🔓';
  $('lockBtn').classList.toggle('on', locked);
  $('lockBtn').title = locked ? 'Kilidi aç' : 'Film modu: ekranı kilitle (kimsenin fare/klavyesi geçmez) ve herkesi aynı ana senkronla';
  $('closeRoomBtn').hidden = !me.host;
  $('roleBadge').textContent = [
    me.host ? '👑 Yönetici' : '',
    me.control ? '🖱 Kontrol sende' : me.canControl ? (locked ? '' : 'Kontrol veriliyor…') : 'İzleyici',
  ].filter(Boolean).join(' · ');
  applyInputState();
}
// Kilitliyken ya da telefondayken bu tarayıcıdan sanal tarayıcıya hiçbir girdi gönderilmez
function applyInputState() {
  if (!hb) return;
  try { hb.disableInput = isMobile || locked; } catch {}
  hb.delegateKeyboard = !isMobile && !locked && document.activeElement !== chatInput;
}
$('lockBtn').onclick = () => {
  socket?.emit('set-lock', { locked: !locked });
  showUI();
};
$('closeRoomBtn').onclick = () => {
  if (confirm('Oda herkes için kapanacak ve sanal tarayıcı silinecek. Emin misin?')) socket?.emit('close-room');
};

// ---------- Sohbet ----------
let myId = null;
let unread = 0;
const panelOpen = () => !$('panel').hidden;
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });

function resetChat() {
  $('messages').replaceChildren();
  $('bubbles').replaceChildren();
  unread = 0;
  updateUnread();
  closePanel();
}

function messageEl(m) {
  const li = document.createElement('li');
  if (m.system) {
    li.className = 'sys';
    li.textContent = m.text;
    return li;
  }
  if (m.from === myId) li.className = 'me';
  const nick = document.createElement('span');
  nick.className = 'nick';
  nick.textContent = (m.mobile ? '📱 ' : '') + m.nick;
  const time = document.createElement('span');
  time.className = 'time';
  time.textContent = fmtTime(m.ts);
  li.append(nick, document.createTextNode(m.text), time);
  return li;
}

function renderHistory(list) {
  $('messages').replaceChildren(...list.map(messageEl));
  scrollChat(true);
}

function scrollChat(force = false) {
  const ul = $('messages');
  const nearBottom = ul.scrollHeight - ul.scrollTop - ul.clientHeight < 80;
  if (force || nearBottom) ul.scrollTop = ul.scrollHeight;
}

function addMessage(m) {
  $('messages').append(messageEl(m));
  while ($('messages').children.length > 200) $('messages').firstChild.remove();
  scrollChat(m.from === myId);
  if (m.system || m.from === myId) return;
  if (!panelOpen() || $('peopleTab').hidden === false) { unread++; updateUnread(); }
  if (!panelOpen()) showBubble(m);
}

function showBubble(m) {
  const b = document.createElement('div');
  b.className = 'bubble';
  const n = document.createElement('b');
  n.textContent = m.nick;
  b.append(n, document.createTextNode(m.text.length > 120 ? m.text.slice(0, 120) + '…' : m.text));
  $('bubbles').append(b);
  while ($('bubbles').children.length > 3) $('bubbles').firstChild.remove();
  setTimeout(() => { b.classList.add('out'); setTimeout(() => b.remove(), 400); }, 6000);
}

function updateUnread() {
  $('unread').hidden = unread === 0;
  $('unread').textContent = unread > 9 ? '9+' : unread;
}

function openPanel(tab = 'chat') {
  $('panel').hidden = false;
  document.body.classList.add('panel-open');
  selectTab(tab);
}
function closePanel() {
  $('chatInput').blur();
  $('panel').hidden = true;
  document.body.classList.remove('panel-open');
}
function selectTab(tab) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  $('chatTab').hidden = tab !== 'chat';
  $('peopleTab').hidden = tab !== 'people';
  if (tab === 'chat') {
    unread = 0;
    updateUnread();
    scrollChat(true);
    if (!isMobile) $('chatInput').focus(); // mobilde klavye kendiliğinden açılmasın
  }
}
document.querySelectorAll('.tab').forEach((t) => (t.onclick = () => selectTab(t.dataset.tab)));
$('chatBtn').onclick = () => (panelOpen() && !$('chatTab').hidden ? closePanel() : openPanel('chat'));
$('userCount').onclick = () => (panelOpen() && !$('peopleTab').hidden ? closePanel() : openPanel('people'));
$('panelClose').onclick = closePanel;

$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text || !socket?.connected) { if (text) toast('Bağlantı bekleniyor…'); return; }
  socket.emit('chat', text);
  $('chatInput').value = '';
});

// Sohbete yazarken tuşlar sanal tarayıcıya gitmesin
const chatInput = $('chatInput');
chatInput.addEventListener('focus', () => { if (hb) hb.delegateKeyboard = false; });
chatInput.addEventListener('blur', () => applyInputState());
for (const ev of ['keydown', 'keyup', 'keypress']) chatInput.addEventListener(ev, (e) => {
  e.stopPropagation();
  if (ev === 'keydown' && e.key === 'Escape') closePanel();
});


// ---------- Hyperbeam ----------
async function startHyperbeam(embedUrl, attempt = 1) {
  setStatus('Tarayıcıya bağlanılıyor…');
  try {
    hb = await Hyperbeam($('hb'), embedUrl, {
      timeout: 15000,
      volume: currentVolume(),
      delegateKeyboard: !isMobile,
      onConnectionStateChange({ state }) {
        if (state === 'playing') setStatus(null);
        else if (state === 'reconnecting') setStatus('Bağlantı koptu, yeniden bağlanılıyor…');
        else setStatus('Bağlanıyor…');
      },
      onDisconnect({ type }) {
        if (ended || type === 'request') return; // 'request' = kendi destroy() çağrımız
        socket?.emit('vm-ended');
        showEnded(type === 'inactive' ? 'Uzun süre işlem yapılmadığı için oturum kapandı.'
          : type === 'absolute' ? 'Oturumun azami süresi doldu.'
          : type === 'kick' ? 'Odadan çıkarıldın.' : 'Oturum kapandı.');
      },
      onCursor: drawCursor,
      onCloseWarning({ type, deadline }) {
        if (!deadline) { $('warn').hidden = true; return; }
        if (type === 'absolute') {
          toast(`Oturum ${Math.round(deadline.delay / 60000)} dk içinde kapanacak (azami süre).`);
          return;
        }
        $('warnText').textContent = `İşlem yapılmadığı için oturum ${Math.ceil(deadline.delay / 1000)} sn içinde kapanacak.`;
        $('warn').hidden = false;
      },
    });
    hbUserId = hb.userId;
    startSyncLoop();
    // Ek güvenlik: izleyicide girdi tamamen kapalı (SDK özelliği, desteklenmiyorsa yok sayılır)
    applyInputState(); // telefonda / kilitliyken girdi kapalı
    setStatus(null);
    socket?.emit('hb-ready', { hbUserId });
    watchVideoElement();
    showUI();
  } catch (e) {
    console.error('Hyperbeam hatası:', e);
    hb = null;
    if (ended) return;
    if (e?.name === 'SessionTerminatedError' || /terminated/i.test(e?.message)) {
      socket?.emit('vm-ended');
      return showEnded('Oturum kapanmış.');
    }
    if (attempt < 4) {
      setStatus(`Bağlanılamadı, tekrar deneniyor (${attempt}/3)…`);
      setTimeout(() => startHyperbeam(embedUrl, attempt + 1), 1500 * attempt);
    } else {
      setStatus(null);
      showEnded('Tarayıcıya bağlanılamadı. İnternetini kontrol edip tekrar dene.', true);
    }
  }
}

$('warnBtn').onclick = () => { hb?.ping(); $('warn').hidden = true; toast('Süre sıfırlandı'); };

// iOS: Hyperbeam'in <video> elemanı (shadow DOM içinde) yerel tam ekranı destekliyorsa düğmeyi göster.
// Bu, iPhone'daki tek gerçek tam ekran: Safari çubukları tamamen kaybolur (sohbet bu modda görünmez).
const hbVideo = () => $('hb').shadowRoot?.querySelector('video') || $('hb').querySelector('video');
function watchVideoElement() {
  if (!isIOS || fsSupported) return;
  let tries = 0;
  const check = () => {
    const v = hbVideo();
    if (v && typeof v.webkitEnterFullscreen === 'function') {
      $('iosFsBtn').hidden = false;
      v.addEventListener('webkitendfullscreen', () => v.play().catch(() => {})); // çıkınca durmasın
      return;
    }
    if (++tries < 40) setTimeout(check, 500);
  };
  check();
}
$('iosFsBtn').onclick = () => {
  const v = hbVideo();
  try { v.setAttribute('playsinline', ''); v.webkitEnterFullscreen(); } catch { toast('Bu cihazda desteklenmiyor'); }
};

function setStatus(text) {
  $('status').hidden = !text;
  if (text) $('statusText').textContent = text;
}

function showEnded(text, retry = false) {
  ended = true;
  setStatus(null);
  $('start').hidden = $('warn').hidden = $('sharePanel').hidden = true;
  $('endedText').textContent = text;
  $('homeBtn').textContent = retry ? 'Tekrar dene' : 'Ana sayfa';
  $('homeBtn').dataset.retry = retry ? '1' : '';
  $('ended').hidden = false;
  if (!retry && store.get('lastRoom') === code) store.set('lastRoom', '');
  teardown();
}
$('homeBtn').onclick = () => {
  if ($('homeBtn').dataset.retry) { location.reload(); return; }
  history.pushState(null, '', '/');
  leaveRoom(false);
  showHome();
};

function teardown() {
  clearInterval(syncTimer);
  syncTimer = null;
  resetSync();
  $('cursors').replaceChildren();
  cursorEls.clear();
  try { hb?.destroy(); } catch {}
  hb = null;
  hbUserId = null;
  socket?.disconnect();
  socket = null;
  releaseWakeLock();
}

function leaveRoom(navigate = true) {
  teardown();
  exitFullscreen();
  started = false;
  code = null;
  if (navigate) { history.pushState(null, '', '/'); showHome(); }
}
$('leaveBtn').onclick = () => leaveRoom(true);

// ---------- Paylaşım ----------
async function shareRoom() {
  const url = roomLink(code);
  if (navigator.share && isMobile) {
    try { await navigator.share({ title: 'İzleme Partisi', text: `Odama katıl: ${code}`, url }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  copyLink();
}
async function copyLink() {
  const url = roomLink(code);
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    const ta = Object.assign(document.createElement('textarea'), { value: url });
    document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  toast('Link kopyalandı');
}
async function showSharePanel() {
  const url = roomLink(code);
  $('shareLink').textContent = url;
  $('qr').innerHTML = await QRCode.toString(url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' });
  $('sharePanel').hidden = false;
}
$('shareBtn').onclick = () => (isMobile ? shareRoom() : showSharePanel());
$('copyBtn').onclick = copyLink;
$('shareCloseBtn').onclick = () => { $('sharePanel').hidden = true; showUI(); };

// ---------- Ses ----------
const currentVolume = () => {
  if (store.get('muted') === '1') return 0;
  return Number(store.get('volume', '100')) / 100;
};
function initVolumeUI() {
  $('volume').value = store.get('volume', '100');
  updateMuteIcon();
}
function applyVolume() {
  if (hb) hb.volume = currentVolume();
  updateMuteIcon();
}
function updateMuteIcon() {
  const v = currentVolume();
  $('muteBtn').textContent = v === 0 ? '🔇' : v < 0.5 ? '🔉' : '🔊';
}
$('volume').addEventListener('input', (e) => {
  store.set('volume', e.target.value);
  store.set('muted', e.target.value === '0' ? '1' : '0');
  applyVolume();
  showUI();
});
$('muteBtn').onclick = () => {
  store.set('muted', currentVolume() === 0 ? '0' : '1');
  if (store.get('muted') === '0' && store.get('volume') === '0') { store.set('volume', '50'); $('volume').value = 50; }
  applyVolume();
  showUI();
};

// ---------- Tam ekran ----------
// Android/PC: gerçek Fullscreen API + yatay kilit.
// iPhone: Safari sayfayı tam ekran yapamaz ve yönü kilitleyemez. Sayfa olabildiğince kaplanır
// (pseudo-fs) ve telefon hâlâ dik duruyorsa (dikey kilit açıksa da) görüntü CSS ile 90° çevrilir
// (rotated). Telefon gerçekten yan çevrilince bu çevirme kendiliğinden kalkar.
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
const portraitMq = matchMedia('(orientation: portrait)');
const isFullscreen = () => !!fsElement() || document.body.classList.contains('pseudo-fs');

function setRotated(on) {
  document.body.classList.toggle('rotated', on);
}

async function enterFullscreen({ landscape = false } = {}) {
  const el = $('stage');
  let native = false;
  if (fsSupported) {
    try {
      if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' });
      else await el.webkitRequestFullscreen?.();
      native = !!fsElement();
    } catch {}
    if (native && (landscape || isMobile)) await screen.orientation?.lock?.('landscape').catch(() => {});
  }
  if (!native) {
    document.body.classList.add('pseudo-fs'); // izin yoksa / iPhone: CSS ile kapla
    window.scrollTo(0, 1);
  }
  updateFsIcon();
  if (isMobile) {
    // Yön kilidi çalıştıysa ekran birazdan döner; dönmediyse görüntüyü biz çeviririz
    await new Promise((r) => setTimeout(r, 400));
    if (portraitMq.matches && isFullscreen()) setRotated(true);
  }
}
function exitFullscreen() {
  document.body.classList.remove('pseudo-fs');
  setRotated(false);
  try { screen.orientation?.unlock?.(); } catch {}
  if (fsElement()) (document.exitFullscreen || document.webkitExitFullscreen)?.call(document)?.catch?.(() => {});
  updateFsIcon();
}
function updateFsIcon() {
  $('fsBtn').textContent = isFullscreen() ? '🗗' : '⛶';
}
$('fsBtn').onclick = () => { isFullscreen() ? exitFullscreen() : enterFullscreen({ landscape: true }); showUI(); };
document.addEventListener('fullscreenchange', () => {
  // Kullanıcı tarayıcının kendi "tam ekrandan çık"ını kullandıysa çevirmeyi de kaldır
  if (!fsElement() && !document.body.classList.contains('pseudo-fs')) setRotated(false);
  updateFsIcon();
});
document.addEventListener('webkitfullscreenchange', updateFsIcon);

// Telefon yan çevrilince otomatik tam ekran; dik çevrilince otomatik moddan çık
let autoFs = false;
portraitMq.addEventListener?.('change', async (e) => {
  const landscapeNow = !e.matches;
  if (landscapeNow) setRotated(false); // gerçekten döndü: CSS çevirmeye gerek yok
  if (!isMobile || !started || ended) return;
  if (landscapeNow && !isFullscreen()) {
    autoFs = true;
    await enterFullscreen(); // tarayıcı izin vermezse pseudo-fs'e düşer
  } else if (!landscapeNow && autoFs) {
    autoFs = false;
    exitFullscreen();
  }
});

// ---------- Kendiliğinden gizlenen kontroller ----------
let uiTimer;
function showUI(autoHide = true) {
  $('stage').classList.add('ui-visible');
  clearTimeout(uiTimer);
  if (autoHide) uiTimer = setTimeout(hideUI, 3500);
}
function hideUI() {
  if (!isMobile) return; // PC'de çubuklar sabit, videonun üstünü kapatmaz
  if (!$('sharePanel').hidden || !$('start').hidden) return;
  if (document.activeElement === chatInput) return showUI();
  if (document.activeElement === $('volume')) return showUI();
  $('stage').classList.remove('ui-visible');
}
// Mobil: kalkana dokunmak kontrolleri aç/kapa yapar, videoya hiçbir şey gitmez
$('shield').addEventListener('click', () => ($('stage').classList.contains('ui-visible') ? hideUI() : showUI()));
$('shield').addEventListener('contextmenu', (e) => e.preventDefault());
// PC: fare hareketi kontrolleri gösterir
$('stage').addEventListener('mousemove', () => !isMobile && showUI(), { passive: true });
document.querySelectorAll('.ui').forEach((el) => el.addEventListener('pointerdown', () => showUI()));

// ---------- Ekran kilidi (Wake Lock) ----------
let wakeLock = null;
async function requestWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch {}
}
function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && started && !ended && !wakeLock) requestWakeLock();
});

// ---------- PWA ----------
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

route();
