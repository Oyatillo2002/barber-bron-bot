// Foydalanish: BACKUP_KEY=... node scripts/decrypt-backup.js backup-2026-12-25.enc.txt > backup.json
// Natija JSON: bronlar, ustalar, xizmatlar. Qayta tiklash qo'lda qilinadi.
const fs = require('fs');
const { decryptBackup } = require('../lib/backup');

const file = process.argv[2];
const key = process.env.BACKUP_KEY;
if (!file || !key) {
  console.error('Foydalanish: BACKUP_KEY=... node scripts/decrypt-backup.js fayl.enc.txt');
  process.exit(1);
}
const data = decryptBackup(fs.readFileSync(file, 'utf8'), key);
process.stdout.write(JSON.stringify(data, null, 2));
