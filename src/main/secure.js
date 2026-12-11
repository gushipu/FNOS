'use strict';

const crypto = require('node:crypto');
const { safeStorage } = require('electron');

const PREFIX = 'enc:v1:';
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };

function canEncrypt() {
  try {
    return !!safeStorage && safeStorage.isEncryptionAvailable();
  } catch (err) {
    return false;
  }
}

function encrypt(text) {
  const raw = String(text == null ? '' : text);
  if (!raw) return '';
  if (raw.startsWith(PREFIX)) return raw;
  if (!canEncrypt()) return raw;
  try {
    return PREFIX + safeStorage.encryptString(raw).toString('base64');
  } catch (err) {
    return raw;
  }
}

function decrypt(token) {
  const raw = String(token == null ? '' : token);
  if (!raw) return '';
  if (!raw.startsWith(PREFIX)) return raw;
  if (!canEncrypt()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(raw.slice(PREFIX.length), 'base64'));
  } catch (err) {
    return '';
  }
}

function isEncrypted(token) {
  return typeof token === 'string' && token.startsWith(PREFIX);
}

/* 3.6.2 P2-2：只返回 {} 无法区分「本来就是空库」和「这次解不开」。
   调用方把空对象当成现状继续落盘，就会把仍然完好的密文整段覆盖掉，凭据永久丢失。
   这里拆成三态：ok（读到内容或确认为空）、unavailable（安全存储暂不可用）、corrupt（密文坏了）。 */
function readBlobEx(encrypted) {
  const raw = String(encrypted == null ? '' : encrypted);
  if (!raw) return { ok: true, empty: true, data: {}, reason: '' };
  if (!isEncrypted(raw)) {
    /* 3.6.0 之前的明文存档：能解析就算读到，仍然是可信现状 */
    try {
      const parsed = JSON.parse(raw);
      const data = parsed && typeof parsed === 'object' ? parsed : {};
      return { ok: true, empty: false, data, reason: '' };
    } catch (err) {
      return { ok: false, empty: false, data: {}, reason: 'corrupt' };
    }
  }
  if (!canEncrypt()) return { ok: false, empty: false, data: {}, reason: 'unavailable' };
  try {
    const plain = safeStorage.decryptString(Buffer.from(raw.slice(PREFIX.length), 'base64'));
    const parsed = JSON.parse(plain);
    const data = parsed && typeof parsed === 'object' ? parsed : {};
    return { ok: true, empty: false, data, reason: '' };
  } catch (err) {
    return { ok: false, empty: false, data: {}, reason: 'corrupt' };
  }
}

function readBlob(encrypted) {
  return readBlobEx(encrypted).data;
}

function writeBlob(value) {
  try {
    return encrypt(JSON.stringify(value || {}));
  } catch (err) {
    return '';
  }
}

function derive(password, saltHex) {
  const salt = Buffer.from(saltHex, 'hex');
  return crypto.scryptSync(String(password), salt, 64, SCRYPT);
}

function hashPassword(password) {
  const pass = String(password == null ? '' : password);
  if (!pass) return null;
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = derive(pass, salt).toString('hex');
  return { algo: 'scrypt', salt, hash, at: Date.now() };
}

function verifyPassword(password, record) {
  if (!record || !record.salt || !record.hash) return false;
  const pass = String(password == null ? '' : password);
  if (!pass) return false;
  try {
    const expect = Buffer.from(record.hash, 'hex');
    const actual = derive(pass, record.salt);
    return expect.length === actual.length && crypto.timingSafeEqual(expect, actual);
  } catch (err) {
    return false;
  }
}

function randomToken() {
  return crypto.randomBytes(16).toString('hex');
}

module.exports = {
  canEncrypt, encrypt, decrypt, isEncrypted,
  readBlob, readBlobEx, writeBlob, hashPassword, verifyPassword, randomToken
};
