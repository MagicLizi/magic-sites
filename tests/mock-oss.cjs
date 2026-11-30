'use strict';
// 内存版 OssClient，接口与 magic-sites/node/lib/oss.cjs 一致，用于离线跑通业务流程。
const fs = require('node:fs');

const store = new Map();
const state = { bucket: false, website: null, policy: null, cnames: [], tokens: new Map(), calls: [] };

class MockOssClient {
  constructor(opts) { this.opts = opts; }
  async getBucketInfo() { return state.bucket ? { location: 'oss-' + this.opts.region, ownerId: '123', acl: 'private' } : null; }
  async createBucket() { state.bucket = true; }
  async configureAnonymousRead() { state.policy = 'anon-get'; return { accountBlock: 'off' }; }
  async getAccountPublicAccessBlock() { return false; }
  async putBucketWebsite(cfg) { state.website = cfg; }
  async getBucketWebsite() { return state.website; }
  async putObject(key, body, opts = {}) { store.set(key, { body: Buffer.from(body), headers: { ...opts } }); }
  async putFile(key, abs, size, opts = {}, onProgress) {
    const body = fs.readFileSync(abs);
    if (body.length !== size) throw new Error('size mismatch ' + key);
    store.set(key, { body, headers: { ...opts } });
    if (onProgress) onProgress(size);
  }
  async getObject(key) { return store.has(key) ? store.get(key).body : null; }
  async headObject(key) { return store.has(key) ? store.get(key).headers : null; }
  async copyObject(src, dest, { acl = 'default' } = {}) {
    if (!store.has(src)) throw Object.assign(new Error('NoSuchKey ' + src), { status: 404 });
    const s = store.get(src);
    store.set(dest, { body: s.body, headers: { ...s.headers, acl } });
  }
  async deleteObjects(keys) { keys.forEach((k) => store.delete(k)); }
  async listObjects(prefix) { return [...store.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, size: store.get(key).body.length })); }
  async listPrefixes(prefix) {
    const set = new Set();
    for (const k of store.keys()) if (k.startsWith(prefix)) set.add(k.slice(0, k.indexOf('/', prefix.length) + 1));
    return [...set];
  }
  async createCnameToken(domain) { const t = 'tok-' + domain; state.tokens.set(domain, t); return { token: t, expire: 'later' }; }
  async putCname(domain, cert) { state.calls.push(['putCname', domain, Boolean(cert && cert.certificate)]); }
  async listCname() { return state.cnames; }
  async anonymousStatus(key) { return store.has(key) ? 200 : 404; }
  async anonymousCanList() { return false; }
}

module.exports = { MockOssClient, store, state };
