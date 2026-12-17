// Hyperbeam REST API'nin ince bir sarmalayıcısı. API key sadece burada kullanılır.
// Doküman: https://docs.hyperbeam.com/rest-api/dispatch/start-chromium-session

import { loadExtension } from './extension.js';

const API = 'https://engine.hyperbeam.com/v0';

function key() {
  const k = process.env.HYPERBEAM_API_KEY;
  if (!k) throw new Error('HYPERBEAM_API_KEY tanımlı değil (.env dosyasına ekle)');
  return k;
}

async function call(url, { method = 'GET', body, token, form } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token || key()}`,
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    },
    // form (multipart) verilirse Content-Type'ı fetch boundary ile kendisi koyar
    body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Hyperbeam ${method} ${new URL(url).pathname} → ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

const num = (v, def) => (v === undefined || v === '' ? def : Number(v));

export const REGIONS = ['EU', 'NA', 'AS'];

export function createVM({ region } = {}) {
  const config = {
      start_url: process.env.HB_START_URL || 'https://www.youtube.com',
      region: REGIONS.includes(region) ? region : process.env.HB_REGION || 'EU',
      adblock: true,
      // Kimse varsayılan olarak kontrol edemez; PC kullanıcılarına sunucu addRoles ile "control" verir.
      // DİKKAT: control_disable_default (eski izin sistemi) KULLANMA: addRoles ile verilen "control"
      // rolünü eziyor (canlı API'de test edildi: rol 200 dönüyor ama girdi yine yok sayılıyor).
      // cursor_data: izleyiciler kontrol edenin imlecini ayrı (hızlı) kanaldan alır ve kendileri çizer
      default_roles: ['chrome_apis', 'resize', 'cursor_data'],
      // Sanal makinedeki imleç video ile geldiği için gecikmeli görünür; gizlenir, yerine
      // kontrol eden kendi gerçek imlecini, izleyiciler de çizilen imleci görür.
      hide_cursor: true,
      width: 1280,
      height: 720,
      fps: num(process.env.HB_FPS, 30),
      timeout: {
        // Bağlı kimse kalmayınca (sekme kapandıysa, sunucu çöktüyse bile) 2 dk sonra kapan.
        offline: num(process.env.HB_TIMEOUT_OFFLINE, 120),
        // Son mouse/klavye girdisinden beri geçen süre. Film izlerken kimse dokunmaz,
        // bu yüzden istemciler uyarı gelince "Hâlâ buradayım" ile hb.ping() gönderir.
        inactive: num(process.env.HB_TIMEOUT_INACTIVE, 45 * 60),
        // Unutulan bir oturumun dakika yemesine karşı kesin üst sınır.
        absolute: num(process.env.HB_TIMEOUT_ABSOLUTE, 5 * 60 * 60),
        warning: 120,
      },
  };
  const ext = loadExtension(); // hata fırlatırsa oda oluşturma hatası olarak kullanıcıya döner
  if (!ext) return call(`${API}/vm`, { method: 'POST', body: config });
  // Doküman: multipart; "body" = JSON ayarlar, extension.field = dosya alanının adı
  const form = new FormData();
  form.append('body', JSON.stringify({ ...config, extension: { field: 'ex' } }));
  form.append('ex', new Blob([ext.data], { type: ext.type }), ext.filename);
  console.log(`[eklenti] ${ext.name} yükleniyor (${Math.round(ext.data.length / 1024)} KB)`);
  return call(`${API}/vm`, { method: 'POST', form });
}

export function deleteVM(sessionId) {
  return call(`${API}/vm/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
}

export function getVM(sessionId) {
  return call(`${API}/vm/${encodeURIComponent(sessionId)}`);
}

// embed_url: https://<host>.hyperbeam.com/<id>?token=...  →  base: https://<host>.hyperbeam.com/<id>
function baseUrl(embedUrl) {
  const u = new URL(embedUrl);
  return `${u.origin}${u.pathname.replace(/\/$/, '')}`;
}

// Doküman: POST <base_url>/addRoles, gövde: [[userIds], [roles], exclusive]
// Oturum uç noktaları API key ile değil admin_token ile yetkilendirilir
// (canlı API'de denendi: API key → 401 "Invalid admin token").
export function grantControl(embedUrl, adminToken, hbUserId) {
  return call(`${baseUrl(embedUrl)}/addRoles`, { method: 'POST', token: adminToken, body: [[hbUserId], ['control'], false] });
}

export function revokeControl(embedUrl, adminToken, hbUserId) {
  return call(`${baseUrl(embedUrl)}/removeRoles`, { method: 'POST', token: adminToken, body: [[hbUserId], ['control'], false] });
}
