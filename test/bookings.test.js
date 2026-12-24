// Testlar Telegram'siz va Redis'siz ishlaydi (xotira rejimi, initData tekshiruvi o'chirilgan)
process.env.NODE_ENV = 'test';
process.env.SKIP_INITDATA = 'true';
process.env.ADMIN_CHAT_ID = '999';
process.env.MASTER_IDS = JSON.stringify({ 'Usta Ali Valiyev': '1001', 'Usta Bobur Karimov': '1002' });
process.env.CANCEL_CUTOFF_HOURS = '0';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../server.js');

let server;
let base;
before(() => new Promise((resolve) => {
  server = app.listen(0, () => {
    base = `http://localhost:${server.address().port}`;
    resolve();
  });
}));
after(() => new Promise((resolve) => server.close(resolve)));

const ini = (id, name = 'Test') =>
  `user=${encodeURIComponent(JSON.stringify({ id, first_name: name }))}&auth_date=${Math.floor(Date.now() / 1000)}`;
const ADMIN = ini(999, 'Admin');
let nextId = 5000;
// Har testga alohida mijoz: kunlik limit real kun bo'yicha hisoblanadi
const newClient = () => ini(nextId++, 'Mijoz');

async function call(method, path, body) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const post = (path, body) => call('POST', path, body);
const book = (initData, date, time, service = 'Soch olish', master = 'Usta Ali Valiyev') =>
  post('/api/booking', { initData, service, master, date, time, clientName: 'Test Mijoz', clientPhone: '+998901234567' });
const isFree = async (date, time, master = 'Usta Ali Valiyev') => {
  const r = await call('GET', `/api/slots/${date}/${encodeURIComponent(master)}`);
  return !r.body.slots.find((s) => s.time === time).booked;
};

test('slot to\'ri: 09:00 dan 18:30 gacha, har 30 daqiqada', async () => {
  const r = await call('GET', '/api/slots/2027-03-01/Usta%20Ali%20Valiyev');
  assert.equal(r.body.slots.length, 20);
  assert.equal(r.body.slots[0].time, '09:00');
  assert.equal(r.body.slots[19].time, '18:30');
});

test('50 daqiqalik xizmat 2 ta slotni band qiladi', async () => {
  const d = '2027-03-01';
  assert.equal((await book(newClient(), d, '10:00', 'Soch + soqol')).status, 200);
  assert.equal(await isFree(d, '10:00'), false);
  assert.equal(await isFree(d, '10:30'), false);
  assert.equal(await isFree(d, '11:00'), true);
  assert.equal((await book(newClient(), d, '10:30')).status, 409);
  assert.equal((await book(newClient(), d, '11:00')).status, 200);
});

test('bekor qilinganda barcha slotlar bo\'shaydi', async () => {
  const c = newClient();
  const d = '2027-03-02';
  assert.equal((await book(c, d, '10:00', 'Soch + soqol')).status, 200);
  const r = await post('/api/booking/cancel', { initData: c, id: `slot:${d}:10:00:Usta Ali Valiyev` });
  assert.equal(r.status, 200);
  assert.equal(await isFree(d, '10:00'), true);
  assert.equal(await isFree(d, '10:30'), true);
});

test('kunlik limit: mijoz 1 ta, admin cheklovsiz', async () => {
  const c = newClient();
  const d = '2027-03-03';
  assert.equal((await book(c, d, '10:00')).status, 200);
  assert.equal((await book(c, d, '11:00')).status, 403);
  assert.equal((await book(ADMIN, d, '12:00')).status, 200);
  assert.equal((await book(ADMIN, d, '13:00')).status, 200);
});

test('ish vaqti tashqarisi rad etiladi', async () => {
  const c = newClient();
  const d = '2027-03-04';
  assert.equal((await book(c, d, '10:15')).status, 400);
  assert.equal((await book(c, d, '18:30', 'Soch + soqol')).status, 400);
});

test('tahrirlash: mijoz kuniga 1 marta, admin cheklovsiz', async () => {
  const c = newClient();
  const other = newClient();
  const d = '2027-03-05';
  assert.equal((await book(c, d, '10:00')).status, 200);
  const edit = (initData, id, time) => post('/api/booking/edit', {
    initData, id, service: 'Soch olish', master: 'Usta Ali Valiyev', date: d, time,
  });
  assert.equal((await edit(other, `slot:${d}:10:00:Usta Ali Valiyev`, '11:00')).status, 403);
  assert.equal((await edit(c, `slot:${d}:10:00:Usta Ali Valiyev`, '11:00')).status, 200);
  assert.equal((await edit(c, `slot:${d}:11:00:Usta Ali Valiyev`, '12:00')).status, 403);
  assert.equal((await edit(ADMIN, `slot:${d}:11:00:Usta Ali Valiyev`, '13:00')).status, 200);
  assert.equal(await isFree(d, '11:00'), true);
  assert.equal(await isFree(d, '13:00'), false);
});

test('cutoff: yaqinlashgan bronni mijoz bekor qila olmaydi, admin qila oladi', async () => {
  const c = newClient();
  const d = '2027-03-06';
  const id = `slot:${d}:10:00:Usta Ali Valiyev`;
  process.env.CANCEL_CUTOFF_HOURS = '100000';
  try {
    assert.equal((await book(c, d, '10:00')).status, 200);
    assert.equal((await post('/api/booking/cancel', { initData: c, id })).status, 403);
    assert.equal((await post('/api/booking/cancel', { initData: ADMIN, id })).status, 200);
  } finally {
    process.env.CANCEL_CUTOFF_HOURS = '0';
  }
});

test('o\'tkazish: slotlar yangi ustaga ko\'chadi', async () => {
  const c = newClient();
  const d = '2027-03-07';
  assert.equal((await book(c, d, '10:00', 'Soch + soqol')).status, 200);
  const r = await post('/api/admin/bookings/transfer', {
    initData: ADMIN, id: `slot:${d}:10:00:Usta Ali Valiyev`, master: 'Usta Bobur Karimov', reason: 'schedule',
  });
  assert.equal(r.status, 200);
  assert.equal(await isFree(d, '10:00', 'Usta Ali Valiyev'), true);
  assert.equal(await isFree(d, '10:30', 'Usta Ali Valiyev'), true);
  assert.equal(await isFree(d, '10:00', 'Usta Bobur Karimov'), false);
  assert.equal(await isFree(d, '10:30', 'Usta Bobur Karimov'), false);
});

test('kelmadi: bron hali boshlanmagan bo\'lsa belgilab bo\'lmaydi', async () => {
  const c = newClient();
  const d = '2027-03-08';
  assert.equal((await book(c, d, '10:00')).status, 200);
  const r = await post('/api/admin/bookings/noshow', { initData: ADMIN, id: `slot:${d}:10:00:Usta Ali Valiyev` });
  assert.equal(r.status, 400);
});

test('usta o\'chirilganda kelajakdagi bron bo\'lsa rad etiladi', async () => {
  const name = 'Usta Test Uchinchi';
  assert.equal((await post('/api/admin/masters/add', { initData: ADMIN, name, telegramId: '100300' })).status, 200);
  const c = newClient();
  const d = '2027-03-09';
  assert.equal((await book(c, d, '15:00', 'Soch olish', name)).status, 200);
  const rm = () => post('/api/admin/masters/remove', { initData: ADMIN, name });
  assert.equal((await rm()).status, 409);
  await post('/api/booking/cancel', { initData: ADMIN, id: `slot:${d}:15:00:${name}` });
  assert.equal((await rm()).status, 200);
});
