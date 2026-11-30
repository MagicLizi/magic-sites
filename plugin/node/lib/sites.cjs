'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns');
const { OssClient } = require('./oss.cjs');
const { scanSite } = require('./scan.cjs');
const mime = require('./mime.cjs');
const lock = require('./lock.cjs');
const pages = require('./pages.cjs');
const { AcmeClient, certificateInfo } = require('./acme.cjs');
const { request: httpRequest } = require('./http.cjs');

// 私有数据（登记表、历史版本、ACME 账号）放在一个随机命名的目录里。Bucket 只通过
// Bucket Policy 授予匿名 GetObject、不授予列目录，所以外人无法发现这个目录。
const PRIVATE_PREFIX = '_private-';
const PLUGIN_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'ghost.json'), 'utf8')).version || null; } catch (_) { return null; }
})();
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const COVER_RE = /^(cover|thumbnail|thumb|preview|screenshot|poster)\.(png|jpe?g|webp|gif)$/i;
const MAX_COVER_BYTES = 5 * 1024 * 1024;

/* ---------------- helpers ---------------- */

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function nowIso() {
  return new Date().toISOString();
}

function versionId() {
  const d = new Date(Date.now() + 8 * 3600 * 1000); // 北京时间，便于用户辨认
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

function humanBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  let failed = null;
  const results = new Array(items.length);
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index], index);
      } catch (error) {
        failed = failed || error;
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw failed;
  return results;
}

let chain = Promise.resolve();
function exclusive(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

function str(value, max, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw fail('INVALID_ARGS', `${field} 必须是字符串`);
  const v = value.trim();
  if (v.length > max) throw fail('INVALID_ARGS', `${field} 不能超过 ${max} 个字符`);
  return v;
}

function validateSlug(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.endsWith('-')) {
    throw fail('INVALID_SLUG', `slug “${slug}” 不合法：只能用小写字母、数字和连字符，2–40 位，以字母或数字开头和结尾`);
  }
  return slug;
}

function registrableDomain(host) {
  const labels = host.split('.');
  const twoLevel = /^(com|net|org|gov|edu|ac|co)\.(cn|hk|tw|uk|jp|kr)$/;
  const lastTwo = labels.slice(-2).join('.');
  return twoLevel.test(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}

function hostRecord(fqdn, zone) {
  return fqdn === zone ? '@' : fqdn.slice(0, -(zone.length + 1));
}

/* ---------------- context ---------------- */

function makeContext({ config, credentials, progress }) {
  const region = String(config.region || '').trim();
  const bucket = String(config.bucket || '').trim();
  const domain = String(config.domain || '').trim().toLowerCase();
  if (!/^[a-z]{2}-[a-z0-9-]+$/.test(region)) throw fail('INVALID_CONFIG', `地域设置不正确：${region}（例如 cn-hangzhou）`);
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw fail('INVALID_CONFIG', `Bucket 名称不正确：${bucket}（3–63 位小写字母、数字、连字符）`);
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(domain)) throw fail('INVALID_CONFIG', `域名设置不正确：${domain}`);
  if (!credentials.accessKeyId || !credentials.accessKeySecret) {
    throw fail('NO_CREDENTIALS', '还没有填写阿里云 AccessKey。请到 Cindy「插件 → Magic Sites」设置页填写 AccessKey ID 和 Secret。');
  }
  const oss = new OssClient({ ...credentials, region, bucket });
  return {
    cfg: {
      region,
      bucket,
      domain,
      homeTitle: String(config.homeTitle || 'Magic Sites').slice(0, 80),
      homeSubtitle: String(config.homeSubtitle || '').slice(0, 200),
      keepVersions: Math.min(20, Math.max(1, Math.floor(Number(config.keepVersions) || 5))),
    },
    oss,
    progress: progress || (() => {}),
    siteUrl: (slug) => `https://${domain}/${slug}/`,
  };
}

/* ---------------- private paths ---------------- */

async function privateRoot(ctx) {
  if (!ctx.privateRoot) {
    const found = (await ctx.oss.listPrefixes(PRIVATE_PREFIX)).map((p) => p.replace(/\/$/, '')).sort();
    ctx.privateRoot = found[0] || `${PRIVATE_PREFIX}${crypto.randomBytes(16).toString('hex')}`;
  }
  return ctx.privateRoot;
}

async function privatePaths(ctx) {
  const root = await privateRoot(ctx);
  return {
    registry: `${root}/sites.json`,
    acmeAccount: `${root}/acme-account.pem`,
    certMeta: `${root}/certificate.json`,
    releases: (slug, ver) => (ver ? `${root}/releases/${slug}/${ver}/` : `${root}/releases/${slug}/`),
  };
}

/* ---------------- registry & home ---------------- */

async function loadRegistry(ctx) {
  const k = await privatePaths(ctx);
  const buf = await ctx.oss.getObject(k.registry);
  if (!buf) return { version: 1, sites: {} };
  let reg;
  try {
    reg = JSON.parse(buf.toString('utf8'));
  } catch (_) {
    throw fail('REGISTRY_CORRUPT', `云端的作品登记表 ${k.registry} 损坏了，请到 OSS 控制台检查这个文件`);
  }
  if (!reg || typeof reg !== 'object' || typeof reg.sites !== 'object') reg = { version: 1, sites: {} };
  return reg;
}

async function saveRegistry(ctx, reg) {
  const k = await privatePaths(ctx);
  reg.version = 1;
  reg.updatedAt = nowIso();
  await ctx.oss.putObject(k.registry, Buffer.from(JSON.stringify(reg, null, 2), 'utf8'), {
    contentType: 'application/json; charset=utf-8',
    cacheControl: 'no-cache',
    acl: 'private',
  });
}

async function writeHome(ctx, reg) {
  const html = pages.homePage({
    title: ctx.cfg.homeTitle,
    subtitle: ctx.cfg.homeSubtitle,
    sites: Object.values(reg.sites),
  });
  await ctx.oss.putObject('index.html', Buffer.from(html, 'utf8'), {
    contentType: 'text/html; charset=utf-8',
    cacheControl: 'no-cache',
  });
}

async function write404(ctx) {
  const html = pages.notFoundPage({ title: ctx.cfg.homeTitle });
  await ctx.oss.putObject('404.html', Buffer.from(html, 'utf8'), {
    contentType: 'text/html; charset=utf-8',
    cacheControl: 'no-cache',
  });
}

function publicSite(ctx, site) {
  return {
    slug: site.slug,
    url: ctx.siteUrl(site.slug),
    title: site.title,
    description: site.description || '',
    listed: site.listed !== false,
    locked: Boolean(site.locked),
    kind: site.kind || 'web',
    current_version: site.current,
    created_at: site.createdAt,
    updated_at: site.updatedAt,
    cover_url: site.coverKey ? `https://${ctx.cfg.domain}/${site.coverKey}` : null,
    versions: (site.versions || []).map((v) => ({
      id: v.id,
      created_at: v.createdAt,
      files: v.files,
      size: humanBytes(v.bytes || 0),
      locked: Boolean(v.locked),
      note: v.note || '',
      current: v.id === site.current,
    })),
  };
}

/* ---------------- release upload & activation ---------------- */

function pickCover(scan, coverArg) {
  if (coverArg) {
    const rel = coverArg.replace(/\\/g, '/').replace(/^\.?\//, '');
    const file = scan.files.find((f) => f.rel === rel);
    if (!file) throw fail('INVALID_ARGS', `封面图 ${coverArg} 不在作品文件夹里`);
    if (!/\.(png|jpe?g|webp|gif)$/i.test(rel)) throw fail('INVALID_ARGS', '封面图只支持 png、jpg、webp、gif');
    if (file.size > MAX_COVER_BYTES) throw fail('INVALID_ARGS', '封面图不能超过 5MB');
    return file;
  }
  const auto = scan.files.find((f) => !f.rel.includes('/') && COVER_RE.test(f.rel) && f.size <= MAX_COVER_BYTES);
  if (auto) return auto;
  if (scan.kind === 'godot') {
    const splash = scan.files.find((f) => f.rel === 'index.png' && f.size <= MAX_COVER_BYTES);
    if (splash) return splash;
  }
  return null;
}

async function uploadRelease(ctx, { slug, verId, scan, lockState, title }) {
  const prefix = (await privatePaths(ctx)).releases(slug, verId);
  const items = [];
  if (lockState) {
    for (const f of scan.files) items.push({ rel: `__enc/${f.rel}`, file: f, encrypt: true });
    for (const s of lock.lockSupportFiles(lockState, { title, isolate: scan.isolate })) items.push(s);
  } else {
    for (const f of scan.files) items.push({ rel: f.rel, file: f });
    for (const s of lock.unlockSupportFiles()) items.push(s);
  }
  const totalBytes = items.reduce((sum, it) => sum + (it.file ? it.file.size : it.body.length), 0);
  let doneBytes = 0;
  let doneFiles = 0;
  const report = (force) => ctx.progress(
    `上传中 ${doneFiles}/${items.length} 个文件 · ${humanBytes(doneBytes)} / ${humanBytes(totalBytes)}`,
    doneBytes, totalBytes, force,
  );
  report(true);
  await mapLimit(items, 6, async (item) => {
    const key = prefix + item.rel;
    if (item.body) {
      await ctx.oss.putObject(key, item.body, { contentType: item.contentType, cacheControl: 'no-cache', acl: 'private' });
      doneBytes += item.body.length;
    } else if (item.encrypt) {
      const sealed = lock.encryptFile(lockState, item.file.rel, fs.readFileSync(item.file.abs));
      await ctx.oss.putObject(key, sealed, { contentType: 'application/octet-stream', cacheControl: 'no-cache', acl: 'private' });
      doneBytes += item.file.size;
    } else {
      const d = mime.describe(item.file.rel);
      let counted = 0;
      await ctx.oss.putFile(key, item.file.abs, item.file.size, {
        contentType: d.contentType,
        contentEncoding: d.encoding,
        cacheControl: 'no-cache',
        acl: 'private',
      }, (sent) => {
        doneBytes += sent - counted;
        counted = sent;
        report(false);
      });
      doneBytes += item.file.size - counted;
    }
    doneFiles += 1;
    report(false);
  });
  report(true);
  return { files: items.length, bytes: totalBytes };
}

async function activate(ctx, slug, verId) {
  const prefix = (await privatePaths(ctx)).releases(slug, verId);
  const objects = await ctx.oss.listObjects(prefix);
  if (!objects.length) throw fail('VERSION_MISSING', `版本 ${verId} 的文件已经不在云端了`);
  const rels = objects.map((o) => o.key.slice(prefix.length));
  const isIndex = (r) => r === 'index.html';
  const htmlFirst = rels.filter((r) => !isIndex(r) && mime.isHtml(r));
  const assets = rels.filter((r) => !mime.isHtml(r));
  let copied = 0;
  const step = async (rel) => {
    await ctx.oss.copyObject(prefix + rel, `${slug}/${rel}`);
    copied += 1;
    ctx.progress(`切换线上版本 ${copied}/${rels.length}`, copied, rels.length, false);
  };
  // 先放资源，再放页面，最后换首页，尽量缩短新旧混用的窗口。
  await mapLimit(assets, 8, step);
  await mapLimit(htmlFirst, 8, step);
  if (rels.some(isIndex)) await step('index.html');

  const keep = new Set(rels.map((r) => `${slug}/${r}`));
  const live = await ctx.oss.listObjects(`${slug}/`);
  const stale = live.map((o) => o.key).filter((k) => !keep.has(k));
  if (stale.length) await ctx.oss.deleteObjects(stale);
  return rels.length;
}

async function pruneVersions(ctx, site) {
  const keep = ctx.cfg.keepVersions;
  const versions = site.versions || [];
  const kept = [];
  const dropped = [];
  for (const v of versions) {
    if (v.id === site.current || kept.length < keep) kept.push(v);
    else dropped.push(v);
  }
  for (const v of dropped) {
    const objects = await ctx.oss.listObjects((await privatePaths(ctx)).releases(site.slug, v.id));
    const toDelete = objects.map((o) => o.key);
    if (v.coverKey && !kept.some((k) => k.coverKey === v.coverKey)) toDelete.push(v.coverKey);
    if (toDelete.length) await ctx.oss.deleteObjects(toDelete);
  }
  site.versions = kept;
  return dropped.map((v) => v.id);
}

/* ---------------- DNS & certificate ---------------- */

async function authoritativeResolver(zone) {
  const base = new dns.promises.Resolver({ timeout: 4000, tries: 2 });
  base.setServers(['223.5.5.5', '119.29.29.29', '8.8.8.8']);
  try {
    const ns = await base.resolveNs(zone);
    const ips = [];
    for (const name of ns.slice(0, 3)) {
      try { ips.push(...(await base.resolve4(name))); } catch (_) { /* skip */ }
    }
    if (ips.length) {
      const auth = new dns.promises.Resolver({ timeout: 4000, tries: 2 });
      auth.setServers(ips.slice(0, 4));
      return auth;
    }
  } catch (_) { /* fall back */ }
  return base;
}

async function inspectDns(ctx, token) {
  const { domain, bucket, region } = ctx.cfg;
  const zone = registrableDomain(domain);
  const resolver = await authoritativeResolver(zone);
  const cnameTarget = `${bucket}.oss-${region}.aliyuncs.com`;
  let cname = null;
  try {
    const answers = await resolver.resolveCname(domain);
    cname = answers[0] ? answers[0].replace(/\.$/, '').toLowerCase() : null;
  } catch (_) { cname = null; }
  let txtValues = [];
  try {
    txtValues = (await resolver.resolveTxt(`_dnsauth.${domain}`)).map((chunks) => chunks.join(''));
  } catch (_) { txtValues = []; }
  return {
    zone,
    cname_target: cnameTarget,
    cname_current: cname,
    cname_ok: cname === cnameTarget,
    txt_name: `_dnsauth.${domain}`,
    txt_values: txtValues,
    txt_ok: token ? txtValues.includes(token) : null,
    records: [
      { type: 'CNAME', host: hostRecord(domain, zone), value: cnameTarget, purpose: '把网址指向 OSS' },
      ...(token ? [{ type: 'TXT', host: hostRecord(`_dnsauth.${domain}`, zone), value: token, purpose: '向阿里云证明域名归你（绑定完成后可删除）' }] : []),
    ],
  };
}

function renewDue(info) {
  if (!info || !info.validTo) return true;
  const from = new Date(info.validFrom || Date.now()).getTime();
  const to = new Date(info.validTo).getTime();
  return Date.now() > from + (to - from) * 2 / 3;
}

async function readCertMeta(ctx) {
  const buf = await ctx.oss.getObject((await privatePaths(ctx)).certMeta);
  if (!buf) return null;
  try { return JSON.parse(buf.toString('utf8')); } catch (_) { return null; }
}

async function issueCertificate(ctx, binding) {
  const { domain } = ctx.cfg;
  const k = await privatePaths(ctx);
  let accountPem = await ctx.oss.getObject(k.acmeAccount);
  if (!accountPem) {
    accountPem = Buffer.from(AcmeClient.newAccountKeyPem(), 'utf8');
    await ctx.oss.putObject(k.acmeAccount, accountPem, { contentType: 'application/x-pem-file', acl: 'private' });
  }
  const acme = new AcmeClient(accountPem.toString('utf8'), (m) => ctx.progress(`HTTPS 证书：${m}`, undefined, undefined, true));
  const challengeKey = (token) => `.well-known/acme-challenge/${token}`;
  const issued = await acme.issue(domain, {
    putChallenge: (token, content) => ctx.oss.putObject(challengeKey(token), Buffer.from(content, 'utf8'), {
      contentType: 'text/plain; charset=utf-8',
      cacheControl: 'no-cache',
    }),
    removeChallenge: (token) => ctx.oss.deleteObjects([challengeKey(token)]),
    selfCheck: async (token, content) => {
      for (let i = 0; i < 10; i++) {
        try {
          const res = await httpRequest({ url: `http://${domain}/${challengeKey(token)}`, timeoutMs: 10000 });
          if (res.status === 200 && res.body.toString('utf8').trim() === content) return;
        } catch (_) { /* retry */ }
        await new Promise((r) => setTimeout(r, 3000));
      }
      // 自检失败也继续交给 Let's Encrypt：本机 DNS 可能还有缓存。
    },
  });
  ctx.progress('HTTPS 证书：上传到 OSS 并绑定域名', undefined, undefined, true);
  await ctx.oss.putCname(domain, {
    certificate: issued.certificatePem,
    privateKey: issued.privateKeyPem,
    previousCertId: binding && binding.certificate ? binding.certificate.certId : undefined,
    force: true,
  });
  const info = certificateInfo(issued.certificatePem);
  const meta = { ...info, issuedAt: nowIso(), issuer: "Let's Encrypt" };
  await ctx.oss.putObject(k.certMeta, Buffer.from(JSON.stringify(meta, null, 2), 'utf8'), {
    contentType: 'application/json; charset=utf-8',
    acl: 'private',
  });
  return meta;
}

async function certificateState(ctx, binding) {
  const meta = await readCertMeta(ctx);
  const safeIso = (v) => {
    const d = v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
  };
  const ossTo = binding && binding.certificate ? safeIso(binding.certificate.validEndDate) : null;
  const fromOss = ossTo
    ? { validTo: ossTo, validFrom: safeIso(binding.certificate.validStartDate) || (meta && meta.validFrom) }
    : null;
  const hasCert = Boolean(binding && binding.certificate && (binding.certificate.certId || binding.certificate.status));
  const info = fromOss || (hasCert ? meta : null);
  return {
    present: hasCert,
    valid_from: info ? info.validFrom : null,
    valid_to: info ? info.validTo : null,
    renew_due: hasCert ? renewDue(info) : true,
  };
}

async function probeHttps(ctx, pathName) {
  try {
    const res = await httpRequest({ url: `https://${ctx.cfg.domain}${pathName || '/'}`, timeoutMs: 15000 });
    return { ok: res.status === 200, status: res.status };
  } catch (error) {
    return { ok: false, error: error.code || error.message };
  }
}

/** 以匿名身份验证：网站文件能读、Bucket 不能被列目录。Policy 生效可能有几秒延迟。 */
async function anonymousAccess(ctx) {
  let readStatus = 0;
  for (let i = 0; i < 5; i++) {
    readStatus = await ctx.oss.anonymousStatus('robots.txt');
    if (readStatus === 200) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  const list = await ctx.oss.anonymousCanList();
  return { read: readStatus === 200, readStatus, list };
}

/* ---------------- actions ---------------- */

async function list(ctx) {
  const reg = await loadRegistry(ctx);
  const sites = Object.values(reg.sites)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .map((s) => publicSite(ctx, s));
  return { home_url: `https://${ctx.cfg.domain}/`, count: sites.length, plugin_version: PLUGIN_VERSION, sites };
}

async function status(ctx) {
  const checks = [];
  const next = [];
  const out = { domain: ctx.cfg.domain, bucket: ctx.cfg.bucket, region: ctx.cfg.region, home_url: `https://${ctx.cfg.domain}/` };

  const info = await ctx.oss.getBucketInfo();
  if (!info) {
    // Bucket 不存在时 OSS 不校验密钥；用一次账号级只读请求确认 AccessKey 本身有效。
    await ctx.oss.getAccountPublicAccessBlock();
    checks.push({ item: 'credentials', ok: true, detail: 'AccessKey 有效' });
    checks.push({ item: 'bucket', ok: false, detail: `Bucket ${ctx.cfg.bucket} 还不存在` });
    next.push('调用 sites_setup 创建并配置 Bucket');
    return { ...out, ready: false, checks, next_steps: next };
  }
  checks.push({ item: 'bucket', ok: true, detail: `${ctx.cfg.bucket}（${info.location || ctx.cfg.region}）` });

  const website = await ctx.oss.getBucketWebsite();
  checks.push({ item: 'website', ok: Boolean(website), detail: website ? '静态网站托管已开启' : '静态网站托管未开启' });
  if (!website) next.push('调用 sites_setup 开启静态网站托管');

  const readStatus = await ctx.oss.anonymousStatus('robots.txt');
  const canList = await ctx.oss.anonymousCanList();
  checks.push({ item: 'public_read', ok: readStatus === 200, detail: readStatus === 200 ? '访客可以读取网站文件' : `访客读取被拒绝（HTTP ${readStatus}）` });
  checks.push({ item: 'no_listing', ok: !canList, detail: !canList ? '外人不能列出 Bucket 里的文件' : '外人可以列出 Bucket 里的文件名（私有文件的内容仍然读不到，但“不上首页”的作品名会被看到）' });
  if (readStatus !== 200) next.push('调用 sites_setup 配置匿名读取；仍失败时到 OSS 控制台关闭账号级“阻止公共访问”');

  const cnames = await ctx.oss.listCname();
  const binding = cnames.find((c) => c.domain === ctx.cfg.domain) || null;
  checks.push({ item: 'domain_binding', ok: Boolean(binding), detail: binding ? `已绑定 ${ctx.cfg.domain}` : `${ctx.cfg.domain} 还没绑定到 Bucket` });

  const dnsState = await inspectDns(ctx, null);
  checks.push({ item: 'dns_cname', ok: dnsState.cname_ok, detail: dnsState.cname_ok ? `CNAME 已指向 ${dnsState.cname_target}` : `CNAME 应指向 ${dnsState.cname_target}，当前是 ${dnsState.cname_current || '未设置'}` });
  out.dns_records = dnsState.records;
  if (!binding || !dnsState.cname_ok) next.push('调用 sites_setup，按返回的记录在 DNSPod 添加解析后再调用一次');

  const cert = await certificateState(ctx, binding);
  checks.push({ item: 'https_certificate', ok: cert.present && !cert.renew_due, detail: cert.present ? `证书有效期至 ${cert.valid_to || '未知'}${cert.renew_due ? '（需要续期）' : ''}` : '还没有 HTTPS 证书' });
  out.certificate = cert;
  if (binding && dnsState.cname_ok && (!cert.present || cert.renew_due)) next.push('调用 sites_setup 申请或续期 HTTPS 证书');

  const https = await probeHttps(ctx, '/');
  checks.push({ item: 'https_home', ok: https.ok, detail: https.ok ? '首页可以通过 HTTPS 打开' : `首页暂时打不开（${https.status || https.error}）` });

  const reg = await loadRegistry(ctx);
  out.sites = Object.keys(reg.sites).length;
  // 能否列出文件名只作提醒，不影响“就绪”。
  const ready = checks.filter((c) => c.item !== 'no_listing').every((c) => c.ok);
  return { ...out, ready, checks, next_steps: ready ? [] : Array.from(new Set(next)) };
}

async function setup(ctx, args) {
  const done = [];
  const { domain } = ctx.cfg;

  ctx.progress('检查 Bucket', undefined, undefined, true);
  let info = await ctx.oss.getBucketInfo();
  if (!info) {
    await ctx.oss.createBucket();
    done.push(`已在 ${ctx.cfg.region} 创建 Bucket ${ctx.cfg.bucket}`);
    info = await ctx.oss.getBucketInfo();
  }
  ctx.progress('配置匿名读取与静态网站托管', undefined, undefined, true);
  const publicAccess = await ctx.oss.configureAnonymousRead({ allowAccountChange: args.disable_account_block === true });
  if (publicAccess.accountBlock === 'on') {
    return {
      ready: false,
      stage: 'account_block',
      done,
      message: '你的阿里云账号开启了账号级“阻止公共访问”，在它打开时任何 Bucket 都不能被访客匿名访问，网站会打不开。关闭它只是不再强制拦截，不会把你其它 Bucket 变成公开。征得用户同意后，用 disable_account_block:true 再调用 sites_setup；也可以让用户自己在 OSS 控制台左侧「阻止公共访问」里关闭。',
      console_url: 'https://oss.console.aliyun.com/',
    };
  }
  if (publicAccess.accountBlock === 'disabled') done.push('已按你的同意关闭阿里云账号级“阻止公共访问”');
  await ctx.oss.putBucketWebsite({ index: 'index.html', error: '404.html' });
  done.push('已开启静态网站托管（子目录首页、404 页面）');

  const reg = await loadRegistry(ctx);
  if (!(await ctx.oss.headObject((await privatePaths(ctx)).registry))) await saveRegistry(ctx, reg);
  await writeHome(ctx, reg);
  await write404(ctx);
  await ctx.oss.putObject('robots.txt', Buffer.from('User-agent: *\nAllow: /\n', 'utf8'), {
    contentType: 'text/plain; charset=utf-8',
    cacheControl: 'no-cache',
  });
  done.push('已生成作品集首页和 404 页面');

  const access = await anonymousAccess(ctx);
  if (!access.read) {
    return {
      ready: false,
      stage: 'public_access',
      done,
      message: `Bucket 已配置为允许匿名读取，但实际访问仍被拒绝（HTTP ${access.readStatus}）。通常是阿里云账号开启了“全局阻止公共访问”：请打开 OSS 控制台 → 左侧「阻止公共访问」（账号级），关闭后再调用 sites_setup。`,
      console_url: 'https://oss.console.aliyun.com/',
    };
  }
  done.push(access.list ? '已允许匿名读取网站文件。注意：外人可以列出文件名（私有文件内容仍读不到）' : '已允许匿名读取网站文件（外人不能列出目录，私有数据只有你能读）');

  ctx.progress('检查域名绑定', undefined, undefined, true);
  let cnames = await ctx.oss.listCname();
  let binding = cnames.find((c) => c.domain === domain) || null;
  let dnsState;
  if (!binding) {
    const token = await ctx.oss.createCnameToken(domain);
    dnsState = await inspectDns(ctx, token.token);
    if (!dnsState.txt_ok) {
      return {
        ready: false,
        stage: 'dns',
        done,
        message: `需要在 DNSPod（${dnsState.zone}）添加下面的解析记录。添加后等 1–2 分钟，再调用 sites_setup 继续。`,
        dns_records: dnsState.records,
        token_expires: token.expire || null,
      };
    }
    ctx.progress('绑定自定义域名', undefined, undefined, true);
    await ctx.oss.putCname(domain, {});
    done.push(`已把 ${domain} 绑定到 Bucket`);
    cnames = await ctx.oss.listCname();
    binding = cnames.find((c) => c.domain === domain) || { domain };
  } else {
    done.push(`${domain} 已绑定`);
  }

  dnsState = dnsState || await inspectDns(ctx, null);
  if (!dnsState.cname_ok) {
    return {
      ready: false,
      stage: 'cname',
      done,
      message: `域名已绑定，还差一条 CNAME：在 DNSPod 把 ${hostRecord(domain, dnsState.zone)} 指向 ${dnsState.cname_target}（当前：${dnsState.cname_current || '未设置'}）。添加后再调用 sites_setup 申请 HTTPS 证书。`,
      dns_records: dnsState.records.filter((r) => r.type === 'CNAME'),
    };
  }

  const cert = await certificateState(ctx, binding);
  if (!cert.present || cert.renew_due || args.force_renew_cert === true) {
    ctx.progress('申请 HTTPS 证书', undefined, undefined, true);
    const meta = await issueCertificate(ctx, binding);
    done.push(`已申请 HTTPS 证书，有效期至 ${meta.validTo}`);
  } else {
    done.push(`HTTPS 证书有效期至 ${cert.valid_to}`);
  }

  ctx.progress('验证首页', undefined, undefined, true);
  let https = { ok: false };
  for (let i = 0; i < 6 && !https.ok; i++) {
    https = await probeHttps(ctx, '/');
    if (!https.ok) await new Promise((r) => setTimeout(r, 5000));
  }
  return {
    ready: https.ok,
    stage: https.ok ? 'done' : 'verify',
    done,
    home_url: `https://${domain}/`,
    message: https.ok
      ? `全部就绪：https://${domain}/ 已经可以访问。`
      : `配置已完成，但首页暂时还打不开（${https.status || https.error}）。证书生效可能需要几分钟，稍后再用 sites_status 检查。`,
  };
}

async function maybeRenewCertificate(ctx) {
  try {
    const cnames = await ctx.oss.listCname();
    const binding = cnames.find((c) => c.domain === ctx.cfg.domain);
    if (!binding) return null;
    const cert = await certificateState(ctx, binding);
    if (!cert.present || !cert.renew_due) return null;
    const meta = await issueCertificate(ctx, binding);
    return `HTTPS 证书已自动续期，有效期至 ${meta.validTo}`;
  } catch (error) {
    return `HTTPS 证书需要续期但这次没成功（${error.message}），可以稍后调用 sites_setup 重试`;
  }
}

async function publish(ctx, args) {
  const slug = validateSlug(args.slug);
  const mode = args.mode;
  if (mode !== 'create' && mode !== 'update') throw fail('INVALID_ARGS', 'mode 必须是 create 或 update');
  const title = str(args.title, 80, 'title');
  const description = str(args.description, 200, 'description');
  const note = str(args.note, 200, 'note');
  const password = typeof args.password === 'string' && args.password.length ? args.password : null;
  if (password && args.remove_password === true) throw fail('INVALID_ARGS', 'password 和 remove_password 不能同时传');

  if (!(await ctx.oss.getBucketInfo())) throw fail('NOT_SETUP', '发布环境还没初始化，请先调用 sites_setup');

  const reg = await loadRegistry(ctx);
  const existing = reg.sites[slug];
  if (mode === 'create' && existing) {
    throw fail('SLUG_TAKEN', `slug “${slug}” 已经被作品「${existing.title}」使用。要更新它请传 mode:"update"；要发布新作品请换一个 slug。`);
  }
  if (mode === 'update' && !existing) {
    throw fail('SITE_NOT_FOUND', `没有找到 slug 为 “${slug}” 的作品。新作品请传 mode:"create"，或先用 sites_list 查看已有作品。`);
  }
  if (mode === 'create' && !title) throw fail('INVALID_ARGS', '新作品需要 title');

  let locked;
  if (password) locked = true;
  else if (args.remove_password === true) locked = false;
  else if (existing && existing.locked) {
    throw fail('PASSWORD_REQUIRED', `作品「${existing.title}」设置了访问密码。插件不保存密码，更新时请让用户再提供一次密码（password），或者明确取消密码（remove_password:true）。`);
  } else locked = false;

  ctx.progress('读取作品文件', undefined, undefined, true);
  const scan = scanSite(args.folder, { locked, workdir: args.workdir });
  const finalTitle = title || (existing && existing.title);
  const lockState = locked ? lock.createLock(password) : null;
  const verId = versionId();
  const cover = pickCover(scan, args.cover);

  const uploaded = await uploadRelease(ctx, { slug, verId, scan, lockState, title: finalTitle });

  let coverKey = null;
  if (cover) {
    const ext = path.extname(cover.rel).toLowerCase().replace('jpeg', 'jpg');
    coverKey = `_home/covers/${slug}-${verId}${ext}`;
    await ctx.oss.putObject(coverKey, fs.readFileSync(cover.abs), {
      contentType: mime.describe(cover.rel).contentType,
      cacheControl: 'public, max-age=31536000, immutable',
    });
  }

  ctx.progress('切换到新版本', undefined, undefined, true);
  await activate(ctx, slug, verId);

  const now = nowIso();
  const site = existing || { slug, createdAt: now, versions: [] };
  const previous = existing ? existing.current : null;
  site.title = finalTitle;
  if (description !== undefined) site.description = description;
  else if (!existing) site.description = '';
  if (typeof args.listed === 'boolean') site.listed = args.listed;
  else if (!existing) site.listed = true;
  site.locked = locked;
  site.kind = scan.kind;
  site.coverKey = coverKey;
  site.updatedAt = now;
  site.current = verId;
  site.versions = [{
    id: verId,
    createdAt: now,
    files: scan.files.length,
    bytes: scan.total,
    note: note || '',
    locked,
    kind: scan.kind,
    coverKey,
    title: finalTitle,
  }, ...(site.versions || [])];
  const pruned = await pruneVersions(ctx, site);
  reg.sites[slug] = site;
  await saveRegistry(ctx, reg);
  await writeHome(ctx, reg);

  const warnings = [...scan.warnings];
  const check = await probeHttps(ctx, `/${slug}/`);
  if (!check.ok) warnings.push(`刚发布的网址暂时打不开（${check.status || check.error}）。如果是第一次发布，请先用 sites_status 检查域名和证书。`);
  const certNote = await maybeRenewCertificate(ctx);
  if (certNote) warnings.push(certNote);

  return {
    url: ctx.siteUrl(slug),
    slug,
    title: finalTitle,
    mode,
    version: verId,
    previous_version: previous,
    kind: scan.kind,
    files: scan.files.length,
    size: humanBytes(scan.total),
    uploaded_objects: uploaded.files,
    locked,
    listed: site.listed,
    cover: Boolean(coverKey),
    removed_old_versions: pruned,
    home_url: `https://${ctx.cfg.domain}/`,
    warnings,
  };
}

async function rollback(ctx, args) {
  const slug = validateSlug(args.slug);
  const reg = await loadRegistry(ctx);
  const site = reg.sites[slug];
  if (!site) throw fail('SITE_NOT_FOUND', `没有找到作品 “${slug}”`);
  const versions = site.versions || [];
  let target;
  if (args.version) {
    target = versions.find((v) => v.id === args.version);
    if (!target) throw fail('VERSION_NOT_FOUND', `作品 “${slug}” 没有版本 ${args.version}。可用版本：${versions.map((v) => v.id).join('、')}`);
  } else {
    const idx = versions.findIndex((v) => v.id === site.current);
    target = versions[idx + 1];
    if (!target) throw fail('NO_PREVIOUS_VERSION', `作品 “${slug}” 没有更早的版本可以回滚`);
  }
  if (target.id === site.current) throw fail('ALREADY_CURRENT', `版本 ${target.id} 已经是线上版本`);
  await activate(ctx, slug, target.id);
  const from = site.current;
  site.current = target.id;
  site.locked = Boolean(target.locked);
  site.kind = target.kind || site.kind;
  site.coverKey = target.coverKey || null;
  site.updatedAt = nowIso();
  await saveRegistry(ctx, reg);
  await writeHome(ctx, reg);
  return { url: ctx.siteUrl(slug), slug, from_version: from, to_version: target.id, locked: site.locked };
}

async function update(ctx, args) {
  const slug = validateSlug(args.slug);
  const reg = await loadRegistry(ctx);
  const site = reg.sites[slug];
  if (!site) throw fail('SITE_NOT_FOUND', `没有找到作品 “${slug}”`);
  const title = str(args.title, 80, 'title');
  const description = str(args.description, 200, 'description');
  if (title !== undefined) {
    if (!title) throw fail('INVALID_ARGS', '标题不能为空');
    site.title = title;
  }
  if (description !== undefined) site.description = description;
  if (typeof args.listed === 'boolean') site.listed = args.listed;
  await saveRegistry(ctx, reg);
  await writeHome(ctx, reg);
  return publicSite(ctx, site);
}

async function remove(ctx, args) {
  const slug = validateSlug(args.slug);
  const reg = await loadRegistry(ctx);
  const site = reg.sites[slug];
  if (!site) throw fail('SITE_NOT_FOUND', `没有找到作品 “${slug}”`);
  ctx.progress('删除线上文件和历史版本', undefined, undefined, true);
  const keys = [
    ...(await ctx.oss.listObjects(`${slug}/`)).map((o) => o.key),
    ...(await ctx.oss.listObjects((await privatePaths(ctx)).releases(slug))).map((o) => o.key),
    ...(await ctx.oss.listObjects(`_home/covers/${slug}-`)).map((o) => o.key),
  ];
  if (keys.length) await ctx.oss.deleteObjects(keys);
  delete reg.sites[slug];
  await saveRegistry(ctx, reg);
  await writeHome(ctx, reg);
  return { slug, removed: true, deleted_objects: keys.length, title: site.title };
}

async function runAction({ action, args, config, credentials, progress }) {
  const ctx = makeContext({ config, credentials, progress });
  switch (action) {
    case 'list': return list(ctx);
    case 'status': return status(ctx);
    case 'setup': return exclusive(() => setup(ctx, args));
    case 'publish': return exclusive(() => publish(ctx, args));
    case 'rollback': return exclusive(() => rollback(ctx, args));
    case 'update': return exclusive(() => update(ctx, args));
    case 'remove': return exclusive(() => remove(ctx, args));
    default: throw fail('UNKNOWN_ACTION', `未知操作：${action}`);
  }
}

module.exports = { runAction, _internals: { versionId, registrableDomain, hostRecord, renewDue, pickCover, mapLimit } };
