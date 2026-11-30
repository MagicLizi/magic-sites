'use strict';
const assert = require('node:assert');
const path = require('node:path');
const zlib = require('node:zlib');
const fs = require('node:fs');

// 注入内存版 OSS，并屏蔽外网
const mock = require('./offline.cjs');
const { runAction } = require('../plugin/node/lib/sites.cjs');

const FIX = path.join(__dirname, 'fixtures');
const config = { region: 'cn-hangzhou', bucket: 'magiclizi-sites', domain: 'sites.magiclizi.com', homeTitle: 'Magic Lizi', homeSubtitle: 'test', keepVersions: 2 };
const credentials = { accessKeyId: 'AK', accessKeySecret: 'SK' };
const progressLog = [];
const run = (action, args = {}) => runAction({ action, args, config, credentials, progress: (m) => progressLog.push(m) });
const live = (key) => mock.store.get(key);
const liveKeys = (prefix) => [...mock.store.keys()].filter((k) => k.startsWith(prefix)).sort();

async function browserDecrypt(password, metaJson, sealed) {
  const { subtle } = globalThis.crypto;
  const meta = JSON.parse(metaJson);
  const material = await subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  const key = await subtle.deriveKey({ name: 'PBKDF2', salt: Buffer.from(meta.salt, 'base64'), iterations: meta.iterations, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const check = Buffer.from(meta.check, 'base64');
  await subtle.decrypt({ name: 'AES-GCM', iv: check.subarray(0, 12) }, key, check.subarray(12));
  return Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12) }, key, sealed.subarray(12)));
}

(async () => {
  // 0. 未初始化时发布应提示 setup
  await assert.rejects(run('publish', { folder: path.join(FIX, 'web'), slug: 'snake', mode: 'create', title: 'Snake' }), (e) => e.code === 'NOT_SETUP');

  // 1. setup：创建 bucket、首页，停在 DNS 步骤
  const s1 = await run('setup');
  assert.strictEqual(s1.stage, 'dns');
  assert.ok(s1.dns_records.some((r) => r.type === 'TXT' && r.host === '_dnsauth.sites' && r.value === 'tok-sites.magiclizi.com'));
  assert.ok(s1.dns_records.some((r) => r.type === 'CNAME' && r.host === 'sites' && r.value === 'magiclizi-sites.oss-cn-hangzhou.aliyuncs.com'));
  assert.ok(live('index.html') && live('404.html') && live('robots.txt'));
  const privateRoot = (await mock.MockOssClient.prototype.listPrefixes('_private-'))[0];
  assert.ok(/^_private-[0-9a-f]{32}\/$/.test(privateRoot), 'private root ' + privateRoot);
  console.log('setup → dns stage ok', s1.dns_records.map((r) => `${r.type} ${r.host} → ${r.value}`).join(' | '));

  // 2. 发布网页作品
  const p1 = await run('publish', { folder: path.join(FIX, 'web'), slug: 'snake', mode: 'create', title: 'Snake 贪吃蛇', description: '经典小游戏' });
  assert.strictEqual(p1.url, 'https://sites.magiclizi.com/snake/');
  assert.strictEqual(p1.kind, 'web');
  assert.ok(p1.cover);
  assert.deepStrictEqual(liveKeys('snake/'), ['snake/__sw.js', 'snake/assets/app.css', 'snake/assets/app.js', 'snake/cover.png', 'snake/index.html']);
  assert.strictEqual(live('snake/index.html').headers.contentType, 'text/html; charset=utf-8');
  assert.strictEqual(live('snake/index.html').headers.acl, 'default');
  assert.ok(live('index.html').body.toString().includes('Snake 贪吃蛇'), 'home lists site');
  console.log('publish web ok', p1.version, p1.warnings);

  // 3. 同名 create 被拒；update 无密码正常
  await assert.rejects(run('publish', { folder: path.join(FIX, 'web'), slug: 'snake', mode: 'create', title: 'X' }), (e) => e.code === 'SLUG_TAKEN');
  await assert.rejects(run('publish', { folder: path.join(FIX, 'web'), slug: 'nope', mode: 'update' }), (e) => e.code === 'SITE_NOT_FOUND');

  // 4. Unity：压缩文件的 Content-Encoding / Content-Type
  const u = await run('publish', { folder: path.join(FIX, 'unity'), slug: 'space-game', mode: 'create', title: 'Space', listed: false });
  assert.strictEqual(u.kind, 'unity');
  assert.deepStrictEqual(live('space-game/Build/game.wasm.br').headers, { contentType: 'application/wasm', contentEncoding: 'br', cacheControl: 'no-cache', acl: 'default' });
  assert.strictEqual(live('space-game/Build/game.data.br').headers.contentEncoding, 'br');
  assert.strictEqual(live('space-game/Build/game.framework.js.gz').headers.contentEncoding, 'gzip');
  assert.strictEqual(live('space-game/Build/game.framework.js.gz').headers.contentType, 'application/javascript; charset=utf-8');
  assert.ok(!live('index.html').body.toString().includes('Space'), 'unlisted site hidden from home');
  console.log('publish unity ok');

  // 5. 加密更新
  const p2 = await run('publish', { folder: path.join(FIX, 'unity'), slug: 'space-game', mode: 'update', password: 'open-sesame', note: '加密版' });
  assert.ok(p2.locked);
  assert.deepStrictEqual(liveKeys('space-game/').filter((k) => !k.includes('__enc/')), ['space-game/__lock/meta.json', 'space-game/__sw.js', 'space-game/index.html']);
  assert.ok(live('space-game/index.html').body.toString().includes('需要访问密码'));
  assert.ok(!live('space-game/__sw.js').body.toString().includes('__MIME__'));
  const plain = await browserDecrypt('open-sesame', live('space-game/__lock/meta.json').body.toString(), live('space-game/__enc/Build/game.data.br').body);
  assert.ok(plain.equals(Buffer.alloc(200000, 7)), 'decrypted + decompressed');
  await assert.rejects(browserDecrypt('wrong', live('space-game/__lock/meta.json').body.toString(), live('space-game/__enc/index.html').body));
  console.log('locked publish + browser-side decrypt ok');

  // 6. 加密作品更新时不给密码 → 拒绝
  await assert.rejects(run('publish', { folder: path.join(FIX, 'unity'), slug: 'space-game', mode: 'update' }), (e) => e.code === 'PASSWORD_REQUIRED');

  // 7. 回滚到未加密版本
  const rb = await run('rollback', { slug: 'space-game' });
  assert.strictEqual(rb.to_version, u.version);
  assert.strictEqual(rb.locked, false);
  assert.ok(!liveKeys('space-game/').some((k) => k.includes('__enc/') || k.includes('__lock/')), 'encrypted files removed');
  assert.ok(live('space-game/__sw.js').body.toString().includes('unregister'), 'kill-switch SW in place');
  console.log('rollback ok');

  // 8. 版本清理（keepVersions=2）：再发布两次，最早的版本被删
  const p3 = await run('publish', { folder: path.join(FIX, 'unity'), slug: 'space-game', mode: 'update', note: 'v3' });
  const relRoot = privateRoot + 'releases/space-game/';
  const versionsLeft = new Set(liveKeys(relRoot).map((k) => k.slice(relRoot.length).split('/')[0]));
  assert.strictEqual(versionsLeft.size, 2, 'kept 2 versions: ' + [...versionsLeft]);
  assert.ok(versionsLeft.has(p3.version));
  console.log('prune ok, removed', p3.removed_old_versions);

  // 9. 列表 / 修改 / 下线
  const l = await run('list');
  assert.strictEqual(l.count, 2);
  await run('update', { slug: 'space-game', listed: true, title: '太空游戏' });
  assert.ok(live('index.html').body.toString().includes('太空游戏'));
  const rm = await run('remove', { slug: 'snake' });
  assert.ok(rm.deleted_objects > 0);
  assert.deepStrictEqual(liveKeys('snake/'), []);
  assert.deepStrictEqual(liveKeys(privateRoot + 'releases/snake/'), []);
  assert.deepStrictEqual(liveKeys('_home/covers/snake-'), []);
  assert.ok(!live('index.html').body.toString().includes('Snake 贪吃蛇'));
  console.log('list/update/remove ok');

  // 10. 目录校验
  await assert.rejects(run('publish', { folder: FIX, slug: 'bad', mode: 'create', title: 'x' }), (e) => /index\.html/.test(e.message));
  await assert.rejects(run('publish', { folder: path.join(FIX, 'web'), slug: 'Bad_Slug', mode: 'create', title: 'x' }), (e) => e.code === 'INVALID_SLUG');
  console.log('validation ok');
  console.log('ALL PASSED');
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
