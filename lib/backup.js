// Zaxira faylini shifrlash: kanal sizib chiqsa ham ma'lumot kalitsiz o'qilmaydi
const CryptoJS = require('crypto-js');

function encryptBackup(payload, key) {
  return CryptoJS.AES.encrypt(JSON.stringify(payload), key).toString();
}

function decryptBackup(text, key) {
  const plain = CryptoJS.AES.decrypt(String(text).trim(), key).toString(CryptoJS.enc.Utf8);
  if (!plain) throw new Error('Kalit noto\'g\'ri yoki fayl buzilgan');
  return JSON.parse(plain);
}

module.exports = { encryptBackup, decryptBackup };
