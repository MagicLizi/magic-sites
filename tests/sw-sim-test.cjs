'use strict';
// 在 Node 里模拟 Service Worker 环境，对着 serve-mock 的本地站点跑 lock-sw.js 的 fetch 处理逻辑。
const assert = require('node:assert');
const vm = require('node:vm');
const zlib = require('node:zlib');

const ORIGIN = 'http://localhost:' + (process.env.PORT || 8787);
const SCOPE = ORIGIN + '/locked-demo/';

async function main() {
  const swSource = await (await fetch(SCOPE + '__sw.js')).text();
  const meta = await (await fetch(SCOPE + '__lock/meta.json')).json();

  // 模拟 IndexedDB：只实现 SW 用到的 get/delete
  const idbStore = new Map();
  const fakeIndexedDB = {
    open() {
      const req = {};
      setTimeout(() => {
        req.result = {
          close() {},
          transaction() {
            const tx = {};
            tx.objectStore = () => ({
              get(k) { const r = { result: idbStore.get(k) }; setTimeout(() => tx.oncomplete && tx.oncomplete(), 0); return r; },
              delete(k) { idbStore.delete(k); const r = {}; setTimeout(() => tx.oncomplete && tx.oncomplete(), 0); return r; },
            });
            return tx;
          },
        };
        req.onsuccess && req.onsuccess();
      }, 0);
      return req;
    },
  };

  const listeners = {};
  const self = {
    registration: { scope: SCOPE },
    addEventListener: (t, fn) => { listeners[t] = fn; },
    skipWaiting() {},
    clients: { claim: async () => {} },
  };
  const context = vm.createContext({ self, indexedDB: fakeIndexedDB, fetch, Response, Headers, URL, crypto: globalThis.crypto, console, setTimeout });
  vm.runInContext(swSource, context);

  async function swFetch(path, mode) {
    let responded = null;
    const request = new Request(ORIGIN + path, { method: 'GET' });
    const event = { request: Object.assign(request, {}), respondWith: (p) => { responded = p; } };
    Object.defineProperty(event.request, 'mode', { value: mode || 'no-cors' });
    listeners.fetch(event);
    return responded ? await responded : null;
  }

  // 1. 没有密钥：直接透传网络 → 拿到密码页
  let res = await swFetch('/locked-demo/', 'navigate');
  assert.ok((await res.text()).includes('需要访问密码'), 'no key → lock page');

  // 2. 存入正确密码派生的密钥（与 lock.html 相同的算法）
  const { subtle } = globalThis.crypto;
  const deriveKey = async (pw) => {
    const material = await subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveKey']);
    return subtle.deriveKey({ name: 'PBKDF2', salt: Buffer.from(meta.salt, 'base64'), iterations: meta.iterations, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  };
  idbStore.set('/locked-demo/', { key: await deriveKey('test1234'), salt: meta.salt });

  res = await swFetch('/locked-demo/', 'navigate');
  const html = await res.text();
  assert.strictEqual(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.ok(html.includes('Snake v1'), 'decrypted original index');
  res = await swFetch('/locked-demo/assets/app.js');
  assert.strictEqual(res.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.ok((await res.text()).includes('js ok'));
  res = await swFetch('/locked-demo/cover.png');
  assert.strictEqual(res.headers.get('content-type'), 'image/png');
  console.log('SW decrypts navigation + assets ok');

  // 3. 请求不存在的文件：透传到网络 → 404
  res = await swFetch('/locked-demo/missing.js');
  assert.strictEqual(res.status, 404);

  // 4. 保留路径不拦截
  res = await swFetch('/locked-demo/__lock/meta.json');
  assert.strictEqual(res, null, 'reserved paths pass through');

  // 5. 错误密码：清除密钥，导航回到密码页
  idbStore.set('/locked-demo/', { key: await deriveKey('wrong-password'), salt: meta.salt });
  res = await swFetch('/locked-demo/', 'navigate');
  assert.ok((await res.text()).includes('需要访问密码'), 'bad key → lock page');
  assert.ok(!idbStore.has('/locked-demo/'), 'bad key removed');
  console.log('SW wrong-key recovery ok');

  // 6. 未加密 Unity 站点：.br 文件带 Content-Encoding
  const r = await fetch(ORIGIN + '/space-game/Build/game.data.br');
  assert.strictEqual(r.headers.get('content-type'), 'application/octet-stream');
  const body = Buffer.from(await r.arrayBuffer());
  assert.ok(body.equals(Buffer.alloc(200000, 7)), 'fetch auto-decoded br body');
  console.log('unity br serving ok');

  // 7. 404 页面与子目录跳转
  const nf = await fetch(ORIGIN + '/locked-demo/sub/page.html');
  assert.strictEqual(nf.status, 404);
  assert.ok((await nf.text()).includes('__lock/meta.json'), '404 page redirect script present');
  const redir = await fetch(ORIGIN + '/snake', { redirect: 'manual' });
  assert.strictEqual(redir.status, 302);
  console.log('ALL SW SIM TESTS PASSED');
}

main().catch((e) => { console.error('FAILED:', e); process.exit(1); });
