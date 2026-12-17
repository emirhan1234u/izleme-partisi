# İzleme Partisi (Hyperbeam watch party)

PC'den kontrol edilen paylaşılan bir sanal tarayıcıyı arkadaşlarınla birlikte izle. Telefondakiler sadece izler.

**Canlı:** https://izleme-partisi.onrender.com (Render, Frankfurt, ücretsiz plan)

- **Backend:** Node.js + Express + Socket.IO (`server/`). Hyperbeam API key sadece burada, `.env` içinde.
- **Frontend:** Vite + sade JS + `@hyperbeam/web` (`client/`). PWA: ana ekrana eklenebilir.

## Nasıl çalışır

| | PC | Telefon/tablet |
|---|---|---|
| Rol | Mouse + klavye ile kontrol | Sadece izleyici |
| Nasıl | Sunucu, Hyperbeam REST `addRoles` ile `control` rolü verir (yetki: oturumun `admin_token`'ı; API key 401 verir) | Rol verilmez + video üstünde dokunuşları yutan şeffaf katman |

- Oda, `default_roles: ["chrome_apis","resize"]` ile açılır (`control` yok): varsayılan olarak kimse kontrol edemez. `control_disable_default` **kullanılmaz**, çünkü sonradan `addRoles` ile verilen kontrolü eziyor (canlı API'de test edildi).
- `admin_token` ve API key tarayıcıya **hiç gitmez**. Tarayıcıya sadece izlemek için gereken `embed_url` gider.

### Yönetici, kontrol ve kilit
- Odayı kuran **yönetici (👑)** olur. Kontrol başta sadece ondadır.
- Yönetici, **Kişiler** listesinden **👑 Yönetici yap** ile yöneticiliği başkasına devredebilir. Eski anahtar geçersiz olur, yenisi sadece yeni yöneticinin tarayıcısına gider.
- Yönetici **Kişiler** listesinden PC kullanıcılarına **Kontrol ver / Geri al** yapabilir. Telefondakiler her zaman sadece izler.
- **🔒 Kilit:** Kontrol izni olan biri basınca kimsenin fare ve klavyesi sanal tarayıcıya geçmez, basan kişi dahil. Sunucu Hyperbeam'den `control` rolünü geri alır, sayfa da kendi tarafında girdiyi engeller. Tekrar basınca açılır.
- **⏻ Odayı kapat:** Sadece yöneticide görünür; sunucu da başkasından gelen isteği reddeder. Oda herkes için kapanır, VM silinir.
- Yönetici sayfayı ya da tarayıcıyı kapatırsa ve `HOST_GRACE_SECONDS` (45 sn) içinde geri dönmezse oda kapanır. Sayfa yenilemede yöneticilik korunur.
- Oda oluşturma şifresine IP başına 10 dakikada en fazla 5 yanlış deneme yapılabilir.

### Gecikme ve senkron optimizasyonları
- **İzleyiciler aynı anı görür:** Her tarayıcı 2 sn'de bir gecikmesini ölçer: WebRTC `getStats` ile RTT/2 ve `jitterBufferMinimumDelay`. Sunucu senkron grubundaki en yavaş kişiyi bulur, diğerlerine WebRTC `jitterBufferTarget` ile ek tampon verdirir. Testte 600 ms'lik bağlantı farkı ~15 ms'ye indi.
- **Senkron grubu:** Kontrolü olmayan herkes. Kontrol eden kişi, fare ve klavyesi gecikmesin diye hızlı kalır. **🔒 Kilit (film modu)** açıkken kontrol eden de gruba girer.
- En kötü bağlantı herkesi en fazla 3 sn bekletebilir (`SYNC_MAX_MS`). İzleyicilerde akıcılık için en az 120 ms tampon bırakılır.
- **İmleç:** Sanal makinenin imleci (`hide_cursor`) kapalı, çünkü görüntüyle birlikte geldiği için gecikmeli görünüyordu. Kontrol eden kendi gerçek imlecini anında görür. Diğerleri kontrol edenin imlecini isim etiketiyle görür (`cursor_data` rolü + `onCursor`). Bu imleç de görüntüyle aynı anda görünsün diye tampon kadar geciktirilir.
- Kişiler listesinde herkesin yaklaşık ekran gecikmesi (⏱ ms) görünür.
- `jitterBufferTarget` desteklemeyen tarayıcılar (bazı Safari sürümleri) kendilerini geciktiremez. Yine de gecikmelerini bildirirler, diğerleri onlara göre ayarlanır.

### Dakika (kota) koruması
1. Odada kimse kalmayınca `EMPTY_GRACE_SECONDS` (60 sn) sonra sunucu VM'i `DELETE` eder.
2. Sunucu çökse bile Hyperbeam `timeout.offline` (120 sn): bağlı kimse yoksa VM kendiliğinden kapanır.
3. `timeout.inactive` (45 dk): son mouse/klavye girdisinden beri geçen süre. Bitmeden 2 dk önce ekranda "Hâlâ izliyor musun?" çıkar, tek dokunuşla süre sıfırlanır.
4. `timeout.absolute` (5 saat): kesin üst sınır.
5. `MAX_ROOMS` (2): aynı anda açık VM sınırı. `CREATE_PIN` verirsen linki bilen herkes oda açamaz. **Herkese açık deploy'da `CREATE_PIN` koyman önerilir.**

Kullanımını Hyperbeam panelinden ya da `GET /v0/vm/usage` ile takip edebilirsin.

## Telefonda izleme
- Linke dokun → **"Dokun ve izlemeye başla"**. Bu dokunuşla birlikte ses açılır, tam ekran olunur, yatay moda geçilir ve ekran kilidi kapanır.
- Telefonu yan çevirince otomatik tam ekran olur. Tarayıcı izin vermezse video yine sayfayı kaplar.
- Kontroller 3,5 sn sonra gizlenir. Ekrana dokununca geri gelir.
- **iPhone:** Safari sayfayı tam ekran yapamıyor ve yönü kilitleyemiyor. Telefon dik dururken (dikey kilit açık olsa bile) ⛶ ya da başlangıç dokunuşu görüntüyü CSS ile 90° çevirip tüm ekrana yayar; telefon gerçekten yan çevrilince bu çevirme kendiliğinden kalkar. 📺 düğmesi iOS'un kendi video tam ekranını açar (Safari çubukları tamamen kaybolur, sohbet görünmez). Safari, Fullscreen API'yi sadece `<video>` için destekliyor. En iyi deneyim için Safari'de **Paylaş → Ana Ekrana Ekle**, sonra uygulamayı ana ekrandan aç. Böylece adres çubuğu olmadan tam ekran açılır. Ayrıca 📺 düğmesi iOS'un kendi video tam ekranını dener.

## Masaüstü uygulaması (Steam Deck / Linux)

Masaüstündeki ya da uygulama menüsündeki **İzleme Partisi** simgesine çift tıkla:
1. İlk açılışta Hyperbeam API key'ini sorar ve `.env`'e kaydeder (dosya izni 600).
2. Gerekirse paketleri kurar, kaynak değiştiyse arayüzü yeniden derler.
3. Sunucuyu başlatır ve Firefox'ta `http://<LAN-IP>:3000` adresini açar.
4. Terminal penceresini kapatınca sunucu durur ve açık sanal tarayıcılar silinir.

Başlatıcı: `baslat.sh`. Kısayollar: `~/Desktop/İzleme Partisi.desktop`, `~/.local/share/applications/izleme-partisi.desktop`.

## Yerelde çalıştırma

Node 20+ gerekir. Bu makinede Node `~/.local/node` dizininde kurulu:
```bash
export PATH=$HOME/.local/node/bin:$PATH   # kalıcı olsun istersen ~/.bashrc'ye ekle
cd ~/WatchParty
cp .env.example .env      # HYPERBEAM_API_KEY'i yaz
npm install
```

**Hızlı test (tek port):**
```bash
npm run build && npm start      # http://localhost:3000
```
Telefondan aynı Wi-Fi ile `http://<PC-IP>:3000` adresine gir. PC'de de bu IP adresini kullan, yoksa paylaşılan link `localhost` olur ve telefonda açılmaz. IP'yi öğrenmek için: `ip -4 addr | grep inet`.

> Not: Düz HTTP'de video, ses ve tam ekran çalışır. Wake Lock, link kopyalama, Web Share ve PWA kurulumu ise **HTTPS ister**. Tam deneyim için deploy et.

**Geliştirme (hot reload):** `npm run dev`. Vite 5173 portunda çalışır ve `/api` ile `/socket.io` isteklerini 3000 portuna yönlendirir.

## Deploy (HTTPS)

> Odalar sunucu belleğinde tutulur: **tek instance** çalıştır (ölçekleme yok).

### Render (en kolayı, ücretsiz plan)
1. Projeyi GitHub'a yükle (`.env` zaten `.gitignore`'da).
2. Render → **New → Blueprint** → repoyu seç. `render.yaml` okunur.
3. İstendiğinde `HYPERBEAM_API_KEY`'i (ve istersen `CREATE_PIN`'i) gir → **Apply**.
4. `https://<ad>.onrender.com` hazır.
   Ücretsiz plan 15 dk boşta kalınca uyur; ilk açılış ~30-60 sn sürebilir.

### Railway
1. Railway → **New Project → Deploy from GitHub repo**. `Dockerfile` otomatik kullanılır.
2. **Variables** bölümüne `HYPERBEAM_API_KEY` (ve `CREATE_PIN`) ekle.
3. **Settings → Networking → Generate Domain**.

### Fly.io
```bash
fly launch --no-deploy            # fly.toml'daki app adını günceller
fly secrets set HYPERBEAM_API_KEY=... CREATE_PIN=...
fly deploy
fly scale count 1
```

## Sanal tarayıcının konumu ve eklentiler
- **Konum:** Oda oluştururken Avrupa / Kuzey Amerika / Asya seçilir. Sanal tarayıcı o bölgedeki sunucudan internete çıkar, yani senin bulunduğun ülkedeki erişim engelleri onu etkilemez. Avrupa, Türkiye'ye en yakın ve en akıcı seçenektir.
- **Eklenti (ör. VPN):** `extensions/` klasörüne açılmış bir eklenti klasörü, `.zip` ya da `.crx` koy. Her yeni odada otomatik yüklenir. Hyperbeam sınırı: tek eklenti, en fazla 1 MB. Ayrıntılar `extensions/README.md` içinde.
- Her oda temiz bir tarayıcıyla açılır, bu yüzden eklentide hesap gerekiyorsa her odada yeniden giriş yapılır.

## Ayarlar (`.env`)
Hepsi `.env.example` içinde açıklamalı: `HB_START_URL`, `HB_REGION` (`EU`/`NA`/`AS`), `HB_FPS`, timeout'lar, `MAX_ROOMS`, `CREATE_PIN`, `EMPTY_GRACE_SECONDS`.

## Yol haritası
- [x] Aşama 1: Oda oluştur/katıl, link/QR paylaşımı, PC kontrol, mobil izleyici, tam ekran, yatay mod, Wake Lock, ses, PWA
- [x] Aşama 2: Sohbet (video üstünde panel + panel kapalıyken baloncuklar), kişi listesi (📱/💻, kontrol kimde), yeniden bağlanma (geçmiş ve kontrol geri gelir)
