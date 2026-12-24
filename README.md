# Barber Bron Bot

Telegram bot va mini app orqali soch olish/soqol olish xizmatiga onlayn bron qilish tizimi.

## Ishga tushirish

1. `npm install`
2. `.env.example` dan `.env` yarating va qiymatlarni to'ldiring.
3. `npm start` (lokal) yoki Vercel'ga deploy.
4. Testlar: `npm test` (Telegram va Redis'siz ishlaydi).

## Muhit o'zgaruvchilari

| Nom | Vazifasi |
| --- | --- |
| `BOT_TOKEN` | Telegram bot tokeni |
| `ADMIN_CHAT_ID` | Admin Telegram ID |
| `MASTER_IDS` | Ustalar JSON: `{"Usta Ali":"123456"}` |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Ma'lumot saqlash |
| `APP_URL` | Mini app manzili |
| `CRON_SECRET` | Vercel Cron so'rovlarini himoyalash (majburiy) |
| `CANCEL_CUTOFF_HOURS` | Mijoz bron boshlanishidan necha soat oldin o'zgartira/bekor qila oladi (standart 2) |

## Biznes qoidalari

- Ish vaqti 09:00–19:00. Boshlanish vaqtlari har 30 daqiqada (09:00, 09:30, ...).
- Xizmat davomiyligi slotlarni band qiladi: 30 daqiqalik xizmat 1 ta slot, 50 daqiqalik 2 ta slot.
- Mijoz kuniga 1 ta bron qila oladi va bronini kuniga 1 marta tahrirlay oladi.
- Mijoz bronni boshlanishidan `CANCEL_CUTOFF_HOURS` soat oldin bekor qila/tahrirlay olmaydi. Keyin ustaga murojaat qiladi.
- Admin cheklovsiz bron qiladi, istalgan bronni tahrirlaydi, bekor qiladi va boshqa ustaga o'tkazadi.
- O'tkazishda mijozdan tasdiqlash so'ralmaydi, faqat xabar yuboriladi.
- Bron vaqti boshlangach admin yoki usta "Kelmadi" deb belgilashi mumkin. 3 marta kelmagan mijoz yangi bron qila olmaydi, admin hisobni tozalashi mumkin.
- To'lov hozircha faqat naqd. Onlayn to'lov keyinroq qo'shiladi.
- Ustani o'chirish uchun uning kelajakdagi bronlari bo'lmasligi kerak.
- Kunlik eslatma: har kuni 07:00 (Toshkent) bugungi bronlar mijozlarga va ustalarga yuboriladi.

## Shaxsiy ma'lumotlar

- Saqlanadigan ma'lumotlar: mijoz ismi, telefon raqami, Telegram ID va username, bron tafsilotlari, "kelmadi" hisobi.
- Ko'rish huquqi: mijoz faqat o'z bronlarini ko'radi. Usta o'ziga tegishli bronlardagi mijoz ismi va telefonini ko'radi. Admin hammasini ko'radi.
- Muddat: bron Redis'da bron vaqtidan keyin taxminan 1 kun saqlanadi, keyin avtomatik o'chadi.
- "Kelmadi" hisobi 365 kun saqlanadi, keyin o'chadi yoki admin tozalaydi.

## Kunlik zaxira

- Har kuni 08:00 (Toshkent) barcha bronlar, ustalar, xizmatlar va "kelmadi" hisoblari shifrlanib, private Telegram kanaliga yuboriladi.
- Sozlash: kanal yarating, botni admin qiling, kanal ID sini `BACKUP_CHAT_ID` ga, uzun tasodifiy kalitni `BACKUP_KEY` ga yozing. Kalitni yo'qotmang: u bo'lmasa zaxirani ochib bo'lmaydi.
- Ochish: `BACKUP_KEY=... node scripts/decrypt-backup.js backup-2026-12-25.enc.txt > backup.json`
- Cheklov: "kelmadi" hisobi faqat hozirgi bronlari bor mijozlar uchun saqlanadi.
- Tiklash qo'lda bajariladi. Avtomatik tiklash yo'q.
