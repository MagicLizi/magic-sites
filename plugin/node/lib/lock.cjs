'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { TYPES } = require('./mime.cjs');

const ITERATIONS = 250000;
const MAX_LOCKED_FILE_BYTES = 512 * 1024 * 1024;
const ASSETS = path.join(__dirname, '..', 'assets');

function readAsset(name) {
  return fs.readFileSync(path.join(ASSETS, name), 'utf8');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function createLock(password) {
  if (typeof password !== 'string' || password.normalize('NFC').length < 4) {
    throw new Error('访问密码至少 4 个字符');
  }
  const salt = crypto.randomBytes(16);
  const key = crypto.pbkdf2Sync(Buffer.from(password.normalize('NFC'), 'utf8'), salt, ITERATIONS, 32, 'sha256');
  return { key, salt, iterations: ITERATIONS };
}

function encrypt(key, plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]);
}

function decrypt(key, data) {
  const iv = data.subarray(0, 12);
  const tag = data.subarray(data.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data.subarray(12, data.length - 16)), decipher.final()]);
}

/** 加密前把 .br/.gz 解开：Service Worker 构造的响应不会再被浏览器解压。 */
function plainBytes(relPath, raw) {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.br')) {
    try { return zlib.brotliDecompressSync(raw); } catch (_) { return raw; }
  }
  if (lower.endsWith('.gz')) {
    try { return zlib.gunzipSync(raw); } catch (_) { return raw; }
  }
  return raw;
}

function encryptFile(lock, relPath, raw) {
  if (raw.length > MAX_LOCKED_FILE_BYTES) {
    throw new Error(`加密模式下单个文件不能超过 512MB：${relPath}`);
  }
  return encrypt(lock.key, plainBytes(relPath, raw));
}

function mimeTable() {
  const table = {};
  for (const [ext, type] of Object.entries(TYPES)) table[ext] = type;
  return table;
}

/** 加密站点需要额外上传的明文文件：密码页、解密 Worker、盐值与校验块。 */
function lockSupportFiles(lock, { title, isolate }) {
  const meta = {
    v: 1,
    salt: lock.salt.toString('base64'),
    iterations: lock.iterations,
    check: encrypt(lock.key, Buffer.from('magic-sites:ok', 'utf8')).toString('base64'),
  };
  const sw = readAsset('lock-sw.js')
    .replace('__MIME__', JSON.stringify(mimeTable()))
    .replace('__ISOLATE__', isolate ? 'true' : 'false');
  const page = readAsset('lock.html').split('__TITLE__').join(escapeHtml(title));
  return [
    { rel: 'index.html', body: Buffer.from(page, 'utf8'), contentType: 'text/html; charset=utf-8' },
    { rel: '__sw.js', body: Buffer.from(sw, 'utf8'), contentType: 'application/javascript; charset=utf-8' },
    { rel: '__lock/meta.json', body: Buffer.from(JSON.stringify(meta), 'utf8'), contentType: 'application/json; charset=utf-8' },
  ];
}

function unlockSupportFiles() {
  return [
    { rel: '__sw.js', body: Buffer.from(readAsset('unlock-sw.js'), 'utf8'), contentType: 'application/javascript; charset=utf-8' },
  ];
}

module.exports = {
  createLock,
  encrypt,
  decrypt,
  encryptFile,
  lockSupportFiles,
  unlockSupportFiles,
  escapeHtml,
  ITERATIONS,
};
