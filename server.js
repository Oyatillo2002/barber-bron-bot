require('dotenv').config();
const express = require('express');
const CryptoJS = require('crypto-js');
const path = require('path');

const app = express();
app.use(express.json());

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;
const PORT = process.env.PORT || 3000;

// ===== REDIS (Upstash) =====
let redis = null;
let memorySlots = new Set();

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

async function lockSlot(key, ttl) {
  if (redis) {
    const r = await redis.set(key, 'booked', { nx: true, ex: ttl });
    return r === 'OK';
  }
  if (memorySlots.has(key)) return false;
  memorySlots.add(key);
  return true;
}

async function isSlotBooked(key) {
  if (redis) return (await redis.exists(key)) === 1;
  return memorySlots.has(key);
}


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

    // 1) secret = HMAC_SHA256(BOT_TOKEN, "WebAppData")
    const secret = CryptoJS.HmacSHA256(BOT_TOKEN, 'WebAppData');

    // 2) hash = HMAC_SHA256(dataCheckString, secret)
    const computedHash = CryptoJS.HmacSHA256(dataCheckString, secret).toString();

    return computedHash === hash;
  } catch (e) {
    console.error('verifyInitData error:', e);
    return false;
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
      const booked = await isSlotBooked(`slot:${date}:${time}:${master}`);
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

    const key = `slot:${date}:${time}:${master}`;
    const locked = await lockSlot(key, 86400);
    if (!locked) return res.status(409).json({ error: 'Bu vaqt allaqachon band!' });

    const msg = `🆕 Yangi buyurtma!\n\n👤 ${clientName}\n📞 ${clientPhone}\n💇 ${service}\n👨‍🎨 ${master}\n📅 ${date} ⏰ ${time}`;
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: ADMIN_CHAT_ID, text: msg }),
    });

    res.json({ success: true });
  } catch (e) {
    console.error('booking:', e);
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