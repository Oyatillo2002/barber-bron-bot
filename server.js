require('dotenv').config();
const express = require('express');
const CryptoJS = require('crypto-js');
const path = require('path');

const app = express();
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;
const PORT = process.env.PORT || 3000;

// Ustalarning Telegram ID'lari, masalan: {"Usta Ali":"123456789","Usta Vali":"987654321"}
let MASTER_IDS = {};
try {
  MASTER_IDS = JSON.parse(process.env.MASTER_IDS || '{}');
} catch (e) {
  console.error('MASTER_IDS JSON noto\'g\'ri:', e.message);
}

const TZ = '+05:00'; // Toshkent vaqti

// ===== SAQLASH (Upstash, sozlanmagan bo'lsa xotirada) =====
let redis = null;
const mem = new Map();
const memSets = new Map();

if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
  const { Redis } = require('@upstash/redis');
  redis = new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
  });
  console.log('✅ Redis (Upstash) ulandi');
} else {
  console.log('⚠️  Redis sozlanmagan — in-memory fallback');
}

const store = {
  async get(key) {
    if (redis) return redis.get(key);
    return mem.has(key) ? mem.get(key) : null;
  },
  // Faqat yo'q bo'lsa yozadi (slot band qilish uchun)
  async setNX(key, value, ttl) {
    if (redis) return (await redis.set(key, value, { nx: true, ex: ttl })) === 'OK';
    if (mem.has(key)) return false;
    mem.set(key, value);
    return true;
  },
  async del(key) {
    if (redis) return redis.del(key);
    mem.delete(key);
  },
  async sadd(key, member) {
    if (redis) return redis.sadd(key, member);
    if (!memSets.has(key)) memSets.set(key, new Set());
    memSets.get(key).add(member);
  },
  async srem(key, member) {
    if (redis) return redis.srem(key, member);
    if (memSets.has(key)) memSets.get(key).delete(member);
  },
  async smembers(key) {
    if (redis) return (await redis.smembers(key)) || [];
    return memSets.has(key) ? [...memSets.get(key)] : [];
  },
};

// Bron muddati: slot vaqtidan 1 kun keyin (24 soatlik xato tuzatildi)
function ttlUntilSlot(date, time) {
  const end = new Date(`${date}T${time}:00${TZ}`).getTime();
  const secs = Math.floor((end - Date.now()) / 1000) + 86400;
  return Math.max(secs, 3600);
}

function slotEnd(date, time) {
  return new Date(`${date}T${time}:00${TZ}`).getTime() + 60 * 60 * 1000;
}

// ===== TELEGRAM INITDATA =====
function verifyInitData(initData) {
  if (!initData) return false;
  if (process.env.SKIP_INITDATA === 'true' && process.env.NODE_ENV !== 'production') {
    return true;
  }
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return false;

    params.delete('hash');

    const dataCheckString = Array.from(params.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');

    const secret = CryptoJS.HmacSHA256(BOT_TOKEN, 'WebAppData');
    const computedHash = CryptoJS.HmacSHA256(dataCheckString, secret).toString();

    return computedHash === hash;
  } catch (e) {
    console.error('verifyInitData error:', e);
    return false;
  }
}

// initData ichidagi foydalanuvchi (faqat tekshiruvdan o'tgandan keyin chaqiring)
function getUser(initData) {
  try {
    const user = new URLSearchParams(initData).get('user');
    if (!user) return null;
    const u = JSON.parse(user);
    return u && u.id ? { id: String(u.id), name: u.first_name || '' } : null;
  } catch (e) {
    return null;
  }
}

// Foydalanuvchi usta ekanini aniqlaydi: qaysi usta nomi
function masterNameFor(userId) {
  return Object.keys(MASTER_IDS).find((name) => String(MASTER_IDS[name]) === String(userId)) || null;
}

// Admin: ADMIN_CHAT_ID (shaxsiy chatda chat ID = user ID)
function isAdmin(userId) {
  return !!ADMIN_CHAT_ID && String(ADMIN_CHAT_ID) === String(userId);
}

async function notify(chatId, text) {
  if (!BOT_TOKEN || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
  } catch (e) {
    console.error('notify:', e.message);
  }
}

// ===== API ROUTELARI (STATIC DAN OLDIN!) =====
app.get('/api/health', (req, res) => res.json({ ok: true, redis: !!redis }));

app.get('/api/slots/:date/:master', async (req, res) => {
  try {
    const { date, master } = req.params;
    const slots = [];
    for (let h = 9; h < 20; h++) {
      const time = `${String(h).padStart(2, '0')}:00`;
      const booked = (await store.get(`slot:${date}:${time}:${master}`)) !== null;
      slots.push({ time, booked });
    }
    res.json({ slots });
  } catch (e) {
    console.error('slots:', e);
    res.status(500).json({ error: 'Slotlar yuklashda xato: ' + e.message });
  }
});

app.post('/api/booking', async (req, res) => {
  try {
    const { initData, service, master, date, time, clientName, clientPhone } = req.body;

    if (!verifyInitData(initData)) {
      return res.status(403).json({ error: 'InitData tekshiruvi o\'tmadi. Mini App ni Telegram ICHIDA oching.' });
    }
    const user = getUser(initData);
    if (!user) {
      return res.status(403).json({ error: 'Foydalanuvchi aniqlanmadi.' });
    }

    const key = `slot:${date}:${time}:${master}`;
    const booking = {
      id: key,
      date,
      time,
      master,
      service,
      clientId: user.id,
      clientName,
      clientPhone,
      createdAt: Date.now(),
    };

    const locked = await store.setNX(key, JSON.stringify(booking), ttlUntilSlot(date, time));
    if (!locked) return res.status(409).json({ error: 'Bu vaqt allaqachon band!' });

    await store.sadd(`user:${user.id}:bookings`, key);
    await store.sadd(`master:${master}:bookings`, key);
    await store.sadd('all:bookings', key);

    const msg = `🆕 Yangi buyurtma!\n\n👤 ${clientName}\n📞 ${clientPhone}\n💇 ${service}\n👨‍🎨 ${master}\n📅 ${date} ⏰ ${time}`;
    await notify(ADMIN_CHAT_ID, msg);
    const masterChat = MASTER_IDS[master];
    if (masterChat) await notify(masterChat, msg);

    res.json({ success: true });
  } catch (e) {
    console.error('booking:', e);
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

// Foydalanuvchining kelgusi bronlari: mijoz sifatida o'zinikini, usta sifatida o'ziga kelganlarni
app.post('/api/my-bookings', async (req, res) => {
  try {
    const { initData } = req.body;
    if (!verifyInitData(initData)) {
      return res.status(403).json({ error: 'InitData tekshiruvi o\'tmadi.' });
    }
    const user = getUser(initData);
    if (!user) return res.status(403).json({ error: 'Foydalanuvchi aniqlanmadi.' });

    const now = Date.now();
    const bookings = [];

    const collect = async (setKey, role) => {
      for (const key of await store.smembers(setKey)) {
        const raw = await store.get(key);
        if (raw === null) {
          // Muddati tugagan yoki o'chirilgan bron: ro'yxatdan olib tashlaymiz
          await store.srem(setKey, key);
          continue;
        }
        const b = JSON.parse(raw);
        if (slotEnd(b.date, b.time) < now) continue;
        bookings.push({
          id: b.id,
          date: b.date,
          time: b.time,
          master: b.master,
          service: b.service,
          role,
          clientName: role !== 'client' ? b.clientName : undefined,
          clientPhone: role !== 'client' ? b.clientPhone : undefined,
        });
      }
    };

    if (isAdmin(user.id)) {
      await collect('all:bookings', 'admin');
    } else {
      await collect(`user:${user.id}:bookings`, 'client');
      const myMaster = masterNameFor(user.id);
      if (myMaster) await collect(`master:${myMaster}:bookings`, 'master');
    }

    bookings.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    res.json({ bookings });
  } catch (e) {
    console.error('my-bookings:', e);
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

// Bronni bekor qilish: faqat bron egasi (mijoz) yoki o'sha usta
app.post('/api/booking/cancel', async (req, res) => {
  try {
    const { initData, id } = req.body;
    if (!verifyInitData(initData)) {
      return res.status(403).json({ error: 'InitData tekshiruvi o\'tmadi.' });
    }
    const user = getUser(initData);
    if (!user) return res.status(403).json({ error: 'Foydalanuvchi aniqlanmadi.' });

    if (typeof id !== 'string' || !id.startsWith('slot:')) {
      return res.status(400).json({ error: 'Noto\'g\'ri bron.' });
    }

    const raw = await store.get(id);
    if (raw === null) return res.status(404).json({ error: 'Bron topilmadi yoki allaqachon bekor qilingan.' });
    const b = JSON.parse(raw);

    const admin = isAdmin(user.id);
    const isClient = String(b.clientId) === user.id;
    const isMaster = MASTER_IDS[b.master] !== undefined && String(MASTER_IDS[b.master]) === user.id;
    if (!admin && !isClient && !isMaster) {
      return res.status(403).json({ error: 'Bu bronni bekor qilish huquqingiz yo\'q.' });
    }

    await store.del(id);
    await store.srem(`user:${b.clientId}:bookings`, id);
    await store.srem(`master:${b.master}:bookings`, id);
    await store.srem('all:bookings', id);

    const details = `👤 ${b.clientName}\n📞 ${b.clientPhone}\n💇 ${b.service}\n👨‍🎨 ${b.master}\n📅 ${b.date} ⏰ ${b.time}`;

    if (admin) {
      // Admin o'chirsa: faqat adminga xabar
      await notify(ADMIN_CHAT_ID, `❌ Bron admin tomonidan bekor qilindi\n\n${details}`);
    } else if (isMaster) {
      // Usta o'chirsa: adminga, mijozga va o'sha ustaning o'ziga xabar
      const text = `❌ Bron usta tomonidan bekor qilindi\n\n${details}`;
      await notify(ADMIN_CHAT_ID, text);
      await notify(b.clientId, `Afsus, ustangiz ${b.date} ${b.time} dagi bronni bekor qildi. Iltimos, boshqa vaqt tanlang.`);
      await notify(user.id, text);
    } else {
      // Mijoz o'chirsa: adminga va usta(lar)ga xabar
      const text = `❌ Bron mijoz tomonidan bekor qilindi\n\n${details}`;
      await notify(ADMIN_CHAT_ID, text);
      if (MASTER_IDS[b.master]) await notify(MASTER_IDS[b.master], text);
    }

    res.json({ success: true });
  } catch (e) {
    console.error('cancel:', e);
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

// ===== STATIC (ENG OXIRIDA!) =====
app.use(express.static(path.join(__dirname, 'public')));

// ===== EXPORT =====
module.exports = app;

if (require.main === module) {
  app.listen(PORT, () => console.log(`🚀 http://localhost:${PORT}`));
}
