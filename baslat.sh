#!/usr/bin/env bash
# İzleme Partisi başlatıcı: gerekirse API key sorar, derler, sunucuyu başlatır ve tarayıcıda açar.
set -u
cd "$(dirname "$(readlink -f "$0")")"
export PATH="$HOME/.local/node/bin:$PATH"
PORT="${PORT:-3000}"

hata() { kdialog --title "İzleme Partisi" --error "$1" 2>/dev/null || echo "HATA: $1"; read -rp "Kapatmak için Enter…"; exit 1; }

command -v node >/dev/null || hata "Node.js bulunamadı (~/.local/node)."

lan_ip() { ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p'; }
ac() {
  local ip; ip="$(lan_ip)"
  # PC'de de LAN IP ile aç ki paylaşılan link/QR telefonda çalışsın
  xdg-open "http://${ip:-localhost}:$PORT/" >/dev/null 2>&1 &
}

# Zaten çalışıyorsa sadece aç
if curl -fsS -m 2 "http://localhost:$PORT/healthz" >/dev/null 2>&1; then
  ac; exit 0
fi

# API key
if ! grep -qE '^HYPERBEAM_API_KEY=.+' .env 2>/dev/null; then
  KEY="$(kdialog --title "İzleme Partisi — ilk kurulum" --password $'Hyperbeam API key\'ini yapıştır:\n(hyperbeam.com/dashboard — sadece bu bilgisayarda .env dosyasında saklanır)')" || exit 0
  KEY="$(printf '%s' "$KEY" | tr -d '[:space:]')"
  [ -n "$KEY" ] || hata "API key boş olamaz."
  [ -f .env ] || cp .env.example .env
  { printf 'HYPERBEAM_API_KEY=%s\n' "$KEY"; grep -v '^HYPERBEAM_API_KEY=' .env; } > .env.tmp && mv .env.tmp .env
  chmod 600 .env
fi

# Bağımlılıklar / derleme (kaynak değiştiyse yeniden derle)
[ -d node_modules ] || { echo "Paketler kuruluyor…"; npm install || hata "npm install başarısız."; }
if [ ! -f dist/index.html ] || [ -n "$(find client vite.config.js -newer dist/index.html -print -quit)" ]; then
  echo "Arayüz derleniyor…"; npm run build || hata "Derleme başarısız."
fi

echo
echo "  İzleme Partisi çalışıyor:  http://$(lan_ip):$PORT"
echo "  Telefonlar aynı Wi-Fi'da olmalı."
echo "  KAPATMAK için bu pencereyi kapat (açık odalar ve sanal tarayıcılar da kapanır)."
echo

( for _ in $(seq 1 40); do
    curl -fsS -m 1 "http://localhost:$PORT/healthz" >/dev/null 2>&1 && { ac; exit 0; }
    sleep 0.25
  done ) &

node --env-file-if-exists=.env server/index.js
kod=$?
# 0 = normal kapanış, 129/130/143 = pencere kapatıldı / Ctrl+C
case $kod in 0|129|130|143) ;; *) echo; echo "Sunucu hata ile durdu (kod $kod)."; read -rp "Kapatmak için Enter…" ;; esac
