require('dotenv').config();
const express = require('express');
const CryptoJS = require('crypto-js');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;
const PORT = process.env.PORT || 3000;
const APP_URL = process.env.APP_URL || 'https://barber-bron-bot.vercel.app';
const TZ = '+05:00'; // Toshkent vaqti

// Ustalar: {"Usta Ali":"8241477181"}
let MASTER_IDS = {};
try {
  MASTER_IDS = JSON.parse(process.env.MASTER_IDS || '{}');
} catch (e) {
  console.error('MASTER_IDS JSON noto\'g\'ri:', e.message);
}

// Telegram webhook'ni tekshirish uchun maxfiy qiymat (BOT_TOKEN'dan olinadi)
const WEBHOOK_SECRET = BOT_TOKEN
  ? crypto.createHash('sha256').update(BOT_TOKEN).digest('hex').slice(0, 32)
  : null;

// ===== SAQLASH (Upstash, sozlanmagan bo'lsa xotirada) =====
let redis = null;
const mem = new Map();
const memSets = new Map();
const memHash = new Map();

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
  async setNX(key, value, ttl) {
    if (redis) return (await redis.set(key, value, { nx: true, ex: ttl })) === 'OK';
    if (mem.has(key)) return false;
    mem.set(key, value);
    return true;
  },
  async incr(key, ttl) {
    if (redis) {
      const n = await redis.incr(key);
      if (n === 1) await redis.expire(key, ttl);
      return n;
    }
    const n = (mem.get(key) || 0) + 1;
    mem.set(key, n);
    return n;
  },
  async decr(key) {
    if (redis) return redis.decr(key);
    const n = (mem.get(key) || 0) - 1;
    mem.set(key, n);
    return n;
  },
  async hset(key, field, value) {
    if (redis) return redis.hset(key, { [field]: value });
    if (!memHash.has(key)) memHash.set(key, new Map());
    memHash.get(key).set(field, value);
  },
  async hgetall(key) {
    if (redis) return (await redis.hgetall(key)) || {};
    return Object.fromEntries(memHash.get(key) || []);
  },
  async set(key, value, ttl) {
    if (redis) return redis.set(key, value, { ex: ttl });
    mem.set(key, value);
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

// Upstash JSON qiymatni o'zi obyektga aylantirishi mumkin, shuning uchun ikkala holatni ham qabul qilamiz
function parseStored(raw) {
  if (raw === null || raw === undefined) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

async function loadBooking(key) {
  if (typeof key !== 'string' || !key.startsWith('slot:')) return null;
  return parseStored(await store.get(key));
}

function ttlUntilSlot(date, time) {
  const end = new Date(`${date}T${time}:00${TZ}`).getTime();
  const secs = Math.floor((end - Date.now()) / 1000) + 86400;
  return Math.max(secs, 3600);
}

function slotEnd(date, time) {
  return new Date(`${date}T${time}:00${TZ}`).getTime() + 60 * 60 * 1000;
}

function todayTashkent() {
  return new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);
}

// ===== ROLLAR =====
function isAdmin(userId) {
  return !!ADMIN_CHAT_ID && String(ADMIN_CHAT_ID) === String(userId);
}

// Ustalar: env (MASTER_IDS) + admin qo'shgan ustalar (Redis). Bo'sh qiymat = o'chirilgan.
async function getMasters() {
  const merged = { ...MASTER_IDS, ...(await store.hgetall('masters')) };
  const out = {};
  for (const [name, id] of Object.entries(merged)) {
    if (id) out[name] = String(id);
  }
  return out;
}

async function masterNameFor(userId) {
  const masters = await getMasters();
  return Object.keys(masters).find((name) => masters[name] === String(userId)) || null;
}

// Ism: faqat harflar va bo'shliq, 5 tadan 40 tagacha
function normalizeMasterName(raw) {
  const n = String(raw || '').trim().replace(/\s+/g, ' ');
  return /^[\p{L} ]{5,40}$/u.test(n) ? n : null;
}

// Kunlik limit: oddiy foydalanuvchi 1 ta, admin cheklanmagan (test uchun)
function maxPerDay(userId) {
  return isAdmin(userId) ? Infinity : 1;
}

// ===== INITDATA =====
const INITDATA_MAX_AGE = 24 * 60 * 60; // soniyada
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
    if (computedHash !== hash) return false;
    // Eskirgan initData qabul qilinmaydi (qayta ishlatishdan himoya)
    const age = Math.floor(Date.now() / 1000) - Number(params.get('auth_date'));
    return Number.isFinite(age) && age <= INITDATA_MAX_AGE;
  } catch (e) {
    console.error('verifyInitData error:', e);
    return false;
  }
}

function getUser(initData) {
  try {
    const user = new URLSearchParams(initData).get('user');
    if (!user) return null;
    const u = JSON.parse(user);
    return u && u.id ? { id: String(u.id), name: u.first_name || '', username: u.username || null } : null;
  } catch (e) {
    return null;
  }
}

// ===== VALIDATSIYA =====
// O'zbekiston mobil/shahar operator kodlari (+998 dan keyin)
const UZ_CODES = ['33','50','55','61','62','65','66','67','69','70','71','72','73','74','75','76','77','78','79','88','90','91','92','93','94','95','97','98','99'];

function normalizePhone(raw) {
  let d = String(raw || '').replace(/[\s\-()]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (/^\d{9}$/.test(d)) d = '998' + d;
  if (!/^998\d{9}$/.test(d)) return null;
  if (!UZ_CODES.includes(d.slice(3, 5))) return null;
  return '+' + d;
}

function normalizeName(raw) {
  const n = String(raw || '').trim().replace(/\s+/g, ' ');
  return n.length >= 2 && n.length <= 60 ? n : null;
}

// Boshlang'ich xizmatlar. Admin o'zgartirishlari Redis'dagi 'services' hash'ida saqlanadi
const DEFAULT_SERVICES = {
  1: { name: 'Soch olish', price: 50000, duration: 30 },
  2: { name: 'Soqol olish', price: 30000, duration: 20 },
  3: { name: 'Soch + soqol', price: 70000, duration: 50 },
};

// Bo'sh qiymat = o'chirilgan xizmat
async function getServices() {
  const merged = { ...DEFAULT_SERVICES, ...(await store.hgetall('services')) };
  return Object.entries(merged)
    .filter(([, v]) => v)
    .map(([id, v]) => ({ id, ...parseStored(v) }))
    .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}
// Ish vaqti: 09:00 dan 19:00 gacha
const WORK_HOURS = Array.from({ length: 11 }, (_, i) => `${String(i + 9).padStart(2, '0')}:00`);

// Xizmat, usta va soat ro'yxatda borligini tekshiradi; xato bo'lsa matn qaytaradi
function choiceError(services, masters, service, master, time) {
  if (!services.some((s) => s.name === service)) return 'Bunday xizmat yo\'q.';
  if (typeof master !== 'string' || !Object.hasOwn(masters, master)) return 'Bunday usta yo\'q.';
  if (!WORK_HOURS.includes(time)) return 'Ish vaqti 09:00 dan 19:00 gacha.';
  return null;
}

function validDateTime(date, time) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:00$/.test(time);
}

// Bron faqat kelajakdagi vaqt uchun (o'tgan sana/vaqt yo'q)
function isFutureSlot(date, time) {
  return new Date(`${date}T${time}:00${TZ}`).getTime() > Date.now();
}

// ===== TELEGRAM =====
async function sendTelegram(chatId, text, extra = {}) {
  if (!BOT_TOKEN || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, ...extra }),
    });
  } catch (e) {
    console.error('sendTelegram:', e.message);
  }
}

async function ensureWebhook() {
  if (!BOT_TOKEN) return;
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `${APP_URL}/api/telegram-webhook`,
        secret_token: WEBHOOK_SECRET,
        allowed_updates: ['message'],
      }),
    });
    console.log('setWebhook:', r.status);
  } catch (e) {
    console.error('setWebhook:', e.message);
  }
}

// Foydalanuvchi ko'ra oladigan bronlar: admin hammasini, usta o'ziga tegishlilarini, mijoz o'zinikini
async function visibleBookings(userId) {
  const admin = isAdmin(userId);
  const myMaster = await masterNameFor(userId);
  let keys;
  if (admin) {
    keys = await store.smembers('all:bookings');
  } else {
    keys = [...(await store.smembers(`user:${userId}:bookings`))];
    if (myMaster) keys.push(...(await store.smembers(`master:${myMaster}:bookings`)));
    keys = [...new Set(keys)];
  }

  const editUsed = !admin && (await store.get(`edit:${userId}:${todayTashkent()}`)) !== null;
  const now = Date.now();
  const out = [];

  for (const key of keys) {
    const b = await loadBooking(key);
    if (!b) {
      await store.srem('all:bookings', key);
      continue;
    }
    if (slotEnd(b.date, b.time) < now) continue;

    const own = String(b.clientId) === String(userId);
    const canDelete = admin || own || (myMaster !== null && b.master === myMaster);
    const canEdit = admin || (own && !editUsed);

    out.push({
      id: b.id,
      date: b.date,
      time: b.time,
      master: b.master,
      service: b.service,
      clientName: b.clientName,
      clientPhone: b.clientPhone,
      clientUsername: b.clientUsername || null,
      clientId: b.clientId,
      own,
      canEdit,
      canDelete,
      canTransfer: admin,
    });
  }

  out.sort((a, b) => (b.own - a.own) || (a.date + a.time).localeCompare(b.date + b.time));
  return {
    role: admin ? 'admin' : myMaster ? 'master' : 'client',
    bookings: out,
    editUsed,
  };
}

// ===== API (STATIC DAN OLDIN!) =====
app.get('/api/health', (req, res) => res.json({ ok: true, redis: !!redis }));

app.get('/api/slots/:date/:master', async (req, res) => {
  try {
    const { date, master } = req.params;
    const slots = [];
    for (const time of WORK_HOURS) {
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
    const M = await getMasters();
    const S = await getServices();
    const { initData, service, master, date, time, clientName, clientPhone } = req.body;

    if (!verifyInitData(initData)) {
      return res.status(403).json({ error: 'InitData tekshiruvi o\'tmadi. Mini App ni Telegram ICHIDA oching.' });
    }
    const user = getUser(initData);
    if (!user) return res.status(403).json({ error: 'Foydalanuvchi aniqlanmadi.' });

    const name = normalizeName(clientName);
    if (!name) return res.status(400).json({ error: 'Ismingizni to\'liq kiriting (kamida 2 harf).' });
    const phone = normalizePhone(clientPhone);
    if (!phone) return res.status(400).json({ error: 'Telefon raqam noto\'g\'ri. Masalan: +998 90 123 45 67' });
    if (!validDateTime(date, time) || !master || !service) {
      return res.status(400).json({ error: 'Xizmat, usta, sana yoki vaqt noto\'g\'ri.' });
    }
    const invalid = choiceError(S, M, service, master, time);
    if (invalid) return res.status(400).json({ error: invalid });
    if (!isFutureSlot(date, time)) {
      return res.status(400).json({ error: 'O\'tib ketgan sana yoki vaqtni bron qilib bo\'lmaydi.' });
    }

    if (M[master] !== undefined && String(M[master]) === user.id) {
      return res.status(403).json({ error: 'Usta o\'ziga o\'zi bron qila olmaydi.' });
    }

    // Kunlik limit: bron QILINGAN kun bo'yicha (sana tanlashdan qat'i nazar)
    const day = todayTashkent();
    const limitKey = `book:${user.id}:${day}`;
    const max = maxPerDay(user.id);
    // Avval hisoblagich oshiriladi (atomar), shunda parallel so'rovlar limitdan o'tolmaydi
    if ((await store.incr(limitKey, 86400 * 2)) > max) {
      await store.decr(limitKey);
      return res.status(403).json({
        error: 'Bugun siz allaqachon bron qilgansiz. Bir kunda faqat bitta bron qilish mumkin.',
      });
    }

    const key = `slot:${date}:${time}:${master}`;
    const booking = {
      id: key,
      date,
      time,
      master,
      service,
      clientId: user.id,
      clientUsername: user.username,
      clientName: name,
      clientPhone: phone,
      createdAt: Date.now(),
    };

    const locked = await store.setNX(key, JSON.stringify(booking), ttlUntilSlot(date, time));
    if (!locked) {
      await store.decr(limitKey);
      return res.status(409).json({ error: 'Bu vaqt allaqachon band!' });
    }

    await store.sadd(`user:${user.id}:bookings`, key);
    await store.sadd(`master:${master}:bookings`, key);
    await store.sadd('all:bookings', key);

    const msg = `🆕 Yangi buyurtma!\n\n👤 ${name}${user.username ? ' (@' + user.username + ')' : ''}\n🆔 ${user.id}\n📞 ${phone}\n💇 ${service}\n👨‍🎨 ${master}\n📅 ${date} ⏰ ${time}`;
    await sendTelegram(ADMIN_CHAT_ID, msg);
    if (M[master]) await sendTelegram(M[master], msg);

    res.json({ success: true });
  } catch (e) {
    console.error('booking:', e);
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

app.post('/api/my-bookings', async (req, res) => {
  try {
    const { initData } = req.body;
    if (!verifyInitData(initData)) {
      return res.status(403).json({ error: 'InitData tekshiruvi o\'tmadi.' });
    }
    const user = getUser(initData);
    if (!user) return res.status(403).json({ error: 'Foydalanuvchi aniqlanmadi.' });

    res.json(await visibleBookings(user.id));
  } catch (e) {
    console.error('my-bookings:', e);
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

app.post('/api/booking/cancel', async (req, res) => {
  try {
    const M = await getMasters();
    const { initData, id } = req.body;
    if (!verifyInitData(initData)) {
      return res.status(403).json({ error: 'InitData tekshiruvi o\'tmadi.' });
    }
    const user = getUser(initData);
    if (!user) return res.status(403).json({ error: 'Foydalanuvchi aniqlanmadi.' });

    const b = await loadBooking(id);
    if (!b) return res.status(404).json({ error: 'Bron topilmadi yoki allaqachon bekor qilingan.' });

    const admin = isAdmin(user.id);
    const own = String(b.clientId) === user.id;
    const isMaster = M[b.master] !== undefined && String(M[b.master]) === user.id;
    if (!admin && !own && !isMaster) {
      return res.status(403).json({ error: 'Bu bronni bekor qilish huquqingiz yo\'q.' });
    }

    await store.del(id);
    await store.srem(`user:${b.clientId}:bookings`, id);
    await store.srem(`master:${b.master}:bookings`, id);
    await store.srem('all:bookings', id);

    const details = `👤 ${b.clientName}\n📞 ${b.clientPhone}\n💇 ${b.service}\n👨‍🎨 ${b.master}\n📅 ${b.date} ⏰ ${b.time}`;

    if (admin) {
      await sendTelegram(ADMIN_CHAT_ID, `❌ Bron admin tomonidan bekor qilindi\n\n${details}`);
    } else if (isMaster) {
      const text = `❌ Bron usta tomonidan bekor qilindi\n\n${details}`;
      await sendTelegram(ADMIN_CHAT_ID, text);
      await sendTelegram(b.clientId, `Afsus, ustangiz ${b.date} ${b.time} dagi bronni bekor qildi. Iltimos, boshqa vaqt tanlang.`);
      await sendTelegram(user.id, text);
    } else {
      const text = `❌ Bron mijoz tomonidan bekor qilindi\n\n${details}`;
      await sendTelegram(ADMIN_CHAT_ID, text);
      if (M[b.master]) await sendTelegram(M[b.master], text);
    }

    res.json({ success: true });
  } catch (e) {
    console.error('cancel:', e);
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

// Bronni tahrirlash: faqat o'z bronini, kuniga bir marta
app.post('/api/booking/edit', async (req, res) => {
  try {
    const M = await getMasters();
    const S = await getServices();
    const { initData, id, service, master, date, time } = req.body;
    if (!verifyInitData(initData)) {
      return res.status(403).json({ error: 'InitData tekshiruvi o\'tmadi.' });
    }
    const user = getUser(initData);
    if (!user) return res.status(403).json({ error: 'Foydalanuvchi aniqlanmadi.' });

    const old = await loadBooking(id);
    if (!old) return res.status(404).json({ error: 'Bron topilmadi.' });
    const admin = isAdmin(user.id);
    if (!admin && String(old.clientId) !== user.id) {
      return res.status(403).json({ error: 'Faqat o\'z broningizni tahrirlay olasiz.' });
    }
    if (slotEnd(old.date, old.time) < Date.now()) {
      return res.status(403).json({ error: 'Bu bronning muddati o\'tgan.' });
    }

    const editKey = `edit:${user.id}:${todayTashkent()}`;
    if (!admin && (await store.get(editKey)) !== null) {
      return res.status(403).json({ error: 'Bugun bronni faqat bir marta tahrirlash mumkin.' });
    }

    if (!service || !master || !validDateTime(date, time)) {
      return res.status(400).json({ error: 'Ma\'lumotlar to\'liq emas.' });
    }
    const invalid = choiceError(S, M, service, master, time);
    if (invalid) return res.status(400).json({ error: invalid });
    if (!isFutureSlot(date, time)) {
      return res.status(400).json({ error: 'O\'tib ketgan sana yoki vaqtni tanlab bo\'lmaydi.' });
    }
    if (M[master] !== undefined && String(M[master]) === user.id) {
      return res.status(403).json({ error: 'Usta o\'ziga o\'zi bron qila olmaydi.' });
    }

    const newKey = `slot:${date}:${time}:${master}`;
    if (newKey !== id && (await store.get(newKey)) !== null) {
      return res.status(409).json({ error: 'Bu vaqt allaqachon band!' });
    }

    // Tahrirlash huquqi atomar band qilinadi: parallel so'rovlar ikkita bron yaratolmaydi
    if (!admin && !(await store.setNX(editKey, '1', 86400))) {
      return res.status(403).json({ error: 'Bugun bronni faqat bir marta tahrirlash mumkin.' });
    }

    await store.del(id);
    await store.srem(`user:${old.clientId}:bookings`, id);
    await store.srem(`master:${old.master}:bookings`, id);
    await store.srem('all:bookings', id);

    // Mijoz ma'lumotlari (ism, telefon, username) o'zgarmaydi
    const updated = { ...old, id: newKey, date, time, master, service, editedAt: Date.now() };
    const ok = await store.setNX(newKey, JSON.stringify(updated), ttlUntilSlot(date, time));
    if (!ok) {
      await store.setNX(id, JSON.stringify(old), ttlUntilSlot(old.date, old.time));
      await store.sadd(`user:${old.clientId}:bookings`, id);
      await store.sadd(`master:${old.master}:bookings`, id);
      await store.sadd('all:bookings', id);
      await store.del(editKey);
      return res.status(409).json({ error: 'Bu vaqt allaqachon band!' });
    }

    await store.sadd(`user:${old.clientId}:bookings`, newKey);
    await store.sadd(`master:${master}:bookings`, newKey);
    await store.sadd('all:bookings', newKey);

    const oldText = `${old.date} ${old.time} · ${old.service} · ${old.master}`;
    const newText = `${date} ${time} · ${service} · ${master}`;
    const who = `${old.clientName}${old.clientUsername ? ' (@' + old.clientUsername + ')' : ''}`;
    const text = `✏️ Bron tahrirlandi\n\n👤 ${who}\n📞 ${old.clientPhone}\nOldin: ${oldText}\nEndi: ${newText}`;
    await sendTelegram(ADMIN_CHAT_ID, text);
    if (M[master]) await sendTelegram(M[master], text);
    if (M[old.master] && old.master !== master) await sendTelegram(M[old.master], text);
    await sendTelegram(user.id, `✏️ Bron yangilandi: ${newText}`);
    if (admin && String(old.clientId) !== user.id) {
      await sendTelegram(old.clientId, `✏️ Bronngiz o'zgartirildi\n\nEndi: ${newText}`);
    }

    res.json({ success: true });
  } catch (e) {
    console.error('edit:', e);
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

// ===== ADMIN: USTALARNI BOSHQARISH =====
async function requireAdmin(req, res) {
  const { initData } = req.body || {};
  if (!verifyInitData(initData)) {
    res.status(403).json({ error: 'InitData tekshiruvi o\'tmadi.' });
    return null;
  }
  const user = getUser(initData);
  if (!user || !isAdmin(user.id)) {
    res.status(403).json({ error: 'Bu amal faqat admin uchun.' });
    return null;
  }
  return user;
}

// Ochiq ro'yxat: faqat ismlar (ID lar ko'rsatilmaydi)
app.get('/api/masters', async (req, res) => {
  try {
    res.json({ masters: Object.keys(await getMasters()) });
  } catch (e) {
    res.status(500).json({ error: 'Ustalarni yuklashda xato' });
  }
});

app.post('/api/admin/masters', async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const masters = await getMasters();
    res.json({ masters: Object.keys(masters).map(name => ({ name, telegramId: masters[name] })) });
  } catch (e) {
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

app.post('/api/admin/masters/add', async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const name = normalizeMasterName(req.body.name);
    if (!name) return res.status(400).json({ error: 'Usta ismi faqat harflardan iborat bo\'lishi va 5 tadan 40 tagacha belgi bo\'lishi kerak.' });
    const tgId = String(req.body.telegramId || '').trim();
    if (!/^\d{5,15}$/.test(tgId)) return res.status(400).json({ error: 'Telegram ID faqat raqamlardan iborat bo\'lishi kerak.' });

    const masters = await getMasters();
    if (masters[name]) return res.status(409).json({ error: 'Bu ism bilan usta allaqachon mavjud.' });
    if (Object.values(masters).includes(tgId)) return res.status(409).json({ error: 'Bu Telegram ID boshqa ustaga biriktirilgan.' });

    await store.hset('masters', name, tgId);
    await sendTelegram(tgId, `Siz "${name}" sifatida botga usta qilib qo'shildingiz. Botda /start yozing.`);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

app.post('/api/admin/masters/remove', async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const name = String(req.body.name || '');
    const masters = await getMasters();
    if (!masters[name]) return res.status(404).json({ error: 'Usta topilmadi.' });
    // Kelajakdagi bronlari bor usta o'chirilmaydi: aks holda mijozlar bundan xabarsiz qoladi
    const now = Date.now();
    let upcoming = 0;
    for (const key of await store.smembers(`master:${name}:bookings`)) {
      const b = await loadBooking(key);
      if (b && slotEnd(b.date, b.time) >= now) upcoming++;
    }
    if (upcoming > 0) {
      return res.status(409).json({ error: `Bu ustada ${upcoming} ta kelajakdagi bron bor. Avval ularni bekor qiling.` });
    }
    // Bo'sh qiymat bilan belgilaymiz (env dagi usta qaytib qo'shilmasligi uchun)
    await store.hset('masters', name, '');
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

// ===== XIZMATLAR =====
app.get('/api/services', async (req, res) => {
  try {
    res.json({ services: await getServices() });
  } catch (e) {
    console.error('services:', e);
    res.status(500).json({ error: 'Xizmatlarni yuklashda xato' });
  }
});

// id bo'lsa tahrirlaydi, bo'lmasa yangi xizmat qo'shadi
app.post('/api/admin/services/save', async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const name = String(req.body.name || '').trim().replace(/\s+/g, ' ');
    const price = Number(req.body.price);
    const duration = Number(req.body.duration);
    if (name.length < 2 || name.length > 40) return res.status(400).json({ error: 'Xizmat nomi 2 tadan 40 tagacha belgi bo\'lishi kerak.' });
    if (!Number.isInteger(price) || price < 1000 || price > 10000000) return res.status(400).json({ error: 'Narx 1 000 dan 10 000 000 so\'mgacha butun son bo\'lishi kerak.' });
    if (!Number.isInteger(duration) || duration < 5 || duration > 240) return res.status(400).json({ error: 'Davomiylik 5 dan 240 daqiqagacha bo\'lishi kerak.' });

    const services = await getServices();
    const id = req.body.id ? String(req.body.id) : `s${Date.now()}`;
    if (req.body.id && !services.some((s) => s.id === id)) return res.status(404).json({ error: 'Xizmat topilmadi.' });
    if (services.some((s) => s.id !== id && s.name.toLowerCase() === name.toLowerCase())) {
      return res.status(409).json({ error: 'Bu nomli xizmat allaqachon mavjud.' });
    }
    await store.hset('services', id, JSON.stringify({ name, price, duration }));
    res.json({ success: true });
  } catch (e) {
    console.error('service save:', e);
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

app.post('/api/admin/services/remove', async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const id = String(req.body.id || '');
    const services = await getServices();
    if (!services.some((s) => s.id === id)) return res.status(404).json({ error: 'Xizmat topilmadi.' });
    if (services.length === 1) return res.status(400).json({ error: 'Kamida bitta xizmat qolishi kerak.' });
    await store.hset('services', id, '');
    res.json({ success: true });
  } catch (e) {
    console.error('service remove:', e);
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

// ===== ADMIN: BRONNI BOSHQA USTAGA O'TKAZISH =====
// Mijozdan tasdiqlash so'ralmaydi: o'zgarish haqida faqat xabar yuboriladi
const TRANSFER_REASONS = {
  master_left: 'Usta ish joyini tark etdi',
  schedule: 'Ish grafigi o\'zgardi',
  other: 'Boshqa sabab',
};

app.post('/api/admin/bookings/transfer', async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const M = await getMasters();
    const { id, master, reason } = req.body;
    const note = String(req.body.note || '').trim().slice(0, 200);

    const old = await loadBooking(id);
    if (!old) return res.status(404).json({ error: 'Bron topilmadi.' });
    if (slotEnd(old.date, old.time) < Date.now()) {
      return res.status(400).json({ error: 'Bu bronning muddati o\'tgan.' });
    }
    if (!Object.hasOwn(M, master) || master === old.master) {
      return res.status(400).json({ error: 'Yangi usta noto\'g\'ri tanlangan.' });
    }
    if (!Object.hasOwn(TRANSFER_REASONS, reason)) {
      return res.status(400).json({ error: 'Sabab noto\'g\'ri tanlangan.' });
    }
    if (reason === 'other' && !note) {
      return res.status(400).json({ error: 'Boshqa sabab uchun izoh yozing.' });
    }

    // Yangi slot avval band qilinadi: yangi ustada vaqt band bo'lsa, eski bron o'zgarmaydi
    const newKey = `slot:${old.date}:${old.time}:${master}`;
    const updated = {
      ...old,
      id: newKey,
      master,
      transferredAt: Date.now(),
      transferReason: reason,
      transferNote: note || null,
    };
    const locked = await store.setNX(newKey, JSON.stringify(updated), ttlUntilSlot(old.date, old.time));
    if (!locked) return res.status(409).json({ error: 'Yangi ustada bu vaqt band!' });

    await store.del(id);
    await store.srem(`user:${old.clientId}:bookings`, id);
    await store.srem(`master:${old.master}:bookings`, id);
    await store.srem('all:bookings', id);
    await store.sadd(`user:${old.clientId}:bookings`, newKey);
    await store.sadd(`master:${master}:bookings`, newKey);
    await store.sadd('all:bookings', newKey);

    const reasonText = TRANSFER_REASONS[reason] + (note ? `\nIzoh: ${note}` : '');
    const when = `${old.date} ⏰ ${old.time}`;
    await sendTelegram(old.clientId, `ℹ️ Bronngiz o'zgartirildi\n\n📅 ${when}\n💇 ${old.service}\n👨‍🎨 Eski usta: ${old.master}\n👨‍🎨 Yangi usta: ${master}\nSabab: ${reasonText}\n\nBu o'zgarish uchun tasdiqlash shart emas. Agar bu sizga mos kelmasa, botda bronni bekor qilishingiz mumkin.`);
    await sendTelegram(M[master], `🔁 Sizga yangi bron o'tkazildi\n\n👤 ${old.clientName}\n📞 ${old.clientPhone}\n💇 ${old.service}\n📅 ${when}\nSabab: ${reasonText}`);
    await sendTelegram(M[old.master], `🔁 Bron boshqa ustaga o'tkazildi\n\n👤 ${old.clientName}\n📅 ${when}\nYangi usta: ${master}\nSabab: ${reasonText}`);
    await sendTelegram(ADMIN_CHAT_ID, `✅ Bron o'tkazildi: ${old.clientName}, ${when}\n${old.master} → ${master}\nMijozga xabar yuborildi.`);

    res.json({ success: true });
  } catch (e) {
    console.error('transfer:', e);
    res.status(500).json({ error: 'Server xatosi: ' + e.message });
  }
});

// Telegram webhook: /start (yoki start) bosilganda tugmalarni yuboradi
app.post('/api/telegram-webhook', async (req, res) => {
  if (WEBHOOK_SECRET && req.get('X-Telegram-Bot-Api-Secret-Token') !== WEBHOOK_SECRET) {
    return res.sendStatus(403);
  }
  try {
    const msg = req.body && req.body.message;
    const text = msg && msg.text ? msg.text.trim().toLowerCase() : '';
    console.log('webhook update:', text || '(no text)', msg && msg.from ? msg.from.id : '');
    if (msg && msg.from && /^\/?start(@\S+)?$/.test(text)) {
      const { bookings } = await visibleBookings(String(msg.from.id));
      // Ikkala tugma bir qatorda, yangi foydalanuvchi uchun faqat bittasi
      const row = [{ text: 'Bron qilish', web_app: { url: APP_URL } }];
      if (bookings.length > 0) {
        row.push({ text: 'Bronlarni ko\'rish', web_app: { url: `${APP_URL}/?view=bookings` } });
      }
      await sendTelegram(msg.chat.id, 'Assalomu alaykum! Quyidagilardan birini tanlang:', {
        reply_markup: { inline_keyboard: [row] },
      });
    }
  } catch (e) {
    console.error('webhook:', e);
  }
  res.sendStatus(200);
});

// ===== KUNLIK WEBHOOK TEKSHIRUVI (Vercel Cron) =====
async function tgCall(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return r.json();
}

function adviceFor(lastError) {
  const e = (lastError || '').toLowerCase();
  if (e.includes('wrong response') || e.includes('status code')) {
    return '1) Vercel panelida oxirgi deploy READY ekanini tekshiring.\n2) Runtime Logs da /api/telegram-webhook xatolarini qarang.\n3) Muammo tuzatilgach, bitta marta qayta deploy qiling.';
  }
  if (e.includes('ssl') || e.includes('certificate')) {
    return '1) Domen (APP_URL) HTTPS sertifikati bilan ishlayotganini tekshiring.\n2) Vercel Domains bo\'limida domen "Valid" ekanini qarang.';
  }
  if (e.includes('timed out') || e.includes('connection') || e.includes('timeout')) {
    return '1) Vercel funksiyasi javob bermayapti: Runtime Logs ni tekshiring.\n2) Qayta deploy qiling.';
  }
  return '1) Vercel Deployments va Runtime Logs ni tekshiring.\n2) Botga /start yozib, tugmalar chiqishini sinang.\n3) Hal bo\'lmasa, menga xatoni yuboring, men tuzataman.';
}

app.get('/api/cron/webhook-check', async (req, res) => {
  if (!process.env.CRON_SECRET || req.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.sendStatus(401);
  }
  try {
    // Har safar webhook'ni qayta o'rnatamiz (o'z-o'zidan tiklanadi)
    const setRes = await tgCall('setWebhook', {
      url: `${APP_URL}/api/telegram-webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ['message'],
    });
    const info = (await tgCall('getWebhookInfo')).result || {};
    const pending = info.pending_update_count || 0;

    const problems = [];
    if (!setRes.ok) problems.push(`Webhook o'rnatilmadi: ${setRes.description || 'noma\'lum xato'}`);
    if (info.url !== `${APP_URL}/api/telegram-webhook`) problems.push('Webhook manzili noto\'g\'ri');
    if (info.last_error_message) problems.push(`Telegram xatosi: ${info.last_error_message}`);
    if (pending > 5) problems.push(`${pending} ta xabar navbatda kutmoqda`);

    const text = problems.length === 0
      ? `✅ Kunlik tekshiruv: bot webhook'i ishlayapti.\n\nNavbatdagi xabarlar: ${pending}`
      : `⚠️ Kunlik tekshiruv: muammo topildi\n\n${problems.map(p => '• ' + p).join('\n')}\n\nNima qilish kerak:\n${adviceFor(info.last_error_message || problems.join(' '))}`;

    await sendTelegram(ADMIN_CHAT_ID, text);
    res.json({ ok: problems.length === 0, problems, pending });
  } catch (e) {
    console.error('webhook-check:', e);
    await sendTelegram(ADMIN_CHAT_ID, `⚠️ Kunlik tekshiruv bajarilmadi: ${e.message}\n\nNima qilish kerak:\n${adviceFor(e.message)}`);
    res.status(500).json({ error: e.message });
  }
});

// ===== KUNLIK ESLATMA (Vercel Cron: 07:00 Toshkent) =====
app.get('/api/cron/daily-reminders', async (req, res) => {
  if (!process.env.CRON_SECRET || req.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.sendStatus(401);
  }
  try {
    const M = await getMasters();
    const today = todayTashkent();
    const now = Date.now();
    const todays = [];
    for (const key of await store.smembers('all:bookings')) {
      const b = await loadBooking(key);
      if (b && b.date === today && slotEnd(b.date, b.time) >= now) todays.push(b);
    }
    todays.sort((a, b) => a.time.localeCompare(b.time));

    // Mijozga: o'zining bugungi bronlari
    const byClient = new Map();
    for (const b of todays) {
      if (!byClient.has(b.clientId)) byClient.set(b.clientId, []);
      byClient.get(b.clientId).push(b);
    }
    for (const [clientId, list] of byClient) {
      const lines = list.map(b => `⏰ ${b.time} · 💇 ${b.service} · 👨‍🎨 ${b.master}`).join('\n');
      await sendTelegram(clientId, `🌅 Assalomu alaykum! Bugun (${today}) sizning bronlaringiz:\n\n${lines}\n\nKutib qolamiz!`);
    }

    // Ustaga: o'ziga tegishli bugungi bronlar
    const byMaster = new Map();
    for (const b of todays) {
      if (!byMaster.has(b.master)) byMaster.set(b.master, []);
      byMaster.get(b.master).push(b);
    }
    for (const [name, list] of byMaster) {
      if (!M[name]) continue;
      const lines = list.map(b => `⏰ ${b.time} · 👤 ${b.clientName} · 💇 ${b.service}`).join('\n');
      await sendTelegram(M[name], `📋 Bugungi bronlaringiz (${today}):\n\n${lines}`);
    }

    await sendTelegram(ADMIN_CHAT_ID, `📊 Bugungi bronlar (${today}): ${todays.length} ta`);
    res.json({ ok: true, date: today, bookings: todays.length, clients: byClient.size });
  } catch (e) {
    console.error('daily-reminders:', e);
    res.status(500).json({ error: e.message });
  }
});

// ===== STATIC (ENG OXIRIDA!) =====
app.use(express.static(path.join(__dirname, 'public')));

module.exports = app;

if (require.main === module) {
  ensureWebhook();
  app.listen(PORT, () => console.log(`🚀 http://localhost:${PORT}`));
} else if (BOT_TOKEN && process.env.NODE_ENV === 'production') {
  ensureWebhook();
}
