process.env.NODE_ENV = 'test';
process.env.SKIP_INITDATA = 'true';
process.env.CRON_SECRET = 'testsecret';
delete process.env.BACKUP_KEY;
delete process.env.BACKUP_CHAT_ID;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { encryptBackup, decryptBackup } = require('../lib/backup');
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

test('shifrlash va ochish bir xil ma\'lumot beradi', () => {
  const payload = { bookings: [{ clientName: 'Test', clientPhone: '+998901234567' }], masters: {}, noShows: { 1: 2 } };
  const enc = encryptBackup(payload, 'kalit-123');
  assert.notEqual(enc.includes('Test'), true);
  assert.deepEqual(decryptBackup(enc, 'kalit-123'), payload);
});

test('noto\'g\'ri kalit bilan ochilmaydi', () => {
  const enc = encryptBackup({ a: 1 }, 'kalit-123');
  assert.throws(() => decryptBackup(enc, 'boshqa-kalit'));
});

test('zaxira endpointi himoyalangan', async () => {
  const r = await fetch(`${base}/api/cron/backup`);
  assert.equal(r.status, 401);
});

test('BACKUP sozlanmagan bo\'lsa zaxira o\'tkazib yuboriladi', async () => {
  const r = await fetch(`${base}/api/cron/backup`, { headers: { Authorization: 'Bearer testsecret' } });
  const body = await r.json();
  assert.equal(body.ok, false);
  assert.match(body.skipped, /BACKUP_CHAT_ID/);
});
