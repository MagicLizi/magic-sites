'use strict';

// 零依赖阿里云 OSS 客户端（V4 签名 OSS4-HMAC-SHA256，虚拟主机风格）。
// 参考：help.aliyun.com/zh/oss/developer-reference/recommend-to-use-signature-version-4

const crypto = require('node:crypto');
const fs = require('node:fs');
const { request, withRetry } = require('./http.cjs');

const MULTIPART_THRESHOLD = 32 * 1024 * 1024;
const MIN_PART_SIZE = 8 * 1024 * 1024;

/* ---------------- signing ---------------- */

const UNRESERVED = /[A-Za-z0-9\-._~]/;

function uriEncode(value, keepSlash) {
  let out = '';
  for (const byte of Buffer.from(String(value), 'utf8')) {
    const ch = String.fromCharCode(byte);
    if ((byte < 0x80 && UNRESERVED.test(ch)) || (keepSlash && ch === '/')) out += ch;
    else out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function isoStamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/** 规范化查询串：名和值分别编码，按编码后的名排序；空值只保留名。 */
function canonicalQuery(query) {
  return (query || [])
    .map(([k, v]) => [uriEncode(k, false), v === undefined || v === null || v === '' ? null : uriEncode(v, false)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => (v === null ? k : `${k}=${v}`))
    .join('&');
}

/**
 * 计算 V4 Authorization。headers 的键大小写不限；会签名 content-type、content-md5、
 * 全部 x-oss-* 以及 additionalHeaders 里列出的头。
 */
function signV4({ accessKeyId, accessKeySecret, region, method, bucket, key, query, headers, additionalHeaders, date }) {
  const stamp = isoStamp(date);
  const day = stamp.slice(0, 8);
  const additional = (additionalHeaders || []).map((h) => h.toLowerCase()).sort();
  const lower = {};
  for (const [k, v] of Object.entries(headers || {})) lower[k.toLowerCase()] = String(v).trim();
  const signedNames = Object.keys(lower)
    .filter((n) => n === 'content-type' || n === 'content-md5' || n.startsWith('x-oss-') || additional.includes(n))
    .sort();
  const canonicalHeaders = signedNames.map((n) => `${n}:${lower[n]}\n`).join('');
  let uri = '/';
  if (bucket) uri += `${bucket}/`;
  if (key) uri += uriEncode(key, true);
  const canonicalRequest = [
    method.toUpperCase(),
    uri,
    canonicalQuery(query),
    canonicalHeaders,
    additional.join(';'),
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const scope = `${day}/${region}/oss/aliyun_v4_request`;
  const stringToSign = ['OSS4-HMAC-SHA256', stamp, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`aliyun_v4${accessKeySecret}`, day);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 'oss');
  const kSigning = hmac(kService, 'aliyun_v4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  const parts = [`Credential=${accessKeyId}/${scope}`];
  if (additional.length) parts.push(`AdditionalHeaders=${additional.join(';')}`);
  parts.push(`Signature=${signature}`);
  return { authorization: `OSS4-HMAC-SHA256 ${parts.join(',')}`, canonicalRequest, stamp };
}

/* ---------------- xml helpers ---------------- */

function xmlEscape(s) {
  return String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
}

function xmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function tag(xml, name) {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? xmlUnescape(m[1]) : null;
}

function blocks(xml, name) {
  const re = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}

/* ---------------- client ---------------- */

class OssError extends Error {
  constructor(status, code, message, requestId) {
    super(message);
    this.status = status;
    this.ossCode = code;
    this.code = 'OSS_' + String(code || status).replace(/[^A-Za-z0-9]/g, '_').toUpperCase();
    this.requestId = requestId;
  }
}

const FRIENDLY = {
  InvalidAccessKeyId: '阿里云 AccessKey ID 不存在或已被禁用，请到插件设置页检查',
  SignatureDoesNotMatch: '阿里云 AccessKey Secret 不正确，请到插件设置页重新填写',
  AccessDenied: '阿里云拒绝了这次操作：AccessKey 没有对应的 OSS 权限，或者这个 Bucket 名字属于别人',
  NoSuchBucket: 'Bucket 不存在，请先运行 sites_setup 初始化',
  BucketAlreadyExists: 'Bucket 名字已被其它阿里云账号占用（名字全局唯一），请在插件设置页换一个 Bucket 名称',
  NeedVerifyDomainOwnership: '阿里云还没验证到域名所有权的 TXT 记录，请确认 DNSPod 里的 _dnsauth 记录已生效',
  NoSuchCnameInRecord: '阿里云查不到这个域名的 ICP 备案。大陆地域的 Bucket 绑定域名需要备案',
  CnameAlreadyExists: '这个域名已经绑定到别的 Bucket 上了，请先在 OSS 控制台解绑',
  CnameCertificateMismatch: '证书和域名不匹配',
  RequestTimeTooSkewed: '电脑时间和标准时间相差太多，请校准系统时间后重试',
};

class OssClient {
  constructor({ accessKeyId, accessKeySecret, region, bucket }) {
    this.accessKeyId = accessKeyId;
    this.accessKeySecret = accessKeySecret;
    this.region = region;
    this.bucket = bucket;
    this.endpoint = `oss-${region}.aliyuncs.com`;
  }

  get bucketHost() {
    return `${this.bucket}.${this.endpoint}`;
  }

  /**
   * 发起签名请求。scope: 'object'（缺省，需要 key）/ 'bucket' / 'service'。
   * query 为 [name, value] 数组；value 为 null/'' 时作为无值子资源。
   */
  async send({ method, key, scope = 'object', query = [], headers = {}, body, contentLength, additionalHeaders, okStatuses, timeoutMs }) {
    const date = new Date();
    const h = { ...headers, 'x-oss-content-sha256': 'UNSIGNED-PAYLOAD', 'x-oss-date': isoStamp(date) };
    const bucket = scope === 'service' ? null : this.bucket;
    const { authorization } = signV4({
      accessKeyId: this.accessKeyId,
      accessKeySecret: this.accessKeySecret,
      region: this.region,
      method,
      bucket,
      key: scope === 'object' ? key : null,
      query,
      headers: h,
      additionalHeaders,
      date,
    });
    h.Authorization = authorization;
    h.Date = date.toUTCString();
    if (Buffer.isBuffer(body) || typeof body === 'string') h['Content-Length'] = Buffer.byteLength(body);
    else if (contentLength !== undefined) h['Content-Length'] = contentLength;
    else if (['PUT', 'POST'].includes(method)) h['Content-Length'] = 0;
    const host = scope === 'service' ? this.endpoint : this.bucketHost;
    const qs = query.length
      ? '?' + query.map(([k, v]) => (v === undefined || v === null || v === '' ? uriEncode(k, false) : `${uriEncode(k, false)}=${uriEncode(v, false)}`)).join('&')
      : '';
    const pathPart = scope === 'object' ? '/' + uriEncode(key, true) : '/';
    const res = await request({ method, url: `https://${host}${pathPart}${qs}`, headers: h, body, timeoutMs: timeoutMs || 120000 });
    const ok = okStatuses ? okStatuses.includes(res.status) : res.status >= 200 && res.status < 300;
    if (!ok) {
      const text = res.body.toString('utf8');
      const code = tag(text, 'Code') || String(res.status);
      const message = tag(text, 'Message') || `HTTP ${res.status}`;
      const requestId = tag(text, 'RequestId') || res.headers['x-oss-request-id'];
      const friendly = FRIENDLY[code];
      throw new OssError(res.status, code, friendly ? `${friendly}（${code}）` : `阿里云 OSS 返回错误 ${code}：${message}`, requestId);
    }
    return res;
  }

  /* ---- bucket ---- */

  async getBucketInfo() {
    try {
      const res = await this.send({ method: 'GET', scope: 'bucket', query: [['bucketInfo', null]] });
      const xml = res.body.toString('utf8');
      return {
        location: tag(xml, 'Location'),
        ownerId: tag(blocks(xml, 'Owner')[0] || '', 'ID'),
        acl: tag(xml, 'Grant'),
        creationDate: tag(xml, 'CreationDate'),
        blockPublicAccess: tag(xml, 'BlockPublicAccess'),
      };
    } catch (error) {
      if (error.ossCode === 'NoSuchBucket') return null;
      throw error;
    }
  }

  async createBucket() {
    const body = '<?xml version="1.0" encoding="UTF-8"?><CreateBucketConfiguration><StorageClass>Standard</StorageClass></CreateBucketConfiguration>';
    await this.send({ method: 'PUT', scope: 'bucket', headers: { 'x-oss-acl': 'private', 'Content-Type': 'application/xml' }, body });
  }

  async deleteBucketPublicAccessBlock() {
    await this.send({ method: 'DELETE', scope: 'bucket', query: [['publicAccessBlock', null]], okStatuses: [200, 204, 404] });
  }

  async putBucketAcl(acl) {
    await this.send({ method: 'PUT', scope: 'bucket', query: [['acl', null]], headers: { 'x-oss-acl': acl } });
  }

  async putBucketPolicy(policy) {
    const body = JSON.stringify(policy);
    await this.send({ method: 'PUT', scope: 'bucket', query: [['policy', null]], headers: { 'Content-Type': 'application/json' }, body });
  }

  async getBucketPolicy() {
    try {
      const res = await this.send({ method: 'GET', scope: 'bucket', query: [['policy', null]] });
      return JSON.parse(res.body.toString('utf8'));
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  /** 账号级（OSS 全局）阻止公共访问：true / false / null（无权限读取）。 */
  async getAccountPublicAccessBlock() {
    try {
      const res = await this.send({ method: 'GET', scope: 'service', query: [['publicAccessBlock', null]] });
      return tag(res.body.toString('utf8'), 'BlockPublicAccess') === 'true';
    } catch (error) {
      if (error.status === 404) return false;
      if (error.status === 403 && !['InvalidAccessKeyId', 'SignatureDoesNotMatch'].includes(error.ossCode)) return null;
      throw error;
    }
  }

  async deleteAccountPublicAccessBlock() {
    await this.send({ method: 'DELETE', scope: 'service', query: [['publicAccessBlock', null]], okStatuses: [200, 204, 404] });
  }

  async deleteBucketPolicy() {
    await this.send({ method: 'DELETE', scope: 'bucket', query: [['policy', null]], okStatuses: [200, 204, 404] });
  }

  /**
   * 让访客能匿名读取网站文件：关闭 Bucket 级阻止公共访问，Bucket ACL 设为公共读。
   * 静态网站托管对根地址 “/” 的首页解析只认 Bucket ACL（实测 Bucket Policy 不生效），
   * 因此用 ACL 而不是 Policy；同时删除旧版本留下的匿名 Policy，避免它覆盖对象级 private，
   * 让登记表、历史版本等对象由对象 ACL private 真正保护。
   * 账号级开关影响整个阿里云账号，只有 allowAccountChange 为 true（用户明确同意）时才关闭。
   * 返回 { accountBlock: 'off' | 'disabled' | 'on' | 'unknown' | 'denied' }。
   */
  async configureAnonymousRead({ allowAccountChange } = {}) {
    let accountBlock = 'unknown';
    const state = await this.getAccountPublicAccessBlock();
    if (state === false) accountBlock = 'off';
    else if (state === true && !allowAccountChange) return { accountBlock: 'on' };
    else if (state === true) {
      try {
        await this.deleteAccountPublicAccessBlock();
        accountBlock = 'disabled';
      } catch (error) {
        if (error.status === 403) accountBlock = 'denied';
        else throw error;
      }
    }
    await this.deleteBucketPublicAccessBlock();
    await this.putBucketAcl('public-read');
    await this.deleteBucketPolicy();
    return { accountBlock };
  }

  async getBucketWebsite() {
    try {
      const res = await this.send({ method: 'GET', scope: 'bucket', query: [['website', null]] });
      const xml = res.body.toString('utf8');
      return { index: tag(xml, 'Suffix'), subDir: tag(xml, 'SupportSubDir'), error: tag(xml, 'Key') };
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  async putBucketWebsite({ index, error }) {
    const body = '<?xml version="1.0" encoding="UTF-8"?><WebsiteConfiguration>'
      + `<IndexDocument><Suffix>${xmlEscape(index)}</Suffix><SupportSubDir>true</SupportSubDir><Type>0</Type></IndexDocument>`
      + `<ErrorDocument><Key>${xmlEscape(error)}</Key><HttpStatus>404</HttpStatus></ErrorDocument>`
      + '</WebsiteConfiguration>';
    await this.send({ method: 'PUT', scope: 'bucket', query: [['website', null]], headers: { 'Content-Type': 'application/xml' }, body });
  }

  /* ---- objects ---- */

  objectHeaders({ contentType, contentEncoding, cacheControl, acl }) {
    const h = {};
    if (contentType) h['Content-Type'] = contentType;
    if (contentEncoding) h['Content-Encoding'] = contentEncoding;
    if (cacheControl) h['Cache-Control'] = cacheControl;
    if (acl) h['x-oss-object-acl'] = acl;
    return h;
  }

  async putObject(key, buffer, opts = {}) {
    const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8');
    const headers = this.objectHeaders(opts);
    headers['Content-MD5'] = crypto.createHash('md5').update(body).digest('base64');
    await withRetry(() => this.send({ method: 'PUT', key, headers, body }), { shouldRetry: retryable });
  }

  /** 上传本地文件：小文件流式 PUT，大文件分片（并发 3 片）。onProgress(已发送字节)。 */
  async putFile(key, absPath, size, opts = {}, onProgress) {
    if (size <= MULTIPART_THRESHOLD) {
      await withRetry(async () => {
        const stream = fs.createReadStream(absPath);
        let sent = 0;
        stream.on('data', (chunk) => { sent += chunk.length; if (onProgress) onProgress(sent); });
        await this.send({ method: 'PUT', key, headers: this.objectHeaders(opts), body: stream, contentLength: size, timeoutMs: 600000 });
      }, { shouldRetry: retryable });
      if (onProgress) onProgress(size);
      return;
    }
    await this.multipartUpload(key, absPath, size, opts, onProgress);
  }

  async multipartUpload(key, absPath, size, opts, onProgress) {
    const { acl, ...rest } = opts;
    const init = await this.send({ method: 'POST', key, query: [['uploads', null]], headers: this.objectHeaders(rest) });
    const uploadId = tag(init.body.toString('utf8'), 'UploadId');
    if (!uploadId) throw new Error('OSS 没有返回分片上传 ID');
    const partSize = Math.max(MIN_PART_SIZE, Math.ceil(size / 9000));
    const count = Math.ceil(size / partSize);
    const etags = new Array(count);
    const sentByPart = new Array(count).fill(0);
    const fd = fs.openSync(absPath, 'r');
    try {
      let next = 0;
      let failed = null;
      const worker = async () => {
        while (!failed && next < count) {
          const index = next++;
          const start = index * partSize;
          const length = Math.min(partSize, size - start);
          const buf = Buffer.alloc(length);
          fs.readSync(fd, buf, 0, length, start);
          try {
            const res = await withRetry(() => this.send({
              method: 'PUT',
              key,
              query: [['partNumber', String(index + 1)], ['uploadId', uploadId]],
              headers: { 'Content-MD5': crypto.createHash('md5').update(buf).digest('base64') },
              body: buf,
              timeoutMs: 600000,
            }), { shouldRetry: retryable, attempts: 4 });
            etags[index] = res.headers.etag;
            sentByPart[index] = length;
            if (onProgress) onProgress(sentByPart.reduce((a, b) => a + b, 0));
          } catch (error) {
            failed = failed || error;
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (failed) throw failed;
    } catch (error) {
      try {
        await this.send({ method: 'DELETE', key, query: [['uploadId', uploadId]], okStatuses: [200, 204, 404] });
      } catch (_) { /* 未完成的分片会被生命周期或下次清理 */ }
      throw error;
    } finally {
      fs.closeSync(fd);
    }
    const body = '<CompleteMultipartUpload>'
      + etags.map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${xmlEscape(etag)}</ETag></Part>`).join('')
      + '</CompleteMultipartUpload>';
    const headers = { 'Content-Type': 'application/xml' };
    if (acl) headers['x-oss-object-acl'] = acl;
    await this.send({ method: 'POST', key, query: [['uploadId', uploadId]], headers, body });
  }

  async getObject(key) {
    try {
      const res = await this.send({ method: 'GET', key });
      return res.body;
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  async headObject(key) {
    try {
      const res = await this.send({ method: 'HEAD', key });
      return res.headers;
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  async copyObject(sourceKey, destKey, { acl = 'default' } = {}) {
    await withRetry(() => this.send({
      method: 'PUT',
      key: destKey,
      headers: {
        'x-oss-copy-source': `/${this.bucket}/${uriEncode(sourceKey, true)}`,
        'x-oss-metadata-directive': 'COPY',
        'x-oss-object-acl': acl,
      },
      timeoutMs: 300000,
    }), { shouldRetry: retryable });
  }

  async deleteObjects(keys) {
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      const body = '<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>'
        + batch.map((k) => `<Object><Key>${xmlEscape(k)}</Key></Object>`).join('')
        + '</Delete>';
      const md5 = crypto.createHash('md5').update(body, 'utf8').digest('base64');
      await withRetry(() => this.send({
        method: 'POST',
        scope: 'bucket',
        query: [['delete', null]],
        headers: { 'Content-Type': 'application/xml', 'Content-MD5': md5 },
        body,
      }), { shouldRetry: retryable });
    }
  }

  async listObjects(prefix) {
    const out = [];
    let token = null;
    do {
      const query = [['list-type', '2'], ['max-keys', '1000'], ['prefix', prefix]];
      if (token) query.push(['continuation-token', token]);
      const res = await this.send({ method: 'GET', scope: 'bucket', query });
      const xml = res.body.toString('utf8');
      for (const b of blocks(xml, 'Contents')) {
        out.push({ key: tag(b, 'Key'), size: Number(tag(b, 'Size') || 0), etag: tag(b, 'ETag') });
      }
      token = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : null;
    } while (token);
    return out;
  }

  async listPrefixes(prefix) {
    const res = await this.send({ method: 'GET', scope: 'bucket', query: [['list-type', '2'], ['max-keys', '100'], ['prefix', prefix], ['delimiter', '/']] });
    const xml = res.body.toString('utf8');
    return blocks(xml, 'CommonPrefixes').map((b) => tag(b, 'Prefix')).filter(Boolean);
  }

  /* ---- custom domain ---- */

  cnameBody(domain, cert) {
    let inner = `<Domain>${xmlEscape(domain)}</Domain>`;
    if (cert && (cert.certificate || cert.deleteCertificate)) {
      inner += '<CertificateConfiguration>';
      if (cert.certificate) inner += `<Certificate>${xmlEscape(cert.certificate)}</Certificate><PrivateKey>${xmlEscape(cert.privateKey)}</PrivateKey>`;
      if (cert.previousCertId) inner += `<PreviousCertId>${xmlEscape(cert.previousCertId)}</PreviousCertId>`;
      if (cert.force) inner += '<Force>true</Force>';
      if (cert.deleteCertificate) inner += '<DeleteCertificate>true</DeleteCertificate>';
      inner += '</CertificateConfiguration>';
    }
    return `<?xml version="1.0" encoding="UTF-8"?><BucketCnameConfiguration><Cname>${inner}</Cname></BucketCnameConfiguration>`;
  }

  /** 申请域名所有权验证 token（72 小时有效，未过期前重复申请返回同一个）。 */
  async createCnameToken(domain) {
    const res = await this.send({
      method: 'POST', scope: 'bucket', query: [['cname', null], ['comp', 'token']],
      headers: { 'Content-Type': 'application/xml' }, body: this.cnameBody(domain),
    });
    const xml = res.body.toString('utf8');
    return { token: tag(xml, 'Token'), expire: tag(xml, 'ExpireTime') };
  }

  async putCname(domain, cert) {
    await this.send({
      method: 'POST', scope: 'bucket', query: [['cname', null], ['comp', 'add']],
      headers: { 'Content-Type': 'application/xml' }, body: this.cnameBody(domain, cert), timeoutMs: 120000,
    });
  }

  async listCname() {
    const res = await this.send({ method: 'GET', scope: 'bucket', query: [['cname', null]] });
    const xml = res.body.toString('utf8');
    return blocks(xml, 'Cname').map((b) => {
      const certXml = blocks(b, 'Certificate')[0];
      return {
        domain: (tag(b, 'Domain') || '').toLowerCase(),
        status: tag(b, 'Status'),
        certificate: certXml ? {
          type: tag(certXml, 'Type'),
          certId: tag(certXml, 'CertId'),
          status: tag(certXml, 'Status'),
          fingerprint: tag(certXml, 'Fingerprint'),
          validStartDate: tag(certXml, 'ValidStartDate'),
          validEndDate: tag(certXml, 'ValidEndDate'),
        } : null,
      };
    });
  }

  /** 不带签名、以匿名身份访问 Bucket 默认域名上的对象，用来验证公开读取是否生效。 */
  async anonymousStatus(key) {
    try {
      const res = await request({ method: 'HEAD', url: `https://${this.bucketHost}/${uriEncode(key, true)}`, timeoutMs: 15000 });
      return res.status;
    } catch (_) {
      return 0;
    }
  }

  /**
   * 以匿名身份尝试列目录。开启静态网站托管后，匿名的根目录请求会返回首页而不是文件清单，
   * 所以只有响应体真的是 ListBucketResult 才算“能被列出”。
   */
  async anonymousCanList() {
    try {
      const res = await request({ method: 'GET', url: `https://${this.bucketHost}/?list-type=2&max-keys=1`, timeoutMs: 15000 });
      return res.status === 200 && res.body.toString('utf8').includes('<ListBucketResult');
    } catch (_) {
      return false;
    }
  }
}

function retryable(error) {
  if (error instanceof OssError) return error.status >= 500 || error.status === 429 || error.ossCode === 'RequestTimeout';
  return true; // 网络错误、超时
}

module.exports = { OssClient, OssError, signV4, uriEncode, canonicalQuery };
