'use strict';
// 证书请求（CSR）自检：结构由 openssl 校验签名与 SAN；本机没有 openssl 时跳过。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildCsr } = require('../plugin/node/lib/acme.cjs');

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const csr = buildCsr('sites.example.com', privateKey);
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'csr-')), 'test.csr.der');
fs.writeFileSync(file, csr);
let out;
try {
  out = execFileSync('openssl', ['req', '-inform', 'DER', '-in', file, '-noout', '-verify', '-text'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
} catch (e) {
  if (e.code === 'ENOENT') { console.log('openssl not found, CSR check skipped'); process.exit(0); }
  throw e;
} finally {
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
}
if (!/CN\s*=\s*sites\.example\.com/.test(out) || !out.includes('DNS:sites.example.com')) throw new Error('CSR subject/SAN mismatch');
console.log('CSR ok');
