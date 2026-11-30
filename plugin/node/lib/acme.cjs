'use strict';

// 零依赖 ACME v2（RFC 8555）客户端：用 HTTP-01 向 Let's Encrypt 申请单域名证书。
// 验证文件由调用方放进 OSS（/.well-known/acme-challenge/<token>），因此不需要 DNS API。

const crypto = require('node:crypto');
const { request } = require('./http.cjs');

const DIRECTORY = 'https://acme-v02.api.letsencrypt.org/directory';

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/* ---------------- DER helpers (CSR) ---------------- */

function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
};
const seq = (...p) => der(0x30, ...p);
const set = (...p) => der(0x31, ...p);
function oid(dotted) {
  const nums = dotted.split('.').map(Number);
  const out = [40 * nums[0] + nums[1]];
  for (const n of nums.slice(2)) {
    const stack = [n & 0x7f];
    let v = n >>> 7;
    while (v > 0) { stack.unshift((v & 0x7f) | 0x80); v >>>= 7; }
    out.push(...stack);
  }
  return der(0x06, Buffer.from(out));
}

function buildCsr(domain, privateKey) {
  const spki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const subject = seq(set(seq(oid('2.5.4.3'), der(0x0c, Buffer.from(domain, 'utf8')))));
  const san = seq(der(0x82, Buffer.from(domain, 'ascii')));
  const extensions = seq(seq(oid('2.5.29.17'), der(0x04, san)));
  const attributes = der(0xa0, seq(oid('1.2.840.113549.1.9.14'), set(extensions)));
  const info = seq(der(0x02, Buffer.from([0])), subject, spki, attributes);
  const signature = crypto.sign('sha256', info, privateKey);
  const algorithm = seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  return seq(info, algorithm, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
}

/* ---------------- ACME client ---------------- */

class AcmeClient {
  constructor(accountKeyPem, log, directoryUrl) {
    this.directoryUrl = directoryUrl || DIRECTORY;
    this.key = crypto.createPrivateKey(accountKeyPem);
    const jwk = crypto.createPublicKey(this.key).export({ format: 'jwk' });
    this.jwk = { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
    this.thumbprint = b64u(crypto.createHash('sha256').update(JSON.stringify(this.jwk)).digest());
    this.log = log || (() => {});
    this.nonce = null;
    this.kid = null;
    this.dir = null;
  }

  static newAccountKeyPem() {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return privateKey.export({ type: 'pkcs8', format: 'pem' });
  }

  async directory() {
    if (!this.dir) {
      const res = await request({ url: this.directoryUrl, timeoutMs: 30000 });
      if (res.status !== 200) throw new Error(`无法连接 Let's Encrypt（HTTP ${res.status}）`);
      this.dir = JSON.parse(res.body.toString('utf8'));
    }
    return this.dir;
  }

  async freshNonce() {
    const dir = await this.directory();
    const res = await request({ method: 'HEAD', url: dir.newNonce, timeoutMs: 30000 });
    const nonce = res.headers['replay-nonce'];
    if (!nonce) throw new Error("Let's Encrypt 没有返回 nonce");
    return nonce;
  }

  async post(url, payload, { accept, retry = true } = {}) {
    const nonce = this.nonce || await this.freshNonce();
    this.nonce = null;
    const header = { alg: 'ES256', nonce, url };
    if (this.kid) header.kid = this.kid; else header.jwk = this.jwk;
    const protectedB64 = b64u(JSON.stringify(header));
    const payloadB64 = payload === null ? '' : b64u(JSON.stringify(payload));
    const sig = crypto.sign('sha256', Buffer.from(`${protectedB64}.${payloadB64}`), { key: this.key, dsaEncoding: 'ieee-p1363' });
    const body = JSON.stringify({ protected: protectedB64, payload: payloadB64, signature: b64u(sig) });
    const headers = { 'Content-Type': 'application/jose+json', 'Content-Length': Buffer.byteLength(body) };
    if (accept) headers.Accept = accept;
    const res = await request({ method: 'POST', url, headers, body, timeoutMs: 60000 });
    if (res.headers['replay-nonce']) this.nonce = res.headers['replay-nonce'];
    const text = res.body.toString('utf8');
    let json = null;
    if ((res.headers['content-type'] || '').includes('json')) {
      try { json = JSON.parse(text); } catch (_) { json = null; }
    }
    if (res.status >= 400) {
      if (retry && json && json.type === 'urn:ietf:params:acme:error:badNonce') {
        return this.post(url, payload, { accept, retry: false });
      }
      const detail = json && json.detail ? json.detail : text.slice(0, 300);
      throw new Error(`Let's Encrypt 返回错误（HTTP ${res.status}）：${detail}`);
    }
    return { status: res.status, headers: res.headers, json, text };
  }

  async ensureAccount() {
    if (this.kid) return;
    const dir = await this.directory();
    const res = await this.post(dir.newAccount, { termsOfServiceAgreed: true });
    this.kid = res.headers.location;
    if (!this.kid) throw new Error("Let's Encrypt 没有返回账号地址");
  }

  async poll(url, done, { label, timeoutMs = 120000 } = {}) {
    const start = Date.now();
    for (;;) {
      const res = await this.post(url, null);
      const status = res.json && res.json.status;
      if (done(status)) return res.json;
      if (status === 'invalid') {
        const problem = JSON.stringify(res.json && (res.json.error || res.json.challenges || res.json)).slice(0, 500);
        throw new Error(`${label || '验证'}失败：${problem}`);
      }
      if (Date.now() - start > timeoutMs) throw new Error(`${label || '验证'}超时`);
      await new Promise((r) => setTimeout(r, 2500));
    }
  }

  /**
   * 申请证书。putChallenge(token, content) 负责把验证内容放到
   * http://<domain>/.well-known/acme-challenge/<token>；selfCheck 可选。
   */
  async issue(domain, { putChallenge, removeChallenge, selfCheck }) {
    await this.ensureAccount();
    const dir = await this.directory();
    this.log('创建证书订单');
    const orderRes = await this.post(dir.newOrder, { identifiers: [{ type: 'dns', value: domain }] });
    const orderUrl = orderRes.headers.location;
    let order = orderRes.json;
    const tokens = [];
    try {
      for (const authUrl of order.authorizations) {
        const auth = (await this.post(authUrl, null)).json;
        if (auth.status === 'valid') continue;
        const challenge = (auth.challenges || []).find((c) => c.type === 'http-01');
        if (!challenge) throw new Error("Let's Encrypt 没有提供 http-01 验证方式");
        const keyAuthorization = `${challenge.token}.${this.thumbprint}`;
        this.log('上传域名验证文件');
        await putChallenge(challenge.token, keyAuthorization);
        tokens.push(challenge.token);
        if (selfCheck) await selfCheck(challenge.token, keyAuthorization);
        await this.post(challenge.url, {});
        this.log('等待 Let\'s Encrypt 验证域名');
        await this.poll(authUrl, (s) => s === 'valid', { label: '域名验证' });
      }
      this.log('生成证书私钥并提交签发');
      const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const csr = buildCsr(domain, privateKey);
      order = (await this.post(order.finalize, { csr: b64u(csr) })).json;
      if (order.status !== 'valid') {
        order = await this.poll(orderUrl, (s) => s === 'valid', { label: '证书签发' });
      }
      const cert = await this.post(order.certificate, null, { accept: 'application/pem-certificate-chain' });
      return {
        certificatePem: cert.text.trim() + '\n',
        privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      };
    } finally {
      for (const token of tokens) {
        try { await removeChallenge(token); } catch (_) { /* 验证文件残留无害 */ }
      }
    }
  }
}

/** 解析 PEM 证书链第一张证书的有效期。 */
function certificateInfo(pem) {
  const first = String(pem).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  if (!first) return null;
  const x = new crypto.X509Certificate(first[0]);
  return {
    validFrom: new Date(x.validFrom).toISOString(),
    validTo: new Date(x.validTo).toISOString(),
    subjectAltName: x.subjectAltName || '',
    fingerprint256: x.fingerprint256,
  };
}

module.exports = { AcmeClient, buildCsr, certificateInfo };
