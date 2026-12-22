# PatronEditLo

Node.js sunucusu, SQLite veritabanı ve sunucu tarafında korunan oturum/üyelik sistemi.

## Çalıştırma

Node.js 22.13 veya üzerini kullanın.

```sh
npm start
```

Tarayıcıda http://127.0.0.1:3000 adresini açın.

### Ortam Değişkenleri

| Değişken | Varsayılan | Açıklama |
| --- | --- | --- |
| `PORT` | `3000` | Sunucunun dinleyeceği port. |
| `HOST` | `127.0.0.1` | Dinleme adresi. Sunucuda yayına alırken `0.0.0.0` verin (HTTPS reverse proxy arkasında çalıştırın). |
| `OWNER_EMAIL` | `patroneditlo@gmail.com` | `/api/admin/users` listesini görebilecek sahip e-postası. |
| `COOKIE_SECURE` | `0` (`NODE_ENV=production` ise aktif) | `1` yapıldığında oturum çerezi yalnızca HTTPS üzerinden gönderilir. |
| `TRUST_PROXY` | `0` | Reverse proxy (Nginx, Cloudflare vb.) arkasındaysa `1` yapın. |

## Güvenlik Özellikleri

* **Gerçek sunucu tarafı giriş kapısı:** Oturum açılmadan `GET /` yalnızca giriş/kayıt sayfasını döner; ana araçlar ve `/api/site` içeriği gönderilmez (F12 ile atlatılamaz).
* **Güvenli şifre saklama:** Şifreler `crypto.scrypt` + kullanıcıya özel rastgele salt ile hash'lenerek SQLite'ta tutulur, `crypto.timingSafeEqual` ile doğrulanır.
* **Güvenli oturumlar:** Rastgele 32 byte token üretilir, veritabanında yalnızca **SHA-256 hash'i** saklanır, tarayıcıya `HttpOnly; SameSite=Lax` çerezi olarak verilir.
* **Yetki ve hız sınırı:** `/api/admin/users` yalnızca `OWNER_EMAIL` hesabına açıktır (`403`). Giriş ve kayıt uçlarında hız sınırı (`429`), istek boyutu sınırı (`413`) ve `Origin` CSRF kontrolü vardır.
* **Eski Firebase projesi:** Artık site tarafından kullanılmıyor. Eski projeniz açıksa [firestore.rules](firestore.rules) dosyasındaki kuralları Firebase Console'a uygulayın.

## İçerik Yönetimi

İlk çalıştırmada `site-content.json` verileri `data/site.sqlite` dosyasına aktarılır.

* JSON'u düzenleyip veritabanına aktarmak için: `npm run content:import`
* Veritabanındaki içeriği JSON'a almak için: `npm run content:export`

## Test

```sh
npm test
```

HTML/JS sözdizimini, veritabanını, şifre hash'lemesini, oturum korumasını ve yetki kontrollerini uçtan uca test eder.
# Vokal ayırma ve önizleme

Vokal ve müzik sonuçları sayfada ayrı ayrı dinlenebilir. Beğenilen sonuç WAV olarak indirilebilir.

## Demucs ile yapay zekâ ayrımı

Sunucuda Python, FFmpeg ve Demucs bulunursa site Demucs seçeneğini açar. İlk çalıştırmada model ağırlıkları internetten indirilebilir. `htdemucs_ft` işlemi özellikle CPU üzerinde uzun sürebilir.

Windows PowerShell örneği

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install demucs
$env:DEMUCS_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
npm start
```

FFmpeg ayrıca kurulu olmalı ve `ffmpeg` komutu çalışmalıdır. Kurulumdan sonra sunucuyu yeniden başlatın. Model seçildiğinde ses sunucuya gönderilir. Tarayıcı yöntemi dosyayı cihazda işler ve stereo kayıt gerektirir.

Demucs kurulumu için [resmî proje rehberine](https://github.com/facebookresearch/demucs) bakın.

