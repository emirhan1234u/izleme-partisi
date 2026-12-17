// Yayın senkronu: Hyperbeam SDK görüntüyü bu sayfada bir RTCPeerConnection ile alıyor.
// O bağlantıyı yakalayıp (1) gecikmeyi ölçer, (2) sunucunun söylediği kadar tampon ekleriz
// (WebRTC jitterBufferTarget). Böylece hızlı bağlantılar en yavaş izleyiciyi bekler ve herkes
// aynı anı görür. Desteklemeyen tarayıcılarda sessizce devre dışı kalır.

const pcs = new Set();
const Orig = window.RTCPeerConnection;
if (Orig) {
  const Patched = function (...args) {
    const pc = new Orig(...args);
    pcs.add(pc);
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'closed') pcs.delete(pc);
    });
    return pc;
  };
  Patched.prototype = Orig.prototype;
  Object.setPrototypeOf(Patched, Orig);
  window.RTCPeerConnection = Patched; // SDK yüklenmeden önce çalışmalı (main.js'de ilk import)
}

export const canAdjust = typeof RTCRtpReceiver !== 'undefined' && 'jitterBufferTarget' in RTCRtpReceiver.prototype;

let target = 0; // şu an uyguladığımız ek tampon (ms)
let prev = null;
let natEma = null;

const activePc = () => [...pcs].reverse().find((pc) => pc.connectionState === 'connected');

export function currentTarget() {
  return target;
}

/** Sunucunun istediği tamponu tüm alıcılara (ses + görüntü aynı) uygula. */
export function applyTarget(ms) {
  target = Math.max(0, Math.min(4000, Math.round(ms || 0)));
  if (!canAdjust) return;
  for (const pc of pcs) {
    for (const r of pc.getReceivers()) {
      try { if (r.jitterBufferTarget !== target) r.jitterBufferTarget = target; } catch {}
    }
  }
}

/** @returns {Promise<{oneWay:number, nat:number} | null>} ms cinsinden */
export async function measure() {
  const pc = activePc();
  if (!pc) return null;
  applyTarget(target); // yeniden bağlanmada yeni alıcılar oluşmuş olabilir
  const stats = await pc.getStats();
  let rtt = null;
  let video = null;
  stats.forEach((s) => {
    if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected) && s.currentRoundTripTime != null) {
      rtt = s.currentRoundTripTime * 1000;
    }
    // Birden fazla video akışı var; en çok kare çözüleni asıl görüntüdür
    if (s.type === 'inbound-rtp' && s.kind === 'video' && (!video || (s.framesDecoded || 0) > (video.framesDecoded || 0))) video = s;
  });
  if (rtt == null || !video) return null;

  const cur = {
    id: video.id,
    n: video.jitterBufferEmittedCount || 0,
    d: video.jitterBufferDelay || 0,
    min: video.jitterBufferMinimumDelay, // tamponun hedef olmasa ihtiyaç duyacağı süre (Chrome)
  };
  let need = null;
  if (prev && prev.id === cur.id && cur.n > prev.n) {
    const dn = cur.n - prev.n;
    if (cur.min != null && prev.min != null) need = (1000 * (cur.min - prev.min)) / dn;
    else need = Math.max(0, (1000 * (cur.d - prev.d)) / dn - target); // yaklaşık
  }
  prev = cur;
  if (need == null || !Number.isFinite(need)) return null;

  const oneWay = rtt / 2;
  const nat = oneWay + Math.max(0, need) + 15; // +15: çözme/gösterme payı
  // Artışlara hızlı, düşüşlere yavaş tepki (dalgalı bağlantıda zıplamasın)
  natEma = natEma == null ? nat : nat > natEma ? 0.6 * nat + 0.4 * natEma : 0.15 * nat + 0.85 * natEma;
  return { oneWay: Math.round(oneWay), nat: Math.round(natEma) };
}

export function resetSync() {
  target = 0;
  prev = null;
  natEma = null;
}
