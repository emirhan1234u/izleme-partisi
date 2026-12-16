# Eklenti klasörü

Buraya koyduğun Chrome eklentisi her yeni odada sanal tarayıcıya otomatik yüklenir.

- Açılmış eklenti klasörü (içinde `manifest.json` olan), `.zip` ya da `.crx` olabilir.
- Hyperbeam sınırı: **tek eklenti**, en fazla **1 MB**.
- Birden fazla koyarsan `.env` içinde `HB_EXTENSION=klasör-adı` ile hangisinin yükleneceğini seç.
- Sunucuyu yeniden başlatmaya gerek yok; bir sonraki oda oluşturulurken okunur.
