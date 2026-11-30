/* Magic Sites：带访问密码站点的解密 Service Worker。
 * 文件在发布者电脑上用 AES-256-GCM 加密后存放在 __enc/ 下；访客在密码页输入密码后，
 * 浏览器派生出的密钥（不可导出的 CryptoKey）保存在本站 IndexedDB，本 Worker 读取它
 * 按需解密并以原始类型返回。不知道密码时只能拿到密文。 */
'use strict';

const MIME = __MIME__;
const ISOLATE = __ISOLATE__;
const SCOPE = new URL(self.registration.scope);
const BASE = SCOPE.pathname;

function openDb() {
  return new Promise(function (resolve, reject) {
    const req = indexedDB.open('magic-sites-lock', 1);
    req.onupgradeneeded = function () { req.result.createObjectStore('keys'); };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
}

function idb(mode, fn) {
  return openDb().then(function (db) {
    return new Promise(function (resolve, reject) {
      const tx = db.transaction('keys', mode);
      const req = fn(tx.objectStore('keys'));
      tx.oncomplete = function () { db.close(); resolve(req && req.result); };
      tx.onerror = function () { db.close(); reject(tx.error); };
      tx.onabort = function () { db.close(); reject(tx.error); };
    });
  });
}

function getEntry() { return idb('readonly', function (s) { return s.get(BASE); }); }
function dropEntry() { return idb('readwrite', function (s) { return s.delete(BASE); }); }

function mimeOf(path) {
  let p = path.toLowerCase();
  if (p.endsWith('.br') || p.endsWith('.gz')) p = p.slice(0, -3);
  const base = p.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1) : '';
  return MIME[ext] || 'application/octet-stream';
}

function abs(path) {
  return new URL(path, SCOPE).href;
}

function encodePath(rel) {
  return rel.split('/').map(encodeURIComponent).join('/');
}

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });

self.addEventListener('fetch', function (event) {
  const req = event.request;
  if (req.method !== 'GET' && req.method !== 'HEAD') return;
  const url = new URL(req.url);
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(BASE)) return;
  let rel;
  try {
    rel = decodeURIComponent(url.pathname.slice(BASE.length));
  } catch (_) {
    return;
  }
  if (rel.startsWith('__')) return;
  event.respondWith(handle(req, rel));
});

async function handle(req, rel) {
  const navigate = req.mode === 'navigate';
  let entry = null;
  try { entry = await getEntry(); } catch (_) { entry = null; }
  if (!entry || !entry.key) return fetch(req);

  let target = rel === '' || rel.endsWith('/') ? rel + 'index.html' : rel;
  let res = await fetch(abs(BASE + '__enc/' + encodePath(target)), { cache: 'no-cache' });
  if (!res.ok && !/\.[A-Za-z0-9]+$/.test(target)) {
    const dirIndex = await fetch(abs(BASE + '__enc/' + encodePath(target + '/index.html')), { cache: 'no-cache' });
    if (dirIndex.ok) return Response.redirect(abs(BASE + encodePath(rel) + '/' + new URL(req.url).search), 301);
  }
  // 站点改成不加密后旧 Worker 仍可能在访客浏览器里：找不到密文就交给网络原样处理。
  if (!res.ok) return fetch(req);

  const buf = await res.arrayBuffer();
  let plain;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(buf, 0, 12) },
      entry.key,
      new Uint8Array(buf, 12),
    );
  } catch (_) {
    // 密码已更换：清掉旧密钥，回到密码页。
    try { await dropEntry(); } catch (_) { /* ignore */ }
    if (navigate) return fetch(abs(BASE), { cache: 'no-cache' });
    return new Response('Locked', { status: 401, headers: { 'Content-Type': 'text/plain' } });
  }

  const headers = new Headers({ 'Content-Type': mimeOf(target), 'Cache-Control': 'no-cache' });
  if (ISOLATE) {
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  }
  return new Response(req.method === 'HEAD' ? null : plain, { status: 200, headers: headers });
}
